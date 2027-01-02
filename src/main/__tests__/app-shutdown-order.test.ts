import { testSurface } from "../../__tests__/support/approval-surface.js";
import { createBootHostFixture, createDesktopHostFixture } from "../../__tests__/support/host-runtime.js";
// Global shortcuts must release before any shutdown step can fail; the log sink must close last on every exit path.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { join, relative, resolve, sep } from "node:path";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

const PROBE_ROW = { decision: "deny", ts: "2026-11-24T00:00:00.000Z", auditId: "probe", tool: "probe", source: "builtin",
  category: "meta", trustOrigin: "unknown", toolUseId: "tu-probe", denyReasons: [{ reason: "probe", source: "host" }] } as const;
const NO_DENIAL = { governed: () => false, fire: async () => {} };
const calls: string[] = [];
const hostExit = vi.fn();

const unregisterAllGlobalShortcuts = vi.fn(() => calls.push("unregister"));
const closeFileLogSink = vi.fn(() => calls.push("closeFileLogSink"));
const logInfo = vi.fn();
const logWarn = vi.fn();
const logError = vi.fn();
const stopLocalApiServer = vi.fn(async () => { calls.push("stopLocalApi"); });
const stopTailnetObserverServer = vi.fn(async () => { calls.push("stopTailnetObserver"); });
const stopTelegramBridgeServer = vi.fn(async () => { calls.push("stopTelegramBridge"); });
const stopRemoteA2AReceiverServer = vi.fn(async () => { calls.push("stopRemoteReceiver"); });
const stopSubscriptionRuntimes = vi.fn(async () => { calls.push("stopSubscriptionRuntimes"); });
const stopDocumentEngineSessions = vi.fn(async () => { calls.push("stopDocumentEngines"); });
const runShutdownRoutines = vi.fn(async () => { calls.push("shutdownRoutines"); });
const forceKillManagedChildProcesses = vi.fn((_reason: string) => {
  calls.push("forceKillManagedChildren");
  return 1;
});
const sealManagedChildProcessAdmission = vi.fn((_reason: string) => {
});
const forceKillAndDrainManagedChildProcesses = vi.fn(async (_reason: string) => {
  calls.push("drainManagedChildren");
  return { killedCount: 1, unresolvedCount: 0 };
});
const forceKillAllTerminalsForShutdown = vi.fn(async () => {
  calls.push("forceKillTerminals");
  return 1;
});
let brokerCleanupReports: Array<{
  state: "complete" | "cleanup-unproven";
  outcomes: Array<{ requiresExternalRelease: boolean }>;
}> = [];
let brokerShutdownSignal: AbortSignal | undefined;
const disposeAllBrokerShells = vi.fn((signal?: AbortSignal) => {
  calls.push("disposeBrokerShells");
  brokerShutdownSignal = signal;
  return 0;
});
const waitForAllBrokerCleanup = vi.fn(async () => {
  calls.push("waitBrokerCleanup");
  return brokerCleanupReports;
});
const stopAllHeldShells = vi.fn(async (_signal: AbortSignal) => {});
const stopAllContainedBackground = vi.fn(async (_signal: AbortSignal) => {});

vi.mock("../../memory/code-checkpoints.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../memory/code-checkpoints.js")>(),
  saveFinishedCheckpointSteps: async () => { calls.push("saveFinishedCheckpointSteps"); },
}));
vi.mock("electron", () => ({ app: { exit: vi.fn() }, ipcMain: { handle: vi.fn() } }));
vi.mock("../../lib/logger.js", () => ({
  createLogger: () => ({ info: (...a: unknown[]) => logInfo(...a), warn: (...a: unknown[]) => logWarn(...a), error: (...a: unknown[]) => logError(...a), debug: vi.fn() }),
  flushLogDestinations: async () => {},
  closeFileLogSink: (...a: unknown[]) => closeFileLogSink(...a),
}));
vi.mock("../shutdown-routines.js", () => ({ runShutdownRoutines: (...a: unknown[]) => runShutdownRoutines(...a) }));
vi.mock("../subscription-runtime-service.js", () => ({
  stopSubscriptionRuntimes: () => stopSubscriptionRuntimes(),
}));
vi.mock("../../observation/document-engine-host.js", () => ({
  stopHostDocumentEngineSessions: () => stopDocumentEngineSessions(),
}));
vi.mock("../global-shortcuts.js", () => ({
  unregisterAllGlobalShortcuts: (...a: unknown[]) => unregisterAllGlobalShortcuts(...a),
}));
vi.mock("../managed-child-processes.js", () => ({
  forceKillAndDrainManagedChildProcesses: (...a: [string]) => forceKillAndDrainManagedChildProcesses(...a),
  forceKillManagedChildProcesses: (...a: [string]) => forceKillManagedChildProcesses(...a),
  sealManagedChildProcessAdmission: (...a: [string]) => sealManagedChildProcessAdmission(...a),
}));
vi.mock("../terminal/pty-manager.js", () => ({
  forceKillAllTerminalsForShutdown: () => forceKillAllTerminalsForShutdown(),
}));
vi.mock("../../tools/shell-tools.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../tools/shell-tools.js")>(),
  backgroundShellManager: {
    stopAllHeldShells: (signal: AbortSignal) => stopAllHeldShells(signal),
    stopAllContainedBackground: (signal: AbortSignal) => stopAllContainedBackground(signal),
    disposeAllBrokerShells: (signal?: AbortSignal) => disposeAllBrokerShells(signal),
    waitForAllBrokerCleanup: () => waitForAllBrokerCleanup(),
  },
}));
// Stands in for the sandbox runtime's reset.
const releaseSandboxForExit = vi.fn(async () => { calls.push("releaseOsSandbox"); });
vi.mock("../../permissions/os-sandbox.js", () => ({
  releaseSandboxForExit: () => releaseSandboxForExit(),
}));
const stopWindowsRuntimePathFacts = vi.fn(async (_signal: AbortSignal) => {});
vi.mock("../../shared/windows-boot-path-facts.js", async original => ({
  ...await original<typeof import("../../shared/windows-boot-path-facts.js")>(),
  stopWindowsRuntimePathFacts: (signal: AbortSignal) => stopWindowsRuntimePathFacts(signal),
}));
// A test that exercises the timed-out branch flips this; the body is not run then, exactly as a real deadline abandons a cleanup that never settles.
let hardTimeoutFires = false;
let gracefulDeadline: Promise<void> | undefined;
vi.mock("../shutdown-timeout.js", () => ({
  resolveShutdownCleanupTimeoutMs: (_settingMs?: number) => 5000,
  runCleanupWithHardTimeout: async (fn: (signal: AbortSignal) => Promise<void>) => {
    if (hardTimeoutFires) return { status: "timed-out" as const };
    const controller = new AbortController();
    const cleanup = fn(controller.signal).then(
      () => ({ status: "completed" as const }),
      error => ({ status: "failed" as const, error }),
    );
    if (gracefulDeadline === undefined) return cleanup;
    return Promise.race([cleanup, gracefulDeadline.then(() => {
      controller.abort();
      return { status: "timed-out" as const };
    })]);
  },
}));

const getServices = vi.fn();
let shutdownCompleted = false;
vi.mock("../app-state.js", () => ({
  getServices: (...a: unknown[]) => getServices(...a),
  takePendingGitMarketplaceLink: vi.fn(),
  getBootInstallNotice: vi.fn(),
  isAppShutdownCompleted: () => shutdownCompleted,
  setAppShutdownCompleted: (v: boolean) => {
    shutdownCompleted = v;
  },
  isAppShutdownStarted: () => false,
  setAppShutdownStarted: vi.fn(),
}));

async function configuredShutdown() {
  const runtime = await import("../app-shutdown.js");
  runtime.configureAppShutdownHost(createBootHostFixture({
    exit: hostExit,
    desktop: createDesktopHostFixture({ beforeShutdown: unregisterAllGlobalShortcuts }),
  }));
  return runtime;
}

function makeServices() {
  return {
    shutdown: vi.fn(async () => { calls.push("servicesShutdown"); }),
    finalizeBackgroundShellsForExit: vi.fn(async () => { calls.push("persistBackgroundDispositions"); }),
    approvalGate: { disposeAll: vi.fn(() => { calls.push("cancelApprovals"); }) },
    askUserQuestionGate: { disposeAll: vi.fn(() => { calls.push("cancelQuestions"); }) },
    pluginRuntime: {
      beginShutdown: vi.fn(() => { calls.push("closePluginAdmission"); }),
      stopAll: vi.fn(async () => { calls.push("stopPluginRuntime"); }),
    },
    // The cleanup window is a Settings control now, so the shutdown path reads the persisted value before it arms the deadline.
    settingsService: { get: vi.fn(() => ({})) },
  };
}

beforeEach(() => {
  calls.length = 0;
  brokerCleanupReports = [];
  brokerShutdownSignal = undefined;
  shutdownCompleted = false;
  vi.clearAllMocks();
  stopDocumentEngineSessions.mockReset().mockImplementation(async () => { calls.push("stopDocumentEngines"); });
  releaseSandboxForExit.mockReset().mockImplementation(async () => { calls.push("releaseOsSandbox"); });
});

describe("OS sandbox release at quit", () => {
  it("reports a failed invocation join and closes the ordinary log on quit", async () => {
    const services = makeServices();
    services.shutdown.mockRejectedValueOnce(new Error("shutdown invocation settlement failed"));
    getServices.mockReturnValue(services);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("failed");
    expect(calls.indexOf("forceKillManagedChildren")).toBeLessThan(calls.indexOf("closeFileLogSink"));
    expect(shutdownCompleted).toBe(true);
    expect(logError).toHaveBeenCalledWith(
      expect.anything(), "%s: shutdown cleanup failed: %s", "before-quit", "shutdown invocation settlement failed",
    );
  });

  it.each(["timed-out", "failed"] as const)("cancels parked cards before the app log closes (%s cleanup)", async (status) => {
    const services = makeServices();
    if (status === "failed") services.shutdown.mockRejectedValueOnce(new Error("Earlier shutdown stage failed"));
    services.approvalGate.disposeAll.mockImplementationOnce(() => {
      calls.push("cancelApprovals");
      throw new Error("approval gate dispose failed");
    });
    getServices.mockReturnValue(services);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    hardTimeoutFires = status === "timed-out";
    try {
      expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe(status);
    } finally {
      hardTimeoutFires = false;
    }
    expect(calls.indexOf("cancelApprovals")).toBeGreaterThan(-1);
    expect(calls.indexOf("cancelApprovals")).toBeLessThan(calls.indexOf("closeFileLogSink"));
    expect(calls.indexOf("cancelQuestions")).toBeGreaterThan(-1);
    expect(calls.indexOf("cancelQuestions")).toBeLessThan(calls.indexOf("closeFileLogSink"));
  });

  it("completes a quit before its deadline while ceiling-detached work never settles", async () => {
    vi.resetModules();
    const ledger = await import("../../tools/invocation-ledger.js");
    const hostShutdownRow = vi.fn(async () => {});
    ledger.trackDetachedToolInvocation(new Promise<void>(() => {}), async () => {}, hostShutdownRow);
    const deadline = deferred<void>();
    const services = makeServices();
    services.shutdown.mockImplementation(async () => {
      calls.push("servicesShutdown");
      ledger.sealToolInvocations();
      await ledger.closeToolInvocations();
      calls.push("joinedInvocations");
    });
    getServices.mockReturnValue(services);
    const shutdown = await configuredShutdown();
    gracefulDeadline = deadline.promise;
    let status: string | undefined;
    try {
      const stopping = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
      try {
        // The deadline fires only if the join never reaches close, as it would when waiting on the detached work.
        await vi.waitFor(() => expect(calls).toContain("joinedInvocations"), { timeout: 10_000 });
      } finally {
        if (!calls.includes("joinedInvocations")) deadline.resolve();
        status = await stopping;
      }
    } finally {
      gracefulDeadline = undefined;
    }
    expect(status).toBe("completed");
    expect(hostShutdownRow).toHaveBeenCalledOnce();
    expect(ledger.pendingToolInvocationCount()).toBe(0);
  });

  it("writes a real parked card's host-shutdown cancel row before the fallback audit close", async () => {
    vi.resetModules();
    await import("../../__tests__/vitest-approval-presentation.js");
    const { ApprovalGate } = await import("../../permissions/approval-gate.js");
    const hostSurfaces = await import("../../main/approval-surfaces.js");
    const { makeMockWebContents } = await import("../../__tests__/test-helpers.js");
    const root = mkdtempSync(join(tmpdir(), "ave-shutdown-fallback-"));
    let parkedGate: { disposeAll(): void } | undefined;
    try {
      const gate = new ApprovalGate(testSurface(makeMockWebContents(), hostSurfaces), undefined, undefined);
      parkedGate = gate;
      const decision = gate.requestAndWait({
        id: "parked-card", category: "tool", toolName: "write_file", toolCategory: "write", args: {},
        reason: "fallback probe", source: "builtin", createdAt: Date.now(), trustOrigin: "user-keyboard",
      });
      await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
      getServices.mockReturnValue({ ...makeServices(), approvalGate: gate });
      const shutdown = await configuredShutdown();
      hardTimeoutFires = true;
      try {
        expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("timed-out");
      } finally {
        hardTimeoutFires = false;
      }
      expect(gate.pendingCount).toBe(0);
      expect(await decision).toMatchObject({ choice: "deny-once" });
      expect(logInfo.mock.calls.filter(([fields]) =>
        fields?.event === "approval_cancelled" && fields.requestId === "parked-card",
      )).toHaveLength(1);
    } finally {
      parkedGate?.disposeAll();
      await cleanupTmpDir(root);
    }
  });

  it("starts claimed queued tools at the force-kill seal, before the app log closes", async () => {
    vi.resetModules();
    const ledger = await import("../../tools/invocation-ledger.js");
    let admitted: ReturnType<typeof ledger.admitToolInvocationWhileOpen>;
    const claim = vi.fn(() => {
      calls.push("sealClaim");
      admitted = ledger.admitToolInvocationWhileOpen("probe");
      admitted?.settle();
    });
    const withdraw = ledger.claimAtToolInvocationSeal(claim);
    getServices.mockReturnValue(makeServices());
    const shutdown = await configuredShutdown();
    hardTimeoutFires = true;
    try {
      expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("timed-out");
    } finally {
      hardTimeoutFires = false;
      withdraw();
    }
    expect(claim).toHaveBeenCalledOnce();
    expect(admitted).toBeDefined();
    expect(calls).toContain("closeFileLogSink");
    expect(calls.indexOf("sealClaim")).toBeLessThan(calls.indexOf("closeFileLogSink"));
  });

  it("writes a parked invocation's host terminal row before the app log closes", async () => {
    vi.resetModules();
    const ledger = await import("../../tools/invocation-ledger.js");
    const parked = ledger.admitToolInvocation("parked-probe");
    parked.terminal.hostTerminal((cause, _detail, _selected, row) => {
      calls.push(`hostTerminal:${cause}`);
      return row({ entry: { ...PROBE_ROW, tool: "parked-probe" }, kind: "cancelled" }).then(() => { calls.push("rowCommitted"); });
    }, NO_DENIAL);
    getServices.mockReturnValue(makeServices());
    const shutdown = await configuredShutdown();
    hardTimeoutFires = true;
    try {
      expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("timed-out");
    } finally {
      hardTimeoutFires = false;
      parked.settle();
    }
    expect(calls.filter((call) => call.startsWith("hostTerminal"))).toEqual(["hostTerminal:host-shutdown"]);
    expect(calls.indexOf("rowCommitted")).toBeLessThan(calls.indexOf("closeFileLogSink"));
    expect(parked.terminal.state).toBe("committed");
    // The settled invocation refuses a second terminal claim.
    const late = vi.fn(async () => {});
    await expect(parked.terminal.commit(late)).resolves.toBeUndefined();
    expect(late).not.toHaveBeenCalled();
  });

  it.each(["timed-out", "failed"] as const)("commits one host row per real parked card before the sink closes at the exit boundary (%s cleanup)", async (status) => {
    vi.resetModules();
    await import("../../__tests__/vitest-approval-presentation.js");
    const { ApprovalGate, IPC_APPROVAL_REQUEST } = await import("../../permissions/approval-gate.js");
    const hostSurfaces = await import("../../main/approval-surfaces.js");
    const { PermissionManager } = await import("../../permissions/permission-manager.js");
    const { RULE_PROVENANCE } = await import("../../permissions/decision-provenance.js");
    const { ToolExecutor } = await import("../../tools/executor.js");
    const { ToolRegistry } = await import("../../tools/registry.js");
    const { createDynamicTool } = await import("../../tools/base.js");
    const root = mkdtempSync(join(tmpdir(), "ave-shutdown-parked-"));
    try {

      const cards: string[] = [];
      const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send: (channel: string, card: { id: string }) => {
        if (channel === IPC_APPROVAL_REQUEST) cards.push(card.id);
      } }, hostSurfaces));
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.checkDetailed = () => ({ decision: "ask", reason: "parked probe", provenance: RULE_PROVENANCE });
      const execute = vi.fn(async () => "must-not-run");
      const registry = new ToolRegistry();
      registry.register(createDynamicTool({
        name: "parked_write", description: "parked_write", source: "builtin", category: "write", isReadOnly: () => false,
        jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: await execute(), isError: false }),
      }));
      const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined);
      const ids = ["parked-a", "parked-b"];
      const running = ids.map((id) => executor.executeAll([{ id, name: "parked_write", input: {} }], {
        sessionId: `session-${id}`, permissionContext: { trustOrigin: "llm-tool-arg" },
      }));
      await vi.waitFor(() => expect(cards).toHaveLength(2));
      const rows = () => logInfo.mock.calls.map(([fields]) => fields as Record<string, unknown>).filter((fields) =>
        fields?.event === "permission_decision" && fields.decision !== "ask",
      );
      // The timed-out quit hard-exits, so its boundary is the host exit; the failed cleanup returns after the last sink closes.
      let rowsAtExit: Array<Record<string, unknown>> = [];
      closeFileLogSink.mockImplementationOnce(() => { if (status === "failed") rowsAtExit = rows(); return calls.push("closeFileLogSink"); });
      hostExit.mockImplementationOnce(() => { rowsAtExit = rows(); calls.push("hostExit"); });
      const services = { ...makeServices(), approvalGate: gate };
      if (status === "failed") services.shutdown.mockRejectedValueOnce(new Error("Earlier shutdown stage failed"));
      getServices.mockReturnValue(services);
      const shutdown = await configuredShutdown();
      hardTimeoutFires = status === "timed-out";
      try {
        expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: status === "timed-out" })).toBe(status);
      } finally {
        hardTimeoutFires = false;
        hostExit.mockReset();
      }
      const boundary = status === "timed-out" ? "hostExit" : "closeFileLogSink";
      expect(calls.at(-1)).toBe(boundary);
      for (const id of ids) {
        expect(rowsAtExit.filter((row) => row.sessionId === `session-${id}`)).toEqual([
          expect.objectContaining({
            decision: "deny", trustOrigin: "unknown", terminalKind: "cancelled",
            correlationId: expect.stringMatching(/^[a-p]{32}$/),
          }),
        ]);
      }
      // The continuations resume after the real quit closed the sink: no effect and no further row.
      const results = (await Promise.all(running)).flat();
      expect(results.every((result) => result.is_error)).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(rows()).toEqual(rowsAtExit);
    } finally {
      await cleanupTmpDir(root);
    }
  });

  it("still cancels parked cards and closes the app log when the fallback seal throws", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    vi.doMock("../../tools/invocation-ledger.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../../tools/invocation-ledger.js")>(),
      sealToolInvocations: () => { throw new Error("seal failed"); },
    }));
    try {
      const shutdown = await configuredShutdown();
      hardTimeoutFires = true;
      expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("timed-out");
    } finally {
      hardTimeoutFires = false;
      vi.doUnmock("../../tools/invocation-ledger.js");
    }
    expect(calls).toEqual(expect.arrayContaining(["cancelApprovals", "cancelQuestions", "closeFileLogSink"]));
  });

  // Every quit path must reset the runtime first, once its confined children are down.
  it("resets the runtime after the child drain and before the host closes on a clean quit", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const shutdown = await configuredShutdown();
    shutdown.configureAppShutdownHost(createBootHostFixture({ exit: hostExit, close: async () => { calls.push("closeHost"); } }));
    expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("completed");
    expect(releaseSandboxForExit).toHaveBeenCalledOnce();
    expect(calls.indexOf("drainManagedChildren")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
    expect(calls.indexOf("forceKillTerminals")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
    expect(calls.indexOf("stopPluginRuntime")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
    expect(calls.indexOf("releaseOsSandbox")).toBeLessThan(calls.indexOf("closeHost"));
    expect(calls.at(-1)).toBe("closeFileLogSink");
    expect(logInfo).toHaveBeenCalledWith("shutdown cleanup completed");
    expect(logInfo).toHaveBeenCalledBefore(closeFileLogSink);
  });

  it("writes background dispositions after the transcript writers and native stop settle", async () => {
    const services = makeServices();
    const nativeStop = deferred<void>();
    stopAllContainedBackground.mockImplementationOnce(async () => {
      await nativeStop.promise;
      calls.push("nativeStopSettled");
    });
    getServices.mockReturnValue(services);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const stopping = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    try {
      await vi.waitFor(() => expect(services.shutdown).toHaveBeenCalledOnce());
      expect(services.finalizeBackgroundShellsForExit).not.toHaveBeenCalled();
    } finally {
      nativeStop.resolve(undefined);
      expect(await stopping).toBe("completed");
    }
    expect(services.finalizeBackgroundShellsForExit).toHaveBeenCalledOnce();
    expect(calls.indexOf("servicesShutdown")).toBeLessThan(calls.indexOf("persistBackgroundDispositions"));
    expect(calls.indexOf("nativeStopSettled")).toBeLessThan(calls.indexOf("persistBackgroundDispositions"));
  });

  it("reports a failed reset as a failed shutdown rather than a clean one", async () => {
    getServices.mockReturnValue(makeServices());
    // The production retry finds the runtime already inactive and does nothing.
    releaseSandboxForExit.mockRejectedValueOnce(Object.assign(new Error("Windows sandbox ACL release incomplete: grant revoke did not run"), { code: "acl_release_failed" }));
    vi.resetModules();
    const shutdown = await configuredShutdown();
    expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("failed");
    expect(logError).toHaveBeenCalledWith(expect.anything(), "%s: shutdown cleanup failed: %s", "before-quit", "Windows sandbox ACL release incomplete: grant revoke did not run");
  });

  it("still resets the runtime when an earlier stage fails, after the force-kill backstop", async () => {
    getServices.mockReturnValue(makeServices());
    stopDocumentEngineSessions.mockRejectedValueOnce(new Error("Earlier shutdown stage failed"));
    vi.resetModules();
    const shutdown = await configuredShutdown();
    expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("failed");
    expect(releaseSandboxForExit).toHaveBeenCalledOnce();
    expect(calls.indexOf("forceKillManagedChildren")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
  });

  it("still resets the runtime when the cleanup deadline passes, before the hard exit", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const shutdown = await configuredShutdown();
    hostExit.mockImplementation(() => { calls.push("hostExit"); });
    hardTimeoutFires = true;
    try {
      expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: true })).toBe("timed-out");
    } finally {
      hardTimeoutFires = false;
      hostExit.mockReset();
    }
    expect(releaseSandboxForExit).toHaveBeenCalledOnce();
    expect(calls.indexOf("forceKillManagedChildren")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
    expect(calls.indexOf("releaseOsSandbox")).toBeLessThan(calls.indexOf("hostExit"));
  });

  it("waits for the pending sandbox reset in the timeout fallback before the hard exit", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const sandbox = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    const relay = await import("../../permissions/egress-relay/relay.js");
    const resetting = deferred<void>();
    const finishReset = deferred<void>();
    const fallback = deferred<void>();
    const deadline = deferred<void>();
    const reset = vi.spyOn(relay, "stopEgressRelayService").mockImplementation(async () => {
      resetting.resolve();
      await finishReset.promise;
      calls.push("sandboxResetFinished");
    });
    releaseSandboxForExit.mockImplementationOnce(sandbox.resetOsSandbox).mockImplementationOnce(() => {
      fallback.resolve();
      return sandbox.releaseSandboxForExit();
    });
    hostExit.mockImplementation(() => { calls.push("hostExit"); });
    gracefulDeadline = deadline.promise;
    const stopping = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: true });
    try {
      await resetting.promise;
      deadline.resolve();
      await fallback.promise;
      await afterQueuedCallbacks();
      expect(hostExit).not.toHaveBeenCalled();
    } finally {
      finishReset.resolve();
      try {
        await stopping;
        expect(reset).toHaveBeenCalledOnce();
      } finally {
        gracefulDeadline = undefined;
        hostExit.mockReset();
        reset.mockRestore();
      }
    }
    expect(await stopping).toBe("timed-out");
    expect(calls.indexOf("forceKillManagedChildren")).toBeLessThan(calls.indexOf("closeFileLogSink"));
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ pendingToolInvocations: 0 }), "shutdown cleanup timed out",
    );
    expect(calls.slice(-3)).toEqual(["sandboxResetFinished", "closeFileLogSink", "hostExit"]);
    expect(releaseSandboxForExit).toHaveBeenCalledTimes(2);
  });

  it("does not hold a timed-out quit on a reset that never finishes", async () => {
    getServices.mockReturnValue(makeServices());
    releaseSandboxForExit.mockImplementation(() => new Promise<void>(() => {}));
    vi.resetModules();
    const shutdown = await configuredShutdown();
    vi.useFakeTimers();
    hardTimeoutFires = true;
    try {
      const outcome = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
      await vi.runAllTimersAsync();
      expect(await outcome).toBe("timed-out");
    } finally {
      hardTimeoutFires = false;
      vi.useRealTimers();
    }
    expect(logError).toHaveBeenCalledWith(expect.anything(), "shutdown: OS sandbox runtime reset did not finish before exit");
  });

  it("starts sandbox release immediately and aborts stalled helper retirement at the fallback deadline", async () => {
    getServices.mockReturnValue(makeServices());
    stopWindowsRuntimePathFacts.mockImplementationOnce(signal => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.resetModules();
    const shutdown = await configuredShutdown();
    vi.useFakeTimers();
    hardTimeoutFires = true;
    try {
      const outcome = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
      await vi.advanceTimersByTimeAsync(1_999);
      const signal = stopWindowsRuntimePathFacts.mock.lastCall?.[0];
      expect(releaseSandboxForExit).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(false);
      expect(logError).not.toHaveBeenCalledWith(expect.anything(), "shutdown: OS sandbox runtime reset did not finish before exit");
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await outcome).toBe("timed-out");
      expect(logError).toHaveBeenCalledWith(expect.anything(), "shutdown: OS sandbox runtime reset did not finish before exit");
    } finally {
      hardTimeoutFires = false;
      vi.useRealTimers();
    }
  });

  it.each(["completed", "timed-out"] as const)("resets the runtime of an interrupted bootstrap (%s cleanup)", async (status) => {
    getServices.mockReturnValue(undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    hardTimeoutFires = status === "timed-out";
    try {
      expect(await shutdown.runIncompleteBootShutdown(createBootHostFixture({ close: async () => { calls.push("closeHost"); } }))).toBe(status);
    } finally {
      hardTimeoutFires = false;
    }
    expect(releaseSandboxForExit).toHaveBeenCalledOnce();
    if (status === "completed") {
      expect(calls.indexOf("drainManagedChildren")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
      expect(calls.indexOf("releaseOsSandbox")).toBeLessThan(calls.indexOf("closeHost"));
    } else {
      expect(calls.indexOf("forceKillManagedChildren")).toBeLessThan(calls.indexOf("releaseOsSandbox"));
    }
  });
});

describe("runAppShutdownCleanup ordering (critic M1)", () => {
  it("starts the held launcher deadline at quit and waits for its verdict before draining children", async () => {
    getServices.mockReturnValue(makeServices());
    const shutdown = await configuredShutdown();
    const reported = vi.fn();
    vi.useFakeTimers();
    stopAllHeldShells.mockImplementationOnce(() => new Promise<void>((resolve) => {
      setTimeout(() => { reported("cwd-pin-unconfirmed"); resolve(); }, TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
    }));
    const quitting = shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    try {
      expect(stopAllHeldShells).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs - 1);
      expect(forceKillAndDrainManagedChildProcesses).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reported).toHaveBeenCalledWith("cwd-pin-unconfirmed");
      await expect(quitting).resolves.toBe("completed");
      expect(forceKillAndDrainManagedChildProcesses).toHaveBeenCalledOnce();
    } finally {
      await vi.runAllTimersAsync();
      await quitting;
      stopAllHeldShells.mockReset();
      vi.useRealTimers();
    }
  });

  it.each(["normal", "incomplete", "stalled"] as const)("settles admitted index work before retiring its owner (%s)", async mode => {
    getServices.mockReturnValue(mode === "incomplete" ? undefined : makeServices());
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const windows = await import("../windows-paths/query-core.js");
    const index = await import("../../memory/session-index-queue.js");
    const core = new windows.WindowsQueryCore("unused", "");
    const active = vi.spyOn(core, "ownsProfile", "get").mockReturnValue(true);
    const retire = vi.spyOn(core, "shutdown").mockImplementation(async () => { calls.push("ownerClosed"); });
    const selected = vi.spyOn(windows, "windowsQueryCore").mockReturnValue(core);
    const admitted = deferred<void>();
    const settling = deferred<void>();
    const snapshot = vi.spyOn(index, "activeIndexPublication").mockImplementation(() => {
      settling.resolve();
      return admitted.promise;
    });
    if (mode === "stalled") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = mode === "incomplete"
      ? shutdown.runIncompleteBootShutdown()
      : shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    try {
      await settling.promise;
      await afterQueuedCallbacks();
      expect(retire).not.toHaveBeenCalled();
      if (mode === "stalled") {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(logWarn).toHaveBeenCalledWith("shutdown: session index still pending at owner retirement");
      } else {
        admitted.resolve();
      }
      await expect(stopping).resolves.toBe("completed");
      expect(retire).toHaveBeenCalledOnce();
      expect(calls.indexOf("ownerClosed")).toBeLessThan(calls.indexOf("closeFileLogSink"));
    } finally {
      admitted.resolve();
      if (mode === "stalled") vi.useRealTimers();
      await stopping;
      snapshot.mockRestore();
      selected.mockRestore();
      retire.mockRestore();
      active.mockRestore();
    }
  });

  it.each(["normal", "incomplete"] as const)("waits for marketplace construction and close during %s shutdown", async (mode) => {
    getServices.mockReturnValue(mode === "normal" ? makeServices() : undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const { registerGitMarketplaceHandlers } = await import("../../ipc/domains/git-marketplace.js");
    const building = deferred<void>();
    const finishBuild = deferred<void>();
    const closing = deferred<void>();
    const finishClose = deferred<void>();
    const close = vi.fn(async () => {
      closing.resolve();
      await finishClose.promise;
      calls.push("marketplaceClosed");
    });
    const build = vi.fn(async () => {
      building.resolve();
      await finishBuild.promise;
      return { service: {} as never, close };
    });
    const lifetime = new AbortController();
    const registration = registerGitMarketplaceHandlers({} as never, async () => null, build, undefined, undefined, lifetime);
    const request = registration.getService();
    const observed = request.catch(() => undefined);
    await building.promise;
    shutdown.runShutdownHooks();
    const stopping = mode === "normal"
      ? shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
      : shutdown.runIncompleteBootShutdown();
    try {
      await afterQueuedCallbacks();
      expect(calls).not.toContain("drainManagedChildren");
      finishBuild.resolve();
      await closing.promise;
      await afterQueuedCallbacks();
      expect(calls).not.toContain("drainManagedChildren");
      await expect(request).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      finishBuild.resolve();
      finishClose.resolve();
      await Promise.all([observed, stopping]);
    }
    expect(await stopping).toBe("completed");
    expect(close).toHaveBeenCalledTimes(1);
    expect(calls.indexOf("marketplaceClosed")).toBeLessThan(calls.indexOf("drainManagedChildren"));
    await expect(registration.getService()).rejects.toMatchObject({ name: "AbortError" });
    expect(build).toHaveBeenCalledTimes(1);
  });

  it.each(["normal", "incomplete"] as const)("waits for marketplace cleanup before the %s child drain", async (mode) => {
    getServices.mockReturnValue(mode === "normal" ? makeServices() : undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const entered = deferred<void>();
    const release = deferred<void>();
    const close = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      calls.push("marketplaceClosed");
    });
    shutdown.registerMarketplaceShutdown(close);
    shutdown.runShutdownHooks();
    const stopping = mode === "normal"
      ? shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
      : shutdown.runIncompleteBootShutdown();
    try {
      await entered.promise;
      await afterQueuedCallbacks();
      expect(calls).not.toContain("drainManagedChildren");
    } finally {
      release.resolve();
      await stopping;
    }
    expect(await stopping).toBe("completed");
    expect(close).toHaveBeenCalledTimes(1);
    expect(calls.indexOf("marketplaceClosed")).toBeLessThan(calls.indexOf("drainManagedChildren"));
  });

  it.each(["normal", "incomplete"] as const)("retries retained native cleanup before the %s generic child drain", async (mode) => {
    const services = makeServices();
    getServices.mockReturnValue(mode === "normal" ? services : undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const { registerMxcHolderLifetime } = await import("../../permissions/mxc-holder-lifetime.js");
    const cleanup = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Native cleanup initially unverified"))
      .mockImplementation(async () => {
        calls.push("nativeHolderCleanup");
        expect(() => registerMxcHolderLifetime("late-holder", async () => {})).toThrow("admission is closed");
      });
    await expect(registerMxcHolderLifetime("retained-holder", cleanup).release()).rejects.toThrow("initially unverified");
    const outcome = mode === "normal"
      ? await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
      : await shutdown.runIncompleteBootShutdown();
    expect(outcome).toBe("completed");
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(calls.indexOf("nativeHolderCleanup")).toBeLessThan(calls.indexOf("drainManagedChildren"));
  });

  it("hands a timed-out holder to the Quit backstop without a retirement retry", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const { registerMxcHolderLifetime } = await import("../../permissions/mxc-holder-lifetime.js");
    const timeout = new Error("Extension supervisor cleanup deadline exceeded");
    const cleanup = vi.fn((retryDisposal: boolean) => retryDisposal
      ? new Promise<never>(() => {})
      : Promise.reject(timeout));
    const holder = registerMxcHolderLifetime("timed-out extension", cleanup);
    await expect(holder.release()).rejects.toBe(timeout);

    await expect(shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).resolves.toBe("failed");
    expect(cleanup.mock.calls).toEqual([[false], [false]]);
    expect(calls).toContain("forceKillManagedChildren");
  });

  it("attempts native holder cleanup after an earlier stage fails and before the force-kill backstop", async () => {
    getServices.mockReturnValue(makeServices());
    stopDocumentEngineSessions.mockRejectedValueOnce(new Error("Earlier shutdown stage failed"));
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const { registerMxcHolderLifetime } = await import("../../permissions/mxc-holder-lifetime.js");
    registerMxcHolderLifetime("retained-holder", async () => { calls.push("nativeHolderCleanup"); });
    expect(await shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).toBe("failed");
    expect(calls.indexOf("nativeHolderCleanup")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("nativeHolderCleanup")).toBeLessThan(calls.indexOf("forceKillManagedChildren"));
  });

  it("drains partial bootstrap callbacks and children without published AppServices", async () => {
    getServices.mockReturnValue(undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    shutdown.registerBootPluginShutdown({
      closeAdmission: () => { calls.push("partialPluginAdmissionClosed"); },
      stopRuntime: async () => { calls.push("partialPluginRuntimeStop"); },
    });
    shutdown.registerShutdownHook("partial-watcher", () => { calls.push("partialWatcher"); });
    const host = createBootHostFixture({ close: async () => { calls.push("closeHost"); } });
    expect(await shutdown.runIncompleteBootShutdown(host)).toBe("completed");
    expect(calls).toEqual([
      "partialWatcher", "partialPluginAdmissionClosed", "partialPluginRuntimeStop", "stopDocumentEngines", "stopSubscriptionRuntimes",
      "forceKillTerminals", "drainManagedChildren", "releaseOsSandbox", "closeHost", "closeFileLogSink",
    ]);
    expect(sealManagedChildProcessAdmission).toHaveBeenCalledWith("host bootstrap interrupted or failed");
    shutdown.registerShutdownHook("late-watcher", () => { calls.push("lateWatcher"); });
    expect(calls.at(-1)).toBe("lateWatcher");
  });

  it("disconnects MCP before it stops the plugin runtime of an interrupted bootstrap, as the normal shutdown does", async () => {
    getServices.mockReturnValue(undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const signals: AbortSignal[] = [];
    shutdown.registerBootPluginShutdown({
      closeAdmission: () => { calls.push("partialPluginAdmissionClosed"); },
      stopRuntime: async (signal: AbortSignal) => { signals.push(signal); calls.push("partialPluginRuntimeStop"); },
    });
    shutdown.registerBootMcpDisconnect(async () => { calls.push("partialMcpDisconnect"); });
    expect(await shutdown.runIncompleteBootShutdown()).toBe("completed");
    // Admission closes first, so no post-commit MCP publication opens once MCP is gone.
    expect(calls.slice(0, 3)).toEqual([
      "partialPluginAdmissionClosed", "partialMcpDisconnect", "partialPluginRuntimeStop",
    ]);
    // The runtime still stops within the cleanup deadline.
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("force-kills managed children when partial bootstrap cleanup exceeds its deadline", async () => {
    getServices.mockReturnValue(undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    hardTimeoutFires = true;
    try {
      expect(await shutdown.runIncompleteBootShutdown()).toBe("timed-out");
      expect(forceKillManagedChildProcesses).toHaveBeenCalledWith("host bootstrap interrupted or failed");
      expect(forceKillAllTerminalsForShutdown).toHaveBeenCalled();
      expect(calls.at(-1)).toBe("closeFileLogSink");
    } finally {
      hardTimeoutFires = false;
    }
  });

  it("attempts independent partial cleanup stages after a plugin shutdown rejection", async () => {
    getServices.mockReturnValue(undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    shutdown.registerBootPluginShutdown({
      closeAdmission: () => undefined,
      stopRuntime: async () => { throw new Error("plugin stop failed"); },
    });
    const close = vi.fn(async () => {});
    expect(await shutdown.runIncompleteBootShutdown(createBootHostFixture({ close }))).toBe("failed");
    expect(stopSubscriptionRuntimes).toHaveBeenCalledOnce();
    expect(forceKillAllTerminalsForShutdown).toHaveBeenCalled();
    expect(forceKillAndDrainManagedChildProcesses).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(calls.at(-1)).toBe("closeFileLogSink");
  });

  it("exits a timed-out cleanup with the code a headless run already chose", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();
    const previous = process.exitCode;
    process.exitCode = 2;
    hardTimeoutFires = true;
    try {
      const outcome = await runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: true });
      expect(outcome).toBe("timed-out");
      expect(hostExit).toHaveBeenCalledWith(2);
    } finally {
      process.exitCode = previous;
      hardTimeoutFires = false;
    }
  });

  it("waits for pending tab binding writes before disposing services", async () => {
    const services = makeServices();
    getServices.mockReturnValue(services);
    vi.resetModules();
    const { runAppShutdownCleanup, registerTransportShutdown } = await configuredShutdown();
    registerTransportShutdown({
      stopLocalApiServer, stopTailnetObserverServer, stopTelegramBridgeServer, stopRemoteA2AReceiverServer,
    });
    const { browserTabRegistry } = await import("../browser/browser-tab-registry.js");
    let finishWrite!: () => void;
    browserTabRegistry.trackBindingWrite(new Promise<void>((resolve) => { finishWrite = resolve; }));
    const flush = vi.spyOn(browserTabRegistry, "flushBindingWrites");
    const cleanup = runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    try {
      await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
      expect(services.shutdown).not.toHaveBeenCalled();
      expect(stopLocalApiServer).not.toHaveBeenCalled();
    } finally {
      finishWrite();
      await cleanup;
      flush.mockRestore();
    }
    expect(services.shutdown).toHaveBeenCalledOnce();
  });

  it.each(["normal", "incomplete"] as const)("awaits document engine cleanup before the %s child drain", async (mode) => {
    const services = makeServices();
    getServices.mockReturnValue(mode === "normal" ? services : undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    const stopped = deferred<void>();
    stopDocumentEngineSessions.mockImplementationOnce(() => {
      calls.push("stopDocumentEngines");
      return stopped.promise;
    });
    const cleanup = mode === "normal"
      ? shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
      : shutdown.runIncompleteBootShutdown();
    try {
      await vi.waitFor(() => expect(stopDocumentEngineSessions).toHaveBeenCalledOnce());
      expect(forceKillAndDrainManagedChildProcesses).not.toHaveBeenCalled();
      expect(services.shutdown).not.toHaveBeenCalled();
    } finally {
      stopped.resolve();
      await cleanup;
    }
    await expect(cleanup).resolves.toBe("completed");
    expect(calls.indexOf("stopDocumentEngines")).toBeLessThan(calls.indexOf("drainManagedChildren"));
    expect(forceKillAndDrainManagedChildProcesses).toHaveBeenCalledOnce();
    if (mode === "normal") expect(calls.indexOf("stopDocumentEngines")).toBeLessThan(calls.indexOf("servicesShutdown"));
  });

  it.each(["normal", "incomplete"] as const)("reports a document engine cleanup failure during %s shutdown", async (mode) => {
    const services = makeServices();
    getServices.mockReturnValue(mode === "normal" ? services : undefined);
    vi.resetModules();
    const shutdown = await configuredShutdown();
    stopDocumentEngineSessions.mockRejectedValueOnce(new Error("Document engine cleanup failed"));
    const cleanup = mode === "normal"
      ? shutdown.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
      : shutdown.runIncompleteBootShutdown();
    await expect(cleanup).resolves.toBe("failed");
    expect(stopDocumentEngineSessions).toHaveBeenCalledOnce();
    expect(forceKillManagedChildProcesses).toHaveBeenCalledOnce();
    expect(calls.at(-1)).toBe("closeFileLogSink");
    if (mode === "normal") {
      expect(services.shutdown).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith({ killedChildCount: 1 }, "%s: shutdown cleanup failed: %s",
        "before-quit", "Document engine cleanup failed");
    } else {
      expect(forceKillAndDrainManagedChildProcesses).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith({ status: "failed" }, "incomplete host bootstrap cleanup did not complete");
    }
  });

  it("settles active turns before waiting for document unload and service teardown", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const runtime = await configuredShutdown();
    const { registerRunningTurn } = await import("../../engine/turn/turn-journal.js");
    const unloaded = deferred<void>();
    const closeDocuments = vi.fn(async (_signal: AbortSignal) => { calls.push("closeDocuments"); await unloaded.promise; });
    runtime.configureAppShutdownHost(createBootHostFixture({
      exit: hostExit,
      desktop: createDesktopHostFixture({ beforeShutdown: unregisterAllGlobalShortcuts, closeDocuments }),
    }));
    const running = registerRunningTurn(() => { calls.push("interruptRunningTurn"); running.settle(); });
    try {
      const cleanup = runtime.runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
      await vi.waitFor(() => expect(closeDocuments).toHaveBeenCalledOnce());
      expect(calls.indexOf("unregister")).toBeLessThan(calls.indexOf("interruptRunningTurn"));
      expect(calls.indexOf("interruptRunningTurn")).toBeLessThan(calls.indexOf("closeDocuments"));
      expect(stopDocumentEngineSessions).not.toHaveBeenCalled();
      unloaded.resolve();
      expect(await cleanup).toBe("completed");
      expect(calls.indexOf("closeDocuments")).toBeLessThan(calls.indexOf("servicesShutdown"));
      // An editor that closes may still have saved a file.
      expect(calls.indexOf("closeDocuments")).toBeLessThan(calls.indexOf("saveFinishedCheckpointSteps"));
    } finally { running.settle(); unloaded.resolve(); }
  });

  it("closes the file log sink LAST, after unregister runs FIRST", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();
    const outcome = await runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    expect(outcome).toBe("completed");
    expect(sealManagedChildProcessAdmission).toHaveBeenCalledWith("before-quit");
    expect(calls[0]).toBe("unregister");
    expect(calls.at(-1)).toBe("closeFileLogSink");
    expect(calls.indexOf("unregister")).toBeLessThan(calls.indexOf("closeFileLogSink"));
  });

  it("starts the shared control deadline before local API retirement and reports an unconfirmed exit", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup, registerTransportShutdown } = await configuredShutdown();
    const runtime = await import("../session-runtime.js");
    const { SessionCore } = await import("../session-core.js");
    const core = new SessionCore(process.execPath, () => { throw new Error("Unexpected spawn"); }, 10_000);
    const begin = vi.spyOn(core, "beginShutdown");
    const retire = vi.spyOn(core, "shutdown").mockRejectedValue(new Error("Core lost during shutdown"));
    const selected = vi.spyOn(runtime, "sessionCore").mockReturnValue(core);
    registerTransportShutdown({
      stopLocalApiServer, stopTailnetObserverServer, stopTelegramBridgeServer, stopRemoteA2AReceiverServer,
    });
    try {
      await expect(runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })).resolves.toBe("failed");
      expect(begin).toHaveBeenCalledBefore(stopLocalApiServer);
      expect(stopLocalApiServer).toHaveBeenCalledBefore(retire);
      expect(retire).toHaveBeenCalledOnce();
      expect(logInfo).not.toHaveBeenCalledWith("shutdown cleanup completed");
    } finally {
      selected.mockRestore();
    }
  });

  it("keeps subscription runtimes live through shutdown callbacks, then stops them at the service boundary", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup, registerTransportShutdown } = await configuredShutdown();
    registerTransportShutdown({
      stopLocalApiServer, stopTailnetObserverServer, stopTelegramBridgeServer, stopRemoteA2AReceiverServer,
    });
    await runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    expect(calls.indexOf("stopDocumentEngines")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("stopDocumentEngines")).toBeLessThan(calls.indexOf("stopLocalApi"));
    expect(calls.indexOf("stopDocumentEngines")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("stopDocumentEngines")).toBeLessThan(calls.indexOf("drainManagedChildren"));
    expect(calls.indexOf("stopLocalApi")).toBeLessThan(calls.indexOf("stopRemoteReceiver"));
    expect(calls.indexOf("stopLocalApi")).toBeLessThan(calls.indexOf("stopTailnetObserver"));
    expect(calls.indexOf("stopTailnetObserver")).toBeLessThan(calls.indexOf("stopTelegramBridge"));
    expect(calls.indexOf("stopTelegramBridge")).toBeLessThan(calls.indexOf("stopRemoteReceiver"));
    expect(calls.indexOf("stopTailnetObserver")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("stopTelegramBridge")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("stopRemoteReceiver")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("shutdownRoutines")).toBeLessThan(calls.indexOf("stopSubscriptionRuntimes"));
    expect(calls.indexOf("stopSubscriptionRuntimes")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("servicesShutdown")).toBeLessThan(calls.indexOf("disposeBrokerShells"));
    expect(calls.indexOf("disposeBrokerShells")).toBeLessThan(calls.indexOf("waitBrokerCleanup"));
    expect(calls.indexOf("waitBrokerCleanup")).toBeLessThan(calls.indexOf("forceKillTerminals"));
    expect(calls.indexOf("servicesShutdown")).toBeLessThan(calls.indexOf("forceKillTerminals"));
    expect(calls.indexOf("forceKillTerminals")).toBeLessThan(calls.indexOf("stopPluginRuntime"));
    expect(calls.indexOf("stopPluginRuntime")).toBeLessThan(calls.indexOf("drainManagedChildren"));
    expect(forceKillAndDrainManagedChildProcesses)
      .toHaveBeenCalledWith("before-quit graceful shutdown");
    expect(calls.indexOf("stopRemoteReceiver")).toBeLessThan(calls.indexOf("stopSubscriptionRuntimes"));
  });

  it("closes plugin admission before services shut down and disconnect MCP, and stops the runtime later", async () => {
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();
    await runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false });
    // Plugin shutdown handlers and shutdown routines may still call plugins.
    expect(calls.indexOf("shutdownRoutines")).toBeLessThan(calls.indexOf("closePluginAdmission"));
    expect(calls.indexOf("closePluginAdmission")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("closePluginAdmission")).toBeLessThan(calls.indexOf("servicesShutdown"));
    expect(calls.indexOf("servicesShutdown")).toBeLessThan(calls.indexOf("stopPluginRuntime"));
  });

  it("waits for proven broker cleanup after service shutdown", async () => {
    brokerCleanupReports = [{
      state: "complete",
      outcomes: [{ requiresExternalRelease: false }],
    }];
    getServices.mockReturnValue(makeServices());
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();

    await expect(runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false }))
      .resolves.toBe("completed");

    expect(calls.indexOf("servicesShutdown")).toBeLessThan(calls.indexOf("disposeBrokerShells"));
    expect(calls.indexOf("disposeBrokerShells")).toBeLessThan(calls.indexOf("waitBrokerCleanup"));
    expect(calls.indexOf("waitBrokerCleanup")).toBeLessThan(calls.indexOf("stopPluginRuntime"));
    expect(brokerShutdownSignal).toBeInstanceOf(AbortSignal);
  });

  it("fails shutdown when broker cleanup still requires external release", async () => {
    brokerCleanupReports = [{
      state: "cleanup-unproven",
      outcomes: [{ requiresExternalRelease: true }],
    }];
    const services = makeServices();
    getServices.mockReturnValue(services);
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();

    await expect(runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false }))
      .resolves.toBe("failed");

    expect(services.shutdown).toHaveBeenCalledOnce();
    expect(waitForAllBrokerCleanup).toHaveBeenCalledOnce();
    expect(services.pluginRuntime.stopAll).not.toHaveBeenCalled();
    expect(forceKillManagedChildProcesses)
      .toHaveBeenCalledWith("before-quit cleanup failed");
    expect(logError).toHaveBeenCalledWith(
      { killedChildCount: 1 },
      "%s: shutdown cleanup failed: %s",
      "before-quit",
      "workload-broker:shutdown-cleanup-unproven:1",
    );
  });



  it("stops subscription runtimes after a routine failure and then uses the managed-child backstop", async () => {
    const services = makeServices();
    runShutdownRoutines.mockImplementationOnce(async () => {
      calls.push("shutdownRoutines-throw");
      throw new Error("routine root failure");
    });
    getServices.mockReturnValue(services);
    vi.resetModules();
    const { runAppShutdownCleanup } = await configuredShutdown();

    await expect(runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false }))
      .resolves.toBe("failed");

    expect(calls.indexOf("shutdownRoutines-throw"))
      .toBeLessThan(calls.indexOf("stopSubscriptionRuntimes"));
    expect(calls.indexOf("stopSubscriptionRuntimes"))
      .toBeLessThan(calls.indexOf("forceKillManagedChildren"));
    expect(services.shutdown).not.toHaveBeenCalled();
    expect(forceKillManagedChildProcesses).toHaveBeenCalledWith("before-quit cleanup failed");
    expect(logError).toHaveBeenCalledWith(
      { killedChildCount: 1 },
      "%s: shutdown cleanup failed: %s",
      "before-quit",
      "routine root failure",
    );
  });
});

// Share one before-quit listener through shutdown hooks instead of raising the listener ceiling.
describe("shutdown hooks", () => {
  it("runs every hook once, in registration order", async () => {
    vi.resetModules();
    const { registerShutdownHook, runShutdownHooks } = await configuredShutdown();
    const ran: string[] = [];
    registerShutdownHook("first", () => ran.push("first"));
    registerShutdownHook("second", () => ran.push("second"));

    runShutdownHooks();
    runShutdownHooks();

    expect(ran).toEqual(["first", "second"]);
  });

  it("runs a hook registered after the drain immediately, and only once", async () => {
    // Run hooks registered after the drain immediately; a deferred quit does not guarantee another drain.
    vi.resetModules();
    const { registerShutdownHook, runShutdownHooks } = await configuredShutdown();
    runShutdownHooks();

    const late = vi.fn();
    registerShutdownHook("registered-after-drain", late);
    expect(late).toHaveBeenCalledTimes(1);

    runShutdownHooks();
    expect(late).toHaveBeenCalledTimes(1);

    // Same containment as the drain: a late hook that throws must not surface in the middle of the boot step that registered it.
    expect(() =>
      registerShutdownHook("late-and-throws", () => {
        throw new Error("timer already gone");
      }),
    ).not.toThrow();
    expect(logWarn).toHaveBeenCalledWith(
      "shutdown hook failed (%s): %s",
      "late-and-throws",
      "timer already gone",
    );
  });

  it("ends idle browser code standbys at quit and starts none after it", async () => {
    vi.resetModules();
    const { runShutdownHooks } = await configuredShutdown();
    const standbys = await import("../browser/browser-code-standby.js");
    const release = vi.fn();
    standbys.putBrowserCodeStandby("session-1", { release });
    const run = standbys.beginBrowserCodeStandbyRun("session-2");
    expect(standbys.browserCodeStandbyRunMayArm(run)).toBe(true);

    runShutdownHooks();

    expect(release).toHaveBeenCalledTimes(1);
    expect(standbys.hasBrowserCodeStandby("session-1")).toBe(false);
    expect(standbys.browserCodeStandbyRunMayArm(run)).toBe(false);
  });

  it("ends the packet watch of a container start check at quit", async () => {
    vi.resetModules();
    const { runShutdownHooks } = await configuredShutdown();
    const { checkBootStart } = await import("../../permissions/mxc-start-watch.js");
    let signal: AbortSignal | undefined;
    await checkBootStart(async (early) => {
      signal = early.signal;
      return { state: "available", windowsBuild: null };
    });
    expect(signal?.aborted).toBe(false);

    runShutdownHooks();

    expect(signal?.aborted).toBe(true);
  });

  it("contains a throwing hook so the ones after it still run", async () => {
    vi.resetModules();
    const { registerShutdownHook, runShutdownHooks } = await configuredShutdown();
    const ran: string[] = [];
    registerShutdownHook("throws", () => {
      throw new Error("timer already gone");
    });
    registerShutdownHook("after", () => ran.push("after"));

    runShutdownHooks();

    expect(ran).toEqual(["after"]);
    expect(logWarn).toHaveBeenCalledWith(
      "shutdown hook failed (%s): %s",
      "throws",
      "timer already gone",
    );
  });
});

// Inspect source because registrations span boot paths that cannot all run in one test.
describe("before-quit listener inventory", () => {
  // One entry per file allowed to register an Electron `before-quit` listener, with the reason it cannot be a shutdown hook instead.
  const ALLOWED_LISTENER_FILES: ReadonlyMap<string, string> = new Map([
    [
      "src/main.ts",
      "the quit orchestrator: runs the hooks, then defers the quit for the ordered cleanup",
    ],
    [
      "src/boot/desktop-host-runtime.ts",
      "defers the quit to await plugin shutdown handlers during the boot window, before AppServices is published",
    ],
  ]);

  function collectSourceFiles(dir: string, out: string[]): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "__mocks__") continue;
        collectSourceFiles(full, out);
      } else if (/\.tsx?$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  }

  it("is exactly the two listeners the host documents", () => {
    const srcRoot = resolve(process.cwd(), "src");
    const registration =
      /\bapp\s*\.\s*(?:on|once|addListener|prependListener|prependOnceListener)\s*\(\s*"before-quit"/u;
    const found = collectSourceFiles(srcRoot, [])
      .filter((file) => registration.test(readFileSync(file, "utf-8")))
      .map((file) => relative(process.cwd(), file).split(sep).join("/"))
      .sort();

    const allowed = [...ALLOWED_LISTENER_FILES.keys()].sort();
    const why = [...ALLOWED_LISTENER_FILES]
      .map(([file, reason]) => `  ${file} — ${reason}`)
      .join("\n");
    expect(
      found,
      [
        "The set of files registering an Electron `before-quit` listener changed.",
        "Allow-list (src/main/__tests__/app-shutdown-order.test.ts, ALLOWED_LISTENER_FILES):",
        why,
        "A new listener needs an entry here only when its teardown CANNOT be a",
        "shutdown hook — it has to call event.preventDefault(), or its position",
        "relative to another teardown step matters. Everything else belongs in",
        "registerShutdownHook() (src/main/app-shutdown.ts), which shares the one",
        "listener main.ts owns and keeps the App emitter under Node's ceiling.",
      ].join("\n"),
    ).toEqual(allowed);
  });
});
