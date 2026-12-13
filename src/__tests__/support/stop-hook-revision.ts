import { createLegacyChatStreamEventSink, type LegacyChatStreamProjectionOptions } from "../../api/platform-conversation-legacy-adapter.js";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import { runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import type { ChatStreamEvent } from "../../lib/chat-stream-state.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { deferred } from "./deferred.js";
import { userKeyboardTurn } from "./user-keyboard-turn.js";

export function deferStopHookRevision() {
  const entered = deferred<void>();
  const release = deferred<void>();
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
        entered.resolve();
        await release.promise;
        return { decision: "deny", results: [{ blockFeedback: "Revise the answer." }] };
      },
    },
  }));
  loop.provider = new ScriptedTurnProvider(["Draft answer", "Revised answer"].map((text) => [
    { type: "text_delta", text },
    { type: "message_complete", stopReason: "end_turn" },
  ]));
  return {
    loop,
    entered: entered.promise,
    release: release.resolve,
    run: (emit: (frame: ChatStreamEvent) => void, projection: LegacyChatStreamProjectionOptions, abortSignal?: AbortSignal) =>
      runStreamedTurn(loop, "Question", createLegacyChatStreamEventSink((_channel, payload) => {
        emit(payload as ChatStreamEvent);
      }, projection), { ...userKeyboardTurn(), ...(abortSignal ? { abortSignal } : {}) }),
  };
}
