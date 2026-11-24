# UE Dev Hub addons

The official addons for [UE Dev Hub](https://github.com/chillpert/ue-dev-hub). Each one is a folder
in `addons/` with an `addon.toml`, a page (`ui/`) and optionally a helper program (`helper/`). How
addons work is in the hub's [docs/addons.md](https://github.com/chillpert/ue-dev-hub/blob/main/docs/addons.md).

| Addon | What it does |
|---|---|
| [git](addons/git) | Commit, push, update, switch branches, stash changes, lock and unlock files and work with GitHub pull requests without another Git program. |
| [onboarding](addons/onboarding) | Guides new team members through a project's first steps, like signing in to the team's tools. |
| [webviews](addons/webviews) | Shows the team's web apps inside the hub, each with its own sidebar button. |

## Project settings

A project sets up an addon in its `ue-dev-hub.toml`, in a table named after the addon:

```toml
[addons]
default = ["git", "webviews", "onboarding"]   # on for everyone; each person can turn them off

[addons.git]
branch_prefixes = ["feat", "fix", "chore"]    # kinds offered for new branches (feat/my-work); default: any name

# One sidebar button per page.
[[addons.webviews.pages]]
label = "Tasks"
url = "https://tasks.example.com"
icon = "tasks"
allow = ["login.example.com"]                 # other sites the page may open inside the hub
```

The onboarding addon's steps also go in `[addons.onboarding]`; see
[addons/onboarding/ui/src/steps.ts](addons/onboarding/ui/src/steps.ts) for what a step can be.

Addons are fully trusted: an addon's page runs inside the hub and its helper runs as a normal
program with your permissions. Only install addons from people you trust.

## Writing an addon

The hub's [docs/addons.md](https://github.com/chillpert/ue-dev-hub/blob/main/docs/addons.md)
explains the `addon.toml`, the page API (`addon-api/index.d.ts`) and the helper protocol. A Rust
helper can use the hub's SDK crate, `ue-dev-hub-addon`. The addons here use it from a
checkout next to this repository; an addon in its own repository should depend on a hub tag,
so the SDK only changes when you choose:

```toml
[dependencies]
ue-dev-hub-addon = { git = "https://github.com/chillpert/ue-dev-hub", tag = "vX.Y.Z" }
```

Use the tag of the hub version your addon is made for. Addons declare the API version they
use (`api` in `addon.toml`), and a hub only loads addons with its own API version.

## Building

Needs Node.js, Rust, and the hub repository checked out next to this one
(`../ue-dev-hub`), because the addons use its SDK crate and API types.

```sh
npm install
npm run check          # type-check the pages
npm run build          # build every addon (or: npm run build -- git)
npm run pack           # zip them into out/
```

To try a zip, use Settings > Addons > Install from a zip… in the hub.

To try the signed, official way: sign the zips and write `out/index.json`, then start the hub
with `UE_DEV_HUB_ADDON_INDEX` pointing at it.

```sh
TAURI_SIGNING_PRIVATE_KEY_PATH=~/.tauri/ue-dev-hub-addons.key npm run index
```

## Releasing

Bump `version` in the addon's `addon.toml`, then push a tag like `git-v1.1.0`. The release workflow
tests and builds the addon on Windows and Linux, signs the zips, publishes them as a release, and
updates `index.json` on the `index` release that hubs read.

It needs the repository secret `ADDONS_SIGNING_KEY` (the content of `ue-dev-hub-addons.key`) and,
if the key has a password, `ADDONS_SIGNING_KEY_PASSWORD`. CI builds against the hub's `main`
branch; set the repository variable `HUB_REF` to test against another branch. To build releases
against a fixed SDK, set the variable `HUB_RELEASE_REF` to a hub tag; releases use it
instead of `HUB_REF`, while CI keeps testing against `HUB_REF`. Bump `version` in the
helper's `Cargo.toml` together with `addon.toml`; the release checks both.

Official addons install and update from the hub, and projects that list an addon in
`[addons] default` get it by themselves.

## License

MIT, see [LICENSE](LICENSE).
