vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

/** Boot outcome distinguishes never-enabled isolation from failed activation even when both publish no runtime capability. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import {
  createSandboxBootHarness,
  type SandboxBootHarness,
} from "../../__tests__/support/sandbox-boot-context.js";

// This file's private sandbox root, unique per process so concurrent vitest runs never remove each other's.
const SANDBOX_ROOT_NAME = vi.hoisted(() => `ave-sandbox-boot-outcome-sandbox-${process.pid}-${Math.random().toString(16).slice(2)}`);
const h = vi.hoisted(() => ({
  initialize: vi.fn(),
  subscribe: vi.fn(),
  checkDeps: vi.fn(),
  isProbeError: vi.fn(),
  isMacProbeError: vi.fn(),
  // The Linux container route is proved by its own suites; these cases are about the ASRT outcome around it.
  detectLinuxShell: vi.fn<() => Promise<import("../../shared/sandbox-capability-info.js").SandboxContainerShellSupport>>(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  homeTrustPending: false,
  establishHomesParent: vi.fn<() => string>(),
  startProbe: vi.fn(),
}));

vi.mock("../../shared/ave-home-trust.js", async (original) => ({
  ...(await original<typeof import("../../shared/ave-home-trust.js")>()),
  isAveHomeTrustPendingAtBoot: () => h.homeTrustPending,
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/tmp/ave-sandbox-outcome-test") },
}));

vi.mock("../../lib/logger.js", () => ({
  createLogger: vi.fn(() => h.logger),
}));

// Use a Windows host with neither supported confinement substrate available.
vi.mock("../../permissions/mxc-windows.js", () => ({
  getHostWxcExecIdentity: () => "verified-launcher",
  detectHostMxcPrerequisites: async () => ({ state: "unavailable", reason: "container-unavailable", windowsBuild: null, detail: "test host" }),
  probeHostMxcPowerShellStart: h.startProbe,
}));

vi.mock("../../permissions/mxc-runtime-root.js", async (original) => {
  const actual = await original<typeof import("../../permissions/mxc-runtime-root.js")>();
  return {
    ...actual,
    establishMxcSandboxHomesParent: h.establishHomesParent,
    mxcSandboxHomesParent: () => {
      const parent = h.establishHomesParent.mock.results[0];
      if (parent?.type !== "return") throw new actual.MxcRuntimeRootError("Sandbox HOME parent is unproved");
      return parent.value;
    },
  };
});

// The Linux holder route is on: its canary has its own suites (mxc-linux-holder-canary); here it reports unproven
// without spawning anything, so these cases see only the shell and runtime probes they drive.
vi.mock("../../permissions/mxc-linux.js", () => ({
  detectHostMxcLinuxShellSupport: h.detectLinuxShell,
  detectHostMxcLinuxHolderSupport: vi.fn(async () => ({ support: { state: "available" } })),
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
    initializeOsSandbox: h.initialize,
    subscribeSandboxViolations: h.subscribe,
    useAppOwnedSandboxTempRoot: () => "/tmp/ave-test-sandbox-tmp",
    checkSandboxDependencies: h.checkDeps,
    isLinuxSandboxRuntimeProbeError: h.isProbeError,
    isMacSandboxRuntimeProbeError: h.isMacProbeError,
    closeAllEgressConnections: () => 0,
  };
});

import { initSandboxGate } from "../steps/sandbox-init.js";
import { createSandboxProcessHome } from "../../permissions/sandbox-process-home.js";
import { SandboxHomeUnavailableError } from "../../permissions/sandbox-home-registry.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxBootOutcomeForTest,
  __resetSandboxHomesUnavailableForTest,
  __resetWindowsSandboxSubstrateForTest,
  getSandboxHomesUnavailable,
  __resetSandboxRequestedAtBootForTest,
  detectSandboxCapability,
  getWindowsSandboxSubstrate,
  getSandboxBootOutcome,
  isPluginWorkerConfinementRequestedAtBoot,
  isShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";

const ORIGINAL_PLATFORM = process.platform;

let harness: SandboxBootHarness;

beforeEach(() => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  harness = createSandboxBootHarness();
  setProcessPlatform("linux");
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetSandboxBootOutcomeForTest();
  __resetSandboxHomesUnavailableForTest();
  __resetWindowsSandboxSubstrateForTest();
  h.establishHomesParent.mockReset().mockReturnValue(join(tmpdir(), SANDBOX_ROOT_NAME, "windows-homes"));
  h.initialize.mockReset().mockResolvedValue({ isCurrent: () => true });
  h.subscribe.mockReset();
  h.subscribe.mockResolvedValue(() => {});
  h.detectLinuxShell.mockReset().mockResolvedValue({ state: "available" });
  h.checkDeps.mockReset();
  h.isProbeError.mockReset();
  h.isMacProbeError.mockReset();
  h.isMacProbeError.mockReturnValue(false);
  h.checkDeps.mockResolvedValue({ errors: [], warnings: [] });
  h.isProbeError.mockReturnValue(false);
  vi.stubEnv("AVE_SANDBOX_ENABLED", "");
  h.homeTrustPending = false;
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

describe("boot sandbox outcome", () => {
  it.each(["srt-win-not-found", "srt-win-integrity-mismatch"] as const)(
    "starts the proxy when the retired account dependency would report %s", async code => {
      setProcessPlatform("win32");
      h.checkDeps.mockRejectedValue(new Error("Dependency preparation failed", { cause: new Error(code) }));
      await initSandboxGate(harness.context(true));
      expect(h.establishHomesParent).toHaveBeenCalledOnce();
      expect(getSandboxHomesUnavailable()).toBe(false);
      expect(h.checkDeps).not.toHaveBeenCalled();
      expect(h.initialize.mock.calls[0]?.[0]).toMatchObject({ windows: { externalConfinement: true } });
      expect(getSandboxBootOutcome()).toMatchObject({
        action: "activate", reason: "activate-windows-mxc-proxy-only", dependencyErrors: [], causes: [],
      });
      expect(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason: "container-unavailable" }, shells: "approved-host", extensions: "none",
      });
    },
  );
  it("gives unproved HOME precedence over container absence and refuses process HOME creation", async () => {
    setProcessPlatform("win32");
    h.establishHomesParent.mockImplementation(() => { throw new Error("Sandbox HOME parent is unproved"); });
    await initSandboxGate(harness.context(true));
    expect(h.establishHomesParent).toHaveBeenCalledOnce();
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "unavailable", reason: "runtime-root-unproved" },
      shells: "approved-host", extensions: "none", extensionPlan: { selectedBackend: "none" },
    });
    expect(getSandboxHomesUnavailable()).toBe(true);
    expect(() => createSandboxProcessHome()).toThrow(SandboxHomeUnavailableError);
    expect(h.startProbe).not.toHaveBeenCalled();
    expect(h.checkDeps).not.toHaveBeenCalled();
  });

  it("forces both confinement scopes while Ave folder content is pending review, whatever the settings say", async () => {
    h.homeTrustPending = true;
    await initSandboxGate(harness.context(false));
    expect(isShellSandboxRequestedAtBoot()).toBe(true);
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(true);
    expect(getSandboxBootOutcome()).toMatchObject({ onSignal: "home-trust-pending" });
    expect(h.initialize).toHaveBeenCalled();
  });

  it("leaves confinement to the settings when nothing is pending", async () => {
    await initSandboxGate(harness.context(false));
    expect(isPluginWorkerConfinementRequestedAtBoot()).toBe(false);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "skip", onSignal: "off" });
  });

  it("is null before the gate has run, which is not the same as off", () => {
    expect(getSandboxBootOutcome()).toBeNull();
  });

  it("records the Windows degrade when proxy initialization fails", async () => {
    setProcessPlatform("win32");
    const initError = "Windows sandbox proxy failed to start";
    h.initialize.mockRejectedValue(new Error(initError));

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(detectSandboxCapability()).toMatchObject({ kind: "none" });

    expect(getSandboxBootOutcome()).toEqual({
      action: "degrade",
      reason: "degrade-windows-init-failed",
      onSignal: "default-settings",
      dependencyErrors: [initError],
      causes: ["init-failed"],
    });
  });

  it("records the gate-off skip distinctly from a failed activation", async () => {
    await expect(initSandboxGate(harness.context(false))).resolves.toBeUndefined();

    expect(getSandboxBootOutcome()).toEqual({
      action: "skip",
      reason: "gate-off",
      onSignal: "off",
      dependencyErrors: [],
      causes: [],
    });
  });

  it("classifies each missing Linux dependency so the permission card can name it", async () => {
    h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "tools-missing", detail: ["bwrap", "slirp4netns"] });

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(getSandboxBootOutcome()).toMatchObject({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      causes: ["missing-bwrap"],
    });
  });

  it("names a Linux runtime-probe failure apart from a generic start failure", async () => {
    h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(getSandboxBootOutcome()).toMatchObject({
      action: "degrade",
      reason: "degrade-linux-runtime-probe-failed",
      causes: ["linux-runtime-probe-failed"],
    });
  });

  it("records the explicit-env abort before boot rejects", async () => {
    h.detectLinuxShell.mockResolvedValue({ state: "unavailable", reason: "tools-missing", detail: ["bwrap"] });
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");

    await expect(initSandboxGate(harness.context(false))).rejects.toThrow(/container shell unavailable/);

    expect(getSandboxBootOutcome()).toMatchObject({
      action: "abort",
      onSignal: "explicit-env",
      dependencyErrors: ["Linux container shell unavailable (tools-missing): bwrap"],
      causes: ["missing-bwrap"],
    });
  });

  it("carries the init-failure cause through the degrade so the surface can show it", async () => {
    h.initialize.mockRejectedValue(new Error("wrapper refused to start"));

    await expect(initSandboxGate(harness.context(true))).resolves.toBeUndefined();

    expect(getSandboxBootOutcome()).toMatchObject({
      action: "degrade",
      dependencyErrors: ["wrapper refused to start"],
      causes: ["init-failed"],
    });
  });

  it("reports the same action and reason to the structured log and to the surface", async () => {
    setProcessPlatform("win32");
    h.checkDeps.mockResolvedValue({ errors: ["not installed"], warnings: [] });

    await initSandboxGate(harness.context(true));

    const record = [...h.logger.warn.mock.calls, ...h.logger.info.mock.calls]
      .map(([fields]) => fields as Record<string, unknown>)
      .find((fields) => fields?.event === "sandbox_gate");
    const surfaced = getSandboxBootOutcome();
    expect(surfaced).not.toBeNull();
    expect(record).toMatchObject({ outcome: surfaced?.action, reason: surfaced?.reason, onSignal: surfaced?.onSignal });
  });

  it("subscribes the proxy-deny monitor before the sandbox proxy starts, and only when it activates", async () => {
    const order: string[] = [];
    const controller = new AbortController();
    h.subscribe.mockImplementation(async () => { order.push("subscribe"); return () => {}; });
    h.initialize.mockImplementation(async () => { order.push("initialize"); return { isCurrent: () => true }; });

    await initSandboxGate(harness.context(true), controller.signal);

    expect(getSandboxBootOutcome()?.action).toBe("activate");
    expect(order).toEqual(["subscribe", "initialize"]);
    // Every connection needs an invocation-specific decision; never share extension allow-lists across identities.
    expect(h.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ allowedDomains: [], strictAllowlist: false }),
      expect.any(Function),
      false,
      controller.signal,
    );
    expect(h.initialize.mock.calls[0]).toHaveLength(4);

    order.length = 0;
    __resetSandboxBootOutcomeForTest();
    __resetSandboxRequestedAtBootForTest();
    await initSandboxGate(harness.context(false));
    expect(order).toEqual([]);
  });

  // The runtime asks Ave only about a destination none of its own lists decided, and Ave's refusals sit in that ask (sharedAsk in
  // os-sandbox.ts). So boot hands it no allow list, and no production source registers a per-command one.
  it("leaves every destination to the ask: no allow list at boot and no per-command network list anywhere", async () => {
    await initSandboxGate(harness.context(true));
    expect(h.initialize.mock.calls.length).toBeGreaterThan(0);
    for (const call of h.initialize.mock.calls) expect((call[0] as { allowedDomains?: unknown }).allowedDomains).toEqual([]);

    const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name)
        && !/\.(?:test|spec)\.tsx?$/.test(entry.name)
        && !/(?:^|[/\\])__(?:tests|probes)__(?:[/\\]|$)/.test(entry.parentPath))
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter((file) => readFileSync(file, "utf8").includes("CommandNetworkLists"))).toEqual([]);
  });

  it("does not let a caller mutate the sealed outcome", async () => {
    await initSandboxGate(harness.context(false));

    const outcome = getSandboxBootOutcome();
    expect(outcome).not.toBeNull();
    expect(() => {
      (outcome as unknown as { action: string }).action = "activate";
    }).toThrow();
    expect(getSandboxBootOutcome()?.action).toBe("skip");
  });
});
