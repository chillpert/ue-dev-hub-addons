// The Onboarding addon: the project's first steps, from [addons.onboarding] in ue-dev-hub.toml,
// shown in a dialog the first time someone opens the project. Steps move on by themselves once
// they're done. Skipping counts as finished. Only the dialog's own buttons close it; on older hubs
// Escape or a click beside it also does, and then it asks again next time.
import type { Activate } from "ue-dev-hub-addon-api";
import { hiddenFor, readFlow, signedIn, type Flow, type Step } from "./steps";
import "./style.css";

export { hiddenFor, matches, readFlow, signedIn } from "./steps";

type Outcome = "finished" | "skipped" | "later";
type SigninStep = Extract<Step, { type: "signin" }>;

/** How long a sign-in page may take to show where it lands before it's shown anyway. */
const CHECK_TIMEOUT_MS = 20000;
/** How long a page's address must stay the same before the check trusts it. */
const SETTLE_MS = 2000;

const activate: Activate = (hub) => {
  const { h, icon, toast } = hub.ui;
  hub.ui.registerIcon("onb-user", '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>');
  hub.ui.registerIcon("onb-back", '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>');
  hub.ui.registerIcon("onb-flag", '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>');
  hub.ui.registerIcon("onb-users", '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>');

  /** Increases with every project change, so a flow waiting to start for another project stops. */
  let gen = 0;
  /** The dialog that's open, so it isn't opened twice. */
  let open = false;

  /** The project's main folder, so the outcome follows the person into every folder of it. Older hubs only know the root. */
  const root = () => {
    const p = hub.app.project();
    return p?.folder?.mainRoot ?? p?.root ?? "";
  };
  const storeKey = () => `finished:${root()}`;
  /** The outcome, including one saved under this folder's own root before outcomes were kept per project. */
  const saved = () => hub.storage.get<string>(storeKey()) ?? hub.storage.get<string>(`finished:${hub.app.project()?.root ?? ""}`);
  const finishedHere = () => saved() !== null;
  const flow = (): Flow => readFlow(hub.app.settings());

  /** Waits until no other dialog is open, like the hub's own questions at startup. */
  const whenQuiet = (mine: number) =>
    new Promise<boolean>((resolve) => {
      const check = () => {
        if (mine !== gen) return resolve(false);
        if (!hub.ui.dialogOpen() && hub.app.project()) return resolve(true);
        window.setTimeout(check, 400);
      };
      window.setTimeout(check, 600);
    });

  async function run(f: Flow): Promise<Outcome> {
    if (open || f.steps.length === 0) return "later";
    open = true;
    let index = 0;
    let cleanup: (() => void) | null = null;
    /** Pages this run opened, closed when it ends. */
    const used = new Set<string>();
    let closed = false;
    const stopStep = () => {
      cleanup?.();
      cleanup = null;
    };

    const outcome = await hub.ui.modal<Outcome>((close) => {
      const card = h("div", { class: "card onb" });
      const finish = (o: Outcome) => {
        stopStep();
        close(o);
      };
      const next = () => {
        stopStep();
        index++;
        if (index >= f.steps.length) return finish("finished");
        draw();
      };

      // Sign-in steps in a row are checked and shown as one, so they share one progress dot.
      const screens: number[] = [];
      f.steps.forEach((st, i) => {
        if (!(st.type === "signin" && i > 0 && f.steps[i - 1].type === "signin")) screens.push(i);
      });
      const screenOf = (i: number) => screens.filter((start) => start <= i).length - 1;

      /** The top line: where you are, and a way out. */
      const top = () =>
        h(
          "div",
          { class: "onb-top" },
          h("span", { class: "onb-flow" }, f.title),
          screens.length > 1 &&
            h(
              "div",
              { class: "onb-dots", "aria-label": `Step ${screenOf(index) + 1} of ${screens.length}` },
              ...screens.map((_, n) => h("span", { class: `onb-dot ${n < screenOf(index) ? "past" : n === screenOf(index) ? "now" : ""}` })),
            ),
          h("button", { class: "onb-skip", title: "Don't show these steps again. You can run them later from Settings > Addons.", onclick: () => finish("skipped") }, "Skip setup"),
        );

      /** A centred message: icon, title, text and buttons. */
      const message = (ic: string, title: string, text: string, ...actions: Node[]) =>
        h(
          "div",
          { class: "onb-center" },
          h("div", { class: "onb-icon" }, icon(ic, 26)),
          h("h2", {}, title),
          text && h("p", { class: "muted onb-text" }, text),
          actions.length > 0 && h("div", { class: "onb-actions" }, ...actions),
        );

      const draw = () => {
        const step = f.steps[index];
        card.classList.toggle("wide", false);
        card.replaceChildren(top(), ...view(step));
        hub.app.rerender();
      };

      const view = (step: Step): Node[] => {
        switch (step.type) {
          case "signin":
            return signin(step);
          case "role": {
            const choose = async (i: number) => {
              const screens = hub.app.sidebarItems!().map((e) => e.screen);
              try {
                await hub.app.setHidden!(hiddenFor(step.roles[i], screens));
                next();
              } catch (e) {
                toast(hub.ui.errorText(e), "error");
              }
            };
            return [
              h(
                "div",
                { class: "onb-center" },
                h("div", { class: "onb-icon" }, icon("onb-users", 26)),
                h("h2", {}, step.label),
                step.note && h("p", { class: "muted onb-text" }, step.note),
                h(
                  "div",
                  { class: "onb-roles" },
                  ...step.roles.map((r, i) => h("button", { class: "onb-role", onclick: () => void choose(i) }, h("span", { class: "strong" }, r.label), r.note && h("span", { class: "muted small" }, r.note))),
                ),
                h("p", { class: "muted small onb-text" }, "This only changes what your sidebar shows. Change it any time in Settings > Home screen > Sidebar."),
              ),
            ];
          }
          case "done":
            return [message("onb-flag", step.label, step.note, h("button", { class: "btn primary", onclick: () => finish("finished") }, "Get started"))];
          case "unknown":
            return [
              message(
                "alert",
                step.label,
                `This step ("${step.name}") needs a newer version of the Onboarding addon. Update it in Settings > Addons.`,
                h("button", { class: "btn primary", onclick: () => next() }, "Continue"),
              ),
            ];
        }
      };

      /**
       * Loads each sign-in step's page out of sight and reports, per step, whether it lands
       * where a signed-in person lands. Some sites load a page and only then send you to their
       * login, so each answer waits until the address has stayed the same for a moment. The
       * pages stay loaded, so a login that's needed shows without loading again.
       */
      const check = (indices: number[]) =>
        Promise.all(
          indices.map(
            (i) =>
              new Promise<boolean>((resolve) => {
                const step = f.steps[i] as SigninStep;
                const key = `signin-${i}`;
                used.add(key);
                let loaded = false;
                let lastUrl: string | null = null;
                let lastChange = 0;
                let over = false;
                const seen = (url: string | null) => {
                  if (url && url !== lastUrl) {
                    lastUrl = url;
                    lastChange = Date.now();
                  }
                };
                const end = (done: boolean) => {
                  if (over) return;
                  over = true;
                  off();
                  window.clearInterval(poll);
                  window.clearTimeout(giveUp);
                  resolve(done);
                };
                const decide = () => {
                  if (closed) return end(false);
                  if (loaded && lastUrl && Date.now() - lastChange >= SETTLE_MS) end(signedIn(step, lastUrl));
                };
                const off = hub.web.onNavigate(key, (url) => {
                  loaded = true;
                  seen(url);
                  decide();
                });
                // Web apps also move without loading a page, which onNavigate doesn't see.
                const poll = window.setInterval(() => {
                  void hub.web.url(key).then((u) => {
                    if (loaded) seen(u);
                    decide();
                  }, () => {});
                }, 400);
                const giveUp = window.setTimeout(() => end(false), CHECK_TIMEOUT_MS);
                void hub.web.preload(key, step.url, { allow: step.allow }).catch(() => end(false));
              }),
          ),
        );

      /** Where each sign-in step stands after a check: signed in already, or not. */
      const checked = new Map<number, boolean>();
      /** Someone logged in during this run, so later steps' earlier answers may be out of date. */
      let loggedIn = false;

      /** A spinner screen while sign-ins are checked. */
      const checking = (title: string) =>
        h("div", { class: "onb-center" }, h("div", { class: "onb-icon" }, h("span", { class: "spinner" })), h("h2", {}, title), h("p", { class: "muted onb-text" }, "Checking whether you're already signed in..."));

      /**
       * A sign-in step. The first one checks itself and every sign-in step right after it at
       * once: when all are signed in, one screen says so. Otherwise only the logins that are
       * needed show, and each moves on by itself once it's done.
       */
      const signin = (step: SigninStep): Node[] => {
        const at = index;
        const body = h("div", { class: "onb-signin" });

        if (!checked.has(at)) {
          let end = at;
          while (end < f.steps.length && f.steps[end].type === "signin") end++;
          const group = Array.from({ length: end - at }, (_, n) => at + n);
          body.replaceChildren(checking(group.length > 1 ? "Checking your sign-ins" : step.label));
          void check(group).then((results) => {
            if (closed || index !== at) return;
            group.forEach((i, n) => checked.set(i, results[n]));
            group.forEach((i, n) => {
              if (results[n]) void hub.web.close(`signin-${i}`);
            });
            if (results.every(Boolean)) {
              const lines = group.map((i) => (f.steps[i] as SigninStep).signedInText).filter(Boolean);
              body.replaceChildren(
                message(
                  "check",
                  "You're already signed in",
                  lines.join(" ") || "Nothing to do here.",
                  h(
                    "button",
                    {
                      class: "btn primary",
                      onclick: () => {
                        index = end - 1;
                        next();
                      },
                    },
                    "Continue",
                  ),
                ),
              );
              hub.app.rerender();
              (body.querySelector("button.primary") as HTMLElement | null)?.focus();
            } else {
              // Straight to the first login that's needed.
              index = group[results.indexOf(false)];
              draw();
            }
          });
          return [body];
        }

        if (checked.get(at)) {
          // Signed in already; only others in the group needed a login.
          queueMicrotask(next);
          return [body];
        }

        const key = `signin-${at}`;
        const login = () => {
          card.classList.add("wide");
          body.replaceChildren(
            h("div", { class: "onb-head" }, h("h2", {}, step.label), step.note && h("p", { class: "muted" }, step.note)),
            h("div", { class: "onb-web" }, hub.web.slot(key, step.url, { allow: step.allow })),
            h(
              "div",
              { class: "onb-foot" },
              h("span", { class: "muted small grow" }, "This step moves on by itself once you're signed in."),
              h("button", { class: "btn small", title: "Back to the previous page", onclick: () => void hub.web.back(key) }, icon("onb-back", 14), "Back"),
              // A login can end up somewhere it loops; this goes back to where the step began.
              h("button", { class: "btn small", title: "Go back to the start of this login", onclick: () => void hub.web.home(key, step.url) }, icon("refresh", 14), "Start over"),
            ),
          );
          hub.app.rerender();
          const done = (url: string | null) => {
            if (index !== at || !url || !signedIn(step, url)) return;
            loggedIn = true;
            next();
          };
          const off = hub.web.onNavigate(key, done);
          const poll = window.setInterval(() => void hub.web.url(key).then(done, () => {}), 400);
          cleanup = () => {
            off();
            window.clearInterval(poll);
            void hub.web.close(key);
          };
        };

        if (loggedIn) {
          // An earlier login may have signed this one in too: check again first.
          body.replaceChildren(checking(step.label));
          void check([at]).then(([done]) => {
            if (closed || index !== at) return;
            if (done) {
              void hub.web.close(key);
              next();
            } else login();
          });
        } else login();
        return [body];
      };

      draw();
      return card;
    }, "later", { dismissible: false });

    closed = true;
    stopStep();
    for (const key of used) void hub.web.close(key);
    open = false;
    hub.app.rerender();
    return outcome;
  }

  /** Runs the flow and remembers a finished or skipped one for this project. */
  async function start(f: Flow) {
    const outcome = await run(f);
    if (outcome !== "later") hub.storage.set(storeKey(), outcome);
  }

  /** On first start for this person and project: once nothing else is asking. */
  async function maybeStart() {
    const mine = ++gen;
    if (finishedHere()) return;
    const f = flow();
    if (f.problems.length) toast(`Onboarding steps in ue-dev-hub.toml:\n${f.problems.join("\n")}`, "error");
    if (f.steps.length === 0) return;
    if (!(await whenQuiet(mine))) return;
    if (!finishedHere()) await start(f);
  }

  void maybeStart();

  /**
   * Where you stand with the steps, and buttons to run them again. Shown on the Settings page,
   * and in the addon's settings dialog, which `close` closes so the steps don't open under it.
   */
  const rerunView = (close?: () => void) => {
    const f = flow();
    const state = saved();
    const status =
      f.steps.length === 0
        ? "This project has no onboarding steps. They go in [addons.onboarding] in ue-dev-hub.toml."
        : state === "skipped"
          ? `You skipped "${f.title}" for this project.`
          : state
            ? `You finished "${f.title}" for this project.`
            : `You haven't finished "${f.title}" for this project yet.`;
    const again = (signOut: boolean) => async () => {
      close?.();
      if (signOut) await hub.web.signOutAll();
      await start(flow());
      hub.app.rerender();
    };
    return h(
      "div",
      { class: "col gap" },
      h("p", { class: "muted" }, status),
      f.steps.length > 0 &&
        h(
          "div",
          { class: "row gap" },
          h("button", { class: "btn", onclick: again(false) }, "Run again"),
          h("button", { class: "btn", title: "Signs you out of every web page in the hub first, so you see the logins a new team member sees.", onclick: again(true) }, "Sign out and run again"),
        ),
    );
  };

  return {
    pages: {},
    projectChanged: () => void maybeStart(),
    settingsCard: { title: "Onboarding", render: () => rerunView() },
    settings: { render: (_redraw, close) => rerunView(close) },
  };
};

export default activate;
