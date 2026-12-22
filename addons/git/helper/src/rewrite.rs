//! Changing a branch's own history: squash, edit messages, remove, move and undo commits.
//!
//! Safety rules, all enforced here and not only in the page:
//! - Only the branch's own commits change: never one that's on the base branch (here or on the
//!   server), never on the base branch itself, never across a merge commit.
//! - Before every step, a restore point saves the branch and the uncommitted changes. They live
//!   next to the hub's own backups (refs/ue-dev-hub/backups/<branch>/), so the hub's push knows
//!   the replaced commits were yours and replaces them on the server without taking anyone
//!   else's work.
//! - While a step runs, a note on disk says so. If the hub or the computer stops halfway, the
//!   next look at the repository finds the note and offers to go back.
//! - A step that Git can't finish cleanly (two commits changing the same lines) is undone at
//!   once: nothing changes. Steps that move commits around also check that the files end up
//!   exactly as before.
//! - Going back keeps your uncommitted changes. If they can't stay as they are, they're put in a
//!   stash first, so nothing is ever thrown away.

use crate::gitui::{
    check_hash, current_branch, ensure_editor_closed, ensure_idle, git_dir, is_base, read, read_ok, read_raw, ref_exists, remote_ref, run, run_ok, run_shown,
};
use crate::hub::{Log, Project, git};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use crate::gitui::base_ref;
use std::path::PathBuf;
use std::sync::Mutex;

const BACKUPS: &str = "refs/ue-dev-hub/backups";
/// Restore points kept per branch, like the hub keeps its backups.
const KEEP: usize = 20;
/// More commits than this can't be changed from here at once.
const MAX_COMMITS: usize = 500;

/// Where the hub and this addon keep a branch's backups. Slashes are escaped, so `feat/x` and
/// `feat-x` never share a folder. The hub names them the same way.
pub(crate) fn backup_dir(branch: &str) -> String {
    format!("{BACKUPS}/{}/", branch.replace('%', "%25").replace('/', "%2F").replace('\\', "%5C"))
}

/// The folder older versions used, with slashes turned into dashes: `feat/x` and `feat-x`
/// shared it.
fn legacy_backup_dir(branch: &str) -> String {
    format!("{BACKUPS}/{}/", branch.replace(['/', '\\'], "-"))
}

/// The folders that hold `branch`'s backups: its own, and the older one while that can only be
/// this branch's (no branch here has the older folder's name itself).
fn point_dirs(project: &Project, branch: &str) -> Vec<String> {
    let (dir, legacy) = (backup_dir(branch), legacy_backup_dir(branch));
    let owner = &legacy[BACKUPS.len() + 1..legacy.len() - 1];
    if legacy == dir || ref_exists(project, &format!("refs/heads/{owner}")) { vec![dir] } else { vec![dir, legacy] }
}

/// Moves `branch`'s backups from the older folder into its own, when they can only be its.
fn migrate_points(log: &Log, project: &Project, branch: &str) {
    if let [dir, legacy] = point_dirs(project, branch).as_slice() {
        move_dir(log, project, legacy, dir);
    }
}

fn hub_dir(project: &Project) -> Result<PathBuf, String> {
    let dir = git_dir(project)?.join("ue-dev-hub");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't write in the .git folder: {e}"))?;
    Ok(dir)
}

// ---------- The branch's own commits ----------

/// The commits of the current branch that aren't on the base branch, newest first, and the
/// commit they sit on. Errors when they can't be changed from here.
struct Own {
    branch: String,
    commits: Vec<String>,
    base: String,
}

fn base_excludes(project: &Project) -> Vec<String> {
    let base = project.default_branch();
    let mut out = vec![];
    for r in [remote_ref(&base), format!("refs/heads/{base}")] {
        if ref_exists(project, &r) {
            out.push(format!("^{r}"));
        }
    }
    out
}

/// Commits of this branch whose changes are on the base branch already, under other hashes:
/// GitHub's "Rebase and merge" copies every commit of a pull request with a new hash. Git
/// compares the changes themselves (`git cherry`). They count as on the base branch; updating
/// drops them from the branch.
pub fn landed(project: &Project) -> HashSet<String> {
    let Ok(branch) = current_branch(project) else { return HashSet::new() };
    if is_base(&branch, &project.default_branch()) {
        return HashSet::new();
    }
    let base = base_ref(project);
    // Both commits in one call; it fails when the base branch isn't there.
    let Ok(commits) = read_ok(project, &["rev-parse", "HEAD", &base], "") else { return HashSet::new() };
    // The page's overview and its history both ask, and the answer only changes when one of
    // the two commits moves, so the last answer is kept.
    let key = format!("{}
{}", project.root.display(), commits.trim());
    if let Some((k, v)) = LANDED.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && *k == key
    {
        return v.clone();
    }
    let found = find_landed(project, &base);
    *LANDED.lock().unwrap_or_else(|e| e.into_inner()) = Some((key, found.clone()));
    found
}

static LANDED: Mutex<Option<(String, HashSet<String>)>> = Mutex::new(None);

fn find_landed(project: &Project, base: &str) -> HashSet<String> {
    let mut landed: HashSet<String> = read_ok(project, &["cherry", base, "HEAD"], "")
        .map(|o| o.lines().filter_map(|l| l.strip_prefix("- ")).map(|h| h.trim().to_string()).collect())
        .unwrap_or_default();
    landed.extend(squashed_into(project, base, "HEAD"));
    landed
}

/// Commits of `rev` that aren't on `target` but whose changes all are, though not as copies:
/// a pull request merged with "Squash and merge" put them there as one new commit. Everything
/// up to the newest commit whose state is all on `target`, newest first.
///
/// Older commits of that run needn't be on `target` by themselves: when a later commit of the
/// pull request rewrote their lines, only the later version is there. So this looks for the
/// newest such commit, not for the longest run of them from the bottom.
pub fn squashed_into(project: &Project, target: &str, rev: &str) -> Vec<String> {
    // Without new commits on the base branch, nothing of yours can have reached it.
    if read(project, &["merge-base", "--is-ancestor", target, rev]).is_ok_and(|o| o.ok) {
        return vec![];
    }
    let commits: Vec<String> = read_ok(project, &["rev-list", "--reverse", rev, &format!("^{target}"), "--"], "")
        .map(|o| o.lines().filter(|l| !l.is_empty()).map(str::to_string).collect())
        .unwrap_or_default();
    if commits.is_empty() || commits.len() > 1000 {
        return vec![];
    }
    let linear = read_ok(project, &["rev-list", "--merges", "-1", rev, &format!("^{target}"), "--"], "").is_ok_and(|o| o.trim().is_empty());
    let newest = if linear { newest_contained_linear(project, target, rev, &commits) } else { newest_contained_merging(project, target, &commits) };
    newest.map(|n| commits[..=n].iter().rev().cloned().collect()).unwrap_or_default()
}

/// Entries of `git diff --raw -z` or `git log --raw -z --format=%x01%H`: (old, new, path), where
/// a version is the file's mode and blob. A commit is a row with empty versions and its hash.
fn raw_entries(out: &str) -> Vec<(String, String, String)> {
    let mut rows = vec![];
    let mut it = out.split('\0');
    while let Some(tok) = it.next() {
        let tok = tok.trim_start_matches('\n');
        if let Some(hash) = tok.strip_prefix('\u{1}') {
            rows.push((String::new(), String::new(), hash.to_string()));
        } else if let Some(meta) = tok.strip_prefix(':') {
            let f: Vec<&str> = meta.split(' ').collect();
            let path = it.next().unwrap_or_default().to_string();
            if f.len() >= 4 {
                rows.push((format!("{} {}", f[0], f[2]), format!("{} {}", f[1], f[3]), path));
            }
        }
    }
    rows
}

/// For a branch without merge commits: walks its changes once, oldest first, keeping the files
/// where the branch differs both from where it started and from `target`. A commit after which
/// there are none is all on `target`: merging it would change nothing.
fn newest_contained_linear(project: &Project, target: &str, rev: &str, commits: &[String]) -> Option<usize> {
    let fork = read_ok(project, &["merge-base", target, rev], "").ok()?.trim().to_string();
    let diff = read_raw(project, &["diff", "--raw", "-z", "--no-renames", "--no-abbrev", &fork, target], "").ok()?;
    let on_target: HashMap<String, String> = raw_entries(&diff).into_iter().map(|(_, new, path)| (path, new)).collect();
    let range = format!("{fork}..{rev}");
    let log = read_raw(project, &["log", "--reverse", "--raw", "-z", "--no-renames", "--no-abbrev", "--format=%x01%H", &range, "--"], "").ok()?;
    let mut start: HashMap<String, String> = HashMap::new();
    let mut differ: HashSet<String> = HashSet::new();
    let (mut newest, mut index) = (None, None::<usize>);
    for (old, new, path) in raw_entries(&log) {
        if old.is_empty() {
            if index.is_some() && differ.is_empty() {
                newest = index;
            }
            let i = index.map_or(0, |i| i + 1);
            // Not the commits the caller counted: claim nothing.
            if commits.get(i) != Some(&path) {
                return None;
            }
            index = Some(i);
            continue;
        }
        let first = start.entry(path.clone()).or_insert(old).clone();
        let wanted = on_target.get(&path).unwrap_or(&first);
        if new != first && &new != wanted {
            differ.insert(path);
        } else {
            differ.remove(&path);
        }
    }
    if index.is_some_and(|i| i + 1 == commits.len()) && differ.is_empty() {
        newest = index;
    }
    newest
}

/// For a branch with merge commits: asks Git, newest commit first, whether merging it into
/// `target` would change anything.
fn newest_contained_merging(project: &Project, target: &str, commits: &[String]) -> Option<usize> {
    let tree = read_ok(project, &["rev-parse", &format!("{target}^{{tree}}")], "").ok()?.trim().to_string();
    let contained = |c: &str| read(project, &["merge-tree", "--write-tree", "--no-messages", target, c]).is_ok_and(|o| o.ok && o.stdout.trim() == tree);
    (0..commits.len()).rev().find(|&i| contained(&commits[i]))
}

/// Takes commits whose changes are on the base branch already (squashed there) off the bottom
/// of the branch: the ones above `newest` are put on top of `target`. A rebase can't do this by
/// itself, because the squashed commit doesn't match any of them. Returns the restore point.
pub fn drop_squashed(log: &Log, project: &Project, target: &str, newest: &str) -> Result<String, String> {
    if let Some(i) = interrupted(project) {
        return Err(format!("An earlier step didn't finish ({}). Go back or keep it first; see the bar at the top.", i.label.trim_start_matches("Before ")));
    }
    ensure_idle(project)?;
    let branch = current_branch(project)?;
    ensure_editor_closed(project, "update")?;
    let _running = start_running(project)?;
    let label = format!("Before updating from {}", project.default_branch());
    let point = save_point(log, project, &branch, &label)?;
    let note = Interrupted { label, point: point.clone(), branch, ..Default::default() };
    let path = note_path(project)?;
    std::fs::write(&path, serde_json::to_string(&note).unwrap_or_default()).map_err(|e| format!("Couldn't write in the .git folder, so nothing was changed: {e}"))?;
    let result = (|| {
        let out = run(log, project, &["-c", "rebase.updateRefs=false", "rebase", "--autostash", "--no-fork-point", "--onto", target, newest])?;
        if !out.ok {
            if git_dir(project).is_ok_and(|d| d.join("rebase-merge").exists() || d.join("rebase-apply").exists()) {
                let _ = run(log, project, &["rebase", "--abort"]);
            }
            return Err(format!("Your commits conflict with the latest changes from the team, so the hub couldn't update automatically. Nothing changed.\n\n{}", out.message()));
        }
        if read(project, &["ls-files", "-u"]).is_ok_and(|o| !o.stdout.trim().is_empty()) {
            return Err("Updated, but your uncommitted changes didn't fit back on top. They're in the Stashes tab as \"autostash\"; the files shown as conflicts still need to be discarded or fixed.".into());
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(&path);
    result.map(|_| point)
}

/// Full hashes of the current branch's own commits, newest first, for the History tab. Empty on
/// the base branch, where nothing can change. Commits that are on the base branch as copies
/// don't count, and nor does anything below them.
pub fn own_hashes(project: &Project) -> Vec<String> {
    let Ok(branch) = current_branch(project) else { return vec![] };
    if is_base(&branch, &project.default_branch()) {
        return vec![];
    }
    let mut args = vec!["rev-list".to_string(), "--max-count=1000".into(), "HEAD".into()];
    args.extend(base_excludes(project));
    args.push("--".into());
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let all: Vec<String> = read_ok(project, &args, "").map(|o| o.lines().map(str::to_string).collect()).unwrap_or_default();
    let landed = landed(project);
    all.into_iter().take_while(|h| !landed.contains(h)).collect()
}

fn own(project: &Project) -> Result<Own, String> {
    if let Some(i) = interrupted(project) {
        return Err(format!("An earlier step didn't finish ({}). Go back or keep it first; see the bar at the top.", i.label.trim_start_matches("Before ")));
    }
    let branch = current_branch(project)?;
    let base_name = project.default_branch();
    if is_base(&branch, &base_name) {
        return Err(format!("Commits on {base_name} are shared with the whole team, so they can't be changed from here."));
    }
    let mut args = vec!["rev-list".to_string(), "--parents".into(), format!("--max-count={}", MAX_COMMITS + 1), "HEAD".into()];
    args.extend(base_excludes(project));
    args.push("--".into());
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = read_ok(project, &args, "Couldn't read your commits.")?;
    let rows: Vec<Vec<&str>> = out.lines().map(|l| l.split_whitespace().collect::<Vec<_>>()).filter(|v| !v.is_empty()).collect();
    if rows.is_empty() {
        return Err(format!("This branch has no commits of its own yet. Everything in it is on {base_name}."));
    }
    if rows.len() > MAX_COMMITS {
        return Err(format!("This branch has more than {MAX_COMMITS} commits of its own. That's too many to change from here."));
    }
    if rows.iter().any(|r| r.len() != 2) {
        return Err("This branch has a merge commit, so its history can't be changed from here.".into());
    }
    if rows.windows(2).any(|w| w[0][1] != w[1][0]) {
        return Err("This branch's commits aren't in one line, so its history can't be changed from here.".into());
    }
    // Commits already on the base branch as copies stay as they are: only the ones above them
    // are this branch's own. Mixed in between, it's unclear what's whose, so update first.
    let landed = landed(project);
    let mine = rows.iter().take_while(|r| !landed.contains(r[0])).count();
    if rows[mine..].iter().any(|r| !landed.contains(r[0])) {
        return Err(format!("Some of this branch's commits are on {base_name} already, between ones that aren't. Update first; that drops the copies."));
    }
    if mine == 0 {
        return Err(format!("All of this branch's commits are on {base_name} already. Update to drop the old copies."));
    }
    let rows = &rows[..mine];
    let base = rows.last().map(|r| r[1].to_string()).unwrap_or_default();
    Ok(Own { branch, commits: rows.iter().map(|r| r[0].to_string()).collect(), base })
}

/// Full hashes for what the page sent, which must all be commits of this branch.
fn resolve(project: &Project, own: &Own, hashes: &[String]) -> Result<Vec<String>, String> {
    let base = project.default_branch();
    let mut out = vec![];
    for h in hashes {
        check_hash(h)?;
        let full = own.commits.iter().find(|c| c.starts_with(h.as_str())).ok_or_else(|| {
            format!("Commit {h} is on {base} or isn't on this branch anymore, so it can't be changed from here. Look at the history again, then try once more.")
        })?;
        if !out.contains(full) {
            out.push(full.clone());
        }
    }
    if out.is_empty() {
        return Err("Pick at least one commit.".into());
    }
    Ok(out)
}

// ---------- Restore points ----------

#[derive(Serialize, Deserialize, Clone, Default)]
struct Labels(HashMap<String, (String, i64)>);

fn labels_path(project: &Project) -> Result<PathBuf, String> {
    Ok(hub_dir(project)?.join("restore-points.json"))
}

fn read_labels(project: &Project) -> Labels {
    labels_path(project).ok().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_labels(project: &Project, labels: &Labels) {
    if let Ok(p) = labels_path(project)
        && let Ok(text) = serde_json::to_string_pretty(labels)
    {
        let _ = std::fs::write(p, text);
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RestorePoint {
    pub id: String,
    pub label: String,
    /// Seconds since 1970.
    pub time: i64,
    /// Uncommitted changes were saved with it.
    pub with_changes: bool,
}

/// Saves the branch and the uncommitted changes. Returns the restore point's id.
fn save_point(log: &Log, project: &Project, branch: &str, label: &str) -> Result<String, String> {
    migrate_points(log, project, branch);
    let dir = backup_dir(branch);
    let now = chrono::Local::now();
    let mut name = format!("{dir}{}", now.format("%Y%m%d-%H%M%S%3f"));
    let mut n = 2;
    while ref_exists(project, &name) {
        name = format!("{dir}{}-{n}", now.format("%Y%m%d-%H%M%S%3f"));
        n += 1;
    }
    run_ok(log, project, &["update-ref", &name, "HEAD"], "Couldn't save a restore point, so nothing was changed.")?;
    // `stash create` saves the changes without touching them; empty when there are none.
    let changes = read_ok(project, &["stash", "create"], "Couldn't save your uncommitted changes, so nothing was changed.")?;
    let changes = changes.trim();
    if !changes.is_empty() {
        run_ok(log, project, &["update-ref", &format!("{name}-uncommitted"), changes], "Couldn't save your uncommitted changes, so nothing was changed.")?;
    }
    let mut labels = read_labels(project);
    labels.0.insert(name.clone(), (label.to_string(), now.timestamp()));
    prune(log, project, branch, &dir, &mut labels);
    write_labels(project, &labels);
    Ok(name)
}

fn point_refs(project: &Project, dir: &str) -> Vec<String> {
    read(project, &["for-each-ref", "--sort=-refname", "--format=%(refname)", dir])
        .map(|o| o.stdout.lines().filter(|r| !r.is_empty() && !r.ends_with("-uncommitted")).map(str::to_string).collect())
        .unwrap_or_default()
}

/// Saves the server's version of `branch` (its commit `server`) as a restore point.
pub(crate) fn save_server_point(log: &Log, project: &Project, branch: &str, server: &str) -> Result<String, String> {
    migrate_points(log, project, branch);
    let dir = backup_dir(branch);
    let now = chrono::Local::now();
    let name = format!("{dir}{}-server", now.format("%Y%m%d-%H%M%S%3f"));
    run_ok(log, project, &["update-ref", &name, server], "Couldn't save the server's version, so nothing was pushed.")?;
    let mut labels = read_labels(project);
    labels.0.insert(name.clone(), ("The server's version, before yours replaced it".into(), now.timestamp()));
    prune(log, project, branch, &dir, &mut labels);
    write_labels(project, &labels);
    Ok(name)
}

pub(crate) fn forget_point(log: &Log, project: &Project, point: &str) {
    let _ = run(log, project, &["update-ref", "-d", point]);
    let mut labels = read_labels(project);
    labels.0.remove(point);
    write_labels(project, &labels);
}

/// Whether `point` holds commits that are on the server's copy of `branch` but not here. Those
/// backups are how Push and Update tell your own earlier commits from a teammate's, so they're
/// never pruned while that's so.
fn marks_server_commits(project: &Project, branch: &str, point: &str) -> bool {
    let remote = remote_ref(branch);
    let Ok(base) = read(project, &["merge-base", point, &remote]) else { return false };
    let base = base.stdout.trim();
    !base.is_empty() && !read(project, &["merge-base", "--is-ancestor", base, "HEAD"]).is_ok_and(|o| o.ok)
}

fn prune(log: &Log, project: &Project, branch: &str, dir: &str, labels: &mut Labels) {
    for old in point_refs(project, dir).iter().skip(KEEP).filter(|r| !marks_server_commits(project, branch, r)) {
        let _ = run(log, project, &["update-ref", "-d", old]);
        let _ = run(log, project, &["update-ref", "-d", &format!("{old}-uncommitted")]);
        labels.0.remove(old);
    }
    let all: Vec<String> = labels.0.keys().cloned().collect();
    for k in all {
        if k.starts_with(dir) && !ref_exists(project, &k) {
            labels.0.remove(&k);
        }
    }
}

/// Moves every backup in the folder `from` to the folder `to`.
fn move_dir(log: &Log, project: &Project, from: &str, to: &str) {
    if from == to {
        return;
    }
    // Ref names can't hold spaces, so a space separates the two.
    let refs = read(project, &["for-each-ref", "--format=%(objectname) %(refname)", from]).map(|o| o.stdout).unwrap_or_default();
    let mut labels = read_labels(project);
    for line in refs.lines() {
        let Some((sha, name)) = line.split_once(' ') else { continue };
        let moved = format!("{to}{}", &name[from.len()..]);
        if run(log, project, &["update-ref", &moved, sha]).is_ok_and(|o| o.ok) {
            let _ = run(log, project, &["update-ref", "-d", name]);
            if let Some(l) = labels.0.remove(name) {
                labels.0.insert(moved, l);
            }
        }
    }
    write_labels(project, &labels);
}

/// The current branch's restore points, newest first. The hub's own backups (from updating)
/// count too.
pub fn restore_points(project: &Project) -> Result<Vec<RestorePoint>, String> {
    let branch = current_branch(project)?;
    let labels = read_labels(project);
    let base = project.default_branch();
    let mut refs: Vec<String> = point_dirs(project, &branch).iter().flat_map(|d| point_refs(project, d)).collect();
    // Newest first across both folders: by the time in the name.
    refs.sort_by(|a, b| b.rsplit('/').next().cmp(&a.rsplit('/').next()));
    Ok(refs
        .into_iter()
        .map(|r| {
            let (label, time) = labels.0.get(&r).cloned().unwrap_or_else(|| (format!("Before updating from {base}"), stamp_time(&r)));
            let with_changes = ref_exists(project, &format!("{r}-uncommitted"));
            RestorePoint { id: r, label, time, with_changes }
        })
        .collect())
}

/// The time in a backup's name, like ".../20261118-141500".
fn stamp_time(name: &str) -> i64 {
    let stamp: String = name.rsplit('/').next().unwrap_or("").chars().take(15).collect();
    chrono::NaiveDateTime::parse_from_str(&stamp, "%Y%m%d-%H%M%S")
        .ok()
        .and_then(|t| t.and_local_timezone(chrono::Local).single())
        .map(|t| t.timestamp())
        .unwrap_or(0)
}

// ---------- Steps and the note that says one is running ----------

/// Repositories (by .git folder) with a history step running in this helper right now.
static RUNNING: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn running(project: &Project) -> bool {
    let Ok(dir) = git_dir(project) else { return false };
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains(&dir))
}

/// Marks a step as running in this repository until the guard is dropped. None when one is
/// running already.
fn start_running(project: &Project) -> Result<RunningGuard, String> {
    let dir = git_dir(project)?;
    let mut set = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    if !set.get_or_insert_with(HashSet::new).insert(dir.clone()) {
        return Err("Another change to the history is still running.".into());
    }
    Ok(RunningGuard(dir))
}

struct RunningGuard(PathBuf);

impl Drop for RunningGuard {
    fn drop(&mut self) {
        if let Some(set) = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            set.remove(&self.0);
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Interrupted {
    pub label: String,
    /// The restore point from right before it. Empty for a rebase another program started.
    pub point: String,
    pub branch: String,
    /// Git is still in the middle of it (a rebase), so only going back is possible.
    #[serde(default)]
    pub mid_rebase: bool,
    /// Another Git program started it, so there's no restore point: going back means Git's own
    /// abort.
    #[serde(default)]
    pub foreign: bool,
}

fn note_path(project: &Project) -> Result<PathBuf, String> {
    Ok(hub_dir(project)?.join("step-running.json"))
}

/// The note of a step of this page that started and never finished.
fn note(project: &Project) -> Option<Interrupted> {
    if running(project) {
        return None;
    }
    let text = std::fs::read_to_string(note_path(project).ok()?).ok()?;
    serde_json::from_str(&text).ok()
}

/// The branch a rebase that's in progress belongs to, and whether one is.
pub fn rebasing_branch(project: &Project) -> Option<String> {
    let dir = git_dir(project).ok()?;
    ["rebase-merge", "rebase-apply"].iter().map(|d| dir.join(d)).find(|d| d.exists()).map(|d| {
        let head = std::fs::read_to_string(d.join("head-name")).unwrap_or_default();
        head.trim().strip_prefix("refs/heads/").unwrap_or("").to_string()
    })
}

/// A step that started and never finished, because the hub or the computer stopped, or a
/// rebase another Git program left unfinished: both leave the branch half-changed, and the
/// page offers a way back for both.
pub fn interrupted(project: &Project) -> Option<Interrupted> {
    if running(project) {
        return None;
    }
    let rebasing = rebasing_branch(project);
    let foreign = |branch| Interrupted { label: "Before a rebase that another Git program started".into(), point: String::new(), branch, mid_rebase: true, foreign: true };
    match (note(project), rebasing) {
        // A rebase of another branch isn't the step the note is about (the hub's steps always
        // rebase the note's branch): it's another program's. The note waits until that's over.
        (Some(i), Some(branch)) if branch != i.branch => Some(foreign(branch)),
        (Some(mut i), rebasing) => {
            i.mid_rebase = rebasing.is_some();
            Some(i)
        }
        (None, rebasing) => rebasing.map(foreign),
    }
}

/// Runs `f` as a history step: checks, a restore point, the note while it runs. Returns the
/// restore point's id, for the page's Undo.
fn step(log: &Log, project: &Project, label: &str, changes_files: bool, f: impl FnOnce(&Own) -> Result<(), String>) -> Result<String, String> {
    if let Some(i) = interrupted(project) {
        return Err(format!("An earlier step didn't finish ({}). Go back or keep it first; see the bar at the top.", i.label.trim_start_matches("Before ")));
    }
    ensure_idle(project)?;
    let own = own(project)?;
    if changes_files {
        ensure_editor_closed(project, "change your branch's history")?;
    }
    let _running = start_running(project)?;
    (|| {
        let point = save_point(log, project, &own.branch, label)?;
        let note = Interrupted { label: label.to_string(), point: point.clone(), branch: own.branch.clone(), ..Default::default() };
        let path = note_path(project)?;
        std::fs::write(&path, serde_json::to_string(&note).unwrap_or_default()).map_err(|e| format!("Couldn't write in the .git folder, so nothing was changed: {e}"))?;
        let r = f(&own);
        let _ = std::fs::remove_file(&path);
        r.map(|_| point)
    })()
}

/// Replays the branch's own commits with Git's interactive rebase, using `todo` (oldest first)
/// instead of asking anyone. On any failure Git is told to abort, which puts everything back.
fn replay(log: &Log, project: &Project, own: &Own, todo: &str, same_files: bool) -> Result<(), String> {
    let old_head = own.commits[0].clone();
    let old_tree = read_ok(project, &["rev-parse", "HEAD^{tree}"], "Couldn't read your commits.")?;
    let dir = hub_dir(project)?;
    let todo_path = dir.join("rebase-todo");
    std::fs::write(&todo_path, todo).map_err(|e| format!("Couldn't prepare the step: {e}"))?;
    let quoted = sh_quote(&todo_path);
    let editor = format!("sequence.editor=cp {quoted}");
    let result = run_shown(
        log,
        project,
        &[
            "-c",
            &editor,
            "-c",
            "core.editor=true",
            "-c",
            "rebase.updateRefs=false",
            "-c",
            "rebase.autoSquash=false",
            "-c",
            "rebase.missingCommitsCheck=ignore",
            "-c",
            "rebase.abbreviateCommands=false",
            "rebase",
            "-i",
            "--autostash",
            "--no-fork-point",
            &own.base,
        ],
    );
    let _ = std::fs::remove_file(&todo_path);
    if !result.as_ref().is_ok_and(|o| o.ok) {
        if git_dir(project).is_ok_and(|d| d.join("rebase-merge").exists() || d.join("rebase-apply").exists()) {
            let _ = run(log, project, &["rebase", "--abort"]);
        }
        let detail = result.map(|o| o.message()).unwrap_or_else(|e| e);
        return Err(ue_dev_hub_addon::cmd::with_details("Git couldn't do this without mixing up changes: some of these commits change the same lines. Nothing changed.", &detail));
    }
    // Git reports success even when your uncommitted changes didn't fit back on top: it leaves
    // a conflict and keeps them in a stash called "autostash".
    if read(project, &["ls-files", "-u"]).is_ok_and(|o| !o.stdout.trim().is_empty()) {
        return Err("The commits were changed, but your uncommitted changes didn't fit back on top. They're in the Stashes tab as \"autostash\"; the files shown as conflicts still need to be discarded or fixed.".into());
    }
    if same_files {
        let new_tree = read_ok(project, &["rev-parse", "HEAD^{tree}"], "Couldn't read your commits.")?;
        if new_tree != old_tree {
            let _ = run(log, project, &["reset", "--keep", &old_head]);
            return Err("This would have changed your files, not only the history, so it was undone.".into());
        }
    }
    Ok(())
}

/// A path for Git's shell: forward slashes, in single quotes.
fn sh_quote(path: &std::path::Path) -> String {
    format!("'{}'", path.display().to_string().replace('\\', "/").replace('\'', r"'\''"))
}

/// A commit message in a file, and the todo line that gives the commit before it that message.
fn message_line(project: &Project, name: &str, summary: &str, body: &str) -> Result<String, String> {
    let summary = summary.trim();
    if summary.is_empty() {
        return Err("Write a short summary.".into());
    }
    if summary.contains('\n') {
        return Err("The summary must be one line. Put more in the details.".into());
    }
    let body = body.trim();
    let text = if body.is_empty() { format!("{summary}\n") } else { format!("{summary}\n\n{body}\n") };
    let path = hub_dir(project)?.join(name);
    std::fs::write(&path, text).map_err(|e| format!("Couldn't prepare the message: {e}"))?;
    Ok(format!("exec git -c core.hooksPath=/dev/null commit --amend --allow-empty --no-verify --cleanup=whitespace -F {}\n", sh_quote(&path)))
}

fn picks(order_oldest_first: &[&String]) -> String {
    order_oldest_first.iter().map(|h| format!("pick {h}\n")).collect()
}

// ---------- The steps ----------

/// Puts the branch's own commits in a new order, newest first like the History tab.
pub fn reorder(log: &Log, project: &Project, order: &[String]) -> Result<String, String> {
    let own = own(project)?;
    let wanted = resolve(project, &own, order)?;
    let mut a = own.commits.clone();
    let mut b = wanted.clone();
    a.sort();
    b.sort();
    if a != b {
        return Err("The list of commits changed meanwhile. Look at the history again, then try once more.".into());
    }
    if wanted == own.commits {
        return Err("That's the order they're in already.".into());
    }
    step(log, project, "Before moving commits", true, |own| {
        let oldest_first: Vec<&String> = wanted.iter().rev().collect();
        replay(log, project, own, &picks(&oldest_first), true)
    })
}

/// Turns several commits into one, in the place of the oldest of them. Commits in between move
/// above it. `summary` and `body` are the combined commit's message.
pub fn squash(log: &Log, project: &Project, hashes: &[String], summary: &str, body: &str) -> Result<String, String> {
    let own = own(project)?;
    let picked = resolve(project, &own, hashes)?;
    if picked.len() < 2 {
        return Err("Pick at least two commits to squash.".into());
    }
    let label = format!("Before squashing {} commits", picked.len());
    step(log, project, &label, true, |own| {
        let oldest_first: Vec<&String> = own.commits.iter().rev().collect();
        let first = oldest_first.iter().position(|c| picked.contains(c)).unwrap_or(0);
        let mut todo = String::new();
        for (i, c) in oldest_first.iter().enumerate() {
            if i == first {
                todo.push_str(&format!("pick {c}\n"));
                for other in oldest_first.iter().skip(i + 1).filter(|x| picked.contains(x)) {
                    todo.push_str(&format!("fixup {other}\n"));
                }
                todo.push_str(&message_line(project, "squash-message", summary, body)?);
            } else if !picked.contains(c) {
                todo.push_str(&format!("pick {c}\n"));
            }
        }
        replay(log, project, own, &todo, true)
    })
}

/// Gives one commit a new message. Its changes stay the same.
pub fn reword(log: &Log, project: &Project, hash: &str, summary: &str, body: &str) -> Result<String, String> {
    let own = own(project)?;
    let target = resolve(project, &own, &[hash.to_string()])?.remove(0);
    let short: String = target.chars().take(7).collect();
    step(log, project, &format!("Before editing the message of {short}"), true, |own| {
        let mut todo = String::new();
        for c in own.commits.iter().rev() {
            todo.push_str(&format!("pick {c}\n"));
            if *c == target {
                todo.push_str(&message_line(project, "new-message", summary, body)?);
            }
        }
        replay(log, project, own, &todo, true)
    })
}

/// Takes commits out of the branch, with their changes. Later commits stay.
pub fn drop_commits(log: &Log, project: &Project, hashes: &[String]) -> Result<String, String> {
    let own = own(project)?;
    let picked = resolve(project, &own, hashes)?;
    let label = if picked.len() == 1 { "Before removing a commit".to_string() } else { format!("Before removing {} commits", picked.len()) };
    // Uncommitted changes to a file these commits change can't be put back on top of the
    // branch without them: Git would leave a conflict and keep your changes in a stash.
    let touched: HashSet<String> = picked
        .iter()
        .filter_map(|c| crate::gitui::read_raw(project, &["-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", c], "").ok())
        .flat_map(|out| out.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect::<Vec<_>>())
        .collect();
    let mut clash: Vec<String> =
        crate::gitui::changes(project)?.into_iter().flat_map(|f| std::iter::once(f.path).chain(f.orig_path)).filter(|p| touched.contains(p)).collect();
    clash.sort();
    clash.dedup();
    if !clash.is_empty() {
        return Err(format!("You changed files these commits change, and haven't committed that yet. Commit, stash or discard it first, so it doesn't get mixed up:\n\n{}", clash.join("\n")));
    }
    step(log, project, &label, true, |own| {
        let keep: Vec<&String> = own.commits.iter().rev().filter(|c| !picked.contains(c)).collect();
        if keep.is_empty() {
            // Every commit goes: the branch ends where it started. Untouched files stay.
            run_ok(log, project, &["reset", "--keep", &own.base], "Couldn't remove the commits, because you changed some of their files since. Commit, stash or discard that first.")?;
            return Ok(());
        }
        let todo: String = own.commits.iter().rev().map(|c| if picked.contains(c) { format!("drop {c}\n") } else { format!("pick {c}\n") }).collect();
        replay(log, project, own, &todo, false)
    })
}

/// Undoes `hash` and every newer commit. Their changes become uncommitted changes, and no file
/// on disk changes, so Unreal Editor can stay open.
pub fn undo(log: &Log, project: &Project, hash: &str) -> Result<String, String> {
    let own = own(project)?;
    let target = resolve(project, &own, &[hash.to_string()])?.remove(0);
    let count = own.commits.iter().position(|c| *c == target).unwrap_or(0) + 1;
    let label = if count == 1 { "Before undoing a commit".to_string() } else { format!("Before undoing {count} commits") };
    step(log, project, &label, false, |_| {
        run_ok(log, project, &["reset", "--mixed", "-q", &format!("{target}^")], "Couldn't undo the commits.")?;
        Ok(())
    })
}

/// Puts the branch back to a restore point. Your uncommitted changes stay; when they can't stay
/// as they are, they go to a stash first. Going back saves a restore point too, so it can be
/// undone as well.
pub fn restore(log: &Log, project: &Project, id: &str) -> Result<(), String> {
    let branch = current_branch(project)?;
    let ours = point_dirs(project, &branch).iter().any(|d| id.strip_prefix(d.as_str()).is_some_and(|rest| !rest.contains('/')));
    if !ours || id.ends_with("-uncommitted") || !ref_exists(project, id) {
        return Err("That restore point isn't there anymore, or belongs to another branch.".into());
    }
    if note(project).is_none() {
        ensure_idle(project)?;
    }
    ensure_editor_closed(project, "go back to a restore point")?;
    let target = read_ok(project, &["rev-parse", "--verify", &format!("{id}^{{commit}}")], "Couldn't read the restore point.")?.trim().to_string();
    let _running = start_running(project)?;
    (|| {
        let label = read_labels(project).0.get(id).map(|l| l.0.clone()).unwrap_or_else(|| "a restore point".into());
        save_point(log, project, &branch, &format!("Before going back to: {}", label.trim_start_matches("Before ")))?;
        // Moves the branch and the files that differ, and keeps your own changes. Git refuses
        // if one of your changed files differs between the two too.
        if run(log, project, &["reset", "--keep", &target])?.ok {
            return Ok(());
        }
        // New files are added first, so putting the changes back is a normal merge: a file that
        // the restore point has with the same content (after an undo, say) fits without a fuss.
        run_ok(log, project, &["add", "-A"], "Couldn't set your changes aside, so nothing changed.")?;
        // Only a stash made right here may be popped below: when there was nothing to set aside,
        // `stash push` makes none, and popping would bring back an older, unrelated stash.
        let top = || read(project, &["rev-parse", "-q", "--verify", "refs/stash"]).map(|o| o.stdout.trim().to_string()).unwrap_or_default();
        let before = top();
        run_ok(log, project, &["stash", "push", "-m", "Set aside before going back to a restore point"], "Couldn't set your changes aside, so nothing changed.")?;
        let stashed = top() != before;
        let failed = if stashed { "Couldn't go back. Your changes are in the Stashes tab." } else { "Couldn't go back. Nothing changed." };
        run_ok(log, project, &["reset", "--hard", "-q", &target], failed)?;
        if !stashed {
            return Ok(());
        }
        if !run(log, project, &["stash", "pop"])?.ok {
            let _ = run(log, project, &["reset", "--hard", "-q", "HEAD"]);
            return Err("Went back. Your uncommitted changes didn't fit on top of it, so they're in the Stashes tab: \"Set aside before going back to a restore point\".".into());
        }
        // Nothing stays ticked by accident.
        let _ = run(log, project, &["reset", "-q"]);
        Ok(())
    })()
}

/// Ends a step that never finished: `go_back` returns to the restore point from before it;
/// otherwise the branch stays as it is now (only offered when Git isn't in the middle of it).
pub fn resolve_interrupted(log: &Log, project: &Project, go_back: bool) -> Result<(), String> {
    let Some(i) = interrupted(project) else { return Ok(()) };
    let mid_rebase = i.mid_rebase;
    if i.foreign {
        if !go_back {
            return Err("Git is still in the middle of a rebase another program started. Finish it there, or go back.".into());
        }
        ensure_editor_closed(project, "go back")?;
        run_ok(log, project, &["rebase", "--abort"], "Couldn't stop the unfinished rebase.")?;
        return Ok(());
    }
    let here = current_branch(project).ok().or_else(|| rebasing_branch(project)).unwrap_or_default();
    if go_back && here != i.branch {
        return Err(format!("That change was on {}, and you're on {here} now. Switch back to {} first, then go back.", i.branch, i.branch));
    }
    if go_back {
        ensure_editor_closed(project, "go back")?;
        if mid_rebase {
            // Git's own undo for a rebase it never finished: the branch and the set-aside
            // changes go back to how they were.
            run_ok(log, project, &["rebase", "--abort"], "Couldn't stop the unfinished step.")?;
        }
        let here = read_ok(project, &["rev-parse", "HEAD"], "Couldn't read your branch.")?;
        let then = read_ok(project, &["rev-parse", &format!("{}^{{commit}}", i.point)], "Couldn't read the restore point.")?;
        if here.trim() != then.trim() && current_branch(project).ok().as_deref() == Some(i.branch.as_str()) {
            restore(log, project, &i.point)?;
        }
    } else if mid_rebase {
        return Err("Git is still in the middle of that step, so it can't stay like this. Go back instead.".into());
    }
    let _ = std::fs::remove_file(note_path(project)?);
    Ok(())
}

/// Whether the server has commits of this branch that are no longer here, all of them yours
/// from before a change: then Push replaces them.
#[cfg(test)]
pub fn replaces_on_server(project: &Project) -> bool {
    matches!(server_state(project), Some((gone, 0, _)) if gone > 0)
}

/// Commits on the server's copy of this branch that aren't here: all of them, and how many of
/// those aren't yours from before a change (a teammate's, or pushed from another computer). When
/// that's because one side is a rebased version of the other, how the two relate.
pub fn server_state(project: &Project) -> Option<(usize, usize, Option<git::OtherVersion>)> {
    let branch = current_branch(project).ok()?;
    let remote = remote_ref(&branch);
    if !ref_exists(project, &remote) {
        return None;
    }
    let gone = read(project, &["rev-list", "--count", &remote, "^HEAD", "--"]).ok().and_then(|o| o.stdout.trim().parse::<usize>().ok()).unwrap_or(0);
    if gone == 0 {
        return Some((0, 0, None));
    }
    let server = read_ok(project, &["rev-parse", "--verify", &remote], "").unwrap_or_default();
    let foreign = git::foreign_server_commits(&Log::default(), project, &branch, server.trim()).unwrap_or(gone);
    let version = if foreign > 0 { git::other_version(project, &branch, server.trim()) } else { None };
    Some((gone, foreign, version.map(|v| git::OtherVersion { server: server.trim().to_string(), ..v })))
}

/// Brings in commits that are on the server's copy of your branch but not here, from a teammate
/// or another computer: your own commits are put on top of the server's, so nothing of anyone's
/// is dropped or overwritten. A restore point is saved first. Returns its id.
///
/// When the branch was rebased on the server, only your commits that were never pushed go on top:
/// the others are in the new version already. When it was rebased here, it's the other way round:
/// the server's commits that your version doesn't have go on top of yours.
///
/// `expect`: the server's commit the person was shown, when they were asked first.
pub fn get_server_commits(log: &Log, project: &Project, expect: Option<&str>) -> Result<String, String> {
    if let Some(i) = interrupted(project) {
        return Err(format!("An earlier step didn't finish ({}). Go back or keep it first; see the bar at the top.", i.label.trim_start_matches("Before ")));
    }
    ensure_idle(project)?;
    let branch = current_branch(project)?;
    let base = project.default_branch();
    if is_base(&branch, &base) {
        return Err(format!("You're on {base}. Update brings in its new commits."));
    }
    let remote = remote_ref(&branch);
    run_ok(log, project, &["fetch", "origin", &format!("+refs/heads/{branch}:{remote}")], "Couldn't get your branch from the server. Check your connection and try again.")?;
    // A branch rebased on the server sits on the newest base branch: without that, the base
    // branch's commits would look like the branch's own.
    let _ = run(log, project, &["fetch", "origin", &format!("+refs/heads/{base}:{}", remote_ref(&base))]);
    let server = read_ok(project, &["rev-parse", "--verify", &remote], "Couldn't read your branch on the server.")?.trim().to_string();
    if read(project, &["merge-base", "--is-ancestor", &server, "HEAD"]).is_ok_and(|o| o.ok) {
        return Err("Everything on the server is here already.".into());
    }
    if expect.is_some_and(|e| e != server) {
        return Err("Your branch on the server changed since you looked, so nothing was changed. Look again, then update.".into());
    }
    let foreign = git::foreign_server_commits(log, project, &branch, &server)?;
    let version = if foreign > 0 { git::other_version(project, &branch, &server) } else { None };
    // Agreed to a new version of the branch, and it isn't one anymore (something changed here).
    if expect.is_some() && version.is_none() {
        return Err("Your branch changed since you looked, so nothing was changed. Look again, then update.".into());
    }
    if version.as_ref().is_some_and(|v| v.newer_here() && v.server_ids.is_empty()) {
        return Err("You rebased this branch, and everything on the server is in your version. Push replaces the server's.".into());
    }
    ensure_editor_closed(project, "get the commits from the server")?;
    crate::gitui::lfs_prefetch(log, project, &server, "the commits from the server")?;
    let _running = start_running(project)?;
    let label = "Before getting the commits from the server";
    let point = save_point(log, project, &branch, label)?;
    let note = Interrupted { label: label.into(), point: point.clone(), branch: branch.clone(), ..Default::default() };
    let path = note_path(project)?;
    std::fs::write(&path, serde_json::to_string(&note).unwrap_or_default()).map_err(|e| format!("Couldn't write in the .git folder, so nothing was changed: {e}"))?;
    let result = (|| {
        // Your commits are the ones not on the base branch (after an update, its new commits
        // aren't yours to replay). Copies of commits the server has already turn empty, and Git
        // leaves them out.
        if let Some(v) = version.as_ref().filter(|v| v.newer_here()) {
            let head = read_ok(project, &["rev-parse", "HEAD"], "Couldn't read your branch.")?.trim().to_string();
            let own = Own { branch: branch.clone(), commits: vec![head.clone()], base: head };
            let todo: String = v.server_ids.iter().rev().map(|c| format!("pick {c}\n")).collect();
            return replay(log, project, &own, &todo, false);
        }
        let mine = base_ref(project);
        let upstream = if let Some(v) = &version { v.keep_after.clone() } else if ref_exists(project, &mine) { mine } else { read_ok(project, &["merge-base", "HEAD", &server], "Couldn't compare your branch with the server.")?.trim().to_string() };
        let out = run(log, project, &["-c", "rebase.updateRefs=false", "rebase", "--autostash", "--no-fork-point", "--onto", &server, &upstream])?;
        if !out.ok {
            if git_dir(project).is_ok_and(|d| d.join("rebase-merge").exists() || d.join("rebase-apply").exists()) {
                let _ = run(log, project, &["rebase", "--abort"]);
            }
            return Err(format!("Your commits and the ones on the server change the same lines or files, so they can't be put together automatically. Nothing changed.\n\n{}", out.message()));
        }
        if read(project, &["ls-files", "-u"]).is_ok_and(|o| !o.stdout.trim().is_empty()) {
            return Err("Got the commits, but your uncommitted changes didn't fit back on top. They're in the Stashes tab as \"autostash\"; the files shown as conflicts still need to be discarded or fixed.".into());
        }
        // Never lose a commit from the server: all of them must be in the branch now.
        if !read(project, &["merge-base", "--is-ancestor", &server, "HEAD"]).is_ok_and(|o| o.ok) {
            let _ = run(log, project, &["reset", "--keep", &point]);
            return Err("Git didn't keep every commit from the server, so this was undone. Nothing changed.".into());
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(&path);
    result.map(|_| point)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitui::tests::{commit_file, project, scenario, sh, write};
    use crate::gitui::{changes, history_page, push};

    fn subjects(p: &Project) -> Vec<String> {
        history_page(p, 0, 50, "", None).unwrap().commits.into_iter().map(|c| c.subject).collect()
    }

    /// Three commits of feat/x: A, B, C (newest first: C, B, A).
    fn three(name: &str) -> (PathBuf, Project, Log) {
        let work = scenario(name);
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "A.txt", b"a\n");
        commit_file(&log, &p, "B.txt", b"b\n");
        commit_file(&log, &p, "C.txt", b"c\n");
        (work, p, log)
    }

    #[test]
    fn squashes_with_gaps_and_keeps_the_files() {
        let (work, p, log) = three("rw-squash");
        let own = own_hashes(&p);
        assert_eq!(own.len(), 3);
        let tree = sh(&work, &["rev-parse", "HEAD^{tree}"]);
        // C and A, with B in between.
        squash(&log, &p, &[own[0].clone(), own[2].clone()], "A and C together", "Both of them.").unwrap();
        assert_eq!(subjects(&p)[..3], ["Change B.txt", "A and C together", "Initial"]);
        assert_eq!(sh(&work, &["log", "-1", "--skip=1", "--format=%b"]), "Both of them.");
        assert_eq!(sh(&work, &["rev-parse", "HEAD^{tree}"]), tree);
        assert!(squash(&log, &p, &[own_hashes(&p)[0].clone()], "x", "").unwrap_err().contains("two"));
        assert!(squash(&log, &p, &own_hashes(&p), "  ", "").unwrap_err().contains("summary"));
    }

    #[test]
    fn never_touches_the_base_branch() {
        let (work, p, log) = three("rw-base");
        let initial = sh(&work, &["rev-parse", "origin/develop"]);
        assert!(reword(&log, &p, &initial, "Renamed", "").unwrap_err().contains("develop"));
        assert!(squash(&log, &p, &[own_hashes(&p)[0].clone(), initial.clone()], "x", "").unwrap_err().contains("develop"));
        sh(&work, &["switch", "-q", "develop"]);
        assert!(own_hashes(&p).is_empty());
        assert!(undo(&log, &p, &initial).unwrap_err().contains("shared"));
    }

    #[test]
    fn rewords_any_commit_and_undoes_it_with_a_restore_point() {
        let (work, p, log) = three("rw-reword");
        write(&work, "Notes.txt", b"not committed\n");
        let own = own_hashes(&p);
        let point = reword(&log, &p, &own[2], "Add A", "With details.").unwrap();
        assert_eq!(subjects(&p)[..3], ["Change C.txt", "Change B.txt", "Add A"]);
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "not committed\n");
        assert_eq!(sh(&work, &["stash", "list"]), "");
        let points = restore_points(&p).unwrap();
        assert_eq!(points[0].id, point);
        assert!(points[0].label.contains("editing the message"));
        assert!(points[0].with_changes);

        restore(&log, &p, &point).unwrap();
        assert_eq!(subjects(&p)[2], "Change A.txt");
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "not committed\n");
        // Going back can be undone too.
        let again = restore_points(&p).unwrap();
        assert!(again[0].label.starts_with("Before going back"));
        restore(&log, &p, &again[0].id).unwrap();
        assert_eq!(subjects(&p)[2], "Add A");
    }

    #[test]
    fn moves_removes_and_undoes_commits() {
        let (work, p, log) = three("rw-move");
        let own = own_hashes(&p);
        reorder(&log, &p, &[own[2].clone(), own[0].clone(), own[1].clone()]).unwrap();
        assert_eq!(subjects(&p)[..3], ["Change A.txt", "Change C.txt", "Change B.txt"]);
        assert!(reorder(&log, &p, &own_hashes(&p)[..2]).unwrap_err().contains("changed meanwhile"));

        drop_commits(&log, &p, &[own_hashes(&p)[1].clone()]).unwrap();
        assert!(!work.join("C.txt").exists());
        assert_eq!(subjects(&p)[..2], ["Change A.txt", "Change B.txt"]);

        // Undo keeps the files and makes the changes uncommitted again.
        let older = own_hashes(&p)[1].clone();
        undo(&log, &p, &older).unwrap();
        assert_eq!(subjects(&p)[0], "Initial");
        assert!(work.join("A.txt").exists() && work.join("B.txt").exists());
        let mut paths: Vec<String> = changes(&p).unwrap().into_iter().map(|f| f.path).collect();
        paths.sort();
        assert_eq!(paths, ["A.txt", "B.txt"]);
        // And going back puts the commits back, with the same files.
        let point = restore_points(&p).unwrap()[0].id.clone();
        restore(&log, &p, &point).unwrap();
        assert_eq!(subjects(&p)[..2], ["Change A.txt", "Change B.txt"]);
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
    }

    #[test]
    fn removing_a_commit_refuses_when_you_changed_its_files_since() {
        let (work, p, log) = three("rw-drop-dirty");
        let own = own_hashes(&p);
        let head = sh(&work, &["rev-parse", "HEAD"]);
        // B.txt is changed by the middle commit, and edited since without committing.
        write(&work, "B.txt", b"my edit\n");
        let err = drop_commits(&log, &p, &[own[1].clone()]).unwrap_err();
        assert!(err.contains("B.txt"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        assert_eq!(std::fs::read(work.join("B.txt")).unwrap(), b"my edit\n");
        // Changes to other files don't stand in the way.
        sh(&work, &["checkout", "--", "B.txt"]);
        write(&work, "C.txt", b"other edit\n");
        drop_commits(&log, &p, &[own[1].clone()]).unwrap();
        assert_eq!(std::fs::read(work.join("C.txt")).unwrap(), b"other edit\n");
        assert!(sh(&work, &["ls-files", "-u"]).is_empty());
    }

    #[test]
    fn a_clash_changes_nothing() {
        let work = scenario("rw-clash");
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "A.txt", b"one\n");
        commit_file(&log, &p, "A.txt", b"two\n");
        commit_file(&log, &p, "A.txt", b"three\n");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        let own = own_hashes(&p);
        assert!(drop_commits(&log, &p, &[own[1].clone()]).unwrap_err().contains("Nothing changed"));
        assert!(reorder(&log, &p, &[own[1].clone(), own[0].clone(), own[2].clone()]).unwrap_err().contains("Nothing changed"));
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        assert!(git::repo_busy(&p).is_none());
        assert!(interrupted(&p).is_none());
    }

    #[test]
    fn finds_a_step_that_never_finished_and_goes_back() {
        let (work, p, log) = three("rw-crash");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        let own = own_hashes(&p);
        // Like the hub stopping halfway: a restore point and the note, then a rebase that stops.
        let point = save_point(&log, &p, "feat/x", "Before squashing 2 commits").unwrap();
        let note = Interrupted { label: "Before squashing 2 commits".into(), point, branch: "feat/x".into(), ..Default::default() };
        std::fs::write(note_path(&p).unwrap(), serde_json::to_string(&note).unwrap()).unwrap();
        let todo = format!("pick {}\nbreak\npick {}\npick {}\n", own[2], own[1], own[0]);
        std::fs::write(work.join("todo.txt"), todo).unwrap();
        let editor = format!("sequence.editor=cp '{}'", work.join("todo.txt").display().to_string().replace('\\', "/"));
        sh(&work, &["-c", &editor, "rebase", "-i", &format!("{}^", own[2])]);
        assert!(interrupted(&p).is_some_and(|i| i.mid_rebase && !i.foreign));
        // The page still loads mid-rebase, so its bar can offer to go back.
        let o = crate::gitui::overview(&p).unwrap();
        assert_eq!(o.branch, "feat/x");
        assert!(o.repo_busy.is_some() && o.interrupted.is_some());
        assert!(squash(&log, &p, &own[..2], "x", "").unwrap_err().contains("didn't finish"));
        assert!(resolve_interrupted(&log, &p, false).unwrap_err().contains("middle"));
        resolve_interrupted(&log, &p, true).unwrap();
        assert!(interrupted(&p).is_none());
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        assert!(git::repo_busy(&p).is_none());
    }

    #[test]
    fn goes_back_only_on_the_branch_the_step_was_on() {
        let (work, p, log) = three("rw-crash-other");
        let point = save_point(&log, &p, "feat/x", "Before squashing 2 commits").unwrap();
        let note = Interrupted { label: "Before squashing 2 commits".into(), point, branch: "feat/x".into(), ..Default::default() };
        std::fs::write(note_path(&p).unwrap(), serde_json::to_string(&note).unwrap()).unwrap();
        sh(&work, &["switch", "-q", "-c", "feat/y"]);
        assert!(resolve_interrupted(&log, &p, true).unwrap_err().contains("Switch back to feat/x"));
        assert!(interrupted(&p).is_some());
        sh(&work, &["switch", "-q", "feat/x"]);
        resolve_interrupted(&log, &p, true).unwrap();
        assert!(interrupted(&p).is_none());
    }

    /// A file another program holds open can't be replaced on Windows, so going back fails on
    /// a clean tree. Your own older stash must stay where it is.
    #[cfg(windows)]
    #[test]
    fn a_failed_restore_never_takes_an_older_stash() {
        let (work, p, log) = three("rw-held");
        let point = save_point(&log, &p, "feat/x", "Before x").unwrap();
        undo(&log, &p, &own_hashes(&p)[0]).unwrap();
        sh(&work, &["checkout", "--", "."]);
        sh(&work, &["clean", "-fdq"]);
        write(&work, "Mine.txt", b"my stash\n");
        sh(&work, &["stash", "push", "-u", "-m", "my own stash"]);
        // C.txt comes back with the restore point; something holds a file in its way.
        write(&work, "C.txt", b"held\n");
        sh(&work, &["add", "C.txt"]);
        sh(&work, &["commit", "-qm", "C held"]);
        // Shared for reading only, like an editor or a virus scanner might hold it.
        use std::os::windows::fs::OpenOptionsExt;
        let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(work.join("C.txt")).unwrap();
        let err = restore(&log, &p, &point).unwrap_err();
        drop(held);
        assert!(err.contains("Nothing changed"), "{err}");
        assert!(sh(&work, &["stash", "list"]).contains("my own stash"));
        assert!(!work.join("Mine.txt").exists());
    }

    #[test]
    fn offers_to_go_back_from_another_programs_rebase() {
        let (work, p, log) = three("rw-foreign");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        let own = own_hashes(&p);
        let todo = format!("pick {}\nbreak\npick {}\npick {}\n", own[2], own[1], own[0]);
        std::fs::write(work.join("todo.txt"), todo).unwrap();
        let editor = format!("sequence.editor=cp '{}'", work.join("todo.txt").display().to_string().replace('\\', "/"));
        sh(&work, &["-c", &editor, "rebase", "-i", &format!("{}^", own[2])]);
        let o = crate::gitui::overview(&p).unwrap();
        let i = o.interrupted.unwrap();
        assert!(i.foreign && i.mid_rebase && i.point.is_empty());
        assert_eq!((o.branch.as_str(), i.branch.as_str()), ("feat/x", "feat/x"));
        assert!(resolve_interrupted(&log, &p, false).unwrap_err().contains("another program"));
        resolve_interrupted(&log, &p, true).unwrap();
        assert!(interrupted(&p).is_none());
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        assert!(git::repo_busy(&p).is_none());
    }

    #[test]
    fn another_programs_rebase_on_another_branch_isnt_hidden_by_a_kept_note() {
        let (work, p, log) = three("rw-foreign-note");
        // A step on feat/x was cut off and undone outside; the note stays for feat/x.
        let note = Interrupted { label: "Before editing the message of C".into(), point: "refs/heads/feat/x".into(), branch: "feat/x".into(), ..Default::default() };
        std::fs::write(note_path(&p).unwrap(), serde_json::to_string(&note).unwrap()).unwrap();
        sh(&work, &["switch", "-q", "-c", "feat/y"]);
        commit_file(&log, &p, "Y.txt", b"y\n");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        sh(&work, &["-c", "sequence.editor=sed -i -e '1a break'", "rebase", "-i", "HEAD~2"]);
        let i = interrupted(&p).unwrap();
        assert!(i.foreign && i.mid_rebase && i.branch == "feat/y", "{i:?}");
        resolve_interrupted(&log, &p, true).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        // Then the note is back, for its own branch.
        let i = interrupted(&p).unwrap();
        assert!(!i.foreign && !i.mid_rebase && i.branch == "feat/x", "{i:?}");
    }

    #[test]
    fn push_replaces_changed_commits_on_the_server_but_not_a_teammates() {
        let (work, p, log) = three("rw-push");
        push(&log, &p).unwrap();
        let own = own_hashes(&p);
        squash(&log, &p, &own[..2], "B and C", "").unwrap();
        assert!(replaces_on_server(&p));
        push(&log, &p).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));
        assert!(!replaces_on_server(&p));

        // A teammate's commit on the branch on the server blocks replacing it.
        let other = work.parent().unwrap().join("other");
        sh(work.parent().unwrap(), &["clone", "-q", "-b", "feat/x", work.parent().unwrap().join("origin.git").to_str().unwrap(), "other"]);
        sh(&other, &["config", "user.name", "Mate"]);
        sh(&other, &["config", "user.email", "mate@example.com"]);
        write(&other, "Mate.txt", b"mine\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Teammate's work"]);
        sh(&other, &["push", "-q", "origin", "feat/x"]);
        reword(&log, &p, &own_hashes(&p)[0], "B and C, renamed", "").unwrap();
        assert!(push(&log, &p).is_err());
        assert!(sh(&other, &["ls-remote", "origin", "feat/x"]).starts_with(&sh(&other, &["rev-parse", "HEAD"])));
    }
    /// A clone of origin on feat/x, as a teammate.
    fn mate(work: &std::path::Path) -> PathBuf {
        let other = work.parent().unwrap().join("other");
        if !other.exists() {
            sh(work.parent().unwrap(), &["clone", "-q", "-b", "feat/x", work.parent().unwrap().join("origin.git").to_str().unwrap(), "other"]);
            sh(&other, &["config", "user.name", "Mate"]);
            sh(&other, &["config", "user.email", "mate@example.com"]);
        }
        other
    }

    #[test]
    fn gets_a_teammates_commits_without_dropping_any() {
        let (work, p, log) = three("rw-get");
        push(&log, &p).unwrap();
        let other = mate(&work);
        write(&other, "Mate.txt", b"mine\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Teammate's work"]);
        sh(&other, &["push", "-q", "origin", "feat/x"]);
        let theirs = sh(&other, &["rev-parse", "HEAD"]);
        commit_file(&log, &p, "D.txt", b"d\n");
        write(&work, "Notes.txt", b"uncommitted\n");
        sh(&work, &["fetch", "-q", "origin"]);
        assert!(push(&log, &p).unwrap_err().contains("Update first"));
        assert_eq!(server_state(&p).map(|s| (s.0, s.1, s.2.is_none())), Some((1, 1, true)));

        let point = get_server_commits(&log, &p, None).unwrap();
        // The teammate's commit is in the branch, unchanged, with yours on top.
        assert!(sh(&work, &["merge-base", "--is-ancestor", &theirs, "HEAD"]).is_empty());
        assert_eq!(subjects(&p)[..2], ["Change D.txt", "Teammate's work"]);
        assert_eq!(std::fs::read(work.join("Notes.txt")).unwrap(), b"uncommitted\n");
        assert!(restore_points(&p).unwrap().iter().any(|r| r.id == point));
        assert!(interrupted(&p).is_none());
        push(&log, &p).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));
        assert!(get_server_commits(&log, &p, None).unwrap_err().contains("here already"));
    }

    /// Rebases onto develop like another program would, with copies that are clearly newer.
    fn rebase_elsewhere(dir: &std::path::Path) {
        sh(dir, &["fetch", "-q", "origin"]);
        let out = std::process::Command::new("git").args(["rebase", "-q", "--no-fork-point", "origin/develop"]).current_dir(dir).env("GIT_COMMITTER_DATE", "2099-01-01T00:00:00Z").output().unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    #[test]
    fn a_branch_rebased_here_replaces_the_servers_only_when_asked() {
        let (work, p, log) = three("rw-here");
        push(&log, &p).unwrap();
        let old = sh(&work, &["rev-parse", "HEAD"]);
        teammate_develop(&work);
        rebase_elsewhere(&work);
        let v = server_state(&p).unwrap().2.unwrap();
        assert!(v.newer_here() && v.server_only.is_empty());
        assert_eq!(v.server, old);
        assert!(push(&log, &p).unwrap_err().contains("Push and replace"));
        assert!(get_server_commits(&log, &p, None).unwrap_err().contains("your version"));
        assert_eq!(sh(&work, &["ls-remote", "origin", "refs/heads/feat/x"]).split('\t').next(), Some(old.as_str()));

        assert!(crate::gitui::push_and_replace(&log, &p, &sh(&work, &["rev-parse", "HEAD"])).is_err(), "not the commit that was shown");
        crate::gitui::push_and_replace(&log, &p, &old).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));
        // What the server had can be brought back.
        let point = restore_points(&p).unwrap().into_iter().find(|r| r.label.starts_with("The server's version")).unwrap();
        assert_eq!(sh(&work, &["rev-parse", &point.id]), old);
        assert!(server_state(&p).unwrap().2.is_none());
    }

    #[test]
    fn a_teammates_commit_on_the_old_version_goes_on_top_of_the_rebased_one() {
        let (work, p, log) = three("rw-here-mate");
        push(&log, &p).unwrap();
        let other = mate(&work);
        teammate_develop(&work);
        rebase_elsewhere(&work);
        write(&other, "Mate.txt", b"mine\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Teammate's work"]);
        sh(&other, &["push", "-q", "origin", "feat/x"]);
        sh(&work, &["fetch", "-q", "origin"]);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(push(&log, &p).unwrap_err().contains("Update first"));
        write(&work, "Notes.txt", b"uncommitted\n");
        get_server_commits(&log, &p, None).unwrap();
        assert_eq!(subjects(&p)[0], "Teammate's work");
        assert_eq!(sh(&work, &["rev-parse", "HEAD^"]), before);
        assert_eq!(sh(&work, &["log", "-1", "--format=%an"]), "Mate");
        assert!(work.join("Notes.txt").is_file() && interrupted(&p).is_none());
    }

    #[test]
    fn a_branch_rebased_on_the_server_only_gets_your_unpushed_commits_on_top() {
        let (work, p, log) = three("rw-server");
        push(&log, &p).unwrap();
        let other = mate(&work);
        teammate_develop(&work);
        rebase_elsewhere(&other);
        sh(&other, &["push", "-q", "--force", "origin", "feat/x"]);
        commit_file(&log, &p, "D.txt", b"d\n");
        sh(&work, &["fetch", "-q", "origin"]);
        let old = sh(&work, &["rev-parse", "HEAD"]);
        let server = sh(&other, &["rev-parse", "HEAD"]);
        let v = server_state(&p).unwrap().2.unwrap();
        assert!(!v.newer_here());
        assert!(push(&log, &p).is_err());
        assert!(crate::gitui::push_and_replace(&log, &p, &server).is_err(), "never puts the old version back");
        assert!(get_server_commits(&log, &p, Some(&old)).is_err(), "not the commit that was shown");
        let point = get_server_commits(&log, &p, Some(&server)).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD^"]), server);
        assert_eq!(subjects(&p)[0], "Change D.txt");
        assert_eq!(sh(&work, &["rev-parse", &point]), old);
        push(&log, &p).unwrap();
    }

    #[test]
    fn getting_commits_that_clash_changes_nothing() {
        let (work, p, log) = three("rw-get-clash");
        push(&log, &p).unwrap();
        let other = mate(&work);
        write(&other, "C.txt", b"theirs\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Teammate edits C"]);
        sh(&other, &["push", "-q", "origin", "feat/x"]);
        commit_file(&log, &p, "C.txt", b"mine\n");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        assert!(get_server_commits(&log, &p, None).unwrap_err().contains("Nothing changed"));
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        assert!(git::repo_busy(&p).is_none() && interrupted(&p).is_none());
    }

    #[test]
    fn restore_points_never_push_out_the_backup_of_pushed_commits() {
        let (work, p, log) = three("rw-evict");
        push(&log, &p).unwrap();
        // An update from develop without pushing: the hub backs up the pushed commits first.
        teammate_develop(&work);
        let old = format!("{}20200101-000000", backup_dir("feat/x"));
        sh(&work, &["update-ref", &old, "HEAD"]);
        sh(&work, &["rebase", "-q", "origin/develop"]);
        for i in 0..KEEP + 2 {
            reword(&log, &p, &own_hashes(&p)[0], &format!("C, take {i}"), "").unwrap();
        }
        assert!(ref_exists(&p, &old));
        assert_eq!(server_state(&p).map(|s| s.1), Some(0));
        push(&log, &p).unwrap();
    }

    #[test]
    fn branches_with_similar_names_keep_their_own_restore_points() {
        let (work, p, log) = three("rw-names");
        reword(&log, &p, &own_hashes(&p)[0], "C on feat/x", "").unwrap();
        assert_eq!(restore_points(&p).unwrap().len(), 1);
        // feat-x shares nothing with feat/x.
        sh(&work, &["switch", "-q", "-c", "feat-x", "origin/develop"]);
        commit_file(&log, &p, "Other.txt", b"o\n");
        assert!(restore_points(&p).unwrap().is_empty());
        let theirs = format!("{}x", backup_dir("feat/x"));
        assert!(restore(&log, &p, &theirs).is_err());
    }

    #[test]
    fn finds_restore_points_in_the_older_folder() {
        let (work, p, log) = three("rw-legacy");
        let head = sh(&work, &["rev-parse", "HEAD"]);
        let old = "refs/ue-dev-hub/backups/feat-x/20200101-000000000";
        sh(&work, &["update-ref", old, "HEAD~1"]);
        assert_eq!(restore_points(&p).unwrap()[0].id, old);
        restore(&log, &p, old).unwrap();
        // Saving a point moves the older folder's points into the branch's own.
        assert!(!ref_exists(&p, old));
        let points = restore_points(&p).unwrap();
        assert!(points.iter().all(|r| r.id.starts_with(&backup_dir("feat/x"))), "{points:?}");
        restore(&log, &p, &points[0].id).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), head);
        // While a branch called feat-x exists, the older folder is its own.
        sh(&work, &["update-ref", old, "HEAD"]);
        sh(&work, &["branch", "feat-x"]);
        assert!(restore_points(&p).unwrap().iter().all(|r| r.id != old));
    }

    fn teammate_develop(work: &std::path::Path) {
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["pull", "-q", "origin", "develop"]);
        write(&seed, "Dev.txt", b"dev\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Develop moves"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(work, &["fetch", "-q", "origin"]);
    }

    #[test]
    fn finds_squashed_commits_whose_lines_a_later_one_rewrote() {
        let work = scenario("rw-squash-rewrite");
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "S.txt", b"one\n");
        commit_file(&log, &p, "S.txt", b"two\n");
        let pr = own_hashes(&p);
        // "Squash and merge" of both: develop only has the second version.
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["pull", "-q", "origin", "develop"]);
        write(&seed, "S.txt", b"two\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "S (#1)"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        let target = "refs/remotes/origin/develop";
        // With 0, 1 and 2 new commits on top, the pull request's commits are found every time.
        assert_eq!(squashed_into(&p, target, "HEAD"), pr);
        commit_file(&log, &p, "E1.txt", b"e\n");
        assert_eq!(squashed_into(&p, target, "HEAD"), pr);
        commit_file(&log, &p, "E2.txt", b"e\n");
        assert_eq!(squashed_into(&p, target, "HEAD"), pr);
        // A new commit that changes the file again isn't on develop.
        commit_file(&log, &p, "S.txt", b"three\n");
        assert_eq!(squashed_into(&p, target, "HEAD"), pr);
        let r = crate::gitui::pull(&log, &p, false).unwrap();
        assert!(r["backup"].as_str().is_some_and(|b| !b.is_empty()), "{r}");
        assert_eq!(subjects(&p)[..4], ["Change S.txt", "Change E2.txt", "Change E1.txt", "S (#1)"]);
    }

    #[test]
    fn commits_squashed_into_the_base_branch_are_dropped_by_updating() {
        let (work, p, log) = three("rw-squashed");
        push(&log, &p).unwrap();
        // GitHub's "Squash and merge" of A and B: one new commit on develop with both changes,
        // then another commit on develop.
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["fetch", "-q", "origin"]);
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["reset", "-q", "--hard", "origin/develop"]);
        write(&seed, "A.txt", b"a\n");
        write(&seed, "B.txt", b"b\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["-c", "user.name=GitHub", "commit", "-qm", "A and B (#1)"]);
        write(&seed, "Dev.txt", b"dev\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Develop moves"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);

        let own = own_hashes(&p);
        assert_eq!(own.len(), 1, "only C is still the branch's own");
        let squashed = landed(&p);
        assert_eq!(squashed.len(), 2);
        assert!(!squashed.contains(&own[0]));

        let r = crate::gitui::pull(&log, &p, true).unwrap();
        assert!(r["pushed"] == true, "{r}");
        assert_eq!(subjects(&p)[..3], ["Change C.txt", "Develop moves", "A and B (#1)"]);
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));
        assert!(landed(&p).is_empty());
        assert!(git::repo_busy(&p).is_none() && interrupted(&p).is_none());
    }

    #[test]
    fn commits_merged_as_copies_count_as_on_the_base_branch() {
        let (work, p, log) = three("rw-landed");
        push(&log, &p).unwrap();
        // GitHub's "Rebase and merge": A and B land on develop as copies with new hashes.
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["fetch", "-q", "origin"]);
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["reset", "-q", "--hard", "origin/develop"]);
        let own = own_hashes(&p);
        sh(&seed, &["-c", "user.name=GitHub", "cherry-pick", &own[2], &own[1]]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);

        let landed = landed(&p);
        assert!(landed.contains(&own[2]) && landed.contains(&own[1]) && !landed.contains(&own[0]));
        assert_eq!(own_hashes(&p), vec![own[0].clone()]);
        assert_eq!(history_page(&p, 0, 50, "", None).unwrap().landed.len(), 2);
        assert!(reword(&log, &p, &own[1], "Not mine anymore", "").unwrap_err().contains("develop"));
        reword(&log, &p, &own[0], "Still mine", "").unwrap();
        assert_eq!(subjects(&p)[0], "Still mine");
    }

}
