// Calls to the Git addon's helper, and the types it returns. Steps (calls that change the repo)
// carry the name the hub shows while they run, and never run alongside other work.
import type { Commit, Hub, UpdateInfo, UpdateResult } from "ue-dev-hub-addon-api";

export type { Commit, UpdateInfo, UpdateResult };

export interface FileChange {
  path: string;
  origPath: string | null;
  /** "M" changed, "A" added, "D" deleted, "R" renamed, "U" new, "C" conflicted. */
  kind: "M" | "A" | "D" | "R" | "U" | "C";
  staged: boolean;
  unstaged: boolean;
  binary: boolean;
  /** A submodule with changes inside it, which this page can't discard. */
  submodule: boolean;
}

export interface GitOverview {
  /** The top of the repository, which every file path is relative to. */
  root: string;
  branch: string;
  baseBranch: string;
  onBase: boolean;
  branches: string[];
  onServer: boolean;
  ahead: number;
  incoming: number;
  files: FileChange[];
  repoBusy: string | null;
  editorRunning: boolean;
  strategy: "merge" | "rebase";
  /// An update only moves this branch forward: nothing here to rebase or merge.
  fastForward: boolean;
  pushPolicy: "ask" | "always" | "never";
  /** A change to the history that started and never finished. */
  interrupted: { label: string; point: string; branch: string; midRebase: boolean; foreign: boolean } | null;
  /** The server has commits of this branch that were changed here: Push replaces them. */
  replacesOnServer: boolean;
  /// Commits on the server's copy of the branch that aren't here and aren't yours from before a change.
  serverOnly: number;
  /** Set when the branch was rebased outside this page, here or on the server, and the other side
   * still has the version from before. */
  version: BranchVersion | null;
  /** Commits of this branch that are on the base branch already as copies, with other hashes. */
  landed: number;
  /** An older commit is checked out instead of a branch. `branch` is then the one to go back to. */
  detached: { hash: string; full: string; subject: string; backTo: string | null } | null;
}

/** How the branch here and on the server relate when one is a rebased version of the other. Lists are newest first. */
export interface BranchVersion {
  newer: "here" | "server";
  /** Who made the newer version. Empty when that isn't known. */
  by: string;
  byYou: boolean;
  /** Commits both have. `changed`: their contents differ between the two. */
  shared: (Commit & { changed: boolean })[];
  /** Commits only the server has. */
  serverOnly: Commit[];
  /** Never pushed. Only when the server's version is newer. */
  hereOnly: Commit[];
  /** Taken out of the newer version, or squashed there. */
  leftOut: Commit[];
  /** The server's commit this is about. */
  server: string;
}

/** What pushing up to a commit would do, asked of the server first. */
export interface PushPlan {
  /** The branch isn't on the server yet: pushing puts it there. */
  publish: boolean;
  /** Commits the server gets. */
  commits: number;
  /** Commits of yours on the server that the push takes off it. They stay on this computer. */
  removes: number;
  /** Commits on the server that aren't yours or here: the push is refused. */
  foreign: number;
  /** Newer commits that stay on this computer. */
  stayLocal: number;
  /** The server's commit when asked; the push only goes ahead if it's still the same. */
  server: string | null;
}


export interface RestorePoint {
  id: string;
  label: string;
  /** Seconds since 1970. */
  time: number;
  withChanges: boolean;
}

export interface Pr {
  number: number;
  title: string;
  author: string;
  draft: boolean;
  state: "open" | "closed" | "merged";
  /** The branch with the changes, and the branch they go into. */
  head: string;
  base: string;
  /** The branch is in this repository, not in a fork, so it can be switched to. */
  sameRepo: boolean;
  /** GitHub's timestamp of the last change. */
  updated: string;
  url: string;
  /** Opened by the signed-in person. */
  mine: boolean;
}

export interface PrCheck {
  name: string;
  status: "success" | "failure" | "pending" | "skipped";
  url: string;
}

export interface PrCommit {
  full: string;
  hash: string;
  subject: string;
  author: string;
  email: string;
  /** GitHub's timestamp of when it was written. */
  date: string;
}

export interface PrDetails extends Pr {
  body: string;
  /** Its commits, newest first. */
  commitList: PrCommit[];
  commits: number;
  changedFiles: number;
  additions: number;
  deletions: number;
  /** Null while GitHub is still working it out. */
  mergeable: boolean | null;
  /** "clean", "dirty" (conflicts), "blocked", "behind", "unstable" or "unknown". */
  mergeableState: string;
  checks: PrCheck[];
  reviews: { user: string; state: "approved" | "changesRequested" | "commented" }[];
  /** The ways this repository lets pull requests be merged. */
  mergeMethods: string[];
  /** The signed-in person may merge and close here. */
  canWrite: boolean;
}

export interface PrList {
  repo: { owner: string; name: string };
  open: Pr[];
  viewer: string;
}

export interface Diff {
  binary: boolean;
  text: string;
  truncated: boolean;
}

export interface ChangedPath {
  kind: "M" | "A" | "D" | "R";
  path: string;
  /** The old path of a renamed file. */
  origPath: string | null;
  binary: boolean;
}

export interface Stash {
  id: string;
  name: string;
  branch: string;
  /** When it was stashed, in seconds since 1970. */
  time: number;
  files: ChangedPath[];
}

export interface StashPage {
  stashes: Stash[];
  /** How many stashes there are in all. */
  total: number;
}

/** A commit in the History tab. Times are in seconds since 1970. */
export interface LogEntry {
  /** Short hash. */
  hash: string;
  full: string;
  author: string;
  email: string;
  /** When it was committed here, which is the order Git lists commits in. */
  time: number;
  /** When it was first written; earlier than `time` after a rebase. */
  authored: number;
  merge: boolean;
  subject: string;
}

export interface GitHistory {
  commits: LogEntry[];
  /** Full hashes of the commits that aren't on the server yet, newest first. */
  unpushed: string[];
  /** There are more commits after these. */
  more: boolean;
  /** Full hashes of this branch's own commits (not on the base branch), newest first. */
  own: string[];
  /** Full hashes of this branch's commits that are on the base branch already as copies. */
  landed: string[];
}

export interface CommitDetails {
  body: string;
  files: ChangedPath[];
}

export interface FileLock {
  id: string;
  path: string;
  owner: string;
  mine: boolean;
  /** When it was locked (RFC 3339). */
  lockedAt: string;
}

/** What happened to one file (or lock ID) of a lock or unlock batch. */
export interface LockOutcome {
  key: string;
  ok: boolean;
  error: string | null;
  lock: FileLock | null;
}

/** What keeps your locks in use. */
export interface BranchChanges {
  /** Files your commits change that aren't on the base branch yet, on any of your branches. */
  committed: string[];
  /** Files with uncommitted changes in any worktree of the repository, this one included. */
  uncommitted: string[];
}

export interface LockContext {
  /** Your GitHub login. */
  me: string;
  /** Whether you may unlock other people's locks. */
  admin: boolean;
}

let L: Hub;

/** Called once when the addon is loaded. */
export function setHub(hub: Hub) {
  L = hub;
}

export function hub(): Hub {
  return L;
}

const read = <T>(method: string, params: Record<string, unknown> = {}) => L.call<T>(method, params);
let ownSteps = 0;

/** Steps of this page that are running. Newer hubs count them in `app.busy()` too. */
export const ownStepsRunning = () => ownSteps > 0;

const step = async <T>(name: string, method: string, params: Record<string, unknown> = {}) => {
  ownSteps++;
  try {
    return await L.call<T>(method, params, { step: name });
  } finally {
    ownSteps--;
  }
};

export const api = {
  checkUpdates: () => L.app.checkUpdates(),
  revealPath: (path: string) => L.app.revealPath(path),
  gitOverview: () => read<GitOverview>("overview"),
  /** `hint`: what the list already says about the file, which makes the diff quicker. */
  gitDiff: (path: string, hint?: { binary: boolean; untracked: boolean }) => read<Diff>("diff", { path, hint }),
  gitStage: (paths: string[]) => step<void>("Adding files", "stage", { paths }),
  gitUnstage: (paths: string[]) => step<void>("Removing files from the commit", "unstage", { paths }),
  gitDiscard: (path: string) => step<void>("Discarding changes", "discard", { path }),
  /** `paths` is what the page shows as ticked, with both names of a rename. The helper commits nothing if Git's list differs. */
  gitCommit: (summary: string, body: string, paths: string[]) => step<string>("Committing", "commit", { summary, body, paths }),
  /** `replace`: the server's commit that this replaces, for a branch that was rebased here. */
  gitPush: (replace?: string) => step<{ commits: number; published: boolean }>("Pushing", "push", { replace }),
  /** Asks the server (a fetch) what pushing up to `hash` would do. Changes nothing there. */
  gitPushPlan: (hash: string) => read<PushPlan>("pushPlan", { hash }),
  gitPushUpTo: (hash: string, expect: string | null) => step<{ commits: number; published: boolean }>("Pushing", "pushUpTo", { hash, expect }),
  /** `pr`: the pull request it's from, fetched first when the commit isn't on this computer. */
  gitCheckoutCommit: (hash: string, pr?: number) => step<string[]>("Checking out a commit", "checkoutCommit", { hash, pr }),
  gitLeaveDetached: () => step<string[]>("Switching branches", "leaveDetached"),
  gitPull: (push: boolean) => step<UpdateResult>("Updating", "pull", { push }),
  gitStashes: (skip: number, limit: number) => read<StashPage>("stashes", { skip, limit }),
  gitStashPush: (name: string, paths: string[] | null) => step<void>("Stashing", "stashPush", { name, paths }),
  gitStashPop: (id: string) => step<void>("Bringing back a stash", "stashPop", { id }),
  gitStashDiff: (id: string, path: string, binary?: boolean, origPath?: string) => read<Diff>("stashDiff", { id, path, binary, origPath }),
  /** Whether each path, relative to the top of the repository, is on disk now. */
  gitPathsExist: (paths: string[]) => read<boolean[]>("pathsExist", { paths }),
  gitStashDrop: (id: string) => step<void>("Deleting a stash", "stashDrop", { id }),
  /** `query` keeps commits that match the search, `path` those that changed the file. */
  gitHistory: (skip: number, limit: number, query: string, path: string | null) => read<GitHistory>("history", { skip, limit, query, path }),
  // History steps answer with the restore point they saved first, for Undo.
  /** `order`: full hashes of all the branch's own commits, newest first. */
  gitReorder: (order: string[]) => step<string>("Moving commits", "reorder", { order }),
  gitSquash: (hashes: string[], summary: string, body: string) => step<string>("Squashing commits", "squash", { hashes, summary, body }),
  gitReword: (hash: string, summary: string, body: string) => step<string>("Editing a commit message", "reword", { hash, summary, body }),
  gitDropCommits: (hashes: string[]) => step<string>("Removing commits", "dropCommits", { hashes }),
  gitUndoCommits: (hash: string) => step<string>("Undoing commits", "undoCommits", { hash }),
  gitRestore: (id: string) => step<void>("Going back to a restore point", "restore", { id }),
  /** `expect`: the server's commit the person was shown, when they were asked first. */
  gitGetServerCommits: (expect?: string) => step<string>("Getting the commits from the server", "getServerCommits", { expect }),
  gitResolveInterrupted: (goBack: boolean) => step<void>("Finishing an interrupted change", "resolveInterrupted", { goBack }),
  gitRestorePoints: () => read<RestorePoint[]>("restorePoints"),
  gitCommitDetails: (hash: string) => read<CommitDetails>("commitDetails", { hash }),
  gitCommitDiff: (hash: string, path: string, binary?: boolean, origPath?: string) => read<Diff>("commitDiff", { hash, path, binary, origPath }),
  gitFileHistory: (path: string) => read<Commit[]>("fileHistory", { path }),
  gitLocks: () => read<FileLock[]>("locks"),
  /** Every file .gitattributes marks lockable in this checkout. */
  lockableFiles: () => read<string[]>("lockableFiles"),
  lockContext: () => read<LockContext>("lockContext"),
  /** Branch names on the server and this computer. */
  branchNames: () => read<string[]>("branchNames"),
  /** Every file on `branch` (the server's copy when there is one). */
  filesOn: (branch: string) => read<string[]>("filesOn", { branch }),
  /** What keeps your locks in use. Fails rather than leave a branch or worktree out. */
  branchChanges: () => read<BranchChanges>("branchChanges"),
  /** GitHub pictures by login, as data URLs; null for none. */
  lockAvatars: (logins: string[]) => read<Record<string, string | null>>("lockAvatars", { logins }),
  lock: (paths: string[]) => read<LockOutcome[]>("lock", { paths }),
  /** `force` releases other people's locks (admins only) or yours with uncommitted changes. */
  /** `paths`: the file of each of your locks by ID, made read-only again once unlocked. */
  unlock: (ids: string[], force: boolean, paths: Record<string, string> = {}) => read<LockOutcome[]>("unlock", { ids, force, paths }),
  gitRemoveIndexLock: () => step<void>("Removing the Git lock file", "removeIndexLock"),
  /** Whether the project is on GitHub. Asks nothing from the network. */
  prContext: () => read<{ repo: { owner: string; name: string } | null }>("prContext"),
  prList: () => read<PrList>("prList"),
  prDetails: (number: number) => read<PrDetails>("prDetails", { number }),
  prCreate: (title: string, body: string, base: string, draft: boolean) => read<Pr>("prCreate", { title, body, base, draft }),
  prEdit: (number: number, title: string, body: string) => read<void>("prEdit", { number, title, body }),
  prSetOpen: (number: number, open: boolean) => read<void>("prSetOpen", { number, open }),
  prSetDraft: (number: number, draft: boolean) => read<void>("prSetDraft", { number, draft }),
  prMerge: (number: number, method: string) => read<void>("prMerge", { number, method }),
  prReview: (number: number, verdict: "approve" | "requestChanges" | "comment", body: string) => read<void>("prReview", { number, verdict, body }),
  /** Switches to a pull request's branch, getting it from the server first. */
};
