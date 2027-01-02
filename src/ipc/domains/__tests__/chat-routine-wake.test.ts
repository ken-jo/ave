// A connected schedule's turn enters the chat tile that holds its chat, through the same host-submitted turn path session-goal
// revival uses, and only when that tile is free.
import { installNativeChatWindow } from "../../../__tests__/support/native-chat-window.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConversationSurfaceRuntime } from "../../../engine/conversation-surface-runtime.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { sessionAuthorityWithheld } from "../../../shared/turn-extension-policy.js";
import { inScheduledWake as wake } from "../../../__tests__/support/scheduled-wake.js";
import { makeSessionGoalStore } from "../../../__tests__/test-helpers.js";
import type { SessionGoalStore } from "../../../main/session-goal-store.js";
import type { ConversationStreamEventSink } from "../../handlers/chat-stream.js";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));

const streamed: Array<{ input: string; options: Record<string, unknown>; withheld: boolean }> = [];
let refusal: { hostDenial?: "no-approver" } | undefined;
vi.mock("../../handlers/chat-stream.js", async (original) => ({
  ...(await original<typeof import("../../handlers/chat-stream.js")>()),
  runStreamedTurn: vi.fn(async (_loop: unknown, input: string, sink: ConversationStreamEventSink, options: Record<string, unknown>) => {
    await Promise.resolve();
    streamed.push({ input, options, withheld: sessionAuthorityWithheld() });
    if (typeof options.onInputAccepted !== "function") throw new Error("Missing schedule admission callback");
    options.onInputAccepted();
    if (refusal) {
      sink({
        kind: "tool.completed", ...refusal,
        tool: { name: "bash", groupId: "turn", toolUseId: "call", displayOrder: 0 },
        isError: true, durationMs: 0, ownerDetail: { result: "Refused" },
      });
      return { text: "", toolCalls: [], route: "llm", stopReason: "end_turn", allToolCallsRefused: true };
    }
    return { text: "", toolCalls: [], route: "llm" };
  }),
}));

const SESSION = "33333333-3333-4333-8333-333333333333";

async function setup(activeTurn = false, sessionGoalStore?: SessionGoalStore) {
  streamed.length = 0;
  const { registerChatHandlers } = await import("../chat.js");
  const { wakeRoutineChat } = await import("../../../main/app-state.js");
  await installNativeChatWindow();
  registerChatHandlers({
    conversationLoop: {
      getSessionId: () => SESSION,
      getSessionKind: () => "main",
      hasProvider: () => true,
      hasActiveTurn: () => activeTurn,
      abortCurrentTurn: vi.fn(),
      getHistory: () => ({ length: 0, getMessages: () => [] }),
    },
    conversationSurfaceRuntime: createConversationSurfaceRuntime(),
    sessionGoalStore,
    settingsService: { get: vi.fn((key?: string) => (key === "llm" ? fakeLlmSettings() : {})), patch: vi.fn(async () => undefined) },
    memoryManager: {
      sessions: {
        loadMainActiveSessionState: vi.fn(() => null),
        markMainActiveFresh: vi.fn(async () => undefined),
        saveSessionMetadata: vi.fn(async () => undefined),
      },
    },
    getMainWindow: vi.fn(() => null),
  } as unknown as Parameters<typeof registerChatHandlers>[0]);
  return wakeRoutineChat;
}

const turn = { withheld: wake, input: "check the build", displayText: "Scheduled prompt · Build", scope: { pluginIds: { mode: "deny-all" as const }, forcedPluginIds: [], directories: [] } };

afterEach(async () => {
  refusal = undefined;
  (await import("../../../main/app-state.js")).setRoutineChatWaker(null);
});

describe("waking a chat for a connected schedule", () => {
  it("runs a host-submitted turn that counts like the person's own message in a tile that a window shows", async () => {
    const wakeRoutineChat = await setup();
    expect(await wakeRoutineChat(SESSION, turn)).toEqual({ status: "ran" });
    expect(streamed).toEqual([{
      input: "check the build",
      options: { settingsService: expect.anything(), inputOrigin: "agent-message", displayText: "Scheduled prompt · Build", hostSubmitted: true, routineScope: turn.scope, watchedSchedule: true, onInputAccepted: expect.any(Function) },
      withheld: false,
    }]);
  });

  // That ConversationLoop.runTurn keeps the withheld context for the turn's tool calls is engine/__tests__/scheduled-wake-authority.test.ts.
  it("runs without the chat's answers in an idle main conversation that has no window, instead of skipping it as busy forever", async () => {
    const wakeRoutineChat = await setup();
    (await import("../../../main/app-state.js")).resetMainWindowsForTests();
    expect(await wakeRoutineChat(SESSION, turn)).toEqual({ status: "ran" });
    expect(streamed).toEqual([expect.objectContaining({ withheld: true, options: expect.not.objectContaining({ watchedSchedule: true }) })]);
  });

  it.each([
    [{ hostDenial: "no-approver" } as const, "routine-approval-needed"],
    [{}, "routine-tool-calls-blocked"],
  ])("reports the refusal reason in a windowless main conversation (%s)", async (toolRefusal, reason) => {
    const wakeRoutineChat = await setup();
    (await import("../../../main/app-state.js")).resetMainWindowsForTests();
    refusal = toolRefusal;
    expect(await wake(() => wakeRoutineChat(SESSION, turn))).toEqual({ status: "failed", reason });
  });

  it("does not go on with a goal that a run set while no window shows its chat", async () => {
    const { store } = makeSessionGoalStore();
    const wakeRoutineChat = await setup(false, store);
    (await import("../../../main/app-state.js")).resetMainWindowsForTests();
    const withheld = <T>(run: () => Promise<T>): Promise<T> => wake(async () => { await store.set(SESSION, "finish it"); return run(); });
    expect(await wakeRoutineChat(SESSION, { ...turn, withheld })).toEqual({ status: "ran" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.get(SESSION)).toMatchObject({ status: "running", round: 0 });
    expect(streamed).toHaveLength(1);
  });

  it("answers not-open for a chat no tile holds", async () => {
    const wakeRoutineChat = await setup();
    expect(await wakeRoutineChat("44444444-4444-4444-8444-444444444444", turn)).toEqual({ status: "not-open" });
    expect(streamed).toEqual([]);
  });

  it("answers busy and starts nothing while the tile runs a turn", async () => {
    const wakeRoutineChat = await setup(true);
    expect(await wakeRoutineChat(SESSION, turn)).toEqual({ status: "busy" });
    expect(streamed).toEqual([]);
  });
});
