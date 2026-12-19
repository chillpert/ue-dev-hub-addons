// The Git addon's page, as the hub loads it.
import type { Activate } from "ue-dev-hub-addon-api";
import { setHub } from "./api";
import { enterGit, gitBranchMenu, gitScreen, listenToLog, lookForChangesGit, prefetchGit, projectChangedGit, resetGit } from "./git";
import { prSettingsView } from "./prs";
import "./style.css";

const activate: Activate = (hub) => {
  setHub(hub);
  // Icons the hub doesn't have.
  hub.ui.registerIcon("git-grip", '<circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/>');
  hub.ui.registerIcon("git-search", '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>');
  // An open lock, like the hub's lock: files nobody has locked.
  hub.ui.registerIcon("git-unlock", '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.8-1.2"/><path d="M12 15v2"/>');
  hub.ui.registerIcon("git-back", '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>');
  hub.ui.registerIcon("edit", '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>');
  hub.ui.registerIcon("git-history", '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>');
  hub.ui.registerIcon("unlock", '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>');
  listenToLog();
  // So the page opens with everything there, instead of waiting for Git when it's clicked.
  setTimeout(prefetchGit, 0);
  return {
    pages: { git: { render: gitScreen, enter: enterGit, reset: resetGit } },
    settings: { render: prSettingsView },
    projectChanged: projectChangedGit,
    lookForChanges: lookForChangesGit,
    branchMenu: gitBranchMenu,
  };
};

export default activate;
