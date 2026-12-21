import { isE2eTestRuntime } from "../../boot/dev-flags.js";

export const BROWSER_E2E_HOOKS_KEY = "__aveE2eBrowserRegistry";

export interface BrowserE2eHooks {
  pendingResumeWaiters(handle: string): number;
}

/** Read-only browser state for E2E specs; only unpackaged runs with AVE_E2E=1 and NODE_ENV=test get it. */
export function exposeBrowserE2eHooks(
  registry: BrowserE2eHooks,
  packaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): boolean {
  if (packaged || !isE2eTestRuntime(env)) {
    delete target[BROWSER_E2E_HOOKS_KEY];
    return false;
  }
  target[BROWSER_E2E_HOOKS_KEY] = Object.freeze({ pendingResumeWaiters: (handle: string) => registry.pendingResumeWaiters(handle) });
  return true;
}
