import { classifyTurnEntries } from "../../utils/classify-turn-entries.js";
import { shouldShowAssistantEntry } from "../../utils/processing-display-policy.js";
/** Remote user_message frames create a user row; renderer-origin turns must not echo twice. */
import "../../../../../test/renderer/setup.js";
import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useChatState } from "../use-chat-state.js";
import type { AveApi } from "../../types.js";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";

function setup() {
  const { api, emitChatStream } = makeMockAveApi();
  const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
  const dispatch = (ev: ChatStreamEvent) => act(() => emitChatStream(ev));
  return { result, dispatch };
}

describe("useChatState — remote-origin turn rendering", () => {
  it.each([{}, { title: "worker" }])("renders host report provenance %j separately from user steering", (subAgentReport) => {
    const { result, dispatch } = setup();
    dispatch({ type: "guidance_injected", text: "Page inspected", messageId: "report-row", subAgentReport });
    dispatch({ type: "guidance_injected", text: "Summarize briefly", messageId: "user-guide" });
    expect(result.current.entries).toMatchObject([
      { kind: "user", injectHint: "sub-agent", text: "Page inspected", messageId: "report-row" },
      { kind: "user", injectHint: "queue", text: "Summarize briefly", messageId: "user-guide" },
    ]);
    if ("title" in subAgentReport) expect(result.current.entries[0]).toHaveProperty("subAgentTitle", "worker");
  });

  it("renders the response to steering after an intermediate provider end turn", () => {
    const { result, dispatch } = setup();
    dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", continuesForGuidance: true, text: "Initial reply" });
    dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", text: "Steered reply" });
    dispatch({ type: "guidance_injected", streamId: 1, steering: true, text: "Keep it short" });
    dispatch({ type: "done", streamId: 1 });
    expect(result.current.entries).toContainEqual(expect.objectContaining({ kind: "assistant", text: "Steered reply" }));
    expect(result.current.entries.find(row => row.kind === "user")).not.toHaveProperty("injectHint");
  });


  it.each(["error", "disconnect", "empty"] as const)("keeps the initial answer visible after a %s steering continuation", async terminal => {
    const { result, dispatch } = setup();
    dispatch({ type: "user_message", streamId: 1, text: "Start", origin: "platform-bridge" });
    dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", continuesForGuidance: true,
      text: "Initial answer", messageId: "initial-answer" });
    expect(result.current.entries.find(row => row.kind === "assistant")).toMatchObject({ phase: "work" });
    dispatch({ type: "guidance_injected", streamId: 1, text: "Keep it short", steering: true });
    if (terminal === "empty") {
      dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", text: "", messageId: "empty-answer" });
    }
    dispatch(terminal === "error"
      ? { type: "error", streamId: 1, error: "Provider failed" }
      : { type: "done", streamId: 1 });
    const { entries } = result.current;
    const index = entries.findIndex(row => row.kind === "assistant" && row.text === "Initial answer");
    const answer = entries[index];
    const entryClass = classifyTurnEntries(entries, false).entryClassMap.get(index);
    expect(entryClass).toBe("final");
    if (answer?.kind !== "assistant") throw new Error("Missing initial answer");
    expect(answer.messageId).toBe("initial-answer");
    for (const level of ["full", "reasoning", "tools"] as const) {
      expect(shouldShowAssistantEntry(answer, entryClass, level)).toBe(true);
    }
  });

  it("renders a bridge turn as user bubble + live assistant stream, like a local turn", () => {
    const { result, dispatch } = setup();

    dispatch({
      type: "user_message",
      streamId: 3,
      text: "원격에서 보낸 질문",
      origin: "platform-bridge",
    });

    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]).toMatchObject({
      kind: "user",
      text: "원격에서 보낸 질문",
      origin: "platform-bridge",
    });

    dispatch({ type: "text_delta", streamId: 3, text: "안녕하세요" });
    dispatch({ type: "done", streamId: 3 });

    const kinds = result.current.entries.map((e) => e.kind);
    expect(kinds).toEqual(["user", "assistant"]);
    expect(result.current.entries[1]).toMatchObject({
      kind: "assistant",
      text: "안녕하세요",
    });
  });

  it("does not duplicate the renderer's own optimistically echoed turn", () => {
    const { result, dispatch } = setup();

    // Local send path: the hook's appendUserEntry echoed the bubble already.
    act(() => result.current.appendUserEntry("typed locally"));
    dispatch({
      type: "user_message",
      streamId: 4,
      text: "typed locally",
      origin: "user-keyboard",
    });

    expect(
      result.current.entries.filter(
        (e) => e.kind === "user" && e.text === "typed locally",
      ),
    ).toHaveLength(1);
  });
});
