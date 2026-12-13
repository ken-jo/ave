import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";

const h = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("../mxc-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-windows.js")>(),
  getHostWxcExecIdentity: () => "launcher-identity",
  resolveHostWxcExecPath: async () => "C:/example/resources/wxc-exec.exe",
  probeHostMxcPowerShellStart: h.probe,
}));

const failure = (reason: string, detail: string) => ({ state: "unavailable", reason, detail, windowsBuild: "10.0.26300.9711" });

describe("container loss recheck after a shell failure", () => {
  beforeEach(() => {
    vi.resetModules();
    h.probe.mockReset();
  });

  it.each([
    ["the base container failed to start", failure("powershell-start-failed", "base-container-start-failed"), true],
    ["the session cannot start a container", failure("unverified-session", "STATUS_DLL_INIT_FAILED"), true],
    ["PowerShell exited nonzero", failure("powershell-start-failed", "nonzero-exit"), false],
    ["PowerShell missed its startup deadline", failure("powershell-start-failed", "startup-deadline"), false],
    ["the container started", { state: "available", windowsBuild: "10.0.26300.9711" }, false],
  ])("voids the measured container evidence only when %s is a shared loss", async (_label, result, lost) => {
    h.probe.mockResolvedValue(result);
    const evidence = await import("../windows-confinement-evidence.js");
    const measured = evidence.WINDOWS_BACKEND_EVIDENCE.container.observe();
    await evidence.recheckWindowsContainerBackendAfterShellFailure();
    expect(h.probe).toHaveBeenCalledOnce();
    expect(evidence.WINDOWS_BACKEND_EVIDENCE.container.isObserved(measured)).toBe(!lost);
  });

  it.each(["no refresh", "unavailable", "operational"] as const)("settles confirmed shared loss against %s", async (refreshState) => {
    const loss = failure("unverified-session", "STATUS_DLL_INIT_FAILED");
    const confirmation = deferred<typeof loss>();
    h.probe.mockReturnValueOnce(confirmation.promise);
    const { mxcShellCapability, windowsSubstrateFor } = await import("../../boot/steps/windows-sandbox-plan.js");
    const { buildMxcConfinedChildRequest } = await import("../mxc-confined-child-request.js");
    const { MXC_FIXTURE_BOOTSTRAP } = await import("../../__tests__/support/mxc-supervisor.js");
    const { createMxcExtensionAdmission, consumeMxcExtensionAdmission } = await import("../mxc-extension-admission.js");
    const { getExtensionBackendPlan, getWindowsHolderBackendPlan, setWindowsSandboxSubstrate } = await import("../sandbox-capability.js");
    const evidence = await import("../windows-confinement-evidence.js");
    const available = { state: "available" } as const;
    setWindowsSandboxSubstrate(windowsSubstrateFor({
      shellRequested: true, workerRequested: true, mxc: available, extensionMxc: available, windowsBuild: null,
    }, "proxy-only"), mxcShellCapability(), undefined, undefined, true);
    const bootPlan = getWindowsHolderBackendPlan();
    if (!bootPlan) throw new Error("Expected a ready holder plan before reporting loss");
    const captured = {
      bootPlan, holder: {}, executableIdentity: "a".repeat(64),
      request: buildMxcConfinedChildRequest({
        bootstrap: MXC_FIXTURE_BOOTSTRAP, command: "C:\\example\\bin\\runtime.exe", args: [],
        cwd: "C:\\example\\work", home: "C:\\example\\work\\home", temp: "C:\\example\\work\\temp",
        grants: { readwrite: ["C:\\example\\work"], readonly: ["C:\\example\\bin", MXC_FIXTURE_BOOTSTRAP], denied: [] },
        baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\example\\AppData\\Local" }, proxyUrl: "http://127.0.0.1:43210",
      }),
    };
    const receipt = createMxcExtensionAdmission(captured);
    const pendingReceipt = createMxcExtensionAdmission(captured);
    let lossSettled = false;
    const checkLoss = evidence.recheckWindowsContainerBackendAfterShellFailure(evidence.observeWindowsBackend("container", "shell"))
      .then(() => { lossSettled = true; });
    await vi.waitFor(() => expect(h.probe).toHaveBeenCalledOnce());
    const owner = evidence.WINDOWS_BACKEND_EVIDENCE.container;
    const success = { state: "available", windowsBuild: null } as const;
    if (refreshState === "no refresh") {
      confirmation.resolve(loss);
    } else {
      const probe = deferred<typeof loss | typeof success>();
      h.probe.mockReturnValueOnce(probe.promise);
      const refresh = owner.refresh();
      await vi.waitFor(() => expect(h.probe).toHaveBeenCalledTimes(2));
      confirmation.resolve(loss);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect.soft(lossSettled).toBe(false);
      expect.soft(getWindowsHolderBackendPlan()).toBeUndefined();
      expect.soft(() => createMxcExtensionAdmission(captured)).toThrow(/evidence/u);
      expect.soft(() => consumeMxcExtensionAdmission(pendingReceipt, captured)).toThrow(/does not match/u);
      probe.resolve(refreshState === "operational" ? success : loss);
      expect(await refresh).toMatchObject({ state: refreshState });
    }
    await checkLoss;

    const consume = () => consumeMxcExtensionAdmission(receipt, captured);
    if (refreshState === "operational") {
      expect(owner.current()).toMatchObject({ state: "operational" });
      expect(getWindowsHolderBackendPlan()).toBe(bootPlan);
      expect(consume).not.toThrow();
      expect(() => consumeMxcExtensionAdmission(pendingReceipt, captured)).toThrow(/does not match/u);
    } else {
      expect.soft(getWindowsHolderBackendPlan()).toBeUndefined();
      expect.soft(getExtensionBackendPlan()).toMatchObject({ readiness: "unavailable", selectedBackend: "none" });
      expect(consume).toThrow(/does not match/u);
    }
  });

  it("does not probe for a shell failure measured against evidence that was already replaced", async () => {
    h.probe.mockResolvedValue(failure("unverified-session", "STATUS_DLL_INIT_FAILED"));
    const evidence = await import("../windows-confinement-evidence.js");
    const stale = evidence.observeWindowsBackend("container", "shell");
    evidence.invalidateWindowsBackendEvidence("container");
    const current = evidence.WINDOWS_BACKEND_EVIDENCE.container.observe();
    await evidence.recheckWindowsContainerBackendAfterShellFailure(stale);
    expect(h.probe).not.toHaveBeenCalled();
    expect(evidence.WINDOWS_BACKEND_EVIDENCE.container.isObserved(current)).toBe(true);
  });

  it("shares the classification boot uses", async () => {
    const { isSharedMxcStartLoss } = await import("../mxc-windows.js");
    expect(isSharedMxcStartLoss(failure("powershell-start-failed", "base-container-start-failed"))).toBe(true);
    expect(isSharedMxcStartLoss(failure("unverified-session", "STATUS_DLL_INIT_FAILED"))).toBe(true);
    expect(isSharedMxcStartLoss(failure("powershell-start-failed", "launch-rejected"))).toBe(false);
    expect(isSharedMxcStartLoss(failure("launcher-mismatch", "base-container-start-failed"))).toBe(false);
  });
});
