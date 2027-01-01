import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { installNativeChatWindow, invokeNativeChatHandler } from "../../../__tests__/support/native-chat-window.js";
import { dialog } from "electron";
import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import { createConversationSurfaceRuntime } from "../../../engine/conversation-surface-runtime.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { deferred } from "../../../__tests__/support/deferred.js";
import type { WindowsHoldVerdict } from "../../../shared/windows-path-facts.js";
import { backgroundShellManager, BashTool } from "../../../tools/shell-tools.js";
import { buildHostShellExecutionPermitBinding, mintHostShellExecutionPermit, recordHostShellPolicyAuthorization } from "../../../permissions/host-shell-execution-permit.js";
import { getHostShellExecutionPlan } from "../../../permissions/sandbox-capability.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";

import { MemoryManager } from "../../../memory/memory-manager.js";
import { RoutineEngine } from "../../../routines/routine-engine.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { sessionHeldByOtherLoop } from "../../../boot/steps/conversation-wiring.js";
import { join } from "node:path";
import { startChatDeletionRecovery } from "../../../boot/chat-deletion-recovery.js";
import { mkdir, readFile, rmdir } from "node:fs/promises";
import { sessionStorePath } from "../../../shared/session-store-path.js";
import * as featureNamespace from "../../../main/storage/feature-namespace.js";
import { removeRoutineWithRuns, RoutinesStore } from "../../../main/routines-store.js";
import { TEST_OWNER, futureIso } from "../../../main/__tests__/routines-fixture.js";
import { withRoutinesStore } from "../../../main/__tests__/support/routines-store.js";
import { MADE_UP_PID, withoutRealSignals } from "../../../__tests__/support/made-up-child.js";

withoutRealSignals();

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); }) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const OPEN = "11111111-1111-4111-8111-111111111111";
withSourceHostResources();

const DELETED = "66666666-6666-4666-8666-666666666666";

describe("ave:chat:sessionDelete", () => {
  async function setup(loadedSession = OPEN, options?: { memory?: MemoryManager; store?: RoutinesStore; heldElsewhere?: (id: string) => boolean }) {
    const { registerChatHandlers } = await import("../chat.js");
    await installNativeChatWindow();
    const deleteSession = vi.fn(async (_id: string, _confirmedIds?: ReadonlySet<string>) => undefined);
    const listChatScheduleIds = vi.fn<(id: string) => string[]>(() => []);
    const sessions = options?.memory?.sessions;
    const store = options?.store;
    if (sessions && store) {
      sessions.setSessionDeletingHandler(async (id, removeArtifacts, ids) => {
        try {
          await store.deleteChat(id, removeArtifacts, () => sessions.hasSessionTranscript(id), ids);
        } finally {
          await store.pruneChatDeletionMarkers((referenced) => sessions.pruneSessionDeletionMarkers(referenced, id));
        }
      }, (id) => store.isChatDeletionPending(id));
    }
    vi.mocked(dialog.showMessageBox).mockClear();
    const surface = createConversationSurfaceRuntime();
    const discardDeletedSession = vi.fn();
    registerChatHandlers({
      conversationLoop: {
        deps: { sessionHeldElsewhere: options?.heldElsewhere },
        getSessionId: () => loadedSession,
        getSessionKind: () => "main",
        hasProvider: () => true,
        hasActiveTurn: () => false,
        abortCurrentTurn: vi.fn(),
        getHistory: () => ({ length: 0, getMessages: () => [] }),
        discardDeletedSession,
      },
      conversationSurfaceRuntime: surface,
      settingsService: { get: vi.fn((key?: string) => (key === "llm" ? fakeLlmSettings() : {})), patch: vi.fn(async () => undefined) },
      memoryManager: {
        sessions: options?.memory?.sessions ?? {
          loadMainActiveSessionState: vi.fn(() => null),
          markMainActiveFresh: vi.fn(async () => undefined),
          saveSessionMetadata: vi.fn(async () => undefined),
          tryTrackSessionDeletion: (_id: string, remove: () => Promise<unknown>) => remove(),
          getSessionListEntry: vi.fn(() => null),
          deleteSession,
        },
      },
      routinesStore: store ?? { listChatScheduleIds },
      getMainWindow: vi.fn(() => null),
    } as unknown as Parameters<typeof registerChatHandlers>[0]);
    const remove = (payload: unknown = { sessionId: DELETED }) =>
      invokeNativeChatHandler<Promise<unknown>>(handlers, CHANNELS.chat.sessionDelete, payload);
    return { deleteSession, discardDeletedSession, listChatScheduleIds, activity: surface.activity, remove };
  }

  it("removes a schedule's open run conversation through the delete core, and keeps it while a turn holds it", async () => {
    const { deleteSession, discardDeletedSession, activity } = await setup(DELETED);
    const routinesStore = { remove: vi.fn(async () => true) };
    const memoryManager = { sessions: {
      listSessionsByRoutine: () => [{ id: DELETED }] as ReturnType<MemoryManager["sessions"]["listSessionsByRoutine"]>,
      deleteSession: vi.fn(async () => undefined),
    } };
    const removeRoutine = () => removeRoutineWithRuns({ routinesStore, memoryManager, endSessionScope: vi.fn() }, "schedule");

    const turn = deferred<void>();
    const running = activity.trackTurn(() => turn.promise);
    await expect(removeRoutine()).resolves.toBe(true);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(memoryManager.sessions.deleteSession).not.toHaveBeenCalled();
    turn.resolve();
    await running;

    await expect(removeRoutine()).resolves.toBe(true);
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(DELETED, undefined);
    expect(discardDeletedSession).toHaveBeenCalledExactlyOnceWith(DELETED);
  });

  it("refuses deletion while a headless scheduled turn is writing the chat", withRoutinesStore(async ({ dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    await memory.sessions.saveSession(DELETED, []);
    const entered = deferred<void>();
    const release = deferred<void>();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ memoryManager: memory, headless: true }));
    const provider = {
      vendor: "openai" as const,
      async *streamTurn() {
        entered.resolve();
        await release.promise;
        yield { type: "text_delta" as const, text: "Scheduled result" };
        yield { type: "message_complete" as const };
      },
    };
    Object.assign(loop, { provider });
    const engine = new RoutineEngine({ createConversationLoop: () => loop });
    const { remove } = await setup(OPEN, { memory, heldElsewhere: sessionHeldByOtherLoop(() => engine.liveLoops(), () => undefined) });
    const running = engine.runRoutine({ id: "schedule", trigger: "schedule", targetSessionId: DELETED, prePrompt: "Check the build" });
    try {
      await Promise.race([entered.promise, running.then(() => { throw new Error("Routine ended before streaming"); })]);
      await expect(remove()).resolves.toEqual({ ok: false, error: "streaming-active" });
      release.resolve();
      await running;
      expect(memory.sessions.loadSession(DELETED)).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: "Scheduled result" }),
      ]));
      await expect(remove()).resolves.toEqual({ ok: true, wasLoaded: false });
      await expect(memory.sessions.saveSession(DELETED, [])).rejects.toThrow("Conversation was deleted");
      await expect(memory.sessions.appendSessionProgress(DELETED, [])).rejects.toThrow("Conversation was deleted");
      expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(false);
    } finally {
      release.resolve();
      await running;
      memory.sessions.closeSearchIndex();
    }
  }));

  it("keeps the chat on a failed schedule write and durably removes the schedule on retry", withRoutinesStore(async ({ store, dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    try {
      await memory.sessions.saveSession(DELETED, []);
      const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
        targetSessionId: DELETED, schedule: { at: futureIso(), repeat: { kind: "daily" } },
      });
      const { remove } = await setup(OPEN, { memory, store });
      const write = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(new Error("disk full"));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
      await expect(remove()).resolves.toEqual({ ok: false, error: "session-delete-failed" });
      write.mockRestore();
      expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(true);
      const reopened = new RoutinesStore(join(dir, "routines.json"));
      await reopened.load();
      expect(reopened.list()[0]).toMatchObject({ id: item.id, targetSessionId: DELETED });

      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
      await expect(remove()).resolves.toEqual({ ok: true, wasLoaded: false });
      expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(false);
      await reopened.load();
      expect(reopened.list()).toEqual([]);
    } finally {
      memory.sessions.closeSearchIndex();
    }
  }));

  it.each(["keep", "delete"] as const)("rolls back the %s choice if removing chat artifacts fails", (choice) => withRoutinesStore(async ({ store, dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    const path = join(dir, "routines.json");
    try {
      await memory.sessions.saveSession(DELETED, []);
      const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
        targetSessionId: DELETED, schedule: { at: futureIso() },
      });
      await store.recordRunOutcome(item.id, new Date().toISOString(), { ok: true }, undefined, DELETED, DELETED, "Chat");
      const deliveries = store.listPendingChatDeliveries();
      expect(deliveries).toHaveLength(1);
      const { remove } = await setup(OPEN, { memory, store });
      await mkdir(join(sessionStorePath(dir), `${DELETED}.meta.json`));
      const sessions = memory.sessions as unknown as { deleteSessionArtifacts: (id: string) => Promise<void> };
      const removeArtifacts = sessions.deleteSessionArtifacts.bind(sessions);
      const seenIntents: unknown[] = [];
      vi.spyOn(sessions, "deleteSessionArtifacts").mockImplementationOnce(async (id) => {
        seenIntents.push(JSON.parse(await readFile(path, "utf8")).pendingChatDeletions);
        await removeArtifacts(id);
      });
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: choice === "keep" ? 1 : 2, checkboxChecked: false });
      await expect(remove()).resolves.toEqual({ ok: false, error: "session-delete-failed" });
      expect(seenIntents).toEqual([[{
        chatId: DELETED, choice, scheduleIds: [item.id], ...(choice === "delete" ? { deleteScheduleIds: [item.id] } : {}),
      }]]);
      expect(JSON.parse(await readFile(path, "utf8")).pendingChatDeletions).toBeUndefined();
      const reopened = new RoutinesStore(path);
      await reopened.load();
      expect(reopened.list()).toMatchObject([{ id: item.id, targetSessionId: DELETED }]);
      expect(reopened.listPendingChatDeliveries()).toEqual(deliveries);
      expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(true);
      expect(memory.sessions.wasSessionDeleted(DELETED)).toBe(false);
      await expect(memory.sessions.saveSession(DELETED, [])).resolves.toBeUndefined();
    } finally {
      memory.sessions.closeSearchIndex();
    }
  })());

  it("includes a partly provisioned chat in the confirmation and removes its schedule", withRoutinesStore(async ({ store, dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    try {
      const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
        schedule: { at: futureIso() },
      });
      await store.markFired(item.id);
      let chatId = "";
      await expect(store.createScheduleChat(item.id, async (id) => {
        chatId = id;
        await memory.sessions.saveSession(id, []);
        throw new Error("Interrupted after transcript write");
      })).rejects.toThrow("Interrupted after transcript write");
      expect(store.list()[0]?.targetSessionId).toBeUndefined();
      const reopened = new RoutinesStore(join(dir, "routines.json"));
      await reopened.load();
      const { remove } = await setup(OPEN, { memory, store: reopened });
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
      await expect(remove({ sessionId: chatId })).resolves.toEqual({ ok: true, wasLoaded: false });
      expect(vi.mocked(dialog.showMessageBox).mock.calls[0]?.at(-1)).toMatchObject({
        buttons: [expect.any(String), expect.any(String), expect.any(String)],
      });
      await store.load();
      expect(store.list()).toEqual([]);
      expect(memory.sessions.hasSessionTranscript(chatId)).toBe(false);
    } finally {
      memory.sessions.closeSearchIndex();
    }
  }));

  it.each([[true, false], [false, false], [true, true], [false, true]] as const)("recovers a durable delete choice (survives %s, locked %s)", (survives, locked) => withRoutinesStore(async ({ store, dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    const restarted = new MemoryManager({ aveDir: dir });
    const path = join(dir, "routines.json");
    try {
      await memory.sessions.saveSession(DELETED, []);
      const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
        targetSessionId: DELETED, schedule: { at: futureIso() },
      });
      await store.recordRunOutcome(item.id, new Date().toISOString(), { ok: true }, undefined, DELETED, DELETED, "Chat");
      const deliveries = store.listPendingChatDeliveries();
      const { remove } = await setup(OPEN, { memory, store });
      if (survives) {
        vi.spyOn(memory.sessions as unknown as { deleteSessionArtifacts: () => Promise<void> }, "deleteSessionArtifacts")
          .mockRejectedValueOnce(new Error("Artifact removal failed"));
      }
      const writeIntent = featureNamespace.writeAuthorityFileAtomicAtPath;
      const write = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath")
        .mockImplementationOnce(writeIntent).mockRejectedValue(new Error("Settlement write failed"));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
      try {
        await expect(remove()).resolves.toEqual({ ok: false, error: "session-delete-failed" });
      } finally {
        write.mockRestore();
      }
      expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(survives);
      expect(store.list()).toMatchObject([{ id: item.id, chatDeletionStatus: "failed" }]);
      expect(store.list()[0]?.targetSessionId).toBe(survives ? DELETED : undefined);
      expect(store.listPendingChatDeliveries()).toEqual([]);
      const reopened = new RoutinesStore(path);
      await reopened.load();
      if (locked) {
        const lock = join(sessionStorePath(dir), `${DELETED}.jsonl.lock`);
        await mkdir(lock);
        const reportFailure = vi.fn(async () => {});
        const recovery = startChatDeletionRecovery(reopened, restarted.sessions, { reportFailure });
        try {
          await recovery.ready;
          expect(reopened.isChatDeletionPending(DELETED)).toBe(true);
          expect(reopened.listPendingChatDeliveries()).toEqual([]);
          await restarted.sessions.saveSession(OPEN, []);
          expect(restarted.sessions.hasSessionTranscript(OPEN)).toBe(true);
          const pending = JSON.parse(await readFile(path, "utf8")).pendingChatDeletions;
          expect(pending).toMatchObject([{ chatId: DELETED }]);
          expect(pending[0].recoveryAttempts ?? 0).toBe(0);
        } finally {
          await rmdir(lock);
          await recovery.settled;
        }
        expect(reportFailure).not.toHaveBeenCalled();
        expect(reopened.isChatDeletionPending(DELETED)).toBe(false);
      } else {
        await reopened.recoverChatDeletions((id, reserve) => restarted.sessions.recoverSessionDeletion(id, { reserve }), (id) => restarted.sessions.hasSessionTranscript(id));
      }
      expect(JSON.parse(await readFile(path, "utf8")).pendingChatDeletions).toBeUndefined();
      expect(reopened.list().map(({ id }) => id)).toEqual(survives ? [item.id] : []);
      expect(reopened.listPendingChatDeliveries()).toEqual(survives ? deliveries : []);
      expect(restarted.sessions.wasSessionDeleted(DELETED)).toBe(!survives && !locked);
      expect(restarted.sessions.hasSessionTranscript(DELETED)).toBe(survives);
    } finally {
      restarted.sessions.closeSearchIndex();
      memory.sessions.closeSearchIndex();
    }
  })());

  it.each([false, true])("retries settlement without restarting when the rename landed: %s", (renamed) => withRoutinesStore(async ({ dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    const writeIntent = featureNamespace.writeAuthorityFileAtomicAtPath;
    const store = new RoutinesStore(join(dir, "routines.json"),
      (id) => memory.sessions.wasSessionDeleted(id), (id) => memory.sessions.hasSessionTranscript(id));
    try {
      await memory.sessions.saveSession(DELETED, []);
      const input = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
        targetSessionId: DELETED, schedule: { at: futureIso() },
      } as const;
      const item = await store.add(input);
      const { remove } = await setup(OPEN, { memory, store });
      const firstFailure = deferred<void>();
      const write = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(writeIntent)
        .mockImplementationOnce(async (...args) => {
          if (renamed) await writeIntent(...args);
          firstFailure.resolve();
          throw new Error("Settlement write failed");
        });
      const deleting = remove();
      try {
        await firstFailure.promise;
        expect(memory.sessions.hasSessionTranscript(DELETED)).toBe(false);
        expect(memory.sessions.wasSessionDeleted(DELETED)).toBe(true);
        expect(store.list()[0]).toMatchObject({ id: item.id, chatDeletionStatus: "finalizing" });
        expect(store.list()[0]?.targetSessionId).toBeUndefined();
        await expect(memory.sessions.saveSession(DELETED, [])).rejects.toThrow("Conversation was deleted");
        await expect(deleting).resolves.toEqual({ ok: true, wasLoaded: false });
        expect(write).toHaveBeenCalledTimes(3);
        expect(store.list()[0]?.chatDeletionStatus).toBeUndefined();
        expect(store.list()[0]?.targetSessionId).toBeUndefined();
        expect(memory.sessions.wasSessionDeleted(DELETED)).toBe(false);
        await expect(store.add(input)).rejects.toThrow("chat-not-found");
        await store.recordRunOutcome(item.id, new Date().toISOString(), { ok: true }, undefined, DELETED, DELETED, "Chat");
        expect(store.listPendingChatDeliveries()).toEqual([]);
        expect(await store.markFired(item.id)).not.toBeNull();
      } finally {
        await deleting;
        write.mockRestore();
      }
    } finally {
      memory.sessions.closeSearchIndex();
    }
  })());

  it.each([1, 2])("applies the single-chat confirmation choice %s", async (response) => {
    const { remove, listChatScheduleIds, deleteSession } = await setup();
    listChatScheduleIds.mockImplementation((id) => id === DELETED ? ["schedule-a"] : []);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response, checkboxChecked: false });
    await expect(remove({ sessionId: DELETED, deleteSchedules: true })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(dialog.showMessageBox).mock.calls[0]?.at(-1)).toMatchObject({
      buttons: [expect.any(String), expect.any(String), expect.any(String)],
    });
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(DELETED, response === 2 ? new Set(["schedule-a"]) : undefined);
  });

  it("names the conversation it is about to delete in the confirmation", withRoutinesStore(async ({ dir }) => {
    const memory = new MemoryManager({ aveDir: dir });
    try {
      await memory.sessions.saveSession(DELETED, [{ role: "user", content: "결제 버그 고치기" }] as never);
      const { remove } = await setup(OPEN, { memory });
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      await expect(remove({ sessionId: DELETED })).resolves.toEqual({ ok: false, canceled: true });
      expect(vi.mocked(dialog.showMessageBox).mock.calls[0]?.at(-1)).toMatchObject({ message: expect.stringContaining("결제 버그 고치기") });
    } finally {
      memory.sessions.closeSearchIndex();
    }
  }));

  it("tells a main-side caller which conversations a turn holds: the open one mid-turn, or one held by another loop", async () => {
    const elsewhere = "44444444-4444-4444-8444-444444444444";
    const { activity } = await setup(OPEN, { heldElsewhere: (id) => id === elsewhere });
    const { isConversationHeldByTurn } = await import("../chat.js");
    expect(isConversationHeldByTurn(OPEN)).toBe(false);
    expect(isConversationHeldByTurn(DELETED)).toBe(false);
    expect(isConversationHeldByTurn(elsewhere)).toBe(true);
    const finish = deferred<void>();
    const turn = activity.trackTurn(() => finish.promise);
    try {
      expect(isConversationHeldByTurn(OPEN)).toBe(true);
      expect(isConversationHeldByTurn(DELETED)).toBe(false);
    } finally {
      finish.resolve();
      await turn;
    }
    expect(isConversationHeldByTurn(OPEN)).toBe(false);
  });

  it("uses one confirmation for bulk delete and limits it to the confirmed schedules", async () => {
    const { remove, listChatScheduleIds, deleteSession } = await setup();
    const other = "33333333-3333-4333-8333-333333333333";
    listChatScheduleIds.mockImplementation((id) => id === DELETED ? ["schedule-a"] : ["schedule-b"]);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
    await expect(remove({ sessionIds: [DELETED, other, DELETED] })).resolves.toEqual({
      ok: true,
      results: [DELETED, other].map((sessionId) => ({ sessionId, ok: true, wasLoaded: false })),
    });
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenNthCalledWith(1, DELETED, new Set(["schedule-a"]));
    expect(deleteSession).toHaveBeenNthCalledWith(2, other, new Set(["schedule-b"]));
  });

  it("returns each bulk result when chat removal fails", async () => {
    const { remove, listChatScheduleIds, deleteSession } = await setup();
    listChatScheduleIds.mockImplementation((id) => id === DELETED ? ["schedule-a"] : []);
    deleteSession.mockRejectedValueOnce(new Error("Delete failed"));
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
    await expect(remove({ sessionIds: [DELETED, OPEN] })).resolves.toEqual({
      ok: true,
      results: [
        { sessionId: DELETED, ok: false, error: "session-delete-failed" },
        { sessionId: OPEN, ok: true, wasLoaded: true },
      ],
    });
  });

  it("leaves every chat and schedule intact when the bulk confirmation is canceled", async () => {
    const { remove, listChatScheduleIds, deleteSession } = await setup();
    listChatScheduleIds.mockImplementation((id) => id === DELETED ? ["schedule-a"] : []);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(remove({ sessionIds: [DELETED, OPEN] })).resolves.toEqual({ ok: false, canceled: true });
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("stops the held shell and waits for its verdict before deleting the transcript", async () => {
    const { deleteSession, remove } = await setup();
    const verdict = deferred<WindowsHoldVerdict>();
    const stopping = deferred<void>();
    const stop = vi.fn(() => { stopping.resolve(); return verdict.promise; });
    const child = new EventEmitter() as ChildProcess;
    backgroundShellManager.register({ child, sessionId: DELETED, command: "work", startedAt: "t", held: { stop, verdict: verdict.promise } });
    const deletion = remove();
    try {
      await Promise.race([deletion, stopping.promise]);
      expect(stop).toHaveBeenCalledOnce();
      expect(deleteSession).not.toHaveBeenCalled();
    } finally {
      verdict.resolve({ kind: "ok", stopped: false });
      child.emit("close", 130, null);
      await deletion;
      backgroundShellManager._resetForTest();
    }
    await expect(deletion).resolves.toEqual({ ok: true, wasLoaded: false });
    expect(deleteSession).toHaveBeenCalledWith(DELETED, undefined);
  });

  it("keeps the conversation while an unconfirmed held launcher has no exit evidence", async () => {
    const { activity, deleteSession, remove } = await setup(DELETED);
    const verdict = deferred<WindowsHoldVerdict>();
    const stop = vi.fn(() => { verdict.resolve({ kind: "unconfirmed" }); return verdict.promise; });
    const child = Object.assign(new EventEmitter(), { pid: MADE_UP_PID, exitCode: null, signalCode: null }) as unknown as ChildProcess;
    backgroundShellManager.register({ child, sessionId: DELETED, command: "work", startedAt: "t", held: { stop, verdict: verdict.promise } });
    try {
      await expect(remove()).resolves.toEqual({ ok: false, error: "shell-cleanup-unproven" });
      expect(activity.activeMutation()).toBeNull();
      await expect(remove()).resolves.toEqual({ ok: false, error: "shell-cleanup-unproven" });
      expect(deleteSession).not.toHaveBeenCalled();
      Object.assign(child, { exitCode: 125 });
      child.emit("exit", 125, null);
      await expect(remove()).resolves.toEqual({ ok: true, wasLoaded: true });
    } finally {
      verdict.resolve({ kind: "unconfirmed" });
      backgroundShellManager._resetForTest();
    }
  });

  it.runIf(process.platform === "win32")("keeps the conversation after a foreground shell stop deadline until launcher exit", async () => {
    const { activity, deleteSession, remove } = await setup(DELETED);
    const cwd = process.cwd();
    const input = { command: "printf work", executionMode: "host", justification: "Run the approved command", timeoutSeconds: 1 };
    const plan = getHostShellExecutionPlan("host");
    const toolUseId = "foreground-shell";
    const binding = buildHostShellExecutionPermitBinding({
      plan, toolName: "bash", toolUseId, rawInput: input, executionCwd: cwd, extraAllowedDirectories: [],
    });
    if (binding === undefined) throw new Error("Shell permit binding was not created");
    recordHostShellPolicyAuthorization(binding, undefined);
    const permit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
    const bound = deferred<void>();
    const verdict = deferred<WindowsHoldVerdict>();
    const stop = vi.fn(() => {
      setTimeout(() => verdict.resolve({ kind: "unconfirmed" }), TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
      return verdict.promise;
    });
    const launcher = Object.assign(new EventEmitter(), {
      pid: MADE_UP_PID, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
    });
    vi.mocked(spawn).mockReturnValueOnce(launcher as unknown as ChildProcess);
    const handoff = vi.spyOn(await import("../../../permissions/host-shell-execution-permit.js"), "withHostShellExecutionHandoff").mockImplementationOnce(async (_authorization, launch) => launch({
      bind() { bound.resolve(); return { stop, verdict: verdict.promise }; },
      launcherArgs: [], stdio: undefined, assertHeld() {}, dispose() {},
      command: (executable, args) => ({ executable, args: [...args] }),
    }));
    vi.useFakeTimers();
    const command = new BashTool().execute(input, {
      cwd, extraAllowedDirectories: [], metadata: { sessionId: DELETED, toolUseId },
      hostShellExecutionPlan: plan, hostShellExecutionPermit: permit,
    });
    try {
      await Promise.race([bound.promise, command.then((result) => { throw new Error(result.output); })]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
      await expect(command).resolves.toMatchObject({ isError: true, metadata: { timedOut: true, cwdPinUnconfirmed: true } });

      await expect(remove()).resolves.toEqual({ ok: false, error: "shell-cleanup-unproven" });
      expect(activity.activeMutation()).toBeNull();
      expect(deleteSession).not.toHaveBeenCalled();

      Object.assign(launcher, { exitCode: 125 });
      launcher.emit("exit", 125, null);
      await expect(remove()).resolves.toEqual({ ok: true, wasLoaded: true });
      expect(deleteSession).toHaveBeenCalledExactlyOnceWith(DELETED, undefined);
    } finally {
      verdict.resolve({ kind: "unconfirmed" });
      launcher.emit("close", 125, null);
      backgroundShellManager._resetForTest();
      handoff.mockRestore();
      vi.useRealTimers();
    }
  });
});
