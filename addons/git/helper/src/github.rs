//! Pull requests on GitHub, for the Git page.
//!
//! The helper talks to GitHub's API with the sign-in Git already has for github.com (Git
//! Credential Manager, or any other credential helper), so nobody signs in a second time. The
//! GitHub CLI's sign-in is the fallback. The token stays in this process: it's never logged and
//! never reaches the page.

use crate::gitui;
use crate::hub::{Log, Project, git, proc};
use serde::Serialize;
use serde_json::{Value, json};
use std::io::Write;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

const API: &str = "https://api.github.com";
const TIMEOUT: Duration = Duration::from_secs(25);

/// Forgets the saved token after a server turned it down, so the next call asks Git again.
pub(crate) fn forget_token() {
    *lock(&TOKEN) = None;
}

/// The token that worked last, so Git isn't asked on every call.
static TOKEN: Mutex<Option<String>> = Mutex::new(None);
/// The signed-in person's login, for "yours" marks.
static VIEWER: Mutex<Option<String>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Repo {
    pub owner: String,
    pub name: String,
}

/// The GitHub repository a remote URL points at: `https://github.com/owner/name(.git)`,
/// `git@github.com:owner/name.git` or `ssh://git@github.com/owner/name`. None for other hosts.
pub fn parse_remote(url: &str) -> Option<Repo> {
    let url = url.trim();
    let rest = url
        .strip_prefix("git@github.com:")
        .or_else(|| url.strip_prefix("ssh://git@github.com/"))
        .or_else(|| {
            let after = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
            // A user name in the URL, like https://me@github.com/..., isn't part of the host.
            let after = after.rsplit_once('@').map_or(after, |(_, host)| host);
            after.strip_prefix("github.com/").or_else(|| after.strip_prefix("www.github.com/"))
        })?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, name) = rest.split_once('/')?;
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    (plain(owner) && plain(name)).then(|| Repo { owner: owner.to_string(), name: name.to_string() })
}

pub(crate) fn repo(project: &Project) -> Result<Repo, String> {
    let out = git::git_raw(project, &["config", "--get", "remote.origin.url"])?;
    parse_remote(&out.stdout).ok_or_else(|| "This project's server isn't GitHub, so there are no pull requests to show here.".to_string())
}

/// What the page needs before it asks GitHub anything.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    /// None when the project isn't on GitHub: the page then has no pull requests tab.
    pub repo: Option<Repo>,
}

pub fn context(project: &Project) -> Context {
    Context { repo: repo(project).ok() }
}

/// Asks Git's credential helper for the github.com sign-in, without ever opening a prompt.
fn token_from_git(project: &Project) -> Option<String> {
    let mut cmd = proc::command("git");
    cmd.args(["credential", "fill"])
        .current_dir(&project.root)
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    child.stdin.take()?.write_all(b"protocol=https\nhost=github.com\n\n").ok()?;
    let out = child.wait_with_output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.strip_prefix("password=")).map(str::to_string).filter(|t| !t.is_empty())
}

fn token_from_gh(project: &Project) -> Option<String> {
    let out = proc::run_timeout("gh", &["auth", "token", "--hostname", "github.com"], Some(&project.root), 10).ok()?;
    Some(out.stdout.trim().to_string()).filter(|t| out.ok && !t.is_empty())
}

pub(crate) fn token(project: &Project) -> Result<String, String> {
    if let Some(t) = lock(&TOKEN).clone() {
        return Ok(t);
    }
    let t = token_from_git(project).or_else(|| token_from_gh(project)).ok_or(
        "The hub has no GitHub sign-in to use. Push once from the Git page (Git then asks you to sign in), or install the GitHub CLI and run \"gh auth login\".",
    )?;
    *lock(&TOKEN) = Some(t.clone());
    Ok(t)
}

fn agent() -> ureq::Agent {
    // Statuses are read here, so GitHub's own message reaches the person.
    ureq::Agent::config_builder().timeout_global(Some(TIMEOUT)).http_status_as_error(false).build().into()
}

/// GitHub's explanation of a failed request, like "Validation Failed: A pull request already exists".
fn error_text(status: u16, body: &str) -> String {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let mut text = v.get("message").and_then(Value::as_str).unwrap_or("").to_string();
    let details: Vec<String> = v
        .get("errors")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(|e| e.get("message").and_then(Value::as_str).or_else(|| e.as_str()).map(str::to_string)).collect())
        .unwrap_or_default();
    if !details.is_empty() {
        text = format!("{text}: {}", details.join("; "));
    }
    match status {
        401 => "GitHub didn't accept the sign-in Git has saved. Push once from the Git page to sign in again.".into(),
        403 if text.to_lowercase().contains("rate limit") => "GitHub is asking to slow down. Try again in a few minutes.".into(),
        403 => format!("GitHub doesn't allow that with your account. {text}"),
        404 => "GitHub can't find that, or your account has no access to this repository.".into(),
        _ if text.is_empty() => format!("GitHub answered with an error ({status})."),
        _ => format!("GitHub says: {text}"),
    }
}

fn send(project: &Project, method: &str, url: &str, body: Option<&Value>) -> Result<Value, String> {
    let token = token(project)?;
    let agent = agent();
    let auth = format!("Bearer {token}");
    let offline = |e: ureq::Error| format!("Couldn't reach GitHub. Check your internet connection.\n\n{e}");
    macro_rules! headers {
        ($req:expr) => {
            $req.header("Authorization", &auth).header("Accept", "application/vnd.github+json").header("X-GitHub-Api-Version", "2022-11-28").header("User-Agent", "ue-dev-hub-git")
        };
    }
    let text = body.map(|b| b.to_string()).unwrap_or_default();
    let res = match method {
        "GET" => headers!(agent.get(url)).call(),
        "POST" => headers!(agent.post(url)).header("Content-Type", "application/json").send(text.as_str()),
        "PATCH" => headers!(agent.patch(url)).header("Content-Type", "application/json").send(text.as_str()),
        "PUT" => headers!(agent.put(url)).header("Content-Type", "application/json").send(text.as_str()),
        _ => return Err(format!("Unknown request {method}.")),
    };
    let mut res = res.map_err(offline)?;
    let status = res.status().as_u16();
    let answer = res.body_mut().read_to_string().map_err(offline)?;
    if status == 401 {
        // The saved token is stale: the next call asks Git again.
        *lock(&TOKEN) = None;
    }
    if !(200..300).contains(&status) {
        return Err(error_text(status, &answer));
    }
    Ok(serde_json::from_str(&answer).unwrap_or(Value::Null))
}

pub(crate) fn get(project: &Project, path: &str) -> Result<Value, String> {
    send(project, "GET", &format!("{API}{path}"), None)
}

fn graphql(project: &Project, query: &str, variables: Value) -> Result<Value, String> {
    let v = send(project, "POST", &format!("{API}/graphql"), Some(&json!({ "query": query, "variables": variables })))?;
    if let Some(e) = v.get("errors").and_then(Value::as_array).and_then(|l| l.first()) {
        return Err(format!("GitHub says: {}", e.get("message").and_then(Value::as_str).unwrap_or("that didn't work")));
    }
    Ok(v)
}

fn text(v: &Value, path: &[&str]) -> String {
    path.iter().try_fold(v, |v, key| v.get(key)).and_then(Value::as_str).unwrap_or("").to_string()
}

pub(crate) fn viewer(project: &Project) -> String {
    if let Some(v) = lock(&VIEWER).clone() {
        return v;
    }
    let login = get(project, "/user").map(|u| text(&u, &["login"])).unwrap_or_default();
    if !login.is_empty() {
        *lock(&VIEWER) = Some(login.clone());
    }
    login
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Pr {
    pub number: u64,
    pub title: String,
    pub author: String,
    pub draft: bool,
    /// "open", "closed" or "merged".
    pub state: String,
    /// The branch with the changes, and the branch they go into.
    pub head: String,
    pub base: String,
    /// The branch is in this repository, not in someone's fork, so it can be switched to.
    pub same_repo: bool,
    /// When it last changed, as GitHub's timestamp.
    pub updated: String,
    pub url: String,
    /// Opened by the signed-in person.
    pub mine: bool,
}

fn pr_from(v: &Value, repo: &Repo, me: &str) -> Pr {
    let author = text(v, &["user", "login"]);
    let merged = v.get("merged_at").is_some_and(|m| !m.is_null()) || v.get("merged").and_then(Value::as_bool).unwrap_or(false);
    Pr {
        number: v.get("number").and_then(Value::as_u64).unwrap_or(0),
        title: text(v, &["title"]),
        mine: !me.is_empty() && author.eq_ignore_ascii_case(me),
        author,
        draft: v.get("draft").and_then(Value::as_bool).unwrap_or(false),
        state: if merged { "merged".into() } else { text(v, &["state"]) },
        head: text(v, &["head", "ref"]),
        base: text(v, &["base", "ref"]),
        same_repo: text(v, &["head", "repo", "full_name"]).eq_ignore_ascii_case(&format!("{}/{}", repo.owner, repo.name)),
        updated: text(v, &["updated_at"]),
        url: text(v, &["html_url"]),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrList {
    pub repo: Repo,
    /// Open pull requests, last changed first.
    pub open: Vec<Pr>,
    /// The signed-in person's GitHub name.
    pub viewer: String,
}

pub fn list(project: &Project) -> Result<PrList, String> {
    let repo = repo(project)?;
    let v = get(project, &format!("/repos/{}/{}/pulls?state=open&sort=updated&direction=desc&per_page=100", repo.owner, repo.name))?;
    let me = viewer(project);
    let open = v.as_array().map(|l| l.iter().map(|p| pr_from(p, &repo, &me)).collect()).unwrap_or_default();
    Ok(PrList { repo, open, viewer: me })
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    /// "success", "failure", "pending" or "skipped".
    pub status: String,
    pub url: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub user: String,
    /// "approved", "changesRequested" or "commented".
    pub state: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDetails {
    #[serde(flatten)]
    pub pr: Pr,
    pub body: String,
    pub commits: u64,
    pub changed_files: u64,
    pub additions: u64,
    pub deletions: u64,
    /// Whether it can be merged without conflicts. None while GitHub is still working it out.
    pub mergeable: Option<bool>,
    /// GitHub's word for what holds a merge back: "clean", "dirty" (conflicts), "blocked",
    /// "behind", "unstable" (checks failing) or "unknown".
    pub mergeable_state: String,
    pub checks: Vec<Check>,
    pub reviews: Vec<Review>,
    /// The ways this repository lets pull requests be merged: "merge", "squash", "rebase".
    pub merge_methods: Vec<String>,
    /// The signed-in person may merge and close here.
    pub can_write: bool,
    /// Its commits, newest first.
    pub commit_list: Vec<PrCommit>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrCommit {
    pub full: String,
    pub hash: String,
    pub subject: String,
    pub author: String,
    pub email: String,
    /// GitHub's timestamp of when it was written.
    pub date: String,
}

/// A pull request's commits from GitHub's list (oldest first there), newest first.
fn commits_from(v: &Value) -> Vec<PrCommit> {
    let mut out: Vec<PrCommit> = v
        .as_array()
        .map(|a| {
            a.iter()
                .map(|c| {
                    let full = text(c, &["sha"]);
                    let login = text(c, &["author", "login"]);
                    PrCommit {
                        hash: full.chars().take(9).collect(),
                        full,
                        subject: text(c, &["commit", "message"]).lines().next().unwrap_or("").to_string(),
                        author: if login.is_empty() { text(c, &["commit", "author", "name"]) } else { login },
                        email: text(c, &["commit", "author", "email"]),
                        date: text(c, &["commit", "author", "date"]),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    out.reverse();
    out
}

/// One line per check, from GitHub's check runs.
fn checks_from(v: &Value) -> Vec<Check> {
    let mut out: Vec<Check> = v
        .get("check_runs")
        .and_then(Value::as_array)
        .map(|runs| {
            runs.iter()
                .map(|r| {
                    let status = if text(r, &["status"]) != "completed" {
                        "pending"
                    } else {
                        match text(r, &["conclusion"]).as_str() {
                            "success" => "success",
                            "skipped" | "neutral" => "skipped",
                            _ => "failure",
                        }
                    };
                    Check { name: text(r, &["name"]), status: status.into(), url: text(r, &["html_url"]) }
                })
                .collect()
        })
        .unwrap_or_default();
    // A re-run adds a second run with the same name; the first one listed is the newest.
    let mut seen = std::collections::HashSet::new();
    out.retain(|c| seen.insert(c.name.clone()));
    out
}

/// Each reviewer's latest verdict. A later comment doesn't take back an approval.
fn reviews_from(v: &Value) -> Vec<Review> {
    let mut out: Vec<Review> = Vec::new();
    for r in v.as_array().map(Vec::as_slice).unwrap_or_default() {
        let user = text(r, &["user", "login"]);
        let state = match text(r, &["state"]).as_str() {
            "APPROVED" => "approved",
            "CHANGES_REQUESTED" => "changesRequested",
            "COMMENTED" => "commented",
            "DISMISSED" => "dismissed",
            _ => continue,
        };
        if user.is_empty() {
            continue;
        }
        match out.iter_mut().find(|x| x.user == user) {
            Some(old) if state == "dismissed" => old.state = "commented".into(),
            Some(old) if state != "commented" => old.state = state.into(),
            Some(_) => {}
            None => out.push(Review { user, state: if state == "dismissed" { "commented".into() } else { state.into() } }),
        }
    }
    out
}

pub fn details(project: &Project, number: u64) -> Result<PrDetails, String> {
    let repo = repo(project)?;
    let base = format!("/repos/{}/{}", repo.owner, repo.name);
    let v = get(project, &format!("{base}/pulls/{number}"))?;
    let sha = text(&v, &["head", "sha"]);
    // The rest is asked at the same time; none of it is worth failing the whole view for.
    let (checks, reviews, settings, commits) = std::thread::scope(|s| {
        let checks = s.spawn(|| get(project, &format!("{base}/commits/{sha}/check-runs?per_page=100")));
        let reviews = s.spawn(|| get(project, &format!("{base}/pulls/{number}/reviews?per_page=100")));
        let commits = s.spawn(|| get(project, &format!("{base}/pulls/{number}/commits?per_page=100")));
        let settings = get(project, &base);
        (checks.join().unwrap_or(Ok(Value::Null)), reviews.join().unwrap_or(Ok(Value::Null)), settings, commits.join().unwrap_or(Ok(Value::Null)))
    });
    let settings = settings.unwrap_or(Value::Null);
    let allowed = |key: &str| settings.get(key).and_then(Value::as_bool).unwrap_or(false);
    let merge_methods = [("rebase", "allow_rebase_merge"), ("squash", "allow_squash_merge"), ("merge", "allow_merge_commit")]
        .into_iter()
        .filter(|(_, key)| allowed(key))
        .map(|(m, _)| m.to_string())
        .collect();
    let count = |key: &str| v.get(key).and_then(Value::as_u64).unwrap_or(0);
    Ok(PrDetails {
        pr: pr_from(&v, &repo, &viewer(project)),
        body: text(&v, &["body"]),
        commits: count("commits"),
        changed_files: count("changed_files"),
        additions: count("additions"),
        deletions: count("deletions"),
        mergeable: v.get("mergeable").and_then(Value::as_bool),
        mergeable_state: text(&v, &["mergeable_state"]),
        checks: checks.map(|c| checks_from(&c)).unwrap_or_default(),
        reviews: reviews.map(|r| reviews_from(&r)).unwrap_or_default(),
        commit_list: commits.map(|c| commits_from(&c)).unwrap_or_default(),
        merge_methods,
        can_write: settings.get("permissions").and_then(|p| p.get("push")).and_then(Value::as_bool).unwrap_or(false),
    })
}

/// Opens a pull request for the current branch.
pub fn create(project: &Project, title: &str, body: &str, base: &str, draft: bool) -> Result<Pr, String> {
    let repo = repo(project)?;
    let overview = gitui::overview(project)?;
    if overview.on_base {
        return Err(format!("You're on {}. Make a branch for your work first, then open a pull request from it.", overview.branch));
    }
    if !overview.on_server {
        return Err(format!("{} isn't on the server yet. Push it first.", overview.branch));
    }
    if title.trim().is_empty() {
        return Err("Give the pull request a title.".into());
    }
    let v = send(
        project,
        "POST",
        &format!("{API}/repos/{}/{}/pulls", repo.owner, repo.name),
        Some(&json!({ "title": title.trim(), "body": body, "head": overview.branch, "base": base, "draft": draft })),
    )?;
    Ok(pr_from(&v, &repo, &viewer(project)))
}

fn patch(project: &Project, number: u64, change: Value) -> Result<(), String> {
    let repo = repo(project)?;
    send(project, "PATCH", &format!("{API}/repos/{}/{}/pulls/{number}", repo.owner, repo.name), Some(&change)).map(|_| ())
}

pub fn edit(project: &Project, number: u64, title: &str, body: &str) -> Result<(), String> {
    if title.trim().is_empty() {
        return Err("Give the pull request a title.".into());
    }
    patch(project, number, json!({ "title": title.trim(), "body": body }))
}

/// Closes a pull request without merging, or opens a closed one again.
pub fn set_open(project: &Project, number: u64, open: bool) -> Result<(), String> {
    patch(project, number, json!({ "state": if open { "open" } else { "closed" } }))
}

/// Marks a pull request as a draft or as ready for review. Only GitHub's GraphQL API can.
pub fn set_draft(project: &Project, number: u64, draft: bool) -> Result<(), String> {
    let repo = repo(project)?;
    let v = get(project, &format!("/repos/{}/{}/pulls/{number}", repo.owner, repo.name))?;
    let id = text(&v, &["node_id"]);
    let mutation = if draft {
        "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }"
    } else {
        "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }"
    };
    graphql(project, mutation, json!({ "id": id })).map(|_| ())
}

pub fn merge(project: &Project, number: u64, method: &str) -> Result<(), String> {
    if !["merge", "squash", "rebase"].contains(&method) {
        return Err(format!("Unknown way to merge: {method}."));
    }
    let repo = repo(project)?;
    send(project, "PUT", &format!("{API}/repos/{}/{}/pulls/{number}/merge", repo.owner, repo.name), Some(&json!({ "merge_method": method }))).map(|_| ())
}

/// Leaves a review: "approve", "requestChanges" or "comment".
pub fn review(project: &Project, number: u64, verdict: &str, body: &str) -> Result<(), String> {
    let event = match verdict {
        "approve" => "APPROVE",
        "requestChanges" => "REQUEST_CHANGES",
        "comment" => "COMMENT",
        _ => return Err(format!("Unknown review {verdict}.")),
    };
    if event != "APPROVE" && body.trim().is_empty() {
        return Err("Say what you'd like changed or what you think.".into());
    }
    let repo = repo(project)?;
    send(project, "POST", &format!("{API}/repos/{}/{}/pulls/{number}/reviews", repo.owner, repo.name), Some(&json!({ "event": event, "body": body }))).map(|_| ())
}

/// Switches to a pull request's branch, getting it from the server first. Returns warnings,
/// like `switch_branch`.
pub fn checkout(log: &Log, project: &Project, number: u64) -> Result<Vec<String>, String> {
    let repo = repo(project)?;
    let v = get(project, &format!("/repos/{}/{}/pulls/{number}", repo.owner, repo.name))?;
    let pr = pr_from(&v, &repo, "");
    if !pr.same_repo {
        return Err(format!("#{number} comes from {}'s fork, which the hub doesn't switch to. Open it on GitHub.", pr.author));
    }
    gitui::switch_to_server_branch(log, project, &pr.head)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_a_pull_requests_commits_newest_first() {
        let v = json!([
            { "sha": "aaaaaaaaaaaa", "author": { "login": "virpi" }, "commit": { "message": "First\n\nMore", "author": { "name": "Virpi V", "email": "v@x", "date": "2026-11-01T10:00:00Z" } } },
            { "sha": "bbbbbbbbbbbb", "author": null, "commit": { "message": "Second", "author": { "name": "Someone", "email": "s@x", "date": "2026-11-02T10:00:00Z" } } }
        ]);
        let list = commits_from(&v);
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].subject.as_str(), list[0].author.as_str(), list[0].hash.as_str()), ("Second", "Someone", "bbbbbbbbb"));
        assert_eq!((list[1].subject.as_str(), list[1].author.as_str()), ("First", "virpi"));
        assert!(commits_from(&Value::Null).is_empty());
    }

    #[test]
    fn reads_github_remotes_only() {
        let repo = |o: &str, n: &str| Some(Repo { owner: o.into(), name: n.into() });
        assert_eq!(parse_remote("https://github.com/acme/game.git"), repo("acme", "game"));
        assert_eq!(parse_remote("https://github.com/acme/game"), repo("acme", "game"));
        assert_eq!(parse_remote("https://me@github.com/acme/game.git/\n"), repo("acme", "game"));
        assert_eq!(parse_remote("git@github.com:acme/my.game.git"), repo("acme", "my.game"));
        assert_eq!(parse_remote("ssh://git@github.com/acme/game"), repo("acme", "game"));
        for other in ["", "https://gitlab.com/acme/game.git", "https://github.com.evil.example/acme/game", "https://github.com/acme", "https://github.com/acme/ga me", "C:/repos/game.git"] {
            assert_eq!(parse_remote(other), None, "{other}");
        }
    }

    #[test]
    fn keeps_each_reviewers_verdict_and_the_newest_check() {
        let reviews = json!([
            { "user": { "login": "ana" }, "state": "CHANGES_REQUESTED" },
            { "user": { "login": "ben" }, "state": "COMMENTED" },
            { "user": { "login": "ana" }, "state": "APPROVED" },
            { "user": { "login": "ana" }, "state": "COMMENTED" },
            { "user": { "login": "cy" }, "state": "APPROVED" },
            { "user": { "login": "cy" }, "state": "DISMISSED" },
            { "user": { "login": "dee" }, "state": "PENDING" },
        ]);
        let got: Vec<(String, String)> = reviews_from(&reviews).into_iter().map(|r| (r.user, r.state)).collect();
        assert_eq!(got, [("ana".into(), "approved".into()), ("ben".into(), "commented".into()), ("cy".into(), "commented".into())]);

        let checks = json!({ "check_runs": [
            { "name": "test (windows)", "status": "completed", "conclusion": "success", "html_url": "u1" },
            { "name": "test (linux)", "status": "in_progress", "conclusion": null, "html_url": "u2" },
            { "name": "test (windows)", "status": "completed", "conclusion": "failure", "html_url": "old" },
            { "name": "lint", "status": "completed", "conclusion": "cancelled", "html_url": "u3" },
            { "name": "docs", "status": "completed", "conclusion": "skipped", "html_url": "u4" },
        ] });
        let got: Vec<(String, String)> = checks_from(&checks).into_iter().map(|c| (c.name, c.status)).collect();
        assert_eq!(
            got,
            [("test (windows)".into(), "success".into()), ("test (linux)".into(), "pending".into()), ("lint".into(), "failure".into()), ("docs".into(), "skipped".into())]
        );
    }

    #[test]
    fn explains_githubs_errors() {
        assert!(error_text(422, r#"{"message":"Validation Failed","errors":[{"message":"A pull request already exists for acme:feat/x."}]}"#).contains("already exists"));
        assert!(error_text(401, "{}").contains("sign in again"));
        assert!(error_text(403, r#"{"message":"API rate limit exceeded"}"#).contains("slow down"));
        assert!(error_text(404, "").contains("no access"));
        assert_eq!(error_text(500, "not json"), "GitHub answered with an error (500).");
    }

    #[test]
    fn reads_a_pull_request() {
        let repo = Repo { owner: "acme".into(), name: "game".into() };
        let v = json!({
            "number": 12, "title": "Add rain", "draft": true, "state": "open", "html_url": "https://github.com/acme/game/pull/12", "updated_at": "2026-11-17T10:00:00Z",
            "user": { "login": "Ana" }, "head": { "ref": "feat/rain", "repo": { "full_name": "Acme/Game" } }, "base": { "ref": "develop" },
        });
        let pr = pr_from(&v, &repo, "ana");
        assert_eq!((pr.number, pr.head.as_str(), pr.base.as_str(), pr.state.as_str()), (12, "feat/rain", "develop", "open"));
        assert!(pr.mine && pr.draft && pr.same_repo);
        let merged = pr_from(&json!({ "state": "closed", "merged_at": "2026-11-17T10:00:00Z", "head": { "repo": { "full_name": "fork/game" } } }), &repo, "");
        assert_eq!(merged.state, "merged");
        assert!(!merged.same_repo && !merged.mine);
    }
}
