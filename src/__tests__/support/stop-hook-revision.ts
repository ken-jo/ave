import { createLegacyChatStreamEventSink } from "../../api/platform-conversation-legacy-adapter.js";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import { runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import type { ChatStreamEvent } from "../../lib/chat-stream-state.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { userKeyboardTurn } from "./user-keyboard-turn.js";

export function createStopHookRevisionLoop() {
  let requestedRevision = false;
  const allow = async () => ({ decision: "allow", results: [] });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    disableSessionPersistence: true,
    settingsService: { get: () => fakeLlmSettings({ model: "gpt-4o-mini" }), getSecret: () => undefined },
    scriptHookManager: {
      setTrustedHooks() {},
      setTrustedRegistry() {},
      size: () => 0,
      runUserPromptSubmit: allow,
      async runLifecycleEvent(event: string) {
        if (event !== "Stop" || requestedRevision) return allow();
        requestedRevision = true;
        return { decision: "deny", results: [{ blockFeedback: "Revise the answer." }] };
      },
    },
  }));
  loop.provider = new ScriptedTurnProvider(["Draft answer", "Revised answer"].map((text) => [
    { type: "text_delta", text },
    { type: "message_complete", stopReason: "end_turn" },
  ]));
  return loop;
}

export async function collectStopHookRevisionFrames(conversationId: string): Promise<ChatStreamEvent[]> {
  const frames: ChatStreamEvent[] = [];
  const sink = createLegacyChatStreamEventSink((_channel, payload) => {
    frames.push(payload as unknown as ChatStreamEvent);
  }, { streamId: 1, sessionId: conversationId, answerConversationId: conversationId });
  await runStreamedTurn(createStopHookRevisionLoop(), "Question", sink, userKeyboardTurn());
  return frames;
}
