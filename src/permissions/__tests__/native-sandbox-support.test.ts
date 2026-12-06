import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const runtime = vi.hoisted(() => ({ initialize: vi.fn(), active: false }));
const detector = vi.hoisted(() => ({ support: { state: "available" }, entry: "" }));
const detectWindowsPrerequisites = vi.hoisted(() => vi.fn());
vi.mock("../mxc-windows.js", () => ({ detectHostMxcPrerequisites: detectWindowsPrerequisites }));
vi.mock("../asrt-sandbox.js", () => ({
  initializeAsrtSandbox: runtime.initialize,
  isAsrtSandboxActive: () => runtime.active,
}));
vi.mock("../mxc-macos.js", () => ({
  detectHostMxcMacShellSupport: (resources: Parameters<typeof mxcShellSupervisorLocation>[0]) => {
    const { entry } = mxcShellSupervisorLocation(resources);
    expect(entry).not.toBe(resolve("dist/src/main/mxc-shell-supervisor.js"));
    expect(existsSync(entry)).toBe(true);
    detector.entry = entry;
    return detector.support;
  },
}));
vi.mock("../mxc-runtime-root.js", () => ({ establishMxcRuntimeRoot: vi.fn() }));
vi.mock("../mxc-linux.js", () => ({ detectHostMxcLinuxShellSupport: async () => ({ state: "available" }) }));

import { detectNativePosixShellSupport, initializeRequiredSandbox, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { sandboxCasesRun } from "../../plugins/isolation/__tests__/sandbox-cases.js";
import { mxcShellSupervisorLocation } from "../mxc-shell-supervisor-client.js";

describe("native sandbox enforcement prerequisites", () => {
  const runBase = process.env.AVE_TEST_SANDBOX_BASE;

  it("uses the Linux scratch base during a native case", async () => {
    const platform = process.platform;
    setProcessPlatform("linux");
    try {
      await expect(detectNativePosixShellSupport()).resolves.toMatchObject({ platform: "linux", support: { state: "available" } });
      expect(process.env.AVE_TEST_SANDBOX_BASE).not.toBe(runBase);
    } finally {
      setProcessPlatform(platform);
    }
  });

  it("restores the run base for the following case in the same file", () => {
    expect(process.env.AVE_TEST_SANDBOX_BASE).toBe(runBase);
  });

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

  it.each([
    { probe: { state: "available", windowsBuild: "10.0.26100" }, failure: undefined },
    { probe: { state: "unavailable", reason: "container-unavailable", detail: "container API absent" }, failure: "container-unavailable: container API absent" },
    { probe: undefined, failure: "probe-failed: launcher changed" },
  ])("gates Windows native cases with the production prerequisite probe ($failure)", async ({ probe, failure }) => {
    const platform = process.platform;
    setProcessPlatform("win32");
    if (probe === undefined) detectWindowsPrerequisites.mockRejectedValue(new Error("launcher changed"));
    else detectWindowsPrerequisites.mockResolvedValue(probe);
    try {
      vi.stubEnv("AVE_REQUIRE_SANDBOX_CASES", undefined);
      await expect(sandboxCasesRun()).resolves.toBe(failure === undefined);
      vi.stubEnv("AVE_REQUIRE_SANDBOX_CASES", "1");
      if (failure === undefined) await expect(sandboxCasesRun()).resolves.toBe(true);
      else await expect(sandboxCasesRun()).rejects.toThrow(failure);
      expect(detectWindowsPrerequisites).toHaveBeenCalledTimes(2);
    } finally {
      setProcessPlatform(platform);
      detectWindowsPrerequisites.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === "darwin")("keeps the bundled supervisor across case temp directory cleanup", async () => {
    const caseScratch = mkdtempSync(join(tmpdir(), "supervisor-case-"));
    try {
      vi.stubEnv("TMPDIR", caseScratch);
      await expect(detectNativePosixShellSupport()).resolves.toMatchObject({ support: { state: "available" } });
    } finally {
      vi.unstubAllEnvs();
      rmSync(caseScratch, { recursive: true, force: true });
    }
    const entry = detector.entry;
    expect(existsSync(entry)).toBe(true);
    await expect(detectNativePosixShellSupport()).resolves.toMatchObject({ support: { state: "available" } });
    expect(detector.entry).toBe(entry);
  }, 30_000);

  it.runIf(process.platform === "darwin")("reports the detector reason in required jobs and declines optional measurement", async () => {
    const unavailable = { state: "unavailable", reason: "binary-missing" };
    detector.support = unavailable;
    try {
      vi.stubEnv("AVE_REQUIRE_SANDBOX_CASES", "1");
      await expect(sandboxCasesRun()).rejects.toThrow("binary-missing");
      vi.stubEnv("AVE_REQUIRE_SANDBOX_CASES", undefined);
      await expect(sandboxCasesRun()).resolves.toBe(false);
    } finally {
      detector.support = { state: "available" };
      vi.unstubAllEnvs();
    }
  });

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
