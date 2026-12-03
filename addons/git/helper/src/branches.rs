//! Looking after branches: which ones there are here and on the server, which ones are probably
//! done with, and deleting them so that nobody's work can get lost.
//!
//! Safety rules, all enforced here and not only in the page:
//! - The base branch and the branch you're on are never deleted.
//! - A deleted branch is backed up first (refs/ue-dev-hub/deleted/), so it can be brought back.
//! - Work that's nowhere else (not on the server, not on the base branch) is only deleted when
//!   the page says the person confirmed exactly that.
//! - A branch on the server that holds someone else's commits, not on the base branch, is never
//!   deleted from here. Nor one that changed on the server since the person looked.

use crate::gitui::{base_ref, current_branch, ensure_idle, git_dir, is_base, read, read_ok, ref_exists, remote_ref, run, run_ok};
use crate::hub::{Log, Project};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

const DELETED: &str = "refs/ue-dev-hub/deleted";
/// Deleted branches kept to bring back.
const KEEP_DELETED: usize = 50;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    /// On this computer, and on the server.
    pub local: bool,
    pub on_server: bool,
    pub current: bool,
    pub base: bool,
    /// It was on the server and isn't anymore, usually because its pull request was merged and
    /// GitHub deleted it.
    pub gone: bool,
    /// Every change in it is on the base branch already (also when merged as copies).
    pub merged: bool,
    /// Commits only on this computer: not on the server, not on the base branch.
    pub unpushed: usize,
    /// Commits only on the server, not here and not on the base branch.
    pub server_only: usize,
    /// Of those, ones someone else wrote.
    pub others: usize,
    /// The newest commit: when, and its summary.
    pub time: i64,
    pub subject: String,
}

fn lines(project: &Project, args: &[&str]) -> Vec<String> {
    read_ok(project, args, "").map(|o| o.lines().filter(|l| !l.is_empty()).map(str::to_string).collect()).unwrap_or_default()
}

/// Commits of `rev` whose changes aren't on the base branch, by `git cherry` (copies count as on it).
fn not_on_base(project: &Project, base: &str, rev: &str) -> HashSet<String> {
    lines(project, &["cherry", base, rev]).into_iter().filter_map(|l| l.strip_prefix("+ ").map(str::to_string)).collect()
}

fn reachable(project: &Project, from: &str, not: &[&str]) -> HashSet<String> {
    let mut args = vec!["rev-list", from];
    let nots: Vec<String> = not.iter().map(|n| format!("^{n}")).collect();
    args.extend(nots.iter().map(String::as_str));
    args.push("--");
    lines(project, &args).into_iter().collect()
}

fn my_email(project: &Project) -> String {
    read(project, &["config", "user.email"]).map(|o| o.stdout.trim().to_lowercase()).unwrap_or_default()
}

/// Every branch here and on the server. `fetch`: ask the server first (and forget branches it
/// deleted), so "gone" is up to date.
pub fn branches(log: &Log, project: &Project, fetch: bool) -> Result<Vec<BranchInfo>, String> {
    if fetch {
        run_ok(log, project, &["fetch", "--prune", "origin"], "Couldn't ask the server about its branches. Check your connection and try again.")?;
    }
    let base_name = project.default_branch();
    let base = base_ref(project);
    let current = current_branch(project).ok();
    let me = my_email(project);
    let local_rows = lines(project, &["for-each-ref", "--format=%(refname:lstrip=2)%09%(upstream)%09%(upstream:track)%09%(committerdate:unix)%09%(contents:subject)", "refs/heads"]);
    let remote_rows = lines(project, &["for-each-ref", "--format=%(refname:lstrip=3)%09%(committerdate:unix)%09%(contents:subject)", "refs/remotes/origin"]);
    let mut on_server: HashMap<String, (i64, String)> = HashMap::new();
    for r in &remote_rows {
        let f: Vec<&str> = r.splitn(3, '\t').collect();
        if f.len() == 3 && f[0] != "HEAD" {
            on_server.insert(f[0].to_string(), (f[1].parse().unwrap_or(0), f[2].to_string()));
        }
    }
    let mut out: Vec<BranchInfo> = vec![];
    let mut seen = HashSet::new();
    for r in &local_rows {
        let f: Vec<&str> = r.splitn(5, '\t').collect();
        if f.len() < 5 {
            continue;
        }
        let name = f[0].to_string();
        seen.insert(name.clone());
        out.push(BranchInfo {
            local: true,
            on_server: on_server.contains_key(&name),
            current: current.as_deref() == Some(name.as_str()),
            base: is_base(&name, &base_name),
            gone: f[2].contains("gone"),
            merged: false,
            unpushed: 0,
            server_only: 0,
            others: 0,
            time: f[3].parse().unwrap_or(0),
            subject: f[4].to_string(),
            name,
        });
    }
    for (name, (time, subject)) in &on_server {
        if !seen.contains(name) {
            out.push(BranchInfo {
                name: name.clone(),
                local: false,
                on_server: true,
                current: false,
                base: is_base(name, &base_name),
                gone: false,
                merged: false,
                unpushed: 0,
                server_only: 0,
                others: 0,
                time: *time,
                subject: subject.clone(),
            });
        }
    }
    // What's in each branch compared with the base branch, side by side.
    let have_base = ref_exists(project, &base);
    std::thread::scope(|s| {
        let jobs: Vec<_> = out
            .iter()
            .enumerate()
            .filter(|(_, b)| !b.base && have_base)
            .map(|(i, b)| {
                let (name, local, server) = (b.name.clone(), b.local, b.on_server);
                let (base, me) = (&base, &me);
                s.spawn(move || {
                    let here = format!("refs/heads/{name}");
                    let there = remote_ref(&name);
                    let mut unpushed = 0;
                    let mut server_only = 0;
                    let mut others = 0;
                    let mut merged = true;
                    if local {
                        let mut plus = not_on_base(project, base, &here);
                        // Squashed into the base branch by a pull request: on it, too.
                        if !plus.is_empty() {
                            let squashed = crate::rewrite::squashed_into(project, base, &here);
                            plus.retain(|c| !squashed.contains(c));
                        }
                        merged &= plus.is_empty();
                        let not_there: HashSet<String> = if server { reachable(project, &here, &[&there]) } else { plus.clone() };
                        unpushed = plus.iter().filter(|c| not_there.contains(*c)).count();
                    }
                    if server {
                        let mut plus = not_on_base(project, base, &there);
                        if !plus.is_empty() {
                            let squashed = crate::rewrite::squashed_into(project, base, &there);
                            plus.retain(|c| !squashed.contains(c));
                        }
                        if !local {
                            merged &= plus.is_empty();
                        }
                        let not_here: HashSet<String> = if local { reachable(project, &there, &[&here]) } else { plus.clone() };
                        let only: Vec<&String> = plus.iter().filter(|c| not_here.contains(*c)).collect();
                        server_only = only.len();
                        // Who wrote them, in one call for all of them.
                        if !only.is_empty() {
                            let mut args = vec!["log", "--no-walk=unsorted", "--format=%ae"];
                            args.extend(only.iter().map(|c| c.as_str()));
                            args.push("--");
                            others = lines(project, &args).iter().filter(|e| e.trim().to_lowercase() != *me).count();
                        }
                    }
                    (i, merged, unpushed, server_only, others)
                })
            })
            .collect();
        for j in jobs {
            if let Ok((i, merged, unpushed, server_only, others)) = j.join() {
                let b = &mut out[i];
                (b.merged, b.unpushed, b.server_only, b.others) = (merged, unpushed, server_only, others);
            }
        }
    });
    out.sort_by(|a, b| b.base.cmp(&a.base).then(b.current.cmp(&a.current)).then(b.time.cmp(&a.time)));
    Ok(out)
}

// ---------- Deleting and bringing back ----------

#[derive(Serialize, Deserialize, Clone, Default)]
struct DeletedLog(HashMap<String, Deleted>);

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    pub id: String,
    pub name: String,
    pub time: i64,
    pub subject: String,
    /// Where it was deleted: "here", "server" or "both".
    pub from: String,
}

fn deleted_path(project: &Project) -> Result<PathBuf, String> {
    let dir = git_dir(project)?.join("ue-dev-hub");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't write in the .git folder: {e}"))?;
    Ok(dir.join("deleted-branches.json"))
}

fn read_deleted(project: &Project) -> DeletedLog {
    deleted_path(project).ok().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_deleted(project: &Project, log: &DeletedLog) {
    if let Ok(p) = deleted_path(project)
        && let Ok(t) = serde_json::to_string_pretty(log)
    {
        let _ = std::fs::write(p, t);
    }
}

/// Saves a commit under refs/ue-dev-hub/deleted/, so the branch can be brought back.
fn back_up(log: &Log, project: &Project, name: &str, sha: &str, from: &str) -> Result<(), String> {
    let now = chrono::Local::now();
    let id = format!("{DELETED}/{}/{}", name.replace(['/', '\\'], "-"), now.format("%Y%m%d-%H%M%S%3f"));
    run_ok(log, project, &["update-ref", &id, sha], "Couldn't back up the branch, so nothing was deleted.")?;
    let subject = read(project, &["log", "-1", "--format=%s", sha]).map(|o| o.stdout.trim().to_string()).unwrap_or_default();
    let mut d = read_deleted(project);
    d.0.insert(id.clone(), Deleted { id, name: name.into(), time: now.timestamp(), subject, from: from.into() });
    // Only the newest are kept.
    let mut all: Vec<Deleted> = d.0.values().cloned().collect();
    all.sort_by_key(|d| std::cmp::Reverse(d.time));
    for old in all.iter().skip(KEEP_DELETED) {
        let _ = run(log, project, &["update-ref", "-d", &old.id]);
        d.0.remove(&old.id);
    }
    write_deleted(project, &d);
    Ok(())
}

pub fn deleted(project: &Project) -> Vec<Deleted> {
    let mut all: Vec<Deleted> = read_deleted(project).0.into_values().filter(|d| ref_exists(project, &d.id)).collect();
    all.sort_by_key(|d| std::cmp::Reverse(d.time));
    all
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub here: bool,
    pub server: bool,
}

/// Deletes `name` here and/or on the server. `allow_loss`: the person confirmed that work only
/// on this computer goes (it's still backed up). `expect_server`: the server's commit when the
/// person looked; the server copy is only deleted if it's still that.
pub fn delete_branch(log: &Log, project: &Project, name: &str, here: bool, server: bool, allow_loss: bool, expect_server: Option<&str>) -> Result<DeleteResult, String> {
    ensure_idle(project)?;
    if !here && !server {
        return Err("Pick where to delete it: on this computer, on the server, or both.".into());
    }
    if name.starts_with('-') || name.is_empty() {
        return Err("That isn't a branch.".into());
    }
    let base_name = project.default_branch();
    if is_base(name, &base_name) {
        return Err(format!("{base_name} is the team's base branch. It can't be deleted from here."));
    }
    if here && current_branch(project).ok().as_deref() == Some(name) {
        return Err("You're on this branch. Switch to another one first.".into());
    }
    // Checked before anything is deleted, so the server copy never goes while the local one stays.
    if here && let Some(other) = crate::gitui::worktree_with(project, name) {
        return Err(format!(
            "{name} is checked out in another worktree ({}). Switch that worktree to another branch or remove it first. Nothing was deleted.",
            other.display()
        ));
    }
    let local_ref = format!("refs/heads/{name}");
    let remote = remote_ref(name);
    if here && !ref_exists(project, &local_ref) {
        return Err(format!("There's no branch called {name} on this computer."));
    }
    let info = branches(log, project, server)?.into_iter().find(|b| b.name == name).ok_or("That branch isn't there anymore. Look again.")?;
    if server && !info.on_server {
        return Err(format!("{name} isn't on the server (anymore)."));
    }
    if here && info.unpushed > 0 && !allow_loss {
        return Err(format!(
            "{name} has {} commit(s) that are nowhere else: not on the server and not on {base_name}. Confirm that they may go first.",
            info.unpushed
        ));
    }
    if server {
        if info.others > 0 {
            return Err(format!(
                "{name} on the server has {} commit(s) by someone else that aren't on {base_name}. Deleting it would throw their work away, so it's blocked. Ask them first.",
                info.others
            ));
        }
        if info.server_only > 0 && !allow_loss {
            return Err(format!("{name} on the server has {} commit(s) that aren't on this computer or on {base_name}. Confirm that they may go first.", info.server_only));
        }
        let sha = read_ok(project, &["rev-parse", "--verify", &remote], "Couldn't read the branch on the server.")?.trim().to_string();
        if expect_server.is_some_and(|e| e != sha) {
            return Err(format!("{name} changed on the server since you looked, so nothing was deleted. Look again."));
        }
        back_up(log, project, name, &sha, if here { "both" } else { "server" })?;
        // Only if the server still has exactly this commit: a push that lands in between wins.
        let lease = format!("--force-with-lease=refs/heads/{name}:{sha}");
        run_ok(log, project, &["push", &lease, "origin", &format!(":refs/heads/{name}")], "Couldn't delete the branch on the server. It may be protected, or it changed meanwhile.")?;
        let _ = run(log, project, &["update-ref", "-d", &remote]);
    }
    if here {
        let sha = read_ok(project, &["rev-parse", "--verify", &local_ref], "Couldn't read the branch.")?.trim().to_string();
        if !server {
            back_up(log, project, name, &sha, "here")?;
        } else if read_ok(project, &["rev-parse", "--verify", &remote], "").is_err() {
            // Backed up already with the server copy; the local one may differ, so keep it too.
            back_up(log, project, name, &sha, "here")?;
        }
        run_ok(log, project, &["branch", "-D", name], "Couldn't delete the branch on this computer.")?;
    }
    Ok(DeleteResult { here, server })
}

/// Brings a deleted branch back, on this computer. A name that's taken gets "-restored".
pub fn restore_deleted(log: &Log, project: &Project, id: &str) -> Result<String, String> {
    let d = read_deleted(project).0.remove(id).filter(|_| ref_exists(project, id)).ok_or("That deleted branch isn't kept anymore.")?;
    let mut name = d.name.clone();
    let mut n = 1;
    while ref_exists(project, &format!("refs/heads/{name}")) {
        name = if n == 1 { format!("{}-restored", d.name) } else { format!("{}-restored-{n}", d.name) };
        n += 1;
    }
    let sha = read_ok(project, &["rev-parse", "--verify", id], "Couldn't read the backup.")?.trim().to_string();
    run_ok(log, project, &["branch", &name, &sha], "Couldn't bring the branch back.")?;
    let mut all = read_deleted(project);
    all.0.remove(id);
    write_deleted(project, &all);
    let _ = run(log, project, &["update-ref", "-d", id]);
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitui::tests::{commit_file, other_clone, project, scenario, sh, write};
    use crate::gitui::{create_branch, push, switch_branch};

    fn info(p: &Project, name: &str) -> BranchInfo {
        branches(&Log::default(), p, true).unwrap().into_iter().find(|b| b.name == name).unwrap()
    }

    #[test]
    fn deletes_only_what_is_safe_and_keeps_a_backup() {
        let work = scenario("branches");
        let p = project(&work);
        let log = Log::default();
        // feat/x: one commit pushed and merged as a copy; feat/y: one commit only here.
        commit_file(&log, &p, "A.txt", b"a\n");
        push(&log, &p).unwrap();
        let seed = work.parent().unwrap().join("seed");
        sh(&seed, &["fetch", "-q", "origin"]);
        sh(&seed, &["checkout", "-q", "develop"]);
        sh(&seed, &["reset", "-q", "--hard", "origin/develop"]);
        sh(&seed, &["cherry-pick", "origin/feat/x"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        create_branch(&log, &p, "feat/y").unwrap();
        commit_file(&log, &p, "B.txt", b"b\n");

        let x = info(&p, "feat/x");
        assert!(x.merged && x.on_server && x.unpushed == 0, "{x:?}");
        let y = info(&p, "feat/y");
        assert!(!y.merged && y.current && y.unpushed == 1, "{y:?}");
        assert!(info(&p, "develop").base);

        // Never the base branch, never the current one.
        assert!(delete_branch(&log, &p, "develop", true, false, true, None).is_err());
        assert!(delete_branch(&log, &p, "feat/y", true, false, true, None).unwrap_err().contains("Switch"));
        switch_branch(&log, &p, "feat/x").unwrap();
        // Work only here needs a confirmation.
        assert!(delete_branch(&log, &p, "feat/y", true, false, false, None).unwrap_err().contains("nowhere else"));
        delete_branch(&log, &p, "feat/y", true, false, true, None).unwrap();
        assert!(!ref_exists(&p, "refs/heads/feat/y"));
        // And it comes back.
        let gone = deleted(&p);
        assert_eq!(gone[0].name, "feat/y");
        assert_eq!(restore_deleted(&log, &p, &gone[0].id).unwrap(), "feat/y");
        assert!(ref_exists(&p, "refs/heads/feat/y"));

        // A merged branch goes from the server, if it didn't change since.
        let server = sh(&work, &["rev-parse", "origin/feat/x"]);
        sh(&work, &["switch", "-q", "develop"]);
        assert!(delete_branch(&log, &p, "feat/x", true, true, false, Some("0000000")).unwrap_err().contains("changed"));
        delete_branch(&log, &p, "feat/x", true, true, false, Some(&server)).unwrap();
        assert!(sh(&work, &["ls-remote", "origin", "refs/heads/feat/x"]).is_empty());
        assert!(!ref_exists(&p, "refs/heads/feat/x"));
    }

    #[test]
    fn leaves_branches_checked_out_in_another_worktree_alone() {
        let work = scenario("branches-wt");
        let p = project(&work);
        let log = Log::default();
        commit_file(&log, &p, "A.txt", b"a
");
        push(&log, &p).unwrap();
        sh(&work, &["switch", "-q", "develop"]);
        let wt = work.parent().unwrap().join("wt");
        sh(&work, &["worktree", "add", "-q", wt.to_str().unwrap(), "feat/x"]);

        assert!(switch_branch(&log, &p, "feat/x").unwrap_err().contains("another worktree"));
        let server = sh(&work, &["rev-parse", "origin/feat/x"]);
        assert!(delete_branch(&log, &p, "feat/x", true, true, true, Some(&server)).unwrap_err().contains("another worktree"));
        assert!(!sh(&work, &["ls-remote", "origin", "refs/heads/feat/x"]).is_empty(), "the server copy stays");
        assert!(ref_exists(&p, "refs/heads/feat/x"));
        // From the worktree itself it's the current branch; others are fine.
        assert!(switch_branch(&log, &project(&wt), "develop").unwrap_err().contains("another worktree"));
    }

    #[test]
    fn never_deletes_a_teammates_work_on_the_server() {
        let work = scenario("branches-mate");
        let p = project(&work);
        let log = Log::default();
        let mate = other_clone(&work, "mate", "feat/x");
        sh(&mate, &["config", "user.email", "mate@example.com"]);
        write(&mate, "Mate.txt", b"theirs\n");
        sh(&mate, &["add", "-A"]);
        sh(&mate, &["commit", "-qm", "Teammate's work"]);
        sh(&mate, &["push", "-q", "origin", "feat/x"]);
        sh(&work, &["switch", "-q", "develop"]);
        let x = info(&p, "feat/x");
        assert_eq!((x.server_only, x.others), (1, 1), "{x:?}");
        assert!(delete_branch(&log, &p, "feat/x", false, true, true, None).unwrap_err().contains("someone else"));
        // A branch whose server copy is gone shows as gone.
        sh(&mate, &["push", "-q", "origin", "--delete", "feat/x"]);
        assert!(info(&p, "feat/x").gone);
    }
}
