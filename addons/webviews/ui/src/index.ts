// The Web pages addon: one sidebar page per entry of [[addons.webviews.pages]] in the project's
// ue-dev-hub.toml, each showing that web page inside the hub.
import type { Activate, AddonPage, Hub } from "ue-dev-hub-addon-api";
import "./style.css";

interface PageConfig {
  label: string;
  url: string;
  icon: string;
  allow: string[];
}

interface Settings {
  pages?: unknown;
}

/** Icons people would use for web tools; anything else gets "link", or "github" on GitHub. */
const ICONS = ["docs", "tasks", "drive", "lock", "chat", "link", "github", "bug", "builds", "cloud", "code", "file", "image", "layout", "box", "folder"];

/** GitHub's mark (Simple Icons, CC0), filled and shrunk to sit with the 24×24 stroke icons. */
const GITHUB_ICON =
  '<path fill="currentColor" stroke="none" transform="translate(2 2) scale(.8333)" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>';

/** The icon for a page: the one it names, else GitHub's for a GitHub address, else "link". */
function iconFor(icon: unknown, url: string): string {
  if (typeof icon === "string" && ICONS.includes(icon)) return icon;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "github.com" || host.endsWith(".github.com")) return "github";
  } catch {
    // Not an address; readPages has already said so.
  }
  return "link";
}

/** A page id from its label: "Tasks" → "tasks", "Team wiki" → "team-wiki". */
function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "page"
  );
}

/** The usable entries, and what's wrong with the others. */
export function readPages(settings: Settings | null): { pages: Map<string, PageConfig>; problems: string[] } {
  const pages = new Map<string, PageConfig>();
  const problems: string[] = [];
  const list = settings?.pages;
  if (list === undefined) return { pages, problems };
  if (!Array.isArray(list)) return { pages, problems: ["addons.webviews.pages must be a list: write each page as [[addons.webviews.pages]]."] };
  list.forEach((raw, i) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    const label = typeof e.label === "string" ? e.label.trim() : "";
    const url = typeof e.url === "string" ? e.url.trim() : "";
    const where = label ? `"${label}"` : `page ${i + 1}`;
    if (!label) return problems.push(`Web page ${i + 1} needs a label.`);
    if (!/^https:\/\/[^/\s]+/i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url)) return problems.push(`${where} needs an https address as url.`);
    let id = slug(label);
    for (let n = 2; pages.has(id); n++) id = `${slug(label)}-${n}`;
    const icon = iconFor(e.icon, url);
    const allow = Array.isArray(e.allow) ? e.allow.filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim()) : [];
    pages.set(id, { label, url, icon, allow });
  });
  return { pages, problems };
}

/// Where each open page is now, by page id. Web apps move around without loading a page, so it's
/// asked for now and then while the page shows.
const addresses = new Map<string, string>();

/** The scheme, host and port of an address, or null when it isn't one. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/// The address without the parts that only make it long, for reading. Copying gives all of it.
function shortAddress(url: string): string {
  return url.replace(/^https:\/\//, "").replace(/\/$/, "");
}

function pageFor(hub: Hub, id: string, c: PageConfig): AddonPage {
  const { h, icon } = hub.ui;
  const web = hub.web;
  const run = (p: Promise<unknown>) => p.catch((e) => hub.ui.toast(hub.ui.errorText(e), "error"));
  const btn = (ic: string, title: string, onclick: () => void) => h("button", { class: "icon-btn", title, "aria-label": title, onclick }, icon(ic, 16));
  return {
    render: () =>
      h(
        "main",
        { class: "main web-page" },
        h(
          "div",
          { class: "web-bar" },
          btn("web-back", "Back", () => run(web.back(id))),
          btn("web-forward", "Forward", () => run(web.forward(id))),
          btn("refresh", "Reload", () => run(web.reload(id))),
          h("button", { class: "web-title", title: `Go to the start page (${c.url})`, onclick: () => run(web.home(id, c.url)) }, icon(c.icon, 15), h("span", { class: "ellipsis" }, c.label)),
          addressField(hub, id, addresses.get(id) ?? c.url),
          h("button", { class: "btn small", title: "Open this page in your browser", onclick: () => run(web.openInBrowser(id)) }, icon("external", 14), "Open in browser"),
        ),
        web.slot(id, c.url, { allow: c.allow }),
      ),
  };
}

/// The page's address, to read, select and copy. Read-only: it shows where the page is.
function addressField(hub: Hub, id: string, url: string) {
  const { h, icon } = hub.ui;
  const copy = () =>
    navigator.clipboard.writeText(url).then(
      () => hub.ui.toast("Copied the link."),
      (e) => hub.ui.toast(hub.ui.errorText(e), "error"),
    );
  return h(
    "div",
    { class: "web-address" },
    url.startsWith("https://") && h("span", { class: "web-lock", title: "Secure connection" }, icon("lock", 12)),
    h("input", {
      type: "text",
      readonly: true,
      "aria-label": `Address of ${id}`,
      value: shortAddress(url),
      title: url,
      // The whole address at once, the way a browser's address bar does it.
      onfocus: (e: Event) => {
        const el = e.target as HTMLInputElement;
        el.value = url;
        el.select();
      },
      // A click right after focusing would drop the selection again; nothing picked means all.
      onclick: (e: Event) => {
        const el = e.target as HTMLInputElement;
        if (el.selectionStart === el.selectionEnd) el.select();
      },
      onblur: (e: Event) => ((e.target as HTMLInputElement).value = shortAddress(url)),
      oncopy: (e: ClipboardEvent) => {
        // Copying the selected text copies the full link, even if only part shows.
        const el = e.target as HTMLInputElement;
        if (el.selectionStart === 0 && el.selectionEnd === el.value.length) {
          e.preventDefault();
          e.clipboardData?.setData("text/plain", url);
        }
      },
    }),
    h("button", { class: "icon-btn", title: "Copy link", "aria-label": "Copy link", onclick: copy }, icon("copy", 15)),
  );
}

const activate: Activate = (hub) => {
  hub.ui.registerIcon("web-back", '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>');
  hub.ui.registerIcon("web-forward", '<path d="m12 5 7 7-7 7"/><path d="M5 12h14"/>');
  hub.ui.registerIcon("github", GITHUB_ICON);
  const pages: Record<string, AddonPage> = {};
  const configs = new Map<string, PageConfig>();
  let warned = "";
  let dropLinks: (() => void) | null = null;

  /// The page whose site a link is on, so links to it open there instead of in the browser.
  const pageForLink = (url: string) => {
    const o = originOf(url);
    return o ? [...configs].find(([, c]) => originOf(c.url) === o) : undefined;
  };
  const registerLinks = () => {
    dropLinks?.();
    dropLinks = null;
    if (configs.size === 0) return;
    dropLinks = hub.links.register({
      matches: (url) => !!pageForLink(url),
      open: async (url) => {
        const [id, c] = pageForLink(url) ?? [];
        if (!id || !c) throw new Error("No page for this link.");
        // Loads the page if it isn't yet, then takes it to the link.
        await hub.web.preload(id, c.url, { allow: c.allow });
        await hub.web.home(id, url);
        addresses.set(id, url);
        hub.app.go(id);
      },
    });
  };

  // Reads the pages from the project's settings. Pages that are gone or moved to another address
  // close; the others stay loaded where they are.
  const load = () => {
    const { pages: found, problems } = readPages(hub.app.settings<Settings>());
    for (const [id, old] of configs) {
      const now = found.get(id);
      if (!now || now.url !== old.url || now.allow.join(" ") !== old.allow.join(" ")) void hub.web.close(id);
    }
    configs.clear();
    for (const id of Object.keys(pages)) delete pages[id];
    for (const [id, c] of found) {
      configs.set(id, c);
      pages[id] = pageFor(hub, id, c);
    }
    hub.app.setPages([...found].map(([id, c]) => ({ id, label: c.label, icon: c.icon })));
    registerLinks();
    const text = problems.join("\n");
    if (text && text !== warned) hub.ui.toast(`Web pages in ue-dev-hub.toml:\n${text}`, "error");
    warned = text;
  };

  // The address of the page that shows, so the bar follows clicks inside it.
  window.setInterval(async () => {
    const id = hub.app.activePage();
    if (!id || !configs.has(id) || !hub.web || document.visibilityState !== "visible") return;
    const url = await hub.web.url(id).catch(() => null);
    if (url && url !== addresses.get(id)) {
      addresses.set(id, url);
      // Not while the person is reading or selecting the address.
      if (document.activeElement?.getAttribute("aria-label") !== `Address of ${id}`) hub.app.rerender();
    }
  }, 700);

  // Preloading: every page loads out of sight once nothing else needs the person's attention,
  // so it's ready (and can show notifications) before it's opened. On unless they turn it off.
  const preloadOn = () => hub.storage.get<boolean>("preload") !== false;
  let quietTicks = 0;
  const tick = () => {
    if (!preloadOn() || configs.size === 0) return;
    // A dialog, like a login step, may still change what the pages would show.
    if (hub.ui.dialogOpen()) {
      quietTicks = 0;
      return;
    }
    if (++quietTicks < 2) return;
    // Pages that are already loaded stay as they are, so this only fills in missing ones,
    // like after signing out.
    for (const [id, c] of configs) void hub.web.preload(id, c.url, { allow: c.allow }).catch(() => {});
  };
  const timer = window.setInterval(tick, 3000);

  // Hubs without web pages can't add pages either, so there's nothing to show; min_hub keeps
  // this addon off them anyway.
  load();
  return {
    pages,
    projectChanged: load,
    deactivate: () => window.clearInterval(timer),
    settings: {
      render: (redraw: () => void) =>
        hub.ui.h(
          "div",
          { class: "col gap" },
          hub.ui.h(
            "label",
            { class: "row gap" },
            hub.ui.h("input", {
              type: "checkbox",
              checked: preloadOn(),
              onchange: (e: Event) => {
                const on = (e.target as HTMLInputElement).checked;
                hub.storage.set("preload", on);
                if (!on) {
                  // Pages loaded out of sight close; the one on screen stays.
                  const open = hub.app.activePage();
                  for (const id of configs.keys()) if (id !== open) void hub.web.close(id);
                }
                redraw();
              },
            }),
            hub.ui.h(
              "span",
              { class: "col" },
              hub.ui.h("span", {}, "Load all pages when the hub starts"),
              hub.ui.h("span", { class: "muted small" }, "They're ready when you open them and can show notifications. Each page uses memory, like a browser tab."),
            ),
          ),
          hub.ui.h("p", { class: "muted" }, "Web pages keep you signed in, like a browser. Signing out deletes their cookies, so every page asks you to log in again."),
          hub.ui.h(
            "div",
            { class: "row" },
            hub.ui.h(
              "button",
              {
                class: "btn",
                onclick: async () => {
                  try {
                    await hub.web.signOutAll();
                    hub.ui.toast("Signed out of all web pages.");
                  } catch (e) {
                    hub.ui.toast(hub.ui.errorText(e), "error");
                  }
                },
              },
              "Sign out of all web pages",
            ),
          ),
        ),
    },
  };
};

export default activate;
