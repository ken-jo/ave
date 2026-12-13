import "../../../../../test/renderer/setup.js";
import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useChatState } from "../use-chat-state.js";
import { useSuggestedReplies } from "../use-suggested-replies.js";
import type { AveApi } from "../../types.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { createLegacyChatStreamEventSink } from "../../../../api/platform-conversation-legacy-adapter.js";

const TURN: ChatEntry[] = [
  { kind: "user", text: "Question" },
  { kind: "assistant", text: "Answer" },
];

describe("useChatState suggested reply ownership", () => {
  it.each(["new chat", "load", "routine seed", "rewind", "send"] as const)(
    "ignores an already emitted reply delivered after %s",
    action => {
      const { api, emitChatStream } = makeMockAveApi();
      const groupApi = api as unknown as AveApi;
      const { result } = renderHook(() => ({
        chat: useChatState(groupApi, () => {}),
        reply: useSuggestedReplies(groupApi),
      }));
      act(() => result.current.chat.applyLoadedSession(TURN));
      let deliverDelayed!: () => void;
      const send = createLegacyChatStreamEventSink((_channel, payload) => {
        const frame = payload as Parameters<typeof emitChatStream>[0];
        if (frame.type === "suggested_replies") deliverDelayed = () => emitChatStream(frame);
        else emitChatStream(frame);
      }, { streamId: 1 });
      act(() => {
        send({ kind: "turn.completed" });
        send({ kind: "suggestions.updated", reply: "Follow-up" });
        deliverDelayed();
      });
      expect(result.current.reply.text).toBe("Follow-up");

      act(() => {
        const { chat } = result.current;
        switch (action) {
          case "new chat": chat.clearForNewChat(); break;
          case "load": chat.applyLoadedSession([]); break;
          case "routine seed": chat.seedRoutineEntries([]); break;
          case "rewind": chat.truncateToEntry(0); break;
          case "send": chat.beginStreamingRequest(); break;
        }
      });
      expect(result.current.reply.text).toBeNull();
      act(() => deliverDelayed());
      expect(result.current.reply.text).toBeNull();

      act(() => {
        emitChatStream({ type: "done", streamId: 2 });
        deliverDelayed();
      });
      expect(result.current.reply.text).toBeNull();
    },
  );
});
