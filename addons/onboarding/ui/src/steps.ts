// Reading the steps from [addons.onboarding] and the rules each step type follows. Nothing here
// touches the page, so it can be checked on its own.

export interface Role {
  label: string;
  note: string;
  /** Sidebar entries to show: screen ids, `*` patterns, or "*" for everything. */
  show: string[];
}

export type Step =
  | { type: "signin"; label: string; note: string; signedInText: string; url: string; doneWhen: string[]; allow: string[] }
  | { type: "role"; label: string; note: string; roles: Role[] }
  | { type: "done"; label: string; note: string }
  /** A step this version doesn't know, like one a newer version adds. */
  | { type: "unknown"; label: string; note: string; name: string };

export interface Flow {
  title: string;
  steps: Step[];
  problems: string[];
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === "string" && v.trim() ? [v.trim()] : []);

function webAddress(url: string): boolean {
  return /^https:\/\/[^/\s]+/i.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
}

/** The flow from the project's settings. Broken steps are left out and named in `problems`. */
export function readFlow(settings: unknown): Flow {
  const s = (settings ?? {}) as Record<string, unknown>;
  const flow: Flow = { title: str(s.title) || "Welcome", steps: [], problems: [] };
  const raw = s.steps;
  if (raw === undefined) return flow;
  if (!Array.isArray(raw)) {
    flow.problems.push("addons.onboarding.steps must be a list: write each step as [[addons.onboarding.steps]].");
    return flow;
  }
  raw.forEach((r, i) => {
    const e = (r ?? {}) as Record<string, unknown>;
    const type = str(e.type);
    const label = str(e.label);
    const note = str(e.note);
    const where = `Step ${i + 1}${label ? ` ("${label}")` : ""}`;
    switch (type) {
      case "signin": {
        const url = str(e.url);
        if (!webAddress(url)) return flow.problems.push(`${where} needs an https address as url.`);
        const doneWhen = list(e.done_when);
        if (doneWhen.length === 0) return flow.problems.push(`${where} needs done_when: the address the page lands on once you're signed in.`);
        flow.steps.push({ type, label: label || "Sign in", note, signedInText: str(e.signed_in), url, doneWhen, allow: list(e.allow) });
        return;
      }
      case "role": {
        const roles: Role[] = [];
        for (const [j, rr] of (Array.isArray(e.roles) ? e.roles : []).entries()) {
          const ro = (rr ?? {}) as Record<string, unknown>;
          const rl = str(ro.label);
          if (!rl) {
            flow.problems.push(`${where}: role ${j + 1} needs a label.`);
            continue;
          }
          roles.push({ label: rl, note: str(ro.note), show: list(ro.show) });
        }
        if (roles.length === 0) return flow.problems.push(`${where} needs roles: write each as [[addons.onboarding.steps.roles]].`);
        flow.steps.push({ type, label: label || "What do you work on?", note, roles });
        return;
      }
      case "done":
        flow.steps.push({ type, label: label || "You're all set", note });
        return;
      default:
        if (!type) return flow.problems.push(`${where} needs a type, like "signin", "role" or "done".`);
        // Kept, so a project can list steps of a newer version; this one says it can't do them.
        flow.steps.push({ type: "unknown", label: label || type, note, name: type });
    }
  });
  return flow;
}

/** `pattern` with `*` matching any run of characters; without one, a prefix. */
export function matches(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return value.startsWith(pattern);
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(value);
}

/** Whether a sign-in page at `url` has finished. */
export function signedIn(step: { doneWhen: string[] }, url: string | null): boolean {
  return !!url && step.doneWhen.some((p) => matches(p, url));
}

/**
 * The sidebar entries to hide for a role: everything its `show` doesn't name. Patterns are
 * exact ids, or use `*` ("addon:webviews:*").
 */
export function hiddenFor(role: Role, screens: string[]): string[] {
  if (role.show.includes("*")) return [];
  const shown = (s: string) => role.show.some((p) => (p.includes("*") ? matches(p, s) : p === s));
  return screens.filter((s) => !shown(s));
}
