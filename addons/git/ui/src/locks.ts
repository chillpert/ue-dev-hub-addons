// File locks: every lockable file and who holds it, and locking and unlocking many at once. The
// helper talks to GitHub's LFS lock API directly (Git LFS elsewhere), so this needs nothing but
// Git, Git LFS and the sign-in Git already has. To get someone else's file, you send them an
// unlock command.
import type { MenuEntry } from "ue-dev-hub-addon-api";
import { api, hub, type FileLock, type LockContext, type LockOutcome } from "./api";
import { confirmDialog, errorText, h, icon, modal, plural, rerender, toast } from "./host";

type View = "locks" | "mine" | "others" | "files";

/// A lockable file in this checkout, a lock, or both. `here`: the file is in this checkout; a lock
/// without it is on a file that was deleted, renamed, or only exists on another branch.
interface Item {
  path: string;
  lock?: FileLock;
  here: boolean;
}

/// Files a single call locks or unlocks, so the bar can count up while a big batch runs. The
/// helper works on several of them at once.
const CHUNK = 32;
/// Rows drawn at first. Searching narrows the list; "Show more" draws the next ones.
const ROWS = 300;
/// Locks older than this are called out, since they're often forgotten.
const OLD_DAYS = 30;

const k = {
  files: null as string[] | null,
  filesError: null as string | null,
  ctx: null as LockContext | null,
  view: "locks" as View,
  query: "",
  /// Picked paths, the one a Shift range starts from, and the one last clicked.
  sel: new Set<string>(),
  anchor: null as string | null,
  focus: null as string | null,
  limit: ROWS,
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
  blocked: () => false,
  fileHistory: (_path: string) => {},
  reveal: (_path: string) => {},
  /// Opens the Locks tab.
  show: () => {},
};

export function setLockPage(hooks: typeof page) {
  page = hooks;
}

export function resetLocks() {
  Object.assign(k, { files: null, filesError: null, ctx: null, query: "", sel: new Set(), anchor: null, focus: null, limit: ROWS, progress: null });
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

// ---------- Loading ----------

/// Lockable files and who you are. Locks themselves load with the Git page.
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
  await Promise.all([files, ctx]);
  rerender();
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

/// The tab's badge: how many files you hold.
export function lockBadgeCount(): number {
  return page.locks().filter((l) => l.mine).length;
}

// ---------- Search ----------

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
  const owner = it.lock ? `${it.lock.owner} ${nameOf(it.lock.owner)}`.toLowerCase() : "";
  if (q.not.some((t) => path.includes(t))) return false;
  if (q.owners.length && !q.owners.some((o) => owner.includes(o) || (o === "me" && it.lock?.mine))) return false;
  if (q.exts.length && !q.exts.includes(ext(it.path))) return false;
  return q.terms.every((t) => path.includes(t) || owner.includes(t));
}

function inView(it: Item, view: View) {
  if (view === "files") return it.here || !!it.lock;
  if (!it.lock) return false;
  if (view === "mine") return it.lock.mine;
  if (view === "others") return !it.lock.mine;
  return true;
}

function shown(): Item[] {
  const q = parseQuery(k.query);
  return items().filter((it) => inView(it, k.view) && matches(it, q));
}

// ---------- Selection ----------

const picked = () => items().filter((it) => k.sel.has(it.path));

/// Click on a row. Ranges use the list as shown now, not as it was when the row was drawn.
function pick(e: MouseEvent, path: string) {
  const list = shown();
  if (e.shiftKey && k.anchor) {
    const paths = list.map((i) => i.path);
    const a = paths.indexOf(k.anchor);
    const b = paths.indexOf(path);
    if (a >= 0 && b >= 0) {
      if (!e.ctrlKey && !e.metaKey) k.sel.clear();
      for (const p of paths.slice(Math.min(a, b), Math.max(a, b) + 1)) k.sel.add(p);
      k.focus = path;
      rerender();
      return;
    }
  }
  if (e.ctrlKey || e.metaKey) {
    if (k.sel.has(path)) k.sel.delete(path);
    else k.sel.add(path);
  } else {
    k.sel = new Set([path]);
  }
  k.anchor = path;
  k.focus = path;
  rerender();
}

function toggle(path: string, shift: boolean) {
  const list = shown();
  if (shift && k.anchor) {
    const paths = list.map((i) => i.path);
    const a = paths.indexOf(k.anchor);
    const b = paths.indexOf(path);
    if (a >= 0 && b >= 0) {
      const on = !k.sel.has(path);
      for (const p of paths.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? k.sel.add(p) : k.sel.delete(p);
      k.anchor = path;
      rerender();
      return;
    }
  }
  if (k.sel.has(path)) k.sel.delete(path);
  else k.sel.add(path);
  k.anchor = path;
  k.focus = path;
  rerender();
}

function clearSel() {
  k.sel.clear();
  k.focus = null;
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
  const mine = locks.filter((l) => l.mine);
  const changed = page.changed();
  const dirty = mine.filter((l) => changed.has(l.path));
  if (dirty.length) {
    const go = await confirmDialog(
      dirty.length === 1 ? `${fileName(dirty[0].path)} has uncommitted changes` : `${dirty.length} of these files have uncommitted changes`,
      "Once you unlock, someone else can lock and change them, and your changes may clash with theirs. Git LFS only allows it by force.\n\nCommit and push first if you want to keep your changes.",
      "Unlock anyway",
      true,
    );
    if (!go) return;
  }
  const byId = new Map(locks.map((l) => [l.id, l]));
  const label = locks.length === 1 ? "Unlocking" : `Unlocking ${locks.length} files`;
  const out = await batch(label, locks, async (part) => {
    const own = part.filter((l) => l.mine && !dirty.includes(l));
    const forced = part.filter((l) => !l.mine || dirty.includes(l));
    const res: LockOutcome[] = [];
    const paths = Object.fromEntries(part.filter((l) => l.mine).map((l) => [l.id, l.path]));
    if (own.length) res.push(...(await api.unlock(own.map((l) => l.id), false, paths)));
    if (forced.length) res.push(...(await api.unlock(forced.map((l) => l.id), true, paths)));
    return res;
  });
  const gone = new Set(out.filter((o) => o.ok).map((o) => o.key));
  if (gone.size) page.setLocks(page.locks().filter((l) => !gone.has(l.id)));
  if (gone.size) toast(gone.size === 1 ? `Unlocked ${fileName(byId.get([...gone][0])?.path ?? "")}.` : `Unlocked ${gone.size} files.`);
  results(`${plural(out.length - gone.size, "file")} couldn't be unlocked`, out.filter((o) => !o.ok).map((o) => ({ path: byId.get(o.key)?.path ?? o.key, error: o.error ?? "" })));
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

function ownerPill(login: string) {
  const mine = same(login, me());
  return h("span", { class: `lock ${mine ? "mine" : "theirs"} owner`, title: `${nameOf(login)} (@${login})` }, mine ? "You" : nameOf(login));
}

// ---------- The tab ----------

/// Rows by path, reused between repaints so a long list isn't rebuilt on every click.
const rowCache = new Map<string, { state: string; el: HTMLElement }>();

function row(it: Item) {
  const l = it.lock;
  const on = k.sel.has(it.path);
  const state = [l?.id, l?.owner, on, k.focus === it.path, it.here, l ? age(l.lockedAt) : ""].join("|");
  const cached = rowCache.get(it.path);
  if (cached?.state === state) return cached.el;
  const box = h("input", { type: "checkbox", checked: on, "aria-label": `Pick ${fileName(it.path)}`, tabindex: -1 });
  const el = h(
    "div",
    {
      class: `file-row lock-row ${on ? "on" : ""} ${k.focus === it.path ? "focus" : ""}`,
      onclick: (e: MouseEvent) => pick(e, it.path),
      oncontextmenu: (e: MouseEvent) => {
        if (!k.sel.has(it.path)) {
          k.sel = new Set([it.path]);
          k.focus = it.path;
          k.anchor = it.path;
          rerender();
        }
        hub().ui.contextMenu?.(e, menuFor(picked()));
      },
    },
    h(
      "label",
      {
        class: "tick",
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          e.preventDefault();
          toggle(it.path, e.shiftKey);
        },
      },
      box,
    ),
    h("span", { class: `lock-ico ${l ? (l.mine ? "mine" : "theirs") : "free"}` }, icon(l ? "lock" : "unlock", 14)),
    h("span", { class: "file-name" }, h("span", { class: "n" }, fileName(it.path)), h("span", { class: "d" }, dirName(it.path))),
    !it.here && h("span", { class: "tag ghost", title: "This file isn't in your checkout. It may be deleted, renamed, or only exist on another branch." }, "not here"),
    l && ownerPill(l.owner),
    h("span", { class: `age ${l && isOld(l) ? "old" : ""}`, title: l ? `Locked ${dateText(l.lockedAt)}` : "" }, l ? age(l.lockedAt) : ""),
  );
  rowCache.set(it.path, { state, el });
  return el;
}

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
    one?.here && { label: "File history", onClick: () => page.fileHistory(one.path) },
    one?.here && { label: "Show in folder", onClick: () => page.reveal(one.path) },
    { label: sel.length === 1 ? "Copy path" : `Copy ${sel.length} paths`, onClick: () => copyText(sel.map((i) => i.path).join("\n"), sel.length === 1 ? "Copied the path." : `Copied ${sel.length} paths.`) },
  ].filter(Boolean) as MenuEntry[];
}

function viewSeg(key: View, label: string, n: number) {
  return h(
    "button",
    {
      class: `seg ${k.view === key ? "on" : ""}`,
      onclick: () => {
        k.view = key;
        k.limit = ROWS;
        hub().storage?.set("locksView", key);
        rerender();
      },
    },
    label,
    h("span", { class: "count" }, n),
  );
}

function leftPane() {
  const all = items();
  const locks = page.locks();
  const list = shown();
  const visible = list.slice(0, k.limit);
  const allPicked = list.length > 0 && list.every((i) => k.sel.has(i.path));
  const somePicked = list.some((i) => k.sel.has(i.path));
  const allBox = h("input", {
    type: "checkbox",
    checked: allPicked,
    disabled: !list.length,
    "aria-label": "Pick every file shown",
    onchange: () => {
      if (allPicked) for (const i of list) k.sel.delete(i.path);
      else for (const i of list) k.sel.add(i.path);
      rerender();
    },
  });
  if (somePicked && !allPicked) queueMicrotask(() => ((allBox as HTMLInputElement).indeterminate = true));
  const owners = [...groupByOwner(locks.filter((l) => !l.mine))].sort((a, b) => b[1].length - a[1].length);
  const empty =
    k.view === "mine"
      ? "You don't hold any locks."
      : k.view === "files" && !k.files
        ? k.filesError ?? "Listing the lockable files..."
        : k.query
          ? "Nothing matches your search."
          : "No locks. Everything's free to edit.";
  return h(
    "section",
    { class: "pane", "aria-label": "Lockable files" },
    h(
      "div",
      { class: "pane-head" },
      h("div", { class: "segmented small-seg" }, viewSeg("locks", "All locks", locks.length), viewSeg("mine", "Mine", locks.filter((l) => l.mine).length), viewSeg("others", "Others'", locks.filter((l) => !l.mine).length), viewSeg("files", "All files", all.filter((i) => i.here || i.lock).length)),
      h("span", { class: "grow" }),
      h("button", { class: "icon-btn", title: "Refresh locks", "aria-label": "Refresh locks", disabled: !!k.progress, onclick: () => (page.reloadLocks(), loadLockData()) }, icon("refresh", 15)),
    ),
    h(
      "div",
      { class: "search-row" },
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
          if (e.key === "Escape") {
            if (k.query) k.query = "";
            else clearSel();
            rerender();
          }
        },
      }),
    ),
    owners.length > 1 &&
      k.view !== "mine" &&
      k.view !== "files" &&
      h(
        "div",
        { class: "people-row" },
        ...owners.slice(0, 8).map(([o, ls]) => {
          const on = parseQuery(k.query).owners.includes(o.toLowerCase());
          return h(
            "button",
            {
              class: `chip person ${on ? "on" : ""}`,
              title: `${nameOf(o)} (@${o})`,
              onclick: () => {
                const token = `@${o.toLowerCase()}`;
                k.query = on ? k.query.replace(new RegExp(`(^|\\s)@${o}(?=\\s|$)`, "i"), " ").trim() : `${k.query} ${token}`.trim();
                rerender();
              },
            },
            nameOf(o),
            h("span", { class: "muted" }, ls.length),
          );
        }),
      ),
    h(
      "div",
      { class: "list-head" },
      h("label", { class: "tick" }, allBox),
      h("span", { class: "small muted grow" }, k.query ? `${list.length} found` : plural(list.length, k.view === "files" ? "file" : "lock")),
      h("span", { class: "small muted" }, "Since"),
    ),
    list.length
      ? h(
          "div",
          { class: "scroll", "data-keep-scroll": `locks-${k.view}` },
          ...visible.map((it) => row(it)),
          list.length > visible.length && h("div", { class: "list-more" }, h("button", { class: "btn small", onclick: () => ((k.limit += ROWS), rerender()) }, `Show more (${list.length - visible.length} left)`)),
        )
      : h("div", { class: "empty" }, empty),
    k.progress
      ? h("div", { class: "pane-foot" }, h("span", { class: "small grow" }, `${k.progress.label}... ${k.progress.done} / ${k.progress.total}`), h("div", { class: "bar" }, h("div", { style: `width:${Math.round((k.progress.done / Math.max(1, k.progress.total)) * 100)}%` })))
      : h("div", { class: "pane-foot" }, h("span", { class: "small muted grow" }, "Click to pick, Ctrl and Shift for more"), h("button", { class: "btn small", onclick: runCommandDialog }, icon("copy", 14), "Run unlock command...")),
  );
}

/// The bar above the right side while files are picked: everything that can be done to them.
function bulkPanel(sel: Item[]) {
  const locks = sel.map((i) => i.lock).filter((l): l is FileLock => !!l);
  const mine = locks.filter((l) => l.mine);
  const theirs = locks.filter((l) => !l.mine);
  const free = sel.filter((i) => !i.lock && i.here);
  const changed = page.changed();
  const section = (title: string, n: number, body: (Node | false | null | undefined | "")[], actions: (Node | false | null | undefined | "")[]) =>
    n ? h("div", { class: "bulk-section" }, h("div", { class: "row between gap-s" }, h("strong", {}, title), h("span", { class: "muted small" }, plural(n, "file"))), ...body, h("div", { class: "row gap-s wrap" }, ...actions)) : null;
  return h(
    "section",
    { class: "pane", "aria-label": "Picked files" },
    h("div", { class: "pane-head" }, h("strong", { class: "grow" }, `${plural(sel.length, "file")} picked`), h("button", { class: "btn small", onclick: () => copyText(sel.map((i) => i.path).join("\n"), `Copied ${sel.length} paths.`) }, icon("copy", 14), "Copy paths"), h("button", { class: "btn small", onclick: clearSel }, "Clear")),
    h(
      "div",
      { class: "scroll col gap pad bulk" },
      section(
        "Free to lock",
        free.length,
        [free.some((i) => changed.has(i.path)) && h("p", { class: "small muted" }, "Some of these have uncommitted changes. Lock them before someone else does.")],
        [h("button", { class: "btn primary", disabled: !!k.progress, onclick: () => lockFiles(free.map((i) => i.path)) }, icon("lock", 15), `Lock ${free.length}`)],
      ),
      section(
        "Locked by you",
        mine.length,
        [mine.some((l) => changed.has(l.path)) && h("p", { class: "small warntext" }, `${plural(mine.filter((l) => changed.has(l.path)).length, "file has", "files have")} uncommitted changes. Push before you unlock.`)],
        [h("button", { class: "btn", disabled: !!k.progress, onclick: () => unlockLocks(mine) }, icon("unlock", 15), `Unlock ${mine.length}`)],
      ),
      section(
        "Locked by others",
        theirs.length,
        [
          h("div", { class: "col gap-xs" }, ...groupByOwner(theirs).map(([o, ls]) => h("div", { class: "row gap-s small" }, ownerPill(o), h("span", { class: "muted" }, plural(ls.length, "file"))))),
          h("p", { class: "small muted" }, "Send them the unlock command. They run it in the project, or paste it here with Run unlock command."),
        ],
        [
          h("button", { class: "btn primary", onclick: () => copyUnlockCommands(theirs) }, icon("copy", 15), groupByOwner(theirs).length === 1 ? "Copy unlock command" : "Copy unlock commands"),
          k.ctx?.admin && h("button", { class: "btn redtext", disabled: !!k.progress, onclick: () => unlockLocks(theirs) }, "Force unlock..."),
        ],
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
    { class: "pane", "aria-label": "File lock" },
    h("div", { class: "pane-head" }, h("span", { class: `lock-ico big ${l ? (l.mine ? "mine" : "theirs") : "free"}` }, icon(l ? "lock" : "unlock", 18)), h("div", { class: "col grow min0" }, h("strong", { class: "ellipsis" }, fileName(it.path)), h("span", { class: "mono small muted ellipsis", title: it.path }, dirName(it.path))), h("button", { class: "btn small", onclick: clearSel }, "Close")),
    h(
      "div",
      { class: "scroll col gap pad" },
      !it.here && h("div", { class: "banner warn small" }, h("p", {}, "This file isn't in your checkout. It may have been deleted or renamed, or only exist on another branch. The lock still blocks everyone else.")),
      h(
        "div",
        { class: "lock-facts" },
        fact("Status", l ? (l.mine ? "Locked by you" : `Locked by ${nameOf(l.owner)}`) : "Not locked"),
        l && fact("Since", `${dateText(l.lockedAt)} (${age(l.lockedAt)})`),
        l && fact("Lock ID", h("span", { class: "mono" }, l.id)),
        fact("Changed here", changed ? "Yes, uncommitted changes" : "No"),
      ),
      l && isOld(l) && h("p", { class: "small warntext" }, `Locked for more than ${OLD_DAYS} days. It may have been forgotten.`),
      h(
        "div",
        { class: "row gap-s wrap" },
        !l && it.here && h("button", { class: "btn primary", disabled: !!k.progress, onclick: () => lockFiles([it.path]) }, icon("lock", 15), "Lock"),
        l?.mine && h("button", { class: "btn", disabled: !!k.progress, onclick: () => unlockLocks([l]) }, icon("unlock", 15), "Unlock"),
        l && !l.mine && h("button", { class: "btn primary", onclick: () => copyUnlockCommands([l]) }, icon("copy", 15), "Copy unlock command"),
        l && !l.mine && k.ctx?.admin && h("button", { class: "btn redtext", disabled: !!k.progress, onclick: () => unlockLocks([l]) }, "Force unlock..."),
      ),
      h("div", { class: "row gap-s wrap" }, it.here && h("button", { class: "btn small quiet", onclick: () => page.fileHistory(it.path) }, icon("git-history", 14), "History"), it.here && h("button", { class: "btn small quiet", onclick: () => page.reveal(it.path) }, icon("folder", 14), "Show in folder")),
    ),
  );
}

/// The right side with nothing picked: your locks at a glance, and what to do about them.
function overviewPanel() {
  const changed = page.changed();
  const locks = page.locks();
  const mine = locks.filter((l) => l.mine);
  const idle = mine.filter((l) => !changed.has(l.path));
  const old = mine.filter(isOld);
  const changedFree = [...changed].filter((p) => lockable().has(p) && !locks.some((l) => l.path === p));
  const theirsChanged = locks.filter((l) => !l.mine && changed.has(l.path));
  const stat = (n: number, label: string) => h("div", { class: "lock-stat" }, h("strong", {}, n), h("span", { class: "small muted" }, label));
  return h(
    "section",
    { class: "pane", "aria-label": "Your locks" },
    h("div", { class: "pane-head" }, h("strong", { class: "grow" }, "Your locks")),
    h(
      "div",
      { class: "scroll col gap pad" },
      h("div", { class: "lock-stats" }, stat(mine.length, "locked by you"), stat(locks.length - mine.length, "locked by others"), stat(k.files?.length ?? 0, "lockable files")),
      theirsChanged.length > 0 &&
        h(
          "div",
          { class: "req-card warn" },
          h("span", { class: "small" }, `You changed ${plural(theirsChanged.length, "file")} someone else has locked. You can't commit ${theirsChanged.length === 1 ? "it" : "them"} until they unlock.`),
          h("div", { class: "row gap-s" }, h("button", { class: "btn small primary", onclick: () => copyUnlockCommands(theirsChanged) }, icon("copy", 14), "Copy unlock command"), h("button", { class: "btn small quiet", onclick: () => selectPaths(theirsChanged.map((l) => l.path)) }, "Show them")),
        ),
      changedFree.length > 0 &&
        h(
          "div",
          { class: "req-card hint" },
          h("span", { class: "small" }, `You changed ${plural(changedFree.length, "lockable file")} without locking ${changedFree.length === 1 ? "it" : "them"}. Lock them so nobody else edits them meanwhile.`),
          h("div", { class: "row gap-s" }, h("button", { class: "btn small primary", disabled: !!k.progress, onclick: () => lockFiles(changedFree) }, icon("lock", 14), `Lock ${changedFree.length}`), h("button", { class: "btn small quiet", onclick: () => selectPaths(changedFree) }, "Show them")),
        ),
      idle.length > 0 &&
        h(
          "div",
          { class: "req-card hint" },
          h("span", { class: "small" }, `${plural(idle.length, "of your locks is", "of your locks are")} on files you have no changes to. If you're done with them, unlock them so others can work.`),
          h("div", { class: "row gap-s" }, h("button", { class: "btn small", onclick: () => selectPaths(idle.map((l) => l.path)) }, "Pick them")),
        ),
      old.length > 0 && h("p", { class: "small muted" }, `${plural(old.length, "of your locks is", "of your locks are")} older than ${OLD_DAYS} days.`),
      h("p", { class: "small muted" }, "Pick files on the left to lock or unlock them. Several go at once, in parallel."),
    ),
  );
}

function selectPaths(paths: string[]) {
  k.view = paths.every((p) => page.locks().some((l) => l.path === p && l.mine)) ? "mine" : "files";
  k.query = "";
  k.sel = new Set(paths);
  k.focus = paths[0] ?? null;
  k.anchor = paths[0] ?? null;
  rerender();
}

/// Opens the Locks tab with these files picked.
export function showLocks(paths: string[]) {
  page.show();
  selectPaths(paths);
}

export function locksTab() {
  const v = hub().storage?.get<View>("locksView");
  if (v && !viewChosen) {
    k.view = v;
    viewChosen = true;
  }
  const sel = picked();
  const right = sel.length > 1 ? bulkPanel(sel) : sel.length === 1 ? detailsPanel(sel[0]) : overviewPanel();
  return h(
    "div",
    {
      class: "git-split locks-split",
      tabindex: -1,
      onkeydown: (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "a" && !(e.target as HTMLElement).closest("input, textarea")) {
          e.preventDefault();
          for (const i of shown()) k.sel.add(i.path);
          rerender();
        }
      },
    },
    leftPane(),
    right,
  );
}
let viewChosen = false;

/// Lock entries for a changed file's right-click menu.
export function lockEntries(path: string): MenuEntry[] {
  const l = page.locks().find((x) => x.path === path);
  if (l?.mine) return [{ label: "Unlock", disabled: !!k.progress, onClick: () => unlockLocks([l]) }];
  if (l) return [{ label: "Copy unlock command", onClick: () => copyUnlockCommands([l]) }];
  if (isLockable(path)) return [{ label: "Lock", disabled: !!k.progress, onClick: () => lockFiles([path]) }];
  return [];
}

/// Changed lockable files nobody has locked.
export function unlockedChanges(paths: string[]): string[] {
  const locks = page.locks();
  return paths.filter((p) => isLockable(p) && !locks.some((l) => l.path === p));
}
