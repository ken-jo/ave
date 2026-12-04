vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original(), "linux"));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original(), "linux"));

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { EXTENSION_START_CONSENT_REQUIRED_CODE } from "../extension-start-consent.js";
import { ensureAveHomePrivate, setAveHomePrivacyAtBoot, _resetAveHomePrivacyForTest, setAveHomePrivacyRefusalReporter } from "../../shared/ave-home.js";
import { useTempDirs, useTempPaths } from "../../__tests__/test-helpers.js";
import * as policyHome from "../../shared/policy-home.js";
import * as hostScriptRuntime from "../../main/host-script-runtime.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { assertExtensionStartAllowed, initializeAsrtSandbox, isAsrtSandboxActive, isPluginWorkerConfinementActive, resetAsrtSandbox, wrapWorkerCommand, wrapTerminalCommand, grantWindowsWorkerFilesystemAccess } from "../asrt-sandbox.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../sandbox-capability.js";
import { readAsrtWindowsStatus } from "../asrt-windows-support.js";

withSourceHostResources();

const runtime = vi.hoisted(() => ({ initialize: vi.fn(), wrap: vi.fn() }));

// Simulated win32 on a POSIX host: drive-path math, an empty simulated drive, ASRT resolved on it, and spelling-only stamp pins.
vi.mock("node:path", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDrivePath(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDriveFs(await original()));
vi.mock("node:module", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDriveModule(await original()));
vi.mock("../mxc-runtime-root.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedRuntimeRoot(await original()));
vi.mock("../windows-stamp-targets.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedStampTargets(await original()));
vi.mock("@anthropic-ai/sandbox-runtime", async () => {
  const { withSandboxManagerConfig } = await import("../../__tests__/support/linux-wrapper-programs.js");
  return { SandboxManager: withSandboxManagerConfig({
    initialize: runtime.initialize,
    wrapWithSandboxArgv: runtime.wrap,
    reset: vi.fn(),
    // The macOS runtime probe opens an attributed listener and cleans up after its wrap.
    openInvocationListener: vi.fn(async () => undefined),
    closeInvocationListener: vi.fn(),
    cleanupAfterCommand: vi.fn(),
    setParentProxyRouter: vi.fn(),
    getProxyPort: () => undefined,
    getSocksProxyPort: () => undefined,
  }) };
});

const ORIGINAL_PLATFORM = process.platform;
const OWNER_SID = "S-1-5-21-100-200-300-1001";
const home = useTempPaths("ave-home-confinement-", ".ave");
const policyFixture = useTempDirs("confinement-stamp-floor-");

beforeEach(() => {
  const root = policyFixture();
  const profile = ORIGINAL_PLATFORM === "win32" ? join(root, "alice") : "C:\\Users\\alice";
  if (ORIGINAL_PLATFORM === "win32") mkdirSync(profile);
  // Source resources register native helpers. Keep the script deny target in scratch
  // so a checkout under the account home never becomes a stamp target.
  const scripts = join(root, "skill-scripts");
  mkdirSync(scripts);
  vi.spyOn(hostScriptRuntime, "hostScriptWriteDenyPaths").mockReturnValue([scripts]);
  vi.stubEnv("HOME", profile);
  vi.stubEnv("USERPROFILE", profile);
  vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([profile]);
});

afterEach(async () => {
  if (isAsrtSandboxActive()) await resetAsrtSandbox();
  _resetAveHomePrivacyForTest();
  __resetSandboxRequestedAtBootForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("private-directory confinement gate", () => {
  it("refuses initialization, wraps and ACL grants before boot publishes protection", async () => {
    setProcessPlatform("win32");
    const reason = "home privacy not established (boot did not publish AVE_HOME protection)";
    await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toThrow(reason);
    await expect(wrapWorkerCommand("echo denied", { commandId: "before-boot" })).rejects.toThrow(reason);
    await expect(wrapTerminalCommand("echo denied", { commandId: "before-boot-terminal", ownTty: "/dev/ttys0" })).rejects.toThrow(reason);
    await expect(grantWindowsWorkerFilesystemAccess({ holderPid: process.pid })).rejects.toThrow(reason);
    expect(runtime.initialize).not.toHaveBeenCalled();
    await initializeAsrtSandbox({ allowedDomains: [], windows: { externalConfinement: true } });
    expect(isAsrtSandboxActive()).toBe(true);
    await expect(wrapWorkerCommand("echo denied", { commandId: "proxy-only" })).rejects.toThrow(reason);
    await expect(grantWindowsWorkerFilesystemAccess({ holderPid: process.pid })).rejects.toThrow(reason);
    expect(runtime.wrap).not.toHaveBeenCalled();
  });

  it("does not accept POSIX mode evidence as Windows protection", async () => {
    setProcessPlatform("win32");
    setAveHomePrivacyAtBoot({ enforcement: "posix-mode", home: home() });
    await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toThrow("home privacy not established");
    expect(runtime.initialize).not.toHaveBeenCalled();
  });

  it.each(["home-command", "home-read", "secrets-command", "secrets-read"])("refuses %s failure and publishes the failed path to the UI", async (failure) => {
    setProcessPlatform("win32");
    const dir = home();
    const path = failure.startsWith("secrets") ? join(dir, "secrets") : dir;
    const privacy = ensureAveHomePrivate(dir, {
      platform: "win32",
      readDacls: (paths) => paths.map((target) => target === path
        ? { path: target, error: "failed", category: failure.endsWith("command") ? "icacls-failed" as const : "read-back-failed" as const }
        : { path: target, currentUserSid: OWNER_SID, ownerSid: OWNER_SID, protected: true,
          rules: [{ sid: OWNER_SID, accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: false }] }),
    });
    expect(privacy.enforcement).toBe("none");
    setAveHomePrivacyAtBoot(privacy);
    await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toThrow(path);
    expect(isAsrtSandboxActive()).toBe(false);
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(await readAsrtWindowsStatus()).toMatchObject({ ready: false, homePrivacyError: { path } });
  });

  it("allows proxy-only initialization but refuses extension wraps and ACL grants after protection fails", async () => {
    setProcessPlatform("win32");
    const path = home();
    setAveHomePrivacyAtBoot({ enforcement: "none", home: path, category: "invalid-owner-grant", reason: "DACL mismatch" });
    await initializeAsrtSandbox({ allowedDomains: [], windows: { externalConfinement: true } });
    expect(isAsrtSandboxActive()).toBe(true);
    await expect(wrapWorkerCommand("echo denied", { commandId: "private-directory-test" })).rejects.toThrow(path);
    await expect(grantWindowsWorkerFilesystemAccess({ holderPid: process.pid, allowRead: [path] })).rejects.toThrow(path);
    expect(runtime.wrap).not.toHaveBeenCalled();
  });

  it("does not impose the Windows privacy gate on POSIX confinement", async () => {
    setProcessPlatform("darwin");
    setAveHomePrivacyAtBoot({ enforcement: "none", home: home(), category: "read-back-failed", reason: "fixture" });
    // The post-initialize runtime probe runs the wrapped no-op; this one exits 0.
    runtime.wrap.mockResolvedValueOnce({ argv: [process.execPath, "-e", ""], env: { ELECTRON_RUN_AS_NODE: "1" } });
    await initializeAsrtSandbox({ allowedDomains: [] });
    expect(isAsrtSandboxActive()).toBe(true);
    expect(await readAsrtWindowsStatus()).toMatchObject({ applicable: false });
  });

  it("refuses every start under an unverified home that carries no consent of its own", () => {
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "none", home: home(), category: "read-back-failed", reason: "fixture" });
    const report = vi.fn();
    setAveHomePrivacyRefusalReporter(report);
    for (let attempt = 0; attempt < 3; attempt++) expect(() => assertExtensionStartAllowed()).toThrow(EXTENSION_START_CONSENT_REQUIRED_CODE);
    // A start that waits for a person is not a privacy refusal: its notice comes from the pending list.
    expect(report).not.toHaveBeenCalled();
  });

  it("offers no run without isolation when the path-facts helper gave no answer, and tells the user to restart", () => {
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "none", home: home(), category: "helper-unavailable", reason: "Windows path facts helper did not answer within 15000 ms" });
    const report = vi.fn();
    setAveHomePrivacyRefusalReporter(report);
    expect(() => assertExtensionStartAllowed()).toThrow("Restart Ave; if it persists, reinstall Ave.");
    expect(report).toHaveBeenCalledTimes(1);
    expect(() => assertExtensionStartAllowed()).toThrow("helper-unavailable");
  });

  it("reports inactive confinement without throwing or auditing a refused status query", async () => {
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "none", home: home(), category: "read-back-failed", reason: "fixture" });
    const report = vi.fn();
    setAveHomePrivacyRefusalReporter(report);
    expect(isPluginWorkerConfinementActive()).toBe(false);
    await initializeAsrtSandbox({ allowedDomains: [], windows: { externalConfinement: true } });
    expect(isPluginWorkerConfinementActive()).toBe(false);
    expect(report).not.toHaveBeenCalled();
  });
});
