import { createRequire } from "node:module";

export function windowsWrapUtils(): typeof import("@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js") {
  if (process.platform !== "win32") throw new Error("Windows wrap utilities require Windows");
  return createRequire(import.meta.url)("@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js");
}
