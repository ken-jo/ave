import { holdUntilSettingsRead, settingsWereRead } from "../../../data/settings-read-state.js";
import type { TurnCallbacks } from "../../../engine/turn/types.js";
import { turnExtensionPolicyContext } from "../../../shared/turn-extension-policy.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { BrokerOwnedSessionCleanupError } from "../../../engine/conversation-loop.js";
import { createChatGroupLifecycle } from "../../../boot/chat-group-lifecycle.js";
import type { ConversationLoop } from "../../../engine/conversation-loop.js";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { mkdir, mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { tmpdir } from "node:os";
import * as fileMentionContext from "../../handlers/file-mention-context.js";
import { formatFileMentionReference } from "../../../shared/file-mention-reference.js";
import { checkpointFileMutation, withCodeCheckpoint } from "../../../memory/code-checkpoints.js";
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { sessionUuid } from "../../../__tests__/support/session-uuid.js";
import { CHANNELS, MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { SessionGoalStore } from "../../../main/session-goal-store.js";
import type { SessionGoal } from "../../../shared/session-goal.js";
import { approvalSurfaceRegistry } from "../../../permissions/approval-surface-registry.js";
import { installNativeChatWindow, nativeChatFrameEvent } from "../../../__tests__/support/native-chat-window.js";
import { isOwnersConnection, isRemoteControllerBoundToSession, type RemoteControllerAuthority } from "../../../shared/chat-origin.js";
import type { ConversationInputReply } from "../../../shared/conversation-input-command.js";
import { SessionMetadataUnreadableError } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

// What preload sends once it consumed the click's gesture token: main runs a replay as the user's turn only with it.
const KEYBOARD_GESTURE = { inputOrigin: "user-keyboard", userActivation: true } as const;

const turnReviewOverride = vi.hoisted(() => ({
  run: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}));

vi.mock("../../../memory/code-checkpoints.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../memory/code-checkpoints.js")>();
  return {
    ...actual,
    getTurnChangeReview: (...args: Parameters<typeof actual.getTurnChangeReview>) =>
      turnReviewOverride.run
        ? turnReviewOverride.run(...args) as ReturnType<typeof actual.getTurnChangeReview>
        : actual.getTurnChangeReview(...args),
  };
});

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

// Releasing a group must end its stream to the desktop.
const unsubscribes: ReturnType<typeof vi.fn>[] = [];
const replaceDamagedMetadata = vi.fn(async () => "/copy.bak");
vi.mock("../../../boot/desktop-turn-stream.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../boot/desktop-turn-stream.js")>();
  return {
    ...actual,
    desktopTurnStream: (...args: Parameters<typeof actual.desktopTurnStream>) => {
      const spy = vi.fn(actual.desktopTurnStream(...args));
      unsubscribes.push(spy);
      return spy;
    },
  };
});

const runtimes: import("../../../engine/conversation-surface-runtime.js").ConversationSurfaceRuntime[] = [];
vi.mock("../../../engine/conversation-surface-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../engine/conversation-surface-runtime.js")>();
  return {
    ...actual,
    createConversationSurfaceRuntime: (...args: Parameters<typeof actual.createConversationSurfaceRuntime>) => {
      const runtime = actual.createConversationSurfaceRuntime(...args);
      runtimes.push(runtime);
      return runtime;
    },
  };
});

type FakeLoop = {
  deps: Pick<ConversationLoop["deps"], "sessionHeldElsewhere">;
  id: string;
  sessionId: string;
  hasProvider: ReturnType<typeof vi.fn>;
  abortCurrentTurn: ReturnType<typeof vi.fn>;
  newConversation: ReturnType<typeof vi.fn>;
  discardDeletedSession: ReturnType<typeof vi.fn>;
  cleanupSession: ReturnType<typeof vi.fn>;
  runSessionTransition: ReturnType<typeof vi.fn>;
  isSessionTransitioning: () => boolean;
  getSessionId: () => string;
  getSessionEpoch: () => number;
  getSessionKind: () => "main";
  getSessionRoutineId: () => null;
  getSessionRoutineTitle: () => null;
  getSessionProjectRoot: () => undefined;
  getSessionProjectName: () => undefined;
  getSessionProjectIsDefault: () => false;
  getSessionExecutionCwd: () => string;
  getTurnAdditionalDirectories: () => readonly string[];
  hasActiveTurn: () => boolean;
  getHistory: () => {
    length: number;
    getMessages: () => unknown[];
    truncate: (count: number) => void;
    restore: () => void;
  };
  refreshProvider: () => Promise<void>;
  whenProviderReady: () => Promise<void>;
  replaceSession: (sessionId: string) => void;
  resetAndResume: ReturnType<typeof vi.fn>;
  getSessionProjectContext: () => { projectRoot?: string };
};

function fakeLoop(id: string, seed: unknown[] = []): FakeLoop {
  // Truncation must remove rows so cutting the wrong tile cannot pass.
  let messages = [...seed];
  let transitioning = false;
  let sessionEpoch = 0;
  const loop: FakeLoop = {
    deps: {},
    id,
    sessionId: sessionUuid(`session-of-${id}`),
    hasProvider: vi.fn(() => id !== MAIN_CHAT_GROUP_ID),
    abortCurrentTurn: vi.fn(),
    newConversation: vi.fn(async () => undefined),
    discardDeletedSession: vi.fn(),
    cleanupSession: vi.fn(async () => undefined),
    runSessionTransition: vi.fn(async (_reason: string, operation: (lease: object) => unknown) => {
      if (transitioning) throw new Error("conversation-loop:session-transition-in-progress");
      transitioning = true;
      try {
        return await operation({});
      } finally {
        transitioning = false;
      }
    }),
    isSessionTransitioning: vi.fn(() => transitioning),
    getSessionId: () => loop.sessionId,
    getSessionEpoch: () => sessionEpoch,
    getSessionKind: () => "main",
    getSessionRoutineId: () => null,
    getSessionRoutineTitle: () => null,
    getSessionProjectRoot: () => undefined,
    getSessionProjectName: () => undefined,
    getSessionProjectIsDefault: () => false,
    getSessionExecutionCwd: () => `/projects/${id}`,
    getTurnAdditionalDirectories: () => [],
    hasActiveTurn: () => false,
    getHistory: () => ({
      length: messages.length,
      getMessages: () => messages,
      truncate: (count: number) => { messages = messages.slice(0, count); },
      restore: () => {},
    }),
    refreshProvider: async () => {},
    whenProviderReady: async () => {},
    getSessionProjectContext: vi.fn(() => ({ projectRoot: `/projects/${id}` })),
    replaceSession: (sessionId: string) => {
      loop.sessionId = sessionId;
      sessionEpoch += 1;
    },
    resetAndResume: vi.fn(async (sessionId: string) => {
      loop.replaceSession(sessionId);
      return { ok: true, compacted: false, compactedAt: null, removedMessageCount: 0 };
    }),
  };
  return loop;
}

function runFakeTransition<T>(
  loop: FakeLoop,
  reason: string,
  operation: () => Promise<T>,
): Promise<T> {
  const run = loop.runSessionTransition as unknown as (
    transitionReason: string,
    body: (lease: object) => Promise<T>,
  ) => Promise<T>;
  return run(reason, operation);
}

type RendererEvents = Record<string, ((...args: unknown[]) => void)[]>;

async function registerWithGroups(
  window?: {
    isDestroyed: () => boolean;
    webContents: { on: (name: string, fn: (...args: unknown[]) => void) => void };
  },
  groupSeed?: unknown[],
  approvalGate?: object,
) {
  const appState = await import("../../../main/app-state.js");
  if (window && !appState.mainWindowForContents(window.webContents)) await installNativeChatWindow(window);
  const { createConversationSurfaceRuntime } = await import("../../../engine/conversation-surface-runtime.js");
  const main = fakeLoop(MAIN_CHAT_GROUP_ID, [
    { role: "user", content: "from main", meta: { messageId: "main-q1" } },
    { role: "assistant", content: "main answer", meta: { messageId: "main-a1" } },
  ]);
  const groups = new Map<string, FakeLoop>();
  const onLoopCleaned = vi.fn((_id: string) => {});
  const issued = new Map<string, number>();
  const createGroupLoop = vi.fn((id: string) => {
    const previous = issued.get(id) ?? 0;
    issued.set(id, previous + 1);
    const loop = fakeLoop(id, previous === 0 ? groupSeed ?? [] : []);
    if (previous > 0) loop.sessionId = sessionUuid(`session-of-${id}-${previous}`);
    loop.cleanupSession.mockImplementation(async () => {
      onLoopCleaned(id);
      if (groups.get(id) === loop) groups.delete(id);
    });
    groups.set(id, loop);
    return loop;
  });
  const lifecycle = createChatGroupLifecycle((id) => createGroupLoop(id === MAIN_CHAT_GROUP_ID ? "in the first tile" : id) as unknown as ConversationLoop);
  const { registerChatHandlers } = await import("../chat.js");
  const memoryManager = {
    sessions: {
      loadMainActiveSessionState: vi.fn(() => null),
      markMainActiveFresh: vi.fn(async () => undefined),
      markMainActiveResume: vi.fn(async () => undefined),
      saveSessionMetadata: vi.fn(async () => undefined),
      updateSessionMetadata: vi.fn(async () => undefined),
      readSessionMetadataStrict: vi.fn((_id: string) => storedMetadata(null)),
      replaceDamagedMetadata,
      saveSession: vi.fn(async () => undefined),
      pruneCheckpointsDiscardedByRewind: vi.fn(async () => undefined),
      listSessions: vi.fn(() => []),
      tryTrackSessionDeletion: (_id: string, remove: () => Promise<unknown>) => remove(),
      getSessionListEntry: vi.fn(() => null),
      deleteSession: vi.fn(async () => undefined),
    },
  };
  const goalDisk = new Map<string, SessionGoal | null>();
  const sessionGoalStore = new SessionGoalStore({
    load: (sessionId) => goalDisk.get(sessionId) ?? null,
    save: async (sessionId, goal) => { goalDisk.set(sessionId, goal); },
  });

  const surfaceRuntime = createConversationSurfaceRuntime();
  const deps = {
    conversationLoop: main,
    conversationSurfaceRuntime: surfaceRuntime,
    chatGroupLifecycle: lifecycle,
    settingsService: {
      get: vi.fn((key?: string) => (key === "llm" ? fakeLlmSettings() : {})),
      patch: vi.fn(async () => undefined),
    },
    memoryManager,
    sessionGoalStore,
    getMainWindow: vi.fn(() => window ?? null),
    ...(approvalGate && { approvalGate }),
  } as unknown as Parameters<typeof registerChatHandlers>[0];
  registerChatHandlers(deps);
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(nativeChatFrameEvent(), ...args);
  return { main, groups, createGroupLoop, onLoopCleaned, invoke, memoryManager, sessionGoalStore, lifecycle, deps, surfaceRuntime };
}

function fakeRenderer(): {
  window: {
    isDestroyed: () => boolean;
    isFocused: () => boolean;
    webContents: { on: (name: string, fn: (...args: unknown[]) => void) => void };
  };
  events: RendererEvents;
} {
  const events: RendererEvents = {};
  const on = (name: string, fn: (...args: unknown[]) => void) => { (events[name] ??= []).push(fn); };
  return { window: { isDestroyed: () => false, isFocused: () => true, webContents: { on } }, events };
}

withSourceHostResources();

describe("ave:chat:* with chat groups", () => {
  beforeEach(async () => {
    handlers.clear();
    unsubscribes.length = 0;
    runtimes.length = 0;
    turnReviewOverride.run = undefined;
    vi.clearAllMocks();
    await installNativeChatWindow();
  });

  it("refuses a send while the settings cannot be read, so the message stays in the composer", async () => {
    const { invoke, main } = await registerWithGroups();
    const runTurn = vi.fn();
    Object.assign(main, { runTurn });
    holdUntilSettingsRead("/ave/config/settings.json");
    try {
      await expect(invoke(CHANNELS.chat.send, { input: "Hello", ...KEYBOARD_GESTURE }, MAIN_CHAT_GROUP_ID))
        .resolves.toEqual({ ok: false, error: "settings-not-read" });
    } finally { settingsWereRead(); }
    expect(runTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses a send for the previous session without starting or interrupting a turn (%s)", async (interrupt) => {
    const { invoke, main } = await registerWithGroups();
    const expectedSessionId = main.getSessionId();
    main.replaceSession(sessionUuid("new-main-session"));
    const runTurn = vi.fn(async () => ({ text: "unexpected", toolCalls: [], stopReason: "end_turn" }));
    Object.assign(main, { runTurn });

    const result = await invoke(CHANNELS.chat.send, {
      input: "Draft for the previous conversation",
      ...KEYBOARD_GESTURE,
      expectedSessionId,
      interrupt,
    }, MAIN_CHAT_GROUP_ID);

    expect(result).toEqual({ ok: false, error: "session-mismatch" });
    expect(runTurn).not.toHaveBeenCalled();
    expect(main.abortCurrentTurn).not.toHaveBeenCalled();
  });

  it("refuses transcript copies from another frame, an unallocated tile or a mismatched live session", async () => {
    const { invoke, createGroupLoop, main } = await registerWithGroups();
    const channel = CHANNELS.transcript.transfer;
    const request = { action: "copy", sessionId: main.getSessionId(), text: "shown text" };
    const event = nativeChatFrameEvent();
    const refusal = { ok: false, error: "transfer-failed" } as const;
    const transfer = vi.spyOn(await import("../../../main/transcript-copy.js"), "transferTranscript")
      .mockImplementation(async (_input, _document, _window, current) =>
        current() ? { ok: true } : refusal);
    onTestFinished(() => { transfer.mockRestore(); });

    expect(await handlers.get(channel)!({ ...event, senderFrame: { url: event.senderFrame?.url } }, request, MAIN_CHAT_GROUP_ID)).toEqual(refusal);
    expect(await invoke(channel, request, "unused")).toEqual(refusal);
    expect(transfer).not.toHaveBeenCalled();
    expect(createGroupLoop).not.toHaveBeenCalled();

    expect(await invoke(channel, { ...request, sessionId: sessionUuid("other") }, MAIN_CHAT_GROUP_ID)).toEqual(refusal);
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(await invoke(channel, request, MAIN_CHAT_GROUP_ID)).toEqual({ ok: true });
    expect(transfer).toHaveBeenCalledTimes(2);
  });

  it("keeps a panel schedule unlinked when the model omits the link option", async () => {
    const { tempRoutinesStore, futureIso } = await import("../../../main/__tests__/routines-fixture.js");
    const { createRoutineScheduleTool } = await import("../../../tools/routine-schedule.js");
    const { toolExecutionContext } = await import("../../../tools/__tests__/tool-context-fixture.js");
    const { store, cleanup } = tempRoutinesStore();
    onTestFinished(cleanup);
    const { invoke, main } = await registerWithGroups();
    const sessionId = main.getSessionId();
    const tool = createRoutineScheduleTool(store, {
      projectRootForSession: () => process.cwd(),
      chatForSession: () => sessionId,
      removeRoutine: async () => false,
    });
    main.hasProvider.mockReturnValue(true);
    const runTurn = vi.fn(async (_input: string, callbacks: TurnCallbacks) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      callbacks.onInputAdmitted?.();
      const outcome = await tool.execute({ execution: "llm-session", schedule: { at: futureIso() }, prePrompt: "Check the build" },
        { ...toolExecutionContext(), metadata: { sessionId } });
      expect(outcome.isError).toBe(false);
      return { text: "Done", toolCalls: [], route: "llm", stopReason: "end_turn" };
    });
    Object.assign(main, { runTurn });
    await expect(invoke(CHANNELS.chat.sendRoutineRequest, "Check every day", false, MAIN_CHAT_GROUP_ID))
      .resolves.toEqual({ ok: false, error: "invalid-content" });
    expect(runTurn).not.toHaveBeenCalled();
    await invoke(CHANNELS.chat.sendRoutineRequest, "Check every day", true, MAIN_CHAT_GROUP_ID);
    // The app's request stands around what was typed.
    expect(runTurn).toHaveBeenLastCalledWith(expect.stringContaining("Check every day"), expect.anything(), expect.toSatisfy(() => true), expect.objectContaining({ typedText: [] }));
    const [panel] = store.list();
    expect(panel).toBeDefined();
    expect(panel?.targetSessionId).toBeUndefined();

    await invoke(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "Check every day", panel: true }, MAIN_CHAT_GROUP_ID);
    expect(store.list().find(({ id }) => id !== panel?.id)?.targetSessionId).toBe(sessionId);
  });

  it("acknowledges the completed turn once if its project sidecar is unreadable", async () => {
    const { SessionRepository } = await import("../../../memory/session-repository.js");
    const home = await mkdtemp(join(tmpdir(), "ave-project-sidecar-"));
    const sessions = new SessionRepository({ aveDir: home });
    onTestFinished(async () => {
      sessions.closeSearchIndex();
      await rm(home, { recursive: true, force: true });
    });
    const { main, invoke, memoryManager } = await registerWithGroups();
    const id = main.getSessionId();
    const sidecar = join(home, "sessions", `${id}.meta.json`);
    await writeFile(sidecar, "{");
    const update = vi.fn(sessions.updateSessionMetadata.bind(sessions));
    Object.assign(memoryManager.sessions, { updateSessionMetadata: update });
    main.hasProvider.mockReturnValue(true);
    const tool = vi.fn(async () => "Done");
    Object.assign(main, { runTurn: async (_input: string, callbacks: TurnCallbacks) => {
      callbacks.onInputAdmitted?.();
      const text = await tool();
      await sessions.saveSession(id, [{ role: "assistant", content: text }]);
      return { text, toolCalls: [], route: "llm", stopReason: "end_turn" };
    } });
    const result = await invoke(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "Run once" }, MAIN_CHAT_GROUP_ID);
    expect(result).toMatchObject({ text: "Done", stopReason: "end_turn" });
    expect(tool).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith(id);
    expect(sessions.loadSession(id)).toEqual([{ role: "assistant", content: "Done", meta: { messageId: expect.any(String) } }]);
    expect(await readFile(sidecar, "utf8")).toBe("{");
  });

  it("marks a queued row typed only with this window's keyboard proof", async () => {
    const { invoke, main } = await registerWithGroups();
    const id = MAIN_CHAT_GROUP_ID;
    vi.spyOn(main, "hasActiveTurn").mockReturnValue(true);
    Object.assign(main, { queueGuidanceWithDisposition: () => "no-active-turn" });
    const { snapshot } = await invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as Extract<ConversationInputReply, { ok: true }>;
    const add = (text: string, ...keyboard: true[]) =>
      invoke(CHANNELS.chat.queueInput, { kind: "add", mode: "queue", generation: snapshot.generation, text, typed: true }, id, ...keyboard) as Promise<ConversationInputReply>;
    await add("typed", true);
    expect(await add("claimed")).toMatchObject({ ok: true, snapshot: { rows: [{ text: "typed", typed: true }, { text: "claimed" }] } });
    const { snapshot: { rows } } = await invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as Extract<ConversationInputReply, { ok: true }>;
    expect(rows.map((row) => row.typed)).toEqual([true, undefined]);
  });

  describe("a message sent from the paired page while an answer runs", () => {
    async function answering() {
      const { createConversationCommandPort, createTailnetControllerActor } = await import("../../../main/conversation-command-port.js");
      const { invoke, main, deps, surfaceRuntime } = await registerWithGroups();
      main.hasProvider.mockReturnValue(true);
      const share = { current: true };
      const actor = createTailnetControllerActor("a".repeat(64), {
        pairedShare: { pairingId: crypto.randomUUID(), pairingEpoch: 1, shareId: crypto.randomUUID(), shareEpoch: 1, scope: crypto.randomUUID() },
        pairedShareGuard: { isCurrent: () => share.current, refreshCurrent: async () => share.current },
      });
      const port = createConversationCommandPort(deps, surfaceRuntime);
      const turns: { input: string; options: Record<string, unknown>; end: () => void }[] = [];
      Object.assign(main, { runTurn: (input: string, callbacks: TurnCallbacks, _signal: AbortSignal | undefined, options: Record<string, unknown>) => new Promise((resolve) => {
        callbacks.onInputAdmitted?.();
        turns.push({ input, options, end: () => { resolve({ text: "", toolCalls: [], route: "default", stopReason: "end_turn" }); } });
      }) });
      const queue = async (command: object) => await invoke(CHANNELS.chat.queueInput, command, MAIN_CHAT_GROUP_ID) as Extract<ConversationInputReply, { ok: true }>;
      const { snapshot: { generation } } = await queue({ kind: "snapshot" });
      void invoke(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "at the desk" }, MAIN_CHAT_GROUP_ID);
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      const fromPage = (input: string, mark: string, attachments?: unknown[]) => port.submit?.(actor, {
        kind: "message.send", payload: { input, ...(attachments && { attachments }) },
        publicTurn: { turnId: `tailnet-turn_${mark.repeat(43)}`, abortController: new AbortController() },
      });
      return { queue, turns, port, actor, share, fromPage, atDesk: (text: string) => queue({ kind: "add", mode: "queue", generation, text }) };
    }

    it("waits in the desk's list and runs in its turn with the page's own authority", async () => {
      const { queue, turns, port, actor, fromPage, atDesk } = await answering();
      expect(fromPage("from the phone", "A")).toMatchObject({ waiting: true });
      await atDesk("typed later");
      fromPage("again from the phone", "B");
      expect((await queue({ kind: "snapshot" })).snapshot.rows).toMatchObject([
        { text: "from the phone", mode: "queue", fromPage: true }, { text: "typed later" }, { text: "again from the phone", fromPage: true },
      ]);
      expect(port.ownTurn?.(actor)).toBeUndefined();
      const own = [];
      for (let index = 0; index < 4; index += 1) {
        await vi.waitFor(() => expect(turns).toHaveLength(index + 1));
        own.push(port.ownTurn?.(actor)?.at(-1));
        turns[index].end();
      }
      expect(own).toEqual([undefined, "A", undefined, "B"]);
      expect(turns.map(({ input, options }) => [input, options.inputOrigin, (options.remoteControllerAuthority as RemoteControllerAuthority | undefined)?.actorId])).toEqual([
        ["at the desk", "user-keyboard", undefined],
        ["from the phone", "tailnet-surface", actor.actorId],
        ["typed later", "queue-auto", undefined],
        ["again from the phone", "tailnet-surface", actor.actorId],
      ]);
      // The same origin and connection as a message that goes out at once: an address written in it opens as in typed-own-address.test.ts.
      expect(turns.map(({ options }) => isOwnersConnection(options.remoteControllerAuthority as RemoteControllerAuthority | undefined))).toEqual([false, true, false, true]);
      await vi.waitFor(async () => expect((await queue({ kind: "snapshot" })).snapshot.rows).toEqual([]));
    });

    it("does not run once the share has ended, and holds up nothing else", async () => {
      const { queue, turns, share, fromPage, atDesk } = await answering();
      fromPage("from the phone", "A");
      await atDesk("typed later");
      share.current = false;
      turns[0].end();
      await vi.waitFor(() => expect(turns.map(({ input }) => input)).toEqual(["at the desk", "typed later"]));
      expect((await queue({ kind: "snapshot" })).snapshot.rows).toMatchObject([{ text: "from the phone", delivery: { state: "paused", reason: "remote-controller-revoked" } }]);
      turns[1].end();
    });

    it("says why a message with an image cannot wait", async () => {
      const { queue, turns, fromPage } = await answering();
      expect(fromPage("look", "A", [{ type: "image" }])).toMatchObject({ refused: "attachment-while-running" });
      expect((await queue({ kind: "snapshot" })).snapshot.rows).toEqual([]);
      turns[0].end();
    });
  });

  it("names its group or is refused — there is no default tile", async () => {
    const { invoke, createGroupLoop } = await registerWithGroups();
    await expect(invoke(CHANNELS.chat.listCustomCommands)).rejects.toThrow("chat-group-required");
    await expect(invoke(CHANNELS.chat.listCustomCommands, "   ")).rejects.toThrow("chat-group-required");
    expect(createGroupLoop).not.toHaveBeenCalled();
  });

  it("carries native owner input through asynchronous chat command dispatch only with both proofs", async () => {
    const { window, events } = fakeRenderer();
    const { invoke, main } = await registerWithGroups(window);
    const { securitySettingsGestures } = await import("../../security-settings-gesture.js");
    const { isDirectSkillMemoryOwnerInput } = await import("../../../memory/skill-memory-service.js");
    securitySettingsGestures.observe(nativeChatFrameEvent().sender);
    const verified: boolean[] = [];
    main.hasProvider.mockReturnValue(true);
    Object.assign(main, { runTurn: async (input: string, callbacks: TurnCallbacks) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      callbacks.onInputAdmitted?.();
      verified.push(isDirectSkillMemoryOwnerInput(input));
      return { text: "Done", toolCalls: [], route: "llm", stopReason: "end_turn" };
    } });
    const payload = { input: "Verify the build output.", ...KEYBOARD_GESTURE };
    const gesture = () => events["before-input-event"]?.forEach(listener => { listener({}, { type: "keyDown" }); });
    gesture();
    await invoke(CHANNELS.chat.send, payload, MAIN_CHAT_GROUP_ID);
    await invoke(CHANNELS.chat.send, { ...payload, skillMemoryOwnerInput: true }, MAIN_CHAT_GROUP_ID);
    await invoke(CHANNELS.chat.send, { ...payload, skillMemoryOwnerInput: true }, MAIN_CHAT_GROUP_ID);
    gesture();
    await invoke(CHANNELS.chat.send, { ...payload, skillMemoryOwnerInput: true }, MAIN_CHAT_GROUP_ID);
    expect(verified).toEqual([false, true, false, true]);
    expect(isDirectSkillMemoryOwnerInput(payload.input)).toBe(false);
  });

  it("queues an explicit archive for an unloaded session only after an owner gesture and committed archive", async () => {
    const { window, events } = fakeRenderer();
    const { invoke, main, memoryManager } = await registerWithGroups(window);
    const { securitySettingsGestures } = await import("../../security-settings-gesture.js");
    securitySettingsGestures.observe(nativeChatFrameEvent().sender);
    const id = sessionUuid("unloaded-archive");
    const projectRoot = await realpath(tmpdir());
    let archivedAt: string | null = null;
    const queueArchive = vi.fn(async (_id: string, _root: string, _completionId: string) => { expect(archivedAt).toBeTruthy(); });
    Object.assign(main, { deps: { skillMemory: { queueArchive } } });
    Object.assign(memoryManager.sessions, {
      hasSessionMetadataFile: (sessionId: string) => sessionId === id,
      readSessionMetadataStrict: (sessionId: string) => storedMetadata(sessionId === id ? { archivedAt, projectRoot } : null),
      updateSessionRowFields: async (_id: string, fields: { archivedAt: string | null }) => { archivedAt = fields.archivedAt; },
    });
    const archive = (archived: boolean) => invoke(CHANNELS.chat.sessionUpdate, { sessionId: id, archived });
    expect(await archive(true)).toEqual({ ok: true });
    expect(queueArchive).not.toHaveBeenCalled();
    for (let count = 0; count < 2; count++) {
      await archive(false);
      events["before-mouse-event"]?.forEach(listener => { listener({}, { type: "mouseUp" }); });
      expect(await archive(true)).toEqual({ ok: true });
    }
    expect(queueArchive).toHaveBeenCalledTimes(2);
    expect(queueArchive).toHaveBeenCalledWith(id, projectRoot, expect.stringMatching(/^archive:/), expect.any(Function));
    expect(queueArchive.mock.calls[0]).not.toEqual(queueArchive.mock.calls[1]);
  });

  it("goes on with a goal as a message of that chat, with nothing of the run that set it", async () => {
    const { main, sessionGoalStore } = await registerWithGroups();
    const sessionId = main.getSessionId();
    const turns: unknown[] = [];
    Object.assign(main, { runTurn: async (...args: unknown[]) => {
      turns.push([args.find((arg) => typeof arg === "object" && arg !== null && "inputOrigin" in arg), turnExtensionPolicyContext.getStore()]);
      await sessionGoalStore.complete(sessionId);
      return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" };
    } });
    await turnExtensionPolicyContext.run({ allowExternalHooks: true, withholdSessionAuthority: true, autonomousHostCommands: true },
      () => sessionGoalStore.set(sessionId, "finish the goal"));
    await vi.waitFor(() => expect(turns).toEqual([[expect.objectContaining({ inputOrigin: "queue-auto", continuesGoal: true }), undefined]]));
  });

  it("pauses the goal when a turn of its chat ends at the usage limit", async () => {
    const { main, sessionGoalStore } = await registerWithGroups();
    const sessionId = main.getSessionId();
    const runTurn = vi.fn(async (_input: string, callbacks?: TurnCallbacks) => {
      callbacks?.onError?.("limit", "stream-error", "rate-limit");
      return { text: "", toolCalls: [], route: "default", stopReason: "stream-error" };
    });
    Object.assign(main, { runTurn });
    await sessionGoalStore.set(sessionId, "finish the goal");
    await vi.waitFor(() => expect(sessionGoalStore.get(sessionId)).toMatchObject({ status: "paused", pausedBecause: "usage-limit", round: 1 }));
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  // Each turn runs until it is aborted, except the person's message, which ends by itself.
  async function goalTurnRunning() {
    const fixture = await registerWithGroups();
    const sessionId = fixture.main.getSessionId();
    const inputs: string[] = [];
    Object.assign(fixture.main, { runTurn: async (input: string, callbacks: TurnCallbacks, direct: AbortSignal | undefined, options?: { abortSignal?: AbortSignal }) => {
      const signal = direct ?? options?.abortSignal;
      if (!signal) throw new Error("the turn has no signal");
      callbacks.onInputAdmitted?.();
      inputs.push(input === "look at this first" ? "person" : "goal");
      if (inputs.at(-1) === "goal") await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
      return { text: "", toolCalls: [], route: "default", stopReason: signal.aborted ? "interrupted" : "end_turn" };
    } });
    await fixture.sessionGoalStore.set(sessionId, "finish the goal");
    await vi.waitFor(() => expect(inputs).toEqual(["goal"]));
    return { ...fixture, inputs, goal: () => fixture.sessionGoalStore.get(sessionId) };
  }

  it("waits after the person stops a turn of the goal, paused without a reason", async () => {
    const { invoke, inputs, goal } = await goalTurnRunning();
    await expect(Promise.resolve(invoke(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID))).resolves.toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inputs).toEqual(["goal"]);
    expect(goal()).toMatchObject({ status: "paused", round: 1 });
    expect(goal()).not.toHaveProperty("pausedBecause");
  });

  it("starts no turn of the goal that the person stopped while it was prepared", async () => {
    const { invoke, main, sessionGoalStore } = await registerWithGroups();
    const runTurn = vi.fn(async () => ({ text: "", toolCalls: [], route: "default", stopReason: "end_turn" }));
    Object.assign(main, { runTurn });
    let goOn = () => {};
    const held = new Promise<void>((resolve) => { goOn = resolve; });
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext").mockImplementationOnce(async (_loop, input) => { await held; return { input }; });
    try {
      await sessionGoalStore.set(main.getSessionId(), "finish the goal");
      await vi.waitFor(() => expect(expansion).toHaveBeenCalledOnce());
      const stopping = Promise.resolve(invoke(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID));
      await new Promise((resolve) => setImmediate(resolve));
      goOn();
      await stopping;
      expect(runTurn).not.toHaveBeenCalled();
      const goal = sessionGoalStore.get(main.getSessionId());
      expect(goal).toMatchObject({ status: "paused" });
      expect(goal).not.toHaveProperty("pausedBecause");
    } finally { goOn(); expansion.mockRestore(); }
  });

  it("goes on with the goal after a message of the person that replaces its turn", async () => {
    const { invoke, inputs, goal } = await goalTurnRunning();
    await invoke(CHANNELS.chat.send, { input: "look at this first", ...KEYBOARD_GESTURE, interrupt: true }, MAIN_CHAT_GROUP_ID);
    await vi.waitFor(() => expect(inputs).toEqual(["goal", "person", "goal"]));
    expect(goal()).toMatchObject({ status: "running", round: 2 });
    await invoke(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID);
  });

  it.each([{ operation: "send", pausingGoal: false }, { operation: "send", pausingGoal: true },
    { operation: "edit", pausingGoal: false }, { operation: "edit", pausingGoal: true }])("honors desktop Stop while reference expansion is paused, mode: $operation, pending goal: $pausingGoal", async ({ operation, pausingGoal }) => {
    const { invoke, main, sessionGoalStore } = await registerWithGroups();
    let releasePause = () => {};
    let restorePause = () => {};
    if (pausingGoal) {
      // Seed a goal during active work so this fixture tests Stop, not idle revival.
      const activeTurn = vi.spyOn(main, "hasActiveTurn").mockReturnValue(true);
      await sessionGoalStore.set(main.getSessionId(), "finish the goal");
      activeTurn.mockRestore();
      const originalPause = sessionGoalStore.pause.bind(sessionGoalStore);
      const pauseHeld = new Promise<void>((resolve) => { releasePause = resolve; });
      const pause = vi.spyOn(sessionGoalStore, "pause").mockImplementationOnce(async (sessionId) => {
        await pauseHeld; return originalPause(sessionId);
      });
      restorePause = () => pause.mockRestore();
    }
    const model = vi.fn(async () => ({ text: "must not start", toolCalls: [], route: "default", stopReason: "end_turn" }));
    Object.assign(main, { runTurn: model });
    let entered!: () => void;
    const expansionEntered = new Promise<void>((resolve) => { entered = resolve; });
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    let observedSignal: AbortSignal | undefined;
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext").mockImplementationOnce(async (_loop, input, _origin, _attachments, signal) => {
      observedSignal = signal;
      entered();
      await blocked;
      return { input };
    });
    try {
      const input = formatFileMentionReference(1, { path: "src/source.ts", startLine: 3, endLine: 5, turnId: "main-q1", hunkId: "a".repeat(64) });
      const original = [...main.getHistory().getMessages()];
      const sending = Promise.resolve(operation === "edit"
        ? invoke(CHANNELS.chat.editResend, "main-q1", input, MAIN_CHAT_GROUP_ID, KEYBOARD_GESTURE)
        : invoke(CHANNELS.chat.send, { input, inputOrigin: "user-keyboard", userActivation: true }, MAIN_CHAT_GROUP_ID));
      await expansionEntered;
      const stopping = Promise.resolve(invoke(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID));
      // Stop reaches the core before the paused preparation goes on.
      await Promise.resolve();
      const cancelledDuringPreparation = observedSignal?.aborted;
      resume();
      await sending.catch(() => {});
      if (pausingGoal) expect(runtimes[0]!.activity.isBusy()).toBe(true);
      releasePause();
      await stopping;
      expect(model).not.toHaveBeenCalled();
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      expect(cancelledDuringPreparation).toBe(true);
      await expect(stopping).resolves.toEqual({ ok: true });
      await expect(sending).resolves.toMatchObject(operation === "edit" ? { ok: true, result: { stopReason: "interrupted" } } : { stopReason: "interrupted" });
      expect(main.getHistory().getMessages()).toEqual(original);
    } finally { resume(); releasePause(); restorePause(); expansion.mockRestore(); }
  });

  describe("turns over the core protocol", () => {
    const answer = { text: "", toolCalls: [], route: "default", stopReason: "end_turn" };
    type Callbacks = import("../../../engine/conversation-loop.js").TurnCallbacks;

    async function streaming() {
      const { window } = fakeRenderer();
      const send = vi.fn();
      const fixture = await registerWithGroups({ ...window, webContents: Object.assign(window.webContents, { send, isDestroyed: () => false }) });
      await fixture.invoke(CHANNELS.chat.getHistory, "group-2");
      const run = (loop: FakeLoop, turn: (callbacks: Callbacks, signal: AbortSignal) => Promise<unknown>) => Object.assign(loop, {
        runTurn: vi.fn((_input: string, callbacks: Callbacks, signal: AbortSignal) => turn(callbacks, signal)),
      });
      const tile = fixture.groups.get("group-2");
      if (!tile) throw new Error("Missing chat tile");
      const frames = (group: string) => send.mock.calls.filter(([channel, frame]) => channel === CHANNELS.chat.stream && frame.chatGroupId === group)
        .map(([, frame]) => frame as { type: string; text?: string; streamId?: number });
      const start = (group: string) => Promise.resolve(fixture.invoke(CHANNELS.chat.send, { input: `ask ${group}`, inputOrigin: "queue-auto" }, group));
      const text = (group: string) => frames(group).filter(frame => frame.type === "text_delta").map(frame => frame.text).join("");
      return { ...fixture, tile, run, frames, start, text };
    }

    it("streams two conversations at once, each complete and in order", async () => {
      const { main, tile, run, frames, start, text } = await streaming();
      const parts = Array.from({ length: 200 }, (_, index) => `${index},`);
      for (const [loop, name] of [[main, "m"], [tile, "t"]] as const) {
        run(loop, async (callbacks) => {
          for (const part of parts) { callbacks.onTextDelta?.(name + part); await Promise.resolve(); }
          return { ...answer, text: name };
        });
      }
      await expect(Promise.all([start(MAIN_CHAT_GROUP_ID), start("group-2")])).resolves.toMatchObject([{ text: "m" }, { text: "t" }]);
      for (const [group, name] of [[MAIN_CHAT_GROUP_ID, "m"], ["group-2", "t"]] as const) {
        await vi.waitFor(() => expect(frames(group).at(-1)).toMatchObject({ type: "done" }));
        expect(text(group)).toBe(parts.map(part => name + part).join(""));
        expect(new Set(frames(group).map(frame => frame.streamId)).size).toBe(1);
      }
    });

    it("stops one conversation while it streams and leaves the other running", async () => {
      const { main, tile, run, frames, start, text, invoke } = await streaming();
      run(main, async (callbacks, signal) => {
        callbacks.onTextDelta?.("before stop");
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { ...answer, stopReason: "interrupted" };
      });
      const release = deferred<void>();
      run(tile, async (callbacks) => { callbacks.onTextDelta?.("first "); await release.promise; callbacks.onTextDelta?.("second"); return answer; });
      const sending = [start(MAIN_CHAT_GROUP_ID), start("group-2")];
      await vi.waitFor(() => expect([text(MAIN_CHAT_GROUP_ID), text("group-2")]).toEqual(["before stop", "first "]));
      await expect(invoke(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID)).resolves.toEqual({ ok: true });
      await expect(sending[0]).resolves.toMatchObject({ stopReason: "interrupted" });
      await vi.waitFor(() => expect(frames(MAIN_CHAT_GROUP_ID).at(-1)).toMatchObject({ type: "done" }));
      expect(frames("group-2").some(frame => frame.type === "done")).toBe(false);
      release.resolve();
      await sending[1];
      await vi.waitFor(() => expect(frames("group-2").at(-1)).toMatchObject({ type: "done" }));
      expect(text("group-2")).toBe("first second");
    });

    it("shows an error in a turn, rejects the send with its message, and takes the next one", async () => {
      const { main, run, frames, start } = await streaming();
      run(main, async (callbacks) => {
        callbacks.onTextDelta?.("partial");
        callbacks.onError?.("the model went away");
        throw new Error("the model went away");
      });
      await expect(start(MAIN_CHAT_GROUP_ID)).rejects.toThrow("the model went away");
      await vi.waitFor(() => expect(frames(MAIN_CHAT_GROUP_ID).map(frame => frame.type)).toEqual(expect.arrayContaining(["text_delta", "error"])));
      run(main, async () => ({ ...answer, text: "recovered" }));
      await expect(start(MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ text: "recovered" });
    });
  });

  it("lists commands concurrently from the project of each requesting tile", async () => {
    const { invoke, main, groups } = await registerWithGroups();
    const root = await mkdtemp(join(tmpdir(), "ave-tile-commands-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const tile = groups.get("group-2");
    if (!tile) throw new Error("Missing chat tile");
    for (const [id, loop] of [[MAIN_CHAT_GROUP_ID, main], ["group-2", tile]] as const) {
      const projectRoot = join(root, id);
      const commands = join(projectRoot, ".ave", "commands");
      await mkdir(commands, { recursive: true });
      await writeFile(join(commands, "review.md"), `---\ndescription: ${id}\n---\nReview`);
      loop.getSessionProjectContext = () => ({ projectRoot });
    }
    const listed = async (group: string) =>
      ((await invoke(CHANNELS.chat.listCustomCommands, group)) as { commands: Array<{ description: string }> })
        .commands.map((command) => command.description);
    await expect(Promise.all([listed("group-2"), listed(MAIN_CHAT_GROUP_ID)])).resolves.toEqual([["group-2"], [MAIN_CHAT_GROUP_ID]]);
    await expect(Promise.resolve().then(() => invoke(CHANNELS.chat.listCustomCommands))).rejects.toThrow("chat-group-required");
  });

  it("surfaces a command listing import failure to the requesting tile", async () => {
    const { invoke } = await registerWithGroups();
    const failedImport = vi.fn(() => { throw new Error("Command module unavailable"); });
    vi.doMock("../../../core/custom-commands.js", failedImport);
    try {
      await expect(invoke(CHANNELS.chat.listCustomCommands, MAIN_CHAT_GROUP_ID)).rejects.toThrow();
      expect(failedImport).toHaveBeenCalledOnce();
    } finally { vi.doUnmock("../../../core/custom-commands.js"); }
  });

  it("runs each group on its own loop, and the primary on the primary", async () => {
    const { invoke, main, groups, createGroupLoop } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, MAIN_CHAT_GROUP_ID);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    await invoke(CHANNELS.chat.listCustomCommands, "group-3");
    expect(createGroupLoop.mock.calls.map((call) => call[0])).toEqual(["group-2", "group-3"]);
    expect(main.getSessionProjectContext).toHaveBeenCalledTimes(1);
    expect(groups.get("group-2")!.getSessionProjectContext).toHaveBeenCalledTimes(1);
    expect(groups.get("group-3")!.getSessionProjectContext).toHaveBeenCalledTimes(1);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    expect(createGroupLoop).toHaveBeenCalledTimes(2);
  });

  it("replays a group's OWN history — continue and retry read the tile's conversation, not the primary's", async () => {
    const { invoke, groups } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const loop = groups.get("group-2")!;
    const result = await invoke(CHANNELS.chat.continueLastUser, { sessionId: loop.sessionId, intent: KEYBOARD_GESTURE }, "group-2");
    expect(result).toEqual({ ok: false, error: "no-user-message" });
    const retried = await invoke(CHANNELS.chat.retryEffort, {}, "group-2", KEYBOARD_GESTURE);
    expect(retried).toEqual({ ok: false, error: "no-user-message" });
    const mismatched = await invoke(CHANNELS.chat.continueLastUser, { sessionId: sessionUuid("session-of-main"), intent: KEYBOARD_GESTURE }, "group-2");
    expect(mismatched).toEqual({ ok: false, error: "session-mismatch" });
  });

  it.each(["pruneCheckpointsDiscardedByRewind", "saveSession"] as const)(
    "retains live history when rewind fails at %s", async stage => {
      const { invoke, groups, memoryManager } = await registerWithGroups(undefined, [
        { role: "user", content: "question", meta: { messageId: "q1" } },
        { role: "assistant", content: "answer", meta: { messageId: "a1" } },
      ]);
      await invoke(CHANNELS.chat.listCustomCommands, "group-2");
      const tile = groups.get("group-2")!;
      const before = tile.getHistory().getMessages().slice();
      expect(before).toHaveLength(2);
      memoryManager.sessions[stage].mockRejectedValueOnce(new Error("write refused"));
      await expect(invoke(CHANNELS.chat.rewindTo, "q1", "group-2")).rejects.toThrow("write refused");
      expect(tile.getHistory().getMessages()).toEqual(before);
      if (stage === "pruneCheckpointsDiscardedByRewind") expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    });

  it("rewinds the tile that asked and leaves the other tile's conversation whole", async () => {
    const { invoke, groups, main, memoryManager } = await registerWithGroups(undefined, [
      { role: "user", content: "tile question", meta: { messageId: "tile-q1" } },
      { role: "assistant", content: "tile answer", meta: { messageId: "tile-a1" } },
    ]);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const tile = groups.get("group-2")!;

    const result = await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2");

    expect(result).toMatchObject({ ok: true, text: "tile question" });
    expect(tile.getHistory().getMessages()).toEqual([]);
    expect(main.getHistory().getMessages()).toHaveLength(2);
    expect(memoryManager.sessions.saveSession).toHaveBeenCalledWith(sessionUuid("session-of-group-2"), []);
  });

  describe("code rewind at the conversation mutation boundary", () => {
    let root: string;
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), "ave-rewind-ipc-")));
      vi.stubEnv("AVE_HOME", join(root, "state"));
    });
    afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
    async function setup() {
      const registered = await registerWithGroups(undefined, [
        { role: "user", content: "tile question", meta: { messageId: "tile-q1" } },
        { role: "assistant", content: "tile answer", meta: { messageId: "tile-a1" } },
      ]);
      await registered.invoke(CHANNELS.chat.listCustomCommands, "group-2");
      const tile = registered.groups.get("group-2")!;
      tile.getSessionExecutionCwd = () => root;
      const file = join(root, "code.txt");
      await writeFile(file, "before");
      await withCodeCheckpoint({ sessionId: tile.getSessionId(), messageId: "tile-q1" }, () =>
        checkpointFileMutation([{ path: file, content: "agent" }], () => writeFile(file, "agent")));
      return { ...registered, tile, file };
    }
    it("exposes only readonly workspace-relative latest turn hunks for its group", async () => {
      const { invoke, tile, file, memoryManager } = await setup();
      const result = await invoke("ave:chat:get-turn-review", tile.getSessionId(), "group-2");
      expect(result).toMatchObject({ ok: true, review: { sessionId: tile.getSessionId(), turnId: "tile-q1", files: [{ path: "code.txt", hunks: [{ oldText: "before", newText: "agent" }] }] } });
      expect(await readFile(file, "utf8")).toBe("agent");
      expect(tile.getHistory().getMessages()).toHaveLength(2);
      expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    });
    it("applies a decision only to the turn the person reviewed", async () => {
      const { invoke, tile, file } = await setup();
      // The person looks at turn A's review; turn B then settles in the same session and changes another file.
      const other = join(root, "later.txt");
      await writeFile(other, "before");
      tile.getHistory().getMessages().push(
        { role: "user", content: "next question", meta: { messageId: "tile-q2" } },
        { role: "assistant", content: "next answer", meta: { messageId: "tile-a2" } },
      );
      await withCodeCheckpoint({ sessionId: tile.getSessionId(), messageId: "tile-q2" }, () =>
        checkpointFileMutation([{ path: other, content: "agent" }], () => writeFile(other, "agent")));
      // A's "undo all" arrives after B became the latest turn: nothing is written, for either turn.
      expect(await invoke(CHANNELS.chat.decideTurnReview, tile.getSessionId(), { action: "undo", scope: "turn", turnId: "tile-q1" }, "group-2"))
        .toEqual({ ok: false, error: "turn-review-stale" });
      expect(await readFile(file, "utf8")).toBe("agent");
      expect(await readFile(other, "utf8")).toBe("agent");
      // A decision that names no turn is not a decision.
      expect(await invoke(CHANNELS.chat.decideTurnReview, tile.getSessionId(), { action: "undo", scope: "turn" }, "group-2"))
        .toEqual({ ok: false, error: "invalid-input" });
      // The same decision made on B's review is applied to B.
      expect(await invoke(CHANNELS.chat.decideTurnReview, tile.getSessionId(), { action: "undo", scope: "turn", turnId: "tile-q2" }, "group-2"))
        .toMatchObject({ ok: true, review: { turnId: "tile-q2", files: [] } });
      expect(await readFile(other, "utf8")).toBe("before");
      expect(await readFile(file, "utf8")).toBe("agent");
    });
    it("retains the initiating review turn after queued guidance is injected", async () => {
      const { invoke, tile } = await setup();
      tile.getHistory().getMessages().push({ role: "user", content: "Queued follow-up", meta: { messageId: "injected-row", hostInjectionId: "guidance-batch" } });
      const result = await invoke("ave:chat:get-turn-review", tile.getSessionId(), "group-2");
      expect(result).toMatchObject({ ok: true, review: { turnId: "tile-q1", files: [{ path: "code.txt" }] } });
    });

    it("admits the next turn while a read-only review is still loading", async () => {
      const { invoke, tile } = await setup();
      let startReview!: () => void;
      const reviewStarted = new Promise<void>((resolve) => { startReview = resolve; });
      let finishReview!: () => void;
      const reviewFinished = new Promise<void>((resolve) => { finishReview = resolve; });
      turnReviewOverride.run = async () => {
        startReview();
        await reviewFinished;
        return { ok: true, review: { sessionId: tile.getSessionId(), turnId: "tile-q1", files: [] } };
      };
      const reviewing = invoke(CHANNELS.chat.getTurnReview, tile.getSessionId(), "group-2") as Promise<unknown>;
      await reviewStarted;
      const runTurn = vi.fn(async (input: string) => {
        tile.getHistory().getMessages().push({
          role: "user",
          content: input,
          meta: { messageId: "queued-follow-up" },
        });
        return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" };
      });
      Object.assign(tile, { runTurn });

      const sending = invoke(CHANNELS.chat.send, {
        input: "queued follow-up",
        inputOrigin: "queue-auto",
      }, "group-2");

      await expect(sending).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(runTurn).toHaveBeenCalledTimes(1);
      finishReview();
      await expect(reviewing).resolves.toEqual({ ok: false, error: "turn-review-stale" });
    });

    it("discards a review that finishes after its session was replaced", async () => {
      const { invoke, tile } = await setup();
      let startReview!: () => void;
      const reviewStarted = new Promise<void>((resolve) => { startReview = resolve; });
      let finishReview!: () => void;
      const reviewFinished = new Promise<void>((resolve) => { finishReview = resolve; });
      turnReviewOverride.run = async () => {
        startReview();
        await reviewFinished;
        return { ok: true, review: { sessionId: tile.getSessionId(), turnId: "tile-q1", files: [] } };
      };
      const originalSessionId = tile.getSessionId();
      const reviewing = invoke(CHANNELS.chat.getTurnReview, originalSessionId, "group-2") as Promise<unknown>;
      await reviewStarted;

      tile.replaceSession(sessionUuid("replacement-session"));
      finishReview();

      await expect(reviewing).resolves.toEqual({ ok: false, error: "turn-review-stale" });
    });

    it("does not read through a changed workspace authorization context", async () => {
      const { invoke, tile } = await setup();
      let startReview!: () => void;
      const reviewStarted = new Promise<void>((resolve) => { startReview = resolve; });
      let finishReview!: () => void;
      const reviewFinished = new Promise<void>((resolve) => { finishReview = resolve; });
      turnReviewOverride.run = async (_sessionId, _turnId, context) => {
        const readContext = context as () => { cwd: string; extraAllowedDirectories: readonly string[] };
        expect(readContext()).toEqual({ cwd: root, extraAllowedDirectories: [] });
        startReview();
        await reviewFinished;
        expect(readContext).toThrow("turn-review-context-changed");
        return { ok: true, review: { sessionId: tile.getSessionId(), turnId: "tile-q1", files: [] } };
      };
      const reviewing = invoke(CHANNELS.chat.getTurnReview, tile.getSessionId(), "group-2") as Promise<unknown>;
      await reviewStarted;

      tile.getSessionExecutionCwd = () => join(root, "replacement-root");
      finishReview();

      await expect(reviewing).resolves.toEqual({ ok: false, error: "turn-review-stale" });
    });

    it("keeps recorded totals while the Files workspace details show subsequent current edits", async () => {
      const { invoke, tile, file } = await setup();
      await writeFile(file, "external\nextra\n");
      const result = await invoke("ave:chat:get-turn-review", tile.getSessionId(), "group-2");
      expect(result).toMatchObject({ ok: true, review: { files: [{ path: "code.txt", added: 1, removed: 1,
        countsKnown: true, referenceable: false, hunks: [{ oldText: "before", newText: "external\nextra\n" }],
      }] } });
      expect(await readFile(file, "utf8")).toBe("external\nextra\n");
    });
    it("does not resolve a review for another session", async () => {
      const { invoke, main } = await setup();
      expect(await invoke("ave:chat:get-turn-review", main.getSessionId(), "group-2")).toEqual({ ok: false, error: "turn-review-stale" });
    });
    it("restores code without truncating or persisting the conversation", async () => {
      const { invoke, tile, file, memoryManager } = await setup();
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "code")).toMatchObject({ ok: true });
      expect(await readFile(file, "utf8")).toBe("before");
      expect(tile.getHistory().getMessages()).toHaveLength(2);
      expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    });
    it("restores both files and persisted conversation", async () => {
      const { invoke, tile, file, main, memoryManager } = await setup();
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "both")).toMatchObject({ ok: true, text: "tile question" });
      expect(await readFile(file, "utf8")).toBe("before");
      expect(tile.getHistory().getMessages()).toEqual([]);
      expect(main.getHistory().getMessages()).toHaveLength(2);
      expect(memoryManager.sessions.saveSession).toHaveBeenCalledWith(tile.getSessionId(), []);
    });
    it("lists conflicts and keeps history and code unchanged on refusal", async () => {
      const { invoke, tile, file, memoryManager } = await setup();
      await writeFile(file, "external");
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "both")).toMatchObject({ ok: false, error: "code-restore-conflict", conflictingFiles: [file] });
      expect(await readFile(file, "utf8")).toBe("external");
      expect(tile.getHistory().getMessages()).toHaveLength(2);
      expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    });
    it("leaves code untouched for conversation-only rewind", async () => {
      const { invoke, file } = await setup();
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "conversation")).toMatchObject({ ok: true });
      expect(await readFile(file, "utf8")).toBe("agent");
    });
    it("refuses a code rewind after the tile's write scope is revoked", async () => {
      const { invoke, tile, file, memoryManager } = await setup();
      tile.getSessionExecutionCwd = () => join(root, "other");
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "both")).toMatchObject({
        ok: false, error: "code-restore-conflict", conflictingFiles: [file],
      });
      expect(await readFile(file, "utf8")).toBe("agent");
      expect(tile.getHistory().getMessages()).toHaveLength(2);
      expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    });
    it("rejects invalid restore modes without changing anything", async () => {
      const { invoke, tile, file } = await setup();
      expect(await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2", "force")).toEqual({ ok: false, error: "invalid-rewind-mode" });
      expect(await readFile(file, "utf8")).toBe("agent");
      expect(tile.getHistory().getMessages()).toHaveLength(2);
    });
  });

  it("refuses a rewind while that tile is mid-turn", async () => {
    const { invoke, memoryManager } = await registerWithGroups(undefined, [
      { role: "user", content: "tile question", meta: { messageId: "tile-q1" } },
    ]);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const tileRuntime = runtimes[runtimes.length - 1];
    let releaseTurn = () => {};
    const heldTurn = tileRuntime.activity.tryTrackTurn(
      () => new Promise<void>((resolve) => { releaseTurn = resolve; }),
    );

    const result = await invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2");

    expect(result).toEqual({ ok: false, error: "streaming-active" });
    expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
    releaseTurn();
    await heldTurn;
  });

  it("refuses a rewind naming a row that lives in another tile", async () => {
    const { invoke, memoryManager } = await registerWithGroups(undefined, [
      { role: "user", content: "tile question", meta: { messageId: "tile-q1" } },
    ]);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");

    const result = await invoke(CHANNELS.chat.rewindTo, "main-q1", "group-2");

    expect(result).toEqual({ ok: false, error: "message-not-found" });
    expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();
  });

  it("opens a session in one tile at a time — a resume of one another tile holds is refused", async () => {
    const { invoke, groups, main } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const second = groups.get("group-2")!;

    const refused = await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-of-main"), "group-2");
    expect(refused).toMatchObject({ ok: false, error: "session-open-in-other-group", holderChatGroupId: MAIN_CHAT_GROUP_ID });
    expect(second.resetAndResume).not.toHaveBeenCalled();
    const refusedBack = await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-of-group-2"), MAIN_CHAT_GROUP_ID);
    expect(refusedBack).toMatchObject({ ok: false, error: "session-open-in-other-group", holderChatGroupId: "group-2" });
    expect(main.resetAndResume).not.toHaveBeenCalled();

    second.resetAndResume.mockRejectedValueOnce(new SessionMetadataUnreadableError());
    expect(await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-archived"), "group-2"))
      .toMatchObject({ ok: false, error: "session-unreadable" });
    expect(replaceDamagedMetadata).not.toHaveBeenCalled();
    second.resetAndResume.mockRejectedValueOnce(new SessionMetadataUnreadableError(true));
    const loaded = await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-archived"), "group-2");
    expect(loaded).toMatchObject({ savedDetailsCopy: "/copy.bak" });
    expect(loaded).toMatchObject({ ok: true });
    expect(second.resetAndResume).toHaveBeenCalledWith(sessionUuid("session-archived"));
  });

  it("names the holder even while the asking tile is busy — bringing another tile forward touches nothing here", async () => {
    const { invoke, groups } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const second = groups.get("group-2")!;

    const first = invoke(CHANNELS.chat.sessionResume, sessionUuid("session-archived"), "group-2");
    const refused = invoke(CHANNELS.chat.sessionResume, sessionUuid("session-of-main"), "group-2");
    const busy = invoke(CHANNELS.chat.sessionResume, sessionUuid("session-older"), "group-2");
    await expect(refused).resolves.toMatchObject({ ok: false, error: "session-open-in-other-group", holderChatGroupId: MAIN_CHAT_GROUP_ID });
    await expect(busy).resolves.toMatchObject({ ok: false, error: "streaming-active" });
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(second.resetAndResume).toHaveBeenCalledTimes(1);
  });

  it("only the primary tile's resume becomes the window's main-active conversation", async () => {
    const { invoke, memoryManager } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");

    await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-archived"), "group-2");
    expect(memoryManager.sessions.markMainActiveResume).not.toHaveBeenCalled();

    await invoke(CHANNELS.chat.sessionResume, sessionUuid("session-older"), MAIN_CHAT_GROUP_ID);
    expect(memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith(sessionUuid("session-older"));
  });

  it("reports the host tile limit as a New Chat refusal", async () => {
    const { invoke } = await registerWithGroups();
    for (const id of ["group-3", "group-4", "group-5"]) await invoke(CHANNELS.chat.getHistory, id);
    await expect(invoke(CHANNELS.chat.new, undefined, "group-2"))
      .resolves.toEqual({ ok: false, error: "chat-group-limit-reached" });
  });

  it("preserves the saved primary resume target during automatic reuse", async () => {
    const { invoke, main, memoryManager } = await registerWithGroups();
    await expect(invoke(CHANNELS.chat.new, undefined, MAIN_CHAT_GROUP_ID, { preserveResumeTarget: true }))
      .resolves.toEqual({ ok: true });
    expect(main.newConversation).toHaveBeenCalledOnce();
    expect(memoryManager.sessions.markMainActiveFresh).not.toHaveBeenCalled();
  });

  it("takes the model picked in an empty chat along only for the composer's project chooser", async () => {
    const { invoke, main } = await registerWithGroups();
    const route = { kind: "subscription", provider: "codex", model: "plan-large" };
    const setConversationRoute = vi.fn(async () => undefined);
    const start = async (options: object | undefined, over: object = {}) => {
      setConversationRoute.mockClear();
      Object.assign(main, {
        modelPick: { pinned: true }, nextConversationRoute: route, setConversationRoute, getHistory: () => ({ length: 0, getMessages: () => [] }),
      }, over);
      await expect(invoke(CHANNELS.chat.new, undefined, MAIN_CHAT_GROUP_ID, options)).resolves.toEqual({ ok: true });
      return setConversationRoute.mock.calls;
    };
    const chooser = { keepsPickedModel: true };
    expect(await start(chooser)).toEqual([[route]]);
    expect(await start(undefined)).toEqual([]);
    expect(await start({ preserveResumeTarget: true })).toEqual([]);
    expect(await start(chooser, { modelPick: undefined })).toEqual([]);
    expect(await start(chooser, { getHistory: () => ({ length: 2, getMessages: () => [] }) })).toEqual([]);
    await expect(invoke(CHANNELS.chat.new, undefined, MAIN_CHAT_GROUP_ID, { keepsPickedModel: "yes" }))
      .resolves.toEqual({ ok: false, error: "invalid-chat-new-options" });
  });

  it("releasing the primary keeps its loop and hands it a blank conversation", async () => {
    const { invoke, main, onLoopCleaned, memoryManager } = await registerWithGroups();
    expect(await invoke(CHANNELS.chat.groupRelease, MAIN_CHAT_GROUP_ID)).toEqual({ ok: true, released: true });
    expect(main.abortCurrentTurn).toHaveBeenCalledTimes(1);
    expect(main.newConversation).toHaveBeenCalledTimes(1);
    expect(memoryManager.sessions.markMainActiveFresh).toHaveBeenCalledTimes(1);
    expect(onLoopCleaned).not.toHaveBeenCalledWith(MAIN_CHAT_GROUP_ID);
  });

  it("releases a closed tile and refuses late requests that would recreate its loop", async () => {
    const { invoke, groups, createGroupLoop, onLoopCleaned } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const first = groups.get("group-2")!;
    expect(await invoke(CHANNELS.chat.groupRelease, "group-2")).toEqual({ ok: true, released: true });
    expect(first.abortCurrentTurn).toHaveBeenCalledTimes(1);
    expect(onLoopCleaned).toHaveBeenCalledWith("group-2");
    expect(await invoke(CHANNELS.chat.groupRelease, "group-2")).toEqual({ ok: true, released: false });
    await expect(Promise.resolve().then(() => invoke(CHANNELS.chat.listCustomCommands, "group-2"))).rejects.toThrow("chat-group-closed");
    expect(createGroupLoop).toHaveBeenCalledOnce();
    expect(groups.has("group-2")).toBe(false);
  });

  it("recovers a closed tile slot after transient shell cleanup failure", async () => {
    const { invoke, groups, onLoopCleaned } = await registerWithGroups();
    for (const id of ["group-2", "group-3", "group-4"]) await invoke(CHANNELS.chat.listCustomCommands, id);
    const closed = groups.get("group-2");
    if (!closed) throw new Error("The closing group is missing");
    closed.cleanupSession.mockRejectedValueOnce(new Error("Unknown cleanup failure"));
    await expect(invoke(CHANNELS.chat.groupRelease, "group-2")).rejects.toThrow("Unknown cleanup failure");
    expect(closed.hasActiveTurn()).toBe(false);
    await expect(invoke(CHANNELS.chat.new, undefined, "group-5")).resolves.toEqual({ ok: true });
    expect(onLoopCleaned).toHaveBeenCalledWith("group-2");
  });

  it("clears refused group reservations when a primary renderer without allocated tiles reloads", async () => {
    const { window, events } = fakeRenderer();
    const { invoke } = await registerWithGroups(window);
    for (const id of ["group-3", "group-4", "group-5"]) await invoke(CHANNELS.chat.getHistory, id);
    await expect(invoke(CHANNELS.chat.new, undefined, "group-2")).resolves.toEqual({ ok: false, error: "chat-group-limit-reached" });
    await expect(invoke(CHANNELS.chat.groupRelease, "group-2")).resolves.toEqual({ ok: true, released: false });
    await expect(invoke(CHANNELS.chat.getHistory, "group-2") as Promise<unknown>).resolves.toEqual({ ok: false, error: "chat-group-closed" });
    await invoke(CHANNELS.chat.groupRelease, "group-5");
    for (const handler of events["did-navigate"] ?? []) handler();
    await expect(invoke(CHANNELS.chat.new, undefined, "group-2")).resolves.toEqual({ ok: true });
  });

  it.each([false, true])("refuses New Chat and preserves an accepted host queue row (paused: %s)", async (paused) => {
    const { invoke, main } = await registerWithGroups();
    const id = MAIN_CHAT_GROUP_ID;
    let epoch = 0;
    vi.spyOn(main, "getSessionEpoch").mockImplementation(() => epoch);
    main.newConversation.mockImplementationOnce(async () => { epoch++; });
    const snapshot = () => invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as Promise<ConversationInputReply>;
    const initial = await snapshot();
    if (!initial.ok) throw new Error("Missing queue snapshot");
    const text = "Accepted before renderer feedback";
    const queued = await invoke(CHANNELS.chat.queueInput, {
      kind: "add", mode: "queue", generation: initial.snapshot.generation, text,
    }, id);
    expect(queued).toMatchObject({ ok: true, snapshot: { rows: [{ text }] } });

    if (paused) {
      const running = vi.spyOn(main, "hasActiveTurn").mockReturnValue(true);
      await invoke(CHANNELS.chat.abort, id);
      running.mockReturnValue(false);
      expect(await snapshot()).toMatchObject({ ok: true, snapshot: { paused: true } });
    }

    const result = await invoke(CHANNELS.chat.new, undefined, id);

    expect(await snapshot()).toMatchObject({ ok: true, snapshot: { paused, rows: [{ text }] } });
    expect(result).toEqual({ ok: false, error: "queue-not-empty" });
    expect(main.newConversation).not.toHaveBeenCalled();
  });

  it("retires the deleted conversation queue before repairing the tile", async () => {
    const { invoke, main, memoryManager } = await registerWithGroups();
    const id = MAIN_CHAT_GROUP_ID;
    const snapshot = await invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as ConversationInputReply;
    if (!snapshot.ok) throw new Error("Missing queue snapshot");
    const add = { kind: "add", mode: "queue", generation: snapshot.snapshot.generation, text: "Draft in the deleted conversation" };
    expect(await invoke(CHANNELS.chat.queueInput, add, id)).toMatchObject({ ok: true, snapshot: { rows: [{ text: add.text }] } });
    memoryManager.sessions.deleteSession.mockRejectedValueOnce(new Error("Unable to delete"));
    const deleted = main.getSessionId();
    const remove = () => invoke(CHANNELS.chat.sessionDelete, { sessionId: deleted });

    await expect(remove()).resolves.toEqual({ ok: false, error: "session-delete-failed" });
    expect(memoryManager.sessions.deleteSession).toHaveBeenCalledOnce();
    expect(main.discardDeletedSession).not.toHaveBeenCalled();
    await expect(invoke(CHANNELS.chat.new, undefined, id)).resolves.toEqual({ ok: false, error: "queue-not-empty" });

    await expect(remove()).resolves.toEqual({ ok: true, wasLoaded: true });
    // Nothing of the deleted conversation is left to save when the tile moves on.
    expect(main.discardDeletedSession).toHaveBeenCalledExactlyOnceWith(deleted);
    expect(await invoke(CHANNELS.chat.queueInput, add, id)).toEqual({ ok: false, error: "session-changed" });
    await expect(invoke(CHANNELS.chat.new, undefined, id)).resolves.toEqual({ ok: true });
  });

  it("refuses queued drafts while a New Chat reset owns admission", async () => {
    const { invoke, main } = await registerWithGroups();
    const id = MAIN_CHAT_GROUP_ID;
    const snapshot = await invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as ConversationInputReply;
    if (!snapshot.ok) throw new Error("Missing queue snapshot");
    const reset = deferred<void>();
    const entered = deferred<void>();
    main.newConversation.mockImplementationOnce(() => { entered.resolve(); return reset.promise; });

    const launch = invoke(CHANNELS.chat.new, undefined, id);
    await entered.promise;
    try {
      expect(await invoke(CHANNELS.chat.queueInput, {
        kind: "add", mode: "queue", generation: snapshot.snapshot.generation, text: "Keep this draft recoverable",
      }, id)).toEqual({ ok: false, error: "session-changed" });
    } finally {
      reset.resolve();
      await launch;
    }
  });

  it.each([MAIN_CHAT_GROUP_ID, "group-2"])("retires the %s queue when the renderer document is replaced", async (id) => {
    const { window, events } = fakeRenderer();
    const { invoke, main, groups } = await registerWithGroups(window);
    await invoke(CHANNELS.chat.getHistory, id);
    const loop = id === MAIN_CHAT_GROUP_ID ? main : groups.get(id);
    if (!loop) throw new Error("Missing queue owner");
    vi.spyOn(loop, "hasActiveTurn").mockReturnValue(true);
    const snapshot = () => invoke(CHANNELS.chat.queueInput, { kind: "snapshot" }, id) as Promise<ConversationInputReply>;
    const original = await snapshot();
    if (!original.ok) throw new Error("Missing queue snapshot");
    const add = { kind: "add", mode: "queue", generation: original.snapshot.generation, text: "Held by the old document" };
    expect(await invoke(CHANNELS.chat.queueInput, add, id)).toMatchObject({
      ok: true, snapshot: { rows: [{ text: add.text }] },
    });

    for (const handler of events["did-navigate"] ?? []) handler();
    await invoke(CHANNELS.chat.getHistory, id);
    expect(await snapshot()).toMatchObject({ ok: true, snapshot: { rows: [] } });
    expect(await invoke(CHANNELS.chat.queueInput, add, id)).toEqual({ ok: false, error: "session-changed" });
  });

  it("seals a closing tile until Stop releases admission and runs one cleanup", async () => {
    const { invoke, groups, sessionGoalStore, lifecycle } = await registerWithGroups();
    for (const id of ["group-2", "group-3", "group-4"]) await invoke(CHANNELS.chat.getHistory, id);
    const group = groups.get("group-2");
    if (!group) throw new Error("Missing source group");
    const active = vi.spyOn(group, "hasActiveTurn").mockReturnValue(true);
    await sessionGoalStore.set(group.getSessionId(), "finish safely");
    active.mockRestore();
    const entered = deferred<void>();
    const paused = deferred<void>();
    const pause = sessionGoalStore.pause.bind(sessionGoalStore);
    vi.spyOn(sessionGoalStore, "pause").mockImplementationOnce(async (id) => {
      entered.resolve();
      await paused.promise;
      return pause(id);
    });
    const stopping = invoke(CHANNELS.chat.abort, "group-2");
    await entered.promise;
    const first = invoke(CHANNELS.chat.groupRelease, "group-2");
    const second = invoke(CHANNELS.chat.groupRelease, "group-2");
    expect(lifecycle.held().find(({ tileId }) => tileId === "group-2")?.state).toBe("retiring");
    await expect(invoke(CHANNELS.chat.getHistory, "group-2") as Promise<unknown>).resolves.toEqual({ ok: false, error: "chat-group-closed" });
    const waiting = invoke(CHANNELS.chat.getHistory, "group-5");
    expect(groups.has("group-5")).toBe(false);
    expect(group.cleanupSession).not.toHaveBeenCalled();
    paused.resolve();
    await expect(stopping).resolves.toEqual({ ok: true });
    await expect(first).resolves.toEqual({ ok: true, released: true });
    await expect(second).resolves.toEqual({ ok: true, released: true });
    await expect(waiting).resolves.toMatchObject({ messages: [] });
    expect(group.cleanupSession).toHaveBeenCalledOnce();
  });

  it.each(["room", "release", "deadline"] as const)("binds the replacement document independently on reload with %s", async (capacity) => {
    const { window, events } = fakeRenderer();
    const { invoke, groups } = await registerWithGroups(window, [{ role: "user", content: "Old document only" }]);
    const old = await invoke(CHANNELS.chat.getHistory, "group-2");
    expect(old).toMatchObject({ messages: [{ content: "Old document only" }] });
    if (capacity !== "room") {
      for (const id of ["group-3", "group-4"]) {
        await invoke(CHANNELS.chat.getHistory, id);
        const group = groups.get(id);
        if (!group) throw new Error("Missing occupied group");
        group.cleanupSession.mockRejectedValue(new Error("Cleanup still unavailable"));
      }
    }
    const previous = groups.get("group-2");
    if (!previous) throw new Error("Missing old group");
    const cleanup = deferred<void>();
    previous.cleanupSession.mockReturnValueOnce(cleanup.promise);
    const releasing = invoke(CHANNELS.chat.groupRelease, "group-2");
    for (const handler of events["did-navigate"] ?? []) handler();
    const read = invoke(CHANNELS.chat.getHistory, "group-2");
    if (capacity === "deadline") {
      await expect(read).resolves.toEqual({ ok: false, error: "chat-group-limit-reached" });
      cleanup.resolve();
    } else if (capacity === "release") {
      expect(groups.get("group-2")).toBe(previous);
      cleanup.resolve();
    }
    const fresh = capacity === "deadline"
      ? await Promise.resolve(releasing).then(() => invoke(CHANNELS.chat.getHistory, "group-2"))
      : await read;
    expect(fresh).toMatchObject({ messages: [] });
    expect(fresh).not.toMatchObject({ sessionId: (old as { sessionId: string }).sessionId });
    cleanup.resolve();
    await releasing;
    await expect(invoke(CHANNELS.chat.getHistory, "group-2") as Promise<unknown>).resolves.toEqual(fresh);
  });

  it.each(["new", "getHistory"] as const)("prevents a %s waiter from allocating for a replaced document with the same native frame", async (channel) => {
    const { window, events } = fakeRenderer();
    const { invoke, groups, createGroupLoop } = await registerWithGroups(window);
    for (const id of ["group-2", "group-3", "group-4"]) await invoke(CHANNELS.chat.getHistory, id);
    const retiring = groups.get("group-2");
    if (!retiring) throw new Error("Missing retiring group");
    const cleanup = deferred<void>();
    retiring.cleanupSession.mockReturnValueOnce(cleanup.promise);
    const closing = invoke(CHANNELS.chat.groupRelease, "group-2");
    const oldRead = channel === "new"
      ? invoke(CHANNELS.chat.new, undefined, "late-group")
      : invoke(CHANNELS.chat.getHistory, "late-group");
    for (const handler of events["did-navigate"] ?? []) handler();
    await expect(oldRead).resolves.toEqual({ ok: false, error: "chat-group-closed" });
    cleanup.resolve();
    await closing;
    expect(createGroupLoop).not.toHaveBeenCalledWith("late-group");
    await expect(invoke(CHANNELS.chat.getHistory, "late-group")).resolves.toMatchObject({ messages: [] });
  });

  it("joins concurrent allocation demands against one failed cleanup attempt", async () => {
    const { invoke, groups } = await registerWithGroups();
    for (const id of ["group-2", "group-3", "group-4"]) await invoke(CHANNELS.chat.getHistory, id);
    const group = groups.get("group-2");
    if (!group) throw new Error("Missing retiring group");
    const proceed = deferred<void>();
    group.cleanupSession.mockRejectedValueOnce(new Error("Unknown cleanup failure")).mockImplementationOnce(async () => {
      await proceed.promise;
      throw new Error("Unknown cleanup failure");
    });
    await expect(invoke(CHANNELS.chat.groupRelease, "group-2")).rejects.toThrow("Unknown cleanup failure");
    const first = invoke(CHANNELS.chat.getHistory, "group-5");
    const second = invoke(CHANNELS.chat.new, undefined, "group-6");
    await vi.waitFor(() => expect(group.cleanupSession).toHaveBeenCalledTimes(2));
    expect(groups.has("group-5")).toBe(false);
    expect(groups.has("group-6")).toBe(false);
    proceed.resolve();
    await expect(first).resolves.toEqual({ ok: false, error: "chat-group-limit-reached" });
    await expect(second).resolves.toEqual({ ok: false, error: "chat-group-limit-reached" });
    expect(group.cleanupSession).toHaveBeenCalledTimes(2);
    await expect(invoke(CHANNELS.chat.getHistory, "group-5")).resolves.toMatchObject({ messages: [] });
    expect(group.cleanupSession).toHaveBeenCalledTimes(3);
  });

  it("reclaims the chat slot when unresolved shell cleanup has a broker owner", async () => {
    const { invoke, groups } = await registerWithGroups();
    for (const id of ["group-2", "group-3", "group-4"]) await invoke(CHANNELS.chat.getHistory, id);
    const group = groups.get("group-2");
    if (!group) throw new Error("Missing retiring group");
    const report = {
      sessionId: group.getSessionId(), state: "cleanup-unproven" as const,
      requested: 1, settled: 1, pending: 0, cleanupUnproven: 1, outcomes: [],
    };
    group.cleanupSession.mockRejectedValueOnce(new BrokerOwnedSessionCleanupError(report));
    await expect(invoke(CHANNELS.chat.groupRelease, "group-2")).rejects.toMatchObject({ report });
    await expect(invoke(CHANNELS.chat.getHistory, "group-5")).resolves.toMatchObject({ messages: [] });
    expect(group.cleanupSession).toHaveBeenCalledOnce();
  });

  it("waits for both secondary tile coordinators at the publication boundary", async () => {
    const { window } = fakeRenderer();
    const { invoke } = await registerWithGroups(window);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    await invoke(CHANNELS.chat.listCustomCommands, "group-3");
    const [primary, first, second] = runtimes;
    if (!primary || !first || !second) throw new Error("Expected three conversation runtimes");
    let endFirst = () => {};
    let endSecond = () => {};
    const firstTurn = first.activity.trackTurn(() => new Promise<void>((resolve) => { endFirst = resolve; }));
    const secondTurn = second.activity.trackTurn(() => new Promise<void>((resolve) => { endSecond = resolve; }));
    const listener = vi.fn();
    const stop = primary.publication?.onIdle(listener);
    await Promise.resolve();
    try {
      expect(primary.activity.isBusy()).toBe(false);
      expect(primary.publication?.isBusy()).toBe(true);
      endFirst();
      await firstTurn;
      expect(listener).not.toHaveBeenCalled();
      endSecond();
      await secondTurn;
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      endFirst();
      endSecond();
      await Promise.all([firstTurn, secondTurn]);
      stop?.();
    }
  });

  it("release lets go of the group's frames, and waits for a turn that is still running", async () => {
    const { window } = fakeRenderer();
    const { invoke, groups, memoryManager, sessionGoalStore } = await registerWithGroups(window, [
      { role: "user", content: "tile question", meta: { messageId: "tile-q1" } },
    ]);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    expect(unsubscribes).toHaveLength(2); // the primary's, then group-2's
    const groupRuntime = runtimes[1]!;
    let finishCleanup!: () => void;
    groups.get("group-2")!.cleanupSession.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishCleanup = resolve; }),
    );
    let finishTurn!: () => void;
    const lease = groupRuntime.activity.tryTrackTurn(() => new Promise<void>((resolve) => { finishTurn = resolve; }));
    expect(lease).not.toBeNull();
    let settled = false;
    const release = (invoke(CHANNELS.chat.groupRelease, "group-2") as Promise<unknown>).then((r) => { settled = true; return r; });
    expect(groupRuntime.activity.isBusy()).toBe(true);
    expect(groups.get("group-2")!.isSessionTransitioning()).toBe(false);
    await Promise.resolve();
    expect(groups.get("group-2")!.abortCurrentTurn).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false); // still waiting on the turn's lease
    finishTurn();
    await vi.waitFor(() => {
      expect(groups.get("group-2")!.cleanupSession).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false); // cleanup proof is also part of release

    // Cleanup holds the shared admission decision; turns, history edits, and goal revival remain blocked.
    expect(unsubscribes[1]).toHaveBeenCalledOnce();
    await expect(Promise.resolve().then(() => invoke(CHANNELS.chat.compact, "group-2"))).rejects.toThrow("chat-group-closed");
    await expect(invoke(CHANNELS.chat.rewindTo, "tile-q1", "group-2")).rejects.toThrow("chat-group-closed");
    await expect(invoke(CHANNELS.chat.send, {
      input: "race cleanup",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "group-2")).rejects.toThrow("chat-group-closed");
    const repeatedRelease = invoke(CHANNELS.chat.groupRelease, "group-2");
    await sessionGoalStore.set(sessionUuid("session-of-group-2"), "finish safely");
    await Promise.resolve();
    expect(sessionGoalStore.get(sessionUuid("session-of-group-2"))?.round).toBe(0);
    expect(memoryManager.sessions.saveSession).not.toHaveBeenCalled();

    finishCleanup();
    expect(await release).toEqual({ ok: true, released: true });
    await expect(repeatedRelease).resolves.toEqual({ ok: true, released: true });
    expect(unsubscribes[1]).toHaveBeenCalledTimes(1);
    expect(unsubscribes[0]).not.toHaveBeenCalled(); // the primary keeps its frames
  });

  it("seals admission synchronously and waits for an existing session mutation before cleanup", async () => {
    const { invoke, groups } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const groupRuntime = runtimes[1]!;
    let finishMutation!: () => void;
    const mutation = groupRuntime.activity.trackMutation(
      () => new Promise<void>((resolve) => { finishMutation = resolve; }),
    );
    expect(mutation).not.toBeNull();

    const release = invoke(CHANNELS.chat.groupRelease, "group-2") as Promise<unknown>;
    expect(groupRuntime.activity.isBusy()).toBe(true);
    expect(groups.get("group-2")!.isSessionTransitioning()).toBe(false);
    await Promise.resolve();
    expect(groups.get("group-2")!.cleanupSession).not.toHaveBeenCalled();

    finishMutation();
    await expect(release).resolves.toEqual({ ok: true, released: true });
    expect(groups.get("group-2")).toBeUndefined();
  });

  it("drains a real chat.new transition owner before releasing the group", async () => {
    const { invoke, groups } = await registerWithGroups();
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const group = groups.get("group-2")!;
    const groupRuntime = runtimes[1]!;
    let enteredNew!: () => void;
    let finishNew!: () => void;
    const newEntered = new Promise<void>((resolve) => { enteredNew = resolve; });
    group.newConversation.mockImplementationOnce(async () =>
      runFakeTransition(group, "new-conversation", async () => {
        enteredNew();
        await new Promise<void>((resolve) => { finishNew = resolve; });
      }));

    const starting = invoke(CHANNELS.chat.new, undefined, "group-2") as Promise<unknown>;
    await newEntered;
    expect(group.isSessionTransitioning()).toBe(true);
    const releasing = invoke(CHANNELS.chat.groupRelease, "group-2") as Promise<unknown>;
    expect(groupRuntime.activity.isBusy()).toBe(true);
    await Promise.resolve();
    expect(group.cleanupSession).not.toHaveBeenCalled();

    finishNew();
    await expect(starting).resolves.toEqual({ ok: true });
    await expect(releasing).resolves.toEqual({ ok: true, released: true });
    expect(group.cleanupSession).toHaveBeenCalledTimes(1);
  });

  it("renderer-lifetime release drains a real sessionResume transition instead of orphaning the group", async () => {
    const { window, events } = fakeRenderer();
    const { invoke, groups, onLoopCleaned } = await registerWithGroups(window);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const group = groups.get("group-2")!;
    let enteredResume!: () => void;
    let finishResume!: () => void;
    const resumeEntered = new Promise<void>((resolve) => { enteredResume = resolve; });
    group.resetAndResume.mockImplementationOnce(async (sessionId: string) =>
      runFakeTransition(group, "reset-and-resume", async () => {
        enteredResume();
        await new Promise<void>((resolve) => { finishResume = resolve; });
        group.sessionId = sessionId;
        return { ok: true, compacted: false, compactedAt: null, removedMessageCount: 0 };
      }));

    const resume = invoke(
      CHANNELS.chat.sessionResume,
      sessionUuid("session-renderer-race"),
      "group-2",
    ) as Promise<unknown>;
    await resumeEntered;
    for (const handler of events.destroyed ?? []) handler();
    await Promise.resolve();
    expect(onLoopCleaned).not.toHaveBeenCalledWith("group-2");
    expect(group.cleanupSession).not.toHaveBeenCalled();

    finishResume();
    await expect(resume).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(onLoopCleaned).toHaveBeenCalledWith("group-2"));
    expect(group.cleanupSession).toHaveBeenCalledTimes(1);
  });

  it("leaves the conversations of a page alone that loads again, and ends those it does not show any more", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { window, events } = fakeRenderer();
    const { invoke, groups, createGroupLoop, onLoopCleaned } = await registerWithGroups(window);
    await invoke(CHANNELS.chat.listCustomCommands, "group-2");
    const navigationListeners = events["did-navigate"].length;
    await invoke(CHANNELS.chat.listCustomCommands, "group-3");
    const running = groups.get("group-2")!;
    running.hasActiveTurn = () => true;
    expect(events["did-navigate"]).toHaveLength(navigationListeners);
    // Cancelled main-frame, in-page, and subframe navigation retain the owning document.
    expect(events["did-start-navigation"]).toBeUndefined();
    for (const handler of events["did-navigate"] ?? []) handler();
    await expect(invoke(CHANNELS.chat.getHistory, "group-2") as Promise<unknown>).resolves.toMatchObject({ sessionId: running.sessionId });
    expect(createGroupLoop).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(onLoopCleaned.mock.calls.map(([label]) => label)).toEqual(["group-3"]);
    expect(running.abortCurrentTurn).not.toHaveBeenCalled();
  });

  it("refuses a non-primary group when the process cannot release one", async () => {
    const { createConversationSurfaceRuntime } = await import("../../../engine/conversation-surface-runtime.js");
    const { registerChatHandlers } = await import("../chat.js");
    registerChatHandlers({
      conversationLoop: fakeLoop(MAIN_CHAT_GROUP_ID),
      conversationSurfaceRuntime: createConversationSurfaceRuntime(),
      settingsService: { get: vi.fn(() => fakeLlmSettings()), patch: vi.fn(async () => undefined) },
      memoryManager: {},
      getMainWindow: vi.fn(() => null),
    } as unknown as Parameters<typeof registerChatHandlers>[0]);
    const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(nativeChatFrameEvent(), ...args);
    await expect(invoke(CHANNELS.chat.listCustomCommands, "group-2")).rejects.toThrow("chat-groups-unavailable");
  });
});

describe("ave:chat:* across several main windows", () => {
  beforeEach(async () => {
    handlers.clear();
    unsubscribes.length = 0;
    runtimes.length = 0;
    vi.clearAllMocks();
    (await import("../../../main/app-state.js")).resetMainWindowsForTests();
  });

  function fakeMainWindow(id: number) {
    const events: RendererEvents = {};
    const webContents = {
      id: id * 10,
      isDestroyed: () => false,
      send: vi.fn(),
      mainFrame: { url: "file:///index.html" },
      on: (name: string, fn: (...args: unknown[]) => void) => { (events[name] ??= []).push(fn); },
    };
    return { window: { id, isDestroyed: () => false, webContents }, events };
  }

  it("keeps the primary bound while a reloaded secondary window reuses its first tile ID", async () => {
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    const secondary = fakeMainWindow(2);
    appState.registerMainWindow(primary.window as never, "primary");
    appState.registerMainWindow(secondary.window as never, "secondary");
    const { groups, main } = await registerWithGroups(primary.window);
    const from = (sender: { mainFrame: unknown }, channel: string) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error("Missing chat handler");
      return handler({ sender, senderFrame: sender.mainFrame }, MAIN_CHAT_GROUP_ID);
    };
    const before = await from(secondary.window.webContents, CHANNELS.chat.getHistory);
    const old = groups.get("window-20:main");
    if (!old) throw new Error("Missing secondary group");
    const cleanup = deferred<void>();
    old.cleanupSession.mockReturnValueOnce(cleanup.promise);
    const closing = from(secondary.window.webContents, CHANNELS.chat.groupRelease);
    for (const handler of secondary.events["did-navigate"] ?? []) handler();
    const fresh = await from(secondary.window.webContents, CHANNELS.chat.getHistory);
    expect(fresh).toMatchObject({ messages: [] });
    expect(fresh).not.toEqual(before);
    cleanup.resolve();
    await closing;
    expect(await from(secondary.window.webContents, CHANNELS.chat.getHistory)).toEqual(fresh);
    expect(await from(primary.window.webContents, CHANNELS.chat.getHistory)).toMatchObject({ sessionId: main.getSessionId() });
    expect(main.cleanupSession).not.toHaveBeenCalled();
  });

  describe("of a paired computer", () => {
    async function pairedComputer(approvalGate?: object, remoteConnection?: true) {
      const appState = await import("../../../main/app-state.js");
      const { createTailnetControllerActor } = await import("../../../main/conversation-command-port.js");
      const desk = fakeMainWindow(1);
      const remote = fakeMainWindow(2);
      const pairing = { current: true };
      const actor = createTailnetControllerActor("a".repeat(64), {
        pairedShare: { pairingId: crypto.randomUUID(), pairingEpoch: 1, shareId: crypto.randomUUID(), shareEpoch: 1, scope: crypto.randomUUID() },
        pairedShareGuard: { isCurrent: () => pairing.current, refreshCurrent: async () => pairing.current },
        ...(remoteConnection && { remoteConnection }),
      });
      appState.registerMainWindow(desk.window as never, "primary");
      const cut = new AbortController();
      appState.registerRemoteWindow(remote.window as never, { id: "laptop", name: "Laptop", ended: cut.signal, remoteUser: actor });
      const setup = await registerWithGroups(desk.window, undefined, approvalGate);
      const sender = remote.window.webContents;
      const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({ sender, senderFrame: sender.mainFrame }, ...args) as Promise<unknown>;
      await call(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID);
      const loop = setup.groups.get("window-20:main");
      if (!loop) throw new Error("Missing remote group");
      const runTurn = vi.fn(async (_input: string, callbacks: TurnCallbacks, ..._args: unknown[]) => {
        callbacks.onInputAdmitted?.();
        return { text: "", toolCalls: [], route: "default", stopReason: "end" };
      });
      Object.assign(loop, { runTurn });
      const turnOptions = () => runTurn.mock.calls[0]?.find((arg) => typeof arg === "object" && arg !== null && "inputOrigin" in arg);
      const deskSender = desk.window.webContents;
      const atDesk = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({ sender: deskSender, senderFrame: deskSender.mainFrame }, ...args) as Promise<unknown>;
      const moves = (window: typeof desk) => window.window.webContents.send.mock.calls.filter(([channel]) => channel === CHANNELS.chat.groupMoved).map(([, moved]) => moved as unknown);
      setup.main.newConversation.mockImplementation(async () => setup.main.replaceSession(crypto.randomUUID()));
      return { appState, desk, remote, pairing, cut, actor, call, atDesk, moves, loop, runTurn, turnOptions, ...setup };
    }

    it("runs a message as the remote user bound to its conversation, whatever the page claims", async () => {
      const { call, loop, runTurn, turnOptions, main } = await pairedComputer();
      await call(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "hello", personaPromptId: "claimed", expectedSessionId: loop.sessionId }, MAIN_CHAT_GROUP_ID);
      expect(runTurn).toHaveBeenCalledOnce();
      const options = turnOptions() as { remoteControllerAuthority?: RemoteControllerAuthority };
      expect(options).toMatchObject({ inputOrigin: "tailnet-surface", remoteControllerAuthority: { kind: "tailnet-controller" } });
      expect(isRemoteControllerBoundToSession(options.remoteControllerAuthority, loop.sessionId)).toBe(true);
      expect(isRemoteControllerBoundToSession(options.remoteControllerAuthority, main.sessionId)).toBe(false);
    });

    it.each([["the owner's own connection", true], ["a share", undefined]] as const)("knows who typed on %s, sent at once and queued", async (_who, own) => {
      const { call, runTurn } = await pairedComputer(undefined, own);
      const typedText = () => (runTurn.mock.lastCall?.find((arg) => typeof arg === "object" && arg !== null && "inputOrigin" in arg) as { typedText?: unknown } | undefined)?.typedText;
      await call(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "hello" }, MAIN_CHAT_GROUP_ID);
      expect(typedText()).toEqual(own ? ["hello"] : undefined);
      const { snapshot } = await call(CHANNELS.chat.queueInput, { kind: "snapshot" }, MAIN_CHAT_GROUP_ID) as { snapshot: { generation: number } };
      await call(CHANNELS.chat.queueInput, { kind: "add", mode: "queue", generation: snapshot.generation, text: "next" }, MAIN_CHAT_GROUP_ID, true);
      await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2));
      expect(typedText()).toEqual(own ? ["next"] : []);
    });

    it.each(["owner", "guest", "revoked", "disconnected"] as const)("reserves fresh input during the final save only for a live owner window (%s)", async scenario => {
      const { call, runTurn, loop, pairing, cut } = await pairedComputer(undefined, scenario === "guest" ? undefined : true);
      const save = deferred<void>();
      runTurn.mockImplementationOnce(async (_input, callbacks) => {
        callbacks.onInputAdmitted?.();
        await save.promise;
        return { text: "", toolCalls: [], route: "default", stopReason: "interrupted" };
      });
      const queue = (command: unknown, keyboard = false) => call(CHANNELS.chat.queueInput, command, MAIN_CHAT_GROUP_ID, keyboard);
      const { snapshot } = await queue({ kind: "snapshot" }) as { snapshot: { generation: string } };
      const original = call(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "first" }, MAIN_CHAT_GROUP_ID);
      await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
      const stop = call(CHANNELS.chat.abort, MAIN_CHAT_GROUP_ID);
      try {
        await vi.waitFor(async () => expect(await queue({ kind: "snapshot" })).toMatchObject({ stopping: true }));
        const draft = { kind: "interrupt", ids: [], generation: snapshot.generation, draft: { text: "next" } };
        const refused = { ok: false, error: "user-keyboard-required" };
        expect(await queue(draft, true)).toEqual(refused);
        const reserve = { ...draft, afterStop: true };
        expect(await queue(reserve)).toEqual(refused);
        expect(await queue(reserve, true)).toMatchObject(scenario === "guest" ? refused : { ok: true });
        expect(runTurn).toHaveBeenCalledOnce();
        if (scenario === "revoked") pairing.current = false;
        if (scenario === "disconnected") cut.abort();
      } finally {
        save.resolve();
        await Promise.all([stop, original]);
      }
      if (scenario === "owner") {
        await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2));
        const options = runTurn.mock.lastCall?.find(arg => typeof arg === "object" && arg !== null && "inputOrigin" in arg) as { remoteControllerAuthority?: RemoteControllerAuthority };
        expect(options).toMatchObject({ inputOrigin: "tailnet-surface", typedText: ["next"] });
        expect(isRemoteControllerBoundToSession(options.remoteControllerAuthority, loop.sessionId)).toBe(true);
      } else {
        await new Promise(resolve => setImmediate(resolve));
        expect(runTurn).toHaveBeenCalledOnce();
      }
    });

    it("runs a queued message as the remote user too", async () => {
      const { call, runTurn, turnOptions } = await pairedComputer();
      const { snapshot } = await call(CHANNELS.chat.queueInput, { kind: "snapshot" }, MAIN_CHAT_GROUP_ID) as { snapshot: { generation: number } };
      await call(CHANNELS.chat.queueInput, { kind: "add", mode: "queue", generation: snapshot.generation, text: "next" }, MAIN_CHAT_GROUP_ID, true);
      await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
      expect(turnOptions()).toMatchObject({ inputOrigin: "tailnet-surface", remoteControllerAuthority: { kind: "tailnet-controller" } });
    });

    it("goes on with a goal as the remote user too, until the connection ends", async () => {
      const { loop, cut, runTurn, turnOptions, main, sessionGoalStore } = await pairedComputer();
      const ended = new Promise<void>((resolve) => cut.signal.addEventListener("abort", () => { resolve(); }));
      runTurn.mockImplementation(async () => { await ended; await sessionGoalStore.pause(loop.sessionId); return { text: "", toolCalls: [], route: "default", stopReason: "interrupted" }; });
      await sessionGoalStore.set(loop.sessionId, "finish the goal");
      await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
      const options = turnOptions() as { remoteControllerAuthority?: RemoteControllerAuthority };
      expect(options).toMatchObject({ inputOrigin: "tailnet-surface", continuesGoal: true, remoteControllerAuthority: { kind: "tailnet-controller" } });
      expect(isRemoteControllerBoundToSession(options.remoteControllerAuthority, loop.sessionId)).toBe(true);
      expect(isRemoteControllerBoundToSession(options.remoteControllerAuthority, main.sessionId)).toBe(false);
      const signals = [...runTurn.mock.calls[0]!, options].flatMap((arg) => arg instanceof AbortSignal ? [arg] : typeof arg === "object" && arg !== null && "abortSignal" in arg ? [arg.abortSignal as AbortSignal] : []);
      expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
      cut.abort();
      expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    });

    it("does not go on with a goal once the pairing is cut", async () => {
      const { loop, pairing, runTurn, sessionGoalStore } = await pairedComputer();
      pairing.current = false;
      await sessionGoalStore.set(loop.sessionId, "finish the goal");
      await new Promise((resolve) => setImmediate(resolve));
      expect(runTurn).not.toHaveBeenCalled();
      expect(sessionGoalStore.get(loop.sessionId)).toMatchObject({ status: "running", round: 0 });
    });

    it("refuses a message that arrives without that user", async () => {
      const { actor, loop, runTurn } = await pairedComputer();
      const { handleChatSend } = await import("../../handlers/chat.js");
      const { createConversationCommandPort, DESKTOP_CONVERSATION_ACTOR } = await import("../../../main/conversation-command-port.js");
      const { createConversationSurfaceRuntime } = await import("../../../engine/conversation-surface-runtime.js");
      const deps = { conversationLoop: loop, remoteUser: actor } as unknown as Parameters<typeof handleChatSend>[0];
      const port = createConversationCommandPort(deps, createConversationSurfaceRuntime());
      const refused = { ok: false, error: "remote-user-required" };
      await expect(port.execute(DESKTOP_CONVERSATION_ACTOR, { kind: "message.send", payload: { ...KEYBOARD_GESTURE, input: "hello" } })).resolves.toEqual(refused);
      await expect(handleChatSend(deps, { input: "hello", inputOrigin: "tailnet-surface" }, {} as never)).resolves.toEqual(refused);
      expect(runTurn).not.toHaveBeenCalled();
    });

    it("does nothing any more once the pairing is cut", async () => {
      const { call, pairing, runTurn } = await pairedComputer();
      pairing.current = false;
      await expect(call(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "hello" }, MAIN_CHAT_GROUP_ID)).resolves.toEqual({ ok: false, error: "remote-controller-revoked" });
      expect(runTurn).not.toHaveBeenCalled();
    });

    it("never counts as a keystroke at this computer", async () => {
      const { call, remote } = await pairedComputer();
      const { captureKeyboardSurface } = await import("../../../main/approval-surfaces.js");
      expect(captureKeyboardSurface(remote.window.webContents as never)).toBeNull();
      await expect(call(CHANNELS.chat.guide, "and this", MAIN_CHAT_GROUP_ID, KEYBOARD_GESTURE)).resolves.toMatchObject({ ok: false });
      await expect(call(CHANNELS.chat.sendRoutineRequest, "every day", true, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ ok: false });
    });

    it("is no window of this computer: not in use, not primary; its cards and questions are shown by it", async () => {
      const { appState, desk, remote, loop } = await pairedComputer();
      appState.markMainWindowFocused(remote.window as never);
      expect(appState.getMainWindows()).toEqual([desk.window]);
      expect(appState.getMainWindow()).toBe(desk.window);
      expect(appState.getMainAndRemoteWindows()).toEqual([desk.window, remote.window]);
      expect(approvalSurfaceRegistry.resolve(loop.sessionId)).toBe(testSurface(remote.window.webContents));
      expect(appState.resolveQuestionSurface(loop.sessionId)).toBe(testSurface(remote.window.webContents));
      // What belongs to no conversation, such as a change of the permission mode, asks at this computer.
      expect(approvalSurfaceRegistry.resolve(undefined)).toBe(testSurface(desk.window.webContents));
      appState.unregisterMainWindow(desk.window as never);
      expect(appState.getMainWindow()).toBeNull();
      expect(appState.nextMainWindowRole()).toBe("primary");
    });

    it("takes a conversation with its running turn from the office tile, and the office brings it back", async () => {
      const { appState, desk, remote, call, atDesk, moves, main, onLoopCleaned } = await pairedComputer();
      const sessionId = main.sessionId;
      main.hasActiveTurn = () => true;
      await expect(call(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ ok: true, moved: true });
      expect(moves(remote)).toEqual([{ chatGroupId: MAIN_CHAT_GROUP_ID, sessionId }]);
      expect(moves(desk)).toEqual([{ chatGroupId: MAIN_CHAT_GROUP_ID, sessionId, movedTo: { computer: "Laptop" } }]);
      expect(approvalSurfaceRegistry.resolve(sessionId)).toBe(testSurface(remote.window.webContents));
      expect(appState.hasConversations(remote.window.webContents as never)).toBe(true);
      expect(appState.hasRunningConversation(remote.window.webContents as never)).toBe(true);
      main.hasActiveTurn = () => false;
      expect(appState.hasRunningConversation(remote.window.webContents as never)).toBe(false);
      main.hasActiveTurn = () => true;
      expect(main.abortCurrentTurn).not.toHaveBeenCalled();
      expect(main.sessionId).toBe(sessionId);
      await vi.waitFor(() => expect(onLoopCleaned).toHaveBeenCalledWith("window-20:main"));

      const inItsPlace = await atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID) as { sessionId: string };
      expect(inItsPlace.sessionId).not.toBe(sessionId);
      await expect(atDesk(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ ok: false, heldBy: "Laptop" });
      await expect(atDesk(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID, { take: true })).resolves.toMatchObject({ ok: true, moved: true });
      expect(moves(remote).at(-1)).toEqual({ chatGroupId: MAIN_CHAT_GROUP_ID, sessionId, movedTo: { computer: null } });
      expect(approvalSurfaceRegistry.resolve(sessionId)).toBe(testSurface(desk.window.webContents));
      await expect(atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ sessionId });
      expect(appState.hasConversations(remote.window.webContents as never)).toBe(false);
      expect(main.abortCurrentTurn).not.toHaveBeenCalled();
    });

    it("gives its conversation to the first tile of the office, which has the main one again with its next conversation", async () => {
      const { call, atDesk, loop, main } = await pairedComputer();
      const sessionId = loop.sessionId;
      await expect(atDesk(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID, { take: true })).resolves.toMatchObject({ ok: true, moved: true });
      await expect(atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ sessionId });
      expect(await call(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).not.toMatchObject({ sessionId });
      await atDesk(CHANNELS.chat.new, undefined, MAIN_CHAT_GROUP_ID);
      await expect(atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ sessionId: main.sessionId });
    });

    it("hears that its conversation waits for a card at this computer, and when that is over", async () => {
      const gate = { waiting: false, changed: () => {} };
      const { call, remote } = await pairedComputer({
        waitsAtThisComputer: () => gate.waiting, onConversationInputHoldChanged: (listener: () => void) => { gate.changed = listener; return () => {}; },
      });
      const told = () => remote.window.webContents.send.mock.calls.filter(([channel]) => channel === CHANNELS.chat.waitsAtComputer).map(([, state]) => state as unknown);
      for (const waiting of [true, true, false]) {
        gate.waiting = waiting;
        gate.changed();
      }
      const state = (waiting: boolean) => ({ chatGroupId: MAIN_CHAT_GROUP_ID, waiting });
      expect(told().slice(-2)).toEqual([state(true), state(false)]);
      gate.waiting = true;
      await call(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID);
      expect(told().at(-1)).toEqual(state(true));
    });

    it("leaves the running answer in the first tile of the office alone when its page loads again", async () => {
      const { atDesk, desk, loop } = await pairedComputer();
      const sessionId = loop.sessionId;
      await atDesk(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID, { take: true });
      loop.hasActiveTurn = () => true;
      for (const handler of desk.events["did-navigate"] ?? []) handler();
      await expect(atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ sessionId });
      expect(loop.abortCurrentTurn).not.toHaveBeenCalled();
    });

    it("tells the lists of this computer about a conversation that moved", async () => {
      const { atDesk, desk, loop } = await pairedComputer();
      const lists = () => desk.window.webContents.send.mock.calls.filter(([channel]) => channel === CHANNELS.chat.sessionsChanged).length;
      const before = lists();
      await atDesk(CHANNELS.chat.sessionResume, loop.sessionId, MAIN_CHAT_GROUP_ID, { take: true });
      expect(lists()).toBe(before + 1);
    });

    it("does not take a tile whose own turn runs", async () => {
      const { call, loop, main } = await pairedComputer();
      loop.hasActiveTurn = () => true;
      await expect(call(CHANNELS.chat.sessionResume, main.sessionId, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ ok: false, error: "streaming-active" });
    });

    it("moves what waits in the queue along", async () => {
      const { remote, call, atDesk, main } = await pairedComputer();
      const sessionId = main.sessionId;
      main.hasActiveTurn = () => true;
      const { snapshot } = await atDesk(CHANNELS.chat.queueInput, { kind: "snapshot" }, MAIN_CHAT_GROUP_ID) as { snapshot: { generation: number } };
      await atDesk(CHANNELS.chat.queueInput, { kind: "add", mode: "queue", generation: snapshot.generation, text: "next" }, MAIN_CHAT_GROUP_ID);
      await call(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID);
      await expect(call(CHANNELS.chat.queueInput, { kind: "snapshot" }, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ snapshot: { rows: [{ text: "next" }] } });
      await call(CHANNELS.chat.queueInput, { kind: "add", mode: "queue", generation: snapshot.generation, text: "and then" }, MAIN_CHAT_GROUP_ID);
      await vi.waitFor(() => expect(remote.window.webContents.send.mock.calls.filter(([channel]) => channel === CHANNELS.chat.queueUpdated).at(-1)?.[1])
        .toMatchObject({ chatGroupId: MAIN_CHAT_GROUP_ID, snapshot: { rows: [{ text: "next" }, { text: "and then" }] } }));
      await atDesk(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID, { take: true });
      await expect(atDesk(CHANNELS.chat.queueInput, { kind: "snapshot" }, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ snapshot: { rows: [{ text: "next" }, { text: "and then" }] } });
    });

    it("ends the main conversation with its window, and the office tile goes on", async () => {
      const { remote, call, atDesk, main } = await pairedComputer();
      const sessionId = main.sessionId;
      await call(CHANNELS.chat.sessionResume, sessionId, MAIN_CHAT_GROUP_ID);
      for (const handler of remote.events.destroyed ?? []) handler();
      await vi.waitFor(() => expect(main.abortCurrentTurn).toHaveBeenCalled());
      await vi.waitFor(() => expect(main.sessionId).not.toBe(sessionId));
      await expect(atDesk(CHANNELS.chat.getHistory, MAIN_CHAT_GROUP_ID)).resolves.toMatchObject({ sessionId: main.sessionId });
    });

    it("stops a turn it started when the pairing is cut, also after the office took the conversation", async () => {
      const { call, atDesk, cut, loop, runTurn } = await pairedComputer();
      const answer = deferred<{ text: string; toolCalls: never[]; route: string; stopReason: string }>();
      runTurn.mockImplementation((_input, callbacks) => {
        callbacks.onInputAdmitted?.();
        return answer.promise;
      });
      const sent = call(CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "hello" }, MAIN_CHAT_GROUP_ID);
      await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
      await expect(atDesk(CHANNELS.chat.sessionResume, loop.sessionId, MAIN_CHAT_GROUP_ID, { take: true })).resolves.toMatchObject({ moved: true });
      const signal = runTurn.mock.calls[0]?.find((arg) => arg instanceof AbortSignal);
      expect(signal?.aborted).toBe(false);
      cut.abort();
      expect(signal?.aborted).toBe(true);
      answer.resolve({ text: "", toolCalls: [], route: "default", stopReason: "end" });
      await sent;
    });

    it("stops its running turn when its window closes", async () => {
      const { remote, loop, onLoopCleaned } = await pairedComputer();
      for (const handler of remote.events.destroyed ?? []) handler();
      expect(loop.abortCurrentTurn).toHaveBeenCalled();
      await vi.waitFor(() => expect(onLoopCleaned).toHaveBeenCalledWith("window-20:main"));
    });
  });

  it("scopes a secondary window's tiles to that window and releases only them when it closes", async () => {
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    const secondary = fakeMainWindow(2);
    appState.registerMainWindow(primary.window as never, "primary");
    appState.registerMainWindow(secondary.window as never, "secondary");
    const { main, groups, createGroupLoop, onLoopCleaned } = await registerWithGroups(primary.window);
    const from = (sender: { mainFrame: unknown }) => (channel: string, ...args: unknown[]) =>
      handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args);
    const fromPrimary = from(primary.window.webContents);
    const fromSecondary = from(secondary.window.webContents);

    // Tile ids are window-scoped; only the primary conversation id is global.
    await fromPrimary(CHANNELS.chat.listCustomCommands, "group-2");
    await fromSecondary(CHANNELS.chat.listCustomCommands, MAIN_CHAT_GROUP_ID);
    await fromSecondary(CHANNELS.chat.listCustomCommands, "group-2");
    expect(createGroupLoop.mock.calls.map((call) => call[0])).toEqual([
      "group-2",
      "window-20:main",
      "window-20:group-2",
    ]);
    expect(main.getSessionProjectContext).not.toHaveBeenCalled();
    expect(groups.get("group-2")).not.toBe(groups.get("window-20:group-2"));
    expect(approvalSurfaceRegistry.resolve(main.getSessionId())).toBe(testSurface(primary.window.webContents));
    expect(approvalSurfaceRegistry.resolve(groups.get("group-2")!.getSessionId())).toBe(testSurface(primary.window.webContents));
    expect(approvalSurfaceRegistry.resolve(groups.get("window-20:group-2")!.getSessionId())).toBe(testSurface(secondary.window.webContents));
    const releasedSession = groups.get("window-20:main")!.getSessionId();

    await expect(fromSecondary(CHANNELS.chat.groupRelease, MAIN_CHAT_GROUP_ID))
      .resolves.toEqual({ ok: true, released: true });
    expect(onLoopCleaned).toHaveBeenCalledWith("window-20:main");
    expect(approvalSurfaceRegistry.resolve(releasedSession)).toBeNull();
    expect(main.newConversation).not.toHaveBeenCalled();

    secondary.events.destroyed![0]!();
    await vi.waitFor(() => expect(onLoopCleaned).toHaveBeenCalledWith("window-20:group-2"));
    expect(onLoopCleaned).not.toHaveBeenCalledWith("group-2");
  });

  it("answers which window shows a session, and leaves a secondary window's tiles alone when the primary closes", async () => {
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    const secondary = fakeMainWindow(2);
    let primaryClosed = false;
    const primaryWindow = { ...primary.window, isDestroyed: () => primaryClosed };
    appState.registerMainWindow(primaryWindow as never, "primary");
    appState.registerMainWindow(secondary.window as never, "secondary");
    const { main, groups, onLoopCleaned } = await registerWithGroups(primaryWindow);
    const fromSecondary = (channel: string, ...args: unknown[]) =>
      handlers.get(channel)!({ sender: secondary.window.webContents, senderFrame: secondary.window.webContents.mainFrame }, ...args);

    await fromSecondary(CHANNELS.chat.listCustomCommands, "group-2");
    const secondarySession = groups.get("window-20:group-2")!.sessionId;
    expect(appState.findSessionMainWindowContents(secondarySession)).toBe(secondary.window.webContents);
    expect(appState.findSessionMainWindowContents(main.sessionId)).toBe(primary.window.webContents);
    expect(appState.findSessionMainWindowContents("no-tile-holds-this")).toBeNull();

    primaryClosed = true;
    appState.unregisterMainWindow(primaryWindow as never);
    expect(appState.isSecondaryMainWindowContents(secondary.window.webContents)).toBe(true);
    expect(appState.findSessionMainWindowContents(secondarySession)).toBe(secondary.window.webContents);
    expect(appState.findSessionMainWindowContents(main.sessionId)).toBeNull();
    await fromSecondary(CHANNELS.chat.listCustomCommands, "group-2");
    expect(groups.get("window-20:group-2")!.sessionId).toBe(secondarySession);
    expect(onLoopCleaned).not.toHaveBeenCalled();
  });

  it("refuses an unregistered surface before creating a global chat group", async () => {
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    appState.registerMainWindow(primary.window as never, "primary");
    const { createGroupLoop } = await registerWithGroups(primary.window);
    const contents = { id: 999, mainFrame: { url: "file:///index.html" }, isDestroyed: () => false };
    expect(await handlers.get(CHANNELS.chat.getHistory)!({ sender: contents, senderFrame: contents.mainFrame }, "group-2")).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(createGroupLoop).not.toHaveBeenCalled();
  });

  it("answers a foreign-origin history read with the refusal and no history data", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    appState.registerMainWindow(primary.window as never, "primary");
    await registerWithGroups(primary.window);
    const owner = primary.window.webContents;
    const reply = await handlers.get(CHANNELS.chat.getHistory)?.({ sender: owner, senderFrame: { url: "https://evil.example/" } }, MAIN_CHAT_GROUP_ID);
    expect(reply).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(reply).not.toHaveProperty("messages");
    expect(reply).not.toHaveProperty("sessionId");
    expect(capture.events).toEqual([{ event: "ipc_sender_refused", channel: CHANNELS.chat.getHistory }]);
  });

  it.each(["subframe", "unregistered window"] as const)("refuses %s group reads and mutations before they can assign approval ownership", async (kind) => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    appState.registerMainWindow(primary.window as never, "primary");
    const { main, createGroupLoop } = await registerWithGroups(primary.window);
    const owner = primary.window.webContents;
    const unregistered = fakeMainWindow(99).window.webContents;
    const invalid = kind === "subframe"
      ? { sender: owner, senderFrame: { url: owner.mainFrame.url } }
      : { sender: unregistered, senderFrame: unregistered.mainFrame };
    const native = { sender: owner, senderFrame: owner.mainFrame };
    const registration = vi.spyOn(await import("../../../permissions/approval-surface-registry.js"), "updateApprovalSurface");
    try {
      expect(await handlers.get(CHANNELS.chat.getHistory)!(invalid, "new-group")).toEqual({ ok: false, error: "unauthorized-frame" });
      await expect(handlers.get(CHANNELS.chat.new)!(invalid, undefined, MAIN_CHAT_GROUP_ID)).rejects.toThrow("unauthorized-frame");
      await expect(handlers.get(CHANNELS.chat.sessionResume)!(invalid, main.getSessionId(), MAIN_CHAT_GROUP_ID)).rejects.toThrow("unauthorized-frame");
      await expect(handlers.get(CHANNELS.chat.groupRelease)!(invalid, MAIN_CHAT_GROUP_ID)).resolves.toEqual({ ok: false, error: "unauthorized-frame" });
      expect(registration).not.toHaveBeenCalled();
      expect(createGroupLoop).not.toHaveBeenCalled();
      expect(main.newConversation).not.toHaveBeenCalled();
      expect(main.resetAndResume).not.toHaveBeenCalled();
      for (const channel of [CHANNELS.chat.getHistory, CHANNELS.chat.new, CHANNELS.chat.sessionResume, CHANNELS.chat.groupRelease]) {
        expect(capture.events).toContainEqual({ event: "ipc_sender_refused", channel });
      }
      expect(approvalSurfaceRegistry.resolve(main.getSessionId())).toBe(testSurface(owner));
      // A native surface adopting a cached conversation refreshes delivery.
      expect(await handlers.get(CHANNELS.chat.listCustomCommands)!(native, MAIN_CHAT_GROUP_ID)).toMatchObject({ commands: expect.any(Array) });
      expect(await handlers.get(CHANNELS.chat.getHistory)!(native, MAIN_CHAT_GROUP_ID)).toMatchObject({ sessionId: main.getSessionId() });
      expect(registration).toHaveBeenCalledTimes(2);
      expect(registration).toHaveBeenNthCalledWith(1, {
        kind: "attach", sessionId: main.getSessionId(), surface: testSurface(owner),
      });
      expect(registration).toHaveBeenNthCalledWith(2, {
        kind: "attach", sessionId: main.getSessionId(), surface: testSurface(owner),
      });
    } finally {
      registration.mockRestore();
    }
  });

  it("transfers a released conversation's explicit approval owner when another window resumes it", async () => {
    const appState = await import("../../../main/app-state.js");
    const primary = fakeMainWindow(1);
    const secondary = fakeMainWindow(2);
    appState.registerMainWindow(primary.window as never, "primary");
    appState.registerMainWindow(secondary.window as never, "secondary");
    const { groups } = await registerWithGroups(primary.window);
    const from = (sender: { mainFrame: unknown }, channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args);
    await from(primary.window.webContents, CHANNELS.chat.listCustomCommands, "group-2");
    const sessionId = groups.get("group-2")!.getSessionId();
    expect(approvalSurfaceRegistry.resolve(sessionId)).toBe(testSurface(primary.window.webContents));
    await expect(from(secondary.window.webContents, CHANNELS.chat.sessionResume, sessionId, "group-2"))
      .resolves.toMatchObject({ ok: false, error: "session-open-in-other-group" });
    expect(approvalSurfaceRegistry.resolve(sessionId)).toBe(testSurface(primary.window.webContents));
    await from(primary.window.webContents, CHANNELS.chat.groupRelease, "group-2");
    expect(approvalSurfaceRegistry.resolve(sessionId)).toBeNull();
    await expect(from(secondary.window.webContents, CHANNELS.chat.sessionResume, sessionId, "group-2"))
      .resolves.toMatchObject({ ok: true });
    expect(approvalSurfaceRegistry.resolve(sessionId)).toBe(testSurface(secondary.window.webContents));
  });
});
