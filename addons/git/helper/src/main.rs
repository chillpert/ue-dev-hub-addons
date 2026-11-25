//! The Git addon's helper: answers the Git page's calls. The hub starts it and talks to it
//! over stdin and stdout, see the ue-dev-hub-addon crate.

mod branches;
mod github;
mod gitui;
mod hub;
mod locks;
mod rewrite;

use hub::{Log, Project};
use serde::de::DeserializeOwned;
use serde_json::Value;
use ue_dev_hub_addon::Ctx;

/// Calls that change the repository. The hub must run them as steps, so they never overlap
/// a job, Update & Launch or each other.
const STEPS: &[&str] = &["stage", "unstage", "discard", "commit", "push", "pull", "createBranch", "switchBranch", "stashPush", "stashPop", "stashDrop", "removeIndexLock", "prCheckout", "reorder", "squash", "reword", "dropCommits", "undoCommits", "restore", "resolveInterrupted", "pushUpTo", "checkoutCommit", "leaveDetached", "renameBranch", "deleteBranch", "restoreBranch", "getServerCommits"];

fn arg<T: DeserializeOwned>(params: &Value, key: &str) -> Result<T, String> {
    serde_json::from_value(params.get(key).cloned().unwrap_or(Value::Null)).map_err(|_| format!("The call is missing '{key}'."))
}

/// An optional parameter: missing or null is `None`, as is a value of the wrong kind.
fn opt<T: DeserializeOwned>(params: &Value, key: &str) -> Option<T> {
    params.get(key).cloned().and_then(|v| serde_json::from_value(v).ok())
}

fn json<T: serde::Serialize>(v: Result<T, String>) -> Result<Value, String> {
    v.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
}

fn handle(ctx: &Ctx, method: &str, params: Value) -> Result<Value, String> {
    if STEPS.contains(&method) && !ctx.is_step() {
        return Err(format!("'{method}' changes the repository and must run as a step."));
    }
    let p = Project::from_ctx(ctx)?;
    let log = Log::new(ctx);
    let a = &params;
    match method {
        "overview" => json(gitui::overview(&p)),
        "diff" => json(gitui::diff_with(&p, &arg::<String>(a, "path")?, opt(a, "hint"))),
        "stage" => json(gitui::stage(&log, &p, &arg::<Vec<String>>(a, "paths")?)),
        "unstage" => json(gitui::unstage(&log, &p, &arg::<Vec<String>>(a, "paths")?)),
        "discard" => json(gitui::discard_with(&log, &p, &arg::<String>(a, "path")?, gitui::to_trash)),
        "commit" => json(gitui::commit(&log, &p, &arg::<String>(a, "summary")?, &arg::<String>(a, "body")?, &arg::<Vec<String>>(a, "paths")?)),
        "push" => json(gitui::push(&log, &p)),
        "checkoutCommit" => json(gitui::checkout_commit(&log, &p, &arg::<String>(a, "hash")?, opt(a, "pr"))),
        "leaveDetached" => json(gitui::leave_detached(&log, &p)),
        "branches" => json(branches::branches(&log, &p, opt(a, "fetch").unwrap_or(false))),
        "deletedBranches" => json(Ok(branches::deleted(&p))),
        "deleteBranch" => json(branches::delete_branch(
            &log,
            &p,
            &arg::<String>(a, "name")?,
            arg(a, "here")?,
            arg(a, "server")?,
            opt(a, "allowLoss").unwrap_or(false),
            opt::<String>(a, "expectServer").as_deref(),
        )),
        "restoreBranch" => json(branches::restore_deleted(&log, &p, &arg::<String>(a, "id")?)),
        "renameBranch" => json(gitui::rename_branch(&log, &p, &arg::<String>(a, "name")?)),
        "pushPlan" => json(gitui::push_plan(&log, &p, &arg::<String>(a, "hash")?)),
        "pushUpTo" => json(gitui::push_up_to(&log, &p, &arg::<String>(a, "hash")?, opt::<String>(a, "expect").as_deref())),
        "pull" => json(gitui::pull(&log, &p, arg(a, "push")?)),
        "createBranch" => json(gitui::create_branch(&log, &p, &arg::<String>(a, "name")?)),
        "switchBranch" => json(gitui::switch_branch(&log, &p, &arg::<String>(a, "name")?)),
        "stashes" => json(gitui::stashes_page(&p, opt(a, "skip").unwrap_or(0), opt(a, "limit").unwrap_or(usize::MAX))),
        "stashPush" => json(gitui::stash_push(&log, &p, &arg::<String>(a, "name")?, arg(a, "paths")?)),
        "stashPop" => json(gitui::stash_pop(&log, &p, &arg::<String>(a, "id")?)),
        "stashDrop" => json(gitui::stash_drop(&log, &p, &arg::<String>(a, "id")?)),
        "history" => json(gitui::history_page(
            &p,
            opt(a, "skip").unwrap_or(0),
            opt(a, "limit").unwrap_or(100),
            &opt::<String>(a, "query").unwrap_or_default(),
            opt::<String>(a, "path").as_deref(),
        )),
        "reorder" => json(rewrite::reorder(&log, &p, &arg::<Vec<String>>(a, "order")?)),
        "squash" => json(rewrite::squash(&log, &p, &arg::<Vec<String>>(a, "hashes")?, &arg::<String>(a, "summary")?, &opt::<String>(a, "body").unwrap_or_default())),
        "reword" => json(rewrite::reword(&log, &p, &arg::<String>(a, "hash")?, &arg::<String>(a, "summary")?, &opt::<String>(a, "body").unwrap_or_default())),
        "dropCommits" => json(rewrite::drop_commits(&log, &p, &arg::<Vec<String>>(a, "hashes")?)),
        "undoCommits" => json(rewrite::undo(&log, &p, &arg::<String>(a, "hash")?)),
        "restore" => json(rewrite::restore(&log, &p, &arg::<String>(a, "id")?)),
        "getServerCommits" => json(rewrite::get_server_commits(&log, &p)),
        "resolveInterrupted" => json(rewrite::resolve_interrupted(&log, &p, arg(a, "goBack")?)),
        "restorePoints" => json(rewrite::restore_points(&p)),
        "commitDetails" => json(gitui::commit_details(&p, &arg::<String>(a, "hash")?)),
        "commitDiff" => json(gitui::commit_diff_with(&p, &arg::<String>(a, "hash")?, &arg::<String>(a, "path")?, opt(a, "binary"))),
        "fileHistory" => json(gitui::file_history(&p, &arg::<String>(a, "path")?)),
        "locks" => json(gitui::locks(&p)),
        "lockableFiles" => json(locks::lockable_files(&p)),
        "lockContext" => json(Ok(locks::context(&p))),
        "branchNames" => json(locks::branch_names(&p)),
        "branchChanges" => json(locks::branch_changes(&p)),
        "filesOn" => json(locks::files_on(&p, &arg::<String>(a, "branch")?)),
        "lockAvatars" => json(Ok(locks::avatars(&arg::<Vec<String>>(a, "logins")?))),
        "lock" => json(locks::lock(&p, &arg::<Vec<String>>(a, "paths")?)),
        "unlock" => json(locks::unlock(&p, &arg::<Vec<String>>(a, "ids")?, opt(a, "force").unwrap_or(false), &opt(a, "paths").unwrap_or_default())),
        "removeIndexLock" => json(gitui::remove_index_lock(&p)),
        "prContext" => json(Ok(github::context(&p))),
        "prList" => json(github::list(&p)),
        "prDetails" => json(github::details(&p, arg(a, "number")?)),
        "prCreate" => json(github::create(&p, &arg::<String>(a, "title")?, &arg::<String>(a, "body")?, &arg::<String>(a, "base")?, arg(a, "draft")?)),
        "prEdit" => json(github::edit(&p, arg(a, "number")?, &arg::<String>(a, "title")?, &arg::<String>(a, "body")?)),
        "prSetOpen" => json(github::set_open(&p, arg(a, "number")?, arg(a, "open")?)),
        "prSetDraft" => json(github::set_draft(&p, arg(a, "number")?, arg(a, "draft")?)),
        "prMerge" => json(github::merge(&p, arg(a, "number")?, &arg::<String>(a, "method")?)),
        "prReview" => json(github::review(&p, arg(a, "number")?, &arg::<String>(a, "verdict")?, &arg::<String>(a, "body")?)),
        "prCheckout" => json(github::checkout(&log, &p, arg(a, "number")?)),
        _ => Err(format!("The Git addon doesn't know '{method}'.")),
    }
}

fn main() {
    ue_dev_hub_addon::serve(handle)
}
