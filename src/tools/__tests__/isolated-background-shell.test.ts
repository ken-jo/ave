import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { createEgressAskCallback } from "../../__tests__/support/egress-permission.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { runAdmittedAgentWork } from "../../__tests__/support/agent-observation-admission.js";
import { ConversationShellRouteStore } from "../../permissions/conversation-shell-route-store.js";
import { ConversationShellRouteChangedError } from "../../permissions/host-shell-execution-plan-issuance.js";
import * as chatOrigin from "../../shared/chat-origin.js";
import { __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  setActiveSandboxCapability, setContainerShellSubstrate, setShellSandboxRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { egressInvocationAbortSignal, egressInvocationOwner } from "../../permissions/egress-invocations.js";
import { EgressGrantStore } from "../../permissions/egress-grants.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import type { LinuxContainerShellExit } from "../../sandbox/linux-container-shell.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { t } from "../../i18n/index.js";
import { MxcRuntimeRootError, MxcRuntimeRootRemovedError, MxcRuntimeRootUnsupportedFilesystemError } from "../../permissions/mxc-runtime-root.js";
import { setAgentTerminalObservationSink } from "../agent-terminal-observation.js";
import { prepareMxcPosixShellLaunch } from "../mxc-posix-shell-launch.js";
import { preparedShellCommand } from "../prepared-shell-invocation.js";
import { backgroundShellManager, BashToolInputSchema, controlShellTask, endShellSession, listShellTasks, spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

const preparedAvailability = vi.hoisted(() => ({ current: true }));
const waiting = vi.hoisted(() => ({ reserved: undefined as unknown }));

vi.mock("../mxc-posix-shell-launch.js", () => ({ prepareMxcPosixShellLaunch: vi.fn() }));
vi.mock("../prepared-shell-invocation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../prepared-shell-invocation.js")>();
  return {
    ...actual,
    preparedWaitingShell: () => waiting.reserved,
    assertPreparedShellAvailable(handle: Parameters<typeof actual.assertPreparedShellAvailable>[0]) {
      actual.assertPreparedShellAvailable(handle);
      if (!preparedAvailability.current) throw new Error("The selected Bash interpreter changed before launch");
    },
  };
});
withSourceHostResources();

const owner = { sessionId: "6e32bdf1-085f-4cea-8f3a-947755d5d237", turnId: "background-turn", toolUseId: "background-invocation" };
const route = { kind: "contained", backend: "seatbelt" } as const;

afterEach(() => {
  setAgentTerminalObservationSink(undefined);
  backgroundShellManager._resetForTest();
  __resetActiveSandboxCapabilityForTest();
  __resetContainerShellSubstrateForTest();
  __resetSandboxRequestedAtBootForTest();
  preparedAvailability.current = true;
  waiting.reserved = undefined;
  vi.clearAllMocks();
});

type AvailabilityFlipStep = "directory-hold" | "launch-preparation" | "authority-refresh";
type PosixReleaseBoundary = "grant" | "environment";

function fixture(
  release?: () => void,
  changedAtRelease?: PosixReleaseBoundary,
  availabilityFlipAt?: AvailabilityFlipStep,
  availabilityReleaseBoundary?: PosixReleaseBoundary,
) {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error("Expected POSIX shell platform");
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({ kind: "os-sandbox", platform, confidence: "verified", reason: "test container",
    confines: { filesystem: true, process: true, network: true } });
  setContainerShellSubstrate(platform, { state: "available" });
  const routes = new ConversationShellRouteStore();
  const selection = routes.select(owner.sessionId, () => routes.get(owner.sessionId));
  const plan = getHostShellExecutionPlan("default", "shell", { conversationRoute: selection });
  const cwd = process.cwd();
  const command = "printf ready";
  const prepared = prepareSandboxFixture(command, cwd);
  const home = preparedShellCommand(prepared).homePath;
  if (!home) throw new Error("Sandbox fixture has no owned HOME");
  const ready = deferred<boolean>();
  const completion = deferred<{ code: number; cancelled: boolean; timedOut: boolean; cleanupUnverified: boolean; rejected: boolean;
    environmentReleaseFailure?: { error: unknown } }>();
  const out = new PassThrough();
  const child = Object.assign(new ChildProcess(), { pid: MADE_UP_PID, stdout: out, stderr: new PassThrough() });
  const started = deferred<void>();
  const stop = vi.fn();
  const finish = vi.fn();
  const markBackground = vi.fn();
  const releaseWorkload = vi.fn(() => true);
  const output = vi.fn();
  setAgentTerminalObservationSink({
    start: () => ({
      signal: new AbortController().signal, bindEgress: vi.fn(), releaseHeldOutput: vi.fn(), revoke: vi.fn(),
      write: output, finish, markBackground,
    }),
    egress: vi.fn(), releaseSessions: vi.fn(),
  });
  if (availabilityFlipAt === "authority-refresh") {
    const refresh = chatOrigin.refreshRemoteControllerBoundToSession;
    vi.spyOn(chatOrigin, "refreshRemoteControllerBoundToSession").mockImplementationOnce(async (...args) => {
      const current = await refresh(...args);
      preparedAvailability.current = false;
      return current;
    });
  }
  vi.mocked(prepareMxcPosixShellLaunch).mockImplementation(async (_input, lifecycle) => {
    if (availabilityFlipAt === "launch-preparation") preparedAvailability.current = false;
    lifecycle.onRevoke(stop);
    if (release) lifecycle.defer(release);
    const releaseBoundary = changedAtRelease ?? availabilityReleaseBoundary;
    return {
      fromWaiting: false, waits: undefined,
      proxyPort: 43115, unheldRules: [], narrowedWriteRoots: [], carvedReadLimitedAt: undefined, heldFolders: [], holdsHostGit: false,
      retryStop: async () => false,
      spendsPermitAtGrant: releaseBoundary === "grant", checkBackend: () => {},
      start: (_label, authorize, authorizeEnvironmentRelease) => {
        lifecycle.jobStarted(completion.promise);
        const releaseEnvironment = () => {
          try { return authorizeEnvironmentRelease() && releaseWorkload(); }
          catch { return false; }
        };
        if (releaseBoundary !== undefined) {
          if (changedAtRelease !== undefined) routes.set(owner.sessionId, "host");
          const released = releaseBoundary === "grant" ? authorize(releaseWorkload) : releaseEnvironment();
          void Promise.resolve(released).then((allowed) => {
            ready.resolve(allowed);
            completion.resolve({ code: allowed ? 0 : -1, cancelled: false, timedOut: false, cleanupUnverified: false, rejected: !allowed });
          }, () => {
            ready.resolve(false);
            completion.resolve({ code: -1, cancelled: false, timedOut: false, cleanupUnverified: false, rejected: true });
          });
        } else releaseEnvironment();
        started.resolve();
        return {
          child: child as ReturnType<Awaited<ReturnType<typeof prepareMxcPosixShellLaunch>>["start"]>["child"],
          readiness: ready.promise,
          completion: completion.promise.then<LinuxContainerShellExit>((exit) => ({ ...exit, runFailed: false, environmentFailed: false })),
        };
      },
    };
  });
  const controller = new AbortController();
  const start = (startInBackground: boolean, headless = false, seconds?: number) => {
    const parsed = BashToolInputSchema.parse({ command, run_in_background: startInBackground,
      ...(seconds === undefined ? {} : { timeoutSeconds: seconds }) });
    const running = runAdmittedAgentWork({ ...owner, commandRoute: route }, () =>
      runWithEffectGateContext({ headless, sessionId: owner.sessionId, toolName: "bash" }, () =>
        spawnWithSandbox(parsed.command, cwd, [cwd], parsed.timeoutSeconds, prepared, undefined, undefined, controller.signal, undefined,
          undefined, owner.sessionId, undefined, plan, { start: startInBackground, headless })));
    if (availabilityFlipAt === "directory-hold") preparedAvailability.current = false;
    return running;
  };
  return { home, out, ready, completion, started, stop, finish, markBackground, output, controller, releaseWorkload, start };
}

describe.skipIf(process.platform === "win32")("isolated background Bash", () => {
  it.each([
    ["directory-hold", "environment"],
    ["launch-preparation", "environment"],
    ["authority-refresh", "environment"],
    ["directory-hold", "grant"],
    ["launch-preparation", "grant"],
    ["authority-refresh", "grant"],
  ] as const)("refuses stale prepared Bash after %s at the %s release without starting the workload", async (step, boundary) => {
    const run = fixture(undefined, undefined, step, boundary);
    const result = await run.start(false);
    expect(result).toMatchObject({
      isError: true,
      output: expect.stringContaining("The selected Bash interpreter changed before launch"),
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
    });
    expect(run.releaseWorkload).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
  });

  it.each(["environment", "grant"] as const)("starts the workload when prepared Bash remains available at the %s release", async (boundary) => {
    const run = fixture(undefined, undefined, undefined, boundary);
    const result = await run.start(false);
    expect(result.isError).toBe(false);
    expect(run.releaseWorkload).toHaveBeenCalledOnce();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "ran", exitCode: 0 }));
  });

  it.each(["grant", "environment"] as const)("refuses an obsolete plan at the %s release before publishing a background handle", async (release) => {
    const run = fixture(undefined, release);
    await expect(run.start(true)).rejects.toBeInstanceOf(ConversationShellRouteChangedError);
    expect(run.releaseWorkload).not.toHaveBeenCalled();
    expect(run.markBackground).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledWith({ kind: "not-run", reason: "denied" });
    expect(listShellTasks(owner.sessionId)).toEqual([]);
    expect(existsSync(run.home)).toBe(false);
  });

  it("B3′ BG1 BG6 keeps the issued block, owned HOME and invocation when the turn ends", async () => {
    const run = fixture();
    const start = run.start(true);
    await run.started.promise;
    expect(run.finish).not.toHaveBeenCalled();
    run.ready.resolve(true);
    const result = await start;
    const shellId = JSON.parse(result.output).shellId as string;
    const [setup] = vi.mocked(prepareMxcPosixShellLaunch).mock.calls[0] ?? [];
    if (!setup) throw new Error("Expected a prepared container launch");
    expect(setup.timeoutMs).toBe(0);
    expect(setup.backgroundHandle).toEqual({ sessionId: owner.sessionId, shellId });
    expect(run.markBackground).toHaveBeenCalledExactlyOnceWith(shellId, false);
    expect(listShellTasks(owner.sessionId)[0]).toMatchObject({ route, backgrounded: true, status: "running" });
    run.controller.abort();
    expect(run.stop).not.toHaveBeenCalled();
    expect(egressInvocationAbortSignal(setup.egressToken ?? "")?.aborted).toBe(false);
    expect(egressInvocationOwner(setup.egressToken ?? "")).toMatchObject({ kind: "shell", context: { sessionId: owner.sessionId } });
    const ask = vi.fn(async () => ({ allow: false as const, reason: "denied by owner" }));
    const decide = createEgressAskCallback({
      identityStrength: () => "kernel-channel", ownerOf: egressInvocationOwner, abortSignalOf: egressInvocationAbortSignal,
      grants: new EgressGrantStore(join(tmpdir(), "isolated-background-egress.json")), workerAllowedDomains: () => [],
      networkRule: async () => undefined, shellAskEnabled: () => true, requester: () => ask, audit: vi.fn(),
    });
    await expect(decide({ host: "fixture.example", port: 443 }, {
      attributionKey: setup.egressToken, identity: "listener", phase: "name",
    })).resolves.toEqual({ allow: false, reason: "denied by owner" });
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ sessionId: owner.sessionId }));
    expect(existsSync(run.home)).toBe(true);
    run.out.write("after turn");
    expect(backgroundShellManager.read(owner.sessionId, shellId)?.output).toBe("after turn");
    const stopped = endShellSession(owner.sessionId, { forDeletion: true });
    run.completion.resolve({ code: -1, cancelled: true, timedOut: false, cleanupUnverified: false, rejected: false });
    await stopped;
    expect(run.finish).toHaveBeenCalledTimes(1);
    expect(egressInvocationOwner(setup.egressToken ?? "")).toBeUndefined();
  });

  it.each([
    [false, 600, 600_000],
    [true, undefined, TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundDefaultMs],
    [true, 120, 120_000],
    [true, 9000, TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundMaxMs],
  ] as const)(
    "keeps the foreground or headless deadline without re-launching",
    async (headless, seconds, deadline) => {
      // The room for a card's waiting is 15 minutes where the person's setting closes an unanswered card.
      applyUnansweredCardCloseMinutes(5);
      onTestFinished(() => applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES));
      const run = fixture();
      const start = run.start(headless, headless, seconds);
      await run.started.promise;
      run.ready.resolve(true);
      await run.ready.promise;
      if (!headless) expect(controlShellTask(owner.sessionId, "background")).toMatchObject({ ok: true });
      const result = await start;
      expect(result.metadata.backgrounded).toBe(true);
      expect(prepareMxcPosixShellLaunch).toHaveBeenCalledTimes(1);
      expect(prepareMxcPosixShellLaunch).toHaveBeenCalledWith(
        // With a person there the container's own limit also leaves room for the time a card may wait.
        expect.objectContaining({
          startTimeoutMs: deadline,
          timeoutMs: headless ? deadline : deadline + TOOL_TIMEOUT_POLICY.commandQuestionWaitMs,
        }), expect.anything(),
      );
      run.controller.abort();
      expect(run.stop).not.toHaveBeenCalled();
      run.completion.resolve({ code: 0, cancelled: false, timedOut: false, cleanupUnverified: false, rejected: false });
      await endShellSession(owner.sessionId);
    },
  );

  it("BG3 BG10 reports failed cleanup in both the task and its issued block", async () => {
    const run = fixture(() => { throw new Error("Cleanup failed"); });
    const start = run.start(true);
    await run.started.promise;
    run.ready.resolve(true);
    const result = await start;
    const shellId = JSON.parse(result.output).shellId as string;
    const stopped = endShellSession(owner.sessionId, { forDeletion: true });
    run.completion.resolve({ code: -1, cancelled: true, timedOut: false, cleanupUnverified: false, rejected: false });
    await expect(stopped).rejects.toMatchObject({ code: "shell-cleanup-unproven" });
    expect(listShellTasks(owner.sessionId).find((task) => task.shellId === shellId))
      .toMatchObject({ status: "failed", endedBy: "cleanup-unverified" });
    expect(run.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: "ran", status: "failed", cleanupUnverified: true,
    }));
  });

  it("BG4 keeps the start failure on the selected route and issues no background handle", async () => {
    const run = fixture();
    const start = run.start(true);
    await run.started.promise;
    run.ready.resolve(false);
    run.completion.resolve({ code: -1, cancelled: false, timedOut: false, cleanupUnverified: false, rejected: true });
    expect(await start).toMatchObject({ isError: true, metadata: { sandboxAttempted: true } });
    expect(run.markBackground).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
  });

  it("names a missing isolation folder and its fix, not a bare container refusal, and runs nothing", async () => {
    const run = fixture();
    vi.mocked(prepareMxcPosixShellLaunch).mockRejectedValueOnce(new MxcRuntimeRootError("Container runtime root is no longer there"));
    const result = await run.start(false);
    expect(result).toMatchObject({ isError: true, output: t("sandboxPolicy.containerRuntimeUnavailable"),
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } });
    expect(result.output).not.toContain("Container runtime root");
    expect(run.releaseWorkload).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-runtime-unavailable" });
  });

  it("names a cache disk without file locks as its own cause, with no promise that a restart fixes it", async () => {
    const run = fixture();
    vi.mocked(prepareMxcPosixShellLaunch).mockRejectedValueOnce(new MxcRuntimeRootUnsupportedFilesystemError());
    const result = await run.start(false);
    expect(result).toMatchObject({ isError: true, output: t("sandboxPolicy.containerRuntimeUnsupportedFilesystem"),
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } });
    expect(result.output).not.toBe(t("sandboxPolicy.containerRuntimeUnavailable"));
    expect(run.releaseWorkload).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-runtime-unsupported-filesystem" });
  });

  it("tells a Linux user whose isolation folder was deleted to restart Ave", async () => {
    const run = fixture();
    vi.mocked(prepareMxcPosixShellLaunch).mockRejectedValueOnce(new MxcRuntimeRootRemovedError());
    const result = await run.start(false);
    expect(result).toMatchObject({ isError: true, output: t("sandboxPolicy.containerRuntimeRemoved"),
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } });
    expect(result.output).not.toBe(t("sandboxPolicy.containerRuntimeUnavailable"));
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-runtime-removed" });
  });

  it("releases a confirmed background launch refusal and its egress before returning", async () => {
    const dispose = vi.fn();
    const run = fixture(dispose);
    const start = run.start(true);
    await run.started.promise;
    const [setup] = vi.mocked(prepareMxcPosixShellLaunch).mock.calls[0] ?? [];
    if (!setup) throw new Error("Expected a prepared container launch");
    const releaseError = new Error("Owner marker write failed");
    run.ready.resolve(false);
    run.completion.resolve({ code: -1, cancelled: true, timedOut: false, cleanupUnverified: false, rejected: false,
      environmentReleaseFailure: { error: releaseError } });
    expect(await start).toMatchObject({ isError: true, metadata: { sandboxAttempted: true } });
    await vi.waitFor(() => expect(listShellTasks(owner.sessionId)).toEqual([]));
    expect(run.markBackground).not.toHaveBeenCalled();
    expect(run.finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
    expect(egressInvocationOwner(setup.egressToken ?? "")).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(existsSync(run.home)).toBe(false);
  });

  describe("with a shell that waits", () => {
    const reserve = () => {
      const release = vi.fn();
      waiting.reserved = { ready: Promise.resolve({ made: "up" }), release };
      return release;
    };

    it("starts a shell of the command's own, once and with one block, when the waiting one is lost at the go", async () => {
      reserve();
      const run = fixture(undefined, undefined, undefined, "grant");
      const ordinary = vi.mocked(prepareMxcPosixShellLaunch).getMockImplementation();
      vi.mocked(prepareMxcPosixShellLaunch).mockImplementationOnce(async (input, lifecycle) => {
        const launch = await ordinary?.(input, lifecycle);
        if (launch === undefined) throw new Error("Expected a launch");
        const exit = Promise.resolve({ code: -1, rejected: true } as unknown as LinuxContainerShellExit);
        return { ...launch, fromWaiting: true, start: () => ({
          child: new ChildProcess() as ReturnType<typeof launch.start>["child"], readiness: Promise.resolve(false), completion: exit, granted: Promise.resolve("lost" as const),
        }) } as unknown as typeof launch;
      });
      const result = await run.start(false);
      expect(result.isError).toBe(false);
      const setups = vi.mocked(prepareMxcPosixShellLaunch).mock.calls.map(([input]) => input);
      expect(setups.map((input) => input.waiting !== undefined)).toEqual([true, false]);
      expect(run.releaseWorkload).toHaveBeenCalledOnce();
      expect(run.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "ran", exitCode: 0 }));
      for (const { egressToken } of setups) expect(egressInvocationOwner(egressToken ?? "")).toBeUndefined();
    });

    it("gives the waiting shell back unused for a background start", async () => {
      const release = reserve();
      const run = fixture();
      const start = run.start(true);
      await run.started.promise;
      expect(release).toHaveBeenCalled();
      expect(vi.mocked(prepareMxcPosixShellLaunch).mock.calls[0]?.[0].waiting).toBeUndefined();
      run.controller.abort();
      run.ready.resolve(false);
      run.completion.resolve({ code: -1, cancelled: true, timedOut: false, cleanupUnverified: false, rejected: false });
      await start;
    });

    it("starts a shell of the command's own when the waiting one hangs in its start", async () => {
      const release = vi.fn();
      waiting.reserved = { release, ready: new Promise(() => {}) };
      const run = fixture(undefined, undefined, undefined, "grant");
      const result = await run.start(false);
      expect(result.isError).toBe(false);
      expect(release).toHaveBeenCalled();
      expect(vi.mocked(prepareMxcPosixShellLaunch).mock.calls.map(([input]) => input.waiting)).toEqual([undefined]);
    });

    it("lets a stop end the wait for a shell that is still starting", async () => {
      const ready = deferred<undefined>();
      const asked = deferred<void>();
      const release = vi.fn();
      waiting.reserved = { release, get ready() { asked.resolve(); return ready.promise; } };
      const run = fixture();
      const start = run.start(false);
      await asked.promise;
      run.controller.abort();
      expect(await start).toMatchObject({ isError: true, metadata: { aborted: true } });
      expect(release).toHaveBeenCalled();
      expect(prepareMxcPosixShellLaunch).not.toHaveBeenCalled();
    });
  });
});
