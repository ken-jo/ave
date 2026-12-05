import { afterEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { initializeAsrtSandbox, isAsrtSandboxActive, isPluginWorkerConfinementActive } from "../asrt-sandbox.js";

const imports = vi.hoisted(() => ({ manager: vi.fn() }));
vi.mock("@anthropic-ai/sandbox-runtime", () => {
  imports.manager();
  throw new Error("POSIX container initialization loaded the wrap runtime");
});

installVerifiedAveHomePrivacy();
const platform = process.platform;

describe.each(["darwin", "linux"] as const)("%s container runtime", (target) => {
  afterEach(() => setProcessPlatform(platform));

  it("starts a relay session without initializing a wrapping backend", async () => {
    setProcessPlatform(target);
    try {
      const result = await initializeAsrtSandbox({}, async () => false);
      expect(result.isCurrent()).toBe(true);
      expect(isAsrtSandboxActive()).toBe(true);
      expect(isPluginWorkerConfinementActive()).toBe(false);
      expect(imports.manager).not.toHaveBeenCalled();
    } finally {
      if (isAsrtSandboxActive()) {
        const { resetAsrtSandbox } = await import("../asrt-sandbox.js");
        await resetAsrtSandbox();
      }
    }
  });
});
