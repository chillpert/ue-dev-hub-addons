//! File locks: every lockable file, who holds which lock, and locking and unlocking many files
//! at once.
//!
//! On GitHub this talks to GitHub's LFS lock API directly, the one `git lfs lock` uses, with the
//! sign-in Git already has. Each file is one HTTPS request on a shared connection, several at a
//! time, instead of a `git lfs` process per file that signs in and connects all over again.
//! Other servers go through `git lfs`.

use crate::github;
use crate::gitui::{Lock, RawLock, parse_verified_locks, to_lock};
use crate::hub::{Project, proc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

/// How many locks or unlocks are in flight at once.
const WORKERS: usize = 8;
/// Most files at once, so a slip of the hand can't lock the whole project.
const MAX_BATCH: usize = 500;
const LFS_JSON: &str = "application/vnd.git-lfs+json";

/// Every file `.gitattributes` marks `lockable` in this checkout.
pub fn lockable_files(project: &Project) -> Result<Vec<String>, String> {
    // Without --literal-pathspecs: the attr: magic is what finds them, in one quick call.
    let out = proc::run_timeout("git", &["-c", "core.quotepath=off", "ls-files", "-z", "--", ":(attr:lockable)"], Some(&project.root), 60)?;
    if !out.ok {
        return Err(format!("Couldn't list the lockable files.\n\n{}", out.message()));
    }
    let mut files: Vec<String> = out.stdout.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect();
    files.sort();
    files.dedup();
    Ok(files)
}

/// What happened to one file (or lock) of a batch.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    /// The path that was locked, or the ID that was unlocked.
    pub key: String,
    pub ok: bool,
    pub error: Option<String>,
    /// The new lock, after locking.
    pub lock: Option<Lock>,
}

impl Outcome {
    fn ok(key: &str, lock: Option<Lock>) -> Outcome {
        Outcome { key: key.to_string(), ok: true, error: None, lock }
    }
    fn fail(key: &str, error: impl Into<String>) -> Outcome {
        Outcome { key: key.to_string(), ok: false, error: Some(error.into()), lock: None }
    }
}

/// Runs `f` for every item, `WORKERS` at a time, keeping the order.
fn parallel<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let chunk = items.len().div_ceil(WORKERS).max(1);
    std::thread::scope(|s| {
        let handles: Vec<_> = items.chunks(chunk).map(|part| s.spawn(|| part.iter().map(&f).collect::<Vec<R>>())).collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

/// A path the page may lock: inside the repository and never mistaken for an option.
fn safe_path(p: &str) -> bool {
    !p.is_empty() && !p.starts_with('-') && !p.starts_with('/') && !p.contains('\\') && !p.split('/').any(|s| s == ".." || s.is_empty()) && !p.contains('\0')
}

/// LFS lock IDs are short and plain. Anything else never reaches a URL or command line.
pub fn safe_id(id: &str) -> bool {
    (1..128).contains(&id.len()) && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn check_batch(n: usize) -> Result<(), String> {
    match n {
        0 => Err("No files given.".into()),
        n if n > MAX_BATCH => Err(format!("That's {n} files. Lock or unlock at most {MAX_BATCH} at a time.")),
        _ => Ok(()),
    }
}

// ---------- GitHub's LFS lock API ----------

/// The project's LFS lock server on GitHub, signed in as you.
struct GitHubLfs {
    base: String,
    login: String,
    auth: String,
    /// The branch sent with locks. GitHub keeps locks for the whole repository either way.
    git_ref: String,
    agent: ureq::Agent,
}

#[derive(Deserialize)]
struct LockPage {
    #[serde(default)]
    locks: Vec<RawLock>,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct LockEnvelope {
    lock: Option<RawLock>,
    #[serde(default)]
    message: Option<String>,
}

fn message_of(body: &str) -> String {
    serde_json::from_str::<Value>(body).ok().and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string)).unwrap_or_default()
}

impl GitHubLfs {
    /// None when the project isn't on GitHub: then `git lfs` does the work.
    fn connect(project: &Project, secs: u64) -> Result<Option<GitHubLfs>, String> {
        let Ok(repo) = github::repo(project) else { return Ok(None) };
        let token = github::token(project)?;
        let login = github::viewer(project);
        if login.is_empty() {
            return Err("GitHub didn't say who you are. Check your internet connection, or push once from the Git page to sign in again.".into());
        }
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(secs)))
            .http_status_as_error(false)
            .max_idle_connections_per_host(WORKERS)
            .build()
            .into();
        Ok(Some(GitHubLfs {
            base: format!("https://github.com/{}/{}.git/info/lfs", repo.owner, repo.name),
            auth: format!("Basic {}", base64(format!("{login}:{token}").as_bytes())),
            login,
            git_ref: format!("refs/heads/{}", project.default_branch()),
            agent,
        }))
    }

    /// One request; answers the status and the body.
    fn send(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, String), String> {
        let url = format!("{}{path}", self.base);
        let offline = |e: ureq::Error| format!("Couldn't reach GitHub. Check your internet connection.\n\n{e}");
        let res = if method == "GET" {
            self.agent.get(&url).header("Authorization", &self.auth).header("Accept", LFS_JSON).header("User-Agent", "ue-dev-hub-git").call()
        } else {
            self.agent
                .post(&url)
                .header("Authorization", &self.auth)
                .header("Accept", LFS_JSON)
                .header("Content-Type", LFS_JSON)
                .header("User-Agent", "ue-dev-hub-git")
                .send(body.unwrap_or_else(|| json!({})).to_string().as_str())
        };
        let mut res = res.map_err(offline)?;
        let status = res.status().as_u16();
        let text = res.body_mut().read_to_string().map_err(offline)?;
        if status == 401 {
            // The saved token is stale: the next call asks Git again.
            github::forget_token();
        }
        Ok((status, text))
    }

    fn error(status: u16, body: &str) -> String {
        let said = message_of(body);
        match status {
            401 => "GitHub didn't accept the sign-in Git has saved. Push once from the Git page to sign in again.".into(),
            403 if said.to_lowercase().contains("rate limit") => "GitHub is asking to slow down. Try again in a few minutes.".into(),
            403 => "GitHub doesn't allow that with your account. Locking needs push access; unlocking someone else's lock needs admin access.".into(),
            404 => "GitHub can't find this repository's locks, or your account has no access to it.".into(),
            _ if said.is_empty() => format!("GitHub answered with an error ({status})."),
            _ => format!("GitHub says: {said}"),
        }
    }

    fn mine(&self, owner: &str) -> bool {
        owner.eq_ignore_ascii_case(&self.login)
    }

    /// Every lock in the repository, a thousand per request.
    fn list(&self) -> Result<Vec<Lock>, String> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let path = match &cursor {
                Some(c) => format!("/locks?limit=1000&cursor={}", urlencode(c)),
                None => "/locks?limit=1000".to_string(),
            };
            let (status, body) = self.send("GET", &path, None)?;
            if !(200..300).contains(&status) {
                return Err(format!("Couldn't read the file locks.\n\n{}", Self::error(status, &body)));
            }
            let page: LockPage = serde_json::from_str(&body).map_err(|e| format!("Couldn't read the file locks: {e}"))?;
            out.extend(page.locks.into_iter().map(|raw| {
                let mut l = to_lock(raw, false);
                l.mine = self.mine(&l.owner);
                l
            }));
            match page.next_cursor.filter(|c| !c.is_empty()) {
                Some(next) if Some(&next) != cursor.as_ref() => cursor = Some(next),
                _ => break,
            }
        }
        Ok(out)
    }

    fn lock(&self, path: &str) -> Outcome {
        let body = json!({ "path": path, "ref": { "name": self.git_ref } });
        let (status, text) = match self.send("POST", "/locks", Some(body)) {
            Ok(r) => r,
            Err(e) => return Outcome::fail(path, e),
        };
        let envelope: Option<LockEnvelope> = serde_json::from_str(&text).ok();
        if status == 409 {
            let owner = envelope.and_then(|e| e.lock).map(|l| to_lock(l, false).owner).unwrap_or_default();
            return match owner {
                o if self.mine(&o) => Outcome::fail(path, "You already hold this lock."),
                o if o.is_empty() => Outcome::fail(path, "Someone locked it a moment ago."),
                o => Outcome::fail(path, format!("Already locked by {o}.")),
            };
        }
        if !(200..300).contains(&status) {
            return Outcome::fail(path, Self::error(status, &text));
        }
        match envelope {
            Some(LockEnvelope { lock: Some(raw), .. }) => {
                let mut l = to_lock(raw, true);
                // GitHub leaves the owner out of a new lock; it's always you.
                if l.owner.is_empty() {
                    l.owner = self.login.clone();
                }
                Outcome::ok(path, Some(l))
            }
            Some(LockEnvelope { message: Some(m), .. }) => Outcome::fail(path, format!("GitHub says: {m}")),
            _ => Outcome::fail(path, "GitHub didn't send the new lock back."),
        }
    }

    fn unlock(&self, id: &str, force: bool) -> Outcome {
        let body = json!({ "force": force, "ref": { "name": self.git_ref } });
        match self.send("POST", &format!("/locks/{}/unlock", urlencode(id)), Some(body)) {
            Ok((s, _)) if (200..300).contains(&s) => Outcome::ok(id, None),
            // Someone released it already: what was asked for is done.
            Ok((404, _)) => Outcome::ok(id, None),
            Ok((403, _)) if !force => Outcome::fail(id, "Someone else holds this lock."),
            Ok((s, text)) => Outcome::fail(id, Self::error(s, &text)),
            Err(e) => Outcome::fail(id, e),
        }
    }
}

/// Lock IDs and cursors in URLs: only plain characters stay as they are.
fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Base64 for the Basic sign-in LFS wants, so no crate is needed for a few lines.
fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            out.push(if i <= chunk.len() { TABLE[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

// ---------- Read-only files ----------

/// Git LFS keeps lockable files read-only while you don't hold their lock, so nobody edits one
/// by accident. Going around `git lfs`, the page does the same: writable once locked, read-only
/// again after unlocking. Off when the project sets `lfs.setlockablereadonly` to false.
fn read_only_on(project: &Project) -> bool {
    let out = proc::run_timeout("git", &["config", "--bool", "lfs.setlockablereadonly"], Some(&project.root), 10);
    !matches!(out, Ok(o) if o.ok && o.stdout.trim() == "false")
}

fn set_read_only(root: &Path, path: &str, read_only: bool) {
    let file = root.join(path);
    if let Ok(meta) = std::fs::metadata(&file) {
        let mut perms = meta.permissions();
        if perms.readonly() != read_only {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(read_only);
            let _ = std::fs::set_permissions(&file, perms);
        }
    }
}

// ---------- What the page calls ----------

/// Who holds which lock. `secs` bounds each request.
pub fn list(project: &Project, secs: u64) -> Result<Vec<Lock>, String> {
    match GitHubLfs::connect(project, secs)? {
        Some(gh) => gh.list(),
        None => {
            let out = proc::run_timeout("git", &["lfs", "locks", "--verify", "--json"], Some(&project.root), secs)?;
            if !out.ok {
                return Err(format!("Couldn't read the file locks.\n\n{}", out.message()));
            }
            parse_verified_locks(&out.stdout)
        }
    }
}

pub fn lock(project: &Project, paths: &[String]) -> Result<Vec<Outcome>, String> {
    check_batch(paths.len())?;
    let gh = GitHubLfs::connect(project, 30)?;
    let read_only = gh.is_some() && read_only_on(project);
    Ok(parallel(paths, |path| {
        if !safe_path(path) {
            return Outcome::fail(path, "That isn't a file in this project.");
        }
        let Some(gh) = &gh else { return lock_with_cli(project, path) };
        let out = gh.lock(path);
        if out.ok && read_only {
            set_read_only(&project.root, path, false);
        }
        out
    }))
}

/// Unlocks by lock ID. `force` releases other people's locks too, which GitHub only allows
/// repository admins. `paths` says which file each of your locks is on, so it goes back to
/// read-only once unlocked.
pub fn unlock(project: &Project, ids: &[String], force: bool, paths: &HashMap<String, String>) -> Result<Vec<Outcome>, String> {
    check_batch(ids.len())?;
    let gh = GitHubLfs::connect(project, 30)?;
    let read_only = gh.is_some() && read_only_on(project);
    Ok(parallel(ids, |id| {
        if !safe_id(id) {
            return Outcome::fail(id, "That isn't a lock ID.");
        }
        let Some(gh) = &gh else { return unlock_with_cli(project, id, force) };
        let out = gh.unlock(id, force);
        if out.ok
            && read_only
            && let Some(path) = paths.get(id).filter(|p| safe_path(p))
        {
            set_read_only(&project.root, path, true);
        }
        out
    }))
}

/// Who you are on GitHub and whether you may release other people's locks.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockContext {
    pub me: String,
    pub admin: bool,
}

pub fn context(project: &Project) -> LockContext {
    let me = github::viewer(project);
    let admin = github::repo(project)
        .and_then(|r| github::get(project, &format!("/repos/{}/{}", r.owner, r.name)))
        .map(|v| v.pointer("/permissions/admin").and_then(Value::as_bool).unwrap_or(false))
        .unwrap_or(false);
    LockContext { me, admin }
}

// ---------- Other servers: git lfs ----------

/// Git LFS's own words, without its "Locking x failed:" start, which the page says itself.
fn lfs_error(out: &proc::Output) -> String {
    let text = out.message();
    let line = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("Git LFS refused.");
    let line = line.rsplit_once("failed: ").map_or(line, |(_, why)| why);
    match line {
        l if l.contains("uncommitted changes") => "You have changes to this file that aren't committed yet. Commit or discard them first.".into(),
        l if l.contains("Lock exists") || l.contains("already locked") => "Someone locked it a moment ago.".into(),
        l if l.contains("must be owner") || l.contains("is owned by") => "Someone else holds this lock.".into(),
        l => l.to_string(),
    }
}

fn lock_with_cli(project: &Project, path: &str) -> Outcome {
    match proc::run_timeout("git", &["lfs", "lock", "--json", path], Some(&project.root), 60) {
        Ok(out) if out.ok => Outcome::ok(path, serde_json::from_str::<RawLock>(&out.stdout).ok().map(|raw| to_lock(raw, true))),
        Ok(out) => Outcome::fail(path, lfs_error(&out)),
        Err(e) => Outcome::fail(path, e),
    }
}

fn unlock_with_cli(project: &Project, id: &str, force: bool) -> Outcome {
    let flag = format!("--id={id}");
    let mut args = vec!["lfs", "unlock", "--json", flag.as_str()];
    if force {
        args.push("--force");
    }
    match proc::run_timeout("git", &args, Some(&project.root), 60) {
        Ok(out) if out.ok || out.message().contains("Lock not found") => Outcome::ok(id, None),
        Ok(out) => Outcome::fail(id, lfs_error(&out)),
        Err(e) => Outcome::fail(id, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_that_could_be_options_or_escape_are_refused() {
        assert!(safe_path("Content/Maps/Forest.umap"));
        assert!(!safe_path("-rf"));
        assert!(!safe_path("../outside.uasset"));
        assert!(!safe_path("Content//A.uasset"));
        assert!(!safe_path("/etc/passwd"));
        assert!(!safe_path("Content\\A.uasset"));
    }

    #[test]
    fn lock_ids_are_plain() {
        assert!(safe_id("2389890"));
        assert!(safe_id("a-b_C9"));
        assert!(!safe_id(""));
        assert!(!safe_id("1;rm"));
        assert!(!safe_id("--force"));
        assert!(!safe_id("../1"));
        assert!(!safe_id(&"9".repeat(128)));
    }

    #[test]
    fn batches_have_limits() {
        assert!(check_batch(0).is_err());
        assert!(check_batch(1).is_ok());
        assert!(check_batch(MAX_BATCH).is_ok());
        assert!(check_batch(MAX_BATCH + 1).is_err());
    }

    #[test]
    fn parallel_keeps_order() {
        let items: Vec<u32> = (0..50).collect();
        assert_eq!(parallel(&items, |n| n * 2), items.iter().map(|n| n * 2).collect::<Vec<_>>());
        assert!(parallel(&Vec::<u32>::new(), |n| *n).is_empty());
    }

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"me:ghp_abc123"), "bWU6Z2hwX2FiYzEyMw==");
    }

    #[test]
    fn urls_escape_everything_unusual() {
        assert_eq!(urlencode("2389890"), "2389890");
        assert_eq!(urlencode("a/b c+d"), "a%2Fb%20c%2Bd");
    }

    #[test]
    fn lock_answers_parse() {
        let page: LockPage = serde_json::from_str(r#"{"locks":[{"id":"1","path":"Content/A.umap","owner":{"name":"sam"},"locked_at":"2026-01-01T00:00:00Z"}],"next_cursor":"abc"}"#).unwrap();
        assert_eq!(page.locks.len(), 1);
        assert_eq!(page.next_cursor.as_deref(), Some("abc"));
        let conflict: LockEnvelope = serde_json::from_str(r#"{"lock":{"id":"2","path":"Content/B.umap","owner":{"name":"priya"},"locked_at":""},"message":"already created lock"}"#).unwrap();
        assert_eq!(to_lock(conflict.lock.unwrap(), false).owner, "priya");
    }

    #[test]
    fn github_errors_read_well() {
        assert!(GitHubLfs::error(403, r#"{"message":"must have push access"}"#).contains("push access"));
        assert!(GitHubLfs::error(403, r#"{"message":"API rate limit exceeded"}"#).contains("slow down"));
        assert_eq!(GitHubLfs::error(422, r#"{"message":"Path is invalid"}"#), "GitHub says: Path is invalid");
        assert!(GitHubLfs::error(500, "").contains("500"));
    }

    #[test]
    fn read_only_flag_round_trips() {
        let dir = std::env::temp_dir().join(format!("lock-ro-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("A.uasset"), b"x").unwrap();
        set_read_only(&dir, "A.uasset", true);
        assert!(std::fs::metadata(dir.join("A.uasset")).unwrap().permissions().readonly());
        set_read_only(&dir, "A.uasset", false);
        assert!(!std::fs::metadata(dir.join("A.uasset")).unwrap().permissions().readonly());
        set_read_only(&dir, "Missing.uasset", false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lfs_errors_read_well() {
        let out = |stderr: &str| proc::Output { ok: false, stdout: String::new(), stderr: stderr.into() };
        assert_eq!(lfs_error(&out("Locking Content/A.uasset failed: Lock exists")), "Someone locked it a moment ago.");
        assert!(lfs_error(&out("Cannot unlock file with uncommitted changes")).contains("aren't committed"));
        assert_eq!(lfs_error(&out("something else")), "something else");
    }
}

#[cfg(test)]
mod live {
    /// Lists the locks of the repository in UE_DEV_HUB_LOCKS_REPO straight from GitHub. Reads only.
    /// `cargo test live -- --ignored`
    #[test]
    #[ignore]
    fn lists_real_locks() {
        let Ok(root) = std::env::var("UE_DEV_HUB_LOCKS_REPO") else { return };
        let project = crate::hub::Project::load(std::path::Path::new(&root)).unwrap();
        let start = std::time::Instant::now();
        let locks = super::list(&project, 30).unwrap();
        let cli = super::proc::run_timeout("git", &["lfs", "locks", "--json"], Some(&project.root), 60).unwrap();
        let cli: Vec<serde_json::Value> = serde_json::from_str(&cli.stdout).unwrap();
        println!("{} locks from GitHub in {:?}, {} mine; git lfs sees {}", locks.len(), start.elapsed(), locks.iter().filter(|l| l.mine).count(), cli.len());
        assert_eq!(locks.len(), cli.len());
    }

    /// Locks UE_DEV_HUB_LOCKS_FILE on GitHub and unlocks it again, checking GitHub and the file's
    /// read-only flag after each. Changes the server: run it only on a file nobody needs.
    #[test]
    #[ignore]
    fn locks_and_unlocks_a_real_file() {
        let (Ok(root), Ok(file)) = (std::env::var("UE_DEV_HUB_LOCKS_REPO"), std::env::var("UE_DEV_HUB_LOCKS_FILE")) else { return };
        let project = crate::hub::Project::load(std::path::Path::new(&root)).unwrap();
        let ro = || std::fs::metadata(project.root.join(&file)).unwrap().permissions().readonly();
        let held = |locks: &[crate::gitui::Lock]| locks.iter().find(|l| l.path == file).cloned();
        assert!(held(&super::list(&project, 30).unwrap()).is_none(), "someone holds it already");
        println!("before: read-only {}", ro());

        let start = std::time::Instant::now();
        let out = super::lock(&project, std::slice::from_ref(&file)).unwrap();
        println!("lock: {:?} in {:?}", out[0], start.elapsed());
        assert!(out[0].ok);
        let lock = held(&super::list(&project, 30).unwrap()).expect("GitHub doesn't list the new lock");
        println!("on GitHub: id {} by {} (mine {}), read-only {}", lock.id, lock.owner, lock.mine, ro());
        assert!(lock.mine && !ro());

        let start = std::time::Instant::now();
        let paths = std::collections::HashMap::from([(lock.id.clone(), file.clone())]);
        let out = super::unlock(&project, std::slice::from_ref(&lock.id), false, &paths).unwrap();
        println!("unlock: {:?} in {:?}", out[0], start.elapsed());
        assert!(out[0].ok);
        assert!(held(&super::list(&project, 30).unwrap()).is_none(), "still locked on GitHub");
        println!("after: gone from GitHub, read-only {}", ro());
        assert!(ro());
    }
}
