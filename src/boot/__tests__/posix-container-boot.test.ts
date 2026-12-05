import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { createSandboxBootHarness } from "../../__tests__/support/sandbox-boot-context.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { isAsrtSandboxActive, resetAsrtSandbox } from "../../permissions/asrt-sandbox.js";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import {
  __resetContainerShellSubstrateForTest, __resetMacExtensionPlanForTest, __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest, detectSandboxCapability, getSandboxBootOutcome, setLinuxHolderSupport,
} from "../../permissions/sandbox-capability.js";
import { initSandboxGate } from "../steps/sandbox-init.js";

const stub = vi.hoisted(() => {
  const imported = vi.fn();
  return {
    imported,
    poison: () => { imported(); throw new Error("POSIX boot reached the wrap package"); },
    shell: vi.fn<() => Promise<import("../../shared/sandbox-capability-info.js").SandboxContainerShellSupport>>(),
  };
});

vi.mock("@anthropic-ai/sandbox-runtime", stub.poison);
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-manager.js", stub.poison);
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js", stub.poison);
// The recovery import can evaluate this module. Every Windows export must stay unreachable from POSIX boot.
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js", () => ({
  admittedWindowsEntry: stub.poison,
  assertWindowsAclPolicyBudget: stub.poison,
  expandWindowsAclDenyLists: stub.poison,
  expandWindowsFsPaths: stub.poison,
  isAdmittedWindowsEntry: stub.poison,
  setWindowsAclRecoveryListener: stub.poison,
  WindowsSandboxError: stub.poison,
  assertWindowsEntriesAdmitted: stub.poison,
  rankWindowsFsAccess: stub.poison,
}));
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/read-deny-glob.js", stub.poison);
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js", stub.poison);
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js", stub.poison);

vi.mock("node:module", async original => {
  const actual = await original<typeof import("node:module")>();
  return {
    ...actual,
    createRequire: (base: string | URL) => {
      const requireModule = actual.createRequire(base);
      const assertSafe = (path: string) => {
        if (!String(base).includes("/src/__tests__/") && path.startsWith("@anthropic-ai/sandbox-runtime")) stub.poison();
      };
      return Object.assign((path: string) => {
        assertSafe(path);
        return requireModule(path);
      }, requireModule, {
        resolve: (path: string) => { assertSafe(path); return requireModule.resolve(path); },
      });
    },
  };
});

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
  stub.shell.mockReset().mockResolvedValue({ state: "available" });
});
afterEach(async () => {
  await resetAsrtSandbox();
  __resetContainerShellSubstrateForTest();
  __resetMacExtensionPlanForTest();
  __resetSandboxBootOutcomeForTest();
  __resetSandboxRequestedAtBootForTest();
  setLinuxHolderSupport(undefined);
  setProvenLinuxHolderRoute(undefined);
  setProcessPlatform(host);
  vi.unstubAllEnvs();
  expect(stub.imported).not.toHaveBeenCalled();
});

describe.each(["darwin", "linux"] as const)("B9 %s boot", platform => {
  it("starts the real relay with zero process-wide confinement", async () => {
    setProcessPlatform(platform);
    await initSandboxGate(createSandboxBootHarness().context(true, true));
    expect(getSandboxBootOutcome()?.action).toBe("activate");
    expect(isAsrtSandboxActive()).toBe(true);
    expect(detectSandboxCapability().confines).toEqual({ filesystem: false, process: false, network: false });
  });

  it("skips both scopes without checking the detectors", async () => {
    setProcessPlatform(platform);
    await initSandboxGate(createSandboxBootHarness().context(false, false));
    expect(getSandboxBootOutcome()?.action).toBe("skip");
    expect(stub.shell).not.toHaveBeenCalled();
    expect(isAsrtSandboxActive()).toBe(false);
  });

  it.each([false, true])("keeps a failed canary off with forced shell startup %s", async explicit => {
    setProcessPlatform(platform);
    vi.stubEnv("AVE_SANDBOX_ENABLED", explicit ? "1" : "");
    stub.shell.mockResolvedValue({ state: "unavailable", reason: "shell-start-failed" });
    const boot = initSandboxGate(createSandboxBootHarness().context(true, false));
    if (explicit) await expect(boot).rejects.toThrow("shell-start-failed");
    else await boot;
    expect(getSandboxBootOutcome()?.action).toBe(explicit ? "abort" : "degrade");
    expect(isAsrtSandboxActive()).toBe(false);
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
    expect(isAsrtSandboxActive()).toBe(false);
  });
});
