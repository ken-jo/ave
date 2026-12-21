import { createLegacyChatStreamEventSink, type LegacyChatStreamProjectionOptions } from "../../api/platform-conversation-legacy-adapter.js";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import type { StreamEvent } from "../../engine/llm/types.js";
import { runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import type { ChatStreamEvent } from "../../lib/chat-stream-state.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { deferred } from "./deferred.js";
import { streamedKeyboardTurn } from "./user-keyboard-turn.js";

export function deferStopHookRevision(outcome?: "success" | "error" | "interrupted", reasoningRounds = 0, revisedText = "Revised answer") {
  const entered = deferred<void>();
  const release = deferred<void>();
  const revisionStarted = deferred<void>();
  const finishRevision = deferred<void>();
  let requestedRevision = false;
  const allow = async () => ({ decision: "allow", results: [] });
  const features = { suggestedRepliesEnabled: true };
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    disableSessionPersistence: true,
    settingsService: {
      get: (section: string) => section === "features" ? features : fakeLlmSettings({ model: "gpt-4o-mini" }),
      getSaved: () => features,
      onChanged: () => () => undefined,
      getSecret: () => undefined,
    },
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
  let round = 0;
  loop.provider = {
    vendor: "openai",
    async *streamTurn(): AsyncIterable<StreamEvent> {
      if (++round === 1) {
        yield { type: "text_delta", text: "Draft answer" };
      } else if (round <= reasoningRounds + 1) {
        yield { type: "reasoning_delta", text: `Revision thought ${round - 1}` };
      } else {
        if (outcome === "success" || reasoningRounds > 0) {
          yield { type: "reasoning_delta", text: "Revision reasoning" };
        }
        yield { type: "text_delta", text: revisedText };
        revisionStarted.resolve();
        if (outcome) await finishRevision.promise;
        if (outcome === "error") throw new Error("Revision provider failed");
        if (outcome === "interrupted") return;
        if (outcome === "success") yield { type: "text_delta", text: " finished" };
      }
      yield { type: "message_complete", stopReason: "end_turn" };
    },
  };
  return {
    loop,
    entered: entered.promise,
    release: release.resolve,
    revisionStarted: revisionStarted.promise,
    finishRevision: finishRevision.resolve,
    run: (emit: (frame: ChatStreamEvent) => void, projection: LegacyChatStreamProjectionOptions, abortSignal?: AbortSignal, suggestionInput?: string) =>
      runStreamedTurn(loop, "Question", createLegacyChatStreamEventSink((_channel, payload) => {
        emit(payload as ChatStreamEvent);
      }, projection), { ...streamedKeyboardTurn(loop, "Question"), abortSignal, suggestionInput }),
  };
}
