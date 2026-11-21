// Serves the Locks demo: the Git addon's page in a stand-in hub. `npx vite addons/git/demo`.
import { resolve } from "node:path";
import { defineConfig } from "vite";

const here = import.meta.dirname;

export default defineConfig({
  root: here,
  resolve: { alias: { "ue-dev-hub-addon-api": resolve(here, "../../../../ue-dev-hub/addon-api/index.d.ts") } },
  server: { port: 5199, strictPort: true, fs: { allow: [resolve(here, "../../../.."), resolve(here, "../../..")] } },
});
