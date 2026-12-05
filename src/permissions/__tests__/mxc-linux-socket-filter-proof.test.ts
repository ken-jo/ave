import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { isOfflineHolderConfinementActive } from "../asrt-sandbox.js";
import { type ProvenLinuxHolderRoute, setProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { _setLinuxShellProgramsForTest, isLinuxSocketFilterProven } from "../mxc-linux.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  detectMxcShellCapability, getHostShellExecutionPlan, setActiveSandboxCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setPluginWorkerConfinementRequestedAtBoot, setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

vi.mock("../asrt-sandbox.js", async (actual) => ({
  ...await actual<typeof import("../asrt-sandbox.js")>(),
  isOfflineHolderConfinementActive: vi.fn(),
}));

const HOST_PLATFORM = process.platform;
const shellPrograms = { launcher: "/shell/launcher", helper: "/shell/filter", env: {}, validate: vi.fn() };
const holderPrograms = { launcher: "/holder/launcher", helper: "/holder/filter", env: {}, validate: vi.fn() };
const HOLDER_ROUTE: ProvenLinuxHolderRoute = {
  programs: holderPrograms, helperSha256: "pin", captureFolder: "/capture",
  bwrap: { path: "/usr/bin/bwrap", identity: "identity" },
};

function proveShell(): void {
  setContainerShellSubstrate("linux", { state: "available" });
  _setLinuxShellProgramsForTest(shellPrograms);
}

function publishShellRuntime(): void {
  setActiveSandboxCapability({ kind: "asrt", platform: "linux", confidence: "verified", reason: "Runtime ready" });
}

describe("Linux document engine socket filter proof", () => {
  beforeEach(() => {
    setProcessPlatform("linux");
    vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(false);
  });

  afterEach(() => {
    setProcessPlatform(HOST_PLATFORM);
    __resetActiveSandboxCapabilityForTest();
    __resetContainerShellSubstrateForTest();
    __resetSandboxRequestedAtBootForTest();
    setLinuxHolderSupport(undefined);
    _setLinuxShellProgramsForTest(undefined);
    setProvenLinuxHolderRoute(undefined);
    vi.resetAllMocks();
  });

  it("accepts the proven shell with extension confinement off", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(shellPrograms.validate).toHaveBeenCalledOnce();
    expect(holderPrograms.validate).not.toHaveBeenCalled();
  });

  it("refuses a passing diagnostic shell canary after runtime activation degrades", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    expect(detectMxcShellCapability()).toBeUndefined();
    expect(isLinuxSocketFilterProven()).toBe(false);
    expect(shellPrograms.validate).not.toHaveBeenCalled();
  });

  it("revalidates the online holder selected for user hooks with extension confinement off", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    setProvenLinuxHolderRoute(HOLDER_ROUTE);
    setLinuxHolderSupport({ state: "available" });
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "asrt", substrate: "mxc" });
    expect(isLinuxSocketFilterProven()).toBe(true);
    holderPrograms.validate.mockImplementationOnce(() => { throw new Error("Program changed"); });
    expect(isLinuxSocketFilterProven()).toBe(false);
    expect(holderPrograms.validate).toHaveBeenCalledTimes(2);
  });

  it("accepts the proven extension holder with shell confinement off", () => {
    setPluginWorkerConfinementRequestedAtBoot(true);
    setProvenLinuxHolderRoute(HOLDER_ROUTE);
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(holderPrograms.validate).toHaveBeenCalledOnce();
    expect(shellPrograms.validate).not.toHaveBeenCalled();
  });

  it("accepts the offline holder with both confinement settings off", () => {
    setProvenLinuxHolderRoute({ ...HOLDER_ROUTE, offlineProven: true });
    vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(true);
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(holderPrograms.validate).toHaveBeenCalledOnce();
  });

  it.each(["shell", "holder"])("refuses mixed confinement when the %s is the only proven route", (proven) => {
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    publishShellRuntime();
    if (proven === "shell") proveShell();
    else setProvenLinuxHolderRoute(HOLDER_ROUTE);
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses a shell whose boot support has no bound programs", () => {
    setShellSandboxRequestedAtBoot(true);
    publishShellRuntime();
    setContainerShellSubstrate("linux", { state: "available" });
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses when no confinement route is in use", () => {
    expect(isLinuxSocketFilterProven()).toBe(false);
    proveShell();
    setProvenLinuxHolderRoute({ ...HOLDER_ROUTE, offlineProven: true });
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it.each([["shell", shellPrograms], ["holder", holderPrograms]] as const)(
    "revalidates both programs at each decision and refuses a changed %s filter", (_route, programs) => {
      setShellSandboxRequestedAtBoot(true);
      setPluginWorkerConfinementRequestedAtBoot(true);
      proveShell();
      publishShellRuntime();
      setProvenLinuxHolderRoute(HOLDER_ROUTE);
      expect(isLinuxSocketFilterProven()).toBe(true);
      expect(shellPrograms.validate).toHaveBeenCalledOnce();
      expect(holderPrograms.validate).toHaveBeenCalledOnce();
      programs.validate.mockImplementationOnce(() => { throw new Error("Program changed"); });
      expect(isLinuxSocketFilterProven()).toBe(false);
    },
  );
});
