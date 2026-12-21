import { BROWSER_CODE_API, type CodeSandboxApi } from "../../main/browser/code-sandbox-api.js";
import { runCodeInChild, type RunCodeOptions } from "../../main/browser/browser-code-sandbox-process.js";

export function runBrowserCodeInChild(options: Omit<RunCodeOptions, keyof CodeSandboxApi>) {
  return runCodeInChild({ ...options, ...BROWSER_CODE_API });
}
