// File locks: every lockable file and who holds it, and locking and unlocking many at once. The
// helper talks to GitHub's LFS lock API directly (Git LFS elsewhere), so this needs nothing but
// Git, Git LFS and the sign-in Git already has. To get someone else's file, you send them an
// unlock command (or ask through the team's own tools).
import type { MenuEntry } from "ue-dev-hub-addon-api";
import { api, hub, type FileLock, type LockContext, type LockOutcome } from "./api";
import { confirmDialog, errorText, h, icon, modal, plural, rerender, toast } from "./host";

type View = "locks" | "mine" | "others" | "files";
type Flag = "old" | "orphan" | "unlocked" | "changed";
type SortKey = "path" | "owner" | "locked";

/// A lockable file in this checkout, a lock, or both.
interface Item {
  path: string;
  lock?: FileLock;
  /// The file is in this checkout.
  here: boolean;
}

/// Files a single call locks or unlocks, so the bar can count up while a big batch runs. The
/// helper works on several of them at once.
const CHUNK = 32;
/// Rows drawn at first. Searching narrows the list; "Show more" draws the next ones.
const ROWS = 300;
/// Locks older than this are called out, since they're often forgotten.
const OLD_DAYS = 30;
/// File type chips shown at most.
const TYPES = 12;
const TREE_INDENT = 16;

const k = {
  files: null as string[] | null,
  filesError: null as string | null,
  ctx: null as LockContext | null,
  /// The branch "Not on <branch>" compares with, its files, and what went wrong reading them.
  branch: null as string | null,
  branchFiles: null as Set<string> | null,
  branchFor: "",
  branchError: null as string | null,
  /// Files your unmerged commits change on any of your branches, files with uncommitted changes in
  /// any worktree, for which state of the branch they were read, and why they couldn't be. Null
  /// while unknown: then no lock counts as idle.
  committed: null as Set<string> | null,
  uncommitted: null as Set<string> | null,
  committedFor: "",
  committedError: null as string | null,
  /// Every branch name for the picker, whether it's open, and its search.
  branchNames: null as string[] | null,
  branchMenu: false,
  /// Where the branch list opens: under the chip, wider than the filter column.
  branchAt: { left: 0, top: 0 },
  branchQuery: "",
  view: null as View | null,
  query: "",
  flags: new Set<Flag>(),
  people: new Set<string>(),
  types: new Set<string>(),
  /// Picked paths, and the one a Shift range starts from.
  sel: new Set<string>(),
  anchor: null as string | null,
  limit: ROWS,
  mode: null as "list" | "tree" | null,
  closed: new Set<string>(),
  sort: { key: "path" as SortKey, dir: 1 },
  /// GitHub pictures by login, and the logins already asked for.
  avatars: {} as Record<string, string | null>,
  askedAvatars: new Set<string>(),
  /// The filter column on narrow windows.
  sideOpen: false,
  /// The batch that's running, for the bar that counts up.
  progress: null as { label: string; done: number; total: number } | null,
  token: 0,
};

/// What the tab needs from the Git page.
let page = {
  locks: () => [] as FileLock[],
  setLocks: (_locks: FileLock[]) => {},
  reloadLocks: async () => {},
  /// Paths with uncommitted changes.
  changed: () => new Set<string>(),
  /// Changes whenever the branch's commits may have: another branch, a commit, an update.
  branchState: () => "",
  /// The base branch, then the other local branches.
  branches: () => [] as string[],
  fileHistory: (_path: string) => {},
  reveal: (_path: string) => {},
  /// Opens the Locks tab.
  show: () => {},
};

export function setLockPage(hooks: typeof page) {
  page = hooks;
}

export function resetLocks() {
  Object.assign(k, { files: null, filesError: null, ctx: null, branchFiles: null, branchFor: "", branchError: null, committed: null, uncommitted: null, committedFor: "", committedError: null, query: "", sel: new Set(), anchor: null, limit: ROWS, progress: null });
  k.token++;
  rowCache.clear();
}

// ---------- Small pieces ----------

const me = () => k.ctx?.me ?? "";
const same = (a: string, b: string) => !!a && a.toLowerCase() === b.toLowerCase();
/// How a person shows: their GitHub login, the name locks carry.
export const nameOf = (login: string) => login;
const fileName = (p: string) => p.split("/").pop() ?? p;
const dirName = (p: string) => p.split("/").slice(0, -1).join("/");
const ext = (p: string) => {
  const n = fileName(p);
  const i = n.lastIndexOf(".");
  return i > 0 ? n.slice(i + 1).toLowerCase() : "";
};

/// "3h", "4d", "2w": short, for rows.
function age(iso: string) {
  const t = Date.parse(iso);
  if (!t) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 60) return `${Math.floor(s / 604800)}w`;
  if (s < 86400 * 365) return `${Math.floor(s / 2629800)}mo`;
  return `${Math.floor(s / 31557600)}y`;
}
const isOld = (l: FileLock) => Date.now() - Date.parse(l.lockedAt) > OLD_DAYS * 86400_000;
const dateText = (iso: string) => (Date.parse(iso) ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

const view = (): View => (k.view ??= hub().storage?.get<View>("locksView") ?? "locks");
const mode = (): "list" | "tree" => (k.mode ??= hub().storage?.get<string>("locksMode") === "tree" ? "tree" : "list");
/// The team's base branch, like develop.
const baseName = () => page.branches()[0] || "the base branch";
/// The base branch until another is picked. Empty until the Git page knows its branches.
const branch = () => k.branch ?? page.branches()[0] ?? "";

// ---------- Loading ----------

/// Lockable files, who you are and the branch's files. Locks themselves load with the Git page.
export async function loadLockData() {
  const token = k.token;
  const files = api.lockableFiles().then(
    (f) => {
      if (token !== k.token) return;
      k.files = f;
      k.filesError = null;
    },
    (e) => {
      if (token === k.token) k.filesError = errorText(e);
    },
  );
  // Asked every time: someone can be made an admin while the hub is open.
  const ctx = api.lockContext().then(
    (c) => {
      if (token === k.token) k.ctx = c;
    },
    () => {},
  );
  const names = api.branchNames().then(
    (b) => {
      if (token === k.token) k.branchNames = b;
    },
    () => {},
  );
  await Promise.all([files, ctx, names, loadBranchFiles(true), loadCommitted(true)]);
  rerender();
}

/// Files your unmerged commits change, on this branch or any other, and uncommitted changes in
/// every worktree. A lock on one is in use until that branch is merged.
async function loadCommitted(force = false) {
  const state = page.branchState();
  if (!force && k.committedFor === state) return;
  const token = k.token;
  k.committedFor = state;
  try {
    const found = await api.branchChanges();
    if (token !== k.token || k.committedFor !== state) return;
    k.committed = new Set(found.committed);
    k.uncommitted = new Set(found.uncommitted);
    k.committedError = null;
  } catch (e) {
    if (token !== k.token || k.committedFor !== state) return;
    k.committed = null;
    k.uncommitted = null;
    k.committedError = errorText(e);
  }
  rerender();
}

/// Files with uncommitted changes, here or in another worktree.
function uncommitted(): Set<string> {
  const changed = page.changed();
  return k.uncommitted ? new Set([...changed, ...k.uncommitted]) : changed;
}

/// Files you're working on: uncommitted changes in any worktree, plus what your unmerged commits
/// change.
function inUse(): Set<string> {
  if (page.branchState() !== k.committedFor) loadCommitted();
  const changed = uncommitted();
  return k.committed ? new Set([...changed, ...k.committed]) : changed;
}

async function loadBranchFiles(force = false) {
  const b = branch();
  if (!b || (!force && k.branchFor === b)) return;
  const token = k.token;
  k.branchFor = b;
  try {
    const files = await api.filesOn(b);
    if (token !== k.token || k.branchFor !== b) return;
    k.branchFiles = new Set(files);
    k.branchError = null;
  } catch (e) {
    if (token !== k.token || k.branchFor !== b) return;
    k.branchFiles = null;
    k.branchError = errorText(e);
  }
  rerender();
}

/// Loads the pictures of these GitHub logins (lock owners, pull request authors), once.
export function loadAvatars(logins: string[]) {
  const missing = [...new Set(logins)].filter((l) => l && !k.askedAvatars.has(l));
  if (!missing.length) return;
  for (const l of missing) k.askedAvatars.add(l);
  api.lockAvatars(missing).then(
    (pics) => {
      Object.assign(k.avatars, pics);
      rowCache.clear();
      rerender();
    },
    () => {},
  );
}

// ---------- What's what ----------

let itemsMemo: { locks: FileLock[]; files: string[] | null; items: Item[] } | null = null;

function items(): Item[] {
  const locks = page.locks();
  if (itemsMemo && itemsMemo.locks === locks && itemsMemo.files === k.files) return itemsMemo.items;
  const byPath = new Map<string, Item>();
  const files = new Set(k.files ?? []);
  for (const l of locks) byPath.set(l.path, { path: l.path, lock: l, here: !k.files || files.has(l.path) });
  for (const f of k.files ?? []) if (!byPath.has(f)) byPath.set(f, { path: f, here: true });
  const list = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  itemsMemo = { locks, files: k.files, items: list };
  return list;
}

const lockable = () => new Set(k.files ?? []);

/// Whether `path` is marked lockable. Before the list has loaded, nothing is.
export function isLockable(path: string): boolean {
  return k.files?.includes(path) ?? false;
}

/// A lock on a file the compared branch doesn't have.
const orphan = (it: Item) => !!it.lock && !!k.branchFiles && !k.branchFiles.has(it.path);

/// The tab's badge: how many files you hold.
export function lockBadgeCount(): number {
  return page.locks().filter((l) => l.mine).length;
}

// ---------- Filters ----------

interface Query {
  terms: string[];
  not: string[];
  owners: string[];
  exts: string[];
}

function parseQuery(q: string): Query {
  const out: Query = { terms: [], not: [], owners: [], exts: [] };
  for (const raw of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (raw.startsWith("-") && raw.length > 1) out.not.push(raw.slice(1));
    else if (raw.startsWith("@") && raw.length > 1) out.owners.push(raw.slice(1));
    else if (raw.startsWith("owner:")) out.owners.push(raw.slice(6));
    else if (raw.startsWith("ext:")) out.exts.push(raw.slice(4).replace(/^\./, ""));
    else if (/^\.[a-z0-9]+$/.test(raw)) out.exts.push(raw.slice(1));
    else out.terms.push(raw);
  }
  return out;
}

function matches(it: Item, q: Query) {
  const path = it.path.toLowerCase();
  const owner = it.lock ? it.lock.owner.toLowerCase() : "";
  if (q.not.some((t) => path.includes(t))) return false;
  if (q.owners.length && !q.owners.some((o) => owner.includes(o) || (o === "me" && it.lock?.mine))) return false;
  if (q.exts.length && !q.exts.includes(ext(it.path))) return false;
  return q.terms.every((t) => path.includes(t) || owner.includes(t));
}

function inView(it: Item, v: View) {
  if (v === "files") return it.here || !!it.lock;
  if (!it.lock) return false;
  if (v === "mine") return it.lock.mine;
  if (v === "others") return !it.lock.mine;
  return true;
}

function flagOk(it: Item, f: Flag, changed: Set<string>) {
  if (f === "old") return !!it.lock && isOld(it.lock);
  if (f === "orphan") return orphan(it);
  if (f === "unlocked") return !it.lock;
  return changed.has(it.path);
}

/// The flags that make sense for the view: "Unlocked only" only lists files.
const flagsFor = (v: View): Flag[] => (v === "files" ? ["unlocked", "changed", "old", "orphan"] : ["old", "orphan", "changed"]);

/// Items that pass everything except `skip`, so the people and type lists can count what picking
/// one more would show.
function filtered(skip?: "people" | "types"): Item[] {
  const v = view();
  const q = parseQuery(k.query);
  const changed = inUse();
  const flags = [...k.flags].filter((f) => flagsFor(v).includes(f));
  return items().filter(
    (it) =>
      inView(it, v) &&
      flags.every((f) => flagOk(it, f, changed)) &&
      (skip === "people" || !k.people.size || (!!it.lock && k.people.has(it.lock.owner))) &&
      (skip === "types" || !k.types.size || k.types.has(ext(it.path))) &&
      matches(it, q),
  );
}

function sorted(list: Item[]): Item[] {
  const { key, dir } = k.sort;
  if (key === "path") return dir === 1 ? list : [...list].reverse();
  const val = (it: Item) => (key === "owner" ? it.lock?.owner.toLowerCase() : it.lock?.lockedAt) ?? null;
  // Unlocked files go last either way.
  return [...list].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    if (x === null || y === null) return x === y ? a.path.localeCompare(b.path) : x === null ? 1 : -1;
    return (x < y ? -1 : x > y ? 1 : a.path.localeCompare(b.path)) * dir;
  });
}

function shown(): Item[] {
  return sorted(filtered());
}

const filtersOn = () => k.flags.size + k.people.size + k.types.size + (k.query ? 1 : 0);

function clearFilters() {
  k.flags.clear();
  k.people.clear();
  k.types.clear();
  k.query = "";
  k.limit = ROWS;
  rerender();
}

// ---------- Selection ----------

/// Paths in the order the list shows them right now, for Shift ranges.
let order: string[] = [];

const picked = () => items().filter((it) => k.sel.has(it.path));

/// A click adds or removes the file, like Ctrl+click elsewhere. Shift picks everything between.
function pick(e: MouseEvent, path: string) {
  if (e.shiftKey && k.anchor) {
    const a = order.indexOf(k.anchor);
    const b = order.indexOf(path);
    if (a >= 0 && b >= 0) {
      const on = !k.sel.has(path) || k.sel.has(k.anchor);
      for (const p of order.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? k.sel.add(p) : k.sel.delete(p);
      k.anchor = path;
      rerender();
      return;
    }
  }
  if (k.sel.has(path)) k.sel.delete(path);
  else k.sel.add(path);
  k.anchor = path;
  rerender();
}

function setPicked(paths: string[], on: boolean) {
  for (const p of paths) on ? k.sel.add(p) : k.sel.delete(p);
  rerender();
}

function clearSel() {
  k.sel.clear();
  rerender();
}

// ---------- Doing things ----------

/// Runs a batch in chunks, so the bar counts up and one slow file doesn't hold up the rest.
async function batch<T>(label: string, list: T[], call: (chunk: T[]) => Promise<LockOutcome[]>): Promise<LockOutcome[]> {
  if (k.progress) {
    toast(`Wait for ${k.progress.label.toLowerCase()} to finish.`, "error");
    return [];
  }
  k.progress = { label, done: 0, total: list.length };
  rerender();
  const out: LockOutcome[] = [];
  try {
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      try {
        out.push(...(await call(part)));
      } catch (e) {
        out.push(...part.map((p) => ({ key: String(typeof p === "string" ? p : (p as FileLock).id), ok: false, error: errorText(e), lock: null })));
      }
      k.progress.done = Math.min(list.length, i + CHUNK);
      rerender();
    }
  } finally {
    k.progress = null;
  }
  return out;
}

/// Shows what couldn't be done, file by file.
function results(title: string, failed: { path: string; error: string }[]) {
  if (!failed.length) return;
  modal<void>(
    (close) =>
      h(
        "div",
        { class: "card wide-card" },
        h("h2", {}, title),
        h("div", { class: "lock-results" }, ...failed.map((f) => h("div", { class: "lock-result" }, h("span", { class: "mono ellipsis", title: f.path }, f.path), h("span", { class: "small redtext" }, f.error)))),
        h("div", { class: "actions end" }, h("button", { class: "btn primary", onclick: () => close() }, "OK")),
      ),
    undefined,
  );
}

export async function lockFiles(paths: string[]) {
  if (!paths.length) return;
  const out = await batch(paths.length === 1 ? "Locking" : `Locking ${paths.length} files`, paths, (p) => api.lock(p));
  const added = out.filter((o) => o.ok && o.lock).map((o) => o.lock!);
  if (added.length) page.setLocks([...page.locks().filter((l) => !added.some((a) => a.path === l.path)), ...added]);
  const ok = out.filter((o) => o.ok).length;
  if (ok) toast(ok === 1 ? `Locked ${fileName(paths[0])}.` : `Locked ${ok} files.`);
  results(`${plural(out.length - ok, "file")} couldn't be locked`, out.filter((o) => !o.ok).map((o) => ({ path: o.key, error: o.error ?? "" })));
  await page.reloadLocks();
}

/// Unlocks your own locks, and others' by force (GitHub allows that only for admins).
export async function unlockLocks(locks: FileLock[]) {
  if (!locks.length) return;
  const theirs = locks.filter((l) => !l.mine);
  if (theirs.length && !(await confirmForce(locks))) return;
  // Your locks on files with uncommitted changes stay: once unlocked, someone else could lock and
  // change them, and the changes would clash. Git LFS refuses those too, unless forced.
  const changed = uncommitted();
  const dirty = locks.filter((l) => l.mine && changed.has(l.path));
  const dirtyResults = dirty.map((l) => ({ path: l.path, error: "Has uncommitted changes. Commit and push them, or discard them, before you unlock." }));
  locks = locks.filter((l) => !dirty.includes(l));
  if (!locks.length) return results(dirty.length === 1 ? `${fileName(dirty[0].path)} stays locked` : `These ${dirty.length} files stay locked`, dirtyResults);
  const mine = locks.filter((l) => l.mine);
  if (mine.length && !k.committed) {
    const go = await confirmDialog(
      k.committedError ? "Couldn't check your branches" : "Still checking your branches",
      `${k.committedError ? `${k.committedError}\n\n` : ""}Your commits that aren't on ${baseName()} yet may still change ${mine.length === 1 ? "this file" : "these files"}. Once you unlock, someone else can change ${mine.length === 1 ? "it" : "them"} before your branch is merged, and the changes may clash.`,
      "Unlock anyway",
      true,
    );
    if (!go) return;
  }
  const merging = mine.filter((l) => k.committed?.has(l.path));
  if (merging.length) {
    const go = await confirmDialog(
      merging.length === 1 ? `Your branch changes ${fileName(merging[0].path)}` : `Your branch changes ${merging.length} of these files`,
      `Commits on your branch change ${merging.length === 1 ? "it" : "them"}, and they aren't on ${baseName()} yet. Once you unlock, someone else can change ${merging.length === 1 ? "it" : "them"} before your branch is merged, and the changes may clash.`,
      "Unlock anyway",
      true,
    );
    if (!go) return;
  }
  const byId = new Map(locks.map((l) => [l.id, l]));
  const label = locks.length === 1 ? "Unlocking" : `Unlocking ${locks.length} files`;
  const out = await batch(label, locks, async (part) => {
    const own = part.filter((l) => l.mine);
    const forced = part.filter((l) => !l.mine);
    const res: LockOutcome[] = [];
    const paths = Object.fromEntries(part.filter((l) => l.mine).map((l) => [l.id, l.path]));
    if (own.length) res.push(...(await api.unlock(own.map((l) => l.id), false, paths)));
    if (forced.length) res.push(...(await api.unlock(forced.map((l) => l.id), true, paths)));
    return res;
  });
  const gone = new Set(out.filter((o) => o.ok).map((o) => o.key));
  if (gone.size) page.setLocks(page.locks().filter((l) => !gone.has(l.id)));
  if (gone.size) toast(gone.size === 1 ? `Unlocked ${fileName(byId.get([...gone][0])?.path ?? "")}.` : `Unlocked ${gone.size} files.`);
  results(`${plural(out.length - gone.size + dirty.length, "file")} couldn't be unlocked`, [...dirtyResults, ...out.filter((o) => !o.ok).map((o) => ({ path: byId.get(o.key)?.path ?? o.key, error: o.error ?? "" }))]);
  for (const l of locks) if (gone.has(l.id)) k.sel.delete(l.path);
  await page.reloadLocks();
}

function groupByOwner(locks: FileLock[]) {
  const m = new Map<string, FileLock[]>();
  for (const l of locks) m.set(l.owner, [...(m.get(l.owner) ?? []), l]);
  return [...m.entries()].sort((a, b) => nameOf(a[0]).localeCompare(nameOf(b[0])));
}

function confirmForce(locks: FileLock[]): Promise<boolean> {
  const theirs = locks.filter((l) => !l.mine);
  const mine = locks.length - theirs.length;
  return modal<boolean>(
    (close) =>
      h(
        "div",
        { class: "card wide-card" },
        h("h2", {}, theirs.length === 1 ? `Unlock ${nameOf(theirs[0].owner)}'s lock?` : `Unlock ${theirs.length} locks held by others?`),
        h("p", { class: "muted" }, "If they have uncommitted changes to these files, they'll have to merge or redo them. Only do this when they can't release the files themselves.", mine ? ` Your own ${plural(mine, "lock")} will be released too.` : ""),
        h(
          "div",
          { class: "lock-groups" },
          ...groupByOwner(theirs).map(([owner, ls]) =>
            h("div", { class: "col gap-xs" }, h("strong", { class: "small" }, `${nameOf(owner)} · ${plural(ls.length, "file")}`), ...ls.slice(0, 8).map((l) => h("span", { class: "mono small muted ellipsis" }, l.path)), ls.length > 8 && h("span", { class: "small muted" }, `and ${ls.length - 8} more`)),
          ),
        ),
        h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), h("button", { class: "btn danger", onclick: () => close(true) }, `Unlock ${locks.length}`)),
      ),
    false,
  );
}

// ---------- Unlock commands ----------

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,126}$/;

/// One `git lfs unlock --id=…` line per lock. IDs, never paths, so nothing in a file name can do
/// anything in a shell.
export function unlockCommands(locks: FileLock[]): string {
  return locks
    .filter((l) => SAFE_ID.test(l.id))
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((l) => `git lfs unlock --id=${l.id}`)
    .join("\n");
}

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch (e) {
    toast(errorText(e), "error");
  }
}

/// Copies the commands that release `locks`, for sending to their owners.
export function copyUnlockCommands(locks: FileLock[]) {
  const groups = groupByOwner(locks.filter((l) => !l.mine));
  if (!groups.length) return;
  if (groups.length === 1) {
    copyText(unlockCommands(groups[0][1]), `Copied the unlock command for ${nameOf(groups[0][0])}. Send it to them.`);
    return;
  }
  modal<void>(
    (close) =>
      h(
        "div",
        { class: "card wide-card" },
        h("h2", {}, "Unlock commands"),
        h("p", { class: "muted" }, "Send each person their command. They run it anywhere in the project, or paste it into the Locks tab with Run unlock command."),
        ...groups.map(([owner, ls]) => {
          const text = unlockCommands(ls);
          return h(
            "div",
            { class: "cmd-group" },
            h("div", { class: "row between" }, h("strong", {}, `${nameOf(owner)} · ${plural(ls.length, "file")}`), h("button", { class: "btn small", onclick: () => copyText(text, `Copied ${nameOf(owner)}'s command.`) }, icon("copy", 14), "Copy")),
            h("pre", { class: "cmd" }, text),
          );
        }),
        h(
          "div",
          { class: "actions end" },
          h("button", { class: "btn", onclick: () => copyText(groups.map(([o, ls]) => `# ${nameOf(o)}\n${unlockCommands(ls)}`).join("\n\n"), "Copied every command.") }, "Copy all"),
          h("button", { class: "btn primary", onclick: () => close() }, "Done"),
        ),
      ),
    undefined,
  );
}

/// The paths and lock IDs in pasted `git lfs unlock` commands. Nothing is run: the page unlocks
/// what it finds through Git LFS itself.
export function parseUnlockCommands(text: string): { ids: string[]; paths: string[] } {
  const ids: string[] = [];
  const paths: string[] = [];
  const joined = text.replace(/[\\`]\r?\n/g, " ");
  for (const stmt of joined.split(/\r?\n|&&|\|\||;/)) {
    const words = [...stmt.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    let i = words.findIndex((w, n) => (w === "lfs" && words[n - 1]?.toLowerCase().replace(/\.exe$/, "") === "git") || /^git-lfs(\.exe)?$/i.test(w));
    if (i < 0) continue;
    i += 1;
    if (words[i] !== "unlock") continue;
    for (let n = i + 1; n < words.length; n++) {
      const w = words[n];
      if (w === "--id" || w === "-i") ids.push(words[++n] ?? "");
      else if (w.startsWith("--id=")) ids.push(w.slice(5));
      else if (w === "-r" || w === "--remote") n++;
      else if (w.startsWith("-")) continue;
      else paths.push(w.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, ""));
    }
  }
  return { ids: ids.filter((id) => SAFE_ID.test(id)), paths: paths.filter(Boolean) };
}

async function runCommandDialog() {
  let text = "";
  try {
    text = await navigator.clipboard.readText();
  } catch {
    // No clipboard access: the box starts empty.
  }
  const locks = page.locks();
  const find = (t: string) => {
    const { ids, paths } = parseUnlockCommands(t);
    const found = new Map<string, FileLock>();
    const missing: string[] = [];
    for (const id of ids) {
      const l = locks.find((x) => x.id === id);
      l ? found.set(l.id, l) : missing.push(`ID ${id}`);
    }
    for (const p of paths) {
      const l = locks.find((x) => x.path.toLowerCase() === p.toLowerCase());
      l ? found.set(l.id, l) : missing.push(p);
    }
    return { found: [...found.values()], missing };
  };
  const chosen = await modal<FileLock[] | null>((close) => {
    let current = find(text);
    let alsoTheirs = false;
    const list = h("div", { class: "lock-results" });
    const summary = h("p", { class: "small muted" });
    const go = h("button", { class: "btn primary", onclick: () => close(current.found.filter((l) => l.mine || alsoTheirs)) }) as HTMLButtonElement;
    const theirsBox = h("label", { class: "option" }, h("input", { type: "checkbox", onchange: (e: Event) => ((alsoTheirs = (e.target as HTMLInputElement).checked), paint()) }), h("span", {}, ""));
    const paint = () => {
      const mine = current.found.filter((l) => l.mine);
      const theirs = current.found.filter((l) => !l.mine);
      list.replaceChildren(
        ...mine.map((l) => h("div", { class: "lock-result" }, icon("check", 14), h("span", { class: "mono ellipsis grow" }, l.path), h("span", { class: "small muted" }, "yours"))),
        ...theirs.map((l) => h("div", { class: "lock-result" }, icon("alert", 14), h("span", { class: "mono ellipsis grow" }, l.path), h("span", { class: "small redtext" }, nameOf(l.owner)))),
        ...current.missing.map((p) => h("div", { class: "lock-result muted" }, h("span", { class: "q" }, "?"), h("span", { class: "mono ellipsis grow" }, p), h("span", { class: "small" }, "not locked"))),
      );
      summary.textContent = current.found.length || current.missing.length ? `${mine.length} yours, ${theirs.length} held by others, ${current.missing.length} not locked` : "Paste a git lfs unlock command.";
      theirsBox.style.display = theirs.length && k.ctx?.admin ? "" : "none";
      theirsBox.querySelector("span")!.textContent = `Also unlock the ${plural(theirs.length, "lock")} held by others (you're an admin)`;
      const n = mine.length + (alsoTheirs && k.ctx?.admin ? theirs.length : 0);
      go.textContent = n ? `Unlock ${n}` : "Unlock";
      go.disabled = n === 0;
    };
    paint();
    return h(
      "div",
      { class: "card wide-card" },
      h("h2", {}, "Run unlock command"),
      h("p", { class: "muted" }, "Paste the command a teammate sent you. Nothing runs in a shell: the page reads the files out of it and unlocks them through Git LFS."),
      h("textarea", { class: "mono cmd-input", rows: 4, name: "unlock-cmd", placeholder: 'git lfs unlock --id=1234567\ngit lfs unlock "Content/Maps/Forest.umap"', value: text, oninput: (e: Event) => ((current = find((e.target as HTMLTextAreaElement).value)), paint()) }),
      summary,
      list,
      theirsBox,
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Cancel"), go),
    );
  }, null);
  if (chosen?.length) await unlockLocks(chosen);
}

// ---------- People ----------

function initials(login: string) {
  return login.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
}

function hue(login: string) {
  let n = 0;
  for (const c of login) n = (n * 31 + c.charCodeAt(0)) % 360;
  return n;
}

/// The person's GitHub picture, or their initials until it's there.
export function face(login: string, size = 16) {
  const src = k.avatars[login];
  return src
    ? h("img", { class: "face", src, alt: "", style: `width:${size}px;height:${size}px` })
    : h("span", { class: "face", style: `width:${size}px;height:${size}px;--h:${hue(login)}` }, initials(login).slice(0, size < 18 ? 1 : 2));
}

function ownerPill(login: string) {
  const mine = same(login, me());
  return h("span", { class: `lock ${mine ? "mine" : "theirs"} owner`, title: `@${login}` }, face(login), mine ? "You" : nameOf(login));
}

// ---------- Rows ----------

/// Rows by key, reused between repaints so a long list isn't rebuilt on every click.
const rowCache = new Map<string, { state: string; el: HTMLElement }>();

function rowState(it: Item, extra: string) {
  const l = it.lock;
  return [extra, l?.id, l?.owner, k.sel.has(it.path), it.here, orphan(it), l ? age(l.lockedAt) : "", l ? !!k.avatars[l.owner] : ""].join("|");
}

function tags(it: Item) {
  return [
    orphan(it) && h("span", { class: "tag ghost", title: `${branch()} doesn't have this file. It may be deleted, renamed, or only exist on another branch.` }, `not on ${branch()}`),
    !it.here && !orphan(it) && h("span", { class: "tag ghost", title: "This file isn't in your checkout." }, "not here"),
    uncommitted().has(it.path)
      ? h("span", { class: "tag changed", title: "You have uncommitted changes to this file, here or in another worktree" }, "changed")
      : k.committed?.has(it.path) && h("span", { class: "tag changed", title: `Your commits on this or another branch change this file, and they aren't on ${baseName()} yet` }, "in your commits"),
  ];
}

function rowEvents(it: Item) {
  return {
    onclick: (e: MouseEvent) => pick(e, it.path),
    oncontextmenu: (e: MouseEvent) => hub().ui.contextMenu(e, menuFor(k.sel.has(it.path) ? picked() : [it])),
  };
}

function tickBox(it: Item) {
  return h("span", { class: "tick" }, h("input", { type: "checkbox", checked: k.sel.has(it.path), "aria-label": `Pick ${fileName(it.path)}`, tabindex: -1 }));
}

function lockIcon(l: FileLock | undefined) {
  return h("span", { class: `lock-ico ${l ? (l.mine ? "mine" : "theirs") : "free"}`, title: l ? (l.mine ? "Locked by you" : `Locked by ${l.owner}`) : "Not locked" }, icon(l ? "lock" : "unlock", 14));
}

function ageCell(l: FileLock | undefined) {
  return h("span", { class: `age ${l && isOld(l) ? "old" : ""}`, title: l ? `Locked ${dateText(l.lockedAt)}` : "" }, l ? age(l.lockedAt) : "");
}

function listRow(it: Item) {
  const state = rowState(it, "list");
  const cached = rowCache.get(`list:${it.path}`);
  if (cached?.state === state) return cached.el;
  const l = it.lock;
  const el = h(
    "div",
    { class: `lock-row ${k.sel.has(it.path) ? "on" : ""}`, title: it.path, ...rowEvents(it) },
    tickBox(it),
    lockIcon(l),
    h("span", { class: "lock-name" }, h("span", { class: "n" }, fileName(it.path)), h("span", { class: "d" }, dirName(it.path))),
    ...tags(it),
    h("span", { class: "owner-cell" }, l && ownerPill(l.owner)),
    ageCell(l),
  );
  rowCache.set(`list:${it.path}`, { state, el });
  return el;
}

// ---------- The tree ----------

interface Dir {
  name: string;
  path: string;
  dirs: Map<string, Dir>;
  files: Item[];
}

/// Like the Changes tree: a folder holding only one folder shows as one row with it.
function buildTree(list: Item[]): Dir {
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [] };
  for (const it of list) {
    let node = root;
    const parts = it.path.split("/");
    parts.slice(0, -1).forEach((part, i) => {
      let next = node.dirs.get(part);
      if (!next) node.dirs.set(part, (next = { name: part, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] }));
      node = next;
    });
    node.files.push(it);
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

const itemsIn = (d: Dir): Item[] => [...d.files, ...[...d.dirs.values()].flatMap(itemsIn)];

function toggleDir(path: string) {
  if (k.closed.has(path)) k.closed.delete(path);
  else k.closed.add(path);
  rerender();
}

function folderRow(d: Dir, depth: number) {
  const inside = itemsIn(d);
  const on = inside.filter((i) => k.sel.has(i.path)).length;
  const all = on === inside.length && on > 0;
  const open = !k.closed.has(d.path);
  const box = h("input", { type: "checkbox", checked: all, "aria-label": `Pick everything in ${d.name}`, onchange: () => setPicked(inside.map((i) => i.path), !all) });
  if (on && !all) queueMicrotask(() => ((box as HTMLInputElement).indeterminate = true));
  const locks = inside.filter((i) => i.lock).length;
  return h(
    "div",
    {
      class: "tree-row dir",
      title: d.path,
      onclick: () => toggleDir(d.path),
      oncontextmenu: (e: MouseEvent) => hub().ui.contextMenu(e, menuFor(inside)),
    },
    h("label", { class: "tick", onclick: (e: Event) => e.stopPropagation() }, box),
    h("span", { class: "tree-indent", style: `width: ${depth * TREE_INDENT}px` }),
    h("span", { class: `tree-chev ${open ? "open" : ""}` }, icon("chevronDown", 14)),
    h("span", { class: "tree-name" }, d.name),
    h("span", { class: "tree-count" }, on ? `${on}/${inside.length}` : view() === "files" && locks ? `${inside.length} · ${locks} locked` : String(inside.length)),
  );
}

function treeFileRow(it: Item, depth: number) {
  const state = rowState(it, `tree${depth}`);
  const cached = rowCache.get(`tree:${it.path}`);
  if (cached?.state === state) return cached.el;
  const l = it.lock;
  const el = h(
    "div",
    { class: `tree-row lock-tree-row ${k.sel.has(it.path) ? "on" : ""}`, title: it.path, ...rowEvents(it) },
    tickBox(it),
    h("span", { class: "tree-indent", style: `width: ${depth * TREE_INDENT}px` }),
    h("span", { class: "tree-chev" }),
    lockIcon(l),
    h("span", { class: "tree-name" }, fileName(it.path)),
    ...tags(it),
    h("span", { class: "owner-cell" }, l && ownerPill(l.owner)),
    ageCell(l),
  );
  rowCache.set(`tree:${it.path}`, { state, el });
  return el;
}

function treeRows(node: Dir, depth: number, out: HTMLElement[], budget: { left: number }) {
  for (const d of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))) {
    if (budget.left <= 0) return;
    out.push(folderRow(d, depth));
    if (!k.closed.has(d.path)) treeRows(d, depth + 1, out, budget);
  }
  for (const it of [...node.files].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path), undefined, { sensitivity: "base" }))) {
    if (budget.left-- <= 0) return;
    order.push(it.path);
    out.push(treeFileRow(it, depth));
  }
}

function allDirs(d: Dir): string[] {
  return [...d.dirs.values()].flatMap((c) => [c.path, ...allDirs(c)]);
}

// ---------- Menus ----------

function menuFor(sel: Item[]): MenuEntry[] {
  const locks = sel.map((i) => i.lock).filter((l): l is FileLock => !!l);
  const mine = locks.filter((l) => l.mine);
  const theirs = locks.filter((l) => !l.mine);
  const free = sel.filter((i) => !i.lock && i.here).map((i) => i.path);
  const one = sel.length === 1 ? sel[0] : null;
  return [
    free.length > 0 && { label: free.length === 1 ? "Lock" : `Lock ${free.length} files`, disabled: !!k.progress, onClick: () => lockFiles(free) },
    mine.length > 0 && { label: mine.length === 1 ? "Unlock" : `Unlock ${mine.length} of yours`, disabled: !!k.progress, onClick: () => unlockLocks(mine) },
    theirs.length > 0 && { label: theirs.length === 1 ? "Copy unlock command" : "Copy unlock commands", onClick: () => copyUnlockCommands(theirs) },
    theirs.length > 0 && !!k.ctx?.admin && { label: theirs.length === 1 ? "Force unlock..." : `Force unlock ${theirs.length}...`, danger: true, onClick: () => unlockLocks(theirs) },
    "separator",
    sel.some((i) => !k.sel.has(i.path)) && { label: sel.length === 1 ? "Pick" : `Pick all ${sel.length}`, onClick: () => setPicked(sel.map((i) => i.path), true) },
    one?.here && { label: "File history", onClick: () => page.fileHistory(one.path) },
    one?.here && { label: "Show in folder", onClick: () => page.reveal(one.path) },
    { label: sel.length === 1 ? "Copy path" : `Copy ${sel.length} paths`, onClick: () => copyText(sel.map((i) => i.path).join("\n"), sel.length === 1 ? "Copied the path." : `Copied ${sel.length} paths.`) },
  ].filter(Boolean) as MenuEntry[];
}

// ---------- The filter column ----------

function sideSection(title: string, extra: Node | null, ...body: (Node | false | null | undefined | "")[]) {
  return h("div", { class: "side-section" }, h("div", { class: "side-title" }, h("span", { class: "grow" }, title), extra), ...body);
}

function filterSide() {
  const all = items();
  const locks = page.locks();
  const changed = inUse();
  const v = view();
  const setView = (key: View) => {
    k.view = key;
    k.limit = ROWS;
    hub().storage?.set("locksView", key);
    rerender();
  };
  const viewItem = (key: View, label: string, n: number) => h("button", { class: `side-item ${v === key ? "on" : ""}`, onclick: () => setView(key) }, h("span", { class: "grow" }, label), h("span", { class: "side-count" }, n));
  const base = all.filter((it) => inView(it, v));
  const flag = (f: Flag, label: string | Node, title: string) => {
    const n = base.filter((it) => flagOk(it, f, changed)).length;
    const on = k.flags.has(f);
    return h(
      "label",
      { class: `side-flag ${on ? "on" : ""}`, title },
      h("input", { type: "checkbox", checked: on, onchange: () => (on ? k.flags.delete(f) : k.flags.add(f), (k.limit = ROWS), rerender()) }),
      h("span", { class: "grow" }, label),
      h("span", { class: "side-count" }, f === "orphan" && !k.branchFiles ? "…" : n),
    );
  };
  const branchPick = h(
    "button",
    {
      class: `git-branch-chip ${k.branchMenu ? "open" : ""}`,
      title: "Pick the branch to compare with",
      "aria-expanded": k.branchMenu ? "true" : "false",
      onclick: (e: Event) => {
        // Inside the flag's label: opening the list mustn't tick the box.
        e.preventDefault();
        e.stopPropagation();
        k.branchMenu = !k.branchMenu;
        k.branchQuery = "";
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        k.branchAt = { left: Math.max(8, r.left - 40), top: r.bottom + 6 };
        rerender();
        // After the repaint that draws the box; from then on repaints keep the focus there.
        if (k.branchMenu) setTimeout(() => document.querySelector<HTMLInputElement>('input[aria-label="Find a branch"]')?.focus(), 60);
      },
    },
    icon("branch", 12),
    h("span", { class: "ellipsis" }, branch() || "..."),
    icon("chevronDown", 12),
  );
  const people = [...filtered("people").reduce((m, it) => (it.lock ? m.set(it.lock.owner, (m.get(it.lock.owner) ?? 0) + 1) : m), new Map<string, number>())];
  for (const p of k.people) if (!people.some(([o]) => o === p)) people.push([p, 0]);
  people.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const typeCounts = filtered("types").reduce((m, it) => m.set(ext(it.path), (m.get(ext(it.path)) ?? 0) + 1), new Map<string, number>());
  let types = [...typeCounts].sort((a, b) => b[1] - a[1]).slice(0, TYPES);
  for (const t of k.types) if (!types.some(([x]) => x === t)) types.push([t, typeCounts.get(t) ?? 0]);
  types = types.filter(([t]) => t);
  loadAvatars(locks.map((l) => l.owner));
  // The Git page may have learned its branches since this tab first loaded.
  if (branch() && k.branchFor !== branch()) loadBranchFiles();
  const flagLabels: Record<Flag, [string | Node, string]> = {
    old: [`Older than ${OLD_DAYS} days`, "Locks held for a long time, often forgotten"],
    orphan: [h("span", { class: "row gap-xs wrap" }, "Not on", branchPick), "Locks on files the branch doesn't have: deleted, renamed, or only on another branch"],
    unlocked: ["Unlocked only", "Files nobody holds"],
    changed: ["Changed by me", `Files with uncommitted changes, or changed by commits on any of your branches that aren't on ${baseName()} yet`],
  };
  return h(
    "aside",
    { class: `pane lock-side ${k.sideOpen ? "open" : ""}`, "aria-label": "Views and filters" },
    h(
      "div",
      { class: "scroll", "data-keep-scroll": "locks-side" },
      sideSection(
        "Views",
        null,
        viewItem("locks", "All locks", locks.length),
        viewItem("mine", "My locks", locks.filter((l) => l.mine).length),
        viewItem("others", "Others' locks", locks.filter((l) => !l.mine).length),
        viewItem("files", "All lockable files", all.filter((i) => i.here || i.lock).length),
      ),
      sideSection(
        "Filters",
        filtersOn() ? h("button", { class: "link-btn", onclick: clearFilters }, "Clear") : null,
        ...flagsFor(v).flatMap((f) => [flag(f, ...flagLabels[f]), f === "orphan" && k.branchMenu && branchMenu()]),
        k.branchError && h("p", { class: "small redtext" }, k.branchError),
      ),
      people.length > 0 &&
        sideSection(
          "People",
          null,
          ...people.map(([o, n]) =>
            h(
              "button",
              { class: `side-item person ${k.people.has(o) ? "on" : ""}`, title: `@${o}`, onclick: () => (k.people.has(o) ? k.people.delete(o) : k.people.add(o), (k.limit = ROWS), rerender()) },
              face(o, 20),
              h("span", { class: "grow ellipsis" }, same(o, me()) ? `${o} (you)` : o),
              h("span", { class: "side-count" }, n),
            ),
          ),
        ),
      types.length > 0 &&
        sideSection(
          "File types",
          null,
          h(
            "div",
            { class: "type-chips" },
            ...types.map(([t, n]) => h("button", { class: `chip type ${k.types.has(t) ? "on" : ""}`, onclick: () => (k.types.has(t) ? k.types.delete(t) : k.types.add(t), (k.limit = ROWS), rerender()) }, `.${t}`, h("span", { class: "muted" }, n))),
          ),
        ),
    ),
  );
}

/// A branch name that wraps readably in the narrow column: only after "/" or "-", with the
/// prefix (like "feat/") dimmed so each entry starts out clearly.
function branchLabel(name: string, base: boolean) {
  const slash = name.indexOf("/");
  const prefix = slash > 0 ? name.slice(0, slash + 1) : "";
  const rest = name.slice(prefix.length);
  const pieces = rest.split(/(?<=[-/_])/).flatMap((p, i) => (i ? [h("wbr", {}), p] : [p]));
  return h("span", { class: "grow branch-name" }, prefix && h("span", { class: "branch-prefix" }, prefix), h("wbr", {}), ...pieces, base && h("span", { class: "branch-base" }, "base"));
}

/// The branches to compare with: a search box and the list, under the flag.
function branchMenu() {
  const base = page.branches()[0] ?? "";
  const all = [...new Set([base, ...(k.branchNames ?? []), ...page.branches()])].filter(Boolean);
  const q = k.branchQuery.trim().toLowerCase();
  const found = all.filter((b) => b.toLowerCase().includes(q));
  const choose = (b: string) => {
    k.branch = b;
    k.branchMenu = false;
    k.branchFiles = null;
    k.flags.add("orphan");
    loadBranchFiles();
    rerender();
  };
  const close = () => ((k.branchMenu = false), rerender());
  return h(
    "div",
    { class: "branch-layer", onclick: (e: Event) => e.target === e.currentTarget && close() },
    h(
    "div",
    {
      class: "branch-pop",
      role: "dialog",
      "aria-label": "Branch to compare with",
      style: `left:${k.branchAt.left}px;top:${k.branchAt.top}px;width:min(460px, calc(100vw - ${k.branchAt.left + 16}px));max-height:calc(100vh - ${k.branchAt.top + 16}px)`,
    },
    h("input", {
      type: "text",
      class: "search",
      placeholder: "Find a branch",
      "aria-label": "Find a branch",
      value: k.branchQuery,
      oninput: (e: Event) => ((k.branchQuery = (e.target as HTMLInputElement).value), rerender()),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && found[0]) choose(found[0]);
        if (e.key === "Escape") {
          e.stopPropagation();
          k.branchMenu = false;
          rerender();
        }
      },
    }),
    h(
      "div",
      { class: "branch-list", "data-keep-scroll": "locks-branches" },
      ...found.slice(0, 100).map((b) =>
        h(
          "button",
          { class: `branch-opt ${b === branch() ? "on" : ""}`, title: b, onclick: () => choose(b) },
          branchLabel(b, b === base),
          b === branch() && icon("check", 13),
        ),
      ),
      found.length > 100 && h("span", { class: "small muted pad-xs" }, `${found.length - 100} more, keep typing`),
      !found.length && h("span", { class: "small muted pad-xs" }, k.branchNames ? "No branch matches." : "Loading branches..."),
    ),
    h("p", { class: "small muted" }, "Locks apply to the whole repository. The branch only decides which locked files count as missing."),
    ),
  );
}

// ---------- The list ----------

function sortHead(key: SortKey, label: string, cls: string) {
  const on = k.sort.key === key;
  return h(
    "button",
    {
      class: `sort-head ${cls} ${on ? "on" : ""}`,
      disabled: mode() === "tree",
      title: mode() === "tree" ? "The tree is sorted by folder" : `Sort by ${label.toLowerCase()}`,
      onclick: () => {
        k.sort = on ? { key, dir: -k.sort.dir } : { key, dir: key === "locked" ? -1 : 1 };
        rerender();
      },
    },
    label,
    on && mode() === "list" ? (k.sort.dir === 1 ? " ↑" : " ↓") : "",
  );
}

function listPane() {
  const list = shown();
  const m = mode();
  order = [];
  const rows: HTMLElement[] = [];
  if (m === "list") {
    for (const it of list.slice(0, k.limit)) {
      order.push(it.path);
      rows.push(listRow(it));
    }
  } else treeRows(buildTree(list), 0, rows, { left: k.limit });
  const allPicked = list.length > 0 && list.every((i) => k.sel.has(i.path));
  const somePicked = list.some((i) => k.sel.has(i.path));
  const allBox = h("input", { type: "checkbox", checked: allPicked, disabled: !list.length, "aria-label": "Pick every file shown", onchange: () => setPicked(list.map((i) => i.path), !allPicked) });
  if (somePicked && !allPicked) queueMicrotask(() => ((allBox as HTMLInputElement).indeterminate = true));
  const v = view();
  const empty =
    !k.files && !page.locks().length
      ? (k.filesError ?? "Loading...")
      : filtersOn()
        ? h("div", { class: "col gap-s center" }, h("span", {}, "Nothing matches your filters."), h("button", { class: "btn small", onclick: clearFilters }, "Clear filters"))
        : v === "mine"
          ? "You don't hold any locks."
          : "No locks. Everything's free to edit.";
  const seg = (val: "list" | "tree", label: string) =>
    h("button", { class: `seg ${m === val ? "on" : ""}`, role: "radio", "aria-checked": m === val ? "true" : "false", onclick: () => ((k.mode = val), hub().storage?.set("locksMode", val), rerender()) }, label);
  const tree = m === "tree" ? buildTree(list) : null;
  return h(
    "section",
    { class: "pane lock-list", "aria-label": "Locks" },
    h(
      "div",
      { class: "pane-head" },
      h("button", { class: "btn small side-toggle", onclick: () => ((k.sideOpen = !k.sideOpen), rerender()) }, "Filters", filtersOn() ? h("span", { class: "count" }, filtersOn()) : null),
      h(
        "div",
        { class: "search-box grow" },
        icon("git-search", 15),
        h("input", {
          type: "text",
          class: "search",
          placeholder: "Search files or people   @name  .umap  -exclude",
          "aria-label": "Search locks",
          value: k.query,
          oninput: (e: Event) => {
            k.query = (e.target as HTMLInputElement).value;
            k.limit = ROWS;
            rerender();
          },
          onkeydown: (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            if (k.query) k.query = "";
            else (e.target as HTMLElement).blur();
            rerender();
          },
        }),
      ),
      tree && h("button", { class: "icon-btn", title: "Open all folders", "aria-label": "Open all folders", onclick: () => (k.closed.clear(), rerender()) }, icon("chevronDown", 15)),
      tree && h("button", { class: "icon-btn", title: "Close all folders", "aria-label": "Close all folders", onclick: () => ((k.closed = new Set(allDirs(tree))), rerender()) }, icon("up", 15)),
      h("div", { class: "segmented small-seg", role: "radiogroup", "aria-label": "Show locks as" }, seg("list", "List"), seg("tree", "Tree")),
      h("button", { class: "icon-btn", title: "Refresh locks", "aria-label": "Refresh locks", disabled: !!k.progress, onclick: () => (page.reloadLocks(), loadLockData()) }, icon("refresh", 15)),
    ),
    h(
      "div",
      { class: "list-head" },
      h("label", { class: "tick" }, allBox),
      h("span", { class: "list-title" }, filtersOn() ? `${list.length} found` : plural(list.length, v === "files" ? "file" : "lock")),
      sortHead("path", "Name", "grow"),
      sortHead("owner", "Owner", "owner-cell"),
      sortHead("locked", "Since", "age"),
    ),
    list.length
      ? h(
          "div",
          { class: "scroll", "data-keep-scroll": `locks-${v}-${m}` },
          ...rows,
          list.length > order.length && h("div", { class: "list-more" }, h("button", { class: "btn small", onclick: () => ((k.limit += ROWS), rerender()) }, `Show more (${list.length - order.length} left)`)),
        )
      : h("div", { class: "empty" }, empty),
    k.progress
      ? h("div", { class: "pane-foot" }, h("span", { class: "small grow" }, `${k.progress.label}... ${k.progress.done} / ${k.progress.total}`), h("div", { class: "bar" }, h("div", { style: `width:${Math.round((k.progress.done / Math.max(1, k.progress.total)) * 100)}%` })))
      : h("div", { class: "pane-foot" }, h("span", { class: "small muted grow" }, k.sel.size ? `${k.sel.size} picked · Shift+click for ranges` : "Click files to pick them, Shift+click for ranges"), h("button", { class: "btn small", onclick: runCommandDialog }, icon("copy", 14), "Run unlock command...")),
  );
}

// ---------- The right column ----------

function bulkPanel(sel: Item[]) {
  const locks = sel.map((i) => i.lock).filter((l): l is FileLock => !!l);
  const mine = locks.filter((l) => l.mine);
  const theirs = locks.filter((l) => !l.mine);
  const free = sel.filter((i) => !i.lock && i.here);
  const changed = uncommitted();
  const section = (title: string, n: number, body: (Node | false | null | undefined | "")[], actions: (Node | false | null | undefined | "")[]) =>
    n ? h("div", { class: "bulk-section" }, h("div", { class: "row between gap-s" }, h("strong", {}, title), h("span", { class: "muted small" }, plural(n, "file"))), ...body, h("div", { class: "row gap-s wrap" }, ...actions)) : null;
  return h(
    "section",
    { class: "pane lock-detail", "aria-label": "Picked files" },
    h("div", { class: "pane-head" }, h("strong", { class: "grow" }, `${plural(sel.length, "file")} picked`), h("button", { class: "btn small", onclick: clearSel }, "Clear")),
    h(
      "div",
      { class: "scroll col gap pad" },
      section(
        "Free to lock",
        free.length,
        [free.some((i) => changed.has(i.path)) && h("p", { class: "small muted" }, "Some have uncommitted changes. Lock them before someone else does.")],
        [h("button", { class: "btn primary", disabled: !!k.progress, onclick: () => lockFiles(free.map((i) => i.path)) }, icon("lock", 15), `Lock ${free.length}`)],
      ),
      section(
        "Locked by you",
        mine.length,
        [mine.some((l) => changed.has(l.path)) && h("p", { class: "small warntext" }, `${plural(mine.filter((l) => changed.has(l.path)).length, "file has", "files have")} uncommitted changes, so ${mine.filter((l) => changed.has(l.path)).length === 1 ? "it stays" : "they stay"} locked. Commit and push, or discard the changes, first.`)],
        [h("button", { class: "btn", disabled: !!k.progress, onclick: () => unlockLocks(mine) }, icon("unlock", 15), `Unlock ${mine.length}`)],
      ),
      section(
        "Locked by others",
        theirs.length,
        [
          h("div", { class: "col gap-xs" }, ...groupByOwner(theirs).map(([o, ls]) => h("div", { class: "row gap-s small" }, ownerPill(o), h("span", { class: "muted" }, plural(ls.length, "file"))))),
          h("p", { class: "small muted" }, "Send them the unlock command. They run it in the project, or paste it into Run unlock command."),
        ],
        [
          h("button", { class: "btn primary", onclick: () => copyUnlockCommands(theirs) }, icon("copy", 15), groupByOwner(theirs).length === 1 ? "Copy unlock command" : "Copy unlock commands"),
          k.ctx?.admin && h("button", { class: "btn redtext", disabled: !!k.progress, onclick: () => unlockLocks(theirs) }, "Force unlock..."),
        ],
      ),
      h(
        "div",
        { class: "picked-list" },
        h("div", { class: "side-title" }, h("span", { class: "grow" }, "Picked"), h("button", { class: "link-btn", onclick: () => copyText(sel.map((i) => i.path).join("\n"), `Copied ${sel.length} paths.`) }, "Copy paths")),
        ...sel.slice(0, 200).map((it) =>
          h(
            "div",
            { class: "picked-row", title: it.path },
            lockIcon(it.lock),
            h("span", { class: "ellipsis grow" }, fileName(it.path)),
            h("button", { class: "icon-btn tiny", title: "Leave out", "aria-label": `Leave out ${fileName(it.path)}`, onclick: () => setPicked([it.path], false) }, icon("x", 12)),
          ),
        ),
        sel.length > 200 && h("span", { class: "small muted" }, `and ${sel.length - 200} more`),
      ),
    ),
  );
}

function detailsPanel(it: Item) {
  const l = it.lock;
  const changed = page.changed().has(it.path);
  const fact = (label: string, value: Node | string) => h("div", { class: "fact" }, h("span", { class: "muted small" }, label), h("span", {}, value));
  return h(
    "section",
    { class: "pane lock-detail", "aria-label": "File lock" },
    h("div", { class: "pane-head" }, h("span", { class: `lock-ico big ${l ? (l.mine ? "mine" : "theirs") : "free"}` }, icon(l ? "lock" : "unlock", 18)), h("div", { class: "col grow min0" }, h("strong", { class: "ellipsis" }, fileName(it.path)), h("span", { class: "mono small muted ellipsis", title: it.path }, dirName(it.path))), h("button", { class: "btn small", onclick: clearSel }, "Close")),
    h(
      "div",
      { class: "scroll col gap pad" },
      orphan(it) && h("div", { class: "banner warn small" }, h("p", {}, `${branch()} doesn't have this file. It may have been deleted or renamed, or only exist on another branch. The lock still blocks everyone else.`)),
      l && h("div", { class: "owner-card" }, face(l.owner, 40), h("div", { class: "col" }, h("strong", {}, l.mine ? "Locked by you" : `Locked by ${l.owner}`), h("span", { class: "small muted" }, `${dateText(l.lockedAt)} · ${age(l.lockedAt)} ago`))),
      h(
        "div",
        { class: "lock-facts" },
        !l && fact("Status", "Not locked"),
        l && fact("Lock ID", h("span", { class: "mono" }, l.id)),
        fact("Changed here", changed ? "Yes, uncommitted changes" : "No"),
        fact("Path", h("span", { class: "mono small break" }, it.path)),
      ),
      l && isOld(l) && h("p", { class: "small warntext" }, `Locked for more than ${OLD_DAYS} days. It may have been forgotten.`),
      h(
        "div",
        { class: "col gap-s" },
        !l && it.here && h("button", { class: "btn primary", disabled: !!k.progress, onclick: () => lockFiles([it.path]) }, icon("lock", 15), "Lock"),
        l?.mine && h("button", { class: "btn", disabled: !!k.progress, onclick: () => unlockLocks([l]) }, icon("unlock", 15), "Unlock"),
        l && !l.mine && h("button", { class: "btn primary", onclick: () => copyUnlockCommands([l]) }, icon("copy", 15), "Copy unlock command"),
        l && !l.mine && k.ctx?.admin && h("button", { class: "btn redtext", disabled: !!k.progress, onclick: () => unlockLocks([l]) }, "Force unlock..."),
      ),
      h(
        "div",
        { class: "row gap-s wrap" },
        it.here && h("button", { class: "btn small quiet", onclick: () => page.fileHistory(it.path) }, icon("git-history", 14), "History"),
        it.here && h("button", { class: "btn small quiet", onclick: () => page.reveal(it.path) }, icon("folder", 14), "Show in folder"),
        h("button", { class: "btn small quiet", onclick: () => copyText(it.path, "Copied the path.") }, icon("copy", 14), "Copy path"),
      ),
    ),
  );
}

/// The right side with nothing picked: your locks at a glance, and what to do about them.
function overviewPanel() {
  const changed = page.changed();
  const working = inUse();
  const locks = page.locks();
  const mine = locks.filter((l) => l.mine);
  // Until your branches' commits are known, nothing counts as idle: a guess would be mostly wrong.
  const idle = k.committed ? mine.filter((l) => !working.has(l.path)) : [];
  const old = mine.filter(isOld);
  const changedFree = [...changed].filter((p) => lockable().has(p) && !locks.some((l) => l.path === p));
  const theirsChanged = locks.filter((l) => !l.mine && changed.has(l.path));
  const stat = (n: number, label: string, onclick: () => void) => h("button", { class: "lock-stat", onclick }, h("strong", {}, n), h("span", { class: "small muted" }, label));
  const go = (v: View) => () => ((k.view = v), hub().storage?.set("locksView", v), rerender());
  return h(
    "section",
    { class: "pane lock-detail", "aria-label": "Your locks" },
    h("div", { class: "pane-head" }, me() ? face(me(), 24) : null, h("strong", { class: "grow" }, "Your locks")),
    h(
      "div",
      { class: "scroll col gap pad" },
      h("div", { class: "lock-stats" }, stat(mine.length, "yours", go("mine")), stat(locks.length - mine.length, "others'", go("others")), stat(k.files?.length ?? 0, "lockable", go("files"))),
      k.committedError &&
        h(
          "div",
          { class: "req-card warn" },
          h("span", { class: "small" }, `Couldn't check which files your branches and worktrees change, so none of your locks count as idle. ${k.committedError}`),
          h("div", { class: "row gap-s" }, h("button", { class: "btn small", onclick: () => loadCommitted(true) }, "Try again")),
        ),
      theirsChanged.length > 0 &&
        h(
          "div",
          { class: "req-card warn" },
          h("span", { class: "small" }, `You changed ${plural(theirsChanged.length, "file")} someone else has locked. You can't commit ${theirsChanged.length === 1 ? "it" : "them"} until they unlock.`),
          h("div", { class: "row gap-s wrap" }, h("button", { class: "btn small primary", onclick: () => selectPaths(theirsChanged.map((l) => l.path)) }, "Pick them"), h("button", { class: "btn small", onclick: () => copyUnlockCommands(theirsChanged) }, icon("copy", 14), "Copy unlock command")),
        ),
      changedFree.length > 0 &&
        h(
          "div",
          { class: "req-card hint" },
          h("span", { class: "small" }, `You changed ${plural(changedFree.length, "lockable file")} without locking ${changedFree.length === 1 ? "it" : "them"}. Lock them so nobody else edits them meanwhile.`),
          h("div", { class: "row gap-s wrap" }, h("button", { class: "btn small primary", disabled: !!k.progress, onclick: () => lockFiles(changedFree) }, icon("lock", 14), `Lock ${changedFree.length}`), h("button", { class: "btn small quiet", onclick: () => selectPaths(changedFree) }, "Pick them")),
        ),
      idle.length > 0 &&
        h(
          "div",
          { class: "req-card hint" },
          h("span", { class: "small" }, `${plural(idle.length, "of your locks is", "of your locks are")} on files you haven't changed, neither uncommitted nor in commits on any of your branches that aren't on ${baseName()} yet. If you're done with them, unlock them so others can work.`),
          h("div", { class: "row gap-s" }, h("button", { class: "btn small", onclick: () => selectPaths(idle.map((l) => l.path)) }, "Pick them")),
        ),
      old.length > 0 && h("button", { class: "link-btn small", onclick: () => ((k.view = "mine"), k.flags.add("old"), rerender()) }, `${plural(old.length, "of your locks is", "of your locks are")} older than ${OLD_DAYS} days`),
      h("p", { class: "small muted" }, "Pick files in the list to lock or unlock them. Many at once go in parallel."),
    ),
  );
}

// ---------- Jumping here ----------

/// Shows exactly these files, picked: the right view, no filters hiding them, folders open.
function selectPaths(paths: string[]) {
  const locks = page.locks();
  const all = paths.every((p) => locks.some((l) => l.path === p));
  k.view = all ? (paths.every((p) => locks.some((l) => l.path === p && l.mine)) ? "mine" : "locks") : "files";
  k.flags.clear();
  k.people.clear();
  k.types.clear();
  k.query = "";
  k.sel = new Set(paths);
  k.anchor = paths[0] ?? null;
  for (const d of [...k.closed]) if (paths.some((p) => p.startsWith(`${d}/`))) k.closed.delete(d);
  const firstAt = shown().findIndex((i) => k.sel.has(i.path));
  if (firstAt >= k.limit) k.limit = firstAt + ROWS;
  rerender();
  setTimeout(() => document.querySelector(".lock-list .on")?.scrollIntoView({ block: "center" }), 50);
}

/// Opens the Locks tab with these files picked.
export function showLocks(paths: string[]) {
  page.show();
  selectPaths(paths);
}

// ---------- The tab ----------

export function locksTab() {
  const sel = picked();
  const right = sel.length > 1 ? bulkPanel(sel) : sel.length === 1 ? detailsPanel(sel[0]) : overviewPanel();
  return h(
    "div",
    {
      class: "git-split locks-grid",
      tabindex: -1,
      onmousedown: (e: MouseEvent) => {
        if (k.branchMenu && !(e.target as HTMLElement).closest(".branch-pop, .git-branch-chip")) {
          k.branchMenu = false;
          rerender();
        }
      },
      onkeydown: (e: KeyboardEvent) => {
        const typing = !!(e.target as HTMLElement).closest("input, textarea, select");
        if ((e.ctrlKey || e.metaKey) && e.key === "a" && !typing) {
          e.preventDefault();
          setPicked(shown().map((i) => i.path), true);
        } else if (e.key === "/" && !typing) {
          e.preventDefault();
          document.querySelector<HTMLInputElement>('input[aria-label="Search locks"]')?.focus();
        } else if (e.key === "Escape" && !typing && k.sel.size) clearSel();
      },
    },
    filterSide(),
    listPane(),
    right,
  );
}

/// Lock entries for a changed file's right-click menu.
export function lockEntries(path: string): MenuEntry[] {
  const l = page.locks().find((x) => x.path === path);
  const show = { label: "Show in Locks", onClick: () => showLocks([path]) };
  if (l?.mine) return [{ label: "Unlock", disabled: !!k.progress, onClick: () => unlockLocks([l]) }, show];
  if (l) return [{ label: "Copy unlock command", onClick: () => copyUnlockCommands([l]) }, show];
  if (isLockable(path)) return [{ label: "Lock", disabled: !!k.progress, onClick: () => lockFiles([path]) }, show];
  return [];
}

/// Changed lockable files nobody has locked.
export function unlockedChanges(paths: string[]): string[] {
  const locks = page.locks();
  return paths.filter((p) => isLockable(p) && !locks.some((l) => l.path === p));
}
