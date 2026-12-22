//! The Git page: changed files, commits, pushing, branches, stashes and history.
//!
//! Team rules are enforced here, not only in the UI: no commits on the base branch, no merge
//! commits, no force push over someone else's work, no commits of files someone else has
//! locked, and nothing while Git is busy.

use crate::hub::git::{self, Commit};
use crate::hub::{Log, Project, config, proc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Diffs bigger than this are cut off, so a huge generated file can't freeze the page.
const MAX_DIFF: usize = 300_000;
/// Moving big art files can take hours, so a push or download is only stopped once it shows
/// no progress for this long.
const TRANSFER_IDLE: Duration = Duration::from_secs(5 * 60);

/// Every Git call from this page treats file names literally (a file called `Tex[1].png` must
/// never match `Tex1.png`), and reads never take `index.lock`, so refreshing the page can't
/// make another Git program fail.
const GLOBAL_ARGS: &[&str] = &["--literal-pathspecs", "--no-optional-locks"];

pub(crate) fn run(log: &Log, project: &Project, args: &[&str]) -> Result<proc::Output, String> {
    let mut all = GLOBAL_ARGS.to_vec();
    all.extend_from_slice(args);
    git::git(log, project, &all)
}

/// `args` as `run` passes them to Git, for an error's details.
fn all_args<'a>(args: &[&'a str]) -> Vec<&'a str> {
    GLOBAL_ARGS.iter().copied().chain(args.iter().copied()).collect()
}

pub(crate) fn run_ok(log: &Log, project: &Project, args: &[&str], error: &str) -> Result<proc::Output, String> {
    let out = run(log, project, args)?;
    if out.ok { Ok(out) } else { Err(git::failure(error, &all_args(args), &out)) }
}

fn quiet() -> Log {
    Log::default()
}

/// Read-only Git call that doesn't write to the console.
pub(crate) fn read(project: &Project, args: &[&str]) -> Result<proc::Output, String> {
    run(&quiet(), project, args)
}

pub(crate) fn read_ok(project: &Project, args: &[&str], error: &str) -> Result<String, String> {
    Ok(run_ok(&quiet(), project, args, error)?.stdout)
}

/// Like `read_ok`, but the output isn't trimmed. For diffs, and for `-z` lists: trimming would
/// cut a space off the first or last file name.
pub(crate) fn read_raw(project: &Project, args: &[&str], error: &str) -> Result<String, String> {
    let mut all = GLOBAL_ARGS.to_vec();
    all.extend_from_slice(args);
    let out = git::git_raw(project, &all)?;
    if out.ok { Ok(out.stdout) } else { Err(git::failure(error, &all, &out)) }
}

/// The other worktree of this repository that has `branch` checked out, if one does. Git keeps a
/// branch in one worktree at a time, so it can't be switched to or deleted here meanwhile.
pub(crate) fn worktree_with(project: &Project, branch: &str) -> Option<PathBuf> {
    let out = read_ok(project, &["worktree", "list", "--porcelain"], "").ok()?;
    let full = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let here = full(&project.root);
    let mut path = None;
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = Some(PathBuf::from(p));
        } else if line.strip_prefix("branch refs/heads/") == Some(branch)
            && let Some(p) = path.take()
            && full(&p) != here
        {
            return Some(p);
        }
    }
    None
}

/// Like `run`, but its output reaches the page while it runs, so a step that replays commits can
/// show how far it is (Git prints "Rebasing (3/7)").
pub(crate) fn run_shown(log: &Log, project: &Project, args: &[&str]) -> Result<proc::Output, String> {
    log.info(format!("> git {}", args.join(" ")));
    let mut cmd = proc::command("git");
    cmd.args(GLOBAL_ARGS).args(args).current_dir(&project.root);
    let (ok, lines) = proc::stream(log, cmd, None, |_| true)?;
    Ok(proc::Output { ok, stdout: String::new(), stderr: lines.join("\n").trim().to_string() })
}

/// Runs a long Git transfer, like a push with big art files, showing its progress in the log.
/// It's only stopped when it shows no progress for `TRANSFER_IDLE`, never for taking long.
fn run_streamed(log: &Log, project: &Project, args: &[&str], error: &str) -> Result<(), String> {
    log.info(format!("> git {}", args.join(" ")));
    let mut cmd = proc::command("git");
    // Git LFS only reports upload progress to a terminal unless asked to.
    cmd.args(GLOBAL_ARGS).args(args).current_dir(&project.root).env("GIT_LFS_FORCE_PROGRESS", "1");
    let (ok, lines) = proc::stream(log, cmd, Some(TRANSFER_IDLE), |_| true).map_err(|e| ue_dev_hub_addon::cmd::with_details(error, &e))?;
    if ok {
        return Ok(());
    }
    let mut tail: Vec<&str> = lines.iter().rev().filter(|l| !l.trim().is_empty()).take(8).map(String::as_str).collect();
    tail.reverse();
    let out = proc::Output { ok: false, stdout: String::new(), stderr: tail.join("\n") };
    Err(git::failure(error, args, &out))
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    /// The old path of a renamed file.
    pub orig_path: Option<String>,
    /// "M" changed, "A" added, "D" deleted, "R" renamed, "U" new (untracked), "C" conflicted.
    pub kind: String,
    /// Some or all of the change is staged for the next commit.
    pub staged: bool,
    /// Some or all of the change isn't staged.
    pub unstaged: bool,
    /// Unreal assets and other Git LFS files, which have no text diff.
    pub binary: bool,
    /// A submodule with changes inside it, which this page can't discard.
    pub submodule: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    /// The top of the repository, which every file path is relative to.
    pub root: String,
    pub branch: String,
    pub base_branch: String,
    pub on_base: bool,
    pub branches: Vec<String>,
    /// The branch exists on the server.
    pub on_server: bool,
    /// Commits here that aren't on the server yet.
    pub ahead: usize,
    /// New commits on the base branch since the last check.
    pub incoming: usize,
    /// An update only moves this branch forward: every commit here is on the base branch
    /// already, so there's nothing to rebase or merge.
    pub fast_forward: bool,
    pub files: Vec<FileChange>,
    pub repo_busy: Option<String>,
    pub editor_running: bool,
    /// "merge" or "rebase". The Git page only updates by rebasing, or by moving forward.
    pub strategy: String,
    /// "ask", "always" or "never".
    pub push_policy: String,
    /// A change to the history that never finished.
    pub interrupted: Option<crate::rewrite::Interrupted>,
    /// The server has commits of this branch that were changed here: Push replaces them.
    pub replaces_on_server: bool,
    /// Commits on the server's copy of the branch that aren't here and aren't yours from before
    /// a change: a teammate's, or pushed from another computer. Push and Update wait for them.
    pub server_only: usize,
    /// Set when the branch was rebased outside this page, here or on the server, and the other
    /// side still has the version from before.
    pub version: Option<git::OtherVersion>,
    /// Commits of this branch that are on the base branch already as copies.
    pub landed: usize,
    /// An older commit is checked out instead of a branch.
    pub detached: Option<Detached>,
}

/// A commit checked out on its own, to look at an older version of the project.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Detached {
    pub hash: String,
    pub full: String,
    pub subject: String,
    /// The branch it was checked out from, to go back to.
    pub back_to: Option<String>,
}

fn detached_from_path(project: &Project) -> Result<PathBuf, String> {
    let dir = git_dir(project)?.join("ue-dev-hub");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't write in the .git folder: {e}"))?;
    Ok(dir.join("detached-from"))
}

/// The commit checked out on its own, if HEAD isn't on a branch and Git isn't in the middle of
/// something else (an unfinished rebase also leaves HEAD without a branch).
pub fn detached(project: &Project) -> Option<Detached> {
    if git::repo_busy(project).is_some() || read(project, &["symbolic-ref", "-q", "HEAD"]).is_ok_and(|o| o.ok) {
        return None;
    }
    let out = read_ok(project, &["log", "-1", "--format=%H%x1f%h%x1f%s", "HEAD", "--"], "").ok()?;
    let mut f = out.trim().splitn(3, '\u{1f}');
    let (full, hash, subject) = (f.next()?.to_string(), f.next()?.to_string(), f.next().unwrap_or("").to_string());
    let back_to = detached_from_path(project).ok().and_then(|p| std::fs::read_to_string(p).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    Some(Detached { hash, full, subject, back_to })
}

/// Checks out a commit on its own, to look at the project as it was then. The branch it came
/// from is remembered, so the page can offer to go back. Refused with uncommitted changes, so
/// nothing gets mixed into the old version or lost.
/// `pr`: the pull request the commit is from. When it isn't on this computer yet, the pull
/// request is fetched first (GitHub keeps every one under refs/pull/<n>/head).
pub fn checkout_commit(log: &Log, project: &Project, hash: &str, pr: Option<u64>) -> Result<Vec<String>, String> {
    check_hash(hash)?;
    ensure_idle(project)?;
    let have = |h: &str| read(project, &["rev-parse", "--verify", "--quiet", &format!("{h}^{{commit}}")]).is_ok_and(|o| o.ok);
    if !have(hash)
        && let Some(n) = pr
    {
        let refspec = format!("+refs/pull/{n}/head:refs/ue-dev-hub/pull/{n}");
        run_ok(log, project, &["fetch", "origin", &refspec], "Couldn't get the pull request's commits from the server. Check your connection and try again.")?;
    }
    let full = read_ok(project, &["rev-parse", "--verify", "--quiet", &format!("{hash}^{{commit}}")], "That commit isn't on this computer or the server anymore.")?.trim().to_string();
    if !changes(project)?.is_empty() {
        return Err("You have uncommitted changes. Commit or stash them first, so they don't get mixed into the older version.".into());
    }
    ensure_editor_closed(project, "check out another version")?;
    // Jumping from one old commit to another keeps the branch from before the first.
    if let Ok(branch) = current_branch(project) {
        std::fs::write(detached_from_path(project)?, &branch).map_err(|e| format!("Couldn't write in the .git folder: {e}"))?;
    }
    let short: String = full.chars().take(9).collect();
    lfs_prefetch(log, project, &full, &short)?;
    let out = run(log, project, &["switch", "--detach", &full])?;
    let here = read_ok(project, &["rev-parse", "HEAD"], "")?;
    if here.trim() != full {
        return Err(format!("Couldn't check out that commit.\n\n{}", out.message()));
    }
    let mut warnings = vec![];
    if !out.ok {
        warnings.push(format!("Checked out {short}, but a Git hook reported a problem:\n\n{}", out.message()));
    }
    warnings.extend(git::update_submodules(log, project));
    Ok(warnings)
}

/// Goes back from a commit checked out on its own to the branch it came from.
pub fn leave_detached(log: &Log, project: &Project) -> Result<Vec<String>, String> {
    let d = detached(project).ok_or("You're on a branch already.")?;
    let branch = d.back_to.ok_or("The hub doesn't know which branch you came from. Pick one in the branch menu.")?;
    switch_branch(log, project, &branch)
}

pub(crate) fn has_head(project: &Project) -> bool {
    read(project, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok_and(|o| o.ok)
}

/// The current branch, also before its first commit.
pub(crate) fn current_branch(project: &Project) -> Result<String, String> {
    let out = read(project, &["symbolic-ref", "--short", "-q", "HEAD"])?;
    if out.ok && !out.stdout.is_empty() {
        return Ok(out.stdout);
    }
    if !read(project, &["rev-parse", "--git-dir"]).is_ok_and(|o| o.ok) {
        return Err("This folder isn't a Git repository.".into());
    }
    Err("You're not on a branch right now (detached HEAD). Switch to a branch in your Git program first.".into())
}

/// Branch names are case-insensitive on Windows, so `Develop` is the base branch too.
pub fn is_base(branch: &str, base: &str) -> bool {
    branch.eq_ignore_ascii_case(base)
}

/// Refuses while another program uses Git, or a rebase or merge is unfinished.
pub(crate) fn ensure_idle(project: &Project) -> Result<(), String> {
    match git::repo_busy(project) {
        Some(busy) => Err(busy),
        None => Ok(()),
    }
}

/// Refuses steps that rewrite files while Unreal Editor holds them open.
pub(crate) fn ensure_editor_closed(project: &Project, what: &str) -> Result<(), String> {
    if project.editor_running() {
        return Err(format!("Unreal Editor is open. Save your work and close it before you {what}, so it doesn't hold or overwrite the files that change."));
    }
    Ok(())
}

/// Finding the editor's command line is slow, and the page refreshes often, so the answer for
/// the overview is reused for a few seconds. Steps that change files always check afresh.
static EDITOR_SEEN: Mutex<Option<(Instant, PathBuf, bool)>> = Mutex::new(None);

fn editor_running_cached(project: &Project) -> bool {
    let mut seen = EDITOR_SEEN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, path, running)) = seen.as_ref()
        && at.elapsed() < Duration::from_secs(5)
        && *path == project.uproject
    {
        return *running;
    }
    let running = project.editor_running();
    *seen = Some((Instant::now(), project.uproject.clone(), running));
    running
}

/// A file name that isn't valid UTF-8 reaches the page with replacement characters, so it no
/// longer names the real file. Such files are refused instead of changing the wrong thing.
pub fn is_unreadable_name(path: &str) -> bool {
    path.contains('\u{FFFD}')
}

fn check_paths(paths: &[String]) -> Result<(), String> {
    if let Some(bad) = paths.iter().find(|p| is_unreadable_name(p)) {
        return Err(format!("The name of '{bad}' uses characters the hub can't read, so it can't change this file. Rename it, or use another Git program for it."));
    }
    match paths.iter().find(|p| !config::is_inside(p)) {
        Some(bad) => Err(format!("'{bad}' isn't a file inside the project.")),
        None if paths.is_empty() => Err("No files given.".into()),
        None => Ok(()),
    }
}

fn is_asset(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".uasset") || lower.ends_with(".umap")
}

/// Which of `paths` Git LFS stores, asked in batches so long lists fit on a command line.
fn lfs_paths(project: &Project, paths: &[&str]) -> HashSet<String> {
    let mut found = HashSet::new();
    for chunk in paths.chunks(200) {
        let mut args = vec!["check-attr", "-z", "filter", "--"];
        args.extend_from_slice(chunk);
        let Ok(out) = read_raw(project, &args, "") else { continue };
        // -z output: path NUL attribute NUL value NUL ...
        let parts: Vec<&str> = out.split('\0').collect();
        for triple in parts.chunks(3) {
            if let [path, _, value] = triple
                && *value == "lfs"
            {
                found.insert(path.to_string());
            }
        }
    }
    found
}

/// Assets and anything Git LFS stores, which `git diff` would only show as a pointer.
fn is_binary_path(project: &Project, path: &str) -> bool {
    is_asset(path) || lfs_paths(project, &[path]).contains(path)
}

/// Parses `git status --porcelain=v2 -z --untracked-files=all`.
pub fn parse_status(out: &str) -> Vec<FileChange> {
    let mut files = vec![];
    let mut parts = out.split('\0').filter(|s| !s.is_empty());
    while let Some(entry) = parts.next() {
        let (xy, sub, path, orig) = match entry.as_bytes().first() {
            Some(b'1') => {
                let f: Vec<&str> = entry.splitn(9, ' ').collect();
                (f.get(1).copied(), f.get(2).copied(), f.get(8).copied(), None)
            }
            Some(b'2') => {
                let f: Vec<&str> = entry.splitn(10, ' ').collect();
                (f.get(1).copied(), f.get(2).copied(), f.get(9).copied(), parts.next())
            }
            Some(b'u') => {
                let f: Vec<&str> = entry.splitn(11, ' ').collect();
                (Some("UU"), f.get(2).copied(), f.get(10).copied(), None)
            }
            Some(b'?') => (Some("??"), None, entry.get(2..), None),
            _ => continue,
        };
        let (Some(xy), Some(path)) = (xy, path) else { continue };
        let mut chars = xy.chars();
        let (x, y) = (chars.next().unwrap_or('.'), chars.next().unwrap_or('.'));
        let kind = match (entry.as_bytes()[0], if x != '.' { x } else { y }) {
            (b'?', _) => "U",
            (b'u', _) => "C",
            (_, 'A' | 'C') => "A",
            (_, 'D') => "D",
            (_, 'R') => "R",
            _ => "M",
        };
        let plain = kind == "U" || kind == "C";
        files.push(FileChange {
            path: path.to_string(),
            orig_path: orig.map(str::to_string),
            kind: kind.into(),
            staged: !plain && x != '.',
            unstaged: plain || y != '.',
            binary: is_asset(path),
            submodule: sub.is_some_and(|s| s.starts_with('S')),
        });
    }
    files
}

pub fn changes(project: &Project) -> Result<Vec<FileChange>, String> {
    let out = read_raw(project, &["status", "--porcelain=v2", "-z", "--untracked-files=all"], "Couldn't read your changes.")?;
    let mut files = parse_status(&out);
    let others: Vec<&str> = files.iter().filter(|f| !f.binary && !f.submodule).map(|f| f.path.as_str()).collect();
    let lfs = lfs_paths(project, &others);
    for f in &mut files {
        f.binary |= lfs.contains(&f.path);
    }
    Ok(files)
}

/// Full ref names, cut here: `refname:short` turns a branch into "heads/x" when a tag is also
/// called "x".
fn local_branches(project: &Project) -> Result<Vec<String>, String> {
    let out = read_ok(project, &["for-each-ref", "--format=%(refname)", "refs/heads"], "Couldn't list the branches.")?;
    Ok(out.lines().filter_map(|l| l.strip_prefix("refs/heads/")).filter(|l| !l.is_empty()).map(str::to_string).collect())
}

pub(crate) fn ref_exists(project: &Project, r: &str) -> bool {
    read(project, &["rev-parse", "--verify", "--quiet", r]).is_ok_and(|o| o.ok)
}

pub(crate) fn remote_ref(branch: &str) -> String {
    format!("refs/remotes/origin/{branch}")
}

/// Where the base branch's latest commits are: the server's copy, if it's known. Full ref
/// names, so a local branch called "origin/develop" can't stand in for it.
pub(crate) fn base_ref(project: &Project) -> String {
    let base = project.default_branch();
    let remote = remote_ref(&base);
    if ref_exists(project, &remote) { remote } else { format!("refs/heads/{base}") }
}

pub(crate) fn count_revs(project: &Project, revs: &[String]) -> Result<usize, String> {
    let mut args = vec!["rev-list", "--count"];
    args.extend(revs.iter().map(String::as_str));
    // "--" so a file called HEAD can't be taken for the revision.
    args.push("--");
    let out = read_ok(project, &args, "Couldn't compare your branch with the server.")?;
    out.trim().parse().map_err(|_| format!("Git gave an unexpected answer: {out}"))
}

/// The commits here that aren't on the server yet: not on your branch there, and not on the
/// base branch either (after an update, the team's new commits aren't yours to push).
pub(crate) fn unpushed_revs(project: &Project, branch: &str) -> Vec<String> {
    let mut revs = vec!["HEAD".to_string()];
    let remote = remote_ref(branch);
    if ref_exists(project, &remote) {
        revs.push(format!("^{remote}"));
    }
    let base = base_ref(project);
    if ref_exists(project, &base) && !revs.contains(&format!("^{base}")) {
        revs.push(format!("^{base}"));
    }
    revs
}

/// The branches here and on the server, from one Git call instead of one per question.
struct Refs(HashSet<String>);

impl Refs {
    fn read(project: &Project) -> Result<Refs, String> {
        let out = read_ok(project, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"], "Couldn't list the branches.")?;
        Ok(Refs(out.lines().filter(|l| !l.is_empty()).map(str::to_string).collect()))
    }

    fn has(&self, full_name: &str) -> bool {
        self.0.contains(full_name)
    }

    fn local_branches(&self) -> Vec<String> {
        let mut out: Vec<String> = self.0.iter().filter_map(|r| r.strip_prefix("refs/heads/")).filter(|b| !b.is_empty()).map(str::to_string).collect();
        out.sort();
        out
    }

    /// Like `unpushed_revs`, without asking Git again.
    fn unpushed_revs(&self, project: &Project, branch: &str) -> Vec<String> {
        let mut revs = vec!["HEAD".to_string()];
        let remote = remote_ref(branch);
        if self.has(&remote) {
            revs.push(format!("^{remote}"));
        }
        let base = project.default_branch();
        let base = if self.has(&remote_ref(&base)) { remote_ref(&base) } else { format!("refs/heads/{base}") };
        if self.has(&base) && !revs.contains(&format!("^{base}")) {
            revs.push(format!("^{base}"));
        }
        revs
    }
}

/// Everything the Git page shows at the top. The slow part is reading the changed files, so it
/// runs alongside the other questions instead of before them.
pub fn overview(project: &Project) -> Result<Overview, String> {
    // An unfinished rebase leaves HEAD detached, so it's asked first: its message is the one
    // that helps, not "detached HEAD".
    let base_branch = project.default_branch();
    // Everything that doesn't need another answer first runs side by side: each Git call costs
    // tens of milliseconds just to start on Windows.
    std::thread::scope(|s| {
        let files = s.spawn(|| changes(project));
        let busy = s.spawn(|| git::repo_busy(project));
        let editor = s.spawn(|| editor_running_cached(project));
        let interrupted = s.spawn(|| crate::rewrite::interrupted(project));
        let landed = s.spawn(|| crate::rewrite::landed(project).len());
        let branch_now = current_branch(project);
        let repo_busy = busy.join().unwrap_or(None);
        let editor_running = editor.join().unwrap_or(false);
        let branch = match branch_now {
            Ok(b) => b,
            Err(e) => {
                // A rebase that never finished (this page's, cut off, or another program's)
                // leaves HEAD detached. The page still shows, with the bar that goes back.
                let rebasing = crate::rewrite::rebasing_branch(project);
                let d = if rebasing.is_some() { None } else { (repo_busy.is_none()).then(|| detached(project)).flatten() };
                if d.is_none() && rebasing.is_none() {
                    return Err(repo_busy.clone().unwrap_or(e));
                }
                let files = files.join().map_err(|_| "Couldn't read your changes.".to_string())??;
                let branch = match (&d, rebasing) {
                    (Some(d), _) => d.back_to.clone().unwrap_or_else(|| d.hash.clone()),
                    (None, Some(b)) if !b.is_empty() => b,
                    _ => "HEAD".into(),
                };
                return Ok(Overview {
                    root: project.root.display().to_string(),
                    branch,
                    base_branch: base_branch.clone(),
                    on_base: false,
                    branches: Refs::read(project)?.local_branches(),
                    on_server: false,
                    ahead: 0,
                    incoming: 0,
                    fast_forward: false,
                    files,
                    repo_busy,
                    editor_running,
                    strategy: project.config.git.update.clone(),
                    push_policy: project.config.git.push.clone(),
                    interrupted: crate::rewrite::interrupted(project),
                    replaces_on_server: false,
                    server_only: 0,
                    version: None,
                    landed: 0,
                    detached: d,
                });
            }
        };
        let refs = Refs::read(project)?;
        let on_server = refs.has(&remote_ref(&branch));
        // A base branch that isn't on the server yet (a new repository) takes its first commit
        // and its first push from here, like any branch.
        let on_base = is_base(&branch, &base_branch) && on_server;
        // On the base branch, what the server has more is simply what an update brings in.
        let server = s.spawn(move || if on_server && !on_base { crate::rewrite::server_state(project) } else { None });
        let forward = s.spawn(move || update_moves_forward(project));
        // A branch with no commits yet has no ref, and nothing to compare.
        let (ahead, incoming) = if refs.has(&format!("refs/heads/{branch}")) {
            // Like the hub: with the base branch checked out in another worktree, its local copy
            // can't be fast-forwarded, so the server's copy is what an update brings in.
            let base_elsewhere = !on_base && worktree_with(project, &base_branch).is_some();
            let target = git::update_target(on_base || base_elsewhere, &base_branch);
            let incoming = refs.has(&target).then(|| s.spawn(move || count_revs(project, &[target, "^HEAD".into()])));
            let unpushed = refs.unpushed_revs(project, &branch);
            let ahead = if is_base(&branch, &base_branch) && !on_server {
                count_revs(project, &["HEAD".into()])?
            } else {
                count_revs(project, &unpushed)?
            };
            let incoming = match incoming {
                Some(t) => t.join().map_err(|_| "Couldn't compare your branch with the server.".to_string())??,
                None => 0,
            };
            (ahead, incoming)
        } else {
            (0, 0)
        };
        let files = files.join().map_err(|_| "Couldn't read your changes.".to_string())??;
        let server = server.join().unwrap_or(None);
        Ok(Overview {
            root: project.root.display().to_string(),
            branches: refs.local_branches(),
            on_server,
            ahead,
            incoming,
            fast_forward: forward.join().unwrap_or(false),
            files,
            repo_busy,
            editor_running,
            strategy: project.config.git.update.clone(),
            push_policy: project.config.git.push.clone(),
            interrupted: interrupted.join().unwrap_or(None),
            replaces_on_server: matches!(server, Some((gone, 0, _)) if gone > 0),
            server_only: server.as_ref().map(|s| s.1).unwrap_or(0),
            version: server.and_then(|s| s.2),
            landed: landed.join().unwrap_or(0),
            detached: None,
            branch,
            base_branch: base_branch.clone(),
            on_base,
        })
    })
}

// ---------- Diffs ----------

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub binary: bool,
    /// Unified diff text.
    pub text: String,
    pub truncated: bool,
}

fn finish_diff(text: String) -> Diff {
    if text.lines().any(|l| l.starts_with("Binary files ") && l.ends_with(" differ")) {
        return Diff { binary: true, ..Default::default() };
    }
    if text.len() > MAX_DIFF {
        let mut end = MAX_DIFF;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let cut = text[..end].rfind('\n').unwrap_or(end);
        return Diff { binary: false, text: text[..cut].to_string(), truncated: true };
    }
    Diff { binary: false, text, truncated: false }
}

/// A new file shown as one added hunk. Only the start of a big file is read.
fn new_file_diff(full: &Path) -> Result<Diff, String> {
    use std::io::Read;
    let file = std::fs::File::open(full).map_err(|e| format!("Couldn't read {}: {e}", full.display()))?;
    let mut bytes = Vec::new();
    file.take(MAX_DIFF as u64 + 1).read_to_end(&mut bytes).map_err(|e| format!("Couldn't read {}: {e}", full.display()))?;
    if bytes.iter().take(8000).any(|&b| b == 0) {
        return Ok(Diff { binary: true, ..Default::default() });
    }
    let more = bytes.len() > MAX_DIFF;
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let mut out = format!("@@ -0,0 +1,{} @@\n", lines.len());
    for l in lines {
        out.push('+');
        out.push_str(l);
        out.push('\n');
    }
    let mut diff = finish_diff(out);
    diff.truncated |= more;
    Ok(diff)
}

/// Everything that changed in `path` since the last commit, staged or not.
#[cfg(test)]
pub fn diff(project: &Project, path: &str) -> Result<Diff, String> {
    diff_with(project, path, None)
}

/// What the page already knows about a changed file from the list, so the diff needs one Git
/// call (none for a new file) instead of several.
#[derive(Deserialize, Default, Clone, Copy)]
pub struct DiffHint {
    pub binary: bool,
    /// Not known to Git yet (kind "U").
    pub untracked: bool,
}

pub fn diff_with(project: &Project, path: &str, hint: Option<DiffHint>) -> Result<Diff, String> {
    check_paths(&[path.to_string()])?;
    if let Some(hint) = hint {
        if hint.binary {
            return Ok(Diff { binary: true, ..Default::default() });
        }
        let full = project.root.join(path);
        if hint.untracked && full.is_file() {
            return new_file_diff(&full);
        }
        // Fails before the first commit; the long way below handles that.
        if !hint.untracked
            && let Ok(out) = read_raw(project, &["-c", "core.quotePath=false", "diff", "HEAD", "--no-color", "--no-ext-diff", "-M", "--", path], "")
        {
            return Ok(finish_diff(out));
        }
    }
    if is_binary_path(project, path) {
        return Ok(Diff { binary: true, ..Default::default() });
    }
    let head = has_head(project);
    let in_index = read(project, &["ls-files", "--error-unmatch", "--", path]).is_ok_and(|o| o.ok);
    let in_head = head && read(project, &["cat-file", "-e", &format!("HEAD:{path}")]).is_ok_and(|o| o.ok);
    if !in_index && !in_head {
        return new_file_diff(&project.root.join(path));
    }
    let base = if head { "HEAD" } else { "--cached" };
    let out = read_raw(project, &["-c", "core.quotePath=false", "diff", base, "--no-color", "--no-ext-diff", "-M", "--", path], "Couldn't compare the file.")?;
    Ok(finish_diff(out))
}

// ---------- Staging and discarding ----------

/// `paths` plus the old names of renamed files among them, so a rename is always ticked or
/// unticked as a whole. Unticking only the new name would leave the old file's deletion staged.
/// `paths` plus the old names of renames among them, so a rename is ticked or unticked as a
/// whole. `keep` decides which old names to add.
fn with_renames(project: &Project, paths: &[String], keep: impl Fn(&str) -> bool) -> Result<Vec<String>, String> {
    let mut all = paths.to_vec();
    for f in changes(project)? {
        if let Some(orig) = f.orig_path
            && paths.contains(&f.path)
            && !all.contains(&orig)
            && keep(&orig)
        {
            all.push(orig);
        }
    }
    Ok(all)
}

/// Whether Git's index has `path`.
fn in_index(project: &Project, path: &str) -> bool {
    read(project, &["ls-files", "--error-unmatch", "--", path]).is_ok_and(|o| o.ok)
}

pub fn stage(log: &Log, project: &Project, paths: &[String]) -> Result<(), String> {
    check_paths(paths)?;
    ensure_idle(project)?;
    // Once a rename is ticked, its old name is gone from both the disk and the index. Naming it
    // again would make Git refuse the whole call, and its deletion is already ticked anyway.
    let paths = with_renames(project, paths, |orig| project.root.join(orig).symlink_metadata().is_ok() || in_index(project, orig))?;
    let mut args = vec!["add", "-A", "--"];
    args.extend(paths.iter().map(String::as_str));
    run_ok(log, project, &args, "Couldn't add the files to the commit.")?;
    Ok(())
}

pub fn unstage(log: &Log, project: &Project, paths: &[String]) -> Result<(), String> {
    check_paths(paths)?;
    ensure_idle(project)?;
    // The old name goes back into the index from the last commit, where it still is.
    let paths = with_renames(project, paths, |_| true)?;
    let mut args = if has_head(project) { vec!["restore", "--staged", "--"] } else { vec!["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--"] };
    args.extend(paths.iter().map(String::as_str));
    run_ok(log, project, &args, "Couldn't take the files out of the commit.")?;
    Ok(())
}

pub(crate) fn git_dir(project: &Project) -> Result<PathBuf, String> {
    Ok(PathBuf::from(read_ok(project, &["rev-parse", "--absolute-git-dir"], "This folder isn't a Git repository.")?.trim()))
}

/// Puts a file back to how it was in the last commit. Your version is copied aside first and
/// handed to `keep` (the trash in the app) only once Git succeeded. If any step fails,
/// your version is put back, so a discard either happens completely or not at all.
pub fn discard_with(log: &Log, project: &Project, path: &str, keep: impl Fn(&Path) -> Result<(), String>) -> Result<(), String> {
    check_paths(&[path.to_string()])?;
    ensure_idle(project)?;
    let file = changes(project)?.into_iter().find(|f| f.path == path).ok_or_else(|| format!("{path} has no changes to discard."))?;
    if file.kind == "C" {
        return Err(format!("{path} is in the middle of a conflict. Finish or abort that in your Git program first."));
    }
    if file.submodule {
        return Err(format!("{path} is a submodule. Discard the changes inside it from its own folder in your Git program."));
    }
    if file.binary {
        ensure_editor_closed(project, "discard changes to an asset")?;
    }
    let head = has_head(project);
    let paths: Vec<&str> = std::iter::once(file.path.as_str()).chain(file.orig_path.as_deref()).collect();
    let (restore, remove): (Vec<&str>, Vec<&str>) =
        paths.iter().partition(|p| head && read(project, &["cat-file", "-e", &format!("HEAD:{p}")]).is_ok_and(|o| o.ok));

    let git_dir = git_dir(project)?;
    let aside = git_dir.join("ue-dev-hub").join("discarding").join(chrono::Local::now().format("%Y%m%d-%H%M%S%f").to_string());
    let keep_copy = |from: &Path, to: &Path, what: &str| -> Result<(), String> {
        std::fs::create_dir_all(to.parent().unwrap()).and_then(|_| std::fs::copy(from, to)).map(|_| ()).map_err(|e| format!("Couldn't keep a copy of {what}, so nothing was discarded: {e}"))
    };
    let mut copies: Vec<(PathBuf, PathBuf)> = vec![];
    // Files that don't exist now (the old name of a rename), so a rollback removes them again.
    let mut absent: Vec<PathBuf> = vec![];
    for (i, p) in paths.iter().enumerate() {
        let full = project.root.join(p);
        if full.is_file() {
            let copy = aside.join(i.to_string()).join(full.file_name().unwrap_or_default());
            keep_copy(&full, &copy, p)?;
            copies.push((full, copy));
        } else if !full.exists() {
            absent.push(full);
        }
    }
    // What's ticked lives in the index, which the steps below change too.
    let index = git_dir.join("index");
    let index_copy = aside.join("index");
    let saved_index = index.is_file();
    if saved_index {
        keep_copy(&index, &index_copy, "what's ticked")?;
    }
    let result = (|| -> Result<(), String> {
        if !restore.is_empty() {
            let mut args = vec!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
            args.extend(&restore);
            run_ok(log, project, &args, &format!("Couldn't put {path} back."))?;
        }
        for p in &remove {
            // -f: the index may hold a version that matches neither the file nor HEAD (a
            // renamed file edited again). Your version was copied aside above.
            run_ok(log, project, &["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--", p], &format!("Couldn't remove {p} from the commit."))?;
            let full = project.root.join(p);
            if full.is_file() {
                std::fs::remove_file(&full).map_err(|e| format!("Couldn't remove {p}: {e}"))?;
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        let mut restored = true;
        for (full, copy) in &copies {
            let _ = std::fs::create_dir_all(full.parent().unwrap_or(&project.root));
            restored &= std::fs::copy(copy, full).is_ok();
        }
        for full in &absent {
            if full.is_file() {
                restored &= std::fs::remove_file(full).is_ok();
            }
        }
        // Put the index back only if a step changed it: when it failed because another program
        // holds Git's lock, writing it would get in that program's way.
        if saved_index && std::fs::read(&index).ok() != std::fs::read(&index_copy).ok() {
            restored &= std::fs::copy(&index_copy, &index).is_ok();
        }
        if !restored {
            return Err(ue_dev_hub_addon::cmd::add_to_message(&e, &format!("\n\nThe hub couldn't put everything back. Your version is kept in {}.", aside.display())));
        }
        let _ = std::fs::remove_dir_all(&aside);
        return Err(ue_dev_hub_addon::cmd::add_to_message(&e, "\n\nYour version of the file was put back."));
    }
    for (_, copy) in &copies {
        keep(copy).map_err(|e| ue_dev_hub_addon::cmd::add_to_message(&e, &format!("\n\nYour version is kept in {}.", aside.display())))?;
    }
    let _ = std::fs::remove_dir_all(&aside);
    Ok(())
}

pub fn to_trash(path: &Path) -> Result<(), String> {
    let bin = if cfg!(windows) { "the Recycle Bin" } else { "the trash" };
    trash::delete(path).map_err(|e| format!("Couldn't move {} to {bin}: {e}", path.display()))
}

// ---------- Committing and pushing ----------

/// Commits what's ticked. `ticked` is what the page showed as ticked (with both names of a
/// renamed file); if the index holds anything else, nothing is committed, so a tick that failed
/// or a change from another program never slips into the commit unseen.
pub fn commit(log: &Log, project: &Project, summary: &str, body: &str, ticked: &[String]) -> Result<String, String> {
    commit_with(log, project, summary, body, ticked, |p| locks_within(p, 20))
}

fn commit_with(log: &Log, project: &Project, summary: &str, body: &str, ticked: &[String], locks: impl Fn(&Project) -> Result<Vec<Lock>, String>) -> Result<String, String> {
    ensure_idle(project)?;
    let branch = current_branch(project)?;
    let base = project.default_branch();
    // In a new, empty repository the first commit starts the base branch: until it exists,
    // there's nothing to make a branch from.
    if is_base(&branch, &base) && has_head(project) {
        return Err(format!("You can't commit to {base}. Changes reach {base} only through a pull request. Make a branch first; your changes come with you."));
    }
    let summary = summary.trim();
    if summary.is_empty() {
        return Err("Write a short summary of what you changed.".into());
    }
    // Without renames, so both names of a renamed file are listed, the same way the page sends them.
    let staged = read_raw(project, &["-c", "core.quotePath=false", "diff", "--cached", "--name-only", "--no-renames", "-z"], "Couldn't read what's ticked.")?;
    let staged: Vec<&str> = staged.split('\0').filter(|s| !s.is_empty()).collect();
    if staged.is_empty() {
        return Err("Tick the files you want to include first.".into());
    }
    let expected: HashSet<&str> = ticked.iter().map(String::as_str).collect();
    if staged.iter().copied().collect::<HashSet<&str>>() != expected {
        return Err("The ticked files changed since the page last looked, so nothing was committed. Check the list, then commit again.".into());
    }
    // Without a connection to the lock server the commit goes ahead; pushing checks locks again.
    if let Ok(locks) = locks(project)
        && let Some(l) = locks.iter().find(|l| !l.mine && staged.contains(&l.path.as_str()))
    {
        return Err(format!("{} is locked by {}, so you can't commit it while they hold the lock. Untick it.", l.path, l.owner));
    }
    let mut args = vec!["commit", "-q", "-m", summary];
    let body = body.trim();
    if !body.is_empty() {
        args.extend(["-m", body]);
    }
    let out = run(log, project, &args)?;
    if !out.ok {
        let said = out.message();
        if said.contains("Please tell me who you are") || said.contains("unable to auto-detect email") {
            return Err("Git doesn't know your name and email yet. Open a terminal on the Tools page and run:\n\ngit config --global user.name \"Your Name\"\ngit config --global user.email you@example.com".into());
        }
        return Err(format!("Couldn't commit.\n\n{said}"));
    }
    Ok(read_ok(project, &["rev-parse", "--verify", "--short", "HEAD"], "Couldn't read the new commit.")?.trim().to_string())
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub commits: usize,
    /// The branch wasn't on the server before.
    pub published: bool,
}

pub fn push(log: &Log, project: &Project) -> Result<PushResult, String> {
    push_rev(log, project, "HEAD", None, false)
}

/// Pushes a branch that was rebased here over the version from before it, which the server still
/// has at `expect`: the person has seen what that replaces. The server's version is kept as a
/// restore point.
pub fn push_and_replace(log: &Log, project: &Project, expect: &str) -> Result<PushResult, String> {
    push_rev(log, project, "HEAD", Some(expect), true)
}

/// What pushing up to a commit would do, asked of the server first, so the page can say so
/// before anything changes there.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PushPlan {
    /// The branch isn't on the server yet: pushing puts it there.
    pub publish: bool,
    /// Commits the server gets.
    pub commits: usize,
    /// Commits of yours on the server that aren't in what's pushed (newer ones, or ones changed
    /// here since): the push takes them off the server. They stay on this computer.
    pub removes: usize,
    /// Commits on the server that aren't yours or here at all: the push is refused.
    pub foreign: usize,
    /// Commits here after this one, which stay on this computer.
    pub stay_local: usize,
    /// The server's commit when asked, so the push only goes ahead if it's still the same.
    pub server: Option<String>,
}

/// The full hash of `hash`, which must be on the current branch.
fn branch_commit(project: &Project, hash: &str) -> Result<String, String> {
    check_hash(hash)?;
    let full = read_ok(project, &["rev-parse", "--verify", "--quiet", &format!("{hash}^{{commit}}")], "That commit isn't here.")?.trim().to_string();
    if !read(project, &["merge-base", "--is-ancestor", &full, "HEAD"])?.ok {
        return Err("That commit isn't on this branch anymore. Look at the history again.".into());
    }
    Ok(full)
}

fn push_checks(project: &Project) -> Result<String, String> {
    ensure_idle(project)?;
    let branch = current_branch(project)?;
    let base = project.default_branch();
    // The base branch goes to the server once, when it isn't there yet (a new repository);
    // after that, changes reach it only through pull requests.
    if is_base(&branch, &base) && (!has_head(project) || on_server(&Log::default(), project, &branch)?) {
        return Err(format!("You can't push to {base}. Changes reach {base} only through a pull request."));
    }
    if project.config.git.push == "never" {
        return Err("This project is set to never push from the hub (git.push in ue-dev-hub.toml).".into());
    }
    if !has_head(project) {
        return Err("There's nothing to push yet. Commit something first.".into());
    }
    Ok(branch)
}

/// `rev` and the base branch's commits left out: what's new for the server.
fn new_for_server(project: &Project, rev: &str, server: Option<&str>) -> Result<usize, String> {
    let mut revs = vec![rev.to_string()];
    if let Some(s) = server {
        revs.push(format!("^{s}"));
    }
    let base = base_ref(project);
    if ref_exists(project, &base) {
        revs.push(format!("^{base}"));
    }
    count_revs(project, &revs)
}

pub fn push_plan(log: &Log, project: &Project, hash: &str) -> Result<PushPlan, String> {
    let branch = push_checks(project)?;
    let rev = branch_commit(project, hash)?;
    let stay_local = count_revs(project, &["HEAD".into(), format!("^{rev}")])?;
    if !on_server(log, project, &branch)? {
        return Ok(PushPlan { publish: true, commits: new_for_server(project, &rev, None)?, removes: 0, foreign: 0, stay_local, server: None });
    }
    let remote = remote_ref(&branch);
    let fetch = format!("+refs/heads/{branch}:{remote}");
    run_ok(log, project, &["fetch", "origin", &fetch], "Couldn't check your branch on the server. Check your connection and try again.")?;
    let server = read_ok(project, &["rev-parse", "--verify", &remote], "Couldn't read your branch on the server.")?.trim().to_string();
    let removes = count_revs(project, &[server.clone(), format!("^{rev}")])?;
    let foreign = if removes > 0 { git::foreign_server_commits(log, project, &branch, &server)? } else { 0 };
    Ok(PushPlan { publish: false, commits: new_for_server(project, &rev, Some(&server))?, removes, foreign, stay_local, server: Some(server) })
}

/// Pushes the branch up to `hash`; newer commits stay on this computer. `expect`: the server's
/// commit from the plan the person agreed to. If the server changed since, nothing is pushed.
pub fn push_up_to(log: &Log, project: &Project, hash: &str, expect: Option<&str>) -> Result<PushResult, String> {
    push_checks(project)?;
    let rev = branch_commit(project, hash)?;
    push_rev(log, project, &rev, expect, false)
}

fn push_rev(log: &Log, project: &Project, rev: &str, expect: Option<&str>, replace: bool) -> Result<PushResult, String> {
    let branch = push_checks(project)?;
    let refspec = format!("{rev}:refs/heads/{branch}");
    let remote = remote_ref(&branch);
    let whole = rev == "HEAD";
    if !on_server(log, project, &branch)? {
        if expect.is_some() {
            return Err("Your branch was taken off the server since you looked. Look again, then push.".into());
        }
        // Never pushed, or deleted on the server since: a copy of it from before is out of date.
        if ref_exists(project, &remote) {
            run_ok(log, project, &["update-ref", "-d", &remote], "Couldn't forget the old copy of your branch.")?;
        }
        let commits = new_for_server(project, rev, None)?;
        // Git only sets where the branch pushes to when the whole branch goes.
        let mut args = vec!["push", "--progress"];
        if whole {
            args.push("-u");
        }
        args.extend(["origin", &refspec]);
        run_streamed(log, project, &args, "Couldn't put your branch on the server. Check your connection and try again.")?;
        note_pushed(log, project, &remote, rev);
        if !whole {
            let _ = run(log, project, &["branch", &format!("--set-upstream-to={remote}")]);
        }
        return Ok(PushResult { commits, published: true });
    }
    // An explicit target, so the server's copy is updated also in clones that only fetch some
    // branches (single-branch clones, custom fetch settings).
    let fetch = format!("+refs/heads/{branch}:{remote}");
    run_ok(log, project, &["fetch", "origin", &fetch], "Couldn't check your branch on the server. Check your connection and try again.")?;
    // Read the server's commit once. Every check below and the push itself use exactly this
    // commit, so a teammate's push that lands in between is never overwritten.
    let server = read_ok(project, &["rev-parse", "--verify", &remote], "Couldn't read your branch on the server.")?.trim().to_string();
    if expect.is_some_and(|e| e != server) {
        return Err("Your branch on the server changed since you looked, so nothing was pushed. Look again, then push.".into());
    }
    let commits = new_for_server(project, rev, Some(&server))?;
    let server_only = count_revs(project, &[server.clone(), format!("^{rev}")])?;
    if server_only == 0 {
        // A normal push: Git refuses it by itself if the server moved meanwhile.
        run_streamed(log, project, &["push", "--progress", "origin", &refspec], "Couldn't push. Check your connection and try again.")?;
    } else if git::foreign_server_commits(log, project, &branch, &server)? == 0 {
        // The server only has commits of yours that this push leaves out: newer ones, or ones
        // from before an update or a change to the history.
        let lease = format!("--force-with-lease=refs/heads/{branch}:{server}");
        run_streamed(log, project, &["push", "--progress", &lease, "origin", &refspec], "Couldn't push. Your branch on the server changed meanwhile, or the connection dropped. Press Check, then try again.")?;
    } else if let Some(v) = git::other_version(project, &branch, &server).filter(git::OtherVersion::newer_here) {
        if !replace {
            let n = v.server_only.len();
            return Err(if n == 0 {
                format!("You rebased '{branch}', and the server still has the version from before. Use \"Push and replace\" at the top of the Git page.")
            } else {
                format!("You rebased '{branch}', and the server has {n} commit(s) your version doesn't. Update first (the button at the top of the page), then push.")
            });
        }
        // Kept here first, so what the server had can always be brought back.
        let point = crate::rewrite::save_server_point(log, project, &branch, &server)?;
        let lease = format!("--force-with-lease=refs/heads/{branch}:{server}");
        let pushed = run_streamed(log, project, &["push", "--progress", &lease, "origin", &refspec], "Couldn't push. Your branch on the server changed meanwhile, or the connection dropped. Press Refresh, then try again.");
        if let Err(e) = pushed {
            // A restore point marks its commits as yours, and these may not be.
            crate::rewrite::forget_point(log, project, &point);
            return Err(e);
        }
    } else {
        return Err(format!(
            "Your branch '{branch}' on the server has {server_only} commit(s) that aren't on this computer, probably pushed from another computer or by a teammate. Pushing would overwrite them, so it's blocked. Update first (the button at the top of the page), then push."
        ));
    }
    if whole {
        let _ = run(log, project, &["branch", &format!("--set-upstream-to={remote}")]);
    }
    note_pushed(log, project, &remote, rev);
    Ok(PushResult { commits, published: false })
}

/// Whether `branch` is on the server. Asks for exactly `refs/heads/{branch}`: a plain name would
/// also match `refs/heads/someone/{branch}`. Errors when the server can't be asked, instead of
/// taking that for "not there".
fn on_server(log: &Log, project: &Project, branch: &str) -> Result<bool, String> {
    let full = format!("refs/heads/{branch}");
    let out = run(log, project, &["ls-remote", "origin", &full])?;
    if !out.ok {
        return Err(format!("Couldn't reach the server. Check your connection and try again.\n\n{}", out.message()));
    }
    Ok(out.stdout.lines().any(|l| l.split('\t').nth(1) == Some(full.as_str())))
}

/// After a push, the server has `rev`. Git only records that itself when the clone fetches this
/// branch, so it's recorded here; otherwise the page would keep offering to push.
fn note_pushed(log: &Log, project: &Project, remote: &str, rev: &str) {
    let _ = run(log, project, &["update-ref", remote, rev]);
}

/// Whether an update only moves this branch forward: every commit here is on the base branch
/// already (always so on the base branch itself, which takes no commits from here), so there's
/// nothing to rebase or merge.
fn update_moves_forward(project: &Project) -> bool {
    let Ok(branch) = current_branch(project) else {
        return false;
    };
    let base = project.default_branch();
    let on_base = is_base(&branch, &base);
    let base_elsewhere = !on_base && worktree_with(project, &base).is_some();
    let target = git::update_target(on_base || base_elsewhere, &base);
    ref_exists(project, &target) && count_revs(project, &["HEAD".into(), format!("^{target}")]).is_ok_and(|own| own == 0)
}

/// The update from the Launch screen, but only by rebasing or by moving the branch forward: the
/// Git page never makes merge commits.
pub fn pull(log: &Log, project: &Project, push: bool) -> Result<git::UpdateResult, String> {
    if project.config.git.update != "rebase" && !update_moves_forward(project) {
        return Err("This project updates by merging (git.update in ue-dev-hub.toml). The Git page only rebases, so update from the Launch page instead.".into());
    }
    // Commits a pull request squashed into the base branch can't be rebased: none of them
    // matches the squashed commit, so Git would stop at a conflict. They're taken off first.
    let branch = current_branch(project)?;
    let base = project.default_branch();
    if !is_base(&branch, &base) {
        let info = git::check_updates(log, project)?;
        // Hubs that know worktrees say when the server's base branch stands in for the local one.
        let target = git::update_target(info["baseFromServer"].as_bool().unwrap_or(false), &base);
        if let Some(newest) = crate::rewrite::squashed_into(project, &target, "HEAD").first() {
            let point = crate::rewrite::drop_squashed(log, project, &target, newest)?;
            let mut r = git::apply_update(log, project, push)?;
            if r["backup"].as_str().is_none_or(str::is_empty) {
                r["backup"] = point.into();
            }
            // Nothing new came in after that, so the update didn't push; push what's left.
            let left = count_revs(project, &["HEAD".into(), format!("^{target}")])?;
            if push && left > 0 && r["pushed"] != true && on_server(log, project, &branch)? {
                push_rev(log, project, "HEAD", None, false)?;
                r["pushed"] = true.into();
            }
            return Ok(r);
        }
    }
    git::apply_update(log, project, push)
}

// ---------- Branches ----------

/// Whether Git accepts `name` as a branch name, exactly as written. Git decides, so the page
/// allows every name Git does, like `feat/x+y` or non-English letters.
#[cfg(test)]
fn is_branch_name(project: &Project, name: &str) -> bool {
    // check-ref-format would expand "@{-1}" to another branch's name, so the answer must match.
    !name.is_empty() && !name.starts_with('-') && name != "@" && read(project, &["check-ref-format", "--branch", name]).is_ok_and(|o| o.ok && o.stdout == name)
}

/// What's wrong with `name` for a new branch, if anything.
#[cfg(test)]
pub fn branch_name_problem(project: &Project, name: &str) -> Option<String> {
    if name.is_empty() {
        return Some("Give the branch a name.".into());
    }
    if name.chars().any(char::is_whitespace) {
        return Some("No spaces. Use dashes between words, like fix/save-menu-crash.".into());
    }
    if !is_branch_name(project, name) {
        return Some("Git doesn't accept that name. Use letters, numbers, dashes and slashes, like fix/save-menu-crash.".into());
    }
    let prefixes = branch_prefixes(project);
    if !prefixes.is_empty() && !prefixes.iter().any(|p| name.strip_prefix(p.as_str()).and_then(|r| r.strip_prefix('/')).is_some_and(|r| !r.is_empty())) {
        let kinds: Vec<String> = prefixes.iter().map(|p| format!("{p}/")).collect();
        return Some(format!("The team's branches start with one of {}, like {}/my-work.", kinds.join(", "), prefixes[0]));
    }
    None
}

/// The kinds of branch the team set in `branch_prefixes` of [addons.git] in ue-dev-hub.toml
/// (ue-dev-hub.local.toml next to it wins, as in the hub). Empty: any name goes. Entries that
/// aren't plain words are left out, the same as on the page.
#[cfg(test)]
pub fn branch_prefixes(project: &Project) -> Vec<String> {
    let Some(dir) = project.uproject.parent() else { return vec![] };
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok().and_then(|t| t.parse::<toml::Table>().ok());
    let list = |t: Option<toml::Table>| t.and_then(|t| t.get("addons")?.get("git")?.get("branch_prefixes")?.as_array().cloned());
    let Some(list) = list(read("ue-dev-hub.local.toml")).or_else(|| list(read("ue-dev-hub.toml"))) else { return vec![] };
    let mut out: Vec<String> = vec![];
    for p in list.iter().filter_map(|v| v.as_str()) {
        let plain = p.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if plain && !out.iter().any(|o| o == p) {
            out.push(p.to_string());
        }
    }
    out
}

/// Downloads the art and audio files a checkout of `target` needs before switching, so a
/// dropped connection fails here, with nothing changed, instead of halfway through the switch.
pub(crate) fn lfs_prefetch(log: &Log, project: &Project, target: &str, what: &str) -> Result<(), String> {
    if !read(project, &["lfs", "version"]).is_ok_and(|o| o.ok) {
        return Ok(());
    }
    log.info("Downloading the art and audio files (Git LFS) ...");
    let mut cmd = proc::command("git");
    cmd.args(["lfs", "fetch", "origin", target]).current_dir(&project.root).env("GIT_LFS_FORCE_PROGRESS", "1");
    let (ok, lines) = proc::stream(log, cmd, Some(TRANSFER_IDLE), |_| true)?;
    if !ok {
        let tail: Vec<&str> = lines.iter().rev().take(6).rev().map(String::as_str).collect();
        return Err(format!("Couldn't download the art and audio files for {what}. Check your connection and try again. Nothing was changed.\n\n{}", tail.join("\n")));
    }
    Ok(())
}

/// Runs `git switch`. Git reports a failing post-checkout hook as a failed switch even though
/// the switch happened, so success is judged by where HEAD ended up.
fn switch(log: &Log, project: &Project, args: &[&str], name: &str) -> Result<Vec<String>, String> {
    let out = run(log, project, args)?;
    let mut warnings = vec![];
    if !out.ok {
        if current_branch(project).ok().as_deref() != Some(name) {
            return Err(out.message());
        }
        warnings.push(format!("Switched to {name}, but a Git hook reported a problem:\n\n{}", out.message()));
    }
    warnings.extend(git::update_submodules(log, project));
    Ok(warnings)
}

#[cfg(test)]
pub fn create_branch(log: &Log, project: &Project, name: &str) -> Result<Vec<String>, String> {
    if let Some(problem) = branch_name_problem(project, name) {
        return Err(problem);
    }
    ensure_idle(project)?;
    ensure_editor_closed(project, "make a branch")?;
    let taken = local_branches(project)?.iter().any(|b| b.eq_ignore_ascii_case(name)) || ref_exists(project, &remote_ref(name));
    if taken {
        return Err(format!("A branch called {name} already exists."));
    }
    let base = project.default_branch();
    // Start from the latest base branch. Without a connection, the last known one has to do.
    let online = run(log, project, &["fetch", "origin", &base]).is_ok_and(|o| o.ok);
    if !online {
        log.info(format!("Couldn't download the latest {base}, so the branch starts from the last known one."));
    }
    let start = base_ref(project);
    if !ref_exists(project, &start) {
        return Err(format!("{base} has no commits yet, so there's nothing to start a branch from. Make the first commit on {base}; after that, work goes on branches."));
    }
    if online {
        lfs_prefetch(log, project, &start, &format!("the latest {base}"))?;
    }
    switch(log, project, &["switch", "--no-track", "-c", name, &start], name).map_err(|said| {
        if said.contains("would be overwritten") {
            format!("Your uncommitted changes touch files that are different on the latest {base}, so they can't come along. Stash them first, then make the branch.")
        } else {
            format!("Couldn't make the branch.\n\n{said}")
        }
    })
}

pub fn switch_branch(log: &Log, project: &Project, name: &str) -> Result<Vec<String>, String> {
    // Any branch Git lists can be switched to; a leading dash would be read as an option.
    if name.starts_with('-') || !local_branches(project)?.iter().any(|b| b == name) {
        return Err(format!("There's no branch called {name} on this computer."));
    }
    ensure_idle(project)?;
    if let Some(other) = worktree_with(project, name) {
        return Err(format!(
            "{name} is checked out in another worktree ({}). A branch can only be in one worktree at a time: open that worktree instead, or switch it to another branch first.",
            other.display()
        ));
    }
    if !changes(project)?.is_empty() {
        return Err("You have uncommitted changes. Commit or stash them first, so they don't end up on the other branch.".into());
    }
    ensure_editor_closed(project, "switch branches")?;
    lfs_prefetch(log, project, &format!("refs/heads/{name}"), name)?;
    let warnings = switch(log, project, &["switch", name], name).map_err(|said| format!("Couldn't switch branches.\n\n{said}"))?;
    if let Ok(p) = detached_from_path(project) {
        let _ = std::fs::remove_file(p);
    }
    Ok(warnings)
}

// ---------- Stashes ----------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    /// The stash commit, which stays the same when other stashes come and go.
    pub id: String,
    pub name: String,
    pub branch: String,
    /// When it was stashed, in seconds since 1970.
    pub time: i64,
    pub files: Vec<ChangedPath>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangedPath {
    pub kind: String,
    pub path: String,
    /// The old path of a renamed file.
    pub orig_path: Option<String>,
    pub binary: bool,
}

/// Parses `--name-status -z` output.
fn parse_name_status(out: &str) -> Vec<ChangedPath> {
    let mut files = vec![];
    let mut parts = out.split('\0').filter(|s| !s.is_empty());
    while let Some(status) = parts.next() {
        let first = status.chars().next();
        let kind = match first {
            Some('A' | 'C') => "A",
            Some('D') => "D",
            Some('R') => "R",
            _ => "M",
        };
        let orig = if matches!(first, Some('R' | 'C')) { parts.next() } else { None };
        if let Some(path) = parts.next() {
            files.push(ChangedPath {
                kind: kind.into(),
                path: path.into(),
                // A copy keeps its source, so only a rename has an old path that changed.
                orig_path: orig.filter(|_| kind == "R").map(str::to_string),
                binary: is_asset(path),
            });
        }
    }
    files
}

/// "On feat/x: My name" or "WIP on feat/x: 1a2b3c Last commit" to (branch, name).
fn parse_stash_subject(subject: &str) -> (String, String) {
    let rest = subject.strip_prefix("WIP on ").or_else(|| subject.strip_prefix("On ")).unwrap_or(subject);
    match rest.split_once(": ") {
        Some((branch, name)) if subject.starts_with("WIP on ") => (branch.into(), format!("Changes on {branch}: {}", name.split_once(' ').map_or(name, |(_, s)| s))),
        Some((branch, name)) => (branch.into(), name.into()),
        None => (String::new(), rest.into()),
    }
}

/// A stash never changes, so its file list is read once per stash and kept.
static STASH_FILES: Mutex<Option<HashMap<String, Vec<ChangedPath>>>> = Mutex::new(None);

fn stash_files(project: &Project, id: &str) -> Result<Vec<ChangedPath>, String> {
    if let Some(files) = STASH_FILES.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(id)) {
        return Ok(files.clone());
    }
    let out = read_raw(
        project,
        &["-c", "core.quotePath=false", "stash", "show", "--name-status", "-z", "--include-untracked", id],
        "Couldn't read what's in the stash. The hub needs Git 2.32 or newer for this.",
    )?;
    let files = parse_name_status(&out);
    STASH_FILES.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(id.to_string(), files.clone());
    Ok(files)
}

fn stash_ids(project: &Project) -> Result<Vec<String>, String> {
    let out = read_ok(project, &["stash", "list", "--format=%H"], "Couldn't read your stashes.")?;
    Ok(out.lines().filter(|l| !l.is_empty()).map(str::to_string).collect())
}

/// Every stash, newest first, without its files: (id, subject, time).
fn stash_list(project: &Project) -> Result<Vec<(String, String, i64)>, String> {
    let out = read_ok(project, &["stash", "list", "--format=%H%x1f%gs%x1f%ct"], "Couldn't read your stashes.")?;
    Ok(out
        .lines()
        .filter_map(|line| {
            let mut f = line.splitn(3, '\u{1f}');
            let (id, subject, time) = (f.next()?, f.next()?, f.next()?);
            Some((id.to_string(), subject.to_string(), time.trim().parse().unwrap_or(0)))
        })
        .collect())
}

fn to_stash((id, subject, time): &(String, String, i64), files: Vec<ChangedPath>) -> Stash {
    let (branch, name) = parse_stash_subject(subject);
    Stash { id: id.clone(), name, branch, time: *time, files }
}

#[cfg(test)]
pub fn stashes(project: &Project) -> Result<Vec<Stash>, String> {
    Ok(stashes_page(project, 0, usize::MAX)?.stashes)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashPage {
    pub stashes: Vec<Stash>,
    /// How many stashes there are in all.
    pub total: usize,
}

/// `limit` stashes from `skip` on. Reading a stash's files is one Git call each, so a page's
/// stashes are read side by side, and each only once (see `STASH_FILES`).
pub fn stashes_page(project: &Project, skip: usize, limit: usize) -> Result<StashPage, String> {
    let list = stash_list(project)?;
    let total = list.len();
    let page: Vec<_> = list.into_iter().skip(skip).take(limit).collect();
    let mut files: Vec<Vec<ChangedPath>> = vec![vec![]; page.len()];
    for (chunk, out) in page.chunks(8).zip(files.chunks_mut(8)) {
        std::thread::scope(|s| {
            let jobs: Vec<_> = chunk.iter().map(|(id, _, _)| s.spawn(move || stash_files(project, id).unwrap_or_default())).collect();
            for (slot, job) in out.iter_mut().zip(jobs) {
                *slot = job.join().unwrap_or_default();
            }
        });
    }
    let stashes = page.iter().zip(files).map(|(entry, files)| to_stash(entry, files)).collect();
    Ok(StashPage { stashes, total })
}

/// `stash@{n}` for a stash id, looked up right before use.
fn stash_ref(project: &Project, id: &str) -> Result<String, String> {
    stash_ids(project)?.iter().position(|l| l == id).map(|i| format!("stash@{{{i}}}")).ok_or_else(|| "That stash doesn't exist anymore.".into())
}

pub fn stash_push(log: &Log, project: &Project, name: &str, paths: Option<Vec<String>>) -> Result<(), String> {
    ensure_idle(project)?;
    let paths = match paths {
        Some(p) => {
            check_paths(&p)?;
            Some(with_renames(project, &p, |_| true)?)
        }
        None => None,
    };
    if changes(project)?.is_empty() {
        return Err("There are no changes to stash.".into());
    }
    if !has_head(project) {
        return Err("Git can only stash once the branch has a commit. Commit something first.".into());
    }
    ensure_editor_closed(project, "stash changes")?;
    // Git only stashes a path it finds in the index or on disk. A ticked rename's old name is in
    // neither, so the rename is unticked first: the old name is back in the index as deleted, and
    // both halves are stashed together. A stash doesn't keep what was ticked anyway.
    if let Some(paths) = &paths
        && has_head(project)
    {
        let renamed: Vec<String> = changes(project)?
            .into_iter()
            .filter(|f| f.kind == "R" && paths.contains(&f.path))
            .filter_map(|f| f.orig_path.filter(|o| !in_index(project, o)).map(|o| [f.path, o]))
            .flatten()
            .collect();
        if !renamed.is_empty() {
            let mut args = vec!["restore", "--staged", "--"];
            args.extend(renamed.iter().map(String::as_str));
            run_ok(log, project, &args, "Couldn't prepare the renamed files for stashing.")?;
        }
    }
    let before = stash_ids(project)?.len();
    let branch = current_branch(project)?;
    let name = if name.trim().is_empty() { format!("Changes on {branch}") } else { name.trim().to_string() };
    // `--literal-pathspecs` stops `stash push` from finding untracked files, so this call marks
    // each path as literal itself instead.
    let literal: Vec<String> = paths.iter().flatten().map(|p| format!(":(literal){p}")).collect();
    let mut args = vec!["--no-optional-locks", "stash", "push", "--include-untracked", "-m", &name];
    if !literal.is_empty() {
        args.push("--");
        args.extend(literal.iter().map(String::as_str));
    }
    git::git_ok(log, project, &args, "Couldn't stash your changes.")?;
    if stash_ids(project)?.len() <= before {
        return Err("Git didn't stash anything. Changes inside submodules can't be stashed from here.".into());
    }
    Ok(())
}

pub fn stash_pop(log: &Log, project: &Project, id: &str) -> Result<(), String> {
    ensure_idle(project)?;
    let entry = stash_list(project)?.into_iter().find(|s| s.0 == id).ok_or("That stash doesn't exist anymore.")?;
    let stash = to_stash(&entry, vec![]);
    let files = stash_files(project, id)?;
    let touched: Vec<&str> = files.iter().flat_map(|f| std::iter::once(f.path.as_str()).chain(f.orig_path.as_deref())).collect();

    let changed: HashSet<String> = changes(project)?.into_iter().flat_map(|c| std::iter::once(c.path).chain(c.orig_path)).collect();
    let overlap: Vec<&str> = touched.iter().copied().filter(|p| changed.contains(*p)).collect();
    if !overlap.is_empty() {
        return Err(format!(
            "You changed these files again since you stashed them. Commit, stash or discard that first, so neither version gets overwritten:\n\n{}",
            overlap.join("\n")
        ));
    }

    // A stash only goes back cleanly onto the same versions of its files. Otherwise Git would
    // leave conflict markers, so refuse and point to the branch it came from. One diff answers
    // this for every file at once.
    let base = format!("{id}^1");
    let since = read_raw(project, &["-c", "core.quotePath=false", "diff", "--name-only", "-z", &base, "HEAD", "--"], "Couldn't compare the stash with your files.")?;
    let since: HashSet<&str> = since.split('\0').filter(|s| !s.is_empty()).collect();
    let mut moved: Vec<&str> = vec![];
    for f in &files {
        // Files that existed when stashing must be unchanged; new ones must not exist yet.
        let existed = matches!(f.kind.as_str(), "M" | "D");
        if (existed && since.contains(f.path.as_str())) || (!existed && (since.contains(f.path.as_str()) || project.root.join(&f.path).exists())) {
            moved.push(&f.path);
        }
        if let Some(orig) = f.orig_path.as_deref()
            && since.contains(orig)
        {
            moved.push(orig);
        }
    }
    if !moved.is_empty() {
        let here = current_branch(project)?;
        let fix = if !stash.branch.is_empty() && stash.branch != here { format!("Switch to {} and bring it back there.", stash.branch) } else { "Commit or discard what changed them first.".to_string() };
        return Err(format!("These files are different here than when you stashed them, so bringing the stash back would mix two versions:\n\n{}\n\n{fix}", moved.join("\n")));
    }
    ensure_editor_closed(project, "bring back a stash")?;
    let r = stash_ref(project, id)?;
    // With what was ticked ticked again; Git refuses that when the ticked part no longer fits,
    // without changing anything, and then the files come back unticked.
    if !run(log, project, &["stash", "pop", "--index", &r])?.ok {
        run_ok(log, project, &["stash", "pop", &r], "Couldn't bring the stash back. It's still in the list, so nothing is lost.")?;
    }
    Ok(())
}

/// One stashed file against the commit it was stashed on. A file that was new and untracked
/// sits in the stash's third commit, which has no parent, so it shows as all new.
/// `orig`: a renamed file's old name.
pub fn stash_diff(project: &Project, id: &str, path: &str, binary: Option<bool>, orig: Option<&str>) -> Result<Diff, String> {
    check_hash(id)?;
    let paths = diff_paths(path, orig)?;
    if binary == Some(true) || is_binary_path(project, path) {
        return Ok(Diff { binary: true, ..Default::default() });
    }
    let error = "Couldn't read the stashed file.";
    let base = format!("{id}^1");
    let mut args = vec!["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-M", &base, id, "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = read_raw(project, &args, error)?;
    if !out.trim().is_empty() {
        return Ok(finish_diff(out));
    }
    let untracked = format!("{id}^3");
    if !read(project, &["rev-parse", "--verify", "-q", &untracked])?.ok {
        return Ok(Diff::default());
    }
    let out = read_raw(project, &["-c", "core.quotePath=false", "show", "--format=", "--no-color", "--no-ext-diff", &untracked, "--", path], error)?;
    Ok(finish_diff(out))
}

pub fn stash_drop(log: &Log, project: &Project, id: &str) -> Result<(), String> {
    ensure_idle(project)?;
    let r = stash_ref(project, id)?;
    run_ok(log, project, &["stash", "drop", &r], "Couldn't delete the stash.")?;
    Ok(())
}

// ---------- History ----------

/// A commit in the History tab. Times are seconds since 1970, so the page shows them the same
/// way everywhere.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    /// Short hash.
    pub hash: String,
    pub full: String,
    pub author: String,
    pub email: String,
    /// When it was committed here. Git lists commits in this order; a rebase changes it, so
    /// showing this keeps the list in order.
    pub time: i64,
    /// When it was first written.
    pub authored: i64,
    pub merge: bool,
    pub subject: String,
    #[serde(skip)]
    pub body: String,
}

const LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ct%x1f%at%x1f%P%x1f%s%x1f%x1e";
const LOG_FORMAT_BODY: &str = "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ct%x1f%at%x1f%P%x1f%s%x1f%b%x1e";

fn parse_entries(out: &str) -> Vec<LogEntry> {
    out.split('\u{1e}')
        .filter_map(|rec| {
            let mut f = rec.trim_start_matches(['\n', '\r']).splitn(9, '\u{1f}');
            let full = f.next()?.trim().to_string();
            if full.is_empty() {
                return None;
            }
            let hash = f.next()?.into();
            let author = f.next()?.into();
            let email = f.next()?.into();
            let time = f.next()?.parse().unwrap_or(0);
            let authored = f.next()?.parse().unwrap_or(0);
            let merge = f.next()?.split_whitespace().count() > 1;
            let subject = f.next()?.into();
            let body = f.next().unwrap_or("").trim().to_string();
            Some(LogEntry { hash, full, author, email, time, authored, merge, subject, body })
        })
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub commits: Vec<LogEntry>,
    /// Full hashes of the commits that aren't on the server yet.
    pub unpushed: Vec<String>,
    /// There are more commits after these.
    pub more: bool,
    /// Full hashes of this branch's own commits (not on the base branch), newest first: the
    /// ones whose history can change. Empty on the base branch.
    pub own: Vec<String>,
    /// Full hashes of this branch's commits that are on the base branch already as copies
    /// (merged with "Rebase and merge"). They can't change; updating drops them.
    pub landed: Vec<String>,
}

#[cfg(test)]
pub fn history(project: &Project, limit: usize) -> Result<History, String> {
    history_page(project, 0, limit, "", None)
}

type FullLog = std::sync::Arc<Vec<LogEntry>>;

/// Whole histories for searching and for a file's history, kept while HEAD stays the same.
/// A search then needs no Git call per key press, and a file's history none per page.
static LOG_CACHE: Mutex<Vec<(String, FullLog)>> = Mutex::new(vec![]);

fn full_log(project: &Project, head: &str, path: Option<&str>) -> Result<FullLog, String> {
    let key = format!("{}\u{1f}{head}\u{1f}{}", project.root.display(), path.unwrap_or(""));
    if let Some((_, hit)) = LOG_CACHE.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| *k == key) {
        return Ok(hit.clone());
    }
    let mut args = vec!["-c", "core.quotePath=false", "log", LOG_FORMAT_BODY, "HEAD"];
    // A file's history follows it through renames, like a moved asset. `--skip` doesn't work
    // together with `--follow`, so the whole list is read once and kept.
    match path {
        Some(path) => args.extend(["--follow", "--", path]),
        None => args.push("--"),
    }
    let entries: FullLog = std::sync::Arc::new(parse_entries(&read_ok(project, &args, "Couldn't read the history.")?));
    let mut cache = LOG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.insert(0, (key, entries.clone()));
    cache.truncate(4);
    Ok(entries)
}

/// Every word of the search is somewhere in the message or the author, or the search is the
/// start of the commit's hash. Case doesn't matter.
pub fn matches_search(c: &LogEntry, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return true;
    }
    if q.len() >= 4 && q.bytes().all(|b| b.is_ascii_hexdigit()) && c.full.starts_with(&q) {
        return true;
    }
    let text = format!("{}\n{}\n{}\n{}", c.subject, c.body, c.author, c.email).to_lowercase();
    q.split_whitespace().all(|w| text.contains(w))
}

/// Full hashes of the commits here that aren't on the server yet, newest first. Mid-rebase
/// there's no branch, so nothing counts as unpushed.
fn unpushed_hashes(project: &Project) -> Result<Vec<String>, String> {
    let Ok(branch) = current_branch(project) else { return Ok(vec![]) };
    let mut args = vec!["rev-list".to_string(), "--max-count=1000".into()];
    args.extend(unpushed_revs(project, &branch));
    args.push("--".into());
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    Ok(read_ok(project, &args, "Couldn't read the history.")?.lines().map(str::to_string).collect())
}

/// `limit` commits from `skip` on, newest first. `query` keeps only commits that match the
/// search, and `path` only those that changed that file.
pub fn history_page(project: &Project, skip: usize, limit: usize, query: &str, path: Option<&str>) -> Result<History, String> {
    if let Some(path) = path {
        check_paths(&[path.to_string()])?;
    }
    let head = read(project, &["rev-parse", "--verify", "--quiet", "HEAD"])?;
    if !head.ok {
        return Ok(History { commits: vec![], unpushed: vec![], more: false, own: vec![], landed: vec![] });
    }
    let limit = limit.clamp(1, 1000);
    let page = |list: Vec<LogEntry>| {
        let mut list = list;
        let more = list.len() > limit;
        list.truncate(limit);
        for c in &mut list {
            c.body.clear();
        }
        (list, more)
    };
    std::thread::scope(|s| {
        let unpushed = s.spawn(|| unpushed_hashes(project));
        let own = s.spawn(|| crate::rewrite::own_hashes(project));
        let landed = s.spawn(|| crate::rewrite::landed(project));
        let (commits, more) = if query.trim().is_empty() && path.is_none() {
            let n = format!("-n{}", limit + 1);
            let skip = format!("--skip={skip}");
            page(parse_entries(&read_ok(project, &["log", LOG_FORMAT, &skip, &n, "HEAD", "--"], "Couldn't read the history.")?))
        } else {
            let all = full_log(project, head.stdout.trim(), path)?;
            page(all.iter().filter(|c| matches_search(c, query)).skip(skip).take(limit + 1).cloned().collect())
        };
        let unpushed = unpushed.join().map_err(|_| "Couldn't read the history.".to_string())??;
        let own = own.join().unwrap_or_default();
        let landed = landed.join().unwrap_or_default().into_iter().collect();
        Ok(History { commits, unpushed, more, own, landed })
    })
}

/// The last few commits that changed `path`, newest first. Renames aren't followed: on a big
/// repo that would walk the whole history on every click.
pub fn file_history(project: &Project, path: &str) -> Result<Vec<Commit>, String> {
    check_paths(&[path.to_string()])?;
    if !has_head(project) {
        return Ok(vec![]);
    }
    let out = read_ok(project, &["log", "-n8", Commit::FORMAT, "HEAD", "--", path], "Couldn't read the file's history.")?;
    Ok(Commit::parse_log(&out))
}

pub(crate) fn check_hash(hash: &str) -> Result<(), String> {
    if hash.len() < 4 || hash.len() > 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("That isn't a commit.".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub body: String,
    pub files: Vec<ChangedPath>,
}

/// Merge commits (like pull requests merged into develop) show what they brought in: their
/// changes against the first parent.
pub fn commit_details(project: &Project, hash: &str) -> Result<CommitDetails, String> {
    check_hash(hash)?;
    let body = read_ok(project, &["log", "-1", "--format=%b", hash, "--"], "Couldn't read the commit.")?;
    let files = read_raw(project, &["-c", "core.quotePath=false", "show", "--name-status", "-z", "-M", "-m", "--first-parent", "--format=", hash, "--"], "Couldn't read the commit.")?;
    Ok(CommitDetails { body: body.trim().into(), files: parse_name_status(&files) })
}

#[cfg(test)]
pub fn commit_diff(project: &Project, hash: &str, path: &str) -> Result<Diff, String> {
    commit_diff_with(project, hash, path, None, None)
}

/// The paths to compare for one file: with a rename's old name too, so Git pairs the two and
/// shows what changed instead of a whole new file.
fn diff_paths(path: &str, orig: Option<&str>) -> Result<Vec<String>, String> {
    let paths: Vec<String> = orig.into_iter().chain([path]).map(str::to_string).collect();
    check_paths(&paths)?;
    Ok(paths)
}

/// `binary`: what the page knows already, which saves asking Git LFS about the file. `orig`: a
/// renamed file's old name.
pub fn commit_diff_with(project: &Project, hash: &str, path: &str, binary: Option<bool>, orig: Option<&str>) -> Result<Diff, String> {
    check_hash(hash)?;
    let paths = diff_paths(path, orig)?;
    if binary == Some(true) || is_binary_path(project, path) {
        return Ok(Diff { binary: true, ..Default::default() });
    }
    let mut args = vec!["-c", "core.quotePath=false", "show", "--format=", "--no-color", "--no-ext-diff", "-M", "-m", "--first-parent", hash, "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = read_raw(project, &args, "Couldn't compare the file.")?;
    Ok(finish_diff(out))
}

/// Whether each path is on disk now, relative to the top of the repository.
pub fn paths_exist(project: &Project, paths: &[String]) -> Result<Vec<bool>, String> {
    check_paths(paths)?;
    Ok(paths.iter().map(|p| project.root.join(p).exists()).collect())
}

/// Deletes `.git/index.lock` that a crashed Git program left behind. Refused while any Git
/// runs, or while the lock is fresh, since then it's real.
pub fn remove_index_lock(project: &Project) -> Result<(), String> {
    let lock = git_dir(project)?.join("index.lock");
    let Ok(meta) = std::fs::metadata(&lock) else { return Ok(()) };
    let busy = "Git is still working in another program, so the lock file is in use. Close Rider, Fork, GitHub Desktop and Unreal's Git plugin, wait a moment, then try again.";
    if meta.modified().ok().and_then(|m| m.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(30)) {
        return Err(busy.into());
    }
    if lock_in_use(project, &lock) {
        return Err(busy.into());
    }
    std::fs::remove_file(&lock).map_err(|e| format!("Couldn't remove {}: {e}", lock.display()))
}

/// Whether a Git process is still working on this repository's lock file. Other Git processes
/// on the computer (editors and other programs check their own repositories all the time) don't
/// count.
#[cfg(windows)]
fn lock_in_use(_project: &Project, lock: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    // While Git writes the lock file, it holds it open; nobody else may open it exclusively then.
    std::fs::OpenOptions::new().read(true).share_mode(0).open(lock).is_err()
}

#[cfg(not(windows))]
fn lock_in_use(project: &Project, _lock: &Path) -> bool {
    // A Git process working anywhere inside this repository.
    let Ok(dir) = std::fs::read_dir("/proc") else { return true };
    dir.flatten().any(|e| {
        let comm = std::fs::read_to_string(e.path().join("comm")).unwrap_or_default();
        comm.trim().starts_with("git") && std::fs::read_link(e.path().join("cwd")).is_ok_and(|cwd| cwd.starts_with(&project.root))
    })
}

// ---------- Locks (listing; locking and unlocking are in locks.rs) ----------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lock {
    pub id: String,
    pub path: String,
    pub owner: String,
    pub mine: bool,
    /// When it was locked, as the server wrote it (RFC 3339).
    pub locked_at: String,
}

#[derive(Deserialize)]
pub(crate) struct RawLock {
    #[serde(default)]
    id: String,
    path: String,
    owner: Option<RawOwner>,
    #[serde(default)]
    locked_at: String,
}

#[derive(Deserialize)]
struct RawOwner {
    name: String,
}

#[derive(Deserialize)]
struct Verified {
    #[serde(default)]
    ours: Vec<RawLock>,
    #[serde(default)]
    theirs: Vec<RawLock>,
}

pub(crate) fn to_lock(raw: RawLock, mine: bool) -> Lock {
    Lock { id: raw.id, path: raw.path, owner: raw.owner.map(|o| o.name).unwrap_or_default(), mine, locked_at: raw.locked_at }
}

pub fn parse_verified_locks(json: &str) -> Result<Vec<Lock>, String> {
    let v: Verified = serde_json::from_str(json).map_err(|e| format!("Couldn't read the locks: {e}"))?;
    Ok(v.ours.into_iter().map(|l| to_lock(l, true)).chain(v.theirs.into_iter().map(|l| to_lock(l, false))).collect())
}

/// On GitHub straight from its LFS lock API, elsewhere through `git lfs locks`.
fn locks_within(project: &Project, secs: u64) -> Result<Vec<Lock>, String> {
    crate::locks::list(project, secs)
}

/// Who has which files locked on the server, for the Locks tab and the marks next to changed
/// files.
pub fn locks(project: &Project) -> Result<Vec<Lock>, String> {
    locks_within(project, 60)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn sh(dir: &Path, args: &[&str]) -> String {
        let out = proc::run("git", args, Some(dir)).unwrap();
        assert!(out.ok, "git {args:?} failed: {}", out.message());
        out.stdout
    }

    pub(crate) fn write(dir: &Path, file: &str, content: &[u8]) {
        let path = dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    pub(crate) fn configure(dir: &Path) {
        sh(dir, &["config", "user.name", "Test"]);
        sh(dir, &["config", "user.email", "test@example.com"]);
        sh(dir, &["config", "core.autocrlf", "false"]);
    }

    pub(crate) fn temp(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("ue-dev-hub-gitui-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn project_files(dir: &Path) {
        write(dir, "Game.uproject", br#"{"EngineAssociation":"5.8"}"#);
        write(dir, "ue-dev-hub.toml", b"[project]\nbase_branch = \"develop\"\n\n[git]\nupdate = \"rebase\"\n");
    }

    /// An origin with `develop` and `feat/x`, and a clone on `feat/x`. Returns the clone.
    pub(crate) fn scenario(name: &str) -> PathBuf {
        scenario_in(name, "")
    }

    /// Like `scenario`, with the project (.uproject and ue-dev-hub.toml) in the folder `sub` of
    /// the repository.
    fn scenario_in(name: &str, sub: &str) -> PathBuf {
        let root = temp(name);
        let origin = root.join("origin.git");
        sh(&root, &["init", "-q", "--bare", "-b", "develop", origin.to_str().unwrap()]);
        let seed = root.join("seed");
        sh(&root, &["clone", "-q", "-c", "core.autocrlf=false", origin.to_str().unwrap(), "seed"]);
        configure(&seed);
        project_files(&seed.join(sub));
        write(&seed, "Content/Map.umap", &[0, 1, 2, 0xff]);
        write(&seed, "Notes.txt", b"one\ntwo\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Initial"]);
        sh(&seed, &["push", "-q", "origin", "HEAD:develop"]);
        sh(&seed, &["push", "-q", "origin", "HEAD:feat/x"]);
        let work = root.join("work");
        sh(&root, &["clone", "-q", "-c", "core.autocrlf=false", "-b", "feat/x", origin.to_str().unwrap(), "work"]);
        configure(&work);
        work
    }

    pub(crate) fn project(dir: &Path) -> Project {
        Project::load(dir).unwrap()
    }

    /// Commits what's ticked, sending the ticked files the way the page does.
    fn commit_ticked(log: &Log, p: &Project, summary: &str, body: &str) -> Result<String, String> {
        commit(log, p, summary, body, &ticked(p))
    }

    fn ticked(p: &Project) -> Vec<String> {
        changes(p).unwrap().into_iter().filter(|f| f.staged && f.kind != "C").flat_map(|f| { let orig = f.orig_path.filter(|_| f.kind == "R"); std::iter::once(f.path).chain(orig) }).collect()
    }

    /// Another clone of the scenario's origin, on `branch`.
    pub(crate) fn other_clone(work: &Path, name: &str, branch: &str) -> PathBuf {
        let root = work.parent().unwrap();
        sh(root, &["clone", "-q", "-c", "core.autocrlf=false", "-b", branch, root.join("origin.git").to_str().unwrap(), name]);
        let dir = root.join(name);
        configure(&dir);
        dir
    }

    pub(crate) fn commit_file(log: &Log, p: &Project, file: &str, content: &[u8]) -> String {
        write(&p.root, file, content);
        stage(log, p, &[file.into()]).unwrap();
        commit_ticked(log, p, &format!("Change {file}"), "").unwrap()
    }

    /// Keeps discarded files in a folder next to the repo instead of the trash.
    pub(crate) fn keep_in(dir: PathBuf) -> impl Fn(&Path) -> Result<(), String> {
        move |p: &Path| {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::rename(p, dir.join(p.file_name().unwrap())).map_err(|e| e.to_string())
        }
    }

    fn staged_paths(p: &Project) -> Vec<String> {
        changes(p).unwrap().into_iter().filter(|f| f.staged).map(|f| f.path).collect()
    }

    /// A teammate's new commit on develop.
    fn teammate_commit(work: &Path, file: &str, content: &[u8]) {
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["pull", "-q", "origin", "develop"]);
        write(&seed, file, content);
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Teammate change"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
    }

    #[test]
    fn a_new_repository_gets_its_first_commit_and_push_on_the_base_branch() {
        let root = temp("empty");
        let origin = root.join("origin.git");
        sh(&root, &["init", "-q", "--bare", "-b", "develop", origin.to_str().unwrap()]);
        sh(&root, &["clone", "-q", "-c", "core.autocrlf=false", origin.to_str().unwrap(), "work"]);
        let work = root.join("work");
        configure(&work);
        project_files(&work);
        let p = project(&work);
        let log = Log::default();
        let o = overview(&p).unwrap();
        assert!(!o.on_base && o.branch == "develop", "{:?}", (o.on_base, &o.branch));
        assert!(create_branch(&log, &p, "feat/first").unwrap_err().contains("no commits yet"));
        assert!(stash_push(&log, &p, "x", None).unwrap_err().contains("Commit something first"));
        stage(&log, &p, &["Game.uproject".into(), "ue-dev-hub.toml".into()]).unwrap();
        commit_ticked(&log, &p, "First commit", "").unwrap();
        assert_eq!(overview(&p).unwrap().ahead, 1);
        // Only the very first commit goes on the base branch.
        write(&work, "Notes.txt", b"n\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        assert!(commit_ticked(&log, &p, "Second", "").unwrap_err().contains("can't commit to develop"));
        // It goes to the server once; after that, only through pull requests.
        assert!(push(&log, &p).unwrap().published);
        assert!(overview(&p).unwrap().on_base);
        assert!(push(&log, &p).unwrap_err().contains("can't push to develop"));
        create_branch(&log, &p, "feat/first").unwrap();
        commit_ticked(&log, &p, "Second", "").unwrap();
    }

    #[test]
    fn commits_files_whose_names_start_or_end_with_a_space() {
        let work = scenario("spaces");
        let p = project(&work);
        let log = Log::default();
        for name in [" Leading.txt", "Trailing.txt "] {
            if cfg!(windows) && name.ends_with(' ') {
                continue;
            }
            write(&work, name, b"x\n");
            assert!(changes(&p).unwrap().iter().any(|f| f.path == name), "{:?}", changes(&p).unwrap());
            stage(&log, &p, &[name.into()]).unwrap();
            commit_ticked(&log, &p, name.trim(), "").unwrap();
            assert!(changes(&p).unwrap().is_empty());
        }
    }

    #[test]
    fn reads_a_commit_when_a_file_has_its_name() {
        let work = scenario("hashname");
        let p = project(&work);
        let log = Log::default();
        let full = commit_file(&log, &p, "A.txt", b"a\n");
        let short = &full[..7];
        commit_file(&log, &p, short, b"trap\n");
        let d = commit_details(&p, short).unwrap();
        assert!(d.files.iter().any(|f| f.path == "A.txt"), "{:?}", d.files);
    }

    #[test]
    fn parses_porcelain_v2() {
        let out = "1 .M N... 100644 100644 100644 aaa aaa Source/A.cpp\0\
                   1 A. N... 000000 100644 100644 000 bbb New Folder/B.uasset\0\
                   2 R. N... 100644 100644 100644 ccc ccc R100 Content/New Map.umap\0Content/Old Map.umap\0\
                   u UU N... 100644 100644 100644 100644 d1 d2 d3 Con flict.txt\0\
                   1 .M S.M. 160000 160000 160000 eee eee Tools\0\
                   ? Untracked file.txt\0";
        let files = parse_status(out);
        assert_eq!(files.len(), 6);
        assert_eq!((files[0].kind.as_str(), files[0].staged, files[0].unstaged), ("M", false, true));
        assert_eq!((files[1].path.as_str(), files[1].kind.as_str(), files[1].staged, files[1].binary), ("New Folder/B.uasset", "A", true, true));
        assert_eq!((files[2].path.as_str(), files[2].orig_path.as_deref()), ("Content/New Map.umap", Some("Content/Old Map.umap")));
        assert_eq!(files[2].kind, "R");
        assert_eq!((files[3].path.as_str(), files[3].kind.as_str(), files[3].staged), ("Con flict.txt", "C", false));
        assert!(files[4].submodule && !files[0].submodule);
        assert_eq!((files[5].path.as_str(), files[5].kind.as_str(), files[5].staged), ("Untracked file.txt", "U", false));
    }

    #[test]
    fn keeps_to_the_teams_kinds_of_branch_when_it_set_them() {
        let work = scenario("prefixes");
        let p = project(&work);
        let log = Log::default();
        let team = std::fs::read_to_string(work.join("ue-dev-hub.toml")).unwrap();
        std::fs::write(work.join("ue-dev-hub.toml"), format!("{team}\n[addons.git]\nbranch_prefixes = [\"feat\", \"fix\", \"bad entry\"]\n")).unwrap();
        assert_eq!(branch_prefixes(&p), ["feat", "fix"]);
        for bad in ["chore/x", "my-work", "feature/x", "feat-x"] {
            let problem = branch_name_problem(&p, bad).unwrap_or_default();
            assert!(problem.contains("feat/, fix/"), "{bad}: {problem}");
        }
        assert_eq!(branch_name_problem(&p, "fix/save-menu-crash"), None);
        assert!(create_branch(&log, &p, "wip/x").is_err());
        create_branch(&log, &p, "feat/new-thing").unwrap();
        // ue-dev-hub.local.toml wins, as in the hub.
        std::fs::write(work.join("ue-dev-hub.local.toml"), "[addons.git]\nbranch_prefixes = [\"wip\"]\n").unwrap();
        assert_eq!(branch_prefixes(&p), ["wip"]);
        std::fs::write(work.join("ue-dev-hub.local.toml"), "[addons.git]\nbranch_prefixes = []\n").unwrap();
        assert_eq!(branch_name_problem(&p, "anything-goes"), None);
    }

    #[test]
    fn allows_every_branch_name_git_does() {
        let work = scenario("names");
        let p = project(&work);
        for good in ["fix/save-menu-crash", "my-work", "Feature/X", "feat/x+y", "fix/größe", "a/b/c"] {
            assert_eq!(branch_name_problem(&p, good), None, "{good}");
        }
        for bad in ["", "my work", "a..b", "@{-1}", "-x", "x.lock", "HEAD", "@", "feat/", "a:b", "x~1"] {
            assert!(branch_name_problem(&p, bad).is_some(), "{bad}");
        }
        assert!(is_base("Develop", "develop") && is_base("develop", "develop") && !is_base("feat/develop", "develop"));
    }

    #[test]
    fn switches_to_and_pushes_any_branch_git_allows() {
        let work = scenario("oddnames");
        let p = project(&work);
        let log = Log::default();
        create_branch(&log, &p, "feat/x+y").unwrap();
        commit_file(&log, &p, "Mine.txt", b"mine\n");
        assert!(push(&log, &p).unwrap().published);
        switch_branch(&log, &p, "feat/x").unwrap();
        assert!(overview(&p).unwrap().branches.contains(&"feat/x+y".to_string()));
        switch_branch(&log, &p, "feat/x+y").unwrap();
        assert_eq!(current_branch(&p).unwrap(), "feat/x+y");
    }

    #[test]
    fn colons_are_fine_in_linux_file_names() {
        assert_eq!(config::is_inside("Notes: today.txt"), !cfg!(windows));
        // On Linux, "C:" is just a folder name.
        assert_eq!(config::is_inside("C:/Windows/notepad.exe"), !cfg!(windows));
        assert!(!config::is_inside("../x") && !config::is_inside("/etc/passwd"));
        assert!(check_paths(&["Bad \u{FFFD} name.txt".into()]).unwrap_err().contains("can't read"));
    }

    #[test]
    fn parses_stash_subjects_name_status_and_locks() {
        assert_eq!(parse_stash_subject("On feat/x: Try red"), ("feat/x".into(), "Try red".into()));
        assert_eq!(parse_stash_subject("WIP on feat/x: 1a2b3c Last commit"), ("feat/x".into(), "Changes on feat/x: Last commit".into()));
        let files = parse_name_status("M\0a.txt\0R100\0old.txt\0new.txt\0C75\0src.txt\0copy.txt\0");
        assert_eq!(files[1].orig_path.as_deref(), Some("old.txt"));
        assert_eq!((files[2].kind.as_str(), files[2].orig_path.as_deref()), ("A", None));
        let json = r#"{"ours":[{"id":"1","path":"Content/A.uasset","owner":{"name":"jonas"},"locked_at":"2026-01-01T00:00:00Z"}],
                       "theirs":[{"id":"2","path":"Content/B.umap","owner":{"name":"priya"},"locked_at":"2026-01-01T00:00:00Z"}]}"#;
        let locks = parse_verified_locks(json).unwrap();
        assert_eq!(locks, vec![
            Lock { id: "1".into(), path: "Content/A.uasset".into(), owner: "jonas".into(), mine: true, locked_at: "2026-01-01T00:00:00Z".into() },
            Lock { id: "2".into(), path: "Content/B.umap".into(), owner: "priya".into(), mine: false, locked_at: "2026-01-01T00:00:00Z".into() },
        ]);
    }

    #[test]
    fn stages_diffs_and_discards() {
        let work = scenario("stage");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Notes.txt", b"one\nTWO\n");
        write(&work, "Content/Map.umap", &[9, 9, 9]);
        write(&work, "New File.txt", b"hello\n");

        assert_eq!(changes(&p).unwrap().len(), 3);
        let d = diff(&p, "Notes.txt").unwrap();
        assert!(d.text.contains("-two") && d.text.contains("+TWO"), "{}", d.text);
        assert!(diff(&p, "Content/Map.umap").unwrap().binary);
        assert!(diff(&p, "New File.txt").unwrap().text.contains("+hello"));
        assert!(diff(&p, "../outside.txt").is_err());

        stage(&log, &p, &["Notes.txt".into(), "New File.txt".into()]).unwrap();
        assert_eq!(staged_paths(&p), vec!["New File.txt".to_string(), "Notes.txt".to_string()]);
        unstage(&log, &p, &["Notes.txt".into()]).unwrap();
        assert_eq!(staged_paths(&p), vec!["New File.txt".to_string()]);

        let kept = work.parent().unwrap().join("kept");
        discard_with(&log, &p, "Notes.txt", keep_in(kept.clone())).unwrap();
        discard_with(&log, &p, "New File.txt", keep_in(kept.clone())).unwrap();
        discard_with(&log, &p, "Content/Map.umap", keep_in(kept.clone())).unwrap();
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "one\ntwo\n");
        assert_eq!(std::fs::read(work.join("Content/Map.umap")).unwrap(), vec![0, 1, 2, 0xff]);
        assert!(!work.join("New File.txt").exists());
        // Our versions were kept, not lost, and nothing is left in the git folder.
        assert_eq!(std::fs::read_to_string(kept.join("Notes.txt")).unwrap(), "one\nTWO\n");
        assert_eq!(std::fs::read_to_string(kept.join("New File.txt")).unwrap(), "hello\n");
        assert_eq!(std::fs::read(kept.join("Map.umap")).unwrap(), vec![9, 9, 9]);
        let aside = work.join(".git/ue-dev-hub/discarding");
        assert!(!aside.exists() || std::fs::read_dir(&aside).unwrap().next().is_none());
    }

    #[test]
    fn a_stash_comes_back_with_its_ticks() {
        let work = scenario("stashticks");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Notes.txt", b"ticked\n");
        write(&work, "Other.txt", b"not ticked\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        stash_push(&log, &p, "Both", None).unwrap();
        let id = stashes(&p).unwrap()[0].id.clone();
        stash_pop(&log, &p, &id).unwrap();
        assert_eq!(staged_paths(&p), vec!["Notes.txt".to_string()]);
        assert!(changes(&p).unwrap().iter().any(|f| f.path == "Other.txt" && !f.staged));
    }

    #[test]
    fn a_stashed_file_shows_what_changed() {
        let work = scenario("stashdiff");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Notes.txt", b"stashed edit\n");
        write(&work, "Fresh.txt", b"brand new\n");
        stash_push(&log, &p, "Peek", None).unwrap();
        let id = stashes(&p).unwrap()[0].id.clone();
        assert!(stash_diff(&p, &id, "Notes.txt", None, None).unwrap().text.contains("+stashed edit"));
        assert!(stash_diff(&p, &id, "Fresh.txt", None, None).unwrap().text.contains("+brand new"));
        assert!(stash_diff(&p, &id, "Content/Map.umap", Some(true), None).unwrap().binary);
        assert_eq!(paths_exist(&p, &["Notes.txt".into(), "Fresh.txt".into()]).unwrap(), vec![true, false]);
    }

    #[test]
    fn a_stashed_rename_shows_as_a_rename() {
        let work = scenario("stashdiffrename");
        let p = project(&work);
        let log = Log::default();
        let lines: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        write(&work, "Long.txt", lines.as_bytes());
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Long"]);
        std::fs::remove_file(work.join("Long.txt")).unwrap();
        write(&work, "Longer.txt", lines.replace("line 7\n", "line seven\n").as_bytes());
        sh(&work, &["add", "-A"]);
        stash_push(&log, &p, "Moved", None).unwrap();
        let s = &stashes(&p).unwrap()[0];
        let f = s.files.iter().find(|f| f.path == "Longer.txt").unwrap();
        assert_eq!(f.orig_path.as_deref(), Some("Long.txt"));
        let d = stash_diff(&p, &s.id, &f.path, None, f.orig_path.as_deref()).unwrap();
        assert!(d.text.contains("rename from Long.txt") && d.text.contains("+line seven"), "{}", d.text);
        assert!(!d.text.contains("+line 1\n"));
    }

    #[test]
    fn file_names_are_never_patterns() {
        let work = scenario("literal");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Plan[1].txt", b"a\n");
        write(&work, "Plan1.txt", b"b\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Plans"]);
        write(&work, "Plan[1].txt", b"edited\n");
        write(&work, "Plan1.txt", b"precious\n");

        stage(&log, &p, &["Plan[1].txt".into()]).unwrap();
        assert_eq!(staged_paths(&p), vec!["Plan[1].txt".to_string()]);
        unstage(&log, &p, &["Plan[1].txt".into()]).unwrap();
        stash_push(&log, &p, "One plan", Some(vec!["Plan[1].txt".into()])).unwrap();
        assert_eq!(changes(&p).unwrap().iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["Plan1.txt"]);
        let id = stashes(&p).unwrap()[0].id.clone();
        assert_eq!(stash_files(&p, &id).unwrap().len(), 1);
        stash_pop(&log, &p, &id).unwrap();
        discard_with(&log, &p, "Plan[1].txt", keep_in(work.parent().unwrap().join("kept-literal"))).unwrap();
        assert_eq!(std::fs::read_to_string(work.join("Plan1.txt")).unwrap(), "precious\n");
        assert_eq!(std::fs::read_to_string(work.join("Plan[1].txt")).unwrap(), "a\n");
    }

    #[test]
    fn renames_are_ticked_and_discarded_as_a_whole() {
        let work = scenario("rename");
        let p = project(&work);
        let log = Log::default();
        sh(&work, &["mv", "Content/Map.umap", "Content/Renamed.umap"]);
        let r = changes(&p).unwrap();
        assert_eq!((r[0].kind.as_str(), r[0].orig_path.as_deref()), ("R", Some("Content/Map.umap")));
        // Unticking the rename must not leave the old file's deletion ticked.
        unstage(&log, &p, &["Content/Renamed.umap".into()]).unwrap();
        assert!(staged_paths(&p).is_empty(), "{:?}", changes(&p).unwrap());
        // Ticking both sides again makes it a rename again.
        stage(&log, &p, &["Content/Renamed.umap".into(), "Content/Map.umap".into()]).unwrap();
        assert_eq!(changes(&p).unwrap()[0].kind, "R");

        discard_with(&log, &p, "Content/Renamed.umap", keep_in(work.parent().unwrap().join("kept-rename"))).unwrap();
        std::fs::remove_file(work.join("Notes.txt")).unwrap();
        discard_with(&log, &p, "Notes.txt", keep_in(work.parent().unwrap().join("kept-rename"))).unwrap();
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
        assert!(work.join("Notes.txt").is_file());
        assert!(work.join("Content/Map.umap").is_file());
        assert!(!work.join("Content/Renamed.umap").exists());

        // A renamed file that was edited again after ticking (RM) is discarded too.
        sh(&work, &["mv", "Notes.txt", "Moved Notes.txt"]);
        write(&work, "Moved Notes.txt", b"edited after the move\n");
        assert_eq!(changes(&p).unwrap()[0].kind, "R");
        discard_with(&log, &p, "Moved Notes.txt", keep_in(work.parent().unwrap().join("kept-rename-edit"))).unwrap();
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
        assert_eq!(std::fs::read(work.join("Notes.txt")).unwrap(), b"one\ntwo\n");
    }

    #[test]
    fn ticks_a_staged_rename_again_by_its_new_name() {
        // Like "Include all" after `git mv`: the page sends the new name; the old one is already
        // gone from the disk and the index, and must not be handed to Git.
        let work = scenario("rename-again");
        let p = project(&work);
        let log = Log::default();
        sh(&work, &["mv", "Content/Map.umap", "Content/Renamed.umap"]);
        stage(&log, &p, &["Content/Renamed.umap".into(), "Notes.txt".into()]).unwrap();
        let r = changes(&p).unwrap();
        let renamed = r.iter().find(|f| f.path == "Content/Renamed.umap").unwrap();
        assert!(renamed.kind == "R" && renamed.staged && !renamed.unstaged, "{r:?}");
        // Unticking it still brings the old file back into the index.
        unstage(&log, &p, &["Content/Renamed.umap".into()]).unwrap();
        assert!(staged_paths(&p).iter().all(|x| x != "Content/Map.umap" && x != "Content/Renamed.umap"), "{:?}", changes(&p).unwrap());
    }

    #[test]
    fn stashes_a_staged_rename_as_a_whole() {
        let work = scenario("rename-stash");
        let p = project(&work);
        let log = Log::default();
        sh(&work, &["mv", "Content/Map.umap", "Content/Renamed.umap"]);
        stash_push(&log, &p, "Rename", Some(vec!["Content/Renamed.umap".into()])).unwrap();
        let left = changes(&p).unwrap();
        assert!(!left.iter().any(|f| f.path.starts_with("Content/")), "{left:?}");
        assert!(work.join("Content/Map.umap").is_file() && !work.join("Content/Renamed.umap").exists());
    }

    #[test]
    fn shows_a_staged_deletion() {
        let work = scenario("deletion");
        let p = project(&work);
        sh(&work, &["rm", "-q", "Notes.txt"]);
        let d = diff(&p, "Notes.txt").unwrap();
        assert!(d.text.contains("-one") && d.text.contains("-two"), "{}", d.text);
    }

    #[test]
    fn refuses_to_discard_a_submodule() {
        let work = scenario("submodule");
        let root = work.parent().unwrap().to_path_buf();
        sh(&root, &["init", "-q", "-b", "main", "subsrc"]);
        let sub = root.join("subsrc");
        configure(&sub);
        write(&sub, "tool.txt", b"v1\n");
        sh(&sub, &["add", "-A"]);
        sh(&sub, &["commit", "-qm", "Tool"]);
        sh(&work, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.to_str().unwrap(), "Tools"]);
        sh(&work, &["commit", "-qm", "Add Tools"]);
        write(&work.join("Tools"), "tool.txt", b"edited\n");
        let p = project(&work);
        assert!(changes(&p).unwrap().iter().any(|f| f.path == "Tools" && f.submodule));
        assert!(discard_with(&Log::default(), &p, "Tools", keep_in(root.join("kept-sub"))).unwrap_err().contains("submodule"));
        assert_eq!(std::fs::read_to_string(work.join("Tools/tool.txt")).unwrap(), "edited\n");
    }

    #[test]
    fn works_before_the_first_commit() {
        let root = temp("unborn");
        sh(&root, &["init", "-q", "-b", "feat/start", "work"]);
        let work = root.join("work");
        configure(&work);
        project_files(&work);
        let p = project(&work);
        let log = Log::default();
        let o = overview(&p).unwrap();
        assert_eq!((o.branch.as_str(), o.ahead, o.files.len()), ("feat/start", 0, 2));
        assert!(history(&p, 10).unwrap().commits.is_empty());
        stage(&log, &p, &["Game.uproject".into()]).unwrap();
        assert!(diff(&p, "Game.uproject").unwrap().text.contains("EngineAssociation"));
        unstage(&log, &p, &["Game.uproject".into()]).unwrap();
        assert!(staged_paths(&p).is_empty());
        stage(&log, &p, &["Game.uproject".into(), "ue-dev-hub.toml".into()]).unwrap();
        commit_ticked(&log, &p, "Start", "").unwrap();
        assert_eq!(history(&p, 10).unwrap().commits.len(), 1);
    }

    #[test]
    fn commits_only_on_feature_branches() {
        let work = scenario("commit");
        let p = project(&work);
        let log = Log::default();
        assert!(commit_ticked(&log, &p, "Nothing", "").unwrap_err().contains("Tick"));
        write(&work, "Notes.txt", b"changed\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        assert!(commit_ticked(&log, &p, "  ", "").unwrap_err().contains("summary"));
        let hash = commit_ticked(&log, &p, "Change notes", "Because.").unwrap();
        assert_eq!(sh(&work, &["log", "-1", "--format=%h %s"]), format!("{hash} Change notes"));
        assert_eq!(sh(&work, &["log", "-1", "--format=%b"]), "Because.");
        let o = overview(&p).unwrap();
        assert_eq!(o.ahead, 1);
        assert!(o.on_server);
        assert_eq!(history(&p, 10).unwrap().unpushed, vec![sh(&work, &["rev-parse", &hash])]);

        sh(&work, &["switch", "-q", "develop"]);
        write(&work, "Notes.txt", b"on develop\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(commit_ticked(&log, &p, "Sneaky", "").unwrap_err().contains("can't commit to develop"));
        assert!(push(&log, &p).unwrap_err().contains("can't push to develop"));
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
    }

    #[test]
    fn nothing_changes_while_git_is_locked() {
        let work = scenario("locked");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Notes.txt", b"changed\n");
        std::fs::write(work.join(".git/index.lock"), b"").unwrap();
        assert!(overview(&p).unwrap().repo_busy.is_some());
        assert!(stage(&log, &p, &["Notes.txt".into()]).unwrap_err().contains("index.lock"));
        assert!(commit_ticked(&log, &p, "x", "").unwrap_err().contains("index.lock"));
        assert!(push(&log, &p).unwrap_err().contains("index.lock"));
        assert!(stash_push(&log, &p, "x", None).unwrap_err().contains("index.lock"));
        assert!(create_branch(&log, &p, "feat/y").unwrap_err().contains("index.lock"));
        assert!(discard_with(&log, &p, "Notes.txt", keep_in(work.parent().unwrap().join("k"))).unwrap_err().contains("index.lock"));
        // A fresh lock is never removed: it may be in use.
        assert!(remove_index_lock(&p).is_err());
        assert!(work.join(".git/index.lock").exists());
        // An old lock that a program still holds open stays too; once nothing holds it, it goes,
        // whatever Git runs elsewhere on the computer.
        let old = std::time::SystemTime::now() - Duration::from_secs(120);
        let held = std::fs::File::options().write(true).open(work.join(".git/index.lock")).unwrap();
        held.set_modified(old).unwrap();
        if cfg!(windows) {
            assert!(remove_index_lock(&p).is_err());
        }
        drop(held);
        remove_index_lock(&p).unwrap();
        assert!(!work.join(".git/index.lock").exists());
    }

    #[test]
    fn pushes_without_overwriting_others() {
        let work = scenario("push");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Mine.txt", b"mine\n");
        stage(&log, &p, &["Mine.txt".into()]).unwrap();
        commit_ticked(&log, &p, "Mine", "").unwrap();
        let r = push(&log, &p).unwrap();
        assert_eq!((r.commits, r.published), (1, false));
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));

        // A teammate pushes to the same branch; our next push must not overwrite it.
        let other = other_clone(&work, "other", "feat/x");
        write(&other, "Theirs.txt", b"theirs\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Theirs"]);
        sh(&other, &["push", "-q"]);
        write(&work, "Mine2.txt", b"more\n");
        stage(&log, &p, &["Mine2.txt".into()]).unwrap();
        commit_ticked(&log, &p, "Mine again", "").unwrap();
        assert!(push(&log, &p).unwrap_err().contains("overwrite"));
        sh(&work, &["fetch", "-q"]);
        assert_eq!(sh(&work, &["log", "-1", "--format=%s", "origin/feat/x"]), "Theirs");
    }

    #[test]
    fn updates_then_pushes_the_rebased_branch() {
        let work = scenario("rebasepush");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Mine.txt", b"mine\n");
        stage(&log, &p, &["Mine.txt".into()]).unwrap();
        commit_ticked(&log, &p, "Mine", "").unwrap();
        push(&log, &p).unwrap();
        teammate_commit(&work, "Theirs.txt", b"theirs\n");
        teammate_commit(&work, "Theirs2.txt", b"theirs\n");

        git::check_updates(&log, &p).unwrap();
        assert_eq!(overview(&p).unwrap().incoming, 2);
        pull(&log, &p, false).unwrap();
        // Only our own rebased commit counts as unpushed, not the team's two.
        let o = overview(&p).unwrap();
        assert_eq!((o.ahead, o.incoming), (1, 0));
        assert_eq!(history(&p, 10).unwrap().unpushed.len(), 1);
        // The server still has the pre-rebase commit; it's ours, so the push replaces it.
        let r = push(&log, &p).unwrap();
        assert_eq!(r.commits, 1);
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&work, &["rev-parse", "origin/feat/x"]));
        assert!(work.join("Theirs2.txt").is_file());
    }

    #[test]
    fn creates_publishes_and_switches_branches() {
        let work = scenario("branch");
        let p = project(&work);
        let log = Log::default();
        assert!(create_branch(&log, &p, "bad name").unwrap_err().contains("No spaces"));
        assert!(create_branch(&log, &p, "feat/x").unwrap_err().contains("already exists"));
        // Uncommitted changes come along to a new branch.
        write(&work, "Notes.txt", b"wip\n");
        create_branch(&log, &p, "feat/new-thing").unwrap();
        assert_eq!(current_branch(&p).unwrap(), "feat/new-thing");
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "wip\n");
        // But switching to an existing branch needs a clean working tree.
        assert!(switch_branch(&log, &p, "feat/x").unwrap_err().contains("uncommitted"));
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        commit_ticked(&log, &p, "WIP", "").unwrap();
        assert!(!overview(&p).unwrap().on_server);
        assert!(push(&log, &p).unwrap().published);
        assert!(overview(&p).unwrap().on_server);
        switch_branch(&log, &p, "feat/x").unwrap();
        assert_eq!(current_branch(&p).unwrap(), "feat/x");
        assert!(switch_branch(&log, &p, "--orphan").is_err());
    }

    #[test]
    fn a_failing_hook_doesnt_hide_a_switch_that_worked() {
        let work = scenario("hook");
        let p = project(&work);
        write(&work, ".git/hooks/post-checkout", b"#!/bin/sh\necho hook failed >&2\nexit 1\n");
        // Git skips hooks that aren't executable, which only matters outside Windows.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let hook = work.join(".git/hooks/post-checkout");
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let warnings = create_branch(&Log::default(), &p, "feat/hooked").unwrap();
        assert_eq!(current_branch(&p).unwrap(), "feat/hooked");
        assert!(warnings.iter().any(|w| w.contains("hook")), "{warnings:?}");
    }

    #[test]
    fn stashes_and_brings_back_changes() {
        let work = scenario("stash");
        let p = project(&work);
        let log = Log::default();
        assert!(stash_push(&log, &p, "x", None).unwrap_err().contains("no changes"));
        write(&work, "Notes.txt", b"stashed\n");
        write(&work, "New.txt", b"new\n");
        write(&work, "Content/Map.umap", &[5, 5]);
        stash_push(&log, &p, "Only notes", Some(vec!["Notes.txt".into()])).unwrap();
        stash_push(&log, &p, "", None).unwrap();
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());

        let list = stashes(&p).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "Changes on feat/x");
        assert_eq!(list[1].name, "Only notes");
        let mut paths: Vec<_> = list[0].files.iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, vec!["Content/Map.umap", "New.txt"]);

        // Bringing back is refused while the same file changed again.
        write(&work, "Notes.txt", b"changed again\n");
        assert!(stash_pop(&log, &p, &list[1].id).unwrap_err().contains("Notes.txt"));
        discard_with(&log, &p, "Notes.txt", keep_in(work.parent().unwrap().join("kept3"))).unwrap();
        // A new file from the stash that exists again by now is refused too.
        write(&work, "New.txt", b"made again\n");
        assert!(stash_pop(&log, &p, &list[0].id).unwrap_err().contains("New.txt"));
        std::fs::remove_file(work.join("New.txt")).unwrap();

        // Ids stay valid when other stashes go away.
        stash_pop(&log, &p, &list[0].id).unwrap();
        assert!(work.join("New.txt").is_file());
        stash_pop(&log, &p, &list[1].id).unwrap();
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "stashed\n");
        assert!(stashes(&p).unwrap().is_empty());

        // A stash from another version of the file is refused instead of leaving conflicts.
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Keep it"]);
        write(&work, "Notes.txt", b"stashed on feat/x\n");
        stash_push(&log, &p, "Old notes", None).unwrap();
        write(&work, "Notes.txt", b"committed since\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        commit_ticked(&log, &p, "Change notes", "").unwrap();
        let old = stashes(&p).unwrap()[0].id.clone();
        assert!(stash_pop(&log, &p, &old).unwrap_err().contains("different here"));
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
        stash_drop(&log, &p, &old).unwrap();
        assert!(stash_drop(&log, &p, &old).is_err());
        assert!(stashes(&p).unwrap().is_empty());
    }

    #[test]
    fn a_stashed_rename_checks_its_old_name_too() {
        let work = scenario("stashrename");
        let p = project(&work);
        let log = Log::default();
        sh(&work, &["mv", "Notes.txt", "Renamed.txt"]);
        stash_push(&log, &p, "Rename", None).unwrap();
        let id = stashes(&p).unwrap()[0].id.clone();
        assert!(stash_files(&p, &id).unwrap().iter().any(|f| f.orig_path.as_deref() == Some("Notes.txt")));
        write(&work, "Notes.txt", b"changed meanwhile\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        commit_ticked(&log, &p, "Change notes", "").unwrap();
        assert!(stash_pop(&log, &p, &id).unwrap_err().contains("Notes.txt"));
        assert!(changes(&p).unwrap().is_empty(), "{:?}", changes(&p).unwrap());
    }

    #[test]
    fn shows_commit_details_also_for_merges() {
        let work = scenario("history");
        let p = project(&work);
        let h = history(&p, 10).unwrap();
        assert_eq!(h.commits.len(), 1);
        assert!(h.unpushed.is_empty());
        let d = commit_details(&p, &h.commits[0].hash).unwrap();
        let mut paths: Vec<_> = d.files.iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, vec!["Content/Map.umap", "Game.uproject", "Notes.txt", "ue-dev-hub.toml"]);
        assert!(commit_diff(&p, &h.commits[0].hash, "Notes.txt").unwrap().text.contains("+two"));
        assert!(commit_diff(&p, &h.commits[0].hash, "Content/Map.umap").unwrap().binary);
        assert!(commit_details(&p, "HEAD; rm").is_err());
        assert_eq!(file_history(&p, "Notes.txt").unwrap().len(), 1);

        // A merge commit, like a pull request merged on the server, lists what it brought in.
        sh(&work, &["switch", "-q", "-c", "feat/side"]);
        write(&work, "Side.txt", b"side\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Side"]);
        sh(&work, &["switch", "-q", "feat/x"]);
        write(&work, "Main.txt", b"main\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Main"]);
        sh(&work, &["merge", "-q", "--no-ff", "--no-edit", "feat/side"]);
        let merge = sh(&work, &["rev-parse", "--short", "HEAD"]);
        let d = commit_details(&p, &merge).unwrap();
        assert_eq!(d.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["Side.txt"]);
        assert!(commit_diff(&p, &merge, "Side.txt").unwrap().text.contains("+side"));
    }

    #[test]
    fn pull_refuses_to_merge() {
        let work = scenario("pullmerge");
        write(&work, "ue-dev-hub.local.toml", b"[git]\nupdate = \"merge\"\n");
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "Mine.txt", b"m\n");
        assert!(!overview(&p).unwrap().fast_forward);
        assert!(pull(&log, &p, false).unwrap_err().contains("only rebases"));
    }

    #[test]
    fn updates_the_base_branch_also_where_the_project_merges() {
        let work = scenario("pullbase");
        write(&work, "ue-dev-hub.local.toml", b"[git]\nupdate = \"merge\"\n");
        sh(&work, &["checkout", "-q", "develop"]);
        let p = project(&work);
        let log = Log::default();
        teammate_commit(&work, "Team.txt", b"t\n");
        git::check_updates(&log, &p).unwrap();
        let o = overview(&p).unwrap();
        assert!(o.on_base && o.fast_forward);
        // What the server has more is what Update brings, not a push to "your branch" to get first.
        assert_eq!((o.incoming, o.server_only, o.replaces_on_server), (1, 0, false));
        pull(&log, &p, false).unwrap();
        let o = overview(&p).unwrap();
        assert_eq!((o.incoming, o.server_only), (0, 0));
        assert!(work.join("Team.txt").is_file());
    }

    #[test]
    fn works_when_the_project_is_deeper_in_the_repo() {
        let work = scenario_in("nested", "Game");
        let p = project(&work.join("Game"));
        let log = Log::default();
        assert_eq!(std::fs::canonicalize(&p.root).unwrap(), std::fs::canonicalize(&work).unwrap());
        write(&work, "Notes.txt", b"one\nTWO\n");
        write(&work, "Game/New.txt", b"new\n");
        write(&work, "Game/Gone.txt", b"gone\n");
        let o = overview(&p).unwrap();
        assert_eq!(PathBuf::from(&o.root), p.root);
        let mut paths: Vec<_> = o.files.iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, vec!["Game/Gone.txt", "Game/New.txt", "Notes.txt"]);
        assert!(diff(&p, "Notes.txt").unwrap().text.contains("+TWO"));
        assert!(diff(&p, "Game/New.txt").unwrap().text.contains("+new"));
        stage(&log, &p, &["Notes.txt".into(), "Game/New.txt".into()]).unwrap();
        assert_eq!(staged_paths(&p), vec!["Game/New.txt".to_string(), "Notes.txt".to_string()]);
        discard_with(&log, &p, "Game/Gone.txt", keep_in(work.parent().unwrap().join("kept-nested"))).unwrap();
        assert!(!work.join("Game/Gone.txt").exists());
        commit_ticked(&log, &p, "Nested", "").unwrap();
        assert!(changes(&p).unwrap().is_empty());
    }

    #[test]
    fn pushes_from_a_clone_that_fetches_only_some_branches() {
        let work = scenario("singlebranch");
        let root = work.parent().unwrap();
        let origin = root.join("origin.git");
        sh(root, &["clone", "-q", "--single-branch", "-c", "core.autocrlf=false", "-b", "develop", origin.to_str().unwrap(), "single"]);
        let single = root.join("single");
        configure(&single);
        let p = project(&single);
        let log = Log::default();
        create_branch(&log, &p, "feat/solo").unwrap();
        commit_file(&log, &p, "Solo.txt", b"1\n");
        assert!(push(&log, &p).unwrap().published);
        let o = overview(&p).unwrap();
        assert_eq!((o.on_server, o.ahead), (true, 0));

        // This clone's fetch settings don't cover feat/solo; the push must still see the server's copy.
        commit_file(&log, &p, "Solo.txt", b"2\n");
        let r = push(&log, &p).unwrap();
        assert_eq!((r.commits, r.published), (1, false));
        assert_eq!(sh(&single, &["rev-parse", "HEAD"]), sh(&origin, &["rev-parse", "refs/heads/feat/solo"]));

        // Deleted on the server: the next push puts it back instead of getting stuck.
        sh(&origin, &["update-ref", "-d", "refs/heads/feat/solo"]);
        commit_file(&log, &p, "Solo.txt", b"3\n");
        assert!(push(&log, &p).unwrap().published);
        assert_eq!(sh(&single, &["rev-parse", "HEAD"]), sh(&origin, &["rev-parse", "refs/heads/feat/solo"]));
        assert_eq!(overview(&p).unwrap().ahead, 0);
    }

    #[test]
    fn a_branch_with_a_similar_name_isnt_taken_for_yours() {
        let work = scenario("similar");
        let p = project(&work);
        let log = Log::default();
        let origin = work.parent().unwrap().join("origin.git");
        sh(&work, &["push", "-q", "origin", "HEAD:refs/heads/someone/feat/z"]);
        create_branch(&log, &p, "feat/z").unwrap();
        commit_file(&log, &p, "Z.txt", b"z\n");
        assert!(push(&log, &p).unwrap().published);
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), sh(&origin, &["rev-parse", "refs/heads/feat/z"]));

        // A server that can't be reached is an error, not "the branch isn't there".
        sh(&work, &["remote", "set-url", "origin", work.parent().unwrap().join("missing.git").to_str().unwrap()]);
        commit_file(&log, &p, "Z.txt", b"zz\n");
        let err = push(&log, &p).unwrap_err();
        assert!(err.contains("Couldn't reach the server"), "{err}");
    }

    #[test]
    fn explains_an_unfinished_rebase() {
        let work = scenario("midrebase");
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "Notes.txt", b"mine\n");
        teammate_commit(&work, "Notes.txt", b"theirs\n");
        sh(&work, &["fetch", "-q", "origin"]);
        assert!(!proc::run("git", &["rebase", "origin/develop"], Some(&work)).unwrap().ok);
        // The page still shows: the busy message explains the rebase, and the bar offers to go back.
        let o = overview(&p).unwrap();
        let busy = o.repo_busy.unwrap_or_default();
        assert!(busy.contains("rebase") && !busy.contains("detached"), "{busy}");
        assert_eq!(o.branch, "feat/x");
        assert!(o.interrupted.is_some_and(|i| i.foreign && i.mid_rebase));
        assert!(history(&p, 10).is_ok());
        sh(&work, &["rebase", "--abort"]);
        assert!(overview(&p).is_ok());
    }

    #[test]
    fn commits_only_what_the_page_showed_as_ticked() {
        let work = scenario("ticked");
        let p = project(&work);
        let log = Log::default();
        write(&work, "A.txt", b"a\n");
        write(&work, "B.txt", b"b\n");
        stage(&log, &p, &["A.txt".into()]).unwrap();
        let page = ticked(&p);
        // Another program ticks B behind the page's back.
        sh(&work, &["add", "B.txt"]);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(commit(&log, &p, "Only A", "", &page).unwrap_err().contains("ticked files changed"));
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        commit(&log, &p, "A and B", "", &["B.txt".into(), "A.txt".into()]).unwrap();

        // A rename is sent with both of its names.
        sh(&work, &["mv", "Notes.txt", "Renamed.txt"]);
        assert!(commit(&log, &p, "Rename", "", &["Renamed.txt".into()]).is_err());
        commit(&log, &p, "Rename", "", &["Renamed.txt".into(), "Notes.txt".into()]).unwrap();
        assert!(changes(&p).unwrap().is_empty());
    }

    #[test]
    fn a_file_locked_by_someone_else_blocks_the_commit() {
        let work = scenario("lockcommit");
        let p = project(&work);
        let log = Log::default();
        write(&work, "Content/Map.umap", &[7]);
        stage(&log, &p, &["Content/Map.umap".into()]).unwrap();
        let lock = |mine| move |_: &Project| Ok(vec![Lock { id: "7".into(), path: "Content/Map.umap".into(), owner: "sam".into(), mine, locked_at: String::new() }]);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        let err = commit_with(&log, &p, "Map", "", &ticked(&p), lock(false)).unwrap_err();
        assert!(err.contains("locked by sam"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        commit_with(&log, &p, "Map", "", &ticked(&p), lock(true)).unwrap();
        assert_ne!(sh(&work, &["rev-parse", "HEAD"]), before);
    }

    #[test]
    fn a_file_called_head_doesnt_confuse_git() {
        let work = scenario("headfile");
        let p = project(&work);
        let log = Log::default();
        let hash = commit_file(&log, &p, "HEAD", b"not a revision\n");
        assert_eq!(overview(&p).unwrap().ahead, 1);
        let h = history(&p, 10).unwrap();
        assert_eq!((h.commits.len(), h.unpushed.clone()), (2, vec![sh(&work, &["rev-parse", &hash])]));
        assert_eq!(commit_details(&p, &hash).unwrap().files[0].path, "HEAD");
        assert_eq!(file_history(&p, "HEAD").unwrap().len(), 1);
        assert_eq!(push(&log, &p).unwrap().commits, 1);
        assert_eq!(overview(&p).unwrap().ahead, 0);
    }

    #[test]
    fn diffs_keep_their_last_blank_line() {
        let work = scenario("blankline");
        let p = project(&work);
        let log = Log::default();
        let hash = commit_file(&log, &p, "Blank.txt", b"x\n\n");
        write(&work, "Blank.txt", b"y\n\n");
        let d = diff(&p, "Blank.txt").unwrap();
        assert!(d.text.ends_with("+y\n \n"), "{:?}", d.text);
        let c = commit_diff(&p, &hash, "Blank.txt").unwrap();
        assert!(c.text.ends_with("+x\n+\n"), "{:?}", c.text);
    }

    #[test]
    fn a_failed_discard_changes_nothing() {
        let work = scenario("discardfail");
        let p = Project::load_ignoring_busy(&work).unwrap();
        let kept = work.parent().unwrap().join("kept-fail");
        write(&work, "Notes.txt", b"precious\n");
        // Git itself fails: another program holds its lock.
        std::fs::write(work.join(".git/index.lock"), b"").unwrap();
        let err = discard_with(&Log::default(), &p, "Notes.txt", keep_in(kept.clone())).unwrap_err();
        std::fs::remove_file(work.join(".git/index.lock")).unwrap();
        assert!(err.contains("was put back"), "{err}");
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "precious\n");
        assert!(!kept.exists());
    }

    #[test]
    fn a_discard_that_fails_halfway_is_rolled_back() {
        let work = scenario("discardhalf");
        let p = project(&work);
        std::fs::create_dir_all(work.join("Moved")).unwrap();
        sh(&work, &["mv", "Notes.txt", "Moved/Notes.txt"]);
        let moved = work.join("Moved/Notes.txt");
        // Something holds the new file, so putting the old name back works but deleting the new
        // one fails.
        #[cfg(windows)]
        let _hold = {
            use std::os::windows::fs::OpenOptionsExt;
            const SHARE_READ_WRITE: u32 = 1 | 2;
            std::fs::OpenOptions::new().read(true).share_mode(SHARE_READ_WRITE).open(&moved).unwrap()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(work.join("Moved"), std::fs::Permissions::from_mode(0o555)).unwrap();
            if std::fs::write(work.join("Moved/probe"), b"").is_ok() {
                // Running as root, which ignores the permissions; nothing to test.
                std::fs::set_permissions(work.join("Moved"), std::fs::Permissions::from_mode(0o755)).unwrap();
                return;
            }
        }
        let err = discard_with(&Log::default(), &p, "Moved/Notes.txt", keep_in(work.parent().unwrap().join("kept-half"))).unwrap_err();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(work.join("Moved"), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(err.contains("was put back"), "{err}");
        assert!(!work.join("Notes.txt").exists());
        assert_eq!(std::fs::read_to_string(&moved).unwrap(), "one\ntwo\n");
        let c = changes(&p).unwrap();
        assert_eq!((c.len(), c[0].kind.as_str(), c[0].staged, c[0].orig_path.as_deref()), (1, "R", true, Some("Notes.txt")), "{c:?}");
    }

    #[test]
    fn a_failed_stash_pop_keeps_the_stash() {
        let work = scenario("popfail");
        let p = Project::load_ignoring_busy(&work).unwrap();
        let log = Log::default();
        write(&work, "Notes.txt", b"stashed\n");
        stash_push(&log, &p, "Keep me", None).unwrap();
        let id = stashes(&p).unwrap()[0].id.clone();
        std::fs::write(work.join(".git/index.lock"), b"").unwrap();
        let err = stash_pop(&log, &p, &id).unwrap_err();
        std::fs::remove_file(work.join(".git/index.lock")).unwrap();
        assert!(err.contains("still in the list"), "{err}");
        assert_eq!(stashes(&p).unwrap().len(), 1);
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "one\ntwo\n");
        stash_pop(&log, &p, &id).unwrap();
        assert_eq!(std::fs::read_to_string(work.join("Notes.txt")).unwrap(), "stashed\n");
    }
    #[test]
    fn pages_searches_and_follows_files_through_the_history() {
        let work = scenario("paging");
        let p = project(&work);
        let log = Log::default();
        for i in 0..5 {
            commit_file(&log, &p, "Notes.txt", format!("version {i}\n").as_bytes());
        }
        let all = history_page(&p, 0, 100, "", None).unwrap();
        assert_eq!(all.commits.len(), 6);
        assert!(!all.more);
        assert_eq!(all.unpushed.len(), 5);
        let first = history_page(&p, 0, 2, "", None).unwrap();
        let second = history_page(&p, 2, 2, "", None).unwrap();
        assert!(first.more && second.more);
        assert_eq!(first.commits[1].full, all.commits[1].full);
        assert_eq!(second.commits[0].full, all.commits[2].full);
        assert!(all.commits.windows(2).all(|w| w[0].time >= w[1].time));

        // Searching looks at the message, the author and the hash, by every word.
        sh(&work, &["commit", "-q", "--allow-empty", "-m", "Fix the save menu", "-m", "Crashed on quit."]);
        assert_eq!(history_page(&p, 0, 100, "save FIX", None).unwrap().commits.len(), 1);
        assert_eq!(history_page(&p, 0, 100, "crashed", None).unwrap().commits.len(), 1);
        assert_eq!(history_page(&p, 0, 100, "save nothing", None).unwrap().commits.len(), 0);
        let full = sh(&work, &["rev-parse", "HEAD"]);
        let hit = history_page(&p, 0, 100, &full[..7], None).unwrap();
        assert_eq!(hit.commits[0].full, full);
        assert!(hit.commits[0].body.is_empty(), "bodies aren't sent to the page");
        let paged = history_page(&p, 1, 2, "change", None).unwrap();
        assert_eq!((paged.commits.len(), paged.more), (2, true));

        // A file's history follows it through a rename.
        sh(&work, &["mv", "Notes.txt", "Moved.txt"]);
        sh(&work, &["commit", "-qm", "Move notes"]);
        let moved = history_page(&p, 0, 100, "", Some("Moved.txt")).unwrap();
        assert_eq!(moved.commits.len(), 7, "{:?}", moved.commits.iter().map(|c| &c.subject).collect::<Vec<_>>());
        assert_eq!(history_page(&p, 0, 100, "version", Some("Moved.txt")).unwrap().commits.len(), 0);
        assert!(history_page(&p, 0, 100, "", Some("../x")).is_err());
    }

    #[test]
    fn diffs_from_the_list_need_fewer_questions_but_say_the_same() {
        let work = scenario("hints");
        let p = project(&work);
        write(&work, "Notes.txt", b"changed\n");
        write(&work, "New.txt", b"brand new\n");
        let hint = |binary, untracked| Some(DiffHint { binary, untracked });
        assert_eq!(diff_with(&p, "Notes.txt", hint(false, false)).unwrap().text, diff(&p, "Notes.txt").unwrap().text);
        assert!(diff_with(&p, "New.txt", hint(false, true)).unwrap().text.contains("+brand new"));
        assert!(diff_with(&p, "Content/Map.umap", hint(true, false)).unwrap().binary);
        assert!(diff_with(&p, "../x", hint(false, false)).is_err());
        let page = stashes_page(&p, 0, 1).unwrap();
        assert_eq!((page.total, page.stashes.len()), (0, 0));
    }

    #[test]
    fn pushes_up_to_a_commit_and_says_what_it_takes_off_the_server() {
        let work = scenario("pushupto");
        let p = project(&work);
        let log = Log::default();
        // feat/x is on the server at "Initial". Three new commits: A, B, C.
        let a = commit_file(&log, &p, "A.txt", b"a\n");
        let b = commit_file(&log, &p, "B.txt", b"b\n");
        commit_file(&log, &p, "C.txt", b"c\n");
        let server = |w: &Path| sh(w, &["ls-remote", "origin", "refs/heads/feat/x"]).split('\t').next().unwrap().to_string();
        let full = |h: &str| sh(&work, &["rev-parse", h]);

        let plan = push_plan(&log, &p, &b).unwrap();
        assert_eq!((plan.publish, plan.commits, plan.removes, plan.stay_local), (false, 2, 0, 1));
        assert_eq!(push_up_to(&log, &p, &b, plan.server.as_deref()).unwrap().commits, 2);
        assert_eq!(server(&work), full(&b));
        assert_eq!(overview(&p).unwrap().ahead, 1);

        // Back to A: the server loses B, which stays here.
        let plan = push_plan(&log, &p, &a).unwrap();
        assert_eq!((plan.commits, plan.removes, plan.foreign), (0, 1, 0));
        push_up_to(&log, &p, &a, plan.server.as_deref()).unwrap();
        assert_eq!(server(&work), full(&a));
        assert!(work.join("B.txt").exists());

        // The server moved since the plan: nothing is pushed.
        let plan = push_plan(&log, &p, &b).unwrap();
        let other = other_clone(&work, "mate", "feat/x");
        write(&other, "Mate.txt", b"mine\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Teammate's work"]);
        sh(&other, &["push", "-q", "origin", "feat/x"]);
        let theirs = server(&work);
        assert!(push_up_to(&log, &p, &b, plan.server.as_deref()).unwrap_err().contains("changed since"));
        // And a teammate's commit is never taken off the server.
        let plan = push_plan(&log, &p, &a).unwrap();
        assert_eq!(plan.foreign, 1);
        assert!(push_up_to(&log, &p, &a, plan.server.as_deref()).unwrap_err().contains("blocked"));
        assert_eq!(server(&work), theirs);
        assert!(push_plan(&log, &p, "0000000").is_err());
    }

    #[test]
    fn publishes_a_new_branch_only_up_to_a_commit() {
        let work = scenario("publishupto");
        let p = project(&work);
        let log = Log::default();
        sh(&work, &["switch", "-q", "-c", "feat/new"]);
        let a = commit_file(&log, &p, "A.txt", b"a\n");
        commit_file(&log, &p, "B.txt", b"b\n");
        let plan = push_plan(&log, &p, &a).unwrap();
        assert_eq!((plan.publish, plan.commits, plan.stay_local), (true, 1, 1));
        assert!(push_up_to(&log, &p, &a, None).unwrap().published);
        assert_eq!(sh(&work, &["ls-remote", "origin", "refs/heads/feat/new"]).split('\t').next().unwrap(), sh(&work, &["rev-parse", &a]));
        let o = overview(&p).unwrap();
        assert!(o.on_server);
        assert_eq!(o.ahead, 1);
        assert_eq!(sh(&work, &["rev-parse", "--abbrev-ref", "feat/new@{upstream}"]), "origin/feat/new");
    }

    #[test]
    fn checks_out_an_older_commit_and_goes_back() {
        let work = scenario("detach");
        let p = project(&work);
        let log = Log::default();
        let old = sh(&work, &["rev-parse", "HEAD"]);
        commit_file(&log, &p, "New.txt", b"new\n");
        write(&work, "Notes.txt", b"changed\n");
        assert!(checkout_commit(&log, &p, &old, None).unwrap_err().contains("uncommitted"));
        discard_with(&log, &p, "Notes.txt", keep_in(work.parent().unwrap().join("kept"))).unwrap();

        assert!(checkout_commit(&log, &p, "0123456789", Some(1)).is_err());
        checkout_commit(&log, &p, &old[..9], None).unwrap();
        assert!(!work.join("New.txt").exists());
        let o = overview(&p).unwrap();
        let d = o.detached.unwrap();
        assert_eq!((d.full.as_str(), d.back_to.as_deref(), o.branch.as_str()), (old.as_str(), Some("feat/x"), "feat/x"));
        assert!(history(&p, 10).is_ok());
        // Nothing can be committed or pushed onto an older version.
        write(&work, "Notes.txt", b"on an old version\n");
        stage(&log, &p, &["Notes.txt".into()]).unwrap();
        assert!(commit_ticked(&log, &p, "No", "").is_err());
        assert!(push(&log, &p).is_err());
        assert!(leave_detached(&log, &p).unwrap_err().contains("uncommitted"));
        discard_with(&log, &p, "Notes.txt", keep_in(work.parent().unwrap().join("kept2"))).unwrap();

        // Another old commit from there still goes back to feat/x.
        checkout_commit(&log, &p, &old, None).unwrap();
        leave_detached(&log, &p).unwrap();
        assert!(work.join("New.txt").exists());
        assert!(overview(&p).unwrap().detached.is_none());
        assert!(leave_detached(&log, &p).is_err());
    }


}
