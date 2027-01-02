import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const h = vi.hoisted(() => ({ probe: vi.fn(), withoutProxy: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../lib/logger.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/logger.js")>(), createLogger: () => h.log,
}));
vi.mock("../mxc-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-windows.js")>(),
  getHostWxcExecIdentity: () => "launcher-identity",
  resolveHostWxcExecPath: async () => "C:/example/resources/wxc-exec.exe",
  probeHostMxcPowerShellStart: h.probe,
  probeHostMxcStartWithoutProxy: h.withoutProxy,
}));

/** Well past the longest pause between two fixed checks. */
function passPause() {
  const now = performance.now.bind(performance);
  return vi.spyOn(performance, "now").mockImplementation(() => now() + 3_600_000);
}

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

  it("withdraws published readiness and revokes outstanding tokens on confirmed shared loss", async () => {
    const loss = failure("unverified-session", "STATUS_DLL_INIT_FAILED");
    const confirmation = deferred<typeof loss>();
    h.probe.mockReturnValueOnce(confirmation.promise);
    const { mxcShellCapability, windowsSubstrateFor } = await import("../../boot/steps/windows-sandbox-plan.js");
    const { buildMxcConfinedChildRequest } = await import("../mxc-confined-child-request.js");
    const { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } = await import("../../__tests__/support/mxc-supervisor.js");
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
        bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY, command: "C:\\example\\bin\\runtime.exe", args: [],
        cwd: "C:\\example\\work", home: "C:\\example\\work\\home", temp: "C:\\example\\work\\temp",
        grants: { readwrite: ["C:\\example\\work"], readonly: ["C:\\example\\bin", MXC_FIXTURE_BOOTSTRAP], denied: [] },
        baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\example\\AppData\\Local" }, proxyUrl: "http://127.0.0.1:43210",
      }),
    };
    const receipt = createMxcExtensionAdmission(captured);
    const checkLoss = evidence.recheckWindowsContainerBackendAfterShellFailure(evidence.observeWindowsBackend("container", "shell"));
    await vi.waitFor(() => expect(h.probe).toHaveBeenCalledOnce());
    confirmation.resolve(loss);
    await checkLoss;

    expect(getWindowsHolderBackendPlan()).toBeUndefined();
    expect(getExtensionBackendPlan()).toMatchObject({ readiness: "unavailable", selectedBackend: "none" });
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/u);
  });

  it.each([true, false])("refuses extension starts after runtime root proof loss (attended: %s)", async attended => {
    h.probe.mockResolvedValue(failure("runtime-root-unproved", "root changed"));
    const { windowsSubstrateFor } = await import("../../boot/steps/windows-sandbox-plan.js");
    const { answerEachStart, FIXTURE_START_IDENTITY } = await import("../../__tests__/support/approved-extension-start.js");
    const { setAveHomePrivacyAtBoot, _resetAveHomePrivacyForTest } = await import("../../shared/ave-home.js");
    const { assertExtensionStartAllowed } = await import("../os-sandbox.js");
    const { setPluginWorkerConfinementRequestedAtBoot, setWindowsSandboxSubstrate, getWindowsSandboxSubstrate } = await import("../sandbox-capability.js");
    const { __resetExtensionStartsForTest, runExtensionStart, setExtensionStartAsker } = await import("../extension-start-consent.js");
    const { recheckWindowsContainerBackendAfterShellFailure } = await import("../windows-confinement-evidence.js");
    const platform = process.platform;
    const asker = { ask: vi.fn(answerEachStart(() => "no")), notify: vi.fn() };
    const launch = vi.fn();
    const pending = { key: "plugin-child:example", kind: "plugin-child" as const, label: "example" };
    try {
      setProcessPlatform("win32");
      setPluginWorkerConfinementRequestedAtBoot(true);
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: "C:/Users/alice/.ave", sid: "S-1-5-21-1" });
      setExtensionStartAsker(asker);
      setWindowsSandboxSubstrate(windowsSubstrateFor({
        shellRequested: false, workerRequested: true, mxc: { state: "available" },
        extensionMxc: { state: "available" }, windowsBuild: null,
      }, "proxy-only"));

      await recheckWindowsContainerBackendAfterShellFailure();

      expect.soft(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason: "runtime-root-unproved" },
        extensionPlan: { selectedBackend: "none", readiness: "rejected", reason: "request-rejected" },
      });
      await expect.soft(runExtensionStart(pending, { sessionId: "example", attended }, async authority => {
        assertExtensionStartAllowed({ start: { key: pending.key, identity: FIXTURE_START_IDENTITY, authority, spend: true } });
        launch();
      })).rejects.toMatchObject({ code: "extension-readiness-refused" });
      expect.soft(asker.ask).not.toHaveBeenCalled();
      expect.soft(asker.notify).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    } finally {
      __resetExtensionStartsForTest();
      _resetAveHomePrivacyForTest();
      setProcessPlatform(platform);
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

describe("the parser's start without a proxy entry", () => {
  const started = { state: "available", windowsBuild: "10.0.26300.9711" };
  const refused = failure("powershell-start-failed", "base-container-start-failed");
  const LAUNCHER = "launcher-identity";

  beforeEach(() => {
    vi.resetModules();
    h.withoutProxy.mockReset();
    h.log.warn.mockClear();
  });

  it("counts only once its check has ended, and only for the launcher it ran", async () => {
    const check = deferred<typeof started>();
    h.withoutProxy.mockReturnValue(check.promise);
    const evidence = await import("../windows-confinement-evidence.js");
    expect(evidence.parserStartsWithoutProxy(LAUNCHER)).toBe(false);
    const checking = evidence.checkParserStart(LAUNCHER);
    expect(evidence.parserStartsWithoutProxy(LAUNCHER)).toBe(false);
    check.resolve(started);
    await checking;
    expect(evidence.parserStartsWithoutProxy(LAUNCHER)).toBe(true);
    expect(evidence.parserStartsWithoutProxy("another launcher")).toBe(false);
    expect(h.log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["the launcher refuses it", () => Promise.resolve(refused)],
    ["PowerShell ends with an error", () => Promise.resolve(failure("powershell-start-failed", "nonzero-exit"))],
    ["the check itself fails", () => Promise.reject(new Error("no answer"))],
  ])("stays off when %s, says so once and leaves the shell's own evidence", async (_label, answer) => {
    h.withoutProxy.mockImplementation(answer);
    const evidence = await import("../windows-confinement-evidence.js");
    const shell = evidence.WINDOWS_BACKEND_EVIDENCE.container.observe();
    await evidence.checkParserStart(LAUNCHER);
    await evidence.recheckParserStart();
    expect(evidence.parserStartsWithoutProxy(LAUNCHER)).toBe(false);
    expect(h.withoutProxy).toHaveBeenCalledOnce();
    expect(h.log.warn).toHaveBeenCalledOnce();
    expect(evidence.WINDOWS_BACKEND_EVIDENCE.container.isObserved(shell)).toBe(true);
  });

  it.each([
    ["is taken back when the launcher refuses the fixed start", () => Promise.resolve(refused), false],
    ["is taken back when the fixed start ends with an error", () => Promise.resolve(failure("powershell-start-failed", "nonzero-exit")), false],
    ["is taken back when the fixed start gives no answer", () => Promise.reject(new Error("no answer")), false],
    ["stays when the fixed start succeeds", () => Promise.resolve(started), true],
  ])("%s after a failed parser", async (_label, answer, stays) => {
    h.withoutProxy.mockResolvedValueOnce(started).mockImplementation(answer);
    const evidence = await import("../windows-confinement-evidence.js");
    await evidence.checkParserStart(LAUNCHER);
    await Promise.all([evidence.recheckParserStart(), evidence.recheckParserStart()]);
    expect(h.withoutProxy).toHaveBeenCalledTimes(2);
    expect(evidence.parserStartsWithoutProxy(LAUNCHER)).toBe(stays);
    expect(h.log.warn).toHaveBeenCalledTimes(stays ? 0 : 1);
  });

  it("waits out a pause before the next check of a start that keeps passing", async () => {
    h.withoutProxy.mockResolvedValue(started);
    const evidence = await import("../windows-confinement-evidence.js");
    await evidence.checkParserStart(LAUNCHER);
    await evidence.recheckParserStart();
    await evidence.recheckParserStart();
    expect(h.withoutProxy).toHaveBeenCalledTimes(2);
    const clock = passPause();
    try {
      await evidence.recheckParserStart();
      expect(h.withoutProxy).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("the background container starts at quit", () => {
  const started = { state: "available", windowsBuild: "10.0.26300.9711" };
  const LAUNCHER = "launcher-identity";
  type Evidence = typeof import("../windows-confinement-evidence.js");
  const starts: [string, ReturnType<typeof vi.fn>, (evidence: Evidence) => Promise<void>][] = [
    ["the parser's first check", h.withoutProxy, evidence => evidence.checkParserStart(LAUNCHER)],
    ["the parser's recheck", h.withoutProxy, evidence => evidence.recheckParserStart()],
    ["the shell's recheck", h.probe, evidence => evidence.recheckWindowsContainerBackendAfterShellFailure()],
  ];

  async function provenParser() {
    const evidence = await import("../windows-confinement-evidence.js");
    await evidence.checkParserStart(LAUNCHER);
    h.withoutProxy.mockClear();
    return { evidence, quit: (await import("../mxc-start-watch.js")).endMxcStartWatches };
  }

  beforeEach(() => {
    vi.resetModules();
    h.probe.mockReset().mockResolvedValue(started);
    h.withoutProxy.mockReset().mockResolvedValue(started);
    h.log.warn.mockClear();
  });

  it.each(starts)("%s starts nothing after a quit", async (_label, probe, start) => {
    const { evidence, quit } = await provenParser();
    const shell = evidence.WINDOWS_BACKEND_EVIDENCE.container.observe();
    quit();
    await start(evidence);
    expect(probe).not.toHaveBeenCalled();
    expect(evidence.WINDOWS_BACKEND_EVIDENCE.container.isObserved(shell)).toBe(true);
    expect(h.log.warn).not.toHaveBeenCalled();
  });

  it.each(starts)("%s is ended by a quit, which establishes nothing", async (_label, probe, start) => {
    const { evidence, quit } = await provenParser();
    const shell = evidence.WINDOWS_BACKEND_EVIDENCE.container.observe();
    probe.mockImplementation((...args: unknown[]) => new Promise((_resolve, reject) => {
      const signal = args.find((arg): arg is AbortSignal => arg instanceof AbortSignal);
      signal?.addEventListener("abort", () => { reject(new Error("ended")); });
    }));
    const running = start(evidence);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    quit();
    await running;
    expect(evidence.WINDOWS_BACKEND_EVIDENCE.container.isObserved(shell)).toBe(true);
    expect(h.log.warn).not.toHaveBeenCalled();
  });
});
