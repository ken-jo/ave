import { afterEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { initializeOsSandbox, isOsSandboxActive } from "../os-sandbox.js";

const imports = vi.hoisted(() => ({ manager: vi.fn() }));

installVerifiedAveHomePrivacy();
const platform = process.platform;

describe.each(["darwin", "linux"] as const)("%s container runtime", (target) => {
  afterEach(() => setProcessPlatform(platform));

  it("starts a relay session without initializing a wrapping backend", async () => {
    setProcessPlatform(target);
    try {
      const result = await initializeOsSandbox({}, async () => false);
      expect(result.isCurrent()).toBe(true);
      expect(isOsSandboxActive()).toBe(true);
      expect(imports.manager).not.toHaveBeenCalled();
    } finally {
      if (isOsSandboxActive()) {
        const { resetOsSandbox } = await import("../os-sandbox.js");
        await resetOsSandbox();
      }
    }
  });
});
