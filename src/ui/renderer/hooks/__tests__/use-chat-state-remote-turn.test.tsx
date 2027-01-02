/** Remote user_message frames create a user row; renderer-origin turns must not echo twice. */
import "../../../../../test/renderer/setup.js";
import { describe, it, expect, vi } from "vitest";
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

  it("removes a restored connection status without changing transcript history", () => {
    const { result, dispatch } = setup();
    const entries = result.current.entries;
    dispatch({ type: "resume_progress", streamId: 4, stage: "reconnecting" });
    expect(result.current.resumeProgress).toEqual({ stage: "reconnecting" });
    dispatch({ type: "resume_progress", streamId: 3, stage: "reconnected" });
    expect(result.current.resumeProgress).toEqual({ stage: "reconnecting" });
    dispatch({ type: "resume_progress", streamId: 4, stage: "reconnected" });
    expect(result.current.resumeProgress).toBeUndefined();
    expect(result.current.entries).toBe(entries);
  });

  it("renders the response to steering after an intermediate provider end turn", () => {
    const { result, dispatch } = setup();
    dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", continuesForGuidance: true, text: "Initial reply" });
    dispatch({ type: "guidance_injected", streamId: 1, steering: true, text: "Keep it short", roundBoundary: true });
    dispatch({ type: "assistant_round", streamId: 1, stopReason: "end_turn", text: "Steered reply" });
    dispatch({ type: "done", streamId: 1 });
    expect(result.current.entries).toContainEqual(expect.objectContaining({ kind: "assistant", text: "Steered reply" }));
    expect(result.current.entries.find(row => row.kind === "user")).not.toHaveProperty("injectHint");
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

  it("shows the first answer chunk immediately, then batches appends without losing a replacement", () => {
    vi.useFakeTimers();
    try {
      const { result, dispatch } = setup();
      dispatch({ type: "text_delta", streamId: 5, text: "Hello" });
      expect(result.current.entries).toMatchObject([{ text: "Hello", streaming: true }]);
      dispatch({ type: "text_delta", streamId: 5, text: " again" });
      act(() => { vi.advanceTimersByTime(31); });
      expect(result.current.entries).toMatchObject([{ text: "Hello" }]);
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current.entries).toMatchObject([{ text: "Hello again" }]);
      dispatch({ type: "text_delta", streamId: 5, text: " pending" });
      dispatch({ type: "text_replaced", streamId: 5, text: "Revised" });
      act(() => { vi.advanceTimersByTime(64); });
      expect(result.current.entries).toMatchObject([{ text: "Revised" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps earlier chunks out of replayed and newly selected conversations", () => {
    const { result, dispatch } = setup();
    dispatch({ type: "user_message", streamId: 1, messageId: "old", text: "Ask", origin: "platform-bridge" });
    dispatch({ type: "text_delta", streamId: 1, text: "Original" });
    dispatch({ type: "text_delta", streamId: 1, text: " pending" });
    dispatch({ type: "turn_started", streamId: 2, replayState: "pending" });
    dispatch({ type: "user_message", streamId: 2, replayState: "accepted", replacesMessageId: "old",
      messageId: "retry", text: "Again", origin: "platform-bridge" });
    dispatch({ type: "text_delta", streamId: 2, text: "Retry" });
    dispatch({ type: "text_delta", streamId: 1, text: "Late" });
    expect(result.current.entries).toMatchObject([{ text: "Again" }, { text: "Retry", streaming: true }]);
    dispatch({ type: "text_delta", streamId: 2, text: " pending" });
    act(() => result.current.clearForNewChat());
    dispatch({ type: "text_delta", streamId: 2, text: "Stale" });
    dispatch({ type: "text_delta", streamId: 3, text: "New" });
    expect(result.current.entries).toMatchObject([{ text: "New", streaming: true }]);
  });

  it.each(["done", "error", "abort"] as const)("flushes ordered text before %s", (terminal) => {
    const { result, dispatch } = setup();
    dispatch({ type: "user_message", streamId: 5, text: "Start", origin: "platform-bridge" });
    const deltas = ["One", " two", " three."];
    for (const text of deltas) dispatch({ type: "text_delta", streamId: 5, text });
    expect(result.current.entries.filter((entry) => entry.kind === "assistant")).toMatchObject([
      { text: deltas[0], streaming: true },
    ]);
    if (terminal === "error") dispatch({ type: "error", streamId: 5, error: "Failed" });
    else {
      if (terminal === "abort") {
        act(() => result.current.flushStreamingText());
        expect(result.current.entries.at(-1)).toMatchObject({ text: deltas.join(""), streaming: true });
      }
      dispatch({ type: "done", streamId: 5, ...(terminal === "abort" ? { interrupted: true } : {}) });
    }
    expect(result.current.entries.find((entry) => entry.kind === "assistant")).toMatchObject({
      text: deltas.join(""),
      streaming: false,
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
