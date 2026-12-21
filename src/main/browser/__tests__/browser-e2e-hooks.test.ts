import { describe, expect, it } from "vitest";
import { BROWSER_E2E_HOOKS_KEY, exposeBrowserE2eHooks } from "../browser-e2e-hooks.js";

const registry = { pendingResumeWaiters: (handle: string) => handle === "tab-1" ? 1 : 0 };
const E2E = { AVE_E2E: "1", NODE_ENV: "test" };

describe("browser E2E hooks", () => {
  it("are absent outside an unpackaged E2E runtime", () => {
    for (const [packaged, env] of [[true, E2E], [false, {}], [false, { AVE_E2E: "1" }], [false, { NODE_ENV: "test" }]] as const) {
      const target: Record<string, unknown> = { [BROWSER_E2E_HOOKS_KEY]: "stale" };
      expect(exposeBrowserE2eHooks(registry, packaged, env, target)).toBe(false);
      expect(target).not.toHaveProperty(BROWSER_E2E_HOOKS_KEY);
    }
  });

  it("expose only the read-only waiter count in an unpackaged E2E runtime", () => {
    const target: Record<string, unknown> = {};
    expect(exposeBrowserE2eHooks(registry, false, E2E, target)).toBe(true);
    const hooks = target[BROWSER_E2E_HOOKS_KEY] as { pendingResumeWaiters(handle: string): number };
    expect(Object.keys(hooks)).toEqual(["pendingResumeWaiters"]);
    expect(Object.isFrozen(hooks)).toBe(true);
    expect(hooks.pendingResumeWaiters("tab-1")).toBe(1);
    expect(hooks.pendingResumeWaiters("tab-2")).toBe(0);
  });
});
