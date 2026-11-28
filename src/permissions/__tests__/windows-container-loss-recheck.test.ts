import { beforeEach, describe, expect, it, vi } from "vitest";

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
