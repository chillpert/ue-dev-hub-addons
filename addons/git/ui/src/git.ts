// The Git page: commit, push, update, branches, stashes and history, with the team's rules built in.
import type { MenuEntry } from "ue-dev-hub-addon-api";
import { api, type BranchVersion, type ChangedPath, type Commit, type CommitDetails, type Diff, type FileChange, type FileLock, type GitHistory, type GitOverview, type LogEntry, type PushPlan, type RestorePoint, type Stash, type UpdateInfo } from "./api";
import { avatar, busy as hubBusy, busyLabel, confirmDialog, errorText, h, icon, loadAvatars, modal, plural, rerender, toast } from "./host";
import { hub, ownStepsRunning } from "./api";
import { copyUnlockCommands, loadLockData, lockBadgeCount, lockEntries, locksTab, nameOf, resetLocks, setLockPage, showLocks, unlockedChanges, lockFiles } from "./locks";
import { commitUrl, loadPrContext, openPrFor, loadPrs, onShowPrTab, prCount, prHeaderButton, prsAvailable, prsTab, resetPrs, setPrPage, showPrFromHub } from "./prs";

/// Something else runs in the hub. Newer hubs also count this page's own steps as busy;
/// those must not block the page (quick ticks queue behind each other).
const busy = () => hubBusy() && !ownStepsRunning();

type Tab = "changes" | "history" | "stashes" | "locks" | "prs";
/// Names for the system's own places, so Linux users don't read about the Recycle Bin.
const ON_WINDOWS = navigator.userAgent.includes("Windows");
const TRASH = ON_WINDOWS ? "the Recycle Bin" : "the trash";
const SHOW_IN_FOLDER = ON_WINDOWS ? "Show in Explorer" : "Show in folder";
/// Diffs longer than this many lines only show their start, so the page stays fast.
const MAX_LINES = 4000;
/// Commits and stashes load this many at a time, more as you scroll down.
const PAGE = 100;
const STASH_PAGE = 30;

const g = {
  overview: null as GitOverview | null,
  error: null as string | null,
  tab: "changes" as Tab,
  sel: null as string | null,
  diff: null as Diff | null,
  diffFor: "",
  diffError: null as string | null,
  fileHistory: [] as Commit[],
  locks: [] as FileLock[],
  locksError: null as string | null,
  history: null as GitHistory | null,
  historyError: null as string | null,
  historyLoading: false,
  /// The History tab's search, and the file whose history it shows.
  query: "",
  fileFilter: null as string | null,
  /// Full hash of the selected commit.
  selCommit: null as string | null,
  /// The Changes tab as a list or as folders, the folders closed in it, the folder picked, and
  /// the file last ticked (where a Shift+click range starts).
  changesView: null as "list" | "tree" | null,
  closedDirs: new Set<string>(),
  selDir: null as string | null,
  lastTick: null as string | null,
  /// Changed files picked with Ctrl and Shift, for doing something to all of them at once, and
  /// the one a Shift range starts from.
  picks: [] as string[],
  pickFrom: null as string | null,
  /// Commits picked with Ctrl and Shift, and the one a Shift range starts from.
  picked: [] as string[],
  anchor: null as string | null,
  /// The last change to the history, which the page offers to undo for a while.
  undoOffer: null as { text: string; point: string } | null,
  details: null as CommitDetails | null,
  detailsError: null as string | null,
  selCommitFile: null as string | null,
  commitDiff: null as Diff | null,
  stashes: [] as Stash[],
  stashTotal: 0,
  stashesLoading: false,
  selStash: null as string | null,
  /// The picked file of the picked stash, and what changed in it.
  selStashFile: null as string | null,
  stashDiff: null as Diff | null,
  stashDiffError: null as string | null,
  summary: "",
  body: "",
  /// What's running from this page, like "push", for spinners.
  working: null as string | null,
  /// Output of this page's last step (push, commit, ...), from hubs that send it.
  log: [] as string[],
  /// The last step's error, with its details, until the next step starts.
  failed: null as string | null,
  /// The overview shown is an old one, saved last time or from before a step: the new one is
  /// being read.
  stale: false,
  /// Changes with every project, so answers for a previous project are dropped.
  token: 0,
  /// Changes with every overview request, so a slow, older answer never replaces a newer one.
  seq: 0,
  /// Changes with every tick, so an overview asked for before a tick doesn't undo it on screen.
  ticks: 0,
};

export function resetGit() {
  Object.assign(g, {
    overview: null,
    error: null,
    sel: null,
    diff: null,
    diffFor: "",
    diffError: null,
    fileHistory: [],
    locks: [],
    locksError: null,
    history: null,
    historyError: null,
    historyLoading: false,
    query: "",
    fileFilter: null,
    selCommit: null,
    closedDirs: new Set<string>(),
    selDir: null,
    lastTick: null,
    picks: [],
    pickFrom: null,
    picked: [],
    anchor: null,
    undoOffer: null,
    details: null,
    detailsError: null,
    selCommitFile: null,
    commitDiff: null,
    stashes: [],
    stashTotal: 0,
    stashesLoading: false,
    selStash: null,
    selStashFile: null,
    stashDiff: null,
    stashDiffError: null,
    summary: "",
    body: "",
    log: [],
    stale: false,
  });
  g.token++;
  diffCache.clear();
  assetHistories.clear();
  detailsCache.clear();
  commitDiffCache.clear();
  stashDiffCache.clear();
  rows.clear();
  if (g.tab === "prs") g.tab = "changes";
  resetPrs();
  resetLocks();
}

// ---------- Loading ----------

/// The last overview of each folder, kept on this computer, so the page shows at once after the
/// hub starts and refreshes behind it.
const savedKey = () => `overview:${hub().app.project()?.root ?? ""}`;

/// Fills the page from what was saved, until the real answer arrives.
function fromSaved() {
  if (g.overview) return;
  const o = hub().storage.get<GitOverview>(savedKey());
  if (o && o.root === hub().app.project()?.root) {
    g.overview = o;
    g.stale = true;
  }
}

/// Loads the page's data before anyone opens it: when the addon starts and after a folder or
/// branch change.
export function prefetchGit() {
  if (!hub().app.project()) return;
  fromSaved();
  loadGit();
  loadStashes();
  loadHistory();
}

export async function loadGit() {
  const token = g.token;
  const seq = ++g.seq;
  const ticks = g.ticks;
  try {
    const o = await api.gitOverview();
    if (token !== g.token || seq !== g.seq) return;
    // A tick happened or is still being saved: this answer shows the files from before it. The
    // page asks again once the last tick is saved.
    if (ticks !== g.ticks || stagePending > 0) return;
    g.overview = o;
    g.stale = false;
    g.error = null;
    // A big list of changed files isn't worth keeping; the page shows the fresh one soon enough.
    hub().storage.set(savedKey(), o.files.length > 400 ? { ...o, files: [] } : o);
    if (!g.sel || !o.files.some((f) => f.path === g.sel)) g.sel = o.files[0]?.path ?? null;
  } catch (e) {
    if (token !== g.token || seq !== g.seq) return;
    g.error = errorText(e);
  }
  rerender();
  // The file may have changed on disk too, so its diff is fetched again.
  loadSelected(true);
  loadStashes();
  if (g.tab === "history") loadHistory();
}

/// Looks at the server first (new commits on the base branch), then reloads. Runs when the page
/// opens, so "Up to date" is never just what the last check happened to see.
async function checkInBackground() {
  if (busy() || g.working) return;
  const token = g.token;
  try {
    await api.checkUpdates();
  } catch {
    // Offline is fine here; the Refresh button shows the error.
  }
  if (token === g.token) loadGit();
}

/// Locks come from the server, so they load on their own and only when asked.
async function loadLocks() {
  const token = g.token;
  try {
    const locks = await api.gitLocks();
    if (token !== g.token) return;
    g.locks = locks;
    g.locksError = null;
  } catch (e) {
    if (token !== g.token) return;
    g.locksError = errorText(e);
  }
  rerender();
}

/// Diffs of changed files by path, so going back to a file shows it at once. Each is fetched
/// again when shown, since the file may have changed on disk.
const diffCache = new Map<string, Diff>();
/// Commits never change, so what's in them is kept by full hash.
const detailsCache = new Map<string, CommitDetails>();
const commitDiffCache = new Map<string, Diff>();
const commitDiffKey = (hash: string, path: string) => `${hash}\u0000${path}`;

function fetchDiff(f: FileChange) {
  return api.gitDiff(f.path, { binary: f.binary, untracked: f.kind === "U" }).then((d) => {
    diffCache.set(f.path, d);
    return d;
  });
}

/// Starts loading a file's diff before it's clicked, when the mouse moves onto it.
function prefetchDiff(f: FileChange) {
  if (!diffCache.has(f.path) && !prefetching.has(f.path)) {
    prefetching.add(f.path);
    fetchDiff(f)
      .catch(() => {})
      .finally(() => prefetching.delete(f.path));
  }
}
const prefetching = new Set<string>();

/// Loads the selected file's diff. Until it's there, the last one stays on screen (dimmed
/// after a moment), so quick clicks don't flash a spinner. `refresh` fetches the same file
/// again, since it may have changed on disk.
async function loadSelected(refresh = false) {
  const path = g.sel;
  const file = g.overview?.files.find((f) => f.path === path);
  if (!path || !file) {
    g.diff = null;
    g.diffFor = "";
    return;
  }
  if (g.diffFor === path && !refresh) return;
  const cached = diffCache.get(path);
  if (g.diffFor !== path) {
    g.diffError = null;
    g.fileHistory = [];
    if (cached) {
      g.diff = cached;
      g.diffFor = path;
    }
  }
  const ask = ++diffAsk;
  try {
    const d = await fetchDiff(file);
    const history = d.binary ? await api.gitFileHistory(path).catch(() => []) : [];
    if (ask !== diffAsk) return;
    // The same text again keeps the drawn diff, scroll position and all.
    const same = g.diffFor === path && g.diff && g.diff.text === d.text && g.diff.binary === d.binary;
    if (!same) g.diff = d;
    g.diffFor = path;
    g.diffError = null;
    g.fileHistory = history;
    loadAvatars(history.map((c) => c.email));
  } catch (e) {
    if (ask !== diffAsk) return;
    g.diff = null;
    g.diffFor = path;
    g.diffError = errorText(e);
  }
  rerender();
}
let diffAsk = 0;

const historyKey = () => `${g.fileFilter ?? ""}|${g.query}`;
let historyAsk = 0;
let pendingSelect: string | null = null;
/// The search and file the shown list is for.
let historyShownKey = "";

/// Loads the history from the start, or with `more` the next page. A reload keeps as many
/// commits as were shown, so the list doesn't jump while scrolled down.
async function loadHistory(more = false) {
  if (!more) loadRestorePoints();
  const token = g.token;
  if (more && (g.historyLoading || !g.history?.more)) return;
  const ask = more ? historyAsk : ++historyAsk;
  const key = historyKey();
  const shown = historyShownKey === key ? (g.history?.commits.length ?? 0) : 0;
  const skip = more ? shown : 0;
  const limit = more ? PAGE : Math.min(Math.max(PAGE, shown), 1000);
  g.historyLoading = true;
  try {
    const page = await api.gitHistory(skip, limit, g.query, g.fileFilter);
    if (token !== g.token || ask !== historyAsk || key !== historyKey()) return;
    g.history = more && g.history ? { commits: [...g.history.commits, ...page.commits], unpushed: page.unpushed, more: page.more, own: page.own, landed: page.landed } : page;
    historyShownKey = key;
    // A commit asked for (from a file's recent changes) is picked once it's in the list.
    const wanted = pendingSelect && g.history.commits.find((c) => c.full.startsWith(pendingSelect!));
    if (wanted) {
      pendingSelect = null;
      g.picked = [wanted.full];
      g.selCommit = wanted.full;
      g.details = detailsCache.get(wanted.full) ?? null;
      g.commitDiff = null;
    }
    g.historyError = null;
    if (!g.history.commits.some((c) => c.full === g.selCommit)) {
      g.selCommit = g.history.commits[0]?.full ?? null;
      g.details = null;
      g.commitDiff = null;
    }
    loadAvatars(page.commits.map((c) => c.email)).then(() => {
      rowsVersion++;
      rerender();
    });
    loadCommit();
  } catch (e) {
    if (token !== g.token || ask !== historyAsk) return;
    g.historyError = errorText(e);
  } finally {
    if (token === g.token && ask === historyAsk) g.historyLoading = false;
  }
  rerender();
}

/// Loads the next page when a list is scrolled close to its end.
function nearEnd(e: Event) {
  const el = e.currentTarget as HTMLElement;
  return el.scrollTop + el.clientHeight > el.scrollHeight - 600;
}

let searchTimer = 0;
function setQuery(q: string) {
  g.query = q;
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => loadHistory(), 200);
}

/// Shows the history of one file, in the History tab.
/// `select`: a commit (full or short hash) to show once the history is there.
function openFileHistory(path: string, select?: string) {
  if (select && g.tab === "history" && g.fileFilter === path) {
    const c = g.history?.commits.find((x) => x.full.startsWith(select));
    if (c) {
      g.picked = [c.full];
      selectCommit(c.full);
      rerender();
      return;
    }
  }
  pendingSelect = select ?? null;
  g.tab = "history";
  g.fileFilter = path;
  g.query = "";
  g.history = null;
  g.selCommit = null;
  g.details = null;
  g.commitDiff = null;
  rerender();
  loadHistory();
}

function closeFileHistory() {
  g.fileFilter = null;
  g.history = null;
  rerender();
  loadHistory();
}

async function loadStashes(more = false) {
  const token = g.token;
  if (more && (g.stashesLoading || g.stashes.length >= g.stashTotal)) return;
  const skip = more ? g.stashes.length : 0;
  if (!more) stashFileOnDisk.clear();
  const limit = more ? STASH_PAGE : Math.max(STASH_PAGE, g.stashes.length);
  g.stashesLoading = true;
  try {
    const page = await api.gitStashes(skip, limit);
    if (token !== g.token) return;
    g.stashes = more ? [...g.stashes, ...page.stashes.filter((s) => !g.stashes.some((x) => x.id === s.id))] : page.stashes;
    g.stashTotal = page.total;
    if (!g.stashes.some((x) => x.id === g.selStash)) g.selStash = g.stashes[0]?.id ?? null;
    const picked = g.stashes.find((x) => x.id === g.selStash);
    if (picked) pickStashFile(picked);
  } catch {
    // The tab shows what it had; the next refresh tries again.
  } finally {
    if (token === g.token) g.stashesLoading = false;
  }
  rerender();
}

function fetchDetails(hash: string) {
  const hit = detailsCache.get(hash);
  if (hit) return Promise.resolve(hit);
  return api.gitCommitDetails(hash).then((d) => {
    detailsCache.set(hash, d);
    return d;
  });
}

function fetchCommitDiff(hash: string, file: ChangedPath) {
  const key = commitDiffKey(hash, file.path);
  const hit = commitDiffCache.get(key);
  if (hit) return Promise.resolve(hit);
  return api.gitCommitDiff(hash, file.path, file.binary || undefined, file.origPath ?? undefined).then((d) => {
    commitDiffCache.set(key, d);
    return d;
  });
}

/// Selects a commit. What's in it shows at once when it was looked at before.
function selectCommit(hash: string) {
  if (g.selCommit === hash) return;
  g.selCommit = hash;
  g.details = detailsCache.get(hash) ?? null;
  g.detailsError = null;
  g.commitDiff = null;
  if (g.details) pickCommitFile(g.details);
  rerender();
  loadCommit();
}

function pickCommitFile(d: CommitDetails) {
  if (d.files.some((f) => f.path === g.selCommitFile)) return;
  // In a file's history, that file is the interesting one.
  const filter = g.fileFilter && d.files.find((f) => f.path === g.fileFilter || f.origPath === g.fileFilter);
  g.selCommitFile = (filter || d.files[0])?.path ?? null;
  const f = d.files.find((x) => x.path === g.selCommitFile);
  g.commitDiff = f && g.selCommit ? commitDiffCache.get(commitDiffKey(g.selCommit, f.path)) ?? null : null;
}

async function loadCommit() {
  const hash = g.selCommit;
  if (!hash) return;
  try {
    const d = await fetchDetails(hash);
    if (g.selCommit !== hash) return;
    if (g.details !== d) {
      g.details = d;
      pickCommitFile(d);
    }
    g.detailsError = null;
    rerender();
    loadCommitDiff();
  } catch (e) {
    if (g.selCommit !== hash) return;
    g.detailsError = errorText(e);
    rerender();
  }
}

async function loadCommitDiff() {
  const hash = g.selCommit;
  const path = g.selCommitFile;
  const file = g.details?.files.find((f) => f.path === path);
  if (!hash || !path || !file) {
    g.commitDiff = null;
    return;
  }
  try {
    const d = await fetchCommitDiff(hash, file);
    if (g.selCommit === hash && g.selCommitFile === path && g.commitDiff !== d) {
      g.commitDiff = d;
      rerender();
    }
  } catch (e) {
    if (g.selCommit === hash && g.selCommitFile === path) {
      g.detailsError = errorText(e);
      rerender();
    }
  }
}

/// Stashed files' diffs by stash and path. A stash never changes, so each is fetched once.
const stashDiffCache = new Map<string, Diff>();

function fetchStashDiff(id: string, file: ChangedPath) {
  const key = commitDiffKey(id, file.path);
  const hit = stashDiffCache.get(key);
  if (hit) return Promise.resolve(hit);
  return api.gitStashDiff(id, file.path, file.binary || undefined, file.origPath ?? undefined).then((d) => {
    stashDiffCache.set(key, d);
    return d;
  });
}

/// Whether a stashed file is on disk now, by path; until known, it counts as missing. Stashing
/// takes new files away, so "Show in Explorer" only shows for files that are there.
const stashFileOnDisk = new Map<string, boolean>();

function checkOnDisk(path: string) {
  if (stashFileOnDisk.has(path)) return;
  api
    .gitPathsExist([path])
    .then(([there]) => {
      stashFileOnDisk.set(path, !!there);
      if (there && g.selStashFile === path) rerender();
    })
    .catch(() => {});
}

/// Picks a file of the stash and loads what changed in it. Without `path`, keeps the picked
/// file when the stash has it, else picks its first.
async function pickStashFile(s: Stash, path?: string) {
  const next = path ?? (s.files.some((f) => f.path === g.selStashFile) ? g.selStashFile : s.files[0]?.path ?? null);
  const file = s.files.find((f) => f.path === next);
  if (g.selStashFile !== next) g.stashDiffError = null;
  g.selStashFile = next;
  g.stashDiff = file ? stashDiffCache.get(commitDiffKey(s.id, file.path)) ?? null : null;
  if (file) checkOnDisk(file.path);
  if (!file || g.stashDiff) return;
  try {
    const d = await fetchStashDiff(s.id, file);
    if (g.selStash === s.id && g.selStashFile === file.path) {
      g.stashDiff = d;
      rerender();
    }
  } catch (e) {
    if (g.selStash === s.id && g.selStashFile === file.path) {
      g.stashDiffError = errorText(e);
      rerender();
    }
  }
}

/// The output of the page's steps (push, commit, ...), not of every tick. Called once when the
/// addon is turned on.
export function listenToLog() {
  hub().onLog((_level, text) => {
    if (!g.working) return;
    g.log.push(text);
    if (g.log.length > 500) g.log.splice(0, g.log.length - 500);
    rerender();
  });
}

/// What each of this page's steps is called while it runs, and what to know meanwhile.
const STEP_TEXT: Record<string, [string, string?]> = {
  reorder: ["Moving commits"],
  checkout: ["Checking out the commit", "Files on disk change to how they were then."],
  rename: ["Renaming the branch"],
  "delete-branch": ["Deleting the branch", "A backup stays on this computer."],
  "restore-branch": ["Bringing the branch back"],
  squash: ["Squashing commits"],
  reword: ["Editing the message"],
  drop: ["Removing commits"],
  undo: ["Undoing commits"],
  restore: ["Going back", "Your branch goes back to the restore point."],
  discard: ["Discarding changes"],
  stash: ["Stashing"],
  switch: ["Switching branches", "Files on disk change to match the other branch."],
  branch: ["Making a branch"],
  commit: ["Committing"],
  push: ["Pushing"],
  "push-plan": ["Checking the server"],
  pull: ["Updating"],
  "pull-check": ["Checking for new changes"],
  unlock: ["Removing the lock file"],
};

/// While a step changes the repository, the page is covered: nothing else can be clicked
/// until it's done, and it says what's happening. The hub's sidebar stays usable.
/// The overlay of the running step, shown with `hub.app.cover`. Its look is inline, so it never
/// shows half-styled. The same one stays for the whole step: repaints only change its text, so
/// it doesn't flash.
let overlay: { el: HTMLElement; spinner: HTMLElement; bar: HTMLElement; fill: HTMLElement; title: HTMLElement; note: HTMLElement } | null = null;

/// Steps that send to or get from the server. Their overlay shows a progress bar that moves with
/// Git's own progress. No step shows Git's commands or output; a failed one says why in the toast.
const TRANSFERS = new Set(["push", "pull"]);

/// Steps that replay the branch's commits one by one. Their overlay shows a bar that moves with
/// each commit Git replays.
const REPLAYS = new Set(["reorder", "squash", "reword", "drop"]);

/// How far a replay is, 0 to 1, by Git's "Rebasing (3/7)", or null before the first commit.
function replayProgress(lines: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /Rebasing \((\d+)\/(\d+)\)/.exec(lines[i]);
    if (m && Number(m[2]) > 0) return Math.min(Number(m[1]) / Number(m[2]), 1);
  }
  return null;
}

/// How far a push is by Git's own progress lines, 0 to 1, or null before the first one. Git LFS
/// uploads the big files first; then Git counts, compresses and writes the commits.
function transferProgress(lines: string[]): number | null {
  let big = false;
  let best: number | null = null;
  for (const line of lines) {
    const m = /^(Uploading LFS objects|Counting objects|Compressing objects|Writing objects):\s+(\d{1,3})%/.exec(line.trim());
    if (!m) continue;
    const pct = Math.min(Number(m[2]), 100) / 100;
    let at: number;
    if (m[1] === "Uploading LFS objects") {
      big = true;
      at = pct * 0.8;
    } else {
      const [from, to] = m[1] === "Counting objects" ? [0, 0.1] : m[1] === "Compressing objects" ? [0.1, 0.2] : [0.2, 1];
      const start = big ? 0.8 : 0;
      at = start + (1 - start) * (from + (to - from) * pct);
    }
    best = Math.max(best ?? 0, at);
  }
  return best;
}

function removeOverlay() {
  if (!overlay) return;
  hub().app.cover(null);
  overlay = null;
}

const OVERLAY_STYLE =
  "display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(8,10,14,0.62);cursor:progress;box-sizing:border-box;";
const CARD_STYLE =
  "display:flex;flex-direction:column;align-items:center;gap:8px;max-width:420px;min-width:260px;padding:24px 28px;text-align:center;background:var(--surface-2,#1a1f28);border:1px solid var(--border-strong,#2c3341);border-radius:14px;box-shadow:0 16px 48px rgba(0,0,0,0.55);color:var(--text,#e8ebf0);";

/// Drawn with the page, which the hub draws again when a step ends.
function workingOverlay(): null {
  if (!g.working || g.working === "check") {
    removeOverlay();
    return null;
  }
  if (!overlay) {
    const title = h("strong", { style: "font-size:15px;margin-top:6px" });
    const note = h("p", { class: "muted small", style: "margin:0" });
    const spinner = h("span", { class: "spinner", style: "width:34px;height:34px;border-width:3px" });
    // The hub's progress bar; it slides while Git hasn't said how far it is.
    const fill = h("div", { style: "height:100%;background:var(--accent-line,#4c8dff);border-radius:999px;transition:width 0.2s" });
    const bar = h(
      "div",
      { class: "progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", style: "width:260px;max-width:100%;height:6px;margin:10px 0 4px;background:#232a38;border-radius:999px;overflow:hidden" },
      fill,
    );
    const el = h(
      "div",
      { class: "git-busy", role: "alertdialog", "aria-busy": "true", style: OVERLAY_STYLE },
      h(
        "div",
        { style: CARD_STYLE },
        spinner,
        bar,
        title,
        note,
        h("p", { class: "small", style: "margin:6px 0 0;color:var(--faint,#8b94a5)" }, "Don't close the hub."),
      ),
    );
    // The hub puts it back on each repaint, which would start the fade-in over.
    el.addEventListener("animationend", () => el.classList.add("shown"), { once: true });
    overlay = { el, spinner, bar, fill, title, note };
    hub().app.cover(el);
  }
  const [title, note] = STEP_TEXT[g.working!] ?? ["Working"];
  const transfer = TRANSFERS.has(g.working!);
  const counted = transfer || REPLAYS.has(g.working!);
  overlay.spinner.style.display = counted ? "none" : "";
  overlay.bar.style.display = counted ? "" : "none";
  if (counted) {
    const done = transfer ? transferProgress(g.log) : replayProgress(g.log);
    const pct = done === null ? null : Math.round(done * 100);
    overlay.bar.classList.toggle("indeterminate", pct === null);
    overlay.fill.style.width = pct === null ? "" : `${pct}%`;
    if (pct === null) overlay.bar.removeAttribute("aria-valuenow");
    else overlay.bar.setAttribute("aria-valuenow", String(pct));
  }
  overlay.el.setAttribute("aria-label", title);
  overlay.title.textContent = `${title}...`;
  overlay.note.textContent = note ?? "";
  overlay.note.hidden = !note;
  return null;
}

/// After a step that failed: why, and its details to copy, until the next step. Nothing after one
/// that worked: the toast already said so.
function stepOutput() {
  if (!g.failed || g.working) return null;
  const at = g.failed.indexOf("\u001f");
  const message = (at < 0 ? g.failed : g.failed.slice(0, at)).replace(/\n\n+/g, " ");
  const details = at < 0 ? "" : g.failed.slice(at + 1);
  const copy = (e: Event) => {
    const b = e.currentTarget as HTMLButtonElement;
    navigator.clipboard.writeText(`${message}\n\n${details}`).then(
      () => (b.textContent = "Copied"),
      () => (b.textContent = "Couldn't copy"),
    );
  };
  return h(
    "div",
    { class: "banner error step-failed" },
    h("div", { class: "grow" }, h("strong", {}, "The last step didn't work. "), h("span", { class: "pre" }, message)),
    details && h("button", { class: "btn small", title: "Copies what Git printed, for a bug report or someone who can help", onclick: copy }, "Copy details"),
    h("button", { class: "icon-btn", title: "Close", "aria-label": "Close", onclick: () => ((g.failed = null), rerender()) }, icon("x", 14)),
  );
}

// People change files in Unreal while the page is open, so look again when the window comes back.
// Only after the window was really away: tooltips and menus take the focus for a moment too,
// and reloading for those makes lists jump while you scroll.
let blurredAt = 0;
window.addEventListener("blur", () => (blurredAt = Date.now()));
window.addEventListener("focus", () => {
  const away = blurredAt ? Date.now() - blurredAt : Infinity;
  blurredAt = 0;
  if (away < 1500) return;
  if (hub().app.activePage() === "git" && !g.working && stagePending === 0) loadGit();
});

/// Runs a step that changes the repo, shows what went wrong, and reloads afterwards.
async function run<T>(what: string, f: () => Promise<T>): Promise<T | undefined> {
  if (busy() || g.working) {
    toast(`${busyLabel() || "Another step"} is still running. Wait for it to finish first.`, "error");
    return undefined;
  }
  g.working = what;
  g.log = [];
  g.failed = null;
  rerender();
  try {
    // Ticks still being saved go first, so a step never sees half of them.
    await stageQueue;
    return await f();
  } catch (e) {
    g.failed = errorText(e);
    toast(g.failed, "error");
    return undefined;
  } finally {
    g.working = null;
    // The numbers on screen are from before the step until this has read them again.
    g.stale = true;
    await loadGit();
  }
}

// ---------- Rules the page shows before Git refuses ----------

const fileName = (p: string) => p.split("/").pop() ?? p;
const dirName = (p: string) => p.split("/").slice(0, -1).join("/");
const lockOf = (path: string) => g.locks.find((l) => l.path === path);
const lockedByOthers = (files: FileChange[]) => files.filter((f) => lockOf(f.path)?.mine === false);
const staged = () => g.overview?.files.filter((f) => f.staged && f.kind !== "C") ?? [];
/// A file name that wasn't valid text reaches the page changed, so it no longer names the real file.
const unreadable = (path: string) => path.includes(String.fromCharCode(0xfffd));
/// Files that can't be ticked or discarded from here.
const untickable = (f: FileChange) => f.kind === "C" || unreadable(f.path);
/// While the page shows an old overview, nothing acts on it.
const blocked = () => !!g.overview?.repoBusy || !!g.working || busy() || g.stale;
/// Unreal Editor holds the project's files open: what changes files on disk waits. Staging,
/// committing, pushing and looking around still work.
const editorOpen = () => !!g.overview?.editorRunning;
const EDITOR_LOCK = "Close Unreal Editor first";
/// Conflicted files can't be ticked or committed from here.
const conflicts = () => g.overview?.files.filter((f) => f.kind === "C") ?? [];

function commitBlocker(): { text: string; warn?: boolean } | null {
  const o = g.overview!;
  if (o.detached) return { text: "You're looking at an older version. Go back to your branch to commit.", warn: true };
  if (o.repoBusy) return { text: "Git is busy. See the message at the top.", warn: true };
  if (o.onBase) return { text: `You can't commit to ${o.baseBranch}. Make a branch first; your changes come with you.`, warn: true };
  if (conflicts().length) return { text: `${fileName(conflicts()[0].path)} is in the middle of a conflict. Finish or abort that in your Git program first.`, warn: true };
  if (staged().length === 0) return { text: "Tick the files you want to include." };
  const theirs = lockedByOthers(staged());
  if (theirs.length) return { text: `${fileName(theirs[0].path)} is locked by ${nameOf(lockOf(theirs[0].path)!.owner)}. It can't be committed while they hold the lock, so untick it or send them the unlock command.`, warn: true };
  if (!g.summary.trim()) return { text: "Write a short summary of what you changed." };
  return null;
}

// ---------- Small pieces ----------

/// A spinner that only shows when loading takes a moment.
const lateSpinner = () => h("span", { class: "late" }, h("span", { class: "spinner" }));

/// "3 weeks ago", the same way for every list, so newer is always above older.
function ago(t: number) {
  const s = Math.max(0, Date.now() / 1000 - t);
  const d = s / 86400;
  const n = (v: number) => Math.max(1, Math.floor(v));
  if (s < 60) return "just now";
  if (s < 3600) return `${plural(n(s / 60), "minute")} ago`;
  if (s < 86400) return `${plural(n(s / 3600), "hour")} ago`;
  if (d < 2) return "yesterday";
  if (d < 7) return `${Math.floor(d)} days ago`;
  if (d < 30) return `${plural(n(d / 7), "week")} ago`;
  if (d < 365) return `${plural(n(d / 30.44), "month")} ago`;
  return `${plural(n(d / 365.25), "year")} ago`;
}

const dateText = (t: number) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/// The full dates, for hovering. A rebase moves a commit's date, so the first one shows too.
function datesTitle(c: LogEntry) {
  const written = Math.abs(c.time - c.authored) > 3600 ? `\nWritten ${dateText(c.authored)}` : "";
  return `Committed ${dateText(c.time)}${written}`;
}

/// Shows the hub's right-click menu. Hubs before 0.2 have none; theirs shows instead.
function menu(e: MouseEvent, entries: MenuEntry[]) {
  hub().ui.contextMenu(e, entries);
}

function copy(text: string, what: string) {
  navigator.clipboard.writeText(text).then(
    () => toast(`Copied the ${what}.`),
    (e) => toast(errorText(e), "error"),
  );
}

/// A file that's still there can be shown in the file manager.
function fileEntries(path: string, opts: { history?: boolean } = {}): MenuEntry[] {
  return [
    opts.history !== false && { label: "File history", onClick: () => openFileHistory(path) },
    { label: SHOW_IN_FOLDER, onClick: () => revealFile(path) },
    { label: "Copy path", onClick: () => copy(path, "path") },
  ].filter(Boolean) as MenuEntry[];
}

const KIND_LABEL: Record<string, string> = { M: "Changed", A: "Added", U: "New", D: "Deleted", R: "Renamed", C: "Conflict" };

function kindBadge(kind: string) {
  return h("span", { class: `st ${kind}`, title: KIND_LABEL[kind] ?? kind }, kind === "U" ? "+" : kind);
}

function nameCell(path: string) {
  return h("span", { class: "file-name" }, h("span", { class: "n" }, fileName(path)), h("span", { class: "d" }, dirName(path)));
}

/// The lock on a file's row. Yours is just the icon, which leaves the name more room; someone
/// else's says who, since that's what you need to know. With `changed`, a file nobody has locked
/// gets a mark that locks it.
function lockBadge(path: string, changed = false) {
  const l = lockOf(path);
  if (!l) {
    if (!changed || g.locksError || !unlockedChanges([path]).length) return null;
    return h(
      "button",
      {
        class: "lock unlocked clickable",
        title: "Nobody has this file locked, so someone else could change it too and one of you would lose work. Click to lock it.",
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          lockFiles([path]);
        },
      },
      icon("git-unlock", 12),
      h("span", { class: "on-hover" }, "Lock it"),
    );
  }
  return h(
    "span",
    {
      class: `lock ${l.mine ? "mine icon-only" : "theirs"} clickable`,
      title: `${l.mine ? "You have this file locked" : `Locked by ${nameOf(l.owner)}`}. Click to see it in Locks.`,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        showLocks([path]);
      },
    },
    icon("lock", 12),
    !l.mine && nameOf(l.owner),
  );
}

// ---------- Lock alerts: the header's chips ----------

/// Which chip's popup is open.
let lockPop: "theirs" | "unlocked" | null = null;
const closeLockPop = () => {
  if (!lockPop) return;
  lockPop = null;
  rerender();
};
// A click anywhere else, or Esc, closes it.
document.addEventListener("pointerdown", (e) => lockPop && !(e.target as Element).closest?.(".lock-alert-wrap") && closeLockPop(), true);
document.addEventListener("keydown", (e) => e.key === "Escape" && closeLockPop(), true);

const nFiles = (n: number) => plural(n, "file");

/// Red, a closed lock and how many: files you changed that someone else has locked, which can't
/// be committed. Amber, an open lock: files you changed that nobody has, a reminder to lock them.
/// Each opens a popup with the files and what you can do.
function lockAlerts(o: GitOverview): HTMLElement[] {
  if (o.repoBusy) return [];
  const theirs = lockedByOthers(o.files).map((f) => lockOf(f.path)!);
  const unlocked = o.onBase ? [] : unlockedChanges(o.files.filter((f) => f.kind !== "D" && f.kind !== "C").map((f) => f.path));
  if (lockPop === "theirs" && !theirs.length) lockPop = null;
  if (lockPop === "unlocked" && !unlocked.length) lockPop = null;
  const out: HTMLElement[] = [];
  const done = (fn: () => void) => () => {
    lockPop = null;
    fn();
    rerender();
  };
  if (theirs.length) {
    const n = theirs.length;
    out.push(
      lockAlert(
        "theirs",
        h("span", {}, icon("lock", 14), String(n)),
        `${nFiles(n)} you changed ${n === 1 ? "is" : "are"} locked by someone else, so you can't commit ${n === 1 ? "it" : "them"}.`,
        `${nFiles(n)} you changed ${n === 1 ? "is" : "are"} locked by someone else`,
        `You can't commit ${n === 1 ? "it" : "them"} while they hold the lock. Leave ${n === 1 ? "it" : "them"} unticked, discard your changes, or ask them to unlock.`,
        theirs.map((l) => ({ path: l.path, owner: nameOf(l.owner) })),
        [
          h("button", { class: "btn small", onclick: done(() => showLocks(theirs.map((l) => l.path))) }, icon("lock", 14), "Show in Locks"),
          h("button", { class: "btn small primary", onclick: done(() => copyUnlockCommands(theirs)) }, icon("copy", 14), new Set(theirs.map((l) => l.owner)).size === 1 ? "Copy unlock command" : "Copy unlock commands"),
        ],
      ),
    );
  }
  if (unlocked.length) {
    const n = unlocked.length;
    out.push(
      lockAlert(
        "unlocked",
        icon("git-unlock", 14),
        `${nFiles(n)} you changed ${n === 1 ? "isn't" : "aren't"} locked. Lock ${n === 1 ? "it" : "them"} so nobody else changes ${n === 1 ? "it" : "them"} meanwhile.`,
        `${nFiles(n)} you changed ${n === 1 ? "isn't" : "aren't"} locked`,
        `Nobody holds a lock, so someone else could change ${n === 1 ? "it" : "them"} too and one of you would lose work.`,
        unlocked.map((path) => ({ path })),
        [
          h("button", { class: "btn small", onclick: done(() => showLocks(unlocked)) }, icon("lock", 14), "Show in Locks"),
          h("button", { class: "btn small primary", disabled: blocked(), onclick: done(() => lockFiles(unlocked)) }, icon("lock", 14), n === 1 ? "Lock it" : `Lock ${n}`),
        ],
      ),
    );
  }
  return out;
}

function lockAlert(key: "theirs" | "unlocked", face: Node, title: string, heading: string, text: string, list: { path: string; owner?: string }[], buttons: HTMLElement[]) {
  const open = lockPop === key;
  return h(
    "span",
    { class: "lock-alert-wrap" },
    h(
      "button",
      {
        class: `lock-alert ${key} ${open ? "on" : ""}`,
        title,
        "aria-expanded": open ? "true" : "false",
        onclick: () => {
          lockPop = open ? null : key;
          rerender();
        },
      },
      face,
    ),
    open &&
      h(
        "div",
        { class: `lock-pop ${key}`, role: "dialog", "aria-label": heading },
        h("div", { class: "lock-pop-head" }, h("span", { class: "lock-pop-icon" }, icon(key === "theirs" ? "lock" : "git-unlock", 14)), h("div", {}, h("strong", {}, heading), h("p", {}, text))),
        h(
          "ul",
          { "data-keep-scroll": `lock-pop-${key}` },
          ...list.map((f) => h("li", { title: f.path }, h("span", { class: "f" }, h("span", { class: "n" }, fileName(f.path)), h("span", { class: "d" }, dirName(f.path))), f.owner && h("span", { class: "who" }, f.owner))),
        ),
        h("div", { class: "lock-pop-foot" }, ...buttons),
      ),
  );
}

/// Built diffs by scroll key: re-renders reuse the same rows instead of rebuilding thousands.
const builtDiffs = new Map<string, { diff: Diff; el: HTMLElement }>();

function diffView(d: Diff, key: string) {
  const built = builtDiffs.get(key);
  if (built?.diff === d) return built.el;
  const el = buildDiff(d, key);
  builtDiffs.set(key, { diff: d, el });
  return el;
}

function buildDiff(d: Diff, key: string) {
  const rows: HTMLElement[] = [];
  let oldNo = 0;
  let newNo = 0;
  const lines = d.text.split("\n");
  let shown = 0;
  for (const line of lines) {
    if (shown >= MAX_LINES) break;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      rows.push(h("div", { class: "dl hunk" }, h("span", { class: "ln" }), h("span", { class: "ln" }), h("span", { class: "tx" }, line)));
      shown++;
      continue;
    }
    if (!rows.length) continue; // headers before the first hunk
    const c = line[0];
    if (c === "+") rows.push(h("div", { class: "dl add" }, h("span", { class: "ln" }), h("span", { class: "ln" }, newNo++), h("span", { class: "tx" }, line)));
    else if (c === "-") rows.push(h("div", { class: "dl del" }, h("span", { class: "ln" }, oldNo++), h("span", { class: "ln" }), h("span", { class: "tx" }, line)));
    else if (c === " ") rows.push(h("div", { class: "dl" }, h("span", { class: "ln" }, oldNo++), h("span", { class: "ln" }, newNo++), h("span", { class: "tx" }, line)));
    else if (c === "\\") rows.push(h("div", { class: "dl note" }, h("span", { class: "ln" }), h("span", { class: "ln" }), h("span", { class: "tx" }, "(no line break at the end of the file)")));
    else continue;
    shown++;
  }
  const cut = d.truncated || shown >= MAX_LINES;
  if (!rows.length) return h("div", { class: "empty" }, /^similarity index 100%$/m.test(d.text) ? "Only renamed. The content is the same." : "No text changes. Only the file's mode or line endings changed.");
  return h(
    "div",
    { class: "diff-wrap", "data-keep-scroll": key },
    h("div", { class: "diff" }, ...rows),
    cut && h("p", { class: "muted small diff-cut" }, "This diff is long, so only the start is shown. Open the file in your editor to see all of it."),
  );
}

/// Shows a file in the system's file manager. Paths are relative to the top of the repository,
/// which can be above the project's folder.
function revealFile(path: string) {
  const root = g.overview?.root ?? hub().app.project()!.root;
  const full = ON_WINDOWS ? `${root}\\${path.replace(/\//g, "\\")}` : `${root}/${path}`;
  api.revealPath(full).catch((e) => toast(errorText(e), "error"));
}

/// A file's recent commits, for files looked at inside a commit, by path. Loaded when first shown.
const assetHistories = new Map<string, LogEntry[] | "loading" | "failed">();

function assetHistory(path: string): LogEntry[] | null | "failed" {
  const hit = assetHistories.get(path);
  if (hit === "loading") return null;
  if (hit) return hit;
  assetHistories.set(path, "loading");
  api.gitHistory(0, 12, "", path).then(
    (h) => {
      assetHistories.set(path, h.commits);
      loadAvatars(h.commits.map((c) => c.email)).then(() => rerender());
      rerender();
    },
    () => {
      assetHistories.set(path, "failed");
      rerender();
    },
  );
  return null;
}

/// The lock of a file as one small tag.
function lockChip(path: string, kind: string) {
  const l = lockOf(path);
  if (g.locksError) return h("span", { class: "chip", title: "Press Check to try again." }, icon("alert", 12), "Couldn't check locks");
  if (!l) return h("span", { class: "chip", title: kind === "U" ? "New files don't need a lock until they're on the server." : "Nobody has this file locked." }, icon("lock", 12), "Not locked");
  if (l.mine) return h("span", { class: "lock mine", title: "You have this file locked, so nobody else can push changes to it." }, icon("lock", 12), "Locked by you");
  return h("span", { class: "lock theirs", title: `Locked by ${l.owner}. You can't commit your changes to this file while they hold the lock.` }, icon("alert", 12), `Locked by ${l.owner}`);
}

/// A file Git can't show as text, like a map or an asset: one row about the file, then its
/// recent commits filling the space. `history`: the changed file's recent commits (Changes tab);
/// null in a commit, where they're loaded here and `commit` is marked among them.
function assetView(path: string, kind: string, history: Commit[] | null, commit?: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const label = ext === "umap" ? "Map" : ext === "uasset" ? "Unreal asset" : "Binary file";
  const rows: { hash: string; author: string; email: string; subject: string; when: string; title?: string; here: boolean }[] = [];
  let state: "loading" | "failed" | "ok" = "ok";
  if (history) for (const c of history) rows.push({ hash: c.hash, author: c.author, email: c.email, subject: c.subject, when: c.when, here: false });
  else if (kind !== "U") {
    const loaded = assetHistory(path);
    if (loaded === null) state = "loading";
    else if (loaded === "failed") state = "failed";
    else for (const c of loaded) rows.push({ hash: c.full, author: c.author, email: c.email, subject: c.subject, when: ago(c.time), title: datesTitle(c), here: !!commit && c.full === commit });
  }
  return h(
    "div",
    { class: "asset compact", "data-keep-scroll": "asset" },
    h(
      "div",
      { class: "asset-strip" },
      h("span", { class: "asset-icon" }, icon(ext === "umap" ? "map" : "image", 20)),
      h(
        "div",
        { class: "col grow min0" },
        h("strong", { class: "ellipsis", title: path }, fileName(path)),
        h("span", { class: "muted small" }, `${label} · ${(KIND_LABEL[kind] ?? kind).toLowerCase()} · no text to compare, open it in Unreal to see what changed`),
      ),
      // In the Changes tab the header above shows the lock already.
      history === null && lockChip(path, kind),
      h("button", { class: "btn small", onclick: () => revealFile(path) }, icon("folder", 14), SHOW_IN_FOLDER),
    ),
    h(
      "div",
      { class: "asset-history" },
      h(
        "div",
        { class: "row between" },
        h("h2", {}, "Recent changes to this file"),
        kind !== "U" && h("button", { class: "btn small", onclick: () => openFileHistory(path) }, icon("git-history", 14), "Full history"),
      ),
      state === "loading"
        ? h("div", { class: "empty" }, lateSpinner())
        : state === "failed"
          ? h("p", { class: "muted small" }, "Couldn't read this file's history.")
          : rows.length
            ? h(
                "div",
                { class: "col" },
                ...rows.map((c) =>
                  h(
                    "div",
                    {
                      class: `mini-row clickable ${c.here ? "here" : ""}`,
                      title: "Show this commit",
                      onclick: () => openFileHistory(path, c.hash),
                      oncontextmenu: (e: MouseEvent) =>
                        menu(e, [
                          { label: "Show this commit", onClick: () => openFileHistory(path, c.hash) },
                          { label: editorOpen() ? `Check out this commit (close Unreal Editor first)` : "Check out this commit...", disabled: blocked() || editorOpen(), onClick: () => checkoutCommit(c.hash, c.subject) },
                          ...githubEntry(c.hash),
                          "separator",
                          { label: "Copy hash", onClick: () => copy(c.hash, "hash") },
                        ]),
                    },
                    avatar(c.author, c.email),
                    h("span", { class: "grow min0 ellipsis" }, c.subject, c.here && h("span", { class: "here-tag" }, "this commit")),
                    h("span", { class: "muted small nowrap", title: c.title }, `${c.author} · ${c.when}`),
                  ),
                ),
              )
            : h("p", { class: "muted small" }, kind === "U" ? "New file, no history yet." : "No earlier commits found."),
    ),
  );
}

// ---------- Header ----------

function head(o: GitOverview) {
  const spin = (k: string) => g.working === k && h("span", { class: "spinner small" });
  // Update gets two things: commits the server has on this branch (a teammate's, or yours from
  // another computer), and the new changes on the base branch.
  // After a rebase outside this page, the other version's commits aren't all new ones.
  const v = o.interrupted ? null : o.version;
  const newVersion = v?.newer === "server";
  const rebasedHere = v?.newer === "here";
  const theirs = o.interrupted ? 0 : v ? v.serverOnly.length : o.serverOnly;
  const mergeOnly = o.strategy !== "rebase" && !o.fastForward ? "This project updates by merging. Update from the Launch page." : null;
  // With a new version to get, what's new on the base branch comes after it.
  const incoming = newVersion ? 0 : o.incoming;
  const news = theirs + (newVersion ? 1 : 0) + (mergeOnly ? 0 : incoming);
  const pullBlock = o.repoBusy ?? (o.detached ? "You're looking at an older version. Go back to your branch first." : null) ?? (o.editorRunning ? "Unreal Editor is open. Close it before you update." : news ? null : o.incoming ? mergeOnly : null);
  const pullTitle = newVersion ? `Get the new version of ${o.branch}` : theirs ? `Get ${plural(theirs, "commit")} the server has on ${o.branch}${o.incoming && !mergeOnly ? `, and the new changes from ${o.baseBranch}` : ""}` : o.incoming ? `Get the new changes from ${o.baseBranch}` : `Up to date with ${o.baseBranch}`;
  const canPush = !o.onBase && o.pushPolicy !== "never" && !o.detached;
  return h(
    "header",
    { class: "git-head" },
    h(
      "div",
      { class: "row wrap head-main" },
      // Just the page's name: the hub's title bar has the branch, and the Update button says what's
      // new. An older version checked out has no branch to show there, so it's said here.
      h("h1", {}, "Git"),
      o.detached && h("span", { class: "muted small", title: "An older version is checked out" }, `${o.detached.hash} (older version)`),
      // The tabs share the row, so the files start right under it.
      tabs(),
      g.locksError && h("span", { class: "muted small", title: g.locksError }, "Couldn't check file locks"),
      // Hubs that show the editor in their title bar don't need it said here too.
      o.editorRunning &&
        !hubShowsEditor() &&
        h("span", { class: "editor-lock", title: "Unreal Editor has the project's files open. Staging, committing, pushing and looking around work; whatever changes files on disk is locked until you close it." }, icon("lock", 14), "Unreal Editor is open"),
    ),
    h(
      "div",
      { class: "actions" },
      ...lockAlerts(o),
      // Hubs with a Refresh in their title bar look for this page too (lookForChangesGit).
      !hubRefreshes() && h("button", { class: "btn", title: "Check the server for new changes and file locks", disabled: blocked(), onclick: check }, spin("check") || icon("refresh", 16), "Refresh"),
      h(
        "button",
        { class: `btn ${news && !pullBlock && !(rebasedHere && !theirs) ? "primary" : ""}`, disabled: blocked() || !news || !!pullBlock, title: pullBlock ?? pullTitle, onclick: update },
        spin("pull") || spin("restore") || icon("download", 16),
        newVersion || theirs || incoming ? "Update" : "Up to date",
        theirs + incoming > 0 && h("span", { class: "count" }, theirs + incoming),
      ),
      canPush &&
        h(
          "button",
          {
            class: `btn ${!newVersion && o.ahead && !theirs && (!o.incoming || rebasedHere) ? "primary" : ""}`,
            disabled: blocked() || newVersion || (o.onServer && !o.ahead),
            title: newVersion ? "Get the new version from the server first" : !o.onServer ? "Put this branch on the server for the first time" : o.ahead ? `Send ${plural(o.ahead, "commit")} to the server` : "Nothing to push",
            onclick: push,
          },
          spin("push") || icon("upload", 16),
          !o.onServer ? "Publish branch" : o.replacesOnServer || rebasedHere ? "Push and replace" : "Push",
          (newVersion ? v.hereOnly.length : o.ahead) > 0 && h("span", { class: "count" }, newVersion ? v.hereOnly.length : o.ahead),
        ),
      prHeaderButton(o),
    ),
  );
}

/// Banners that list files stay one line high until opened, however many files there are.
const openLists = new Set<string>();

function fileListBanner(key: string, tone: "warn" | "error", title: string, text: string, files: { path: string; note?: string }[], extra = "", actions: Node | null = null) {
  return h(
    "details",
    {
      class: `banner ${tone} file-list-banner ${extra}`,
      open: openLists.has(key),
      ontoggle: (e: Event) => ((e.currentTarget as HTMLDetailsElement).open ? openLists.add(key) : openLists.delete(key)),
    },
    h("summary", {}, icon("alert", 16), h("strong", { class: "grow min0" }, title), h("span", { class: "muted small nowrap" }, files.length === 1 ? "Show" : `Show ${files.length}`), icon("chevronDown", 14, "chev")),
    h("p", { class: "muted small" }, text),
    actions,
    h(
      "ul",
      { class: "banner-files", "data-keep-scroll": `banner-${key}` },
      ...files.map((f) => h("li", { title: f.path }, h("span", { class: "mono ellipsis grow min0" }, f.path), f.note && h("span", { class: "muted small nowrap" }, f.note))),
    ),
  );
}

function banners(o: GitOverview) {
  const out: (HTMLElement | false)[] = [];
  if (o.detached) {
    const d = o.detached;
    out.push(
      h(
        "div",
        { class: "banner warn detached-banner" },
        icon("git-history", 18),
        h(
          "div",
          { class: "col gap-xs grow min0" },
          h("strong", {}, `You're looking at an older version: "${d.subject}"`),
          h("p", {}, "The files on disk are as they were in commit ", h("span", { class: "mono" }, d.hash), ". Nothing can be committed or pushed here."),
        ),
        d.backTo
          ? h("button", { class: "btn primary", disabled: blocked() || o.editorRunning, title: o.editorRunning ? "Close Unreal Editor first" : "", onclick: leaveDetached }, icon("branch", 16), `Back to ${d.backTo}`)
          : h("span", { class: "muted small" }, "Pick a branch in the branch menu to go back."),
      ),
    );
  }
  if (o.interrupted) {
    const what = o.interrupted.label.replace(/^Before /, "");
    out.push(
      h(
        "div",
        { class: "banner error nowrap-banner" },
        icon("alert", 18),
        h(
          "div",
          { class: "col gap-xs grow min0" },
          h("strong", {}, o.interrupted.foreign ? "A rebase another Git program started didn't finish" : `A change to the history didn't finish: ${what}${o.interrupted.branch !== o.branch ? ` (on ${o.interrupted.branch})` : ""}`),
          h(
            "p",
            { class: "muted" },
            o.interrupted.foreign
              ? `Your branch ${o.interrupted.branch} is half-changed. Finish the rebase in that program, or go back to how the branch was before it started.`
              : o.interrupted.midRebase
                ? "The hub or the computer stopped in the middle of it, so your branch is half-changed. Go back to how it was right before."
                : "The hub or the computer stopped in the middle of it, so your branch may be half-changed. Go back to how it was right before, or keep it as it is now.",
          ),
        ),
        !o.interrupted.midRebase && h("button", { class: "btn small", disabled: !!g.working, onclick: () => resolveInterrupted(false) }, "Keep as it is"),
        h("button", { class: "btn small primary", disabled: !!g.working || o.editorRunning, title: o.editorRunning ? "Close Unreal Editor first" : "", onclick: () => resolveInterrupted(true) }, "Go back"),
      ),
    );
  }
  if (o.landed > 0 && !o.interrupted)
    out.push(
      h(
        "div",
        { class: "banner info" },
        h(
          "div",
          { class: "col gap-xs grow min0" },
          h("strong", {}, `${o.landed} of your commits ${o.landed === 1 ? "is" : "are"} on ${o.baseBranch} already`),
          h(
            "p",
            {},
            `A pull request brought ${o.landed === 1 ? "its changes" : "their changes"} into ${o.baseBranch} with new hashes (GitHub's "Rebase and merge" and "Squash and merge" do that), so your branch still has the old ${o.landed === 1 ? "one" : "ones"}. Update to drop ${o.landed === 1 ? "it" : "them"}: your other commits are put on top of the newest ${o.baseBranch}.`,
          ),
        ),
        h("button", { class: "btn small primary", disabled: blocked() || !o.incoming, onclick: pullDialog }, icon("download", 14), "Update"),
      ),
    );
  // A note, not a warning: Update in the header gets them.
  if (o.version && !o.interrupted) out.push(versionBanner(o, o.version));
  else if (o.serverOnly > 0 && !o.interrupted)
    out.push(h("div", { class: "banner note" }, h("strong", {}, `The server has ${plural(o.serverOnly, "commit")} on ${o.branch} that ${o.serverOnly === 1 ? "isn't" : "aren't"} here.`), h("span", { class: "muted" }, "Update gets them.")));
  if (o.replacesOnServer && !o.interrupted)
    out.push(
      h(
        "div",
        { class: "banner warn" },
        h(
          "div",
          { class: "col gap-xs grow min0" },
          h("strong", {}, "You changed commits that are already on the server"),
          h("p", {}, `The server still has the old versions. Push replaces them with yours. The hub refuses if a teammate pushed to ${o.branch} in the meantime, so nobody's work is lost.`),
        ),
        h("button", { class: "btn small primary", disabled: blocked(), onclick: push }, icon("upload", 14), "Push and replace"),
      ),
    );
  if (o.repoBusy && !o.interrupted?.midRebase) {
    const lockFile = o.repoBusy.includes("index.lock");
    out.push(
      h(
        "div",
        { class: "banner error nowrap-banner" },
        icon("alert", 18),
        h(
          "div",
          { class: "col gap-s grow min0" },
          h("strong", {}, "Git is busy"),
          h("p", { class: "pre muted" }, o.repoBusy),
          h(
            "div",
            { class: "actions" },
            h("button", { class: "btn small", onclick: () => loadGit() }, icon("refresh", 14), "Try again"),
            lockFile && h("button", { class: "btn small", onclick: removeIndexLock }, icon("trash", 14), "Remove lock file..."),
          ),
        ),
      ),
    );
  }
  // Files you changed that someone else has locked, or that nobody has, are told by the chips in
  // the header (lockAlerts), on the files' rows and in the commit box: not as banners here.
  return out;
}

function tabs() {
  const o = g.overview!;
  const t = (key: Tab, label: string, n?: number) =>
    h(
      "button",
      {
        class: `seg ${g.tab === key ? "on" : ""}`,
        role: "tab",
        "aria-selected": g.tab === key ? "true" : "false",
        onclick: () => {
          g.tab = key;
          if (key === "history") loadHistory();
          if (key === "stashes") loadStashes();
          if (key === "prs") loadPrs();
          if (key === "locks") loadLockData();
          rerender();
        },
      },
      label,
      n ? h("span", { class: "count" }, n) : null,
    );
  return h("div", { class: "segmented", role: "tablist" }, t("changes", "Changes", o.files.length), t("history", "History"), t("stashes", "Stashes", g.stashTotal), t("locks", "Locks", lockBadgeCount()), prsAvailable() && t("prs", "Pull requests", prCount()));
}

// ---------- Changes ----------

function discardTitle(f: FileChange) {
  if (f.submodule) return "This is a submodule. Discard the changes inside it from its own folder.";
  if (unreadable(f.path)) return "This file's name can't be read here. Use another Git program for it.";
  return "Discard changes...";
}

/// A checkbox with room around it, so a click near it counts too. With `onShift`, Shift+click
/// ticks a range instead of just this one.
function tick(box: HTMLElement, title?: string, onShift?: () => void) {
  return h(
    "label",
    {
      class: "tick",
      title,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        if (e.shiftKey && onShift && !(box as HTMLInputElement).disabled) {
          // Cancels the plain toggle, whether the box or the space around it was clicked.
          e.preventDefault();
          onShift();
        }
      },
    },
    box,
  );
}

/// The files in the order they're shown, for Shift+click ranges.
let shownFiles: string[] = [];

/// Ticks or unticks every file from the last ticked one to `path`, like `path` itself would be.
function tickRange(f: FileChange, on: boolean) {
  const from = g.lastTick ? shownFiles.indexOf(g.lastTick) : -1;
  const to = shownFiles.indexOf(f.path);
  g.lastTick = f.path;
  if (from < 0 || to < 0) return setStaged([f.path], on);
  const range = shownFiles.slice(Math.min(from, to), Math.max(from, to) + 1);
  const files = g.overview?.files.filter((x) => range.includes(x.path) && !untickable(x)).map((x) => x.path) ?? [];
  setStaged(files, on);
}

/// What changed in a file, in words.
function changeWords(f: FileChange) {
  if (f.kind === "R" && f.origPath) return `Renamed from ${f.origPath}`;
  return KIND_LABEL[f.kind] ?? f.kind;
}

/// The checkbox, menu and clicks of a changed file, the same in the list and the tree.
function fileParts(f: FileChange) {
  const mixed = f.staged && f.unstaged && f.kind !== "U";
  const box = h("input", {
    type: "checkbox",
    checked: f.staged,
    disabled: blocked() || untickable(f),
    "aria-label": `Include ${fileName(f.path)} in the commit`,
    // A half-ticked file (part of it changed again after ticking) gets ticked fully.
    onchange: (e: Event) => {
      g.lastTick = f.path;
      setStaged([f.path], mixed || (e.target as HTMLInputElement).checked);
    },
  });
  if (mixed) queueMicrotask(() => ((box as HTMLInputElement).indeterminate = true));
  const isNew = f.kind === "U" || (f.kind === "A" && !f.origPath);
  const props = {
    onmouseenter: () => prefetchDiff(f),
    onclick: (e: MouseEvent) => pickFile(e, f.path),
    oncontextmenu: (e: MouseEvent) =>
      picks().length > 1 && picks().some((p) => p.path === f.path)
        ? menu(e, picksMenu())
        : menu(e, [
        { label: f.staged && !mixed ? "Leave out of the commit" : "Include in the commit", disabled: blocked() || untickable(f), onClick: () => setStaged([f.path], !f.staged || mixed) },
        "separator",
        ...lockEntries(f.path),
        "separator",
        ...fileEntries(f.path, { history: f.kind !== "U" }),
        "separator",
        { label: isNew ? "Delete..." : "Discard changes...", danger: true, disabled: blocked() || editorOpen() || untickable(f) || f.submodule, onClick: () => discard(f) },
      ]),
  };
  const checkbox = tick(box, unreadable(f.path) ? "This file's name can't be read here. Use another Git program for it." : undefined, () => tickRange(f, !(f.staged && !mixed)));
  const trash = h(
    "span",
    { class: "row-actions" },
    h(
      "button",
      {
        class: "icon-btn",
        title: editorOpen() ? EDITOR_LOCK : discardTitle(f),
        "aria-label": `Discard changes to ${fileName(f.path)}`,
        disabled: blocked() || editorOpen() || untickable(f) || f.submodule,
        onclick: (e: Event) => {
          e.stopPropagation();
          discard(f);
        },
      },
      icon("trash", 15),
    ),
  );
  return { props, checkbox, trash };
}

function fileRow(f: FileChange) {
  const { props, checkbox, trash } = fileParts(f);
  return h("div", { class: `file-row ${isPicked(f.path) ? "on" : ""}`, ...props }, checkbox, kindBadge(f.kind), nameCell(f.path), lockBadge(f.path, f.kind !== "D" && f.kind !== "C"), trash);
}

/// A file in the tree: one line, its checkbox in the column at the left, the rest indented.
function treeFileRow(f: FileChange, depth: number) {
  const { props, checkbox, trash } = fileParts(f);
  return h(
    "div",
    { class: `tree-row ${isPicked(f.path) ? "on" : ""}`, title: `${f.path} · ${changeWords(f)}`, ...props },
    checkbox,
    h("span", { class: "tree-indent", style: `width: ${depth * TREE_INDENT}px` }),
    h("span", { class: "tree-chev" }),
    kindBadge(f.kind),
    h("span", { class: "tree-name" }, fileName(f.path)),
    lockBadge(f.path, f.kind !== "D" && f.kind !== "C"),
    trash,
  );
}

// ---------- The tree ----------

const TREE_INDENT = 16;

interface Dir {
  /// What the row shows: one folder, or several joined when nothing else is in between.
  name: string;
  /// The full folder path, which is also how it's remembered as closed.
  path: string;
  dirs: Map<string, Dir>;
  files: FileChange[];
}

/// The changed files as folders. A folder holding only one folder shows as one row with it
/// ("Source/MarmortalBlueprintFormat"), so deep paths don't take a click per level.
function buildTree(files: FileChange[]): Dir {
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    let node = root;
    const parts = f.path.split("/");
    parts.slice(0, -1).forEach((part, i) => {
      let next = node.dirs.get(part);
      if (!next) {
        next = { name: part, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    });
    node.files.push(f);
  }
  const join = (n: Dir) => {
    for (const [key, d] of n.dirs) {
      let c = d;
      while (c.files.length === 0 && c.dirs.size === 1) {
        const only: Dir = c.dirs.values().next().value!;
        c = { ...only, name: `${c.name}/${only.name}` };
      }
      join(c);
      n.dirs.set(key, c);
    }
  };
  join(root);
  return root;
}

const filesIn = (d: Dir): FileChange[] => [...d.files, ...[...d.dirs.values()].flatMap(filesIn)];
const filesUnder = (path: string) => g.overview?.files.filter((f) => f.path.startsWith(`${path}/`)) ?? [];

function tickState(files: FileChange[]) {
  const can = files.filter((f) => !untickable(f));
  const on = can.filter((f) => f.staged).length;
  const all = can.length > 0 && can.every((f) => f.staged && !f.unstaged);
  return { can, on, all, some: on > 0 && !all };
}

function toggleDir(path: string) {
  if (g.closedDirs.has(path)) g.closedDirs.delete(path);
  else g.closedDirs.add(path);
  rerender();
}

function folderRow(d: Dir, depth: number) {
  const files = filesIn(d);
  const st = tickState(files);
  const open = !g.closedDirs.has(d.path);
  const box = h("input", {
    type: "checkbox",
    checked: st.all,
    disabled: blocked() || st.can.length === 0,
    "aria-label": `Include everything in ${d.name}`,
    onchange: () => setStaged(st.can.map((f) => f.path), !st.all),
  });
  if (st.some) queueMicrotask(() => ((box as HTMLInputElement).indeterminate = true));
  return h(
    "div",
    {
      class: `tree-row dir ${g.selDir === d.path ? "on" : ""}`,
      title: d.path,
      onclick: () => {
        g.selDir = d.path;
        toggleDir(d.path);
      },
      oncontextmenu: (e: MouseEvent) => {
        g.selDir = d.path;
        rerender();
        menu(e, folderMenu(d.path));
      },
    },
    tick(box),
    h("span", { class: "tree-indent", style: `width: ${depth * TREE_INDENT}px` }),
    h(
      "button",
      {
        class: `tree-chev ${open ? "open" : ""}`,
        "aria-label": open ? `Close ${d.name}` : `Open ${d.name}`,
        "aria-expanded": open ? "true" : "false",
        onclick: (e: Event) => {
          e.stopPropagation();
          toggleDir(d.path);
        },
      },
      icon("chevronDown", 14),
    ),
    h("span", { class: "tree-name" }, d.name),
    h("span", { class: "tree-count", title: st.on ? `${st.on} of ${plural(files.length, "file")} ticked` : plural(files.length, "file") }, st.on ? `${st.on}/${files.length}` : String(files.length)),
  );
}

function folderMenu(path: string): MenuEntry[] {
  const files = filesUnder(path);
  const st = tickState(files);
  const discardable = files.filter((f) => !untickable(f) && !f.submodule);
  return [
    { label: st.all ? "Leave all out of the commit" : `Include all ${files.length} in the commit`, disabled: blocked() || !st.can.length, onClick: () => setStaged(st.can.map((f) => f.path), !st.all) },
    "separator",
    {
      label: "Open everything inside",
      onClick: () => {
        for (const d of [...g.closedDirs]) if (d === path || d.startsWith(`${path}/`)) g.closedDirs.delete(d);
        rerender();
      },
    },
    { label: SHOW_IN_FOLDER, onClick: () => revealFile(path) },
    { label: "Copy path", onClick: () => copy(path, "path") },
    "separator",
    { label: `Discard all ${discardable.length}...`, danger: true, disabled: blocked() || editorOpen() || !discardable.length, onClick: () => discardMany(discardable, path) },
  ];
}

function treeRows(node: Dir, depth: number, out: HTMLElement[]) {
  const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  for (const d of dirs) {
    out.push(folderRow(d, depth));
    if (!g.closedDirs.has(d.path)) treeRows(d, depth + 1, out);
  }
  const files = [...node.files].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path), undefined, { sensitivity: "base" }));
  for (const f of files) {
    shownFiles.push(f.path);
    out.push(treeFileRow(f, depth));
  }
}

/// The right side for a folder picked in the tree.
function folderPanel(path: string) {
  const files = filesUnder(path);
  const st = tickState(files);
  const kinds = Object.entries(files.reduce<Record<string, number>>((m, f) => ((m[f.kind] = (m[f.kind] ?? 0) + 1), m), {}))
    .map(([k, n]) => `${n} ${(KIND_LABEL[k] ?? k).toLowerCase()}`)
    .join(" · ");
  const discardable = files.filter((f) => !untickable(f) && !f.submodule);
  return h(
    "section",
    { class: "pane", "aria-label": "Folder" },
    h("div", { class: "pane-head" }, h("span", { class: "folder-icon" }, icon("folder", 16)), h("span", { class: "mono ellipsis grow", title: path }, path)),
    h(
      "div",
      { class: "col gap-s pad scroll" },
      h("p", {}, `${plural(files.length, "changed file")} · ${kinds}`),
      h("p", { class: "muted small" }, `${st.on} of ${st.can.length} ticked for the next commit.`),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "btn small primary", disabled: blocked() || st.all || !st.can.length, onclick: () => setStaged(st.can.map((f) => f.path), true) }, "Include all"),
        h("button", { class: "btn small", disabled: blocked() || st.on === 0, onclick: () => setStaged(st.can.map((f) => f.path), false) }, "Leave all out"),
        h("button", { class: "btn small danger", disabled: blocked() || editorOpen() || !discardable.length, title: editorOpen() ? EDITOR_LOCK : "", onclick: () => discardMany(discardable, path) }, editorOpen() && icon("lock", 13), `Discard all ${discardable.length}...`),
      ),
      h(
        "div",
        { class: "folder-files" },
        ...files.map((f) =>
          h(
            "div",
            {
              class: "folder-file",
              onclick: () => {
                g.sel = f.path;
                g.selDir = null;
                loadSelected();
                rerender();
              },
            },
            kindBadge(f.kind),
            h("span", { class: "ellipsis" }, f.path.slice(path.length + 1)),
            lockBadge(f.path),
          ),
        ),
      ),
    ),
  );
}

function viewSwitch() {
  const b = (v: "list" | "tree", label: string) =>
    h(
      "button",
      {
        class: `seg ${changesView() === v ? "on" : ""}`,
        role: "radio",
        "aria-checked": changesView() === v ? "true" : "false",
        onclick: () => setChangesView(v),
      },
      label,
    );
  return h("div", { class: "segmented small-seg", role: "radiogroup", "aria-label": "Show changed files as" }, b("list", "List"), b("tree", "Tree"));
}

function changesView(): "list" | "tree" {
  if (!g.changesView) g.changesView = hub().storage?.get<string>("changesView") === "tree" ? "tree" : "list";
  return g.changesView;
}

function setChangesView(v: "list" | "tree") {
  g.changesView = v;
  g.selDir = null;
  hub().storage?.set("changesView", v);
  rerender();
}

function updateCommitButton() {
  const block = commitBlocker();
  const btn = document.getElementById("commit-btn") as HTMLButtonElement | null;
  const why = document.getElementById("commit-why");
  if (!btn || !why) return;
  btn.disabled = !!block || blocked();
  why.className = `why ${block?.warn ? "warn" : ""}`;
  why.textContent = block ? block.text : "Your commit stays on this computer until you push.";
}

/// Ticked files nobody has locked: said where you commit, with a button to lock them.
function commitLockNote(o: GitOverview) {
  if (o.onBase || g.locksError) return null;
  const loose = unlockedChanges(staged().filter((f) => f.kind !== "D").map((f) => f.path));
  if (!loose.length) return null;
  return h(
    "div",
    { class: "commit-lock-note", title: "Nobody holds a lock on them, so someone else could change them too and one of you would lose work." },
    icon("git-unlock", 14),
    h("span", { class: "grow min0 ellipsis" }, loose.length === 1 ? `${fileName(loose[0])} isn't locked` : `${loose.length} ticked files aren't locked`),
    h("button", { class: "btn small", disabled: blocked(), onclick: () => lockFiles(loose) }, loose.length === 1 ? "Lock it" : "Lock them"),
  );
}

function commitBox(o: GitOverview) {
  const n = staged().length;
  const block = commitBlocker();
  const off = o.onBase || !!o.repoBusy;
  return h(
    "div",
    { class: "commit-box" },
    h("input", {
      type: "text",
      placeholder: "Summary, like: Fix the save menu crash",
      "aria-label": "Commit summary",
      value: g.summary,
      maxlength: 120,
      disabled: off,
      oninput: (e: Event) => {
        g.summary = (e.target as HTMLInputElement).value;
        updateCommitButton();
      },
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.ctrlKey || !g.body) && !commitBlocker() && !blocked()) commit();
      },
    }),
    h(
      "textarea",
      {
        placeholder: "Details (optional)",
        "aria-label": "Commit details",
        disabled: off,
        oninput: (e: Event) => (g.body = (e.target as HTMLTextAreaElement).value),
      },
      g.body,
    ),
    commitLockNote(o),
    h("button", { id: "commit-btn", class: "btn primary block", disabled: !!block || blocked(), onclick: commit }, g.working === "commit" ? h("span", { class: "spinner small" }) : icon("check", 16), n ? `Commit ${plural(n, "file")} to ${o.branch}` : "Commit"),
    h("p", { id: "commit-why", class: `why ${block?.warn ? "warn" : ""}` }, block ? block.text : "Your commit stays on this computer until you push."),
  );
}

/// The file list's rows, as a list or as folders. Also notes the order they're shown in.
// ---------- Several changed files at once ----------

/// The changed files picked with Ctrl or Shift, still in the list.
const picks = (): FileChange[] => g.overview?.files.filter((f) => g.picks.includes(f.path)) ?? [];
const isPicked = (path: string) => (g.picks.length > 1 ? g.picks.includes(path) : g.sel === path && !g.selDir);

/// A plain click shows one file. Ctrl+click adds or removes files, Shift+click picks a range, so
/// several can be discarded, stashed or ticked together.
function pickFile(e: MouseEvent, path: string) {
  if (e.ctrlKey || e.metaKey) {
    const base = g.picks.length ? g.picks : g.sel ? [g.sel] : [];
    g.picks = base.includes(path) ? base.filter((p) => p !== path) : [...base, path];
    g.pickFrom = path;
  } else if (e.shiftKey && (g.pickFrom ?? g.sel)) {
    const from = shownFiles.indexOf((g.pickFrom ?? g.sel)!);
    const to = shownFiles.indexOf(path);
    if (from >= 0 && to >= 0) g.picks = shownFiles.slice(Math.min(from, to), Math.max(from, to) + 1);
    window.getSelection()?.removeAllRanges();
  } else {
    g.picks = [];
    g.pickFrom = path;
  }
  if (g.picks.length === 1) {
    g.sel = g.picks[0];
    g.picks = [];
  } else if (!g.picks.length) g.sel = path;
  g.selDir = null;
  loadSelected();
  rerender();
}

function clearPicks() {
  g.picks = [];
  rerender();
}

function picksMenu(): MenuEntry[] {
  const files = picks();
  const tickable = files.filter((f) => !untickable(f));
  const allTicked = tickable.length > 0 && tickable.every((f) => f.staged && !f.unstaged);
  const discardable = files.filter((f) => !untickable(f) && !f.submodule);
  return [
    { label: allTicked ? `Leave ${tickable.length} out of the commit` : `Include ${tickable.length} in the commit`, disabled: blocked() || !tickable.length, onClick: () => setStaged(tickable.map((f) => f.path), !allTicked) },
    { label: `Stash ${files.length}...`, disabled: blocked() || !!g.overview?.editorRunning, onClick: () => stashDialog(false, files.map((f) => f.path)) },
    { label: `Copy ${files.length} paths`, onClick: () => copy(files.map((f) => f.path).join("\n"), "paths") },
    "separator",
    { label: `Discard ${discardable.length}...`, danger: true, disabled: blocked() || editorOpen() || !discardable.length, onClick: () => discardMany(discardable) },
  ];
}

/// The right side while several changed files are picked.
function picksPanel(files: FileChange[]) {
  const tickable = files.filter((f) => !untickable(f));
  const ticked = tickable.filter((f) => f.staged).length;
  const discardable = files.filter((f) => !untickable(f) && !f.submodule);
  const kinds = Object.entries(files.reduce<Record<string, number>>((m, f) => ((m[f.kind] = (m[f.kind] ?? 0) + 1), m), {}))
    .map(([k, n]) => `${n} ${(KIND_LABEL[k] ?? k).toLowerCase()}`)
    .join(" · ");
  return h(
    "section",
    { class: "pane", "aria-label": "Picked files" },
    h("div", { class: "pane-head" }, h("strong", { class: "grow" }, `${plural(files.length, "file")} picked`), h("button", { class: "btn small", onclick: clearPicks }, "Clear")),
    h(
      "div",
      { class: "col gap-s pad scroll" },
      h("p", {}, kinds),
      h("p", { class: "muted small" }, `${ticked} of ${tickable.length} ticked for the next commit. Ctrl+click to add or remove files, Shift+click for a range.`),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "btn small primary", disabled: blocked() || !tickable.length || ticked === tickable.length, onclick: () => setStaged(tickable.map((f) => f.path), true) }, "Include all"),
        h("button", { class: "btn small", disabled: blocked() || ticked === 0, onclick: () => setStaged(tickable.map((f) => f.path), false) }, "Leave all out"),
        h("button", { class: "btn small", disabled: blocked() || !!g.overview?.editorRunning, title: g.overview?.editorRunning ? "Close Unreal Editor first" : "Put these changes aside for later", onclick: () => stashDialog(false, files.map((f) => f.path)) }, icon("box", 14), "Stash..."),
        h("button", { class: "btn small danger", disabled: blocked() || editorOpen() || !discardable.length, title: editorOpen() ? EDITOR_LOCK : "", onclick: () => discardMany(discardable) }, icon(editorOpen() ? "lock" : "trash", 14), `Discard ${discardable.length}...`),
      ),
      h(
        "div",
        { class: "folder-files" },
        ...files.map((f) =>
          h(
            "div",
            { class: "folder-file", title: f.path },
            kindBadge(f.kind),
            h("span", { class: "ellipsis grow" }, f.path),
            lockBadge(f.path),
            h("button", { class: "icon-btn tiny", title: "Leave out of the picked files", "aria-label": `Unpick ${fileName(f.path)}`, onclick: () => ((g.picks = g.picks.filter((p) => p !== f.path)), rerender()) }, icon("x", 12)),
          ),
        ),
      ),
    ),
  );
}

function rowsFor(files: FileChange[]) {
  shownFiles = [];
  if (changesView() === "list") {
    shownFiles = files.map((f) => f.path);
    return files.map((f) => fileRow(f));
  }
  const out: HTMLElement[] = [];
  treeRows(buildTree(files), 0, out);
  return out;
}

function changesTab(o: GitOverview) {
  const files = o.files;
  if (g.selDir && (changesView() !== "tree" || !files.some((f) => f.path.startsWith(`${g.selDir}/`)))) g.selDir = null;
  const sel = files.find((f) => f.path === g.sel);
  // Files that can't be ticked, like conflicts, don't count, so the box can show as fully ticked.
  const tickable = files.filter((f) => !untickable(f));
  const all = tickable.length > 0 && tickable.every((f) => f.staged && !f.unstaged);
  const some = tickable.some((f) => f.staged);
  const allBox = h("input", {
    type: "checkbox",
    checked: all,
    disabled: blocked() || tickable.length === 0,
    "aria-label": "Include all files",
    // A half-ticked box ticks everything, like a half-ticked file.
    onchange: () => setStaged(tickable.map((f) => f.path), !all),
  });
  if (some && !all) queueMicrotask(() => ((allBox as HTMLInputElement).indeterminate = true));
  const left = h(
    "section",
    { class: "pane", "aria-label": "Changed files" },
    h(
      "div",
      { class: "pane-head" },
      files.length > 0 && tick(allBox),
      h("span", { class: "strong grow" }, files.length ? plural(files.length, "changed file") : "No changes"),
      files.length > 0 && viewSwitch(),
      files.length > 0 && h("button", { class: "btn small", disabled: blocked() || o.editorRunning, title: o.editorRunning ? "Close Unreal Editor first" : "Put changes aside for later", onclick: () => stashDialog() }, icon("box", 14), "Stash..."),
    ),
    files.length
      ? h("div", { class: "scroll", "data-keep-scroll": `git-files-${changesView()}` }, ...rowsFor(files))
      : h("div", { class: "empty" }, h("div", { class: "col gap-s center" }, icon("check", 28), h("span", {}, "Nothing to commit. Everything you changed is in a commit."))),
    commitBox(o),
  );
  let body: Node | Node[];
  if (!sel) body = h("div", { class: "empty" }, files.length ? "Pick a file to see what changed. Ctrl+click or Shift+click to pick several and discard, stash or tick them together." : "When you change files, they show up here.");
  else if (g.diffError && g.diffFor === sel.path)
    body = h("div", { class: "empty" }, h("div", { class: "col gap-s center" }, h("p", { class: "pre" }, g.diffError), h("button", { class: "btn small", onclick: () => loadSelected(true) }, "Try again")));
  else if (!g.diff) body = h("div", { class: "empty" }, lateSpinner());
  else if (g.diffFor !== sel.path)
    // The last file's diff, until this one's is there.
    body = h("div", { class: "stale-wrap" }, h("div", { class: "stale" }, g.diff.binary ? h("div", { class: "empty" }) : diffView(g.diff, "git-diff")), lateSpinner());
  else if (g.diff.binary) body = assetView(sel.path, sel.kind, g.fileHistory);
  else body = diffView(g.diff, "git-diff");
  const many = picks();
  const right = many.length > 1 ? picksPanel(many) : g.selDir ? folderPanel(g.selDir) : h(
    "section",
    { class: "pane", "aria-label": "What changed" },
    sel &&
      h(
        "div",
        { class: "pane-head" },
        kindBadge(sel.kind),
        h("span", { class: "mono ellipsis grow", title: sel.origPath ? `${sel.origPath} → ${sel.path}` : sel.path }, sel.origPath ? `${sel.origPath} → ${sel.path}` : sel.path),
        lockBadge(sel.path),
        sel.kind !== "U" && h("button", { class: "btn small", title: "Every commit that changed this file", onclick: () => openFileHistory(sel.path) }, icon("git-history", 14), "History"),
        h("button", { class: "btn small", disabled: blocked() || editorOpen() || untickable(sel) || sel.submodule, title: editorOpen() ? EDITOR_LOCK : discardTitle(sel), onclick: () => discard(sel) }, icon(editorOpen() ? "lock" : "trash", 14), "Discard"),
      ),
    body,
  );
  return h("div", { class: "git-split" }, left, right);
}

// ---------- History ----------

/// Commit rows by full hash, kept between repaints: a long scrolled list isn't rebuilt on every
/// click. `rowsVersion` changes when the rows must be drawn again, like when avatars arrive.
const rows = new Map<string, { el: HTMLElement; version: number; state: string }>();
let rowsVersion = 0;

/// This branch's own commits, the ones whose history can change. None on the base branch.
const ownCommits = () => g.history?.own ?? [];
const isOwn = (hash: string) => ownCommits().includes(hash);
/// Picked commits that can change, newest first like the list.
const pickedOwn = () => ownCommits().filter((h) => g.picked.includes(h));

/// Why history steps that rewrite files can't run now, or null.
function rewriteBlock(o: GitOverview): string | null {
  if (blocked()) return "Wait for the current step to finish.";
  if (o.interrupted) return "An earlier change didn't finish. Go back or keep it first (see the bar at the top).";
  if (o.editorRunning) return "Unreal Editor is open. Close it first: this changes files on disk while Git replays your commits.";
  return null;
}

/// The commits that can be dragged into a new order: all of the branch's own commits, when
/// they're all at the top of the full list, without merges.
/// The branch's own commits that can be dragged: the loaded ones. A branch with more of its own
/// commits than the list shows can still be reordered among those; the older ones stay where
/// they are.
function reorderable(o: GitOverview): string[] {
  const hist = g.history;
  const own = ownCommits();
  if (!hist || g.query || g.fileFilter || o.onBase || own.length < 2) return [];
  const top = hist.commits.slice(0, own.length);
  if (top.length < 2 || top.some((c, i) => c.full !== own[i] || c.merge)) return [];
  return top.map((c) => c.full);
}

/// Click picks one commit, Ctrl+click adds or removes one, Shift+click picks a range. Only the
/// branch's own commits can be picked together; others are only looked at.
function pickCommit(c: LogEntry, e: MouseEvent) {
  const hist = g.history;
  if (!hist) return;
  const own = ownCommits();
  if ((e.ctrlKey || e.metaKey || e.shiftKey) && isOwn(c.full)) {
    let picked = g.picked.filter(isOwn);
    if (e.shiftKey && g.anchor && isOwn(g.anchor)) {
      const a = own.indexOf(g.anchor);
      const b = own.indexOf(c.full);
      picked = own.slice(Math.min(a, b), Math.max(a, b) + 1);
    } else {
      picked = picked.includes(c.full) ? picked.filter((x) => x !== c.full) : [...picked, c.full];
      g.anchor = c.full;
    }
    g.picked = picked;
    if (picked.length === 1) selectCommit(picked[0]);
    else rerender();
    return;
  }
  g.picked = [c.full];
  g.anchor = c.full;
  selectCommit(c.full);
  rerender();
}

function commitRow(c: LogEntry, flags: { unpushed: boolean; own: boolean; locked: boolean; landed: boolean }, drag: { can: boolean; why: string } | null) {
  const on = g.picked.includes(c.full) || (g.picked.length === 0 && c.full === g.selCommit);
  const state = `${flags.unpushed}|${flags.own}|${flags.locked}|${flags.landed}|${drag ? `${drag.can}${drag.why}` : ""}`;
  const kept = rows.get(c.full);
  if (kept && kept.version === rowsVersion && kept.state === state) {
    kept.el.classList.toggle("on", on);
    return kept.el;
  }
  const el = h(
    "div",
    {
      class: `hist-row ${on ? "on" : ""} ${flags.locked ? "locked" : ""}`,
      "data-hash": c.full,
      onmouseenter: () => fetchDetails(c.full).catch(() => {}),
      onclick: (e: MouseEvent) => pickCommit(c, e),
      oncontextmenu: (e: MouseEvent) => {
        // Right-clicking a commit outside the picked ones picks it, like in a file manager.
        if (!g.picked.includes(c.full)) {
          g.picked = [c.full];
          g.anchor = c.full;
          selectCommit(c.full);
          rerender();
        }
        menu(e, commitMenu(c));
      },
    },
    drag &&
      h(
        "span",
        {
          class: `grip ${drag.can ? "" : "off"}`,
          title: drag.why,
          "aria-label": "Drag to move",
          onpointerdown: (e: PointerEvent) => drag.can && startDrag(e),
          onclick: (e: Event) => e.stopPropagation(),
        },
        icon("git-grip", 16),
      ),
    avatar(c.author, c.email),
    h("div", { class: "col grow min0" }, h("span", { class: "ellipsis" }, c.subject), h("span", { class: "muted small ellipsis", title: datesTitle(c) }, `${c.author} · ${ago(c.time)}`)),
    commitUrl(c.full) &&
      !flags.unpushed &&
      h(
        "span",
        { class: "row-actions" },
        h(
          "button",
          {
            class: "icon-btn",
            title: "View on GitHub",
            "aria-label": "View on GitHub",
            onclick: (e: Event) => {
              e.stopPropagation();
              hub().app.openUrl(commitUrl(c.full)!).catch((err) => toast(errorText(err), "error"));
            },
          },
          icon("external", 14),
        ),
      ),
    flags.landed
      ? h("span", { class: "pill on", title: `Its changes are on ${g.overview?.baseBranch ?? "the base branch"} already, as a copy with another hash (a pull request merged with "Rebase and merge"). Update to drop this old copy from your branch.` }, `Merged into ${g.overview?.baseBranch ?? "base"}`)
      : flags.unpushed && h("span", { class: "pill changed", title: "Only on this computer. Push to share it." }, "Not pushed"),
    flags.locked && h("span", { class: "lock-mark", title: `On ${g.overview?.baseBranch ?? "the base branch"}: shared with the whole team, so it can't be changed from here.` }, icon("lock", 13)),
  );
  rows.set(c.full, { el, version: rowsVersion, state });
  return el;
}

function commitMenu(c: LogEntry): MenuEntry[] {
  const o = g.overview!;
  const copies: MenuEntry[] = [
    { label: editorOpen() ? `Check out this commit (close Unreal Editor first)` : "Check out this commit...", disabled: blocked() || editorOpen() || g.overview?.detached?.full === c.full, onClick: () => checkoutCommit(c.full, c.subject) },
    ...githubEntry(c.full),
    "separator",
    { label: "Copy hash", onClick: () => copy(c.full, "hash") },
    { label: "Copy summary", onClick: () => copy(c.subject, "summary") },
  ];
  if (!isOwn(c.full)) return copies;
  const picked = pickedOwn();
  const many = picked.length >= 2;
  const why = rewriteBlock(o);
  const undoBlock = blocked() || !!o.interrupted;
  const newest = ownCommits()[0] === c.full;
  const canPush = !o.onBase && o.pushPolicy !== "never";
  return [
    many && { label: `Squash ${picked.length} commits into one...`, disabled: !!why, onClick: () => squashDialog() },
    !many && canPush && { label: newest ? "Push..." : "Push up to here...", disabled: blocked() || !!o.interrupted, onClick: () => pushUpTo(c) },
    !many && canPush && "separator",
    !many && { label: "Edit message...", disabled: !!why, onClick: () => rewordDialog(c) },
    !many && { label: newest ? "Undo commit..." : "Undo back to here...", disabled: undoBlock, onClick: () => undoDialog(c) },
    "separator",
    ...copies,
    "separator",
    { label: many ? `Remove ${picked.length} commits...` : "Remove commit...", danger: true, disabled: !!why, onClick: () => dropDialog() },
  ].filter(Boolean) as MenuEntry[];
}

/// The bar above the list while commits are picked.
function pickBar(o: GitOverview) {
  const picked = pickedOwn();
  if (!picked.length) return null;
  const why = rewriteBlock(o);
  const one = picked.length === 1 ? g.history!.commits.find((c) => c.full === picked[0]) : undefined;
  return h(
    "div",
    { class: "pick-bar" },
    h("span", { class: "small grow" }, picked.length === 1 ? "1 commit picked" : `${picked.length} commits picked`),
    picked.length >= 2
      ? h("button", { class: "btn small primary", disabled: !!why, title: why ?? "Turn them into one commit", onclick: () => squashDialog() }, "Squash into one...")
      : one && h("button", { class: "btn small", disabled: !!why, title: why ?? "", onclick: () => rewordDialog(one) }, "Edit message..."),
    h(
      "button",
      {
        class: "btn small",
        onclick: () => {
          g.picked = [];
          rerender();
        },
      },
      "Clear",
    ),
  );
}

/// What sits between the picked commits, which moves above the combined one.
function between(picked: string[]) {
  const own = ownCommits();
  const idx = picked.map((h) => own.indexOf(h)).filter((i) => i >= 0);
  if (idx.length < 2) return [];
  return own.slice(Math.min(...idx), Math.max(...idx) + 1).filter((h) => !picked.includes(h));
}

function gapText(picked: string[]) {
  const mid = between(picked).map((h) => g.history!.commits.find((c) => c.full === h));
  if (!mid.length) return null;
  const what = mid.length === 1 && mid[0] ? `"${mid[0].subject}" sits between them. It moves` : `${mid.length} commits sit between them. They move`;
  return `${what} above the combined commit; the changes stay the same. If one of them changes the same lines, nothing happens and you get a message instead.`;
}

/// The right side when several commits are picked.
function manyPanel(o: GitOverview, picked: string[]) {
  const why = rewriteBlock(o);
  const commits = picked.map((h) => g.history!.commits.find((c) => c.full === h)).filter((c): c is LogEntry => !!c);
  const gap = gapText(picked);
  return h(
    "section",
    { class: "pane", "aria-label": "Picked commits" },
    h("div", { class: "pane-head" }, h("strong", { class: "grow" }, `${picked.length} commits picked`)),
    h(
      "div",
      { class: "col gap-s pad scroll" },
      ...commits.map((c) => h("div", { class: "row gap-s small" }, h("span", { class: "hash" }, c.hash), h("span", { class: "ellipsis" }, c.subject))),
      gap && h("div", { class: "banner info small" }, h("p", {}, gap)),
      why && h("p", { class: "muted small" }, why),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "btn primary", disabled: !!why, onclick: () => squashDialog() }, `Squash ${picked.length} commits into one...`),
        h("button", { class: "btn danger", disabled: !!why, onclick: () => dropDialog() }, `Remove ${picked.length} commits...`),
      ),
      h("p", { class: "muted small" }, "Every change can be undone right after, or later from Restore points."),
    ),
  );
}

/// Buttons above a single commit's files, for the branch's own commits.
function commitActions(o: GitOverview, c: LogEntry) {
  if (!isOwn(c.full)) {
    return ownCommits().length || o.onBase
      ? h("p", { class: "muted small lock-note" }, icon("lock", 13), `On ${o.baseBranch}: shared with the whole team, so it can't be changed from here.`)
      : null;
  }
  const why = rewriteBlock(o);
  const newest = ownCommits()[0] === c.full;
  return h(
    "div",
    { class: "commit-actions" },
    h("button", { class: "btn small quiet", disabled: !!why, title: why ?? (ownCommits().length > 1 ? "Ctrl+click more commits in the list to squash them." : ""), onclick: () => rewordDialog(c) }, "Edit message..."),
    h("button", { class: "btn small quiet", disabled: blocked() || !!o.interrupted, onclick: () => undoDialog(c) }, newest ? "Undo commit..." : "Undo back to here..."),
    h("button", { class: "btn small redtext", disabled: !!why, title: why ?? "", onclick: () => dropDialog() }, "Remove..."),
  );
}

function historyTab(o: GitOverview) {
  const hist = g.history;
  const picked = pickedOwn();
  const sel = hist?.commits.find((c) => c.full === g.selCommit);
  const movable = reorderable(o);
  const why = rewriteBlock(o);
  const drag = { can: !why, why: why ?? "Drag to put your branch's commits in another order." };
  const searching = !!g.query.trim();
  const own = ownCommits();
  const marking = own.length > 0 || (hist?.landed.length ?? 0) > 0;
  const count = hist ? `${hist.commits.length}${hist.more ? "+" : ""} ${hist.commits.length === 1 && !hist.more ? "commit" : "commits"}` : "";
  const title = g.fileFilter ? `History of ${fileName(g.fileFilter)}` : `History of ${o.branch}`;
  const listRows: HTMLElement[] = [];
  hist?.commits.forEach((c, i) => {
    const mine = own.includes(c.full);
    // The line between the branch's own commits and the base branch's, in the plain list.
    if (marking && !g.query && !g.fileFilter && !mine && (i === 0 || own.includes(hist.commits[i - 1].full)))
      listRows.push(h("div", { class: "base-divider" }, icon("lock", 13), h("span", {}, `Below: commits on ${o.baseBranch}. They're shared with the whole team, so they can't be changed from here.`)));
    const landed = hist.landed.includes(c.full);
    listRows.push(commitRow(c, { unpushed: hist.unpushed.includes(c.full), own: mine, locked: marking && !mine && !landed, landed }, movable.includes(c.full) ? drag : null));
  });
  const left = h(
    "section",
    { class: "pane", "aria-label": "Commits" },
    h(
      "div",
      { class: "pane-head" },
      g.fileFilter && h("button", { class: "icon-btn", title: `Back to the history of ${o.branch}`, "aria-label": "Back to the whole history", onclick: closeFileHistory }, icon("git-back", 16)),
      h("span", { class: "strong grow ellipsis", title: g.fileFilter ?? undefined }, title),
      hist && h("span", { class: "muted small nowrap" }, count),
      !o.onBase && h("button", { class: "btn small", disabled: o.editorRunning || blocked(), title: o.editorRunning ? EDITOR_LOCK : "Go back to how your branch was before a change", onclick: restoreDialog }, icon(o.editorRunning ? "lock" : "git-history", 14), "Restore points"),
    ),
    h(
      "div",
      { class: "search-row" },
      icon("git-search", 15),
      h("input", {
        type: "text",
        class: "search",
        placeholder: g.fileFilter ? "Search this file's commits" : "Search by message, author or hash",
        "aria-label": "Search commits",
        value: g.query,
        oninput: (e: Event) => setQuery((e.target as HTMLInputElement).value),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Escape" && g.query) {
            setQuery("");
            rerender();
          }
        },
      }),
      g.historyLoading && hist ? h("span", { class: "spinner small" }) : searching && h("button", { class: "icon-btn", title: "Clear the search", "aria-label": "Clear the search", onclick: () => (setQuery(""), rerender()) }, icon("x", 14)),
    ),
    pickBar(o),
    g.historyError
      ? h("div", { class: "empty" }, h("div", { class: "col gap-s center" }, h("p", { class: "pre" }, g.historyError), h("button", { class: "btn small", onclick: () => loadHistory() }, "Try again")))
      : !hist
        ? h("div", { class: "empty" }, h("span", { class: "spinner" }))
        : hist.commits.length === 0
          ? h("div", { class: "empty" }, searching ? `No commits match "${g.query.trim()}".` : g.fileFilter ? "No commits changed this file." : "No commits yet.")
          : h(
              "div",
              { class: "scroll", "data-keep-scroll": `git-history-${historyKey()}`, onscroll: (e: Event) => nearEnd(e) && loadHistory(true) },
              ...listRows,
              hist.more && h("div", { class: "list-more" }, h("span", { class: "spinner small" })),
            ),
    marking && !g.query && !g.fileFilter && h("div", { class: "pane-foot muted small" }, "Click to pick · Ctrl+click to add · Shift+click for a range · right-click for more"),
  );
  let right: HTMLElement;
  if (picked.length >= 2) right = manyPanel(o, picked);
  else if (!sel) right = h("section", { class: "pane" }, h("div", { class: "empty" }, hist?.commits.length ? "Pick a commit." : ""));
  else right = commitCards(o, sel);
  return h("div", { class: "git-split" }, left, right);
}

// ---------- Changing the history ----------

/// Runs a history step. Afterwards the page offers Undo, which goes back to the restore point
/// the step saved first.
async function historyStep(what: string, done: string, f: () => Promise<string>) {
  const point = await run(what, f);
  if (point === undefined) {
    loadHistory();
    return;
  }
  g.picked = [];
  g.undoOffer = { text: done, point };
  clearTimeout(undoTimer);
  undoTimer = window.setTimeout(() => {
    g.undoOffer = null;
    rerender();
  }, 30000);
  rerender();
}
let undoTimer = 0;

/// A dialog with a summary and details, for squashing and editing messages.
function messageDialog(title: string, intro: HTMLElement | null, summary: string, body: string, ok: string, warn: string | null) {
  return modal<{ summary: string; body: string } | null>((close) => {
    let s = summary;
    let b = body;
    const okBtn = h("button", { class: "btn primary", disabled: !s.trim(), onclick: () => close({ summary: s, body: b }) }, ok) as HTMLButtonElement;
    return h(
      "div",
      { class: "card wide" },
      h("h2", {}, title),
      intro,
      h(
        "label",
        { class: "field" },
        h("span", { class: "small muted" }, "Summary"),
        h("input", {
          type: "text",
          name: "commit-summary",
          value: s,
          maxlength: 120,
          oninput: (e: Event) => {
            s = (e.target as HTMLInputElement).value;
            okBtn.disabled = !s.trim();
          },
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === "Enter" && s.trim()) close({ summary: s, body: b });
          },
        }),
      ),
      h("label", { class: "field" }, h("span", { class: "small muted" }, "Details (optional)"), h("textarea", { name: "commit-body", rows: 5, oninput: (e: Event) => (b = (e.target as HTMLTextAreaElement).value) }, b)),
      warn && h("div", { class: "banner warn small" }, h("p", {}, warn)),
      h("p", { class: "muted small" }, "A restore point is saved first, so you can undo this."),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Cancel"), okBtn),
    );
  }, null);
}

/// Whether any of these commits (or newer ones, which get new hashes) are on the server.
function touchesServer(oldest: string) {
  const hist = g.history!;
  const own = ownCommits();
  const upTo = own.slice(0, own.indexOf(oldest) + 1);
  return upTo.some((h) => !hist.unpushed.includes(h));
}
const serverNote = (oldest: string) =>
  g.overview?.onServer && touchesServer(oldest) ? "Some of these commits are already on the server. Afterwards, Push replaces them there. The hub refuses if a teammate pushed to this branch in the meantime, so nobody's work is lost." : null;

async function squashDialog() {
  const picked = pickedOwn();
  if (picked.length < 2) return;
  const commits = picked.map((x) => g.history!.commits.find((c) => c.full === x)).filter((c): c is LogEntry => !!c);
  const oldest = commits[commits.length - 1];
  const bodies = await Promise.all(commits.map((c) => fetchDetails(c.full).then((d) => d.body, () => "")));
  const body = commits
    .map((c, i) => [c, bodies[i]] as const)
    .reverse()
    .map(([c, b]) => `- ${c.subject}${b ? `\n  ${b.replace(/\n/g, "\n  ")}` : ""}`)
    .join("\n");
  const gap = gapText(picked);
  const intro = h(
    "div",
    { class: "col gap-s" },
    ...commits.map((c) => h("div", { class: "row gap-s small" }, h("span", { class: "hash" }, c.hash), h("span", { class: "ellipsis" }, c.subject))),
    gap && h("p", { class: "muted small" }, gap),
  );
  const answer = await messageDialog(`Squash ${picked.length} commits into one`, intro, oldest.subject, body, "Squash", serverNote(oldest.full));
  if (!answer) return;
  await historyStep("squash", `Squashed ${picked.length} commits into one.`, () => api.gitSquash(picked, answer.summary, answer.body));
}

async function rewordDialog(c: LogEntry) {
  const d = await fetchDetails(c.full).catch(() => null);
  const newer = ownCommits().indexOf(c.full);
  const intro = h("p", { class: "muted small" }, newer > 0 ? `Only the message changes. The ${plural(newer, "newer commit")} get${newer === 1 ? "s" : ""} a new hash, but no file changes.` : "Only the message changes. No file changes.");
  const answer = await messageDialog("Edit message", intro, c.subject, d?.body ?? "", "Save", serverNote(c.full));
  if (!answer) return;
  await historyStep("reword", "Saved the new message.", () => api.gitReword(c.full, answer.summary, answer.body));
}

async function undoDialog(c: LogEntry) {
  const n = ownCommits().indexOf(c.full) + 1;
  if (n < 1) return;
  const text =
    (n === 1 ? "The commit goes away, and its changes become uncommitted changes again." : `This commit and the ${plural(n - 1, "newer one")} go away, and all their changes become uncommitted changes again.`) +
    "\n\nYour files stay exactly as they are, so Unreal Editor can stay open. The changes show up in the Changes tab, ready to tick and commit again." +
    (touchesServer(c.full) && g.overview?.onServer ? "\n\nSome of them are already on the server. Push afterwards replaces them there." : "");
  if (!(await confirmDialog(n === 1 ? "Undo this commit?" : `Undo the last ${n} commits?`, text, "Undo"))) return;
  await historyStep("undo", n === 1 ? "The commit is back to uncommitted changes." : `${n} commits are back to uncommitted changes.`, () => api.gitUndoCommits(c.full));
}

async function dropDialog() {
  const picked = pickedOwn();
  if (!picked.length) return;
  const n = picked.length;
  const oldest = ownCommits().filter((x) => picked.includes(x)).pop()!;
  const server = serverNote(oldest);
  const ok = await confirmDialog(
    n === 1 ? "Remove this commit?" : `Remove ${n} commits?`,
    `Their changes are taken out of your branch, as if they were never made. Later commits stay.\n\nIf a later commit builds on them, nothing changes and you get a message instead. A restore point is saved first, so you can undo this.${server ? `\n\n${server}` : ""}`,
    "Remove",
    true,
  );
  if (!ok) return;
  await historyStep("drop", n === 1 ? "Removed the commit." : `Removed ${n} commits.`, () => api.gitDropCommits(picked));
}

async function restoreTo(point: string) {
  const done = await run("restore", async () => {
    await api.gitRestore(point);
    return true;
  });
  if (done) {
    g.undoOffer = null;
    g.picked = [];
    toast("Back to how it was. What you had just now is a restore point too.");
  }
}

/// Restore points, read in the background whenever the history loads, so the dialog opens at once.
let pointsCache: RestorePoint[] | null = null;
function loadRestorePoints() {
  api.gitRestorePoints().then(
    (p) => (pointsCache = p),
    () => {},
  );
}

async function restoreDialog() {
  const o = g.overview!;
  const list = h("div", { class: "col gap-s restore-list" });
  const fill = (points: RestorePoint[]) =>
    list.replaceChildren(
      ...(points.length
        ? points.map((p) =>
            h(
              "div",
              { class: "restore-row" },
              icon("git-history", 16),
              h("div", { class: "col grow min0" }, h("span", { class: "ellipsis" }, p.label), h("span", { class: "muted small", title: p.time ? dateText(p.time) : "" }, p.time ? ago(p.time) : "")),
              h("button", { class: "btn small", disabled: !!o.editorRunning || blocked(), title: o.editorRunning ? EDITOR_LOCK : "", onclick: () => close(p.id) }, "Go back to this"),
            ),
          )
        : [h("p", { class: "muted" }, "No restore points yet.")]),
    );
  let close: (v: string | null) => void = () => {};
  if (pointsCache) fill(pointsCache);
  else list.replaceChildren(h("div", { class: "empty" }, h("span", { class: "spinner" })));
  api.gitRestorePoints().then(
    (p) => {
      pointsCache = p;
      fill(p);
    },
    (e) => list.replaceChildren(h("p", { class: "muted" }, errorText(e))),
  );
  const chosen = await modal<string | null>((c) => {
    close = c;
    return h(
      "div",
      { class: "card wide" },
      h(
        "h2",
        { class: "row gap-xs", title: "Saved before every change to your branch's history and before every update. Going back keeps your uncommitted changes and saves what you have now first, so it can be undone. Only on this computer." },
        "Restore points",
      ),
      h("p", { class: "muted small" }, "Your branch as it was before each change. Going back can be undone."),
      list,
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => c(null) }, "Close")),
    );
  }, null);
  if (chosen) await restoreTo(chosen);
}

/// Pushes the branch up to `c`; newer commits stay here. Asks the server first and says what
/// will happen there, warning when commits come off the server.
async function pushUpTo(c: LogEntry) {
  const o = g.overview!;
  if (busy() || g.working) return;
  g.working = "push-plan";
  rerender();
  let plan: PushPlan | undefined;
  try {
    plan = await api.gitPushPlan(c.full);
  } catch (e) {
    toast(errorText(e), "error");
  }
  g.working = null;
  rerender();
  if (!plan) return;
  const short = `"${c.subject}"`;
  const stay = plan.stayLocal ? ` The ${plural(plan.stayLocal, "newer commit")} after it stay${plan.stayLocal === 1 ? "s" : ""} on this computer.` : "";
  if (plan.foreign) {
    await modal<null>(
      (close) =>
        h(
          "div",
          { class: "card" },
          h("h2", {}, "Can't push up to here"),
          h("p", {}, `${o.branch} on the server has ${plural(plan!.foreign, "commit")} that ${plan!.foreign === 1 ? "isn't" : "aren't"} on this computer, probably from a teammate or another computer. Pushing would take ${plan!.foreign === 1 ? "it" : "them"} off the server, so it's blocked.`),
          h("p", { class: "muted small" }, o.version?.newer === "here" ? "They're from before you rebased the branch. Use Push and replace at the top of the page." : "Update first to get them, or ask whoever pushed them."),
          h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Close")),
        ),
      null,
    );
    return;
  }
  if (!plan.publish && !plan.commits && !plan.removes) {
    toast(`The server already has ${o.branch} up to this commit.`);
    return;
  }
  const what = plan.publish
    ? `Puts ${o.branch} on the server for the first time, with ${plural(plan.commits, "commit")} up to ${short}.${stay}`
    : plan.commits
      ? `Sends ${plural(plan.commits, "commit")} up to ${short} to the server.${stay}`
      : `Sets ${o.branch} on the server back to ${short}.${stay}`;
  const ok = await modal<boolean>(
    (close) =>
      h(
        "div",
        { class: "card" },
        h("h2", {}, plan!.removes ? "Push and take commits off the server?" : plan!.publish ? "Publish up to here?" : "Push up to here?"),
        h("p", {}, what),
        plan!.removes > 0 &&
          h(
            "div",
            { class: "banner warn small" },
            h(
              "div",
              { class: "col gap-xs" },
              h("strong", {}, `${plural(plan!.removes, "commit")} on the server will be replaced`),
              h(
                "p",
                {},
                `The server has ${plural(plan!.removes, "commit")} of yours that ${plan!.removes === 1 ? "isn't" : "aren't"} in what you push: newer ones, or ones you changed here since. They come off the server, but stay on this computer, so you can push them again later. Anyone who already got them would have to update.`,
              ),
            ),
          ),
        h("p", { class: "muted small" }, "If someone pushes to this branch before you confirm, nothing is pushed."),
        h(
          "div",
          { class: "actions end" },
          h("button", { class: "btn", onclick: () => close(false) }, "Cancel"),
          h("button", { class: `btn ${plan!.removes ? "danger" : "primary"}`, onclick: () => close(true) }, icon("upload", 16), plan!.removes ? "Push and replace" : plan!.publish ? "Publish" : "Push"),
        ),
      ),
    false,
  );
  if (!ok) return;
  const r = await run("push", () => api.gitPushUpTo(c.full, plan!.server));
  if (r) {
    g.history = null;
    loadLocks();
    toast(r.published ? `Put ${o.branch} on the server, up to ${short}.` : r.commits ? `Pushed ${plural(r.commits, "commit")} up to ${short}.` : `Set ${o.branch} on the server back to ${short}.`);
  }
}

/// "View on GitHub" for a commit, when the project is on GitHub. Commits only on this computer
/// aren't there yet.
function githubEntry(hash: string): MenuEntry[] {
  const url = commitUrl(hash);
  if (!url) return [];
  const local = !!g.history?.unpushed.some((u) => u.startsWith(hash) || hash.startsWith(u));
  return [{ label: local ? "View on GitHub (not pushed yet)" : "View on GitHub", disabled: local, onClick: () => hub().app.openUrl(url).catch((e) => toast(errorText(e), "error")) }];
}

/// Checks out a commit on its own, to look at the project as it was then.
async function checkoutCommit(hash: string, subject: string, pr?: number) {
  const o = g.overview!;
  if (o.files.length) {
    toast(`You have ${plural(o.files.length, "uncommitted change")}. Commit or stash them first, so they don't get mixed into the older version.`, "error");
    return;
  }
  if (o.editorRunning) {
    toast("Unreal Editor is open. Save your work and close it first, since the files on disk change.", "error");
    return;
  }
  const back = o.detached ? o.detached.backTo : o.branch;
  const ok = await confirmDialog(
    "Check out this commit?",
    `The files on disk change to how they were in "${subject}". Use it to look at or test an older version.\n\nNothing can be committed or pushed while you're there. The page shows a button to go back${back ? ` to ${back}` : ""}; your branch and its commits stay as they are.`,
    "Check out",
  );
  if (!ok) return;
  const warnings = await run("checkout", () => api.gitCheckoutCommit(hash, pr));
  if (warnings) {
    g.picked = [];
    g.history = null;
    toast(`Checked out "${subject}".`);
    warnings.forEach((w) => toast(w, "error"));
  }
}

async function leaveDetached() {
  const o = g.overview!;
  const warnings = await run("switch", () => api.gitLeaveDetached());
  if (warnings) {
    afterBranchChange();
    toast(`Back on ${o.detached?.backTo ?? o.branch}.`);
    warnings.forEach((w) => toast(w, "error"));
  }
}

/// The bar that offers to undo the last change, for a while after it.
function undoBar() {
  const u = g.undoOffer;
  if (!u) return null;
  return h(
    "div",
    { class: "banner ok undo-bar" },
    icon("check", 16),
    h("span", { class: "grow" }, u.text),
    h("button", { class: "btn small", disabled: blocked() || editorOpen(), title: editorOpen() ? EDITOR_LOCK : "", onclick: () => restoreTo(u.point) }, "Undo"),
    h(
      "button",
      {
        class: "icon-btn",
        "aria-label": "Close",
        onclick: () => {
          g.undoOffer = null;
          rerender();
        },
      },
      icon("x", 14),
    ),
  );
}

/// A long message shows its first lines until opened; which commit's is open.
let openMessage: string | null = null;
/// The file whose recent changes show in full in the commit view.
let allChangesFor: string | null = null;

/// One commit, as three boxes in one scrolling column: the commit itself, the files it changed,
/// and the picked file (its diff, or for an asset its recent changes).
function commitCards(o: GitOverview, sel: LogEntry) {
  const d = g.details;
  const file = d?.files.find((f) => f.path === g.selCommitFile);
  const body = d?.body ?? "";
  const long = body.split("\n").length > 3 || body.length > 260;
  const open = openMessage === sel.full;
  const commitBox = h(
    "div",
    { class: "c-card" },
    h(
      "div",
      { class: "c-head" },
      avatar(sel.author, sel.email),
      h("div", { class: "col grow min0" }, h("strong", { class: "c-title" }, sel.subject), h("span", { class: "muted small", title: datesTitle(sel) }, `${sel.author} · ${ago(sel.time)} · `, h("span", { class: "hash" }, sel.hash))),
    ),
    h("div", { class: "c-indent" }, commitActions(o, sel)),
    body &&
      h(
        "div",
        { class: "c-indent" },
        h("div", { class: `c-msg ${long && !open ? "folded" : ""}` }, body),
        long &&
          h(
            "button",
            {
              class: "link-btn",
              onclick: () => {
                openMessage = open ? null : sel.full;
                rerender();
              },
            },
            open ? "Show less" : "Show full message",
          ),
      ),
  );
  if (g.detailsError)
    return h(
      "div",
      { class: "c-column", "data-keep-scroll": "git-commit" },
      commitBox,
      h("div", { class: "c-card" }, h("div", { class: "col gap-s center pad-s" }, h("p", { class: "pre" }, g.detailsError), h("button", { class: "btn small", onclick: () => ((g.detailsError = null), loadCommit()) }, "Try again"))),
    );
  if (!d) return h("div", { class: "c-column", "data-keep-scroll": "git-commit" }, commitBox, h("div", { class: "c-card" }, h("div", { class: "empty" }, lateSpinner())));
  const filesBox = h(
    "div",
    { class: "c-card" },
    h("div", { class: "c-section-head" }, h("h4", {}, d.files.length === 1 ? "1 file changed" : `${d.files.length} files changed`)),
    h(
      "div",
      // A long list scrolls by itself, so the picked file's diff stays close below it.
      { class: "c-body c-files", "data-keep-scroll": "git-commit-files" },
      ...d.files.map((f: ChangedPath) =>
        h(
          "div",
          {
            class: `c-file ${f.path === g.selCommitFile ? "on" : ""}`,
            title: f.origPath ? `${f.origPath} → ${f.path}` : f.path,
            onmouseenter: () => fetchCommitDiff(sel.full, f).catch(() => {}),
            onclick: () => {
              g.selCommitFile = f.path;
              g.commitDiff = commitDiffCache.get(commitDiffKey(sel.full, f.path)) ?? null;
              rerender();
              loadCommitDiff();
              revealFileCard();
            },
            oncontextmenu: (e: MouseEvent) => menu(e, fileEntries(f.path)),
          },
          kindBadge(f.kind),
          h("span", { class: "c-file-name" }, fileName(f.path)),
          h("span", { class: "c-file-dir ellipsis" }, dirName(f.path)),
        ),
      ),
      d.files.length === 0 && h("p", { class: "muted small" }, "This commit doesn't change any files directly."),
    ),
  );
  return h("div", { class: "c-column", "data-keep-scroll": "git-commit" }, commitBox, filesBox, file && fileCard(file, g.commitDiff, sel.full));
}

/// Brings the picked file's card into view after a click, when it's below the visible part.
function revealFileCard() {
  requestAnimationFrame(() => {
    const card = document.querySelector<HTMLElement>(".c-column .c-file-card");
    const column = card?.closest<HTMLElement>(".c-column");
    if (!card || !column) return;
    const c = column.getBoundingClientRect();
    const r = card.getBoundingClientRect();
    if (r.top > c.bottom - 120) column.scrollBy({ top: r.top - c.top - 80, behavior: "smooth" });
  });
}

/// The picked file of a commit or stash: its diff, or for an asset what it is and its recent
/// changes. `here`: the commit it's shown in, marked in that list. `onDisk`: false hides "Show
/// in Explorer", for a file that isn't there.
function fileCard(file: ChangedPath, diff: Diff | null, here: string | null, onDisk = true) {
  const ext = file.path.split(".").pop()?.toLowerCase() ?? "";
  const label = ext === "umap" ? "Map" : ext === "uasset" ? "Unreal asset" : diff?.binary ? "Binary file" : "Text";
  const binary = !!diff?.binary;
  const head = h(
    "div",
    { class: "c-section-head" },
    binary ? h("span", { class: "c-file-icon" }, icon(ext === "umap" ? "map" : "image", 18)) : kindBadge(file.kind),
    h(
      "div",
      { class: "col grow min0" },
      h("strong", { class: "ellipsis", title: file.path }, fileName(file.path)),
      h(
        "span",
        { class: "muted small ellipsis", title: file.origPath ?? "" },
        binary ? `${label} · ${file.origPath ? `renamed from ${file.origPath}` : (KIND_LABEL[file.kind] ?? file.kind).toLowerCase()} · no text to compare` : file.origPath ? `Renamed from ${file.origPath}` : dirName(file.path),
      ),
    ),
    binary && lockChip(file.path, file.kind),
    onDisk && h("button", { class: "btn small quiet", onclick: () => revealFile(file.path) }, icon("folder", 14), SHOW_IN_FOLDER),
  );
  if (!diff) return h("div", { class: "c-card c-file-card" }, head, h("div", { class: "empty" }, lateSpinner()));
  if (!binary) return h("div", { class: "c-card c-file-card" }, head, h("div", { class: "c-diff" }, diffView(diff, "git-hdiff")));
  const loaded = assetHistory(file.path);
  const all = allChangesFor === file.path;
  const list = Array.isArray(loaded) ? loaded : [];
  const shown = all ? list : list.slice(0, 5);
  return h(
    "div",
    { class: "c-card c-file-card" },
    head,
    h(
      "div",
      { class: "c-body" },
      h("h4", { class: "c-sub" }, "Recent changes to this file"),
      loaded === null
        ? h("div", { class: "empty" }, lateSpinner())
        : loaded === "failed"
          ? h("p", { class: "muted small" }, "Couldn't read this file's history.")
          : !list.length
            ? h("p", { class: "muted small" }, "No earlier commits found.")
            : h(
                "div",
                { class: "c-changes" },
                ...shown.map((c) =>
                  h(
                    "div",
                    {
                      class: `c-change ${c.full === here ? "here" : ""}`,
                      title: `${datesTitle(c)}\nClick to show this commit`,
                      onclick: () => openFileHistory(file.path, c.full),
                      oncontextmenu: (e: MouseEvent) =>
                        menu(e, [
                          { label: "Show this commit", onClick: () => openFileHistory(file.path, c.full) },
                          { label: editorOpen() ? `Check out this commit (close Unreal Editor first)` : "Check out this commit...", disabled: blocked() || editorOpen(), onClick: () => checkoutCommit(c.full, c.subject) },
                          ...githubEntry(c.full),
                          "separator",
                          { label: "Copy hash", onClick: () => copy(c.full, "hash") },
                        ]),
                    },
                    avatar(c.author, c.email),
                    h("span", { class: "c-change-subject ellipsis" }, c.subject, c.full === here && h("span", { class: "c-here" }, " · this commit")),
                    h("span", { class: "c-change-when" }, `${c.author} · ${ago(c.time)}`),
                  ),
                ),
              ),
      Array.isArray(loaded) &&
        list.length > 0 &&
        h(
          "div",
          { class: "c-foot" },
          h("span", { class: "muted small" }, all || list.length <= 5 ? plural(list.length, "change") : `5 of ${list.length}`),
          h(
            "span",
            { class: "row gap-s" },
            !all &&
              list.length > 5 &&
              h(
                "button",
                {
                  class: "link-btn",
                  onclick: () => {
                    allChangesFor = file.path;
                    rerender();
                  },
                },
                `Show ${list.length - 5} more`,
              ),
            h("button", { class: "link-btn", onclick: () => openFileHistory(file.path) }, "Full history →"),
          ),
        ),
    ),
  );
}

/// Drags one of the branch's commits to another place among them. The rows move on screen
/// while dragging; letting go asks Git to replay the commits in the new order.
function startDrag(e: PointerEvent) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const handle = e.currentTarget as HTMLElement;
  const row = handle.closest<HTMLElement>(".hist-row");
  const list = row?.parentElement;
  const order = reorderable(g.overview!);
  if (!row || !list || order.length < 2) return;
  const els = order.map((hash) => list.querySelector<HTMLElement>(`.hist-row[data-hash="${hash}"]`)).filter((x): x is HTMLElement => !!x);
  const from = els.indexOf(row);
  if (from < 0 || els.length !== order.length) return;
  const boxes = els.map((el) => el.getBoundingClientRect());
  const startY = e.clientY;
  let to = from;
  let done = false;
  handle.setPointerCapture(e.pointerId);
  list.classList.add("sorting");
  row.classList.add("dragging");
  const move = (ev: PointerEvent) => {
    const minY = boxes[0].top - boxes[from].top;
    const maxY = boxes[boxes.length - 1].top - boxes[from].top;
    const y = Math.max(minY, Math.min(maxY, ev.clientY - startY));
    row.style.transform = `translateY(${y}px)`;
    const middle = boxes[from].top + boxes[from].height / 2 + y;
    to = boxes.filter((b, i) => i !== from && b.top + b.height / 2 < middle).length;
    els.forEach((el, i) => {
      if (i === from) return;
      const shift = from < to && i > from && i <= to ? -boxes[from].height : from > to && i >= to && i < from ? boxes[from].height : 0;
      el.style.transform = shift ? `translateY(${shift}px)` : "";
    });
  };
  const end = (keep: boolean) => {
    if (done) return;
    done = true;
    handle.removeEventListener("pointermove", move);
    list.classList.remove("sorting");
    row.classList.remove("dragging");
    els.forEach((el) => (el.style.transform = ""));
    if (keep && to !== from) {
      const next = [...order];
      next.splice(to, 0, ...next.splice(from, 1));
      reorderCommits(next);
    }
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", () => end(true), { once: true });
  handle.addEventListener("pointercancel", () => end(false), { once: true });
  // A repaint in the middle replaces the row; the drag then just stops.
  handle.addEventListener("lostpointercapture", () => end(false), { once: true });
  handle.addEventListener("keydown", (ev: KeyboardEvent) => ev.key === "Escape" && end(false));
}

/// `order`: the loaded own commits in their new order, newest first.
async function reorderCommits(order: string[]) {
  const hist = g.history;
  if (!hist) return;
  // The list shows the new order at once; Git catches up behind it.
  const byHash = new Map(hist.commits.map((c) => [c.full, c]));
  hist.commits = [...order.map((x) => byHash.get(x)!), ...hist.commits.slice(order.length)];
  rerender();
  // Git wants every own commit; the ones not loaded keep their place below.
  const all = [...order, ...ownCommits().filter((x) => !order.includes(x))];
  await historyStep("reorder", "Moved the commit.", () => api.gitReorder(all));
}

// ---------- Stashes ----------

function stashesTab(o: GitOverview) {
  const sel = g.stashes.find((s) => s.id === g.selStash) ?? g.stashes[0];
  const left = h(
    "section",
    { class: "pane", "aria-label": "Stashes" },
    h(
      "div",
      { class: "pane-head" },
      h("span", { class: "strong grow" }, g.stashTotal ? plural(g.stashTotal, "stash", "stashes") : "No stashes"),
      h("button", { class: "btn small", disabled: !o.files.length || blocked() || o.editorRunning, onclick: () => stashDialog() }, icon("plus", 14), "Stash changes..."),
    ),
    g.stashes.length
      ? h(
          "div",
          { class: "scroll", "data-keep-scroll": "git-stashes", onscroll: (e: Event) => nearEnd(e) && loadStashes(true) },
          ...g.stashes.map((s) =>
            h(
              "div",
              {
                class: `hist-row ${sel && s.id === sel.id ? "on" : ""}`,
                title: `Stashed ${dateText(s.time)}`,
                onclick: () => {
                  if (g.selStash === s.id) return;
                  g.selStash = s.id;
                  pickStashFile(s);
                  rerender();
                },
                oncontextmenu: (e: MouseEvent) =>
                  menu(e, [
                    { label: "Bring back", disabled: blocked() || o.editorRunning, onClick: () => popStash(s) },
                    { label: "Copy name", onClick: () => copy(s.name, "name") },
                    "separator",
                    { label: "Delete...", danger: true, disabled: blocked(), onClick: () => dropStash(s) },
                  ]),
              },
              h("span", { class: "stash-icon" }, icon("box", 18)),
              h("div", { class: "col grow min0" }, h("span", { class: "ellipsis" }, s.name), h("span", { class: "muted small ellipsis" }, `${plural(s.files.length, "file")} · from ${s.branch} · ${ago(s.time)}`)),
            ),
          ),
          g.stashes.length < g.stashTotal && h("div", { class: "list-more" }, h("span", { class: "spinner small" })),
        )
      : h("div", { class: "empty" }, h("div", { class: "col gap-s center", style: "max-width: 320px" }, icon("box", 28), h("span", {}, "Stashing puts your uncommitted changes aside, so you can switch branches or try something else. Bring them back here later."))),
    h("div", { class: "pane-foot muted small" }, "Stashes stay on this computer. They're never pushed."),
  );
  const right = sel ? stashCards(o, sel) : h("section", { class: "pane" }, h("div", { class: "empty" }, "No stash selected."));
  return h("div", { class: "git-split" }, left, right);
}

/// One stash, laid out like a commit in History: the stash itself, the files in it, and the
/// picked file (its diff, or for an asset its recent changes).
function stashCards(o: GitOverview, sel: Stash) {
  const overlap = sel.files.filter((f) => o.files.some((x) => x.path === f.path));
  const file = sel.files.find((f) => f.path === g.selStashFile);
  const stashBox = h(
    "div",
    { class: "c-card" },
    h(
      "div",
      { class: "c-head" },
      h("span", { class: "stash-icon c-stash-icon" }, icon("box", 16)),
      h("div", { class: "col grow min0" }, h("strong", { class: "c-title" }, sel.name), h("span", { class: "muted small", title: dateText(sel.time) }, `From ${sel.branch} · ${ago(sel.time)}`)),
    ),
    h(
      "div",
      { class: "c-indent" },
      h(
        "div",
        { class: "commit-actions" },
        h(
          "button",
          { class: "btn small primary", disabled: blocked() || overlap.length > 0 || o.editorRunning, title: o.editorRunning ? "Close Unreal Editor first" : "", onclick: () => popStash(sel) },
          icon("download", 14),
          "Bring back",
        ),
        h("button", { class: "btn small redtext", disabled: blocked(), onclick: () => dropStash(sel) }, "Delete..."),
      ),
      sel.branch && sel.branch !== o.branch && h("p", { class: "muted small c-note" }, `Stashed on ${sel.branch}. Bringing it back here puts these changes on ${o.branch}.`),
    ),
    overlap.length > 0 &&
      fileListBanner(
        `stash-${sel.id}`,
        "warn",
        overlap.length === 1 ? `You changed ${fileName(overlap[0].path)} again since stashing` : `You changed ${overlap.length} of these files again since stashing`,
        "Commit, stash or discard those changes first, so neither version gets overwritten. Then you can bring this stash back.",
        overlap.map((f) => ({ path: f.path })),
        "inset c-banner",
      ),
  );
  const filesBox = h(
    "div",
    { class: "c-card" },
    h("div", { class: "c-section-head" }, h("h4", {}, sel.files.length === 1 ? "1 file stashed" : `${sel.files.length} files stashed`)),
    h(
      "div",
      { class: "c-body c-files", "data-keep-scroll": "git-stash-files" },
      ...sel.files.map((f) =>
        h(
          "div",
          {
            class: `c-file ${f.path === g.selStashFile ? "on" : ""}`,
            title: f.origPath ? `${f.origPath} → ${f.path}` : f.path,
            onmouseenter: () => fetchStashDiff(sel.id, f).catch(() => {}),
            onclick: () => {
              pickStashFile(sel, f.path);
              rerender();
              revealFileCard();
            },
            oncontextmenu: (e: MouseEvent) => menu(e, [{ label: "File history", disabled: f.kind === "A", onClick: () => openFileHistory(f.path) }, { label: "Copy path", onClick: () => copy(f.path, "path") }]),
          },
          kindBadge(f.kind),
          h("span", { class: "c-file-name" }, fileName(f.path)),
          h("span", { class: "c-file-dir ellipsis" }, dirName(f.path)),
        ),
      ),
      sel.files.length === 0 && h("p", { class: "muted small" }, "Git couldn't list the files in this stash."),
    ),
  );
  const fileBox =
    file &&
    (g.stashDiffError
      ? h("div", { class: "c-card" }, h("div", { class: "col gap-s center pad-s" }, h("p", { class: "pre" }, g.stashDiffError), h("button", { class: "btn small", onclick: () => ((g.stashDiffError = null), pickStashFile(sel, file.path), rerender()) }, "Try again")))
      : fileCard(file, g.stashDiff, null, stashFileOnDisk.get(file.path) === true));
  return h("div", { class: "c-column", "data-keep-scroll": "git-stash" }, stashBox, filesBox, fileBox);
}

// ---------- Screen ----------

export function gitScreen() {
  const o = g.overview;
  if (!o)
    return h(
      "main",
      { class: "main git-main" },
      h("header", { class: "git-head" }, h("h1", {}, "Git")),
      g.error
        ? h("div", { class: "banner error" }, h("div", { class: "col gap-s" }, h("strong", {}, "Couldn't read the repository"), h("p", { class: "pre" }, g.error), h("div", {}, h("button", { class: "btn small", onclick: () => loadGit() }, "Try again"))))
        : h("div", { class: "empty" }, h("span", { class: "spinner" })),
    );
  const tab = { changes: changesTab, history: historyTab, stashes: stashesTab, locks: locksTab, prs: prsTab }[g.tab === "prs" && !prsAvailable() ? "changes" : g.tab];
  return h(
    "main",
    { class: "main git-main" },
    head(o),
    g.error &&
      h(
        "div",
        { class: "banner error nowrap-banner" },
        icon("alert", 18),
        h("div", { class: "col gap-s grow min0" }, h("strong", {}, "Couldn't refresh. What you see may be out of date."), h("p", { class: "pre muted" }, g.error)),
        h("button", { class: "btn small", onclick: () => loadGit() }, "Try again"),
      ),
    ...banners(o),
    undoBar(),
    stepOutput(),
    workingOverlay(),
    tab(o),
  );
}

/// Called when the page opens.
/// The hub went to another folder, or this folder's branch changed: load everything again, on
/// the same tab.
export function projectChangedGit(reason?: string) {
  // Another project: its pages were reset already; get its data ready before it's opened.
  if (reason === "project") return prefetchGit();
  if (reason !== "folder" && reason !== "branch") return;
  const tab = g.tab;
  resetGit();
  g.tab = tab;
  if (hub().app.activePage() === "git") enterGit();
  else prefetchGit();
}

/// Entries for the hub's branch list: a branch's open pull request.
export function gitBranchMenu(row: { branch: string | null }) {
  const pr = row.branch ? openPrFor(row.branch) : undefined;
  if (!pr) return [];
  return [{ label: `Open pull request #${pr.number}`, onClick: () => showPrFromHub(pr.number) }];
}

export function enterGit() {
  fromSaved();
  loadGit();
  loadLocks();
  loadLockData();
  checkInBackground();
  loadPrContext();
}

// ---------- Actions ----------

// ---------- A branch rebased outside this page ----------

const rebasedBy = (v: BranchVersion) => (v.byYou ? "You rebased" : v.by ? `${v.by} rebased` : "Someone rebased");

function versionBanner(o: GitOverview, v: BranchVersion) {
  const [tone, title, text] =
    v.newer === "server"
      ? ["note", `${rebasedBy(v)} ${o.branch}${v.byYou ? " on another computer" : ""}.`, "You have the version from before. Update gets the new one."]
      : v.serverOnly.length
        ? ["warn", `You rebased ${o.branch}, and the server has ${plural(v.serverOnly.length, "commit")} your version doesn't.`, `Update puts ${v.serverOnly.length === 1 ? "it" : "them"} on top of yours. Then you can push.`]
        : ["note", `You rebased ${o.branch}. The server still has the version from before.`, o.pushPolicy === "never" ? "" : "Push replaces it."];
  return h("div", { class: `banner ${tone}` }, h("strong", {}, title), h("span", { class: "muted" }, text));
}

function commitLines(commits: (Commit & { changed?: boolean })[]) {
  return h(
    "ul",
    { class: "version-commits" },
    ...commits.map((c) =>
      h(
        "li",
        {},
        h("span", { class: "grow ellipsis", title: c.subject }, c.subject),
        c.changed && h("span", { class: "version-changed", title: "Its contents are different in your version, for example because the rebase solved a conflict" }, "changed"),
        h("span", { class: "muted small nowrap" }, c.author),
      ),
    ),
  );
}

const leftOutLines = (v: BranchVersion, text: string) => v.leftOut.length > 0 && [h("p", { class: "muted small" }, text), commitLines(v.leftOut)];

/// Says what the server's new version of the branch brings, and asks.
function askForNewVersion(o: GitOverview, v: BranchVersion): Promise<boolean> {
  const own = v.hereOnly.length;
  const more = v.serverOnly.length;
  return modal<boolean>(
    (close) =>
      h(
        "div",
        { class: "card wide" },
        h("h2", {}, `New version of ${o.branch}`),
        h("p", {}, `${rebasedBy(v)} this branch${v.byYou ? " on another computer" : ""}. You have the version from before. The new one has the same ${plural(v.shared.length, "commit")}${more ? ` and ${more} new:` : "."}`),
        more > 0 && commitLines(v.serverOnly),
        own > 0 && [h("p", { class: "muted small" }, "Yours, not on the server yet:"), commitLines(v.hereOnly)],
        leftOutLines(v, "Taken out of the new version, or combined with another commit:"),
        h(
          "ul",
          { class: "facts small" },
          own > 0 && h("li", {}, `Your ${plural(own, "commit")} that ${own === 1 ? "isn't" : "aren't"} on the server yet ${own === 1 ? "goes" : "go"} on top of it.`),
          o.files.length > 0 && h("li", {}, "Your uncommitted changes are set aside and put back afterwards."),
          h("li", {}, "Your old version stays on this computer as a restore point."),
        ),
        h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), h("button", { class: "btn primary", onclick: () => close(true) }, icon("download", 16), "Update")),
      ),
    false,
  );
}

/// Shows what pushing the version rebased here takes off the server, and asks. When the server
/// has commits this version doesn't, getting those first is the way to go.
function askToReplace(o: GitOverview, v: BranchVersion): Promise<"push" | "update" | null> {
  const lost = v.serverOnly.length;
  const changed = v.shared.filter((c) => c.changed).length;
  const cancel = (close: (x: null) => void) => h("button", { class: "btn", onclick: () => close(null) }, "Cancel");
  if (lost)
    return modal<"push" | "update" | null>(
      (close) =>
        h(
          "div",
          { class: "card wide" },
          h("h2", {}, `${plural(lost, "commit")} would be lost`),
          h("p", {}, `${lost === 1 ? "This is" : "These are"} on the server's ${o.branch}, but not in your rebased version:`),
          commitLines(v.serverOnly),
          h("p", { class: "muted small" }, `Update puts ${lost === 1 ? "it" : "them"} on top of your version. If you replace anyway, the server's version stays on this computer as a restore point.`),
          h(
            "div",
            { class: "actions end" },
            cancel(close),
            h("button", { class: "btn", onclick: () => close("push") }, "Replace anyway"),
            h("button", { class: "btn primary", onclick: () => close("update") }, icon("download", 16), "Update first"),
          ),
        ),
      null,
    );
  return modal<"push" | "update" | null>(
    (close) =>
      h(
        "div",
        { class: "card wide" },
        h("h2", {}, `Replace ${o.branch} on the server?`),
        h("p", {}, `The server gets your ${plural(o.ahead, "commit")}. ${v.leftOut.length ? `${v.shared.length} of the ${v.shared.length + v.leftOut.length} it has now are` : v.shared.length === 1 ? "The one it has now is" : `All ${v.shared.length} it has now are`} among them, rebased.`),
        h("p", { class: "muted small" }, changed ? `On the server now. ${changed} ${changed === 1 ? "has" : "have"} different contents in your version:` : "On the server now:"),
        commitLines([...v.shared].sort((a, b) => Number(b.changed) - Number(a.changed))),
        leftOutLines(v, "Not in your version anymore, because you took them out or combined them with another commit:"),
        h(
          "ul",
          { class: "facts small" },
          h("li", {}, "The server's version stays on this computer as a restore point."),
          h("li", {}, "Anyone else on this branch has to update to your version. Their hub offers it to them."),
          h("li", {}, "If someone pushes before you confirm, nothing is replaced."),
        ),
        h("div", { class: "actions end" }, cancel(close), h("button", { class: "btn danger", onclick: () => close("push") }, icon("upload", 16), "Push and replace")),
      ),
    null,
  );
}

/// The header's Update: first the commits the server has on this branch (a teammate's, or yours
/// from another computer), then the new changes on the base branch.
async function update() {
  const o = g.overview;
  const v = o && !o.interrupted ? o.version : null;
  const newVersion = v?.newer === "server";
  if (o && (v ? newVersion || v.serverOnly.length > 0 : o.serverOnly > 0) && !o.interrupted) {
    if (v && newVersion && !(await askForNewVersion(o, v))) return;
    const n = v ? v.serverOnly.length : o.serverOnly;
    const done = await run("restore", async () => {
      await api.gitGetServerCommits(v?.server);
      return true;
    });
    if (!done) return;
    g.history = null;
    const them = n === 1 ? "it" : "them";
    toast(newVersion ? `You have the new version of ${o.branch}.` : v ? `Got ${plural(n, "commit")} from the server and put ${them} on top of yours.` : `Got ${plural(n, "commit")} from the server. Your own commits are on top of ${them}.`);
    // The branch was rebased here: it goes to the server before anything else comes in.
    if (v && !newVersion) return;
    const now = g.overview;
    if (!now?.incoming || (now.strategy !== "rebase" && !now.fastForward)) return;
  }
  await pullDialog();
}

async function resolveInterrupted(goBack: boolean) {
  const done = await run("restore", async () => {
    await api.gitResolveInterrupted(goBack);
    return true;
  });
  if (done) toast(goBack ? "Went back to how it was before that change." : "Kept your branch as it is now.");
}

/// Ticks show at once, and the Git calls run one after another behind them, so quick clicks
/// on several files all count.
let stageQueue: Promise<unknown> = Promise.resolve();
let stagePending = 0;
/// Counts ticks that Git refused, so a commit waiting for them knows.
let tickErrors = 0;

function setStaged(paths: string[], on: boolean) {
  if (!paths.length || !g.overview) return;
  if (busy()) {
    toast(`${busyLabel()} is still running. Wait for it to finish first.`, "error");
    return;
  }
  for (const f of g.overview.files) {
    if (!paths.includes(f.path)) continue;
    f.staged = on;
    f.unstaged = !on;
  }
  g.ticks++;
  rerender();
  stagePending++;
  const token = g.token;
  stageQueue = stageQueue
    // A tick for a project that's no longer open is dropped, never sent to the new one.
    .then(() => (token !== g.token ? undefined : on ? api.gitStage(paths) : api.gitUnstage(paths)))
    .catch((e) => {
      tickErrors++;
      toast(errorText(e), "error");
    })
    .then(() => {
      if (--stagePending === 0 && token === g.token) return loadGit();
    });
}

/// The hub has a Refresh of its own, in its title bar, that calls `lookForChangesGit`.
const hubRefreshes = () => typeof hub().app.lastLookedForChanges === "function";
const hubShowsEditor = () => typeof hub().app.editorOpen === "function";

/// The hub's Refresh has looked at the server: the overview's new commits and the file locks
/// come from there.
export async function lookForChangesGit() {
  if (g.working) return;
  await Promise.all([loadLocks(), loadGit()]);
}

async function check() {
  await run("check", async () => {
    await Promise.all([api.checkUpdates(), loadLocks()]);
  });
}

async function commit() {
  if (commitBlocker()) return;
  const errors = tickErrors;
  await stageQueue;
  // A tick that failed meanwhile means the list on screen isn't what Git has.
  if (tickErrors !== errors) {
    toast("Some files couldn't be ticked or unticked, so nothing was committed. Check the list, then commit again.", "error");
    return;
  }
  const summary = g.summary;
  const body = g.body;
  // Both names of a rename, the way Git lists them. The helper refuses if its list differs.
  const paths = staged().flatMap((f) => (f.kind === "R" && f.origPath ? [f.path, f.origPath] : [f.path]));
  const hash = await run("commit", () => api.gitCommit(summary, body, paths));
  if (hash) {
    g.summary = "";
    g.body = "";
    g.history = null;
    rerender();
    loadLocks();
    toast(`Committed as ${hash}.`);
  }
}

async function push() {
  const o = g.overview!;
  const v = o.interrupted ? null : o.version;
  if (v?.newer === "here") {
    const go = await askToReplace(o, v);
    if (go === "update") return update();
    if (go !== "push") return;
    const r = await run("push", () => api.gitPush(v.server));
    if (r) {
      g.history = null;
      loadLocks();
      toast(`Replaced ${o.branch} on the server with your version.`);
    }
    return;
  }
  if (o.incoming && o.onServer) {
    const go = await modal<string | null>(
      (close) =>
        h(
          "div",
          { class: "card" },
          h("h2", {}, "Update first?"),
          h("p", { class: "muted" }, `${o.baseBranch} has ${plural(o.incoming, "new change")} you don't have. You can push now, but updating first means your branch is tested against the latest work.`),
          h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close("push") }, "Push anyway"), h("button", { class: "btn primary", onclick: () => close("update") }, "Update first")),
        ),
      null,
    );
    if (go === "update") return pullDialog();
    if (go !== "push") return;
  }
  const r = await run("push", () => api.gitPush());
  if (r) {
    g.history = null;
    loadLocks();
    toast(r.published ? `Put ${o.branch} on the server.` : `Pushed ${plural(r.commits, "commit")}.`);
  }
}

async function pullDialog() {
  let info: UpdateInfo | undefined;
  g.working = "pull-check";
  rerender();
  try {
    info = await api.checkUpdates();
  } catch (e) {
    toast(errorText(e), "error");
  }
  g.working = null;
  rerender();
  if (!info) return loadGit();
  if (!info.commits.length) {
    toast(`Already up to date with ${info.defaultBranch}.`);
    return loadGit();
  }
  const forward = !!g.overview?.fastForward;
  if (info.strategy !== "rebase" && !forward) {
    toast("This project updates by merging. Update from the Launch page instead.", "error");
    return;
  }
  loadAvatars(info.commits.map((c) => c.email));
  const i = info;
  const answer = await modal<{ push: boolean } | null>((close) => {
    let pushAfter = i.pushPolicy !== "never";
    return h(
      "div",
      { class: "card wide" },
      h("h2", {}, `Get ${plural(i.commits.length, "new change")} from ${i.defaultBranch}`),
      h("ul", { class: "list incoming-list" }, ...i.commits.map((c) => h("li", { class: "list-row" }, avatar(c.author, c.email), h("div", { class: "col grow min0" }, h("span", { class: "ellipsis" }, c.subject), h("span", { class: "muted small" }, `${c.author} · ${c.when}`))))),
      i.blockedReason
        ? h("div", { class: "banner error" }, h("div", {}, h("strong", {}, "Can't update right now"), h("p", { class: "pre" }, i.blockedReason)))
        : h(
            "p",
            { class: "muted small" },
            i.onDefaultBranch
              ? `Your copy of ${i.defaultBranch} moves forward to match the server.`
              : forward
                ? `${i.branch} has no commits of its own, so it moves forward to the newest ${i.defaultBranch}.`
                : `Your ${plural(i.myCommits, "commit")} on ${i.branch} ${i.myCommits === 1 ? "is" : "are"} replayed on top (rebase, no merge commits). Uncommitted changes are set aside and put back, and a backup of your branch is kept.`,
          ),
      !i.blockedReason &&
        i.canPush &&
        i.pushPolicy === "ask" &&
        h(
          "label",
          { class: "option" },
          h("input", { type: "checkbox", checked: true, onchange: (e: Event) => (pushAfter = (e.target as HTMLInputElement).checked) }),
          h("span", { class: "col" }, h("span", {}, "Push my branch afterwards"), h("span", { class: "muted small" }, "Replaces your branch on the server with the updated one. Never touches anyone else's commits.")),
        ),
      h(
        "div",
        { class: "actions end" },
        h("button", { class: "btn", onclick: () => close(null) }, i.blockedReason ? "Close" : "Cancel"),
        !i.blockedReason && h("button", { class: "btn primary", onclick: () => close({ push: pushAfter }) }, icon("download", 16), "Update"),
      ),
    );
  }, null);
  if (!answer) return loadGit();
  const r = await run("pull", () => api.gitPull(answer.push));
  if (r) {
    g.history = null;
    loadLocks();
    toast(`Updated with ${plural(r.commits, "new change")}${r.pushed ? " and pushed" : ""}.`);
    for (const w of r.warnings) toast(w, "error");
  }
}

async function discard(f: FileChange) {
  const isNew = f.kind === "U" || (f.kind === "A" && !f.origPath);
  const ok = await confirmDialog(
    isNew ? `Delete ${fileName(f.path)}?` : `Discard changes to ${fileName(f.path)}?`,
    (isNew ? `This file was never committed. It goes to ${TRASH}.` : `The file goes back to how it was in the last commit. Your version goes to ${TRASH}.`),
    isNew ? "Delete" : "Discard",
    true,
  );
  if (!ok) return;
  await run("discard", async () => {
    await api.gitDiscard(f.path);
    toast(isNew ? `Moved ${fileName(f.path)} to ${TRASH}.` : `Discarded changes to ${fileName(f.path)}.`);
  });
}

/// Discards several files after one question: everything in a folder (`where`), or the picked ones.
async function discardMany(files: FileChange[], where?: string) {
  if (!files.length) return;
  const isNew = (f: FileChange) => f.kind === "U" || (f.kind === "A" && !f.origPath);
  const created = files.filter(isNew).length;
  const ok = await confirmDialog(
    where ? `Discard all ${plural(files.length, "change")} in ${fileName(where)}?` : `Discard ${plural(files.length, "change")}?`,
    `Every file goes back to how it was in the last commit${created ? `, and ${plural(created, "new file")} that ${created === 1 ? "was" : "were"} never committed ${created === 1 ? "goes" : "go"} away` : ""}. Your versions go to ${TRASH}.`,
    where ? "Discard all" : `Discard ${files.length}`,
    true,
  );
  if (!ok) return;
  await run("discard", async () => {
    let done = 0;
    for (const f of files) {
      await api.gitDiscard(f.path);
      done++;
    }
    g.picks = [];
    toast(where ? `Discarded ${plural(done, "change")} in ${fileName(where)}.` : `Discarded ${plural(done, "change")}.`);
  });
}

async function removeIndexLock() {
  const ok = await confirmDialog(
    "Remove the lock file?",
    "Only do this if no other Git program is open. The hub checks that no Git program still uses this lock file before it removes it.\n\nA lock left behind by a crash is safe to remove.",
    "Remove lock file",
    true,
  );
  if (!ok) return;
  g.working = "unlock";
  try {
    await api.gitRemoveIndexLock();
    toast("Removed the lock file. Git works again.");
  } catch (e) {
    toast(errorText(e), "error");
  }
  g.working = null;
  await loadGit();
}

/// Asks what to stash and stashes it. Returns whether something was stashed. `only`: stash just
/// these files (the picked ones), without asking which.
async function stashDialog(forSwitch = false, only?: string[]): Promise<boolean> {
  const o = g.overview!;
  const ticked = only ?? staged().map((f) => f.path);
  const choice = await modal<{ name: string; onlyTicked: boolean } | null>((close) => {
    let name = "";
    let onlyTicked = false;
    return h(
      "div",
      { class: "card" },
      h("h2", {}, "Stash changes"),
      h("p", { class: "muted" }, only ? `Puts the changes to ${plural(only.length, "picked file")} aside. Bring them back any time from the Stashes tab.` : "Puts your uncommitted changes aside and gives you clean files. Bring them back any time from the Stashes tab."),
      !forSwitch &&
        !only &&
        ticked.length > 0 &&
        ticked.length < o.files.length &&
        h(
          "div",
          { class: "col" },
          h("label", { class: "option" }, h("input", { type: "radio", name: "which", checked: true, onchange: () => (onlyTicked = false) }), h("span", {}, `All ${plural(o.files.length, "change")}`)),
          h("label", { class: "option" }, h("input", { type: "radio", name: "which", onchange: () => (onlyTicked = true) }), h("span", {}, `Only the ${plural(ticked.length, "ticked file")}`)),
        ),
      h(
        "label",
        { class: "field" },
        h("span", { class: "small muted" }, "Name, so you recognize it later"),
        h("input", {
          type: "text",
          name: "stash-name",
          placeholder: `Changes on ${o.branch}`,
          oninput: (e: Event) => (name = (e.target as HTMLInputElement).value),
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === "Enter") close({ name, onlyTicked: onlyTicked || !!only });
          },
        }),
      ),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Cancel"), h("button", { class: "btn primary", onclick: () => close({ name, onlyTicked: onlyTicked || !!only }) }, icon("box", 16), forSwitch ? "Stash and switch" : "Stash")),
    );
  }, null);
  if (!choice) return false;
  const done = await run("stash", async () => {
    await api.gitStashPush(choice.name, choice.onlyTicked ? ticked : null);
    return true;
  });
  if (done) {
    g.picks = [];
    toast("Stashed your changes.");
  }
  return !!done;
}

async function popStash(s: Stash) {
  const done = await run("stash", async () => {
    await api.gitStashPop(s.id);
    return true;
  });
  if (done) {
    g.tab = "changes";
    if (s.files[0]) g.sel = s.files[0].path;
    loadSelected();
    rerender();
    toast(`Brought back "${s.name}".`);
  }
}

async function dropStash(s: Stash) {
  const ok = await confirmDialog(`Delete "${s.name}"?`, `The ${plural(s.files.length, "stashed change")} are gone for good after this.`, "Delete stash", true);
  if (!ok) return;
  const done = await run("stash", async () => {
    await api.gitStashDrop(s.id);
    return true;
  });
  if (done) toast("Deleted the stash.");
}

/// Switches to a pull request's branch, which may not be on this computer yet, the way the hub's
/// branch list does it (it asks about uncommitted changes). Pull requests from forks were
/// refused before this is offered.
async function checkoutPr(_number: number, branch: string) {
  const app = hub().app;
  if (typeof app.switchBranch !== "function") {
    toast("Update UE Dev Hub to switch to a pull request's branch from here.", "error");
    return;
  }
  try {
    await app.switchBranch(branch);
  } catch (e) {
    toast(errorText(e), "error");
  }
}

setLockPage({
  locks: () => g.locks,
  setLocks: (locks) => {
    g.locks = locks;
    rerender();
  },
  reloadLocks: () => loadLocks(),
  changed: () => new Set(g.overview?.files.map((f) => f.path) ?? []),
  branchState: () => (g.overview ? [g.overview.branch, g.overview.ahead, g.overview.incoming, g.overview.landed, g.history?.own[0] ?? ""].join("|") : ""),
  branches: () => (g.overview ? [g.overview.baseBranch, ...g.overview.branches.filter((b) => b !== g.overview!.baseBranch)] : []),
  fileHistory: (path) => openFileHistory(path),
  reveal: (path) => revealFile(path),
  show: () => {
    g.tab = "locks";
    loadLockData();
    rerender();
  },
});
setPrPage({ blocked: () => blocked(), checkout: checkoutPr, checkoutCommit: (hash, subject, pr) => checkoutCommit(hash, subject, pr) });
onShowPrTab(() => {
  g.tab = "prs";
  rerender();
});

function afterBranchChange() {
  g.history = null;
  g.fileFilter = null;
  g.query = "";
  g.selCommit = null;
  g.picked = [];
  g.undoOffer = null;
  g.diffFor = "";
  if (g.overview?.branch) hub().app.setBranch(g.overview.branch);
}

