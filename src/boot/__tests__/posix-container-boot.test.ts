import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { createSandboxBootHarness } from "../../__tests__/support/sandbox-boot-context.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { isOsSandboxActive, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import {
  __resetContainerShellSubstrateForTest, __resetMacExtensionPlanForTest, __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest, detectSandboxCapability, getSandboxBootOutcome, onSandboxStatusChanged, setLinuxHolderSupport,
} from "../../permissions/sandbox-capability.js";
import { initSandboxGate } from "../steps/sandbox-init.js";

const stub = vi.hoisted(() => ({
  shell: vi.fn<() => Promise<import("../../shared/sandbox-capability-info.js").SandboxContainerShellSupport>>(),
  standby: vi.fn<() => void>(),
}));

vi.mock("../../permissions/mxc-linux.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-linux.js")>(),
  detectHostMxcLinuxShellSupport: stub.shell,
  detectHostMxcLinuxHolderSupport: async () => ({
    support: { state: "available" },
    route: {
      programs: { launcher: "/launcher", helper: "/helper", env: {}, validate() {} },
      helperSha256: "0".repeat(64), captureFolder: "/capture", bwrap: { path: "/bwrap", identity: "identity" },
    },
  }),
}));
vi.mock("../../permissions/mxc-macos.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-macos.js")>(),
  detectHostMxcMacShellSupport: stub.shell,
}));
vi.mock("../../permissions/mxc-shell-supervisor-client.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-shell-supervisor-client.js")>(),
  prepareMxcShellStandby: stub.standby,
}));
vi.mock("../../permissions/seatbelt-holder-boot.js", () => ({
  startSeatbeltHolderBootServices: async ({ publish }: { publish(readiness: { ready: true }): void }) => publish({ ready: true }),
}));
vi.mock("../../permissions/mxc-runtime-root.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-runtime-root.js")>(),
  establishMxcRuntimeRoot: () => undefined,
  requireLinuxSocketNamespace: () => undefined,
}));
vi.mock("../../permissions/mxc-linux-placeholders.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-linux-placeholders.js")>(),
  sweepMxcLinuxPlaceholders: async () => undefined,
}));

installVerifiedAveHomePrivacy();
withSourceHostResources();
const host = process.platform;

beforeEach(() => {
  vi.stubEnv("AVE_SANDBOX_ENABLED", "");
  vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
  stub.standby.mockReset();
  stub.shell.mockReset().mockResolvedValue({ state: "available" });
});
afterEach(async () => {
  await resetOsSandbox();
  __resetContainerShellSubstrateForTest();
  __resetMacExtensionPlanForTest();
  __resetSandboxBootOutcomeForTest();
  __resetSandboxRequestedAtBootForTest();
  setLinuxHolderSupport(undefined);
  setProvenLinuxHolderRoute(undefined);
  setProcessPlatform(host);
  vi.unstubAllEnvs();
});

describe.each(["darwin", "linux"] as const)("B9 %s boot", platform => {
  it("starts the real relay with zero process-wide confinement", async () => {
    setProcessPlatform(platform);
    // A status change stops every waiting supervisor, so the one for the first command starts after the last of them.
    let changesAfterStandby = 0;
    stub.standby.mockImplementation(() => { onSandboxStatusChanged(() => { changesAfterStandby += 1; }); });
    await initSandboxGate(createSandboxBootHarness().context(true, true));
    expect(getSandboxBootOutcome()?.action).toBe("activate");
    expect(isOsSandboxActive()).toBe(true);
    expect(stub.standby).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
    expect(changesAfterStandby).toBe(0);
    expect(detectSandboxCapability().confines).toEqual({ filesystem: false, process: false, network: false });
  });

  it("skips both scopes without checking the detectors", async () => {
    setProcessPlatform(platform);
    await initSandboxGate(createSandboxBootHarness().context(false, false));
    expect(getSandboxBootOutcome()?.action).toBe("skip");
    expect(stub.shell).not.toHaveBeenCalled();
    expect(isOsSandboxActive()).toBe(false);
  });

  it.each([false, true])("keeps a failed canary off with forced shell startup %s", async explicit => {
    setProcessPlatform(platform);
    vi.stubEnv("AVE_SANDBOX_ENABLED", explicit ? "1" : "");
    stub.shell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
    const boot = initSandboxGate(createSandboxBootHarness().context(true, false));
    if (explicit) await expect(boot).rejects.toThrow("shell-start-failed");
    else await boot;
    expect(getSandboxBootOutcome()?.action).toBe(explicit ? "abort" : "degrade");
    expect(stub.standby).not.toHaveBeenCalled();
    expect(isOsSandboxActive()).toBe(false);
  });

  it("cancels startup without opening the relay or publishing a gate result", async () => {
    setProcessPlatform(platform);
    const controller = new AbortController();
    const reason = new Error("cancel boot");
    stub.shell.mockImplementation(async () => {
      controller.abort(reason);
      return { state: "available" };
    });
    await expect(initSandboxGate(createSandboxBootHarness().context(true, false), controller.signal)).rejects.toBe(reason);
    expect(getSandboxBootOutcome()).toBeNull();
    expect(isOsSandboxActive()).toBe(false);
  });
});
