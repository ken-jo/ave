import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ initialize: vi.fn(), active: false }));
vi.mock("../asrt-sandbox.js", () => ({
  initializeAsrtSandbox: runtime.initialize,
  isAsrtSandboxActive: () => runtime.active,
}));
vi.mock("../mxc-macos.js", () => ({
  detectHostMxcMacShellSupport: (resources: Parameters<typeof mxcShellSupervisorLocation>[0]) => {
    const { entry } = mxcShellSupervisorLocation(resources);
    expect(entry).not.toBe(resolve("dist/src/main/mxc-shell-supervisor.js"));
    expect(existsSync(entry)).toBe(true);
    return { state: "available" };
  },
}));
vi.mock("../mxc-runtime-root.js", () => ({ establishMxcRuntimeRoot: vi.fn() }));

import { detectNativePosixShellSupport, initializeRequiredSandbox, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { mxcShellSupervisorLocation } from "../mxc-shell-supervisor-client.js";

describe("native sandbox enforcement prerequisites", () => {
  it.each(["darwin", "linux"] as const)("requires %s enforcement by default and in CI", (platform) => {
    expect(shouldSkipNativeSandboxTests(platform, {})).toBe(false);
    expect(shouldSkipNativeSandboxTests(platform, { AVE_SKIP_NATIVE_SANDBOX_TESTS: "1" })).toBe(true);
    expect(shouldSkipNativeSandboxTests(platform, { CI: "true", AVE_SKIP_NATIVE_SANDBOX_TESTS: "1" })).toBe(false);
    expect(shouldSkipNativeSandboxTests(platform, { CI: "false", AVE_SKIP_NATIVE_SANDBOX_TESTS: "1" })).toBe(false);
    expect(shouldSkipNativeSandboxTests(platform, { GITHUB_ACTIONS: "true", AVE_SKIP_NATIVE_SANDBOX_TESTS: "1" })).toBe(false);
  });

  it("skips the unsupported desktop platform explicitly", () => {
    expect(shouldSkipNativeSandboxTests("win32", { CI: "true" })).toBe(true);
  });

  it.runIf(process.platform === "darwin")("builds the canary supervisor outside the source dist tree", async () => {
    await expect(detectNativePosixShellSupport()).resolves.toMatchObject({ support: { state: "available" } });
  }, 30_000);

  it("fails instead of reporting enforcement after initialization stays inactive", async () => {
    runtime.active = false;
    await expect(initializeRequiredSandbox({ allowedDomains: [] })).rejects.toThrow("enforcement is required");
  });

  it("retains an actual initialization failure", async () => {
    runtime.initialize.mockRejectedValueOnce(new Error("backend launch refused"));
    await expect(initializeRequiredSandbox({ allowedDomains: [] })).rejects.toThrow("backend launch refused");
  });

  it("accepts initialized confinement", async () => {
    runtime.active = true;
    await expect(initializeRequiredSandbox({ allowedDomains: [] })).resolves.toBeUndefined();
    runtime.active = false;
  });
});
