/** After a wrapper probe fails, retain requested activation but publish no verified capability.
 * Explicit activation aborts; settings activation degrades without exposing wrapper diagnostics. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deferred } from "../../__tests__/support/deferred.js";
import { configureHostResources } from "../../main/host-resources.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import type { SandboxContainerShellSupport } from "../../shared/sandbox-capability-info.js";
import {
  createSandboxBootHarness,
  type SandboxBootHarness,
} from "../../__tests__/support/sandbox-boot-context.js";

// This file's private sandbox root, unique per process so concurrent vitest runs never remove each other's.
const SANDBOX_ROOT_NAME = vi.hoisted(() => `ave-sandbox-init-runtime-probe-sandbox-${process.pid}-${Math.random().toString(16).slice(2)}`);
const h = vi.hoisted(() => ({
  initialize: vi.fn(),
  closeAll: vi.fn(() => 2),
  checkDeps: vi.fn(),
  isProbeError: vi.fn(),
  isMacProbeError: vi.fn(),
  detectMacShell: vi.fn<() => Promise<SandboxContainerShellSupport>>(),
  detectLinuxShell: vi.fn<() => Promise<SandboxContainerShellSupport>>(),
  loadRecord: vi.fn(),
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/tmp/ave-sandbox-init-test") },
}));

vi.mock("../../lib/logger.js", () => ({
  createLogger: vi.fn(() => h.logger),
}));

vi.mock("../../permissions/mxc-release-gate-record.js", () => ({ loadPackagedMxcReleaseGateRecord: h.loadRecord }));
vi.mock("../../permissions/mxc-macos.js", () => ({
  detectHostMxcMacShellSupport: h.detectMacShell,
}));

// The Linux holder route is on: its canary has its own suites (mxc-linux-holder-canary); here it reports unproven
// without spawning anything, so these cases see only the shell and runtime probes they drive.
vi.mock("../../permissions/mxc-linux.js", () => ({
  detectHostMxcLinuxShellSupport: h.detectLinuxShell,
  detectHostMxcLinuxHolderSupport: vi.fn(async () => ({ support: { state: "unavailable", reason: "binary-missing" } })),
}));

// The macOS holder route is on: its boot check has its own suites (seatbelt-holder-boot); here it reports unproven
// without spawning anything, so these cases see only the shell and runtime probes they drive.
vi.mock("../../permissions/seatbelt-holder-boot.js", () => ({
  startSeatbeltHolderBootServices: vi.fn(async (deps: { publish: (readiness: { ready: false; reason: "binary-missing" }) => void }) => {
    deps.publish({ ready: false, reason: "binary-missing" });
    return { proof: { state: "unproven", reason: "binary-missing" } };
  }),
}));
vi.mock("../../permissions/asrt-sandbox.js", async () => {
  // Boot sweeps private roots; use an owned temporary home.
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { mkdirSync } = await import("node:fs");
  const roots = join(tmpdir(), SANDBOX_ROOT_NAME);
  return {
    appOwnedSandboxTempRoot: () => join(roots, "tmp"),
    appOwnedSandboxHomeRoot: () => join(roots, "home"),
    sandboxTempPrincipalDirsInUse: () => new Set<string>(),
    ensureSandboxPrivateRoot: (root: string) => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      return root;
    },
    useAppOwnedSandboxTempRoot: () => "/tmp/ave-test-sandbox-tmp",
    initializeAsrtSandbox: h.initialize,
    subscribeAsrtViolations: async () => () => {},
    checkAsrtDependencies: h.checkDeps,
    isAsrtLinuxRuntimeProbeError: h.isProbeError,
    isAsrtMacRuntimeProbeError: h.isMacProbeError,
    closeAllEgressConnections: h.closeAll,
  };
});

import { __resetBootMxcReleaseGateForTest, initSandboxGate } from "../steps/sandbox-init.js";
import { hasMxcReleaseGateEvidence } from "../../permissions/mxc-extension-admission.js";
import { requiresUnsandboxedShellAsk } from "../../permissions/host-shell-execution-plan.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest,
  detectSandboxCapability,
  getHostShellExecutionPlan,
  getContainerShellInfo,
  getSandboxBootOutcome,
  isPluginWorkerConfinementRequestedAtBoot,
  isShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";

function sandboxGateEvents() {
  return [...h.logger.info.mock.calls, ...h.logger.warn.mock.calls]
    .map(([record]) => record)
    .filter((record) => record?.event === "sandbox_gate");
}

const ORIGINAL_PLATFORM = process.platform;

let harness: SandboxBootHarness;

beforeEach(() => {
  harness = createSandboxBootHarness();
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  setProcessPlatform("linux");
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  h.initialize.mockReset();
  h.checkDeps.mockReset();
  h.isProbeError.mockReset();
  h.isMacProbeError.mockReset();
  h.isMacProbeError.mockReturnValue(false);
  h.detectMacShell.mockReset();
  h.detectMacShell.mockResolvedValue({ state: "available" });
  h.detectLinuxShell.mockReset();
  h.detectLinuxShell.mockResolvedValue({ state: "available" });
  h.checkDeps.mockResolvedValue({ errors: [], warnings: [] });
  vi.stubEnv("AVE_SANDBOX_ENABLED", "");
  vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
});

// The mocked asrt-sandbox above makes this file's private sandbox roots here; the file owns removing them.
afterAll(() => rmSync(join(tmpdir(), SANDBOX_ROOT_NAME), { recursive: true, force: true }));

afterEach(() => {
  __resetBootMxcReleaseGateForTest();
  vi.unstubAllEnvs();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetSandboxBootOutcomeForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
  vi.clearAllMocks();
});

it.each(["linux", "darwin"] as const)("waits for the %s dependency probe before deciding the sandbox gate", async platform => {
  setProcessPlatform(platform);
  const started = deferred<void>();
  const dependencies = deferred<{ errors: string[]; warnings: string[] }>();
  h.checkDeps.mockImplementationOnce(() => {
    started.resolve();
    return dependencies.promise;
  });

  const boot = initSandboxGate(harness.context(true));
  await Promise.race([started.promise, boot]);
  try {
    expect(h.checkDeps).toHaveBeenCalledOnce();
    expect(sandboxGateEvents()).toEqual([]);
  } finally {
    dependencies.resolve({ errors: ["missing sandbox dependency"], warnings: [] });
    // Snapshot the gate when work queued immediately after dependency settlement runs.
    const atNextWork = Promise.resolve().then(sandboxGateEvents);
    await boot;
    expect(await atNextWork).toEqual([expect.objectContaining({ platform, outcome: "degrade" })]);
  }
});

it.each(["linux", "darwin"] as const)("never reads or registers a Windows release-gate record on %s", async platform => {
  setProcessPlatform(platform);
  h.loadRecord.mockReturnValue({ ok: true, evidence: {
    ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
    forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: true,
  } });
  await initSandboxGate(harness.context(true, true));
  expect(h.loadRecord).not.toHaveBeenCalled();
  expect(hasMxcReleaseGateEvidence()).toBe(false);
});

describe("initSandboxGate — Linux ASRT runtime probe failures", () => {
  it("degrades the default/settings path without publishing a verified capability", async () => {
    const probeError = new Error("configured wrapper denied");
    h.initialize.mockRejectedValue(probeError);
    h.isProbeError.mockImplementation((error: unknown) => error === probeError);

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({
      platform: "linux",
      onSignal: "default-settings",
      outcome: "degrade",
      reason: "degrade-linux-runtime-probe-failed",
    }));
    expect(detectSandboxCapability()).toMatchObject({ kind: "none", platform: "linux" });
    expect(isShellSandboxRequestedAtBoot()).toBe(true);
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({
      requestedSandbox: true,
      mode: "plain",
      fallbackReason: "requested-sandbox-unavailable",
      requiresExplicitUserApproval: true,
      capability: { kind: "none" },
    });
    // The wrapper is installed but cannot run: forced ask, nothing to install.
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
    expect(plan).not.toHaveProperty("installHints");
  });

  it("puts a host with missing sandbox packages on the forced ask and names what to install", async () => {
    h.checkDeps.mockResolvedValue({ errors: ["bubblewrap (bwrap) not installed", "socat not installed"], warnings: [] });

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(h.initialize).not.toHaveBeenCalled();
    expect(detectSandboxCapability()).toMatchObject({ kind: "none", platform: "linux" });
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ platform: "linux", mode: "plain", fallbackReason: "requested-sandbox-unavailable",
      requiresExplicitUserApproval: true, installHints: ["bubblewrap", "socat"] });
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
  });

  it("audits and rethrows the typed probe failure for explicit Linux opt-in", async () => {
    const probeError = new Error("configured wrapper denied");
    h.initialize.mockRejectedValue(probeError);
    h.isProbeError.mockImplementation((error: unknown) => error === probeError);
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");

    await expect(initSandboxGate(harness.context(false))).rejects.toBe(probeError);

    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({
      platform: "linux",
      onSignal: "explicit-env",
      outcome: "abort",
      reason: "abort-linux-runtime-probe-failed",
    }));
    expect(detectSandboxCapability()).toMatchObject({ kind: "none", platform: "linux" });
    expect(isShellSandboxRequestedAtBoot()).toBe(true);
  });

  it("logs the dependency abort and rejects explicit opt-in", async () => {
    h.checkDeps.mockResolvedValue({ errors: ["missing bwrap"], warnings: [] });
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");

    await expect(initSandboxGate(harness.context(false))).rejects.toThrow(
      /dependencies are missing/,
    );

    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({
      platform: "linux",
      onSignal: "explicit-env",
      outcome: "abort",
      reason: expect.stringContaining("abort"),
    }));
  });

  it("names the missing Linux packages when explicit shell activation aborts", async () => {
    const errors = ["bubblewrap (bwrap) not installed", "socat not installed"];
    h.checkDeps.mockResolvedValue({ errors, warnings: [] });
    h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "tools-missing", detail: ["bwrap"] });
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");

    await expect(initSandboxGate(harness.context(false))).rejects.toThrow(
      "Missing: bubblewrap (bwrap) not installed; socat not installed",
    );

    expect(sandboxGateEvents()).toEqual([expect.objectContaining({
      platform: "linux",
      onSignal: "explicit-env",
      outcome: "abort",
      reason: "abort-explicit-cannot-activate",
    })]);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "abort", dependencyErrors: errors });
    expect(h.detectLinuxShell).not.toHaveBeenCalled();
    expect(h.initialize).not.toHaveBeenCalled();
  });

  it("aborts explicit shell activation when dependencies pass but the Linux container is unavailable", async () => {
    h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");

    await expect(initSandboxGate(harness.context(false))).rejects.toThrow(
      "Linux container shell unavailable (shell-start-failed)",
    );

    expect(h.checkDeps).toHaveBeenCalledExactlyOnceWith();
    expect(h.detectLinuxShell).toHaveBeenCalledAfter(h.checkDeps);
    expect(sandboxGateEvents()).toEqual([expect.objectContaining({
      platform: "linux",
      onSignal: "explicit-env",
      outcome: "abort",
      reason: "abort-linux-runtime-probe-failed",
    })]);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "abort", causes: ["linux-runtime-probe-failed"] });
    expect(h.initialize).not.toHaveBeenCalled();
  });
});

describe("macOS container shell probe failure", () => {
  it.each(["binary-missing", "launcher-mismatch", "shell-start-failed"] as const)(
    "aborts before runtime activation when explicitly required and the probe returns %s", async (reason) => {
      setProcessPlatform("darwin");
      vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
      h.detectMacShell.mockResolvedValue({ state: "unavailable", reason });

      await expect(initSandboxGate(harness.context(false))).rejects.toThrow(`macOS container shell unavailable (${reason})`);
      expect(h.initialize).not.toHaveBeenCalled();
      expect(detectSandboxCapability()).toMatchObject({ kind: "none" });
      expect(getSandboxBootOutcome()).toMatchObject({ action: "abort", onSignal: "explicit-env" });
      expect(sandboxGateEvents()).toEqual([expect.objectContaining({ outcome: "abort" })]);

    },
  );

  it.each([false, true])("keeps the settings-selected shell approval floor with explicit worker override %s", async (workerExplicit) => {
    setProcessPlatform("darwin");
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", workerExplicit ? "1" : "");
    h.detectMacShell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();
    expect(h.initialize).toHaveBeenCalledOnce();
    expect(getContainerShellInfo()).toMatchObject({ state: "unavailable", reason: "shell-start-failed" });
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ mode: "plain", fallbackReason: "active-sandbox-not-shell-contained" });
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
  });
});

it("records missing Linux shell tools even when the legacy dependency gate degrades", async () => {
  h.checkDeps.mockResolvedValue({ errors: ["missing bwrap"], warnings: [] });
  h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "tools-missing", detail: ["bwrap", "slirp4netns"] });
  await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();
  const gateIndex = h.logger.warn.mock.calls.findIndex(([record]) => record?.event === "sandbox_gate");
  expect(gateIndex).toBeGreaterThanOrEqual(0);
  expect(h.detectLinuxShell.mock.invocationCallOrder[0]).toBeGreaterThan(h.logger.warn.mock.invocationCallOrder[gateIndex]);
  expect(h.initialize).not.toHaveBeenCalled();
  expect(getContainerShellInfo()).toMatchObject({ state: "unavailable", reason: "tools-missing", detail: ["bwrap", "slirp4netns"] });
  expect(getHostShellExecutionPlan()).toMatchObject({ mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
});

describe("macOS sandbox runtime probe failure", () => {
  it.each([false, true])("records its unavailable reason with explicit override %s", async (explicit) => {
    setProcessPlatform("darwin");
    const probeError = new Error("configured wrapper denied");
    h.initialize.mockRejectedValue(probeError);
    h.isMacProbeError.mockImplementation((error: unknown) => error === probeError);
    vi.stubEnv("AVE_SANDBOX_ENABLED", explicit ? "1" : "");
    const boot = initSandboxGate(harness.context(true));
    if (explicit) await expect(boot).rejects.toBe(probeError);
    else await expect(boot).resolves.toBeUndefined();
    expect(detectSandboxCapability()).toMatchObject({ kind: "none" });
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ platform: "darwin", mode: "plain", fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true });
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({
      platform: "darwin", outcome: explicit ? "abort" : "degrade",
      reason: explicit ? "abort-macos-runtime-probe-failed" : "degrade-macos-runtime-probe-failed",
    }));
  });
});

describe("initSandboxGate — shell sandbox and plugin-worker confinement scopes", () => {
  it("activates ASRT for worker confinement alone and keeps host shells unsandboxed", async () => {
    await initSandboxGate(harness.context(false, true));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(true);
    expect(isShellSandboxRequestedAtBoot()).toBe(false);
    expect(detectSandboxCapability()).toMatchObject({ kind: "asrt" });
    expect(getHostShellExecutionPlan()).toMatchObject({
      requestedSandbox: false,
      mode: "plain",
      fallbackReason: "disabled-by-setting",
      requiresExplicitUserApproval: false,
      capability: { kind: "none" },
    });
  });

  it("initializes with the helpers the dependency check resolved", async () => {
    const linuxWrapperPrograms = { bwrapPath: "/opt/bin/bwrap", socatPath: "/opt/bin/socat", ripgrep: { command: "/opt/bin/rg" } };
    h.checkDeps.mockResolvedValue({ errors: [], warnings: [], linuxWrapperPrograms });
    await initSandboxGate(harness.context(true, false));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]).toMatchObject({ linuxWrapperPrograms });
  });

  it("seals the shell sandbox alone without requesting worker confinement", async () => {
    await initSandboxGate(harness.context(true, false));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(isShellSandboxRequestedAtBoot()).toBe(true);
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(false);
    expect(getHostShellExecutionPlan()).toMatchObject({ requestedSandbox: true, mode: "asrt" });
  });

  it("installs the upstream proxy route hook from the live setting, and on a change clears its cache and closes open connections", async () => {
    const context = harness.context(true, false);
    await initSandboxGate(context);

    const trusted = h.initialize.mock.calls[0]![0] as { upstreamRouter?: import("@anthropic-ai/sandbox-runtime").ParentProxyRouter };
    expect(typeof trusted.upstreamRouter).toBe("function");
    const settings = context.settingsService as unknown as { onChanged: ReturnType<typeof vi.fn> };
    expect(settings.onChanged).toHaveBeenCalledWith("upstreamProxy", expect.any(Function));
    h.closeAll.mockClear();
    const onChange = settings.onChanged.mock.calls.find((call) => call[0] === "upstreamProxy")![1] as () => void;
    const generation = trusted.upstreamRouter!.generation!();
    onChange();
    expect(trusted.upstreamRouter!.generation!()).toBe(generation + 1);
    expect(h.closeAll).toHaveBeenCalledOnce();
  });

  it("skips ASRT when neither scope is requested", async () => {
    await initSandboxGate(harness.context(false, false));

    expect(h.initialize).not.toHaveBeenCalled();
    expect(isShellSandboxRequestedAtBoot()).toBe(false);
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(false);
    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({ outcome: "skip" }));
  });

  it("AVE_SANDBOX_ENABLED=1 forces the shell scope only, and warns that extension processes are unconfined", async () => {
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    await initSandboxGate(harness.context(false, false));

    expect(isShellSandboxRequestedAtBoot()).toBe(true);
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(false);
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringMatching(
      /AVE_SANDBOX_ENABLED=1 now confines host shells only[\s\S]*AVE_PLUGIN_WORKER_CONFINEMENT=1/,
    ));
  });

  it("does not warn about the env split when worker confinement is also requested", async () => {
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    await initSandboxGate(harness.context(false, true));

    expect(h.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("now confines host shells only"));
  });

  it("AVE_PLUGIN_WORKER_CONFINEMENT=1 forces the worker scope only, and is fail-closed", async () => {
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    h.checkDeps.mockResolvedValue({ errors: ["missing bwrap"], warnings: [] });

    await expect(initSandboxGate(harness.context(false, false))).rejects.toThrow(
      /ON via AVE_PLUGIN_WORKER_CONFINEMENT=1 but its dependencies are missing/,
    );
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(true);
    expect(isShellSandboxRequestedAtBoot()).toBe(false);
    expect(sandboxGateEvents()).toContainEqual(expect.objectContaining({
      onSignal: "explicit-env",
      outcome: "abort",
    }));
  });
});
