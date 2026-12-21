import { HEADLESS_CHILD_ENTRY_POINTS } from "./headless-bundle-boundary.mjs";

/** Every entry of the host's esbuild graph but the verification probe, as paths from the repository root. Each imports
 * src/main/bare-program-lookup.ts before any other module. */
export const MAIN_ENTRY_POINTS = Object.freeze({
  // package.json `main`: picks the `ave` command or the desktop app before either loads.
  "app-entry": "src/app-entry.ts",
  main: "src/main.ts",
  headless: "src/headless.ts",
  // The installed `ave` command runs this file as Node; scripts/lib/cli-bundle-boundary.mjs keeps the desktop out of it.
  "ave-cli": "src/cli/ave-cli-main.ts",
  ...HEADLESS_CHILD_ENTRY_POINTS,
  "subscription-grok-tool-policy-hook": "src/main/subscription-grok-tool-policy-hook.ts",
  "subscription-tool-mcp-server": "src/main/subscription-tool-mcp-server.ts",
  "mxc-extension-supervisor": "src/permissions/mxc-extension-supervisor.ts",
  "mxc-shell-supervisor": "src/permissions/mxc-shell-supervisor.ts",
  // A confined plugin child process runs this file directly, so it is its own entry and no module inside main.js.
  "plugin-child-main": "src/plugins/isolation/plugin-child-main.ts",
  "transcript-index-worker": "src/main/transcript-index-worker.ts",
  "memory-map-worker": "src/main/memory-map/worker-main.ts",
  "windows-boot-path-facts-worker": "src/main/windows-boot-path-facts-worker-main.ts",
  // Verified shell commands inspect repository evidence in this resident worker thread.
  "git-repository-inspection-worker": "src/permissions/rules/git-repository-inspection-worker-main.ts",
  // Windows verified Git proves its installation DACLs in this worker thread, off the main thread.
  "windows-installation-proof-worker": "src/permissions/rules/windows-installation-proof-worker-main.ts",
  "memory-map-child": "src/main/memory-map/inference-child-main.ts",
  "preview-document-child-main": "src/tools/preview-document-child-main.ts",
  // A full-page capture composes its tiles in this child, which ends with the capture.
  "browser-capture-stitch-child": "src/main/browser/browser-capture-stitch-child-main.ts",
  // Browser code-mode runs caller scripts in this isolated child process, never inside main.
  "browser-code-sandbox-child": "src/main/browser/browser-code-sandbox-child-main.ts",
});
