// A stand-in hub for trying the Git addon's Locks tab in a browser. The page is the real addon
// with the hub's real UI helpers and styles; only the helper is faked: locks live in memory, and
// each lock or unlock waits about as long as a request to GitHub. Nothing here touches Git or
// any server.
import type { Hub } from "ue-dev-hub-addon-api";
import { confirmDialog, errorText, h, icon, modal, plural, registerIcon, toast } from "../../../../ue-dev-hub/src/ui";
import { contextMenu } from "../../../../ue-dev-hub/src/menu";
import "../../../../ue-dev-hub/src/styles.css";
import activate from "../ui/src/index";
import { loadLockData } from "../ui/src/locks";
import fixture from "./fixture.json";

type Lock = { id: string; path: string; owner: string; lockedAt: string };

const ME = fixture.me;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const S = {
  locks: fixture.locks as Lock[],
  files: fixture.files as string[],
  admin: false,
  nextId: 9_000_000,
  /// Commits not pushed yet, so Push has something to do.
  ahead: 3,
  /// The rebased branch was pushed or fetched, see `version`.
  settled: false,
};

// What the helper's steps log, as the hub passes it on through `hub.onLog`.
const logListeners = new Set<(level: string, text: string) => void>();
const logLine = (text: string) => logListeners.forEach((f) => f("info", text));

/// A push with big files: Git LFS's upload, then Git's own progress. `?pushfail` makes it fail
/// halfway, like a dropped connection.
async function fakePush() {
  logLine("> git push --progress origin HEAD:refs/heads/feat/bp-migration");
  await wait(700);
  for (let i = 0; i <= 4; i++) {
    logLine(`Uploading LFS objects: ${i * 25}% (${i}/4), ${i * 12} MB | 9.6 MB/s`);
    await wait(500);
    if (i === 2 && location.search.includes("pushfail")) {
      // As the helper words it: the cause in plain words, Git's own text behind U+001F.
      throw new Error("Couldn't push.\n\nCan't reach the server. Check your internet connection, then try again.\u001f> git push --progress origin HEAD:refs/heads/feat/bp-migration\nfatal: unable to access 'https://github.com/team/project.git/': Could not resolve host: github.com");
    }
  }
  for (const [what, n] of [["Counting objects", 9], ["Compressing objects", 6], ["Writing objects", 9]] as const) {
    for (let i = 0; i <= n; i += 3) {
      logLine(`${what}: ${Math.round((i / n) * 100)}% (${i}/${n})`);
      await wait(250);
    }
  }
  logLine("To https://github.com/team/project.git");
  S.ahead = 0;
  return { commits: 3, published: false };
}

// Some changed files: two of yours, one someone else holds, two nobody locked, and code.
const mine = S.locks.filter((l) => l.owner === ME);
const theirs = S.locks.filter((l) => l.owner !== ME);
const free = S.files.filter((f) => !S.locks.some((l) => l.path === f));
const changed = [
  { path: mine[0].path, kind: "M" },
  { path: mine[1].path, kind: "M" },
  { path: theirs.find((l) => l.owner === "adamtgarde")?.path ?? theirs[0].path, kind: "M" },
  { path: free[40], kind: "M" },
  { path: free[41], kind: "M" },
  { path: "Source/Marmortal/Private/Gameplay/MarMechanicalDoor.cpp", kind: "M" },
].map((f) => ({ ...f, origPath: null, staged: false, unstaged: true, binary: f.path.endsWith(".uasset") || f.path.endsWith(".umap"), submodule: false }));

let ownHistory = Array.from({ length: 150 }, (_, i) => {
  const full = (i + 1).toString(16).padStart(40, "a");
  return { hash: full.slice(0, 9), full, author: "chillpert", email: "me@example.com", time: Math.floor(Date.now() / 1000) - i * 3600, authored: Math.floor(Date.now() / 1000) - i * 3600, merge: false, subject: `Commit number ${150 - i}` };
});

// Two stashes, each with text files and assets, so their files can be clicked like a commit's.
const now = Math.floor(Date.now() / 1000);
const stashFile = (kind: string, path: string, origPath: string | null = null) => ({ kind, path, origPath, binary: path.endsWith(".uasset") || path.endsWith(".umap") });
const stashes = [
  {
    id: "5".repeat(40),
    name: "Door timing experiment",
    branch: "feat/bp-migration",
    time: now - 2 * 3600,
    files: [
      stashFile("M", "Source/Marmortal/Private/Gameplay/MarMechanicalDoor.cpp"),
      stashFile("M", "Config/DefaultGame.ini"),
      stashFile("A", "Docs/DoorNotes.md"),
      stashFile("R", "Config/DoorTuning.ini", "Config/DoorDefaults.ini"),
      stashFile("M", free[42]),
    ],
  },
  { id: "6".repeat(40), name: "Changes on develop: Lighting pass", branch: "develop", time: now - 3 * 86400, files: [stashFile("M", free[43]), stashFile("D", "Config/Old.ini")] },
];

/// A made-up diff for a text file, as Git prints it.
function fakeDiff(path: string, binary?: boolean, origPath?: string) {
  if (binary || /\.(uasset|umap)$/.test(path)) return { binary: true, text: "", truncated: false };
  if (origPath)
    return { binary: false, truncated: false, text: `diff --git a/${origPath} b/${path}\nsimilarity index 91%\nrename from ${origPath}\nrename to ${path}\n--- a/${origPath}\n+++ b/${path}\n@@ -1,4 +1,4 @@\n [Door]\n-OpenTime=1.2\n+OpenTime=0.8\n CloseTime=1.0\n Curve=Linear\n` };
  const text = path.endsWith(".md")
    ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,4 @@\n+# Door notes\n+\n+Open time feels slow at 1.2 s.\n+Try 0.8 s with an ease-out curve.\n`
    : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -12,6 +12,7 @@\n // Context line one\n // Context line two\n-OpenTime = 1.2f;\n+OpenTime = 0.8f;\n+bUseEaseOut = true;\n // Context line three\n // Context line four\n // Context line five\n`;
  return { binary: false, text, truncated: false };
}

function view(l: Lock) {
  return { ...l, mine: l.owner === ME };
}

// ?rebased=here or ?rebased=server: who has the newer version. &extra: the other side has a commit
// of its own.
function version() {
  const newer = new URLSearchParams(location.search).get("rebased");
  if (!newer || S.settled) return null;
  const c = (hash: string, subject: string, author: string, changed = false) => ({ hash, subject, author, email: "", when: "2 days ago", changed });
  const extra = location.search.includes("extra") ? [c("7777777", "Tweak stone color on the bow", "Sam")] : [];
  const fresh = [c("5555555", "Count player death only once in analytics", "Sam"), c("6666666", "Port player death sequence to C++", "Sam")];
  return {
    newer,
    by: newer === "here" ? "Me" : "Sam",
    byYou: newer === "here",
    shared: [c("1111111", "Curve splines and use movement prediction", "Sam"), c("2222222", "Implement preliminary effect node system", "Me", true), c("3333333", "Improve point thrower", "Sam")],
    serverOnly: newer === "here" ? extra : fresh,
    hereOnly: newer === "here" ? [] : extra,
    leftOut: [],
    server: "abc123",
  };
}

function overview() {
  // ?base: on the base branch of a project that updates by merging, with new commits to get.
  const base = new URLSearchParams(location.search).has("base");
  return {
    root: "C:/Users/you/Repos/Marmortal",
    branch: base ? "develop" : "feat/bp-migration",
    baseBranch: "develop",
    onBase: base,
    branches: ["develop", "feat/bp-migration"],
    onServer: true,
    ahead: base ? 0 : S.ahead,
    incoming: base ? 5 : version() ? 7 : 0,
    fastForward: base,
    files: base ? [] : changed,
    repoBusy: null,
    editorRunning: location.search.includes("editor"),
    strategy: base ? "merge" : "rebase",
    pushPolicy: "ask",
    interrupted: null,
    replacesOnServer: false,
    // ?theirs: a teammate pushed to this branch.
    serverOnly: location.search.includes("theirs") ? 2 : 0,
    version: version(),
    landed: 0,
    detached: null,
  };
}

// ---------- The pretend helper ----------

async function lock(paths: string[]) {
  await wait(250 * Math.ceil(paths.length / 8));
  return paths.map((p) => {
    const held = S.locks.find((l) => l.path === p);
    if (held) return { key: p, ok: false, error: held.owner === ME ? "You already hold this lock." : "Someone locked it a moment ago.", lock: null };
    const l = { id: String(S.nextId++), path: p, owner: ME, lockedAt: new Date().toISOString() };
    S.locks.push(l);
    return { key: p, ok: true, error: null, lock: view(l) };
  });
}

async function unlock(ids: string[], force: boolean) {
  await wait(250 * Math.ceil(ids.length / 8));
  return ids.map((id) => {
    const l = S.locks.find((x) => x.id === id);
    if (!l) return { key: id, ok: true, error: "not found", lock: null };
    if (l.owner !== ME && !force) return { key: id, ok: false, error: "Someone else holds this lock.", lock: null };
    if (l.owner !== ME && !S.admin) return { key: id, ok: false, error: "GitHub only lets repository admins unlock other people's locks.", lock: null };
    if (l.owner === ME && !force && changed.some((c) => c.path === l.path)) return { key: id, ok: false, error: "You have changes to this file that aren't committed yet. Commit or discard them first.", lock: null };
    S.locks = S.locks.filter((x) => x !== l);
    return { key: id, ok: true, error: null, lock: null };
  });
}

async function call(method: string, p: any): Promise<any> {
  await wait(60);
  switch (method) {
    case "overview":
      return overview();
    case "locks":
      await wait(250);
      return S.locks.map(view);
    case "lockableFiles":
      return S.files;
    case "branchNames":
      return (fixture as { branches?: string[] }).branches ?? ["develop"];
    case "filesOn":
      await wait(150);
      return (fixture as { develop?: string[] }).develop ?? S.files;
    case "lockAvatars":
      await wait(200);
      return Object.fromEntries((p.logins as string[]).map((l) => [l, (fixture as { avatars?: Record<string, string | null> }).avatars?.[l] ?? null]));
    case "lockContext":
      return { me: ME, admin: S.admin };
    case "branchChanges":
      return { committed: [], uncommitted: changed.map((c) => c.path) };
    case "getServerCommits":
      await wait(600);
      S.settled = true;
      return "point";
    case "push":
      if (p.replace) S.settled = true;
      return fakePush();
    case "lock":
      return lock(p.paths);
    case "unlock":
      return unlock(p.ids, p.force);
    case "discard":
    case "stashPush": {
      const gone = method === "discard" ? [p.path] : (p.paths ?? changed.map((c) => c.path));
      for (const path of gone) {
        const i = changed.findIndex((c) => c.path === path);
        if (i >= 0) changed.splice(i, 1);
      }
      return null;
    }
    case "diff":
      return { binary: true, text: "", truncated: false };
    case "stashes":
      return { stashes: stashes.slice(p.skip ?? 0, (p.skip ?? 0) + (p.limit ?? 30)), total: stashes.length };
    case "stashDiff":
    case "commitDiff":
      await wait(120);
      return fakeDiff(p.path, p.binary, p.origPath);
    case "pathsExist":
      // Stashing took the new and renamed files away.
      return (p.paths as string[]).map((path) => !stashes.some((s) => s.files.some((f) => f.path === path && (f.kind === "A" || f.kind === "R"))));
    case "history": {
      // A branch with 150 commits of its own, more than the 100 the list loads at once.
      const commits = ownHistory.slice(p.skip ?? 0, (p.skip ?? 0) + (p.limit ?? 100));
      return { commits, unpushed: ownHistory.slice(0, 6).map((c) => c.full), more: (p.skip ?? 0) + commits.length < ownHistory.length, own: ownHistory.map((c) => c.full), landed: [] };
    }
    case "reorder":
      // Git replays the commits one by one and says how far it is.
      for (let i = 1; i <= 6; i++) {
        logLine(`Rebasing (${i}/6)`);
        await wait(450);
      }
      (window as unknown as { lastReorder: string[] }).lastReorder = p.order;
      ownHistory = p.order.map((h: string) => ownHistory.find((c) => c.full === h)!);
      return "restore-1";
    case "fileHistory":
    case "branches":
    case "deletedBranches":
    case "restorePoints":
      return [];
    case "prContext":
      return { repo: null };
    case "commitDetails":
      return { body: "", files: stashes[0].files };
  }
  throw new Error(`The demo doesn't fake '${method}'.`);
}

// ---------- The stand-in hub ----------

let frame = 0;
let cover: HTMLElement | null = null;
let screen: { render: () => HTMLElement; enter?: () => void } | null = null;

const hubObj = {
  version: 1,
  id: "git",
  call: <T>(method: string, params: Record<string, unknown> = {}) => call(method, params) as Promise<T>,
  onLog: (f: (level: string, text: string) => void) => {
    logListeners.add(f);
    return () => logListeners.delete(f);
  },
  ui: { h, icon, registerIcon, toast, modal, dialogOpen: () => document.querySelector(".backdrop") !== null, confirmDialog, errorText, plural, contextMenu },
  storage: {
    get: <T>(key: string): T | null => {
      try {
        const v = localStorage.getItem(`demo:${key}`);
        return v === null ? null : (JSON.parse(v) as T);
      } catch {
        return null;
      }
    },
    set: (key: string, value: unknown) => {
      try {
        localStorage.setItem(`demo:${key}`, JSON.stringify(value));
      } catch {
        // Not kept.
      }
    },
  },
  avatars: { avatar: (name: string) => h("span", { class: "avatar" }, name.slice(0, 1)), loadAvatars: async () => {} },
  app: {
    busy: () => false,
    busyLabel: () => "",
    rerender: () => {
      // A timer, not an animation frame: those don't fire while the tab is in the background.
      if (!frame) frame = window.setTimeout(() => ((frame = 0), render()), 16);
    },
    project: () => ({ root: "C:/Users/you/Repos/Marmortal", name: "Marmortal", displayName: "Marmortal", branch: "feat/bp-migration", baseBranch: "develop" }),
    setBranch: () => {},
    // Like the hub: the cover lies over the page while a step runs.
    cover: (el: HTMLElement | null) => {
      if (el) el.classList.add("page-cover");
      // Set while the page draws, so this drawing already shows it.
      cover = el;
    },
    activePage: () => "git",
    go: () => {},
    settings: <T>() => ({ branch_prefixes: ["feat", "fix", "chore", "wip", "junk"] }) as T,
    revealPath: async (path: string) => toast(`(demo) Would show ${path} in Explorer`),
    openUrl: async () => {},
    checkUpdates: async () => ({ branch: "feat/bp-migration", defaultBranch: "develop", onDefaultBranch: false, commits: [], myCommits: 0, hasLocalChanges: true, canPush: true, conflictingFiles: [], editorRunning: false, serverHasMore: 0 }),
  },
} as unknown as Hub;

function demoBar() {
  const toggle = (label: string, on: boolean, flip: () => void) =>
    h("label", { class: "demo-toggle" }, h("input", { type: "checkbox", checked: on, onchange: () => (flip(), loadLockData()) }), label);
  return h(
    "aside",
    { class: "sidebar demo-side" },
    h("div", { class: "col gap-s" }, h("strong", {}, "UE Dev Hub"), h("span", { class: "muted small" }, "Marmortal")),
    h("nav", { class: "col gap-2" }, h("button", { class: "nav-item on" }, icon("git", 18), "Git")),
    h(
      "div",
      { class: "demo-panel col gap-s" },
      h("strong", { class: "small" }, "Demo controls"),
      h("p", { class: "small muted" }, "Real lockable files and locks from Marmortal, snapshot. Nothing you do here touches Git or the server."),
      toggle("You're a repo admin", S.admin, () => (S.admin = !S.admin)),
      h(
        "button",
        {
          class: "btn small",
          onclick: () => {
            const l = S.files.find((f) => !S.locks.some((x) => x.path === f) && changed.some((c) => c.path === f));
            if (!l) return toast("(demo) Nothing left to snatch");
            S.locks.push({ id: String(S.nextId++), path: l, owner: "RidgeJustice", lockedAt: new Date().toISOString() });
            toast(`(demo) RidgeJustice locked ${l.split("/").pop()}`);
          },
        },
        "Someone locks a file you changed",
      ),
    ),
  );
}

function render() {
  const lists = [...document.querySelectorAll<HTMLElement>("[data-keep-scroll]")].map((e) => [e.dataset.keepScroll!, e.scrollTop] as const);
  const a = document.activeElement as HTMLElement | null;
  const key = a && (a.getAttribute("aria-label") ?? a.getAttribute("placeholder") ?? a.getAttribute("name"));
  const sel = a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement ? [a.selectionStart, a.selectionEnd] : null;
  let page: HTMLElement;
  try {
    page = screen!.render();
  } catch (e) {
    console.error(e);
    page = h("main", { class: "main" }, h("pre", {}, errorText(e)));
  }
  document.getElementById("app")!.replaceChildren(h("div", { class: "shell" }, demoBar(), h("div", { style: "position:relative;flex:1;min-width:0;display:flex" }, page, cover)));
  for (const [k, top] of lists) {
    const el = document.querySelector<HTMLElement>(`[data-keep-scroll="${CSS.escape(k)}"]`);
    if (el) el.scrollTop = top;
  }
  if (key) {
    const m = [...document.querySelectorAll<HTMLElement>(a!.tagName)].find((e) => (e.getAttribute("aria-label") ?? e.getAttribute("placeholder") ?? e.getAttribute("name")) === key);
    if (m && !document.querySelector(".backdrop")) {
      m.focus();
      if (sel && (m instanceof HTMLInputElement || m instanceof HTMLTextAreaElement)) m.setSelectionRange(sel[0], sel[1]);
    }
  }
}

const ret = activate(hubObj) as { pages: Record<string, { render: () => HTMLElement; enter?: () => void }> };
screen = ret.pages.git;
render();
screen.enter?.();
// Opens on the Locks tab (`?stashes`: the Stashes tab): click it once, the same as a person would.
const startTab = location.search.includes("stashes") ? "Stashes" : "Locks";
const open = setInterval(() => {
  const tab = [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")].find((b) => b.textContent?.startsWith(startTab));
  if (tab) (clearInterval(open), tab.click());
}, 100);
