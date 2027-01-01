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
  detectLinuxHolder: vi.fn(),
  detectMacShell: vi.fn<(resources: unknown, signal?: AbortSignal, onLaunched?: () => void) => Promise<SandboxContainerShellSupport>>(),
  detectLinuxShell: vi.fn<() => Promise<SandboxContainerShellSupport>>(),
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

vi.mock("../../permissions/mxc-macos.js", () => ({
  detectHostMxcMacShellSupport: h.detectMacShell,
}));

// The Linux holder route is on: its canary has its own suites (mxc-linux-holder-canary); here it reports unproven
// without spawning anything, so these cases see only the shell and runtime probes they drive.
vi.mock("../../permissions/mxc-linux.js", () => ({
  detectHostMxcLinuxShellSupport: h.detectLinuxShell,
  detectHostMxcLinuxHolderSupport: h.detectLinuxHolder,
}));

// The macOS holder route is on: its boot check has its own suites (seatbelt-holder-boot); here it reports unproven
// without spawning anything, so these cases see only the shell and runtime probes they drive.
vi.mock("../../permissions/seatbelt-holder-boot.js", () => ({
  startSeatbeltHolderBootServices: vi.fn(async (deps: { publish: (readiness: { ready: false; reason: "binary-missing" }) => void }) => {
    deps.publish({ ready: false, reason: "binary-missing" });
    return { proof: { state: "unproven", reason: "binary-missing" } };
  }),
}));
vi.mock("../../permissions/os-sandbox.js", async () => {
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
    initializeOsSandbox: h.initialize,
    subscribeSandboxViolations: async () => () => {},
    checkSandboxDependencies: h.checkDeps,
    isLinuxSandboxRuntimeProbeError: h.isProbeError,
    isMacSandboxRuntimeProbeError: h.isMacProbeError,
    closeAllEgressConnections: h.closeAll,
  };
});

import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { initSandboxGate, startMacIsolationProofsAtBoot } from "../steps/sandbox-init.js";
import { requiresUnsandboxedShellAsk } from "../../permissions/host-shell-execution-plan.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetContainerShellSubstrateForTest,
  __resetMacExtensionPlanForTest,
  __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest,
  detectSandboxCapability,
  getHostShellExecutionPlan,
  getContainerShellInfo,
  getContainerShellSubstrate,
  getExtensionHolderReadiness,
  getLinuxHolderSupport,
  getMacHolderCapability,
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
  h.initialize.mockReset().mockResolvedValue({ isCurrent: () => true });
  h.checkDeps.mockReset();
  h.isProbeError.mockReset();
  h.isMacProbeError.mockReset();
  h.isMacProbeError.mockReturnValue(false);
  h.detectMacShell.mockReset();
  h.detectMacShell.mockResolvedValue({ state: "available" });
  h.detectLinuxShell.mockReset();
  h.detectLinuxShell.mockResolvedValue({ state: "available" });
  h.checkDeps.mockResolvedValue({ errors: [], warnings: [] });
  h.detectLinuxHolder.mockReset().mockResolvedValue({ support: { state: "available" } });
  vi.stubEnv("AVE_SANDBOX_ENABLED", "");
  vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
});

// The mocked os-sandbox above makes this file's private sandbox roots here; the file owns removing them.
afterAll(() => rmSync(join(tmpdir(), SANDBOX_ROOT_NAME), { recursive: true, force: true }));

afterEach(() => {
  vi.unstubAllEnvs();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetSandboxBootOutcomeForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
  vi.clearAllMocks();
});

describe("initSandboxGate — shell sandbox and plugin-worker confinement scopes", () => {
  it("activates the sandbox runtime for worker confinement alone and keeps host shells unsandboxed", async () => {
    await initSandboxGate(harness.context(false, true));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(true);
    expect(isShellSandboxRequestedAtBoot()).toBe(false);
    expect(detectSandboxCapability()).toMatchObject({ kind: "os-sandbox" });
    expect(getHostShellExecutionPlan()).toMatchObject({
      requestedSandbox: false,
      mode: "plain",
      fallbackReason: "disabled-by-setting",
      requiresExplicitUserApproval: false,
      capability: { kind: "none" },
    });
  });

  it("seals the shell sandbox alone without requesting worker confinement", async () => {
    h.checkDeps.mockResolvedValue({ errors: ["socat missing", "ripgrep missing"], warnings: [] });
    await initSandboxGate(harness.context(true, false));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(isShellSandboxRequestedAtBoot()).toBe(true);
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(false);
    expect(getHostShellExecutionPlan()).toMatchObject({ requestedSandbox: true, mode: "os-sandbox" });
  });

  it("installs the upstream proxy route hook from the live setting, and on a change clears its cache and closes open connections", async () => {
    const context = harness.context(true, false);
    await initSandboxGate(context);

    const trusted = h.initialize.mock.calls[0]![0] as { upstreamRouter?: import("../../permissions/sandbox-config-types.js").ParentProxyRouter };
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

  it("skips the sandbox runtime when neither scope is requested", async () => {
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

  it("continues boot when only the forced holder is unavailable", async () => {
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    h.detectLinuxHolder.mockResolvedValue({ support: { state: "unavailable", reason: "tools-missing", detail: ["bwrap"] } });
    await initSandboxGate(harness.context(false, false));
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(true);
    expect(isShellSandboxRequestedAtBoot()).toBe(false);
    expect(h.initialize).not.toHaveBeenCalled();
    expect(getSandboxBootOutcome()).toMatchObject({
      onSignal: "explicit-env", action: "degrade", causes: ["missing-bwrap"],
    });
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("plugin-worker confinement"));
  });

  it("keeps the proven shell route when the forced holder is unavailable", async () => {
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    h.detectLinuxHolder.mockResolvedValue({ support: { state: "unavailable", reason: "holder-start-failed" } });
    await initSandboxGate(harness.context(true, false));
    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate" });
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });
  });

  it("continues boot if the relay for a forced holder fails to start", async () => {
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    h.initialize.mockRejectedValue(new Error("relay start failed"));
    await initSandboxGate(harness.context(false, false));
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", causes: ["init-failed"] });
    expect(getLinuxHolderSupport()).toEqual({ state: "available" });
    expect(getExtensionHolderReadiness()).toBe("unavailable");
  });
});

it.each(["linux", "darwin"] as const)("waits for the %s detector before deciding the gate", async platform => {
  setProcessPlatform(platform);
  const started = deferred<void>();
  const result = deferred<SandboxContainerShellSupport>();
  (platform === "linux" ? h.detectLinuxShell : h.detectMacShell).mockImplementationOnce(() => {
    started.resolve();
    return result.promise;
  });
  const boot = initSandboxGate(harness.context(true));
  await Promise.race([started.promise, boot]);
  try {
    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(sandboxGateEvents()).toEqual([]);
  } finally {
    result.resolve({ state: "unavailable", reason: "shell-start-failed" });
    await boot;
  }
  expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade" });
  expect(h.initialize).not.toHaveBeenCalled();
});

describe("the two macOS proofs", () => {
  async function bootWithPendingShellCanary(failure?: Error) {
    setProcessPlatform("darwin");
    const { startSeatbeltHolderBootServices } = await import("../../permissions/seatbelt-holder-boot.js");
    const holderStart = vi.mocked(startSeatbeltHolderBootServices);
    holderStart.mockClear();
    const canary = deferred<SandboxContainerShellSupport>();
    const called = deferred<void>();
    let launched = (): void => {};
    h.detectMacShell.mockImplementationOnce((_resources, _signal, onLaunched) => {
      launched = onLaunched ?? launched;
      called.resolve();
      return failure ? Promise.reject(failure) : canary.promise;
    });
    const onWait = vi.fn();
    const boot = initSandboxGate(harness.context(true), undefined, undefined, onWait);
    boot.catch(() => {});
    await called.promise;
    return { boot, canary, holderStart, launched: () => launched(), onWait };
  }

  it("run beside each other once the shell canary runs, and the gate waits for both", async () => {
    const { boot, canary, holderStart, launched, onWait } = await bootWithPendingShellCanary();
    const holder = deferred<void>();
    holderStart.mockImplementationOnce(async (deps) => {
      await holder.promise;
      deps.publish({ ready: false, reason: "binary-missing" });
      return { proof: { state: "unproven", reason: "binary-missing", detail: "" } };
    });
    expect(holderStart).not.toHaveBeenCalled();
    launched();
    await vi.waitFor(() => expect(holderStart).toHaveBeenCalledOnce());
    expect(onWait).toHaveBeenCalledOnce();
    canary.resolve({ state: "unavailable", reason: "shell-start-failed" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sandboxGateEvents()).toEqual([]);
    holder.resolve();
    await boot;
    expect(sandboxGateEvents()).toHaveLength(1);
  });

  it("a shell check that ends before its canary runs still lets the holder proof finish", async () => {
    const { boot, holderStart, onWait } = await bootWithPendingShellCanary(new Error("cancelled"));
    await boot;
    expect(holderStart).toHaveBeenCalledOnce();
    expect(onWait).toHaveBeenCalledOnce();
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade" });
  });
});

describe("macOS proofs that begin before the gate", () => {
  const begin = (context = harness.context(true), signal = new AbortController().signal) =>
    startMacIsolationProofsAtBoot(context.settingsService, signal);
  const gate = (proofs: Awaited<ReturnType<typeof begin>>, context = harness.context(true)) =>
    initSandboxGate(context, undefined, undefined, undefined, proofs);
  const holderStart = async () => vi.mocked((await import("../../permissions/seatbelt-holder-boot.js")).startSeatbeltHolderBootServices);

  beforeEach(async () => {
    setProcessPlatform("darwin");
    __resetContainerShellSubstrateForTest();
    __resetMacExtensionPlanForTest();
    (await holderStart()).mockClear();
  });
  afterEach(() => { _resetAveHomePrivacyForTest(); });

  it("publish nothing before the gate, which waits for them and runs neither again", async () => {
    const canary = deferred<SandboxContainerShellSupport>();
    h.detectMacShell.mockImplementationOnce((_resources, _signal, onLaunched) => { onLaunched?.(); return canary.promise; });
    const proofs = await begin();
    const holder = await holderStart();
    await vi.waitFor(() => expect(holder).toHaveBeenCalledOnce());
    expect(getMacHolderCapability()).toBeUndefined();
    expect(getContainerShellSubstrate("darwin")).toBeUndefined();
    const boot = gate(proofs);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sandboxGateEvents()).toEqual([]);
    expect(getContainerShellSubstrate("darwin")).toBeUndefined();
    canary.resolve({ state: "available" });
    await boot;
    expect(getContainerShellSubstrate("darwin")).toEqual({ state: "available" });
    expect(getMacHolderCapability()).toEqual({ state: "unavailable", reason: "binary-missing" });
    expect(h.detectMacShell).toHaveBeenCalledOnce();
    expect(holder).toHaveBeenCalledOnce();
  });

  it("end a forced start as before when the shell proof failed", async () => {
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    h.detectMacShell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
    await expect(gate(await begin(harness.context(false)), harness.context(false))).rejects.toThrow(/container shell unavailable/);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "abort", reason: "abort-explicit-cannot-activate" });
  });

  it("keep an error until the gate asks for it", async () => {
    h.detectMacShell.mockRejectedValue(new Error("cancelled"));
    const proofs = await begin();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await gate(proofs);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade" });
  });

  it("do not begin when nothing is to be confined or the Ave folder is not protected", async () => {
    expect(await begin(harness.context(false))).toBeUndefined();
    setAveHomePrivacyAtBoot({ enforcement: "none", home: "/private-state", failedPath: "/private-state", category: "read-back-failed", reason: "test" });
    expect(await begin()).toBeUndefined();
    expect(h.detectMacShell).not.toHaveBeenCalled();
    expect(await holderStart()).not.toHaveBeenCalled();
  });

  it("do not run at the gate either when nothing is to be confined", async () => {
    await gate(undefined, harness.context(false));
    expect(h.detectMacShell).not.toHaveBeenCalled();
    expect(await holderStart()).not.toHaveBeenCalled();
    expect(getMacHolderCapability()).toBeUndefined();
  });

  it("run the shell proof at the gate when only then the shell is to be confined", async () => {
    const proofs = await begin(harness.context(false, true));
    expect(proofs).toMatchObject({ shell: false, holder: true });
    await gate(proofs, harness.context(true, true));
    expect(h.detectMacShell).toHaveBeenCalledOnce();
    expect(await holderStart()).toHaveBeenCalledOnce();
    expect(getContainerShellSubstrate("darwin")).toEqual({ state: "available" });
  });

  it("publish no shell result when the shell is no longer to be confined", async () => {
    await gate(await begin(harness.context(true, true)), harness.context(false, true));
    expect(getContainerShellSubstrate("darwin")).toBeUndefined();
  });
});

it.each(["linux", "darwin"] as const)("aborts forced %s shell startup on a failed container canary", async platform => {
  setProcessPlatform(platform);
  (platform === "linux" ? h.detectLinuxShell : h.detectMacShell)
    .mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
  vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
  await expect(initSandboxGate(harness.context(false))).rejects.toThrow(/container shell unavailable/);
  expect(getSandboxBootOutcome()).toMatchObject({
    action: "abort", reason: platform === "linux" ? "abort-linux-runtime-probe-failed" : "abort-explicit-cannot-activate",
    causes: [platform === "linux" ? "linux-runtime-probe-failed" : "init-failed"],
  });
  expect(sandboxGateEvents()).toHaveLength(1);
  expect(h.initialize).not.toHaveBeenCalled();
});

it("keeps Linux install hints and the host approval floor on missing tools", async () => {
  h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "tools-missing", detail: ["bwrap", "slirp4netns"] });
  await initSandboxGate(harness.context(true));
  const plan = getHostShellExecutionPlan();
  expect(getContainerShellInfo()).toMatchObject({ state: "unavailable", reason: "tools-missing", detail: ["bwrap", "slirp4netns"] });
  expect(plan).toMatchObject({ mode: "plain", fallbackReason: "requested-sandbox-unavailable", installHints: ["bubblewrap"] });
  expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
});

it("keeps a proven worker route and the unavailable shell floor in a mixed boot", async () => {
  h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
  await initSandboxGate(harness.context(true, true));
  expect(h.initialize).toHaveBeenCalledOnce();
  expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "deps-present" });
  const plan = getHostShellExecutionPlan();
  expect(plan).toMatchObject({ mode: "plain", fallbackReason: "active-sandbox-not-shell-contained" });
  expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
});
