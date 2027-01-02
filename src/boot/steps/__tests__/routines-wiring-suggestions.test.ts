import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { removeRoutineWithRuns, RoutinesStore, routineRunFromOutcome, type RoutineChatDelivery } from "../../../main/routines-store.js";
import type { RoutineRunMetrics, RoutineRunOutcome } from "../../../shared/routines-types.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { RoutineEngine, type Routine } from "../../../routines/routine-engine.js";
import { ScriptedTurnProvider, makeBasicConversationLoopDeps } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createDynamicTool } from "../../../tools/base.js";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { withRoutinesStore } from "../../../main/__tests__/support/routines-store.js";
import { TEST_OWNER, futureIso, pastIso } from "../../../main/__tests__/routines-fixture.js";
import type { StreamEvent } from "../../../engine/llm/types.js";
/** Create and promote the Suggestions conversation before sending scheduled routine cards. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { wireRoutinesScheduler } from "../routines-wiring.js";
import { PERMISSIONS, ROUTINES } from "../../../shared/ipc-channels.js";
import { SUGGESTIONS_SESSION_ID } from "../../../shared/suggestions-session.js";
import type { BootContext } from "../../context.js";
import { setRoutineChatWaker, type RoutineChatWakeResult } from "../../../main/app-state.js";
import { sessionAuthorityWithheld, turnExtensionPolicyContext } from "../../../shared/turn-extension-policy.js";
import { EgressGrantStore } from "../../../permissions/egress-grants.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { claimScheduledSkillEvidence, type SkillMemoryService } from "../../../memory/skill-memory-service.js";
import { canonicalizePathForMatch, isSensitivePath } from "../../../permissions/sensitive-paths.js";
import { aveHome } from "../../../shared/ave-home.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { ChangeSignal } from "../../../lib/change-signal.js";
import { mintHostDecisionProof } from "../../../main/workflow-template-decision.js";
import { metadataIfReadable } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

withSourceHostResources();

type Handler = (event: { routine: Record<string, unknown> }) => void;

function wire(
  runRoutine: (input: Record<string, unknown>) => Promise<{ summary: string; sessionId?: string; skipped?: "chat-busy" }>,
  chats: Record<string, { projectRoot?: string; noTranscript?: true }> = {},
  persistedStore?: BootContext["routinesStore"],
  skillMemory?: Pick<SkillMemoryService, "queueUnattended">,
  memory?: MemoryManager,
) {
  const handlers: { llm?: Handler; notification?: Handler; skipped?: (event: Parameters<Parameters<BootContext["routinesScheduler"]["onSkipped"]>[0]>[0]) => void } = {};
  const pending: RoutineChatDelivery[] = [];
  const routinesStore = {
    recoverScheduleChatProvisioning: vi.fn(async () => {}),
    changed: new ChangeSignal(vi.fn()),
    list: () => [],
    listPendingChatDeliveries: () => [...pending],
    acknowledgeChatDelivery: vi.fn(async () => { pending.shift(); }),
    recordNotificationRunMetrics: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
    recordRunOutcome: vi.fn(async (id: string, at: string, outcome: RoutineRunOutcome, metrics: RoutineRunMetrics, sessionId: string | undefined, owningChatId: string | null, title?: string) => {
      const run = routineRunFromOutcome(id, at, outcome, metrics, sessionId, owningChatId);
      if (owningChatId && title !== undefined) pending.push({ title, run: { ...run, owningChatId } });
      return {};
    }),
    markChatBusy: vi.fn(async (id: string, firedAt: string, owningChatId: string | null, title?: string) => {
      if (owningChatId && title !== undefined) pending.push({
        title, run: { routineId: id, firedAt, owningChatId, status: "skipped", reason: { code: "chat-busy" } },
      });
    }),
  };
  const send = vi.fn();
  const touchSessionTranscript = vi.fn();
  // Settles once this many run records are stored: each follows several durable writes, like the result card below.
  const recordWaiters: { count: number; resolve: () => void }[] = [];
  let recorded = 0;
  const runsRecorded = (count: number): Promise<void> => new Promise((resolve) => {
    if (recorded >= count) resolve();
    else recordWaiters.push({ count, resolve });
  });
  const appendScheduleRunRecord = vi.fn(async (...args: Parameters<MemoryManager["sessions"]["appendScheduleRunRecord"]>) => {
    const stored = memory ? await memory.sessions.appendScheduleRunRecord(...args) : true;
    recorded++;
    for (const waiter of recordWaiters) if (recorded >= waiter.count) waiter.resolve();
    return stored;
  });
  // Resolves once `send` has been called on the channel, counting calls since its last clear. A run with real stores makes several durable
  // writes before its result card, which can outlast a polling timeout on a loaded runner, so tests await the send itself instead.
  const sentWaiters: { channel: string; resolve: () => void }[] = [];
  const sentOn = (channel: string): Promise<void> => send.mock.calls.some(([sent]) => sent === channel)
    ? Promise.resolve()
    : new Promise((resolve) => { sentWaiters.push({ channel, resolve }); });
  const deliverToWindow = (channel: string, payload: unknown): unknown => {
    try {
      return send(channel, payload);
    } finally {
      for (const waiter of sentWaiters.filter((entry) => entry.channel === channel)) {
        sentWaiters.splice(sentWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };
  const window = { isDestroyed: () => false, webContents: { send: deliverToWindow, isDestroyed: () => false } };
  const routinesScheduler = {
    onLlmSession: (handler: Handler) => { handlers.llm = handler; return () => {}; },
    onSkipped: (handler: NonNullable<typeof handlers.skipped>) => { handlers.skipped = handler; return () => {}; },
    onNotification: (handler: Handler) => { handlers.notification = handler; return () => {}; },
    onTemplateRun: () => () => {},
    markRunning: vi.fn(),
    markStopped: vi.fn(),
  };
  const notificationService = { deliver: vi.fn(() => ({ accepted: true })) };
  const scopeResolver = new RoutineEngine({ createConversationLoop: () => { throw new Error("Unexpected loop"); } });
  const ctx = {
    routinesScheduler,
    routineEngine: { runRoutine: vi.fn(runRoutine), resolveScope: scopeResolver.resolveScope.bind(scopeResolver) },
    conversationLoop: { deps: { skillMemory } },
    routinesStore: persistedStore ?? routinesStore,
    getMainWindow: () => window,
    host: { desktop: { getAppWindows: () => [window] } },
    notificationService,
    memoryManager: {
      sessions: {
        touchSessionTranscript,
        wasSessionDeleted: (id: string) => memory?.sessions.wasSessionDeleted(id) ?? false,
        appendScheduleRunRecord,
        readSessionMetadataStrict: (id: string) => (chats[id] ? undefined : memory?.sessions.readSessionMetadataStrict(id)) ?? storedMetadata(chats[id]),
        hasSessionTranscript: (id: string) => chats[id] !== undefined ? chats[id].noTranscript !== true : memory?.sessions.hasSessionTranscript(id) ?? false,
        saveSession: memory?.sessions.saveSession.bind(memory.sessions),
        updateSessionMetadata: memory?.sessions.updateSessionMetadata.bind(memory.sessions),
        deleteSession: memory?.sessions.deleteSession.bind(memory.sessions),
        listScheduleRunRecords: (id: string) => memory?.sessions.listScheduleRunRecords(id) ?? [],
      },
    },
  } as unknown as BootContext;
  const ready = wireRoutinesScheduler(ctx);
  return { ready, handlers, send, sentOn, runsRecorded, touchSessionTranscript, appendScheduleRunRecord, routinesStore, routinesScheduler, notificationService };
}

it("broadcasts a payload-free change after the schedule breaker pause is stored", withRoutinesStore(async ({ store, dir }) => {
  const entry = await store.add({
    createdBy: "user", trigger: "schedule", execution: "template-run",
    schedule: { at: futureIso(), repeat: { kind: "daily" } },
  }, mintHostDecisionProof("local-desktop"));
  const { send } = wire(async () => ({ summary: "" }), {}, store);
  const first = "2026-11-04T01:00:00.000Z";
  const second = "2026-11-05T01:00:00.000Z";
  await store.recordTemplateScheduleOutcome(entry.id, first, "failed");
  send.mockClear();
  send.mockImplementation(() => JSON.parse(readFileSync(join(dir, "routines.json"), "utf8")));
  await store.recordTemplateScheduleOutcome(entry.id, second, "failed");
  expect(send).toHaveBeenCalledExactlyOnceWith(ROUTINES.changed, undefined);
  expect(send).toHaveReturnedWith(expect.objectContaining({
    routines: [expect.objectContaining({ id: entry.id, pausedBy: "schedule-breaker", pausedAt: expect.any(String) })],
  }));
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const routine = { id: "routine-a", trigger: { kind: "manual" }, execution: "llm-session", title: "Morning", lastFiredAt: "2026-11-04T01:00:00.000Z" };

function expectTouchedBefore(send: ReturnType<typeof vi.fn>, touch: ReturnType<typeof vi.fn>, channel: string) {
  const at = send.mock.calls.findIndex(([sent]) => sent === channel);
  expect(at).toBeGreaterThanOrEqual(0);
  const sentOrder = send.mock.invocationCallOrder[at]!;
  expect(touch.mock.invocationCallOrder.some((order) => order < sentOrder)).toBe(true);
}

describe("routine cards and the Suggestions conversation", () => {
  it("waits for each Suggestions write and suppresses only the failed delivery", async () => {
    const { handlers, send, touchSessionTranscript } = wire(async () => ({ summary: "done", sessionId: "s-1" }));
    const result = deferred<boolean>();
    touchSessionTranscript.mockRejectedValueOnce(new Error("storage unavailable")).mockReturnValueOnce(result.promise);
    handlers.llm?.({ routine });
    await vi.waitFor(() => expect(touchSessionTranscript).toHaveBeenCalledTimes(2));
    expect(send).not.toHaveBeenCalledWith(ROUTINES.runningStarted, expect.anything());
    expect(send).not.toHaveBeenCalledWith(ROUTINES.fired, expect.anything());
    result.resolve(false); // Already existed.
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
  });

  it("makes the conversation exist before the running and result cards go out", async () => {
    const { handlers, send, touchSessionTranscript } = wire(async () => ({ summary: "done", sessionId: "s-1" }));
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expect(touchSessionTranscript).toHaveBeenCalledWith(SUGGESTIONS_SESSION_ID, { bump: true });
    expectTouchedBefore(send, touchSessionTranscript, ROUTINES.runningStarted);
    expectTouchedBefore(send, touchSessionTranscript, ROUTINES.fired);
  });

  it("does the same for a failed run's card", async () => {
    const { handlers, send, touchSessionTranscript } = wire(async () => { throw new Error("boom"); });
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.failed, expect.anything()));
    expectTouchedBefore(send, touchSessionTranscript, ROUTINES.failed);
  });

  it("and for a notification-only routine's card", async () => {
    const { handlers, send, touchSessionTranscript } = wire(async () => ({ summary: "" }));
    handlers.notification!({ routine: { ...routine, execution: "notification-only" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expectTouchedBefore(send, touchSessionTranscript, ROUTINES.fired);
  });
});

describe("routine run outcome persistence", () => {
  it("delivers the card before staging review with a protected owner digest and clears it on non-owner edits", withRoutinesStore(async ({ store, dir }) => {
    const text = "Verify the build output.";
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: text,
      schedule: { at: futureIso(), repeat: { kind: "daily" } } }, undefined, true);
    expect(item.skillMemoryOwnerPromptDigest).toBe(sha256Hex(text));
    const routinesPath = canonicalizePathForMatch(join(aveHome(), "routine", "routines.json"));
    expect(isSensitivePath(routinesPath, "write")).toBe("ave-home:routine");
    const release = deferred<void>();
    const queueUnattended = vi.fn<SkillMemoryService["queueUnattended"]>(() => release.promise);
    const memory = new MemoryManager({ aveDir: dir });
    const run = vi.fn(async (input: Record<string, unknown>) => {
      const sessionId = String(input.targetSessionId);
      const proof = claimScheduledSkillEvidence(sessionId, TEST_OWNER.projectRoot, String(input.prePrompt));
      if (proof) proof.finished = true;
      return { summary: "Done", sessionId };
    });
    const { ready, handlers, send, sentOn } = wire(run, {}, store, { queueUnattended }, memory);
    // Boot awaits the wiring's startup recovery before the scheduler admits fires.
    await ready;
    const fired = await store.markFired(item.id);
    if (!fired) throw new Error("Routine fire was not recorded");
    try {
      requiredFixture(handlers.llm)({ routine: { ...fired } });
      // Review is queued in the same tick as the result card, so the card marks the end of the run.
      await sentOn(ROUTINES.fired);
      expect(queueUnattended).toHaveBeenCalledOnce();
      const delivered = send.mock.calls.findIndex(([channel]) => channel === ROUTINES.fired);
      expect(delivered).toBeGreaterThanOrEqual(0);
      expect(send.mock.invocationCallOrder[delivered]).toBeLessThan(requiredFixture(queueUnattended.mock.invocationCallOrder[0]));
      expect(queueUnattended).toHaveBeenCalledWith(expect.objectContaining({ routineId: item.id, runKind: "scheduled",
        routineDigest: item.skillMemoryOwnerPromptDigest }));
      const edited = await store.edit(item.id, { prePrompt: "Unverified prompt." });
      expect(edited?.skillMemoryOwnerPromptDigest).toBeUndefined();
      const next = await store.markFired(item.id);
      if (!next) throw new Error("Edited routine fire was not recorded");
      send.mockClear();
      requiredFixture(handlers.llm)({ routine: { ...next } });
      await sentOn(ROUTINES.fired);
      expect(queueUnattended).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      memory.sessions.closeSearchIndex();
    }
  }));

  it("records a thrown run as a failure of that fire", async () => {
    const { handlers, send, routinesStore } = wire(async () => { throw new Error("boom"); });
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expect(routinesStore.recordRunOutcome).toHaveBeenCalledWith(
      "routine-a",
      "2026-11-04T01:00:00.000Z",
      { ok: false, kind: "error", reason: "boom" },
      expect.objectContaining({ startedAt: expect.any(String), durationMs: expect.any(Number) }),
      undefined,
      null,
      undefined,
    );
  });

  it("records a successful run so an earlier failure clears", async () => {
    const { handlers, send, routinesStore } = wire(async () => ({ summary: "done", sessionId: "s-1" }));
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expect(routinesStore.recordRunOutcome).toHaveBeenCalledWith("routine-a", "2026-11-04T01:00:00.000Z", { ok: true }, expect.objectContaining({ durationMs: expect.any(Number) }), "s-1", null, undefined);
  });

  it("still sends the result card when persisting the outcome fails", async () => {
    const { handlers, send, routinesStore } = wire(async () => { throw new Error("boom"); });
    routinesStore.recordRunOutcome.mockRejectedValueOnce(new Error("disk full"));
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
  });
});

describe("runs in progress", () => {
  it.each([
    ["succeeds", async () => ({ summary: "done", sessionId: "s-1" })],
    ["rejects", async () => { throw new Error("boom"); }],
  ] as const)("marks the run stopped before the finished event when the run %s", async (_label, run) => {
    const { handlers, send, routinesScheduler } = wire(run);
    handlers.llm!({ routine });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expect(routinesScheduler.markRunning).toHaveBeenCalledWith("routine-a", "2026-11-04T01:00:00.000Z");
    expect(routinesScheduler.markStopped).toHaveBeenCalledExactlyOnceWith("routine-a");
    const finishedAt = send.mock.calls.findIndex(([channel]) => channel === ROUTINES.runningFinished);
    expect(routinesScheduler.markStopped.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[finishedAt]!);
  });
});

describe("a schedule connected to a chat", () => {
  const TARGET = "22222222-2222-4222-8222-222222222222";
  const connected = { ...routine, trigger: "schedule", prePrompt: "check the build", targetSessionId: TARGET };
  afterEach(() => setRoutineChatWaker(null));

  it("refreshes the shell route status as a wake that no window shows withholds and releases session authority", async () => {
    const finish = deferred<RoutineChatWakeResult>();
    setRoutineChatWaker((_id, { withheld }) => withheld(() => finish.promise));
    const { handlers, send } = wire(async () => ({ summary: "" }), { [TARGET]: {} });
    const observed: boolean[] = [];
    send.mockImplementation((channel) => {
      if (channel === PERMISSIONS.configChanged) observed.push(sessionAuthorityWithheld(TARGET));
    });
    try {
      requiredFixture(handlers.llm)({ routine: connected });
      await vi.waitFor(() => expect(observed).toEqual([true]));
    } finally {
      finish.resolve({ status: "ran" });
    }
    await vi.waitFor(() => expect(observed).toEqual([true, false]));
  });

  it("runs in the open chat as a marked turn that leaves the chat's session allows to the waker", async () => {
    const wakes: Array<{ sessionId: string; input: string; displayText: string; withheld: boolean }> = [];
    setRoutineChatWaker(async (sessionId, turn) => {
      await Promise.resolve();
      wakes.push({ sessionId, ...turn, withheld: sessionAuthorityWithheld() });
      return { status: "ran" };
    });
    const { handlers, send, routinesStore, routinesScheduler } = wire(async () => { throw new Error("no headless run for an open chat"); }, { [TARGET]: {} });
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.objectContaining({ routineSessionId: TARGET })));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ sessionId: TARGET, input: "check the build", withheld: false });
    expect(wakes[0]!.displayText).toContain("Morning");
    expect(wakes[0]!.displayText).toContain("check the build");
    expect(routinesStore.recordRunOutcome).toHaveBeenCalledWith("routine-a", routine.lastFiredAt, { ok: true }, expect.objectContaining({ durationMs: expect.any(Number) }), TARGET, TARGET, routine.title);
    expect(routinesScheduler.markStopped).toHaveBeenCalledWith("routine-a");
    // Outside the wake the flag is gone again: the next ordinary turn reads its allows.
    expect(sessionAuthorityWithheld()).toBe(false);
  });

  it("runs an unopened chat headless, loading that chat, with the same withheld authority", async () => {
    setRoutineChatWaker(async () => ({ status: "not-open" }));
    let withheld: boolean | undefined;
    const { handlers, send, routinesStore } = wire(async (input) => {
      withheld = sessionAuthorityWithheld();
      expect(input).toMatchObject({ id: "routine-a", prePrompt: "check the build", targetSessionId: TARGET });
      expect(input.displayText).toEqual(expect.stringContaining("check the build"));
      expect(input.displayText).toEqual(expect.stringContaining("Morning"));
      return { summary: "built", sessionId: TARGET };
    }, { [TARGET]: {} });
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.objectContaining({ routineSessionId: TARGET, summary: "built" })));
    expect(withheld).toBe(true);
    expect(routinesStore.update).toHaveBeenCalledWith("routine-a", { lastRoutineSessionId: TARGET });
  });

  it.each([
    ["its open chat is busy", { status: "busy" } as RoutineChatWakeResult, undefined],
    ["another conversation holds the unopened chat", { status: "not-open" } as RoutineChatWakeResult, "chat-busy" as const],
  ])("skips with a recorded reason when %s", async (_label, live, headless) => {
    setRoutineChatWaker(async () => live);
    const run = vi.fn(async () => ({ summary: "", skipped: headless }));
    const { handlers, send, routinesStore, routinesScheduler, appendScheduleRunRecord } = wire(run, { [TARGET]: {} });
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(routinesStore.markChatBusy).toHaveBeenCalledWith("routine-a", routine.lastFiredAt, TARGET, routine.title));
    await vi.waitFor(() => expect(routinesScheduler.markStopped).toHaveBeenCalledWith("routine-a"));
    expect(run).toHaveBeenCalledTimes(headless ? 1 : 0);
    await vi.waitFor(() => expect(appendScheduleRunRecord).toHaveBeenCalledExactlyOnceWith(TARGET, "Morning", expect.objectContaining({ status: "skipped", reason: { code: "chat-busy" } })));
    expect(routinesStore.recordRunOutcome).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(ROUTINES.fired, expect.anything());
    expect(send).not.toHaveBeenCalledWith(ROUTINES.failed, expect.anything());
  });

  it.each([{}, { noTranscript: true } as const])("records a failed occurrence when its transcript is unavailable", async (knownChat) => {
    setRoutineChatWaker(async () => ({ status: "not-open" }));
    const run = vi.fn(async () => ({ summary: "" }));
    const { handlers, routinesStore } = wire(run, "noTranscript" in knownChat ? { [TARGET]: knownChat } : {});
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(routinesStore.recordRunOutcome).toHaveBeenCalledWith(
      connected.id, connected.lastFiredAt, { ok: false, kind: "error", reason: "Linked conversation is unavailable" },
      expect.anything(), TARGET, TARGET, connected.title,
    ));
    expect(run).not.toHaveBeenCalled();
  });

});

describe("a connected schedule's withheld session, outside the turn's async context", () => {
  const TARGET = "55555555-5555-4555-8555-555555555555";
  const connected = { ...routine, trigger: "schedule", prePrompt: "check the build", targetSessionId: TARGET };
  const scopes = ["once", "session", "project", "always"] as const;
  const github = { host: "github.com", port: 443 };
  let dir: string;
  afterEach(() => { setRoutineChatWaker(null); if (dir) rmSync(dir, { recursive: true, force: true }); });

  async function grantedStore() {
    dir = mkdtempSync(join(tmpdir(), "ave-wake-egress-"));
    const projectRoot = join(dir, "project");
    mkdirSync(projectRoot);
    const store = new EgressGrantStore(join(dir, "shell-egress-hosts.json"));
    const subject = { token: "2".repeat(32), sessionId: TARGET, tabId: undefined, projectRoot, origin: "shell" as const };
    await store.grant("session", scopes, subject, github);
    // A lookup from a callback the turn's async context does not reach.
    const outside = () => turnExtensionPolicyContext.exit(() => store.matchingScope(subject, github, scopes));
    return { outside };
  }

  it("does not honour the chat's session egress grant during the wake, and honours it again afterwards", async () => {
    const { outside } = await grantedStore();
    const during: Array<string | undefined> = [];
    setRoutineChatWaker((_id, { withheld }) => withheld(async () => { during.push(await outside()); return { status: "ran" }; }));
    const { handlers, send } = wire(async () => ({ summary: "" }), { [TARGET]: {} });
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
    expect(during).toEqual([undefined]);
    expect(await outside()).toBe("session");
  });

  it.each([
    ["the wake throws", async () => { throw new Error("provider down"); }],
    ["the chat is busy", async () => ({ status: "busy" }) as RoutineChatWakeResult],
  ])("releases the session when %s", async (_label, waker) => {
    const { outside } = await grantedStore();
    setRoutineChatWaker((_id, { withheld }) => withheld<RoutineChatWakeResult>(waker));
    const { handlers, routinesScheduler } = wire(async () => ({ summary: "" }), { [TARGET]: {} });
    handlers.llm!({ routine: connected });
    await vi.waitFor(() => expect(routinesScheduler.markStopped).toHaveBeenCalled());
    expect(await outside()).toBe("session");
    expect(turnExtensionPolicyContext.exit(() => sessionAuthorityWithheld(TARGET))).toBe(false);
  });
});


it("records a recovered child stream-error and parent end_turn as done with both turns' tokens", withRoutinesStore(async ({ dir, store }) => {
  const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Recover the child result", schedule: { at: futureIso() } });
  const fired = await store.markFired(item.id);
  const memoryManager = new MemoryManager({ aveDir: dir });
  const llm = fakeLlmSettings();
  llm.vendors[llm.provider].contextWindow = 16_000;
  const createLoop = (events: StreamEvent[][], registry: ToolRegistry) => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      memoryManager,
      toolRegistry: registry,
      settingsService: { get: () => llm, getSecret: () => "test-key" },
    }));
    loop.provider = new ScriptedTurnProvider(events);
    return loop;
  };
  const childRegistry = new ToolRegistry();
  childRegistry.register(createDynamicTool({ name: "read_child_report", description: "Read child report", source: "builtin", category: "read", jsonSchema: { type: "object", properties: {} }, isReadOnly: () => true, execute: async () => ({ output: "report", isError: false }) }));
  const child = createLoop([
    [{ type: "tool_call", id: "child-read", name: "read_child_report", input: {} }, { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 100, outputTokens: 20 } }],
    [{ type: "error", error: "synthetic child failure" }],
  ], childRegistry);
  const parentRegistry = new ToolRegistry();
  parentRegistry.register(createDynamicTool({ name: "recover_child", description: "Recover child result", source: "builtin", category: "read", jsonSchema: { type: "object", properties: {} }, isReadOnly: () => true, execute: async () => {
    const result = await child.runTurn("Read the report", undefined, undefined, { inputOrigin: "plugin-emitted" });
    expect(result.stopReason).toBe("stream-error");
    return { output: "Child failed; continue with the available report", isError: false };
  } }));
  const parent = createLoop([
    [{ type: "tool_call", id: "parent-recover", name: "recover_child", input: {} }, { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 5 } }],
    [{ type: "text_delta", text: "<summary>Recovered</summary>" }, { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 10 } }],
  ], parentRegistry);
  const engine = new RoutineEngine({ createConversationLoop: () => parent });
  const { handlers, send } = wire((input) => engine.runRoutine(input as unknown as Routine), {}, store, undefined, memoryManager);
  const completion = deferred<void>();
  send.mockImplementation((channel) => {
    if (channel === ROUTINES.fired) completion.resolve();
  });
  handlers.llm!({ routine: fired! as unknown as Record<string, unknown> });
  await completion.promise;
  expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.objectContaining({ id: item.id, summary: "Recovered" }));
  expect(store.list()[0]!.lastFailure).toBeUndefined();
  expect(store.list()[0]!.runs![0]).toMatchObject({ status: "done", metrics: { tokens: { input: 200, output: 35, total: 235 } } });
}));

it("does not create failure attention when scheduled notification delivery throws", async () => {
  const { handlers, send, routinesStore, notificationService } = wire(async () => ({ summary: "" }));
  notificationService.deliver.mockImplementationOnce(() => { throw new Error("notification delivery failed"); });
  handlers.notification!({ routine: { ...routine, execution: "notification-only" } });
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ROUTINES.fired, expect.anything()));
  expect(routinesStore.recordRunOutcome).not.toHaveBeenCalled();
  expect(routinesStore.recordNotificationRunMetrics).toHaveBeenCalledWith(routine.id, routine.lastFiredAt, expect.objectContaining({ durationMs: expect.any(Number) }));
});

it("writes a live run failure to the chat without posting another assistant reply", async () => {
  const targetSessionId = "22222222-2222-4222-8222-222222222222";
  const run = vi.fn(async () => ({ summary: "" }));
  const wake = vi.fn(async (): Promise<RoutineChatWakeResult> => ({ status: "failed", reason: "Model limit" }));
  setRoutineChatWaker(wake);
  try {
    const { handlers, appendScheduleRunRecord, routinesStore } = wire(run, { [targetSessionId]: {} });
    requiredFixture(handlers.llm)({ routine: { ...routine, targetSessionId } });
    await vi.waitFor(() => expect(appendScheduleRunRecord).toHaveBeenCalledExactlyOnceWith(targetSessionId, "Morning", expect.objectContaining({
      status: "failed", reason: "Model limit", firedAt: routine.lastFiredAt,
    })));
    expect(wake).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(routinesStore.recordRunOutcome).toHaveBeenCalledTimes(1);
  } finally {
    setRoutineChatWaker(null);
  }
});

it.each(["startup", "failed append"] as const)("recovers missing connected run rows after %s", (scenario) => withRoutinesStore(async ({ store, dir }) => {
  const target = "22222222-2222-4222-8222-222222222222";
  const previous = "33333333-3333-4333-8333-333333333333";
  const memory = new MemoryManager({ aveDir: dir });
  memory.load();
  const run = vi.fn(async () => ({ summary: "Done", sessionId: target }));
  try {
    await memory.sessions.saveSession(target, []);
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      title: routine.title, prePrompt: "check the build", targetSessionId: target, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    // Inside the store's run retention window, which is measured from now.
    const recoveredAt = pastIso(-1 * DAY_MS);
    const presentAt = pastIso(-2 * DAY_MS);
    if (scenario === "startup") {
      await store.recordRunOutcome(item.id, pastIso(-3 * DAY_MS), { ok: false, kind: "error", reason: "Old chat" }, undefined, previous, previous);
      const persisted = requiredFixture(await store.recordRunOutcome(item.id, presentAt, { ok: true }, undefined, target, target));
      const present = requiredFixture(persisted.runs?.at(-1));
      await memory.sessions.appendScheduleRunRecord(target, routine.title, present);
      await store.markChatBusy(item.id, recoveredAt, target);
      await store.load();
    }
    const { handlers, appendScheduleRunRecord, sentOn } = wire(run, { [target]: {} }, store, undefined, memory);
    if (scenario === "startup") {
      await vi.waitFor(() => expect(memory.sessions.listScheduleRunRecords(target).map((row) => row.run.firedAt)).toEqual([presentAt, recoveredAt]));
      expect(run).not.toHaveBeenCalled();
      expect(appendScheduleRunRecord).toHaveBeenCalledTimes(1);
    } else {
      appendScheduleRunRecord.mockRejectedValueOnce(new Error("Transient transcript failure"));
      const fired = requiredFixture(await store.markFired(item.id));
      requiredFixture(handlers.llm)({ routine: { ...fired } });
      await sentOn(ROUTINES.fired);
      expect(appendScheduleRunRecord).toHaveBeenCalledTimes(2);
      expect(memory.sessions.listScheduleRunRecords(target).map((row) => row.run.firedAt)).toEqual([fired.lastFiredAt]);
      expect(run).toHaveBeenCalledTimes(1);
    }
  } finally {
    memory.sessions.closeSearchIndex();
  }
})());

it("recovers a failed transcript append once after 21 later fires and a restart", withRoutinesStore(async ({ store, dir }) => {
  const target = "22222222-2222-4222-8222-222222222222";
  const chats = { [target]: {} };
  const memory = new MemoryManager({ aveDir: dir });
  const restarted = new MemoryManager({ aveDir: dir });
  const run = vi.fn(async () => ({ summary: "Done", sessionId: target }));
  try {
    await memory.sessions.saveSession(target, []);
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      title: routine.title, prePrompt: "check the build", targetSessionId: target, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const { handlers, appendScheduleRunRecord, sentOn } = wire(run, chats, store, undefined, memory);
    const failure = new Error("Transcript unavailable");
    appendScheduleRunRecord.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const fired = requiredFixture(await store.markFired(item.id));
    requiredFixture(handlers.llm)({ routine: { ...fired } });
    await sentOn(ROUTINES.fired);
    expect(appendScheduleRunRecord).toHaveBeenCalledTimes(2);
    expect(memory.sessions.listScheduleRunRecords(target)).toEqual([]);

    const strandedAt = requiredFixture(fired.lastFiredAt);
    const laterFires = Array.from({ length: 21 }, (_, index) =>
      new Date(Date.parse(strandedAt) + (index + 1) * 1_000).toISOString());
    for (const firedAt of laterFires) {
      const persisted = requiredFixture(await store.recordRunOutcome(item.id, firedAt, { ok: true }, undefined, target, target));
      await memory.sessions.appendScheduleRunRecord(target, routine.title, requiredFixture(persisted.runs?.at(-1)));
    }
    expect(memory.sessions.listScheduleRunRecords(target).map(({ run }) => run.firedAt)).toEqual(laterFires);

    await store.load();
    restarted.load();
    const startup = wire(run, chats, store, undefined, restarted);
    await startup.ready;
    expect(startup.appendScheduleRunRecord).toHaveBeenCalledExactlyOnceWith(
      target, routine.title, expect.objectContaining({ firedAt: strandedAt }),
    );
    const nextStartup = wire(run, chats, store, undefined, restarted);
    await nextStartup.ready;
    expect(nextStartup.appendScheduleRunRecord).not.toHaveBeenCalled();
    expect(restarted.sessions.listScheduleRunRecords(target).map(({ run }) => run.firedAt))
      .toEqual([...laterFires, strandedAt]);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    memory.sessions.closeSearchIndex();
    restarted.sessions.closeSearchIndex();
  }
}));

it.each(["during the turn", "before startup recovery"] as const)("delivers to the fire's chat after a relink %s", (relinkAt) => withRoutinesStore(async ({ store, dir }) => {
  const owner = "22222222-2222-4222-8222-222222222222";
  const replacement = "33333333-3333-4333-8333-333333333333";
  const chats = { [owner]: {}, [replacement]: {} };
  const memory = new MemoryManager({ aveDir: dir });
  memory.load();
  const entered = deferred<void>();
  const finish = deferred<void>();
  const run = vi.fn(async () => {
    entered.resolve();
    await finish.promise;
    return { summary: "Done", sessionId: owner };
  });
  try {
    await memory.sessions.saveSession(owner, []);
    await memory.sessions.saveSession(replacement, []);
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      title: routine.title, prePrompt: "check the build", targetSessionId: owner, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const fired = requiredFixture(await store.markFired(item.id));
    const firedAt = requiredFixture(fired.lastFiredAt);
    if (relinkAt === "during the turn") {
      const live = wire(run, chats, store, undefined, memory);
      await live.ready;
      requiredFixture(live.handlers.llm)({ routine: { ...fired } });
      await entered.promise;
      try {
        await store.edit(item.id, { targetSessionId: replacement });
      } finally {
        finish.resolve();
      }
      await live.sentOn(ROUTINES.fired);
      expect(run).toHaveBeenCalledOnce();
    } else {
      await store.recordRunOutcome(item.id, firedAt, { ok: true }, undefined, owner, owner);
      expect(memory.sessions.listScheduleRunRecords(owner)).toEqual([]);
      await store.edit(item.id, { targetSessionId: replacement });
      await store.load();
    }
    expect(store.list().find((entry) => entry.id === item.id)).toMatchObject({
      targetSessionId: replacement, runs: [expect.objectContaining({ firedAt, owningChatId: owner })],
    });
    if (relinkAt === "during the turn") {
      expect(memory.sessions.listScheduleRunRecords(owner).map((row) => row.run.firedAt)).toEqual([firedAt]);
    }
    const restartRun = vi.fn(async () => ({ summary: "Unexpected run" }));
    const restarted = wire(restartRun, chats, store, undefined, memory);
    await restarted.ready;
    expect(restarted.appendScheduleRunRecord).toHaveBeenCalledTimes(relinkAt === "before startup recovery" ? 1 : 0);
    expect(memory.sessions.listScheduleRunRecords(owner).map((row) => row.run.firedAt)).toEqual([firedAt]);
    expect(memory.sessions.listScheduleRunRecords(replacement)).toEqual([]);
    expect(restartRun).not.toHaveBeenCalled();
  } finally {
    memory.sessions.closeSearchIndex();
  }
})());

it("keeps a missing-plugin skip from an unlinked fire out of a subsequently linked chat", withRoutinesStore(async ({ store, dir }) => {
  const chat = "22222222-2222-4222-8222-222222222222";
  const memory = new MemoryManager({ aveDir: dir });
  memory.load();
  try {
    await memory.sessions.saveSession(chat, []);
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      title: routine.title, prePrompt: "check the build", schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const run = vi.fn(async () => ({ summary: "Unexpected run" }));
    const live = wire(run, { [chat]: {} }, store, undefined, memory);
    const skipped = requiredFixture(await store.markPluginsMissing(item.id, ["missing-plugin"], new Date().toISOString()));
    requiredFixture(live.handlers.skipped)(skipped);
    expect(live.appendScheduleRunRecord).not.toHaveBeenCalled();

    await store.edit(item.id, { targetSessionId: chat });
    await store.load();
    expect(store.list().find((entry) => entry.id === item.id)).toMatchObject({
      targetSessionId: chat, runs: [{ status: "skipped", reason: { code: "plugins-missing" }, owningChatId: null }],
    });
    const restarted = wire(run, { [chat]: {} }, store, undefined, memory);
    await restarted.ready;
    expect(restarted.appendScheduleRunRecord).not.toHaveBeenCalled();
    expect(memory.sessions.listScheduleRunRecords(chat)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  } finally {
    memory.sessions.closeSearchIndex();
  }
}));

it.each([false, true])("delivers a deleted in-flight routine once (restart required: %s)", (restart) => withRoutinesStore(async ({ store, dir }) => {
  const target = "22222222-2222-4222-8222-222222222222";
  const chats = { [target]: {} };
  const memory = new MemoryManager({ aveDir: dir });
  const entered = deferred<void>();
  const finish = deferred<void>();
  const run = vi.fn(async () => {
    entered.resolve();
    await finish.promise;
    return { summary: "Done", sessionId: target };
  });
  try {
    await memory.sessions.saveSession(target, []);
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      title: routine.title, prePrompt: "check the build", targetSessionId: target, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const live = wire(run, chats, store, undefined, memory);
    await live.ready;
    if (restart) live.appendScheduleRunRecord.mockRejectedValue(new Error("Transcript unavailable"));
    const fired = requiredFixture(await store.markFired(item.id));
    requiredFixture(live.handlers.llm)({ routine: { ...fired } });
    await entered.promise;
    try {
      // This is the removal invoked when the undo window expires.
      expect(await removeRoutineWithRuns({ routinesStore: store, memoryManager: memory, endSessionScope: vi.fn() }, item.id)).toBe(true);
      expect(store.list()).toEqual([]);
    } finally {
      finish.resolve();
    }
    await live.sentOn(ROUTINES.fired);
    expect(memory.sessions.listScheduleRunRecords(target)).toHaveLength(restart ? 0 : 1);

    const reopened = new RoutinesStore(join(dir, "routines.json"));
    await reopened.load();
    expect(reopened.list()).toEqual([]);
    expect(reopened.listPendingChatDeliveries()).toHaveLength(restart ? 1 : 0);
    await wire(run, chats, reopened, undefined, memory).ready;
    await wire(run, chats, reopened, undefined, memory).ready;
    expect(reopened.listPendingChatDeliveries()).toEqual([]);
    expect(memory.sessions.listScheduleRunRecords(target)).toEqual([
      expect.objectContaining({ run: expect.objectContaining({ firedAt: fired.lastFiredAt, owningChatId: target, status: "done" }) }),
    ]);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    memory.sessions.closeSearchIndex();
  }
})());

it("gives two fires admitted before the first link one chat and recreates it after a headless delete", withRoutinesStore(async ({ store, dir }) => {
  const memory = new MemoryManager({ aveDir: dir });
  memory.sessions.setSessionDeletingHandler((id, remove) => store.deleteChat(id, remove, () => memory.sessions.hasSessionTranscript(id)));
  const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
    title: "Morning check", prePrompt: "Check the build", schedule: { at: futureIso(), repeat: { kind: "daily" } },
  });
  const entered = deferred<void>();
  const release = deferred<void>();
  const run = vi.fn(async (input: Record<string, unknown>) => ({ summary: "Done", sessionId: String(input.targetSessionId) }));
  run.mockImplementationOnce(async (input) => {
    entered.resolve();
    await release.promise;
    return { summary: "First", sessionId: String(input.targetSessionId) };
  });
  const live = wire(run, {}, store, undefined, memory);
  try {
    await live.ready;
    const first = requiredFixture(await store.markFired(item.id));
    const second = requiredFixture(await store.markFired(item.id));
    expect(first.targetSessionId).toBeUndefined();
    expect(second.targetSessionId).toBeUndefined();
    const fire = requiredFixture(live.handlers.llm);
    fire({ routine: { ...first } });
    fire({ routine: { ...second } });
    await entered.promise;
    const chatId = requiredFixture(store.list()[0]?.targetSessionId);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(chatId))).toMatchObject({ sessionKind: "main", title: "Morning check", projectRoot: TEST_OWNER.projectRoot });
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(chatId))?.routineId).toBeUndefined();
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetSessionId: chatId }));
    release.resolve();
    await live.runsRecorded(2);
    expect(memory.sessions.listScheduleRunRecords(chatId)).toHaveLength(2);
    expect(run.mock.calls.map(([input]) => input.targetSessionId)).toEqual([chatId, chatId]);
    expect(store.list()[0]?.runs?.map((run) => run.owningChatId)).toEqual([chatId, chatId]);

    const reopened = new RoutinesStore(join(dir, "routines.json"));
    await reopened.load();
    expect(reopened.list()[0]?.targetSessionId).toBe(chatId);
    await memory.sessions.deleteSession(chatId);
    const third = requiredFixture(await store.markFired(item.id));
    expect(third.targetSessionId).toBeUndefined();
    fire({ routine: { ...third } });
    await live.runsRecorded(3);
    expect(run).toHaveBeenCalledTimes(3);
    const replacement = requiredFixture(store.list()[0]?.targetSessionId);
    expect(replacement).not.toBe(chatId);
    expect(memory.sessions.listScheduleRunRecords(replacement)).toHaveLength(1);
    expect(memory.sessions.hasSessionTranscript(chatId)).toBe(false);
    expect(memory.sessions.listScheduleRunRecords(replacement)[0]?.run).toMatchObject({ firedAt: third.lastFiredAt, owningChatId: replacement });
  } finally {
    release.resolve();
    memory.sessions.closeSearchIndex();
  }
}));

it("discards a late result after deleting its owner even after the schedule is relinked", withRoutinesStore(async ({ dir, store }) => {
  const memory = new MemoryManager({ aveDir: dir });
  const deleted = "22222222-2222-4222-8222-222222222222";
  const replacement = "33333333-3333-4333-8333-333333333333";
  const entered = deferred<void>();
  const release = deferred<void>();
  const run = vi.fn(async () => {
    entered.resolve();
    await release.promise;
    return { summary: "Done", sessionId: deleted };
  });
  try {
    memory.sessions.setSessionDeletingHandler((id, remove) => store.deleteChat(id, remove, () => memory.sessions.hasSessionTranscript(id)));
    for (const id of [deleted, replacement]) {
      await memory.sessions.saveSession(id, []);
      await memory.sessions.saveSessionMetadata(id, { sessionKind: "main" });
    }
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      prePrompt: "Check the build", targetSessionId: deleted, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const live = wire(run, {}, store, undefined, memory);
    await live.ready;
    const fired = requiredFixture(await store.markFired(item.id));
    requiredFixture(live.handlers.llm)({ routine: { ...fired } });
    await entered.promise;
    await memory.sessions.deleteSession(deleted);
    await store.edit(item.id, { targetSessionId: replacement });
    release.resolve();
    await live.sentOn(ROUTINES.fired);
    expect(store.list()[0]?.runs?.[0]?.owningChatId).toBe(deleted);
    expect(store.listPendingChatDeliveries()).toEqual([]);
    expect(live.appendScheduleRunRecord).not.toHaveBeenCalled();
    expect(memory.sessions.hasSessionTranscript(deleted)).toBe(false);
    expect(memory.sessions.listScheduleRunRecords(replacement)).toEqual([]);
  } finally {
    release.resolve();
    memory.sessions.closeSearchIndex();
  }
}));

it.each([false, true])("recovers an interrupted first fire after restart with partial chat deletion %s", (deletePartial) => withRoutinesStore(async ({ store, dir }) => {
  const memory = new MemoryManager({ aveDir: dir });
  const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
    title: "Morning check", prePrompt: "Check the build", schedule: { at: futureIso() },
  });
  const first = requiredFixture(await store.markFired(item.id));
  let reserved: string | undefined;
  const restarted = new MemoryManager({ aveDir: dir });
  try {
    await expect(store.createScheduleChat(item.id, async (id) => {
      reserved = id;
      await memory.sessions.saveSession(id, []);
      throw new Error("Interrupted before metadata");
    })).rejects.toThrow("Interrupted before metadata");
    const reopened = new RoutinesStore(join(dir, "routines.json"));
    const run = vi.fn(async (input: Record<string, unknown>) => ({ summary: "Done", sessionId: String(input.targetSessionId) }));
    const live = wire(run, {}, reopened, undefined, restarted);
    await live.ready;
    expect(reopened.list()[0]).toMatchObject({ lastFailure: { kind: "error", firedAt: first.lastFiredAt } });
    expect(reopened.list()[0]?.dismissedAt).toBeUndefined();
    const partial = requiredFixture(reserved);
    const afterDeletion = new RoutinesStore(join(dir, "routines.json"));
    if (deletePartial) {
      expect(restarted.sessions.listSessions()).toEqual(expect.arrayContaining([expect.objectContaining({ id: partial })]));
      restarted.sessions.setSessionDeletingHandler((id, remove) =>
        reopened.deleteChat(id, remove, () => restarted.sessions.hasSessionTranscript(id)));
      await restarted.sessions.deleteSession(partial);
    }
    const next = wire(run, {}, afterDeletion, undefined, restarted);
    await next.ready;
    const retry = requiredFixture(await afterDeletion.markFired(item.id));
    requiredFixture(next.handlers.llm)({ routine: { ...retry } });
    await next.sentOn(ROUTINES.fired);
    const target = requiredFixture(afterDeletion.list()[0]?.targetSessionId);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetSessionId: target }));
    expect(metadataIfReadable(restarted.sessions.readSessionMetadataStrict(target))?.title).toBe("Morning check");
    if (deletePartial) {
      expect(target).not.toBe(partial);
      const fresh = new MemoryManager({ aveDir: dir });
      expect(fresh.sessions.wasSessionDeleted(partial)).toBe(true);
      await expect(fresh.sessions.saveSession(partial, [])).rejects.toThrow("Conversation was deleted");
      expect(fresh.sessions.hasSessionTranscript(partial)).toBe(false);
    } else {
      expect(target).toBe(partial);
    }
  } finally {
    restarted.sessions.closeSearchIndex();
    memory.sessions.closeSearchIndex();
  }
})());

it("keeps a transcript-only chat linked across a temporary miss, fire and store restart", withRoutinesStore(async ({ store, dir }) => {
  const chat = "22222222-2222-4222-8222-222222222222";
  const memory = new MemoryManager({ aveDir: dir });
  const run = vi.fn(async () => ({ summary: "Done", sessionId: chat }));
  try {
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      prePrompt: "Check the build", targetSessionId: chat, schedule: { at: futureIso(), repeat: { kind: "daily" } },
    });
    const unavailable = wire(run, {}, store, undefined, memory);
    await unavailable.ready;
    const first = requiredFixture(await store.markFired(item.id));
    requiredFixture(unavailable.handlers.llm)({ routine: { ...first } });
    await unavailable.sentOn(ROUTINES.fired);
    expect(store.list()[0]).toMatchObject({ targetSessionId: chat, lastFailure: { firedAt: first.lastFiredAt } });
    expect(store.listPendingChatDeliveries()).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();

    await memory.sessions.saveSession(chat, []);
    expect(metadataIfReadable(memory.sessions.readSessionMetadataStrict(chat))).toBeNull();
    const reopened = new RoutinesStore(join(dir, "routines.json"));
    const recovered = wire(run, {}, reopened, undefined, memory);
    await recovered.ready;
    expect(reopened.list()[0]?.targetSessionId).toBe(chat);
    expect(reopened.listPendingChatDeliveries()).toEqual([]);
    expect(memory.sessions.listScheduleRunRecords(chat)[0]?.run).toMatchObject({ status: "failed", firedAt: first.lastFiredAt });
    const second = requiredFixture(await reopened.markFired(item.id));
    requiredFixture(recovered.handlers.llm)({ routine: { ...second } });
    await recovered.sentOn(ROUTINES.fired);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetSessionId: chat }));
    expect(memory.sessions.listScheduleRunRecords(chat).map(({ run }) => run.status)).toEqual(["failed", "done"]);
  } finally {
    memory.sessions.closeSearchIndex();
  }
}));
