import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
vi.mock("../../../shared/windows-path-facts.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../../shared/windows-configuration-handles.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { describe, it, expect, vi, afterEach, onTestFinished } from "vitest";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import * as containerPlatform from "../../../shared/container-platform.js";
import {
  hostFrameEvent,
  makeRegisteredHandlerInvoker,
} from "../../../__tests__/test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

const invoke = makeRegisteredHandlerInvoker(handlers);

type FeatureFixture = { osToolSandbox?: boolean; pluginWorkerConfinement?: boolean };

function makeDeps(features: FeatureFixture) {
  return {
    conversationLoop: { permissionManager: { getMode: () => "default", setDeferredEntryAsk: vi.fn() } },
    approvalGate: {},
    toolRegistry: { setDenyRules: vi.fn() },
    settingsService: { get: vi.fn(() => features) },
    getAppWindows: vi.fn(() => []),
  };
}

async function setup(features: FeatureFixture = { osToolSandbox: false }) {
  handlers.clear();
  vi.clearAllMocks();
  const { registerPermissionsHandlers } = await import("../permissions.js");
  registerPermissionsHandlers(makeDeps(features) as never);
}

const ORIGINAL_PLATFORM = process.platform;

afterEach(() => {
  _resetAveHomePrivacyForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
});

describe("sandboxCapability platform reconciliation", () => {
  it("registers no account setup or status channel", async () => {
    await setup();
    expect(handlers.has("ave:permissions:sandbox-windows-status")).toBe(false);
    expect(handlers.has("ave:permissions:sandbox-windows-install")).toBe(false);
  });


  it("reports full Windows platform potential while the shell runtime is off", async () => {
    setProcessPlatform("win32");
    await setup();
    const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
      platform: string;
      available: boolean;
      kind: string;
      potentialReason: string;
      runtime: { available: boolean; kind: string; reason: string };
      confines: { filesystem: boolean; process: boolean; network: boolean };
    };
    expect(result.platform).toBe("win32");
    expect(result.available).toBe(true);
    expect(result.kind).toBe("full");
    expect(result.potentialReason).toContain("individual containers when their routes are proven");
    expect(result.runtime.available).toBe(false);
    expect(result.runtime.kind).toBe("none");
    expect(result.runtime.reason).toContain("shell sandbox not requested at boot");
    expect(result.confines).toEqual({ filesystem: true, process: true, network: true });
    expect(result).not.toHaveProperty("extensionHolderReadiness");
  });

  it.each([
    [true, false, false],
    [false, true, false],
    [true, true, false],
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
    [false, false, true],
  ])("reports each Linux scope's runtime from its own boot seal (shell=%s, workers=%s, holder route=%s)", async (shell, workers, linuxHolderEnabled) => {
    setProcessPlatform("linux");
    const isHolderRouteEnabled = containerPlatform.isContainerHolderRouteEnabled;
    const route = vi.spyOn(containerPlatform, "isContainerHolderRouteEnabled").mockImplementation(
      (platform) => platform === "linux" ? linuxHolderEnabled : isHolderRouteEnabled(platform),
    );
    onTestFinished(() => {
      route.mockRestore();
    });
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setActiveSandboxCapability(capability.posixContainerOnlyCapability("linux"));
    capability.setContainerShellSubstrate("linux", { state: "available" });
    capability.setShellSandboxRequestedAtBoot(shell);
    capability.setPluginWorkerConfinementRequestedAtBoot(workers);
    try {
      await setup({ osToolSandbox: shell, pluginWorkerConfinement: workers });
      const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
        enabled: boolean;
        runtime: { kind: string };
        workerRuntime: { kind: string };
        extensionHolderReadiness?: string;
      };
      expect(result.enabled).toBe(shell);
      expect(result.runtime.kind).toBe(shell ? "full" : "none");
      expect(result.workerRuntime.kind).toBe("none");
      if (linuxHolderEnabled) {
        expect(result.extensionHolderReadiness).toBe(workers ? "unavailable" : "off");
      } else {
        expect(result).not.toHaveProperty("extensionHolderReadiness");
      }
    } finally {
      capability.__resetActiveSandboxCapabilityForTest();
      capability.__resetContainerShellSubstrateForTest();
      capability.__resetSandboxRequestedAtBootForTest();
    }
  });

  it("still reports darwin as full-confine available", async () => {
    setProcessPlatform("darwin");
    await setup();
    const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
      available: boolean;
      kind: string;
      potentialReason: string;
      confines: { filesystem: boolean; process: boolean; network: boolean };
    };
    expect(result.available).toBe(true);
    expect(result.kind).toBe("full");
    expect(result.potentialReason).toContain("individual containers");
    expect(result.confines).toEqual({ filesystem: true, process: true, network: true });
  });

  it("reports the actual macOS extension route in Settings", async () => {
    setProcessPlatform("darwin");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setPluginWorkerConfinementRequestedAtBoot(true);
    capability.setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "Sandbox runtime registered at boot",
      confines: { filesystem: true, process: true, network: true },
    });
    capability.setMacExtensionPlan({
      platform: "darwin",
      requestedBackend: "mxc",
      selectedBackend: "none",
      readiness: "unavailable",
      reason: "holder-start-failed",
      egressIdentity: "shared",
    });
    try {
      await setup({ pluginWorkerConfinement: true });
      expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({
        workerRuntime: { available: false, kind: "none" },
        extensionHolderReadiness: "unavailable",
      });
      capability.setActiveSandboxCapability(capability.posixContainerOnlyCapability("darwin"));
      capability.setMacHolderCapability({ state: "ready" });
      expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({
        workerRuntime: { available: true, kind: "full" },
        extensionHolderReadiness: "ready",
      });
      capability.setPluginWorkerConfinementRequestedAtBoot(false);
      expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({
        workerRuntime: { available: false, kind: "none" },
        extensionHolderReadiness: "off",
      });
    } finally {
      capability.setMacHolderCapability({ state: "unavailable", reason: "holder-start-failed" });
      capability.__resetMacExtensionPlanForTest();
      capability.__resetActiveSandboxCapabilityForTest();
      capability.__resetSandboxRequestedAtBootForTest();
    }
  });

  it.each([
    ["available", { available: true, kind: "full" }],
    ["checking", { available: false, kind: "none" }],
  ] as const)("reports Windows extension isolation from the selected container route (%s)", async (state, workerRuntime) => {
    setProcessPlatform("win32");
    const capability = await import("../../../permissions/sandbox-capability.js");
    const { planWindowsSandbox } = await import("../../../boot/steps/windows-sandbox-plan.js");
    capability.setPluginWorkerConfinementRequestedAtBoot(true);
    const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true,
      mxc: { state: "available" }, extensionMxc: { state }, windowsBuild: null });
    capability.setWindowsSandboxSubstrate(substrate, undefined, undefined, state === "checking" ? true : undefined);
    try {
      await setup({ pluginWorkerConfinement: true });
      expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRuntime });
      // The value reviewer decisions read still asks for evidence per process.
      expect(capability.detectPluginWorkerSandboxCapability().kind).toBe("none");
    } finally {
      capability.__resetWindowsSandboxSubstrateForTest();
      capability.__resetSandboxRequestedAtBootForTest();
    }
  });

  it("reports shell isolation from its proven route separately from platform potential", async () => {
    setProcessPlatform("linux");
    const {
      setActiveSandboxCapability,
      setShellSandboxRequestedAtBoot,
      posixContainerOnlyCapability,
      setContainerShellSubstrate,
      __resetActiveSandboxCapabilityForTest,
      __resetContainerShellSubstrateForTest,
      __resetSandboxRequestedAtBootForTest,
    } = await import("../../../permissions/sandbox-capability.js");
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability(posixContainerOnlyCapability("linux"));
    setContainerShellSubstrate("linux", { state: "available" });
    try {
      await setup();
      const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
        available: boolean;
        kind: string;
        runtime: { available: boolean; kind: string; reason: string };
      };
      expect(result.available).toBe(true);
      expect(result.kind).toBe("full");
      expect(result.runtime).toEqual({
        available: true,
        kind: "full",
        reason: expect.stringContaining("Linux"),
      });
    } finally {
      __resetActiveSandboxCapabilityForTest();
      __resetContainerShellSubstrateForTest();
      __resetSandboxRequestedAtBootForTest();
    }
  });
});

describe("sandboxCapability shell status (the permission card's checkbox)", () => {
  it("reports worker restart pending from the sealed boot intent and clears it on reversal", async () => {
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setSandboxBootOutcome({ action: "skip", reason: "gate-off", onSignal: "off", dependencyErrors: [], causes: [] });
    capability.setPluginWorkerConfinementRequestedAtBoot(false);
    await setup({ pluginWorkerConfinement: true });
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRestartPending: true });
    await setup({ pluginWorkerConfinement: false });
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRestartPending: false });
    capability.setPluginWorkerConfinementRequestedAtBoot(true);
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRestartPending: true });
    await setup({ pluginWorkerConfinement: true });
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRestartPending: false });
  });

  it("does not mark an environment-forced worker scope pending when its stored value changes", async () => {
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setSandboxBootOutcome({ action: "activate", reason: "deps-present", onSignal: "explicit-env", dependencyErrors: [], causes: [] });
    capability.setPluginWorkerConfinementRequestedAtBoot(true);
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    await setup({ pluginWorkerConfinement: false });
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({ workerRestartPending: false });
  });
  async function readShell(features: FeatureFixture) {
    await setup(features);
    const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
      shell: { state: string; setting: boolean; envForced: boolean; causes: string[] };
    };
    return result.shell;
  }

  afterEach(async () => {
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.__resetActiveSandboxCapabilityForTest();
    capability.__resetSandboxRequestedAtBootForTest();
    capability.__resetSandboxBootOutcomeForTest();
    capability.__resetContainerShellSubstrateForTest();
    vi.unstubAllEnvs();
  });

  it("names the missing Linux dependencies the boot gate recorded", async () => {
    setProcessPlatform("linux");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setSandboxBootOutcome({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      onSignal: "default-settings",
      dependencyErrors: ["bubblewrap (bwrap) not installed", "dependency check failed"],
      causes: ["missing-bwrap", "dependency-check-failed"],
    });
    expect(await readShell({ osToolSandbox: true, pluginWorkerConfinement: true })).toEqual({
      state: "unavailable",
      setting: true,
      envForced: false,
      causes: ["missing-bwrap", "dependency-check-failed"],
    });
  });

  it("says a start failure apart from a missing dependency", async () => {
    setProcessPlatform("linux");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setSandboxBootOutcome({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      onSignal: "default-settings",
      dependencyErrors: ["proxy failed to bind"],
      causes: ["init-failed"],
    });
    expect((await readShell({ osToolSandbox: true })).causes).toEqual(["init-failed"]);
  });

  it("shows a setting turned on after boot as pending a restart, not as on", async () => {
    setProcessPlatform("darwin");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(false);
    capability.setSandboxBootOutcome({
      action: "skip", reason: "gate-off", onSignal: "off", dependencyErrors: [], causes: [],
    });
    expect((await readShell({ osToolSandbox: true })).state).toBe("pending-on");
  });

  async function bootSandbox(platform: "darwin" | "linux") {
    setProcessPlatform(platform);
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform,
      reason: "the sandbox runtime active",
      confines: { filesystem: true, process: true, network: true },
    });
    capability.setSandboxBootOutcome({
      action: "activate", reason: "deps-present", onSignal: "default-settings", dependencyErrors: [], causes: [],
    });
    return capability;
  }

  it("is on when the verified Linux container carries shells", async () => {
    const capability = await bootSandbox("linux");
    capability.setContainerShellSubstrate("linux", { state: "available" });
    expect(await readShell({ osToolSandbox: true })).toEqual({
      state: "on", setting: true, envForced: false, causes: [],
    });
  });

  it("sends missing Linux prerequisite details while the hook wrap is active", async () => {
    const capability = await bootSandbox("linux");
    capability.setContainerShellSubstrate("linux", { state: "unavailable", reason: "tools-missing", detail: ["slirp4netns", "iptables"] });
    await setup({ osToolSandbox: true });
    expect(await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())).toMatchObject({
      shell: { state: "unavailable", causes: ["shell-not-contained"] },
      // An unavailable container has no coverage of its own.
      containerShell: { state: "unavailable", reason: "tools-missing", detail: ["slirp4netns", "iptables"],
        egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
    });
  });

  // macOS Bash and PowerShell run only in the verified shell container; the sandbox wrap is left to hooks, extensions
  // and the terminal (architecture.md "macOS agent shells in containers"; getHostShellExecutionPlan selects "none" without it).
  it("is on when the verified macOS container carries shells", async () => {
    const capability = await bootSandbox("darwin");
    capability.setContainerShellSubstrate("darwin", { state: "available" });
    expect(await readShell({ osToolSandbox: true })).toEqual({
      state: "on", setting: true, envForced: false, causes: [],
    });
  });

  it.each([
    ["never verified", undefined],
    ["failed its boundary check", { state: "unavailable", reason: "shell-start-failed" }],
  ] as const)("does not count the sandbox wrap as shell containment on macOS when the container %s", async (_label, support) => {
    const capability = await bootSandbox("darwin");
    if (support !== undefined) capability.setContainerShellSubstrate("darwin", support);
    expect(await readShell({ osToolSandbox: true })).toEqual({
      state: "unavailable", setting: true, envForced: false, causes: ["shell-not-contained"],
    });
  });

  it("marks the environment override so the card does not offer a toggle it cannot honour", async () => {
    setProcessPlatform("darwin");
    vi.stubEnv("AVE_SANDBOX_ENABLED", "1");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setSandboxBootOutcome({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      onSignal: "explicit-env",
      dependencyErrors: ["x"],
      causes: ["init-failed"],
    });
    expect(await readShell({ osToolSandbox: false })).toMatchObject({ setting: false, envForced: true });
  });

  it("keeps raw dependency messages main-side and sends only the classified causes", async () => {
    setProcessPlatform("linux");
    const capability = await import("../../../permissions/sandbox-capability.js");
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setSandboxBootOutcome({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      onSignal: "default-settings",
      dependencyErrors: ["dependency check failed at /home/example/bin/bwrap"],
      causes: ["dependency-check-failed"],
    });
    await setup({ osToolSandbox: true });
    const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as { boot: Record<string, unknown> };
    expect(result.boot).toEqual({
      action: "degrade",
      reason: "degrade-default-cannot-activate",
      onSignal: "default-settings",
      causes: ["dependency-check-failed"],
    });
    expect(JSON.stringify(result)).not.toContain("/home/example");
  });

  it("reports a boot/plan contradiction as an error on the shell row, logged and audited, not a failed snapshot", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    setProcessPlatform("darwin");
    const capability = await import("../../../permissions/sandbox-capability.js");
    // Requested shell isolation with no published capability must not produce a plain execution plan.
    capability.setShellSandboxRequestedAtBoot(true);
    capability.setSandboxBootOutcome({
      action: "activate", reason: "deps-present", onSignal: "default-settings", dependencyErrors: [], causes: [],
    });
    handlers.clear();
    const deps = makeDeps({ osToolSandbox: true });
    const { registerPermissionsHandlers } = await import("../permissions.js");
    registerPermissionsHandlers(deps as never);

    const result = (await invoke(PERMISSIONS.sandboxCapability, hostFrameEvent())) as {
      platform: string;
      available: boolean;
      shell: { state: string; setting: boolean; envForced: boolean; causes: string[] };
    };

    expect(result.shell).toEqual({ state: "error", setting: true, envForced: false, causes: [] });
    expect(result.platform).toBe("darwin");
    expect(result.available).toBe(true);
    expect(capture.events).toContainEqual({ event: "sandbox_status_contract_violation" });
  });
});

describe("sandboxCapability change hint", () => {
  it("hints every app window when the sandbox status changes after registration, so a renderer re-reads without a reload", async () => {
    const capability = await import("../../../permissions/sandbox-capability.js");
    const send = vi.fn();
    const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
    const { registerPermissionsHandlers } = await import("../permissions.js");
    handlers.clear();
    registerPermissionsHandlers({ ...makeDeps({ osToolSandbox: true }), getAppWindows: vi.fn(() => [window]) } as never);
    try {
      expect(send).not.toHaveBeenCalled();
      capability.setSandboxBootOutcome({ action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "default-settings", dependencyErrors: [], causes: [] });
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(PERMISSIONS.sandboxCapabilityChanged, {}));
    } finally {
      capability.setSandboxStatusChangeListener(undefined);
      capability.__resetSandboxBootOutcomeForTest();
    }
  });
});
