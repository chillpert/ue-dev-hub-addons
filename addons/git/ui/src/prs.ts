// Pull requests on GitHub: seeing the open ones, opening one for your branch, and reviewing,
// merging or closing them. Only for projects whose server is GitHub.
import { api, hub, type GitOverview, type Pr, type PrCheck, type PrDetails } from "./api";
import { avatar, confirmDialog, errorText, h, icon, loadAvatars, modal, plural, rerender, toast } from "./host";
import { face, loadAvatars as loadLoginAvatars } from "./locks";

const p = {
  /// The project's GitHub repository. Null: not on GitHub (or not known yet), so there's no tab.
  repo: null as { owner: string; name: string } | null,
  list: null as Pr[] | null,
  error: null as string | null,
  loading: false,
  sel: null as number | null,
  details: null as PrDetails | null,
  detailsError: null as string | null,
  /// What's running, like "merge", for disabling buttons.
  working: null as string | null,
  /// Changes with every project, so answers for a previous project are dropped.
  token: 0,
};

/// What the tab needs from the Git page: whether something else is running, and the step that
/// switches to a pull request's branch.
let page = {
  blocked: () => false,
  checkout: async (_number: number, _branch: string) => {},
  checkoutCommit: async (_hash: string, _subject: string, _pr?: number) => {},
};

/// The open pull request for `branch`, if the list knows one.
export function openPrFor(branch: string): Pr | undefined {
  return p.list?.find((x) => x.head === branch && x.state === "open" && x.sameRepo);
}

/// A commit's page on GitHub, or null when the project isn't on GitHub.
export function commitUrl(full: string): string | null {
  return p.repo ? `https://github.com/${p.repo.owner}/${p.repo.name}/commit/${full}` : null;
}

export function setPrPage(hooks: typeof page) {
  page = hooks;
}

export function resetPrs() {
  Object.assign(p, { repo: null, list: null, error: null, loading: false, sel: null, details: null, detailsError: null, working: null });
  p.token++;
}

/// The addon's own settings, kept on this computer.
export const prSettings = {
  draft: () => hub().storage?.get<boolean>("prDraft") === true,
  showAfterOpening: () => hub().storage?.get<boolean>("prShowAfterOpening") !== false,
};

export function prsAvailable(): boolean {
  return !!p.repo;
}

export function prCount(): number {
  return p.list?.length ?? 0;
}

/// Finds out whether the project is on GitHub, then loads the open pull requests in the background.
export async function loadPrContext() {
  const token = p.token;
  try {
    const ctx = await api.prContext();
    if (token !== p.token) return;
    p.repo = ctx.repo;
  } catch {
    // An older helper without pull requests: no tab.
    p.repo = null;
  }
  rerender();
  if (p.repo) loadPrs();
}

export async function loadPrs() {
  if (!p.repo || p.loading) return;
  const token = p.token;
  p.loading = true;
  rerender();
  try {
    const list = await api.prList();
    if (token !== p.token) return;
    p.list = list.open;
    loadLoginAvatars(list.open.map((x) => x.author));
    p.error = null;
    if (p.sel !== null && !list.open.some((x) => x.number === p.sel) && p.details?.state === "open") p.sel = null;
  } catch (e) {
    if (token !== p.token) return;
    p.error = errorText(e);
  } finally {
    if (token === p.token) p.loading = false;
  }
  rerender();
  if (p.sel !== null) loadDetails();
}

async function loadDetails() {
  const number = p.sel;
  if (number === null) return;
  const token = p.token;
  try {
    const d = await api.prDetails(number);
    if (token !== p.token || p.sel !== number) return;
    p.details = d;
    loadAvatars(d.commitList.map((c) => c.email));
    p.detailsError = null;
  } catch (e) {
    if (token !== p.token || p.sel !== number) return;
    p.detailsError = errorText(e);
  }
  rerender();
}

function select(number: number) {
  if (p.sel === number) return;
  p.sel = number;
  p.details = null;
  p.detailsError = null;
  rerender();
  loadDetails();
}

/// The open pull request for the branch you're on, if there is one.
export function currentPr(o: GitOverview): Pr | undefined {
  return p.list?.find((x) => x.sameRepo && x.head === o.branch);
}

/// "3 hours ago", from GitHub's timestamp.
export function ago(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${plural(days, "day")} ago`;
  const months = Math.round(days / 30);
  return months < 12 ? `${plural(months, "month")} ago` : `${plural(Math.round(days / 365), "year")} ago`;
}

function statePill(pr: Pr) {
  if (pr.state === "merged") return h("span", { class: "pill on" }, "Merged");
  if (pr.state === "closed") return h("span", { class: "pill missing" }, "Closed");
  if (pr.draft) return h("span", { class: "pill" }, "Draft");
  return h("span", { class: "pill unchanged" }, "Open");
}

async function act(what: string, f: () => Promise<unknown>, done?: string) {
  if (p.working) return;
  p.working = what;
  rerender();
  try {
    await f();
    if (done) toast(done);
  } catch (e) {
    toast(errorText(e), "error");
  }
  p.working = null;
  await loadPrs();
}

function open(url: string) {
  hub()
    .app.openUrl(url)
    .catch((e) => toast(errorText(e), "error"));
}

// ---------- In the page's header ----------

/// Next to Push: the branch's pull request, or a button to open one.
export function prHeaderButton(o: GitOverview): HTMLElement | null {
  if (!p.repo || o.onBase) return null;
  const mine = currentPr(o);
  if (mine)
    return h(
      "button",
      { class: "btn", title: `${mine.title}. Show this branch's pull request.`, onclick: () => showPr(mine.number) },
      icon("branch", 16),
      `#${mine.number}`,
      mine.draft && h("span", { class: "muted small" }, "Draft"),
    );
  // Before the list has loaded, it's not known whether there is one already.
  if (p.list === null) return null;
  return h(
    "button",
    {
      class: "btn",
      disabled: page.blocked() || !o.onServer,
      title: o.onServer ? `Ask to get ${o.branch} into ${o.baseBranch}` : "Publish the branch first",
      onclick: () => createDialog(o),
    },
    icon("branch", 16),
    "Open pull request",
  );
}

let showTab: () => void = () => {};

/// How the header's button opens the tab.
export function onShowPrTab(fn: () => void) {
  showTab = fn;
}

function showPr(number: number) {
  showTab();
  select(number);
}

/// Opens the Git page on this pull request, from the hub's branch list.
export function showPrFromHub(number: number) {
  hub().app.go("git");
  showPr(number);
}

// ---------- Dialogs ----------

/// "fix/save-menu-crash" becomes "Save menu crash".
function titleFrom(branch: string): string {
  const words = (branch.split("/").pop() ?? branch).replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
}

function field(label: string, control: HTMLElement, note?: string) {
  return h("label", { class: "field" }, h("span", { class: "small muted" }, label), control, note && h("span", { class: "small muted" }, note));
}

async function createDialog(o: GitOverview) {
  let title = titleFrom(o.branch);
  let body = "";
  let base = o.baseBranch;
  let draft = prSettings.draft();
  const bases = [o.baseBranch, ...o.branches.filter((b) => b !== o.baseBranch && b !== o.branch)];
  const input = await modal<boolean>((close) => {
    const create = h("button", { class: "btn primary", onclick: () => close(true) }, icon("branch", 16), "Open pull request") as HTMLButtonElement;
    const refresh = () => (create.disabled = !title.trim());
    refresh();
    return h(
      "div",
      { class: "card wide col gap" },
      h("h2", {}, "Open a pull request"),
      h("p", { class: "muted small" }, "Asks the team to look at ", h("span", { class: "mono" }, o.branch), " and take it into the branch you choose."),
      o.ahead > 0 && h("div", { class: "banner warn small" }, `${plural(o.ahead, "commit")} on this computer ${o.ahead === 1 ? "isn't" : "aren't"} pushed yet, so ${o.ahead === 1 ? "it isn't" : "they aren't"} part of the pull request until you push.`),
      field(
        "Title",
        h("input", {
          type: "text",
          name: "pr-title",
          value: title,
          oninput: (e: Event) => {
            title = (e.target as HTMLInputElement).value;
            refresh();
          },
        }),
      ),
      field("Description", h("textarea", { rows: 6, name: "pr-body", placeholder: "What changed, and how to test it", oninput: (e: Event) => (body = (e.target as HTMLTextAreaElement).value) })),
      field(
        "Into",
        h("select", { class: "select", "aria-label": "Branch to merge into", onchange: (e: Event) => (base = (e.target as HTMLSelectElement).value) }, ...bases.map((b) => h("option", { value: b, selected: b === base ? true : undefined }, b))),
      ),
      h(
        "label",
        { class: "option" },
        h("input", { type: "checkbox", checked: draft, onchange: () => (draft = !draft) }),
        h("span", { class: "col" }, h("span", {}, "Open as a draft"), h("span", { class: "muted small" }, "Shows the work without asking for a review yet.")),
      ),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), create),
    );
  }, false);
  if (!input) return;
  await act("create", async () => {
    const pr = await api.prCreate(title, body, base, draft);
    toast(`Opened #${pr.number}.`);
    showTab();
    p.sel = pr.number;
    p.details = null;
    if (prSettings.showAfterOpening()) open(pr.url);
  });
}

async function editDialog(d: PrDetails) {
  let title = d.title;
  let body = d.body;
  const ok = await modal<boolean>((close) => {
    const save = h("button", { class: "btn primary", onclick: () => close(true) }, "Save") as HTMLButtonElement;
    return h(
      "div",
      { class: "card wide col gap" },
      h("h2", {}, `Edit #${d.number}`),
      field(
        "Title",
        h("input", {
          type: "text",
          name: "pr-title",
          value: title,
          oninput: (e: Event) => {
            title = (e.target as HTMLInputElement).value;
            save.disabled = !title.trim();
          },
        }),
      ),
      field("Description", h("textarea", { rows: 8, name: "pr-body", value: body, oninput: (e: Event) => (body = (e.target as HTMLTextAreaElement).value) })),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), save),
    );
  }, false);
  if (ok) await act("edit", () => api.prEdit(d.number, title, body), "Saved.");
}

async function reviewDialog(d: PrDetails) {
  let body = "";
  const verdict = await modal<"approve" | "requestChanges" | "comment" | null>((close) => {
    const needsText = [
      h("button", { class: "btn", disabled: true, onclick: () => close("comment") }, "Comment") as HTMLButtonElement,
      h("button", { class: "btn", disabled: true, onclick: () => close("requestChanges") }, "Request changes") as HTMLButtonElement,
    ];
    return h(
      "div",
      { class: "card wide col gap" },
      h("h2", {}, `Review #${d.number}`),
      h("p", { class: "muted small" }, d.title),
      field(
        "Your comment",
        h("textarea", {
          rows: 5,
          name: "pr-review",
          placeholder: "Optional when you approve",
          oninput: (e: Event) => {
            body = (e.target as HTMLTextAreaElement).value;
            needsText.forEach((b) => (b.disabled = !body.trim()));
          },
        }),
      ),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Cancel"), ...needsText, h("button", { class: "btn primary", onclick: () => close("approve") }, icon("check", 16), "Approve")),
    );
  }, null);
  if (!verdict) return;
  const done = { approve: "Approved.", requestChanges: "Asked for changes.", comment: "Comment added." }[verdict];
  await act("review", () => api.prReview(d.number, verdict, body), done);
}

const MERGE_LABELS: Record<string, [string, string]> = {
  rebase: ["Rebase and merge", "Puts the commits on top of the other branch one by one. No merge commit."],
  squash: ["Squash and merge", "Turns all the commits into one on the other branch."],
  merge: ["Merge commit", "Keeps the commits and adds a merge commit."],
};

async function mergeDialog(d: PrDetails) {
  if (d.mergeMethods.length === 0) {
    toast("This repository doesn't let pull requests be merged from here. Open it on GitHub.", "error");
    return;
  }
  let method = d.mergeMethods[0];
  const ok = await modal<boolean>(
    (close) =>
      h(
        "div",
        { class: "card wide col gap" },
        h("h2", {}, `Merge #${d.number} into ${d.base}?`),
        h("p", { class: "muted small" }, d.title),
        d.mergeMethods.length > 1
          ? h(
              "div",
              { class: "col" },
              ...d.mergeMethods.map((m) =>
                h(
                  "label",
                  { class: "option" },
                  h("input", { type: "radio", name: "merge-method", checked: m === method, onchange: () => (method = m) }),
                  h("span", { class: "col" }, h("span", {}, MERGE_LABELS[m]?.[0] ?? m), h("span", { class: "muted small" }, MERGE_LABELS[m]?.[1] ?? "")),
                ),
              ),
            )
          : h("p", { class: "muted small" }, `${MERGE_LABELS[method]?.[0] ?? method}. ${MERGE_LABELS[method]?.[1] ?? ""}`),
        h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), h("button", { class: "btn primary", onclick: () => close(true) }, "Merge")),
      ),
    false,
  );
  if (ok) await act("merge", () => api.prMerge(d.number, method), `Merged #${d.number} into ${d.base}.`);
}

async function closePr(d: PrDetails) {
  if (!(await confirmDialog(`Close #${d.number} without merging?`, "The branch and its commits stay. The pull request can be opened again later.", "Close pull request", true))) return;
  await act("close", () => api.prSetOpen(d.number, false), `Closed #${d.number}.`);
}

// ---------- The tab ----------

/// What stands between the pull request and a merge, in a sentence.
function mergeNote(d: PrDetails): { text: string; tone: "ok" | "warn" | "error" | "" } {
  if (d.state !== "open") return { text: "", tone: "" };
  if (d.draft) return { text: "A draft. Mark it ready when it should be reviewed.", tone: "" };
  switch (d.mergeableState) {
    case "clean":
      return { text: "Ready to merge.", tone: "ok" };
    case "dirty":
      return { text: `Conflicts with ${d.base}. Update the branch with the latest ${d.base} first.`, tone: "error" };
    case "behind":
      return { text: `Behind ${d.base}. Update the branch first.`, tone: "warn" };
    case "blocked":
      return { text: "Can't be merged yet: it still needs an approval or passing checks.", tone: "warn" };
    case "unstable":
      return { text: "Can be merged, but some checks are failing or still running.", tone: "warn" };
    default:
      return { text: "GitHub is still working out whether it can be merged. Look again in a moment.", tone: "" };
  }
}

function checkRow(c: PrCheck) {
  const tone = { success: "ok", failure: "error", pending: "pending", skipped: "" }[c.status] ?? "";
  const word = { success: "Passed", failure: "Failed", pending: "Running", skipped: "Skipped" }[c.status] ?? c.status;
  return h(
    "div",
    { class: "pr-line", role: c.url ? "link" : undefined, title: c.url ? "Show this check on GitHub" : undefined, onclick: c.url ? () => open(c.url) : undefined },
    c.status === "pending" ? h("span", { class: "spinner small" }) : h("span", { class: `dot ${tone}` }),
    h("span", { class: "grow ellipsis" }, c.name),
    h("span", { class: "muted small" }, word),
  );
}

const REVIEW_WORDS: Record<string, [string, string]> = { approved: ["Approved", "ok"], changesRequested: ["Wants changes", "error"], commented: ["Commented", ""] };

function detailsPane(o: GitOverview) {
  const listed = p.list?.find((x) => x.number === p.sel);
  const d = p.details && p.details.number === p.sel ? p.details : null;
  const pr = d ?? listed;
  if (p.sel === null || !pr) return h("section", { class: "pane", "aria-label": "Pull request" }, h("div", { class: "empty" }, p.list?.length ? "Pick a pull request." : ""));
  const busy = !!p.working || page.blocked();
  const open_ = pr.state === "open";
  const mayManage = !!d && (d.canWrite || d.mine);
  const note = d ? mergeNote(d) : { text: "", tone: "" };
  return h(
    "section",
    { class: "pane", "aria-label": "Pull request" },
    h(
      "div",
      { class: "pane-head top" },
      h(
        "div",
        { class: "col grow min0 gap-xs" },
        h("div", { class: "row gap-s" }, h("strong", { class: "ellipsis" }, pr.title), h("span", { class: "muted nowrap" }, `#${pr.number}`), statePill(pr)),
        h(
          "span",
          { class: "muted small" },
          `${pr.author} wants to merge ${d ? plural(d.commits, "commit") : "changes"} from `,
          h("span", { class: "mono branch-name" }, pr.head),
          " into ",
          h("span", { class: "mono branch-name" }, pr.base),
          ` · updated ${ago(pr.updated)}`,
        ),
      ),
      h("button", { class: "btn small", title: "Show the whole conversation on GitHub", onclick: () => open(pr.url) }, icon("external", 14), "GitHub"),
    ),
    h(
      "div",
      { class: "pr-actions" },
      pr.sameRepo &&
        pr.head !== o.branch &&
        open_ &&
        h(
          "button",
          { class: "btn small", disabled: busy || o.editorRunning, title: o.editorRunning ? "Close Unreal Editor first" : `Switch to ${pr.head} to try it`, onclick: () => page.checkout(pr.number, pr.head) },
          icon("branch", 14),
          "Switch to this branch",
        ),
      pr.head === o.branch && pr.sameRepo && h("span", { class: "pill on" }, "You're on this branch"),
      mayManage && open_ && h("button", { class: "btn small", disabled: busy, onclick: () => editDialog(d!) }, "Edit"),
      mayManage &&
        open_ &&
        h(
          "button",
          { class: "btn small", disabled: busy, onclick: () => act("draft", () => api.prSetDraft(pr.number, !pr.draft), pr.draft ? "Marked as ready for review." : "Changed to a draft.") },
          pr.draft ? "Ready for review" : "Back to draft",
        ),
      d && open_ && !d.mine && h("button", { class: "btn small", disabled: busy, onclick: () => reviewDialog(d) }, icon("check", 14), "Review..."),
      mayManage && open_ && h("button", { class: "btn small", disabled: busy, onclick: () => closePr(d!) }, "Close"),
      mayManage && pr.state === "closed" && h("button", { class: "btn small", disabled: busy, onclick: () => act("reopen", () => api.prSetOpen(pr.number, true), `Opened #${pr.number} again.`) }, "Open again"),
      d &&
        d.canWrite &&
        open_ &&
        !pr.draft &&
        h(
          "button",
          {
            class: "btn small primary",
            disabled: busy || d.mergeable === false || d.mergeableState === "blocked",
            title: d.mergeable === false ? "It has conflicts" : d.mergeableState === "blocked" ? "It still needs an approval or passing checks" : `Merge into ${d.base}`,
            onclick: () => mergeDialog(d),
          },
          p.working === "merge" && h("span", { class: "spinner small" }),
          "Merge...",
        ),
    ),
    p.detailsError && h("div", { class: "banner error inset" }, h("p", { class: "pre grow" }, p.detailsError), h("button", { class: "btn small", onclick: () => loadDetails() }, "Try again")),
    !d && !p.detailsError && h("div", { class: "empty" }, h("span", { class: "spinner" })),
    d &&
      h(
        "div",
        { class: "scroll pr-body", "data-keep-scroll": "pr-details" },
        note.text && h("div", { class: `banner ${note.tone} small pr-status` }, note.text),
        h(
          "div",
          { class: "pr-stats" },
          h("div", { class: "pr-stat" }, h("strong", {}, String(d.commits)), h("span", {}, d.commits === 1 ? "commit" : "commits")),
          h("div", { class: "pr-stat" }, h("strong", {}, String(d.changedFiles)), h("span", {}, d.changedFiles === 1 ? "file changed" : "files changed")),
          h("div", { class: "pr-stat" }, h("strong", {}, h("span", { class: "plus" }, `+${d.additions}`), " ", h("span", { class: "minus" }, `−${d.deletions}`)), h("span", {}, "lines")),
        ),
        h(
          "div",
          { class: "pr-cards" },
          h(
            "div",
            { class: "pr-card" },
            h("h3", {}, "Checks"),
            d.checks.length ? h("div", { class: "pr-lines" }, ...d.checks.map(checkRow)) : h("p", { class: "muted small" }, "None ran for this pull request."),
          ),
          h(
            "div",
            { class: "pr-card" },
            h("h3", {}, "Reviews"),
            d.reviews.length
              ? h(
                  "div",
                  { class: "pr-lines" },
                  ...d.reviews.map((r) => {
                    const [word, tone] = REVIEW_WORDS[r.state] ?? [r.state, ""];
                    return h("div", { class: "pr-line static" }, h("span", { class: `dot ${tone}` }), h("span", { class: "grow ellipsis" }, r.user), h("span", { class: "muted small" }, word));
                  }),
                )
              : h("p", { class: "muted small" }, "Nobody has reviewed it yet."),
          ),
        ),
        h("div", { class: "pr-card" }, h("h3", {}, "Description"), d.body.trim() ? h("p", { class: "pr-text" }, d.body) : h("p", { class: "muted small" }, "No description.")),
        d.commitList.length > 0 && commitsCard(d, busy),
      ),
  );
}

/// The pull request's commits, newest first: each can be looked at on GitHub or checked out.
function commitsCard(d: PrDetails, busy: boolean) {
  const url = (c: { full: string }) => (p.repo ? `https://github.com/${p.repo.owner}/${p.repo.name}/pull/${d.number}/commits/${c.full}` : d.url);
  return h(
    "div",
    { class: "pr-card" },
    h("div", { class: "row between" }, h("h3", {}, `Commits (${d.commitList.length}${d.commits > d.commitList.length ? ` of ${d.commits}` : ""})`), h("span", { class: "muted small" }, "Right-click for more")),
    h(
      "div",
      { class: "pr-commits" },
      ...d.commitList.map((c) =>
        h(
          "div",
          {
            class: "pr-commit",
            title: `${c.subject}\n${c.full}`,
            oncontextmenu: (e: MouseEvent) =>
              hub().ui.contextMenu(e, [
                { label: "Check out this commit...", disabled: busy, onClick: () => page.checkoutCommit(c.full, c.subject, d.number) },
                { label: "View on GitHub", onClick: () => open(url(c)) },
                "separator",
                { label: "Copy hash", onClick: () => navigator.clipboard.writeText(c.full).then(() => toast("Copied the hash.")) },
              ]),
          },
          avatar(c.author, c.email),
          h("div", { class: "col grow min0" }, h("span", { class: "ellipsis" }, c.subject), h("span", { class: "muted small ellipsis" }, `${c.author} · ${ago(c.date)} · `, h("span", { class: "hash" }, c.hash))),
          h(
            "span",
            { class: "pr-commit-actions" },
            h("button", { class: "btn small", disabled: busy, title: "Set the files on disk to this commit, to try it", onclick: () => page.checkoutCommit(c.full, c.subject, d.number) }, "Check out"),
            h("button", { class: "icon-btn", title: "View on GitHub", "aria-label": "View on GitHub", onclick: () => open(url(c)) }, icon("external", 14)),
          ),
        ),
      ),
    ),
  );
}

export function prsTab(o: GitOverview) {
  const list = p.list ?? [];
  const here = currentPr(o);
  const left = h(
    "section",
    { class: "pane", "aria-label": "Open pull requests" },
    h(
      "div",
      { class: "pane-head" },
      h("span", { class: "strong grow" }, p.list === null ? "Pull requests" : list.length ? `${plural(list.length, "open pull request")}` : "No open pull requests"),
      h("button", { class: "icon-btn", title: "Look again", "aria-label": "Refresh pull requests", disabled: p.loading, onclick: () => loadPrs() }, p.loading ? h("span", { class: "spinner small" }) : icon("refresh", 16)),
      !o.onBase &&
        !here &&
        p.list !== null &&
        h(
          "button",
          { class: "btn small", disabled: page.blocked() || !o.onServer || !!p.working, title: o.onServer ? `Open one for ${o.branch}` : "Publish the branch first", onclick: () => createDialog(o) },
          icon("plus", 14),
          "Open one...",
        ),
    ),
    p.error && h("div", { class: "banner error inset" }, h("p", { class: "pre grow" }, p.error), h("button", { class: "btn small", onclick: () => loadPrs() }, "Try again")),
    list.length
      ? h(
          "div",
          { class: "scroll", "data-keep-scroll": "pr-list" },
          ...list.map((x) =>
            h(
              "div",
              { class: `hist-row ${x.number === p.sel ? "on" : ""}`, onclick: () => select(x.number) },
              h("span", { title: `@${x.author}` }, face(x.author, 24)),
              h(
                "div",
                { class: "col grow min0" },
                h("span", { class: "row gap-s" }, h("span", { class: "ellipsis" }, x.title), x.draft && h("span", { class: "pill" }, "Draft"), x.head === o.branch && x.sameRepo && h("span", { class: "pill on" }, "This branch")),
                h("span", { class: "muted small ellipsis" }, `${x.mine ? "you" : x.author} · ${x.head}`),
              ),
              h("span", { class: "pr-side" }, h("span", { class: "pr-num" }, `#${x.number}`), h("span", { class: "muted small nowrap" }, ago(x.updated))),
            ),
          ),
        )
      : h(
          "div",
          { class: "empty" },
          p.list === null && !p.error
            ? h("span", { class: "spinner" })
            : !p.error && h("div", { class: "col gap-s center", style: "max-width: 320px" }, icon("branch", 28), h("span", {}, "A pull request asks the team to look at a branch before it goes into the shared one. Open one from your branch when it's pushed.")),
        ),
    p.repo && h("div", { class: "pane-foot muted small" }, `${p.repo.owner}/${p.repo.name} on GitHub`),
  );
  return h("div", { class: "git-split" }, left, detailsPane(o));
}

// ---------- Settings (the cog in Settings > Addons) ----------

export function prSettingsView(redraw: () => void): HTMLElement {
  const storage = hub().storage;
  const toggle = (key: string, on: boolean, title: string, note: string) =>
    h(
      "label",
      { class: "option" },
      h("input", {
        type: "checkbox",
        checked: on,
        onchange: () => {
          storage?.set(key, !on);
          redraw();
        },
      }),
      h("span", { class: "col" }, h("span", {}, title), h("span", { class: "muted small" }, note)),
    );
  return h(
    "div",
    { class: "col" },
    h("div", { class: "section-label" }, "Pull requests"),
    toggle("prDraft", prSettings.draft(), "Open pull requests as drafts", "The box in the dialog starts ticked. You can still untick it each time."),
    toggle("prShowAfterOpening", prSettings.showAfterOpening(), "Show a new pull request on GitHub", "Opens it in your browser right after it's made, to add reviewers or labels."),
    h("p", { class: "muted small" }, "These are your own choices on this computer. Pull requests use the GitHub sign-in Git already has."),
  );
}
