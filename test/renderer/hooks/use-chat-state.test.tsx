// Cover hook subscription lifetimes, context arithmetic and cost estimation independently of the app shell.
import "../setup.js";
import { describe, it, expect, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { makeMockAveApi } from "../mock-ave-api.js";
import { deferred } from "../helpers.js";
import { messageTarget, TranscriptView } from "../../../src/ui/renderer/state/transcript-view.js";
import { useChatState } from "../../../src/ui/renderer/hooks/use-chat-state.js";
import { useContextBudget } from "../../../src/ui/renderer/hooks/use-context-budget.js";
import { resolveModelContextWindow } from "../../../src/shared/context-budget.js";
import { useCostEstimate } from "../../../src/ui/renderer/hooks/use-cost-estimate.js";
import { useCurrentSession, useSessionList } from "../../../src/ui/renderer/hooks/use-sessions.js";
import { useStarred } from "../../../src/ui/renderer/hooks/use-starred.js";
import { historyToEntries } from "../../../src/ui/renderer/utils/history.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import type { ChatEntry } from "../../../src/lib/chat-stream-state.js";


describe("useChatState", () => {
  it("joins an already accepted replay without losing the fresh row or reopening a closed stream", () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const loaded: ChatEntry[] = [{ kind: "user", text: "new question", messageId: "fresh" }];
    act(() => result.current.applyInitialSession(loaded, { state: "accepted", streamId: 5 }));
    expect(result.current.streaming).toBe(true);
    act(() => {
      emitChatStream({ type: "text_delta", streamId: 5, text: "answer" });
      emitChatStream({ type: "done", streamId: 5 });
      result.current.applyInitialSession(loaded, { state: "pending", streamId: 5 });
    });
    expect(result.current.streaming).toBe(false);
    expect(result.current.entries).toMatchObject([loaded[0], { kind: "assistant", text: "answer" }]);
  });

  it.each([
    ["its summary", { type: "turn_summary", streamId: 3, turnDurationMs: 9, toolCount: 0, cumulativeToolMs: 0, tokensIn: 1, freshInputTokens: 1, tokensOut: 1 }, ["user", "assistant"]],
    ["a notice", { type: "compact_failed", streamId: 3 }, ["user", "assistant", "system"]],
  ])("shows a conversation that moved here although the end of its last turn, %s, came before its history", async (_what, late, rows) => {
    const { api, emitChatStream } = makeMockAveApi();
    const history = deferred<unknown>();
    api.chatGetHistory.mockReturnValueOnce(history.promise);
    const bound = api as unknown as AveApi;
    const { result } = renderHook(() => {
      const chat = useChatState(bound, () => {});
      useCurrentSession(bound, { applyInitialSession: chat.applyInitialSession, applyLoadedSession: chat.applyLoadedSession });
      return chat;
    });
    act(() => emitChatStream(late));
    expect(result.current.entries).toHaveLength(1);
    await act(async () => history.resolve({ sessionId: "moved", messages: [{ role: "user", content: "question", messageId: "q" }, { role: "assistant", content: "answer", messageId: "a" }] }));
    await waitFor(() => expect(result.current.entries.map(({ kind }) => kind)).toEqual(rows));
  });

  it.each(["replace", "refuse", "switch"])("joins a pending replay from live history and handles %s", async action => {
    const { api, emitChatStream } = makeMockAveApi();
    api.chatGetHistory.mockResolvedValueOnce({
      sessionId: "old", replay: { streamId: 7, state: "pending" },
      messages: [{ role: "user", content: "old", messageId: "original" }, { role: "assistant", content: "tail" }],
    }).mockResolvedValue({ sessionId: "new", messages: [{ role: "user", content: "incoming" }] });
    const bound = api as unknown as AveApi;
    const { result } = renderHook(() => {
      const chat = useChatState(bound, () => {});
      const session = useCurrentSession(bound, { applyInitialSession: chat.applyInitialSession, applyLoadedSession: chat.applyLoadedSession });
      return { chat, session };
    });
    await waitFor(() => expect(result.current.session.currentSessionId).toBe("old"));
    expect.soft(result.current.chat.streaming).toBe(true);
    act(() => {
      if (action === "replace") {
        emitChatStream({ type: "user_message", replayState: "accepted", streamId: 7, replacesMessageId: "original",
          origin: "user-keyboard", text: "edited", messageId: "fresh" });
        emitChatStream({ type: "text_delta", streamId: 7, text: "answer" });
        emitChatStream({ type: "done", streamId: 7 });
      } else if (action === "switch") {
        emitChatStream({ type: "done", streamId: 7, route: "command", replayState: "accepted" });
      } else emitChatStream({ type: "done", streamId: 7, replayState: "refused" });
    });
    if (action === "switch") await waitFor(() => expect(result.current.session.currentSessionId).toBe("new"));
    expect(result.current.chat.streaming).toBe(false);
    expect(result.current.chat.entries.map(entry => "text" in entry ? entry.text : entry.kind)).toEqual(
      action === "switch" ? ["incoming"] : action === "replace" ? ["edited", "answer"] : ["old", "tail"],
    );
    if (action === "replace") expect(result.current.chat.entries[0]).toMatchObject({ messageId: "fresh" });
  });

  it("saves a second edit by the resent prompt's acknowledged id after reloading the same session", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    const first = { kind: "user", text: "Original", messageId: "first" } as const;
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    act(() => result.current.applyLoadedSession([first]));
    view.edit({ target: messageTarget([first], first), key: "first", text: "Edit", focus: false });
    api.chatEditResend.mockImplementationOnce(async () => {
      emitChatStream({ type: "turn_started", streamId: 1, replayState: "pending" });
      emitChatStream({ type: "user_message", streamId: 1, replayState: "accepted", replacesMessageId: first.messageId,
        origin: "user-keyboard", text: "Edit", messageId: "saved" });
      emitChatStream({ type: "done", streamId: 1 });
      return { ok: true };
    });
    await act(() => result.current.handleEditSave(0, "Edit", view));
    expect(api.chatEditResend).toHaveBeenCalledOnce();
    api.chatEditResend.mockClear();

    const [resent] = result.current.entries;
    if (resent.kind !== "user") throw new Error("Expected the resent prompt");
    view.edit({ target: messageTarget(result.current.entries, resent), key: "resent", text: "Again", focus: false });
    act(() => result.current.applyLoadedSession(historyToEntries([
      { index: 0, role: "user", content: "Edit", messageId: "saved" },
    ])));
    await act(() => result.current.handleEditSave(0, "Again", view));
    expect(api.chatEditResend).toHaveBeenCalledExactlyOnceWith("saved", "Again", expect.anything());
  });

  it("binds the next send's id only to its own row after a resend throws before acknowledgement", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    const first = { kind: "user", text: "Original", messageId: "first" } as const;
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    act(() => result.current.applyLoadedSession([first]));
    view.edit({ target: messageTarget([first], first), key: "first", text: "Edit", focus: false });
    api.chatEditResend.mockRejectedValueOnce(new Error("session-changed"));
    await act(() => result.current.handleEditSave(0, "Edit", view));
    act(() => result.current.appendUserEntry("Next"));
    act(() => emitChatStream({ type: "user_message", origin: "user-keyboard", text: "Next", messageId: "next" }));
    expect(result.current.entries.filter(row => row.kind === "user").map(row => [row.text, row.messageId]))
      .toEqual([["Original", "first"], ["Next", "next"]]);
  });

  it.each(["success", "refusal", "rejection"])("ignores an edit %s after loading another conversation", async outcome => {
    const { api } = makeMockAveApi();
    const pending = deferred<{ ok: boolean }>();
    api.chatEditResend.mockImplementationOnce(async () => {
      const response = await pending.promise;
      if (outcome === "rejection") throw new Error("late");
      return response;
    });
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    const first = { kind: "user", text: "Old", messageId: "one" } as const;
    const next = [{ kind: "user", text: "New", messageId: "two" }] satisfies ChatEntry[];
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    act(() => result.current.applyLoadedSession([first]));
    view.edit({ target: messageTarget([first], first), key: "first", text: "Edit", focus: false });
    let save: Promise<void>;
    act(() => { save = result.current.handleEditSave(0, "Edit", view); });
    expect(api.chatEditResend).toHaveBeenCalledOnce();
    act(() => {
      result.current.applyLoadedSession(next);
      view.release();
      result.current.beginStreamingRequest();
    });
    await act(async () => {
      pending.resolve({ ok: outcome === "success" });
      await save;
    });
    expect(result.current.entries).toEqual(next);
    expect(result.current.editBusy).toBe(false);
    expect(result.current.streaming).toBe(true);
  });

  it("verifies the original edit and clears only the submitted draft", async () => {
    const { api } = makeMockAveApi();
    const pending = deferred<{ ok: boolean }>();
    api.chatEditResend.mockImplementationOnce(() => pending.promise);
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    const first = { kind: "user", text: "First", messageId: "first" } as const;
    const second = { kind: "user", text: "02z777m", messageId: "second" } as const;
    const rows = [first, second];
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    view.edit({ target: messageTarget(rows, second), key: "second", text: "Edit", focus: false });
    act(() => result.current.applyLoadedSession([first, { ...second, messageId: "other" }]));
    await act(() => result.current.handleEditSave(1, "Edit", view));
    expect(api.chatEditResend).not.toHaveBeenCalled();
    act(() => result.current.applyLoadedSession(rows));
    let save: Promise<void>;
    act(() => { save = result.current.handleEditSave(1, "Edit", view); });
    expect(api.chatEditResend).toHaveBeenCalledOnce();
    const newer = { target: messageTarget(rows, first), key: "first", text: "Keep", focus: true };
    view.edit(newer);
    await act(async () => {
      pending.resolve({ ok: true });
      await save;
    });
    expect(view.editing).toBe(newer);
  });

  it.each(["reasoning_delta", "text_delta"] as const)("batches 100 subsequent %s chunks at the same deadline", (type) => {
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
      const prefix = type === "text_delta" ? "first" : "";
      if (prefix) {
        act(() => emitChatStream({ type, streamId: 1, text: prefix }));
        expect(result.current.entries.at(-1)).toMatchObject({ kind: "assistant", text: prefix });
      }
      const initial = result.current.entries;
      for (let i = 0; i < 100; i++) act(() => emitChatStream({ type, streamId: 1, text: " x " }));
      act(() => vi.advanceTimersByTime(31));
      expect(result.current.entries).toBe(initial);
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.entries).toEqual([expect.objectContaining({
        kind: type === "reasoning_delta" ? "reasoning" : "assistant", text: prefix + " x ".repeat(100),
      })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the first and last reasoning arrival times inside a batch", () => {
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
      const start = Date.now();
      act(() => emitChatStream({ type: "reasoning_delta", text: "first" }));
      act(() => vi.advanceTimersByTime(17));
      act(() => emitChatStream({ type: "reasoning_delta", text: " last" }));
      act(() => vi.advanceTimersByTime(15));
      act(() => emitChatStream({ type: "done" }));
      expect(result.current.entries[0]).toMatchObject({
        text: "first last", createdAt: start, lastDeltaAt: start + 17, durationMs: 17,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes on delta kind changes and before completion, dropping pending reasoning on session replacement", () => {
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
      act(() => {
        emitChatStream({ type: "reasoning_delta", streamId: 1, text: "idea" });
        emitChatStream({ type: "text_delta", streamId: 1, text: "answer" });
      });
      expect(result.current.entries.map(e => e.kind)).toEqual(["reasoning", "assistant"]);
      act(() => emitChatStream({ type: "text_delta", streamId: 1, text: " pending" }));
      act(() => emitChatStream({ type: "reasoning_delta", streamId: 1, text: " two" }));
      expect(result.current.entries.at(-1)).toMatchObject({ kind: "assistant", text: "answer pending" });
      act(() => emitChatStream({ type: "done", streamId: 1 }));
      expect(result.current.entries[0]).toMatchObject({ kind: "reasoning", text: "idea two", streaming: false });
      act(() => {
        emitChatStream({ type: "reasoning_delta", streamId: 2, text: "discard" });
        result.current.applyLoadedSession([{ kind: "user", text: "new session" }]);
        vi.advanceTimersByTime(32);
      });
      expect(result.current.entries).toEqual([{ kind: "user", text: "new session" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes text before addImportedTriggerEntry", () => {
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
      act(() => {
        result.current.appendUserEntry("question");
        emitChatStream({ type: "text_delta", streamId: 1, text: "answer" });
        result.current.addImportedTriggerEntry({
          sessionId: "session", source: "app:guide", prompt: "guide", summary: "guide",
          toolCallCount: 0, importedAt: "2026-01-01T00:00:00Z",
        });
        vi.advanceTimersByTime(32);
      });
      expect(result.current.entries.map(({ kind }) => kind)).toEqual(["user", "assistant", "imported_trigger"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the new session its own text publishing window", () => {
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
      act(() => {
        emitChatStream({ type: "text_delta", streamId: 1, text: "old text" });
        emitChatStream({ type: "text_delta", streamId: 1, text: " stale" });
        vi.advanceTimersByTime(31);
        result.current.applyLoadedSession([{ kind: "user", text: "new session" }]);
        emitChatStream({ type: "text_delta", streamId: 2, text: "new" });
        emitChatStream({ type: "text_delta", streamId: 2, text: " text" });
        emitChatStream({ type: "done", streamId: 1 });
        vi.advanceTimersByTime(1);
      });
      expect(result.current.entries).toMatchObject([{ kind: "user", text: "new session" }, { kind: "assistant", text: "new" }]);
      act(() => vi.advanceTimersByTime(31));
      expect(result.current.entries.at(-1)).toMatchObject({ kind: "assistant", text: "new text" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["edit", "retry", "continue"].flatMap(action =>
    ["Stop", "startup failure", "project revocation", "admitted Stop", "reply first", "unrelated input"].map(exit => ({ action, exit })),
  ))("keeps the right transcript for $action through $exit", async ({ action, exit }) => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const first = { kind: "user", text: "question", messageId: "original" } as const;
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    view.edit({ target: messageTarget([first], first), key: "original", text: "replacement", focus: false });
    const previous: ChatEntry[] = [first];
    if (action !== "continue") previous.push({ kind: "assistant", text: "old answer", streaming: false });
    act(() => result.current.applyLoadedSession(previous));
    const replacement = action === "edit" ? "replacement" : "question";
    const accept = () => {
      emitChatStream({ type: "user_message", replayState: "accepted", replacesMessageId: "original",
        streamId: 2, messageId: "new", origin: "user-keyboard", text: replacement });
      emitChatStream({ type: "text_delta", streamId: 2, text: "partial" });
      emitChatStream({ type: "done", streamId: 2, interrupted: true });
    };
    const replay = async () => {
      if (exit === "startup failure") throw new Error("provider unavailable");
      if (exit === "Stop" && action === "retry") throw new Error("turn-cancelled-before-start");
      if (exit === "Stop" && action === "continue") {
        throw new Error("Error invoking remote method 'ave:chat:continue-last-user': Error: turn-cancelled-before-start");
      }
      if (exit === "unrelated input") {
        emitChatStream({ type: "user_message", streamId: 1, messageId: "other", hostSubmitted: true, text: "host input" });
      }
      const projectWorkRevoked = exit === "project revocation" ? true : undefined;
      emitChatStream({ type: "turn_started", streamId: 2, replayState: "pending" });
      if (exit === "unrelated input") emitChatStream({ type: "done", streamId: 1 });
      if (exit === "admitted Stop" || exit === "unrelated input") accept();
      else if (exit !== "reply first") {
        emitChatStream({ type: "done", streamId: 2, replayState: "refused", interrupted: true, projectWorkRevoked });
      }
      return { ok: true, result: { stopReason: "interrupted", projectWorkRevoked } };
    };
    api.chatEditResend.mockImplementationOnce(replay);
    api.chatRetryEffort.mockImplementationOnce(replay);
    api.chatContinueLastUser.mockImplementationOnce(replay);
    await act(async () => {
      if (action === "edit") await result.current.handleEditSave(0, "replacement", view);
      else if (action === "retry") await result.current.handleRetryEffort();
      else await result.current.handleContinueFromLastUser("session");
    });
    if (exit === "reply first") {
      expect(result.current.streaming).toBe(true);
      expect(result.current.entries[0]).toEqual(previous[0]);
      act(accept);
    }
    expect(result.current.streaming).toBe(false);
    if (exit === "admitted Stop" || exit === "reply first" || exit === "unrelated input") {
      expect(result.current.entries.at(-1)).toMatchObject({ text: "partial", interrupted: true });
      expect(result.current.entries[0]).toMatchObject({ text: replacement, messageId: "new" });
      expect(result.current.entries).toHaveLength(2);
    } else if (exit === "startup failure") {
      expect(result.current.entries.slice(0, -1)).toEqual(previous);
      expect(result.current.entries.at(-1)).toMatchObject({ terminalError: true });
    } else {
      expect(result.current.entries).toEqual(previous);
    }
  });

  it("shows undelivered guidance when Stop ends a pending retry", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const previous: ChatEntry[] = [{ kind: "user", text: "question", messageId: "original" },
      { kind: "assistant", text: "answer", streaming: false, messageId: "answer" }];
    act(() => result.current.applyLoadedSession(previous));
    api.chatRetryEffort.mockImplementationOnce(async () => {
      emitChatStream({ type: "turn_started", streamId: 1, replayState: "pending" });
      emitChatStream({ type: "guidance_dropped", streamId: 1, text: "go north", guidanceDropReason: "turn-ended" });
      emitChatStream({ type: "done", streamId: 1, interrupted: true, replayState: "refused" });
      return { ok: true };
    });
    await act(async () => { await result.current.handleRetryEffort(); });
    expect(result.current.entries).toEqual([...previous, { kind: "system", text: expect.stringContaining("go north") }]);
  });

  it("keeps the previous answer separate from a refused edit and ignores unmarked input", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const first = { kind: "user", text: "question", messageId: "original" } as const;
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    view.edit({ target: messageTarget([first], first), key: "original", text: "replacement", focus: false });
    const previous: ChatEntry[] = [first,
      { kind: "assistant", text: "answer", streaming: false, messageId: "answer" }];
    act(() => result.current.applyLoadedSession(previous));
    api.chatEditResend.mockImplementationOnce(async () => {
      emitChatStream({ type: "turn_started", streamId: 2, replayState: "pending" });
      emitChatStream({ type: "user_message", streamId: 2, messageId: "other", origin: "user-keyboard", text: "other" });
      emitChatStream({ type: "text_delta", streamId: 2, text: "refused" });
      emitChatStream({ type: "done", streamId: 2, replayState: "refused" });
      return { ok: true };
    });
    await act(async () => { await result.current.handleEditSave(0, "replacement", view); });
    expect(result.current.entries).toEqual([...previous, expect.objectContaining({ kind: "assistant", text: "refused", streaming: false })]);
  });

  it("shows the Continue bubble while resuming an interrupted turn", async () => {
    const { api } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    await act(async () => {
      await result.current.handleContinueFromLastUser("sess-1", { userBubble: "Continue" });
    });
    expect(api.chatContinueLastUser).toHaveBeenCalledWith("sess-1", expect.objectContaining({ inputOrigin: "user-keyboard" }));
    expect(result.current.entries.filter((e) => e.kind === "user")).toEqual([
      expect.objectContaining({ kind: "user", text: "Continue", resumesInterruptedTurn: true }),
    ]);
  });

  it("removes the Continue bubble when the host refuses the resume", async () => {
    const { api } = makeMockAveApi();
    api.chatContinueLastUser.mockResolvedValueOnce({ ok: false, error: "busy" } as never);
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    await act(async () => {
      await result.current.handleContinueFromLastUser("sess-1", { userBubble: "Continue" });
    });
    expect(result.current.entries.some((e) => e.kind === "user")).toBe(false);
    expect(result.current.entries.at(-1)).toMatchObject({ kind: "assistant" });
  });

  it("subscribes to onChatStream on mount", () => {
    const { api } = makeMockAveApi();
    renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    expect(api.onChatStream).toHaveBeenCalledTimes(1);
  });

  it("updates entries when a text_delta event is emitted", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "text_delta", text: "hello world" });
    });

    await waitFor(() => {
      const hasAssistant = result.current.entries.some(
        (e) => e.kind === "assistant" && (e as { text: string }).text.includes("hello world"),
      );
      expect(hasAssistant).toBe(true);
    });
  });

  it.each(["", "Accepted"])("settles a stopped retry with accepted text %j", async (prefill) => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const streamId = 1;
    const separator = prefill ? " " : "";
    const draft = `${prefill}${separator}Draft`;
    const finalText = `${prefill}${separator}Final`;
    act(() => {
      result.current.appendUserEntry("Try again");
      emitChatStream({ type: "text_delta", text: draft, streamId });
    });
    await waitFor(() => expect(result.current.entries.at(-1)).toMatchObject({ text: draft, streaming: true }));
    act(() => emitChatStream({ type: "text_replaced", text: prefill, streamId }));
    if (prefill) {
      expect(result.current.entries.at(-1)).toMatchObject({ text: prefill, streaming: true });
    } else {
      expect(result.current.entries.at(-1)?.kind).toBe("user");
    }
    act(() => emitChatStream({ type: "text_delta", text: `${separator}Final`, streamId }));
    await waitFor(() => expect(result.current.entries.at(-1)).toMatchObject({ text: finalText, streaming: true }));

    act(() => emitChatStream({ type: "done", interrupted: true, streamId }));
    const settled = { kind: "assistant", text: finalText, interrupted: true };
    expect(result.current.entries.at(-1)).toMatchObject({ ...settled, streaming: false });
    act(() => result.current.applyLoadedSession(historyToEntries([
      { index: 0, role: "user", content: "Try again" },
      { index: 1, role: "assistant", content: finalText, interrupted: true },
    ])));
    expect(result.current.entries.at(-1)).toMatchObject(settled);
  });

  it("replaces only the current draft while preserving the previously committed answer", () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    const streamId = 1;
    act(() => {
      result.current.appendUserEntry("Start");
      emitChatStream({ type: "text_delta", text: "First answer", streamId, roundIndex: 0 });
      emitChatStream({ type: "assistant_round", text: "First answer", stopReason: "end_turn", streamId, roundIndex: 0 });
      emitChatStream({ type: "text_replaced", text: "Late replacement", streamId, roundIndex: 0 });
      emitChatStream({ type: "text_delta", text: "Rejected retry", streamId, roundIndex: 1 });
      emitChatStream({ type: "text_replaced", text: "Stale replacement", streamId, roundIndex: 0 });
    });
    expect(result.current.entries.at(-1)).toMatchObject({ kind: "assistant", text: "Rejected retry" });
    act(() => emitChatStream({ type: "text_replaced", text: "", streamId, roundIndex: 1 }));
    expect(result.current.entries.filter((entry) => entry.kind === "assistant").map((entry) => entry.text)).toEqual(["First answer"]);
  });

  it("keeps the permission review verdict once the matching tool runs", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      result.current.appendUserEntry("자동 승인 확인");
      result.current.setStreaming(true);
    });
    act(() => {
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-verdict",
        toolUseId: "t-verdict",
        verdictLevel: "low",
      });
    });

    expect(result.current.entries.some((entry) => entry.kind === "permission_review")).toBe(true);

    act(() => {
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-verdict",
        toolUseId: "t-verdict",
      });
    });
    expect(result.current.entries.map((entry) => entry.kind)).toEqual([
      "user",
      "permission_review",
      "tool_group",
    ]);

    act(() => {
      emitChatStream({
        type: "tool_end",
        name: "safe_tool",
        groupId: "g-verdict",
        toolUseId: "t-verdict",
        result: "ok",
      });
    });
    act(() => {
      emitChatStream({ type: "done" });
    });
    expect(result.current.entries.map((entry) => entry.kind)).toEqual([
      "user",
      "permission_review",
      "tool_group",
    ]);
  });

  it("keeps the verdict through a local error and drops it only with a new chat", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      result.current.appendUserEntry("초기 요청");
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-reset",
        toolUseId: "t-reset",
        verdictLevel: "low",
      });
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-reset",
        toolUseId: "t-reset",
      });
    });
    expect(result.current.entries.some((entry) => entry.kind === "permission_review")).toBe(true);

    act(() => {
      result.current.clearForNewChat();
    });
    expect(result.current.entries).toEqual([]);

    act(() => {
      result.current.appendUserEntry("오류 요청");
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-error",
        toolUseId: "t-error",
        verdictLevel: "low",
      });
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-error",
        toolUseId: "t-error",
      });
    });

    act(() => {
      result.current.setErrorWithThought("local send failed");
    });
    expect(result.current.entries.some((entry) => entry.kind === "permission_review")).toBe(true);
    expect(result.current.entries.some((entry) => entry.kind === "assistant")).toBe(true);
  });

  it("keeps the verdict across an initial-session race and rewinds it with the transcript", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      result.current.appendUserEntry("세션 교체 전 요청");
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-load",
        toolUseId: "t-load",
        verdictLevel: "low",
      });
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-load",
        toolUseId: "t-load",
      });
    });
    expect(result.current.entries.some((entry) => entry.kind === "permission_review")).toBe(true);

    act(() => {
      result.current.applyLoadedSession([{ kind: "user", text: "loaded session" }]);
    });
    expect(result.current.entries).toEqual([{ kind: "user", text: "loaded session" }]);

    act(() => {
      result.current.appendUserEntry("초기 세션 경쟁 요청");
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-initial",
        toolUseId: "t-initial",
        verdictLevel: "low",
      });
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-initial",
        toolUseId: "t-initial",
      });
    });

    // Live entries and verdicts outrank late initial-session hydration.
    act(() => {
      result.current.applyInitialSession([{ kind: "user", text: "ignored initial session" }]);
    });
    expect(result.current.entries.some((entry) => entry.kind === "permission_review")).toBe(true);
    expect(result.current.entries.some((entry) => entry.kind === "user" && entry.text === "ignored initial session")).toBe(false);

    act(() => {
      result.current.appendUserEntry("truncate 전 요청");
      emitChatStream({
        type: "permission_review",
        reviewStatus: "auto_approved",
        name: "safe_tool",
        groupId: "g-truncate",
        toolUseId: "t-truncate",
        verdictLevel: "low",
      });
      emitChatStream({
        type: "tool_start",
        name: "safe_tool",
        groupId: "g-truncate",
        toolUseId: "t-truncate",
      });
    });

    act(() => {
      result.current.truncateToEntry(0);
    });
    expect(result.current.entries).toEqual([{ kind: "user", text: "loaded session" }]);
  });

  it("keeps overlay-import responses in the normal assistant stream", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      result.current.addImportedTriggerEntry({
        sessionId: "trigger-1",
        source: "plugin:meeting",
        prompt: "<imported-from-overlay source=\"overlay:meeting-summary\">요약</imported-from-overlay>",
        summary: "회의 요약",
        toolCallCount: 0,
        importedAt: "2026-01-01T00:00:00Z",
      });
      emitChatStream({ type: "text_delta", text: "assistant reply" });
    });

    await waitFor(() => {
      const imported = result.current.entries.find((e) => e.kind === "imported_trigger");
      const assistant = result.current.entries.find((e) => e.kind === "assistant");
      expect(imported).toMatchObject({ kind: "imported_trigger", sessionId: "trigger-1" });
      expect(Object.keys(imported ?? {}).sort()).toEqual([
        "importedAt",
        "kind",
        "prompt",
        "sessionId",
        "source",
        "summary",
        "toolCallCount",
      ]);
      expect(assistant).toMatchObject({
        kind: "assistant",
        text: "assistant reply",
        streaming: true,
      });
    });
  });

  it("dispatches a permission badge refresh event when slash mode changes", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const listener = vi.fn();
    window.addEventListener("ave:permissions:mode-changed", listener);
    renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "permission_mode_changed", mode: "allow" });
    });

    await waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });
    expect(listener.mock.calls[0]?.[0]).toMatchObject({ detail: { mode: "allow" } });
    window.removeEventListener("ave:permissions:mode-changed", listener);
  });

  it("splices marker-only assistant rounds when no tool/checkpoint sibling exists (#619)", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "text_delta", text: "<title>제목</title>[checkpoint]" });
      emitChatStream({
        type: "assistant_round",
        text: "<title>제목</title>[checkpoint]",
        stopReason: "end_turn",
        hasToolCalls: false,
      });
    });

    await waitFor(() => {
      const assistant = result.current.entries.findLast((e) => e.kind === "assistant");
      expect(assistant).toBeUndefined();
    });
  });

  it("keeps a max-token assistant round as work instead of a final answer", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "text_delta", text: "잘린 중간 답변" });
      emitChatStream({
        type: "assistant_round",
        text: "잘린 중간 답변",
        stopReason: "max_tokens",
        hasToolCalls: false,
      });
    });

    await waitFor(() => {
      expect(result.current.entries.findLast((entry) => entry.kind === "assistant")).toMatchObject({
        kind: "assistant",
        phase: "work",
        streaming: false,
      });
    });
  });

  it("splices marker-only done events when no tool/checkpoint sibling exists (#619)", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "text_delta", text: "<title>제목</title>[checkpoint]" });
      emitChatStream({ type: "done" });
    });

    await waitFor(() => {
      const assistant = result.current.entries.findLast((e) => e.kind === "assistant");
      expect(assistant).toBeUndefined();
    });
  });

  it("preserves checkpoint summary from compact_notice events", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({
        type: "compact_notice",
        removedMessages: 7,
        freedTokens: 123,
        trigger: "auto-compact",
        summary: "이전 주제 요약",
      });
    });

    // Context usage changes only when checkpoint payloads include estimatedAfter.
    await waitFor(() => {
      const checkpoint = result.current.entries.findLast((e) => e.kind === "checkpoint");
      expect(checkpoint).toMatchObject({
        kind: "checkpoint",
        removedMessages: 7,
        freedTokens: 123,
        trigger: "auto-compact",
        summary: "이전 주제 요약",
      });
    });
  });

  it("does not log to console when VITE_DEBUG_STREAM is unset (Fix 3)", () => {
    const { api, emitChatStream } = makeMockAveApi();
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    act(() => {
      emitChatStream({ type: "text_delta", text: "x" });
    });
    const streamLogs = spy.mock.calls.filter((c) => c[0] === "[ave:chat:stream]");
    expect(streamLogs.length).toBe(0);
    spy.mockRestore();
  });

  it("unsubscribes the chat stream listener on unmount", () => {
    const { api } = makeMockAveApi();
    const unsubscribe = vi.fn();
    api.onChatStream.mockImplementationOnce(() => unsubscribe);
    const { unmount } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    unmount();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does not warn about setState after unmount (aliveRef)", async () => {
    const { api, emitChatStream } = makeMockAveApi();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    unmount();
    act(() => {
      emitChatStream({ type: "text_delta", text: "late" });
      emitChatStream({ type: "reasoning_delta", text: "late" });
      emitChatStream({ type: "done" });
    });

    const unmountWarnings = errSpy.mock.calls.filter((c) =>
      String(c[0] ?? "").includes("unmounted"),
    );
    expect(unmountWarnings.length).toBe(0);
    errSpy.mockRestore();
  });

  it("guidance_injected appends a user bubble with injectHint='queue' without disturbing streaming assistant", async () => {
    // Queued user input renders as a user bubble with a queue hint, not a system entry.
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "text_delta", text: "hello", streamId: 1 });
    });
    act(() => {
      emitChatStream({ type: "guidance_injected", text: "더 짧게", streamId: 1 });
    });

    await waitFor(() => {
      const userEntries = result.current.entries.filter((e) => e.kind === "user") as Array<{ text: string; injectHint?: "queue" | "interrupt" }>;
      expect(userEntries.some((e) => e.text === "더 짧게" && e.injectHint === "queue")).toBe(true);
    });
    const assistants = result.current.entries.filter((e) => e.kind === "assistant") as Array<{ text: string; streaming?: boolean }>;
    expect(assistants).toHaveLength(1);
    expect(assistants[0].text).toBe("hello");
    expect(assistants[0].streaming).toBe(true);
  });

  it("guidance_injected carries the host row id onto the bubble it draws", async () => {
    // Live injection and hydrated history must name the same row for actions to work before restart.
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "user_message", streamId: 1 });
      emitChatStream({
        type: "guidance_injected",
        text: "더 짧게",
        messageId: "guide-row-1",
        streamId: 1,
      });
    });
    act(() => {
      emitChatStream({
        type: "guidance_injected",
        text: "child reported",
        messageId: "guide-row-2",
        subAgentReport: { title: "child" },
        streamId: 1,
      });
    });

    await waitFor(() => {
      const users = result.current.entries.filter((e) => e.kind === "user") as Array<{
        text: string; messageId?: string;
      }>;
      expect(users.map((e) => [e.text, e.messageId])).toEqual([
        ["더 짧게", "guide-row-1"],
        ["child reported", "guide-row-2"],
      ]);
    });
  });

  it("guidance_injected with empty text is a no-op (defense-in-depth)", () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));

    act(() => {
      emitChatStream({ type: "guidance_injected", text: "", streamId: 1 });
    });

    expect(result.current.entries.filter((e) => e.kind === "system")).toHaveLength(0);
  });

  it("rerender does not create an extra subscription on the same instance", () => {
    const { api } = makeMockAveApi();
    const { rerender } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    rerender();
    rerender();
    expect(api.onChatStream).toHaveBeenCalledTimes(1);
  });
});

// Use the shared resolver for undeclared provider window defaults.
const catalogWindow = (model: string): number =>
  resolveModelContextWindow({ vendor: "openai", model }).contextWindow;

describe("useContextBudget (deterministic math)", () => {
  it("returns zero usedTokens for empty entries", () => {
    const { result } = renderHook(() =>
      useContextBudget({
        entries: [],
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    );
    expect(result.current.usedTokens).toBe(0);
  });

  it("usedTokens reflects the latest turn_summary's tokensIn", () => {
    // Use the latest provider-reported input usage; compaction may legitimately lower it.
    const after10k: ChatEntry[] = [
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "answer" },
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 10_000,
        freshInputTokens: 10_000,
        tokensOut: 200,
      },
    ];
    const after5k: ChatEntry[] = [
      ...after10k,
      { kind: "user", text: "more" },
      { kind: "assistant", text: "post-compact" },
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 5_000,
        freshInputTokens: 5_000,
        tokensOut: 100,
      },
    ];
    const a = renderHook(() =>
      useContextBudget({
        entries: after10k,
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    ).result.current.usedTokens;
    const b = renderHook(() =>
      useContextBudget({
        entries: after5k,
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    ).result.current.usedTokens;
    expect(a).toBe(10_000);
    expect(b).toBe(5_000); // Compaction may reduce token usage.
  });

  it("usedTokens reflects compact context carriers until a live turn summary arrives", () => {
    const loaded: ChatEntry[] = [
      { kind: "user", text: "이전 질문" },
      { kind: "assistant", text: "이전 답변", streaming: false },
      { kind: "context_usage", tokensIn: 12_345, source: "compact-estimate" },
    ];
    const liveAfterLoaded: ChatEntry[] = [
      ...loaded,
      { kind: "user", text: "새 질문" },
      { kind: "assistant", text: "새 답변" },
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 6_789,
        freshInputTokens: 6_789,
        tokensOut: 100,
      },
    ];

    const a = renderHook(() =>
      useContextBudget({
        entries: loaded,
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    ).result.current.usedTokens;
    const b = renderHook(() =>
      useContextBudget({
        entries: liveAfterLoaded,
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    ).result.current.usedTokens;

    expect(a).toBe(12_345);
    expect(b).toBe(6_789);
  });

  // Per-minute hints exist only with a known limit and become overflowed when usage reaches it.
  it("tpmLimit/tpmPct/isTpmOverflow — gpt-5.4-nano returns numeric values", () => {
    const entries: ChatEntry[] = [
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 100_000,
        freshInputTokens: 100_000,
        tokensOut: 200,
      },
    ];
    const { result } = renderHook(() =>
      useContextBudget({
        entries,
        contextWindow: catalogWindow("gpt-5.4-nano"),
        llmVendor: "openai",
        llmModel: "gpt-5.4-nano",
      }),
    );
    expect(result.current.tpmLimit).toBe(200_000);
    expect(result.current.tpmPct).toBeCloseTo(0.5, 5);
    expect(result.current.isTpmOverflow).toBe(false);
  });

  it("tpmLimit/tpmPct/isTpmOverflow — unregistered model returns undefined (backward-compat)", () => {
    const entries: ChatEntry[] = [
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 100_000,
        freshInputTokens: 100_000,
        tokensOut: 200,
      },
    ];
    const { result } = renderHook(() =>
      useContextBudget({
        entries,
        contextWindow: catalogWindow("gpt-4o-mini"),
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
      }),
    );
    expect(result.current.tpmLimit).toBeUndefined();
    expect(result.current.tpmPct).toBeUndefined();
    expect(result.current.isTpmOverflow).toBe(false);
  });

  it("isTpmOverflow trips when usedTokens >= tpmLimit (nano at 200K)", () => {
    const entries: ChatEntry[] = [
      {
        kind: "turn_summary",
        turnDurationMs: 1000,
        toolCount: 0,
        cumulativeToolMs: 0,
        tokensIn: 200_000,
        freshInputTokens: 200_000,
        tokensOut: 100,
      },
    ];
    const { result } = renderHook(() =>
      useContextBudget({
        entries,
        contextWindow: catalogWindow("gpt-5.4-nano"),
        llmVendor: "openai",
        llmModel: "gpt-5.4-nano",
      }),
    );
    expect(result.current.tpmPct).toBeCloseTo(1.0, 5);
    expect(result.current.isTpmOverflow).toBe(true);
  });
});

describe("useCostEstimate (memo invariants)", () => {
  it("returns a cost object with a badge class", () => {
    const { result } = renderHook(() =>
      useCostEstimate({ imageRoute: { kind: "openai" },
        entries: [],
        draft: { text: "hello", attachments: [] },
        llmVendor: "openai",
        llmModel: "gpt-4o-mini",
        maxOutputTokens: 1024,
      }),
    );
    expect(result.current.costEstimate).toBeDefined();
    expect(typeof result.current.costBadgeClass).toBe("string");
    expect(result.current.costEstimate.total).toBeGreaterThanOrEqual(0);
  });
});

describe("useCurrentSession (streaming guard)", () => {
  it("leaves the mid-turn refusal to main and shows nothing when it comes back", async () => {
    // A mid-turn resume refusal must leave the active transcript untouched.
    const { api } = makeMockAveApi();
    api.chatSessionResume.mockResolvedValue({ ok: false, error: "streaming-active" });
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));
    const setEntries = vi.fn();
    let loaded = true;
    await act(async () => {
      loaded = await result.current.handleLoadSession("other-sess", setEntries);
    });
    expect(loaded).toBe(false);
    expect(api.chatSessionHistory).not.toHaveBeenCalled();
    expect(setEntries).not.toHaveBeenCalled();
  });

  it("handleLoadSession loads when not streaming", async () => {
    const { api } = makeMockAveApi();
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));
    const setEntries = vi.fn();
    let loaded = false;
    await act(async () => {
      loaded = await result.current.handleLoadSession("other-sess", setEntries);
    });
    expect(loaded).toBe(true);
    expect(api.chatSessionResume).toHaveBeenCalledWith("other-sess");
    expect(setEntries).toHaveBeenCalled();
  });

  it("handleLoadSession returns false when resume fails", async () => {
    const { api } = makeMockAveApi();
    api.chatSessionResume.mockResolvedValueOnce({
      ok: false,
      compacted: false,
      compactedAt: null,
      removedMessageCount: 0,
    });
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));
    const setEntries = vi.fn();
    let loaded = true;

    await act(async () => {
      loaded = await result.current.handleLoadSession("missing-sess", setEntries);
    });

    expect(loaded).toBe(false);
    expect(api.chatSessionHistory).not.toHaveBeenCalledWith("missing-sess");
    expect(setEntries).not.toHaveBeenCalled();
  });

  it("handleLoadSession replays structural history into chat entries", async () => {
    const { api } = makeMockAveApi();
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));
    const setEntries = vi.fn();
    api.chatSessionHistory.mockClear();
    api.chatSessionHistory.mockResolvedValueOnce({
      ok: true,
      messages: [
        { index: 0, role: "user", content: "작업 순서 확인" },
        {
          index: 1,
          role: "assistant",
          content: "",
          thought: "검색 계획",
          toolCalls: [{ id: "t1", name: "web_search", input: { q: "Ave" } }],
        },
        { index: 2, role: "tool_result", toolUseId: "t1", toolName: "web_search", content: "검색 결과" },
        { index: 3, role: "assistant", content: "중간 답변" },
        {
          index: 4,
          role: "assistant",
          content: "",
          thought: "검증 계획",
          toolCalls: [{ id: "t2", name: "web_fetch", input: { url: "https://example.com" } }],
        },
        { index: 5, role: "tool_result", toolUseId: "t2", toolName: "web_fetch", content: "본문" },
        { index: 6, role: "assistant", content: "최종 답변" },
      ],
    });

    await act(async () => {
      await result.current.handleLoadSession("other-sess", setEntries);
    });

    expect(api.chatSessionHistory).toHaveBeenCalledWith("other-sess");

    expect(setEntries).toHaveBeenCalledWith([
      { kind: "user", text: "작업 순서 확인", restored: true },
      { kind: "reasoning", text: "검색 계획", streaming: false },
      expect.objectContaining({ kind: "tool_group", status: "done" }),
      { kind: "assistant", text: "중간 답변", streaming: false, route: undefined, restored: true },
      { kind: "reasoning", text: "검증 계획", streaming: false },
      expect.objectContaining({ kind: "tool_group", status: "done" }),
      { kind: "assistant", text: "최종 답변", streaming: false, route: undefined, restored: true },
    ]);
    expect(result.current.currentSessionId).toBe("other-sess");
  });

  it("handleLoadSession does not synthesize a session-level context estimate", async () => {
    const { api } = makeMockAveApi();
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));
    const setEntries = vi.fn();
    api.chatSessionHistory.mockClear();
    api.chatSessionHistory.mockResolvedValueOnce({
      ok: true,
      messages: [
        { index: 0, role: "user", content: "이전 질문" },
        { index: 1, role: "assistant", content: "이전 답변" },
      ],
    });

    await act(async () => {
      await result.current.handleLoadSession("other-sess", setEntries);
    });

    expect(setEntries).toHaveBeenCalledWith([
      { kind: "user", text: "이전 질문", restored: true },
      { kind: "assistant", text: "이전 답변", streaming: false, route: undefined, restored: true },
    ]);
  });

  it("handleLoadSession cancels a late startup hydrate before it can overwrite the loaded session", async () => {
    const { api } = makeMockAveApi();
    const startupHistory = deferred<{ sessionId: string; messages: unknown[] }>();
    api.chatGetHistory.mockReset();
    api.chatSessionHistory.mockReset();
    api.chatGetHistory
      .mockReturnValueOnce(startupHistory.promise);
    api.chatSessionHistory
      .mockResolvedValueOnce({
        ok: true,
        messages: [{ index: 0, role: "user", content: "manual session" }],
      });
    const applyInitial = vi.fn();
    const applyLoaded = vi.fn();
    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(api.chatGetHistory).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.handleLoadSession("manual-sess", applyLoaded);
    });

    expect(applyLoaded).toHaveBeenCalledWith([{ kind: "user", text: "manual session", restored: true }]);
    expect(result.current.currentSessionId).toBe("manual-sess");

    await act(async () => {
      startupHistory.resolve({
        sessionId: "startup-sess",
        messages: [{ index: 0, role: "user", content: "stale startup" }],
      });
      await startupHistory.promise;
    });

    expect(applyInitial).not.toHaveBeenCalled();
    expect(result.current.currentSessionId).toBe("manual-sess");
  });

  it("refreshing the list cannot touch the session a tile is holding", async () => {
    const { api } = makeMockAveApi({
      historyBySession: {
        "manual-sess": {
          sessionId: "manual-sess",
          sessionTitle: "Manual",
          messages: [{ index: 0, role: "user", content: "manual session" }],
        },
      },
    });
    const applyLoaded = vi.fn();
    const { result } = renderHook(() => useCurrentSession(api as unknown as AveApi));

    await act(async () => {
      await result.current.handleLoadSession("manual-sess", applyLoaded);
    });

    expect(result.current.currentSessionId).toBe("manual-sess");
    expect(result.current.currentSessionTitle).toBe("Manual");
    api.chatGetHistory.mockClear();

    // Shared session lists contain no active-session metadata, allowing multiple tiles to reuse them.
    const list = renderHook(() => useSessionList(api as unknown as AveApi));
    await act(async () => {
      await list.result.current.refreshSessions();
    });

    expect(api.chatSessions).toHaveBeenCalled();
    expect(api.chatGetHistory).not.toHaveBeenCalled();
    expect(result.current.currentSessionId).toBe("manual-sess");
    expect(result.current.currentSessionTitle).toBe("Manual");
  });

  it("hydrates the explicit active main session on startup when active loop is empty", async () => {
    const { api } = makeMockAveApi({
      currentSession: "fresh-empty",
      history: { sessionId: "fresh-empty", messages: [] },
      sessions: [{ id: "persisted-sess", modifiedAt: new Date().toISOString(), title: "Persisted" }],
      mainActiveState: {
        mainActiveSessionId: "persisted-sess",
        mainActiveMode: "resume",
        updatedAt: new Date().toISOString(),
      },
    });
    api.chatSessionHistory.mockResolvedValueOnce({
      ok: true,
      messages: [
        { index: 0, role: "user", content: "이전 질문" },
        { index: 1, role: "assistant", content: "이전 답변" },
      ],
    });
    const applyInitial = vi.fn();

    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(api.chatSessionResume).toHaveBeenCalledWith("persisted-sess"));
    await waitFor(() => {
      expect(applyInitial.mock.lastCall?.[0]).toMatchObject([
        { kind: "user", text: "이전 질문" },
        { kind: "assistant", text: "이전 답변", streaming: false, route: undefined, restored: true },
      ]);
    });
    expect(result.current.currentSessionId).toBe("persisted-sess");
  });

  it("hydrates active in-memory history with its context token estimate", async () => {
    const { api } = makeMockAveApi({
      currentSession: "active-sess",
      history: {
        sessionId: "active-sess",
        messages: [
          { index: 0, role: "user", content: "진행 중 질문" },
          { index: 1, role: "assistant", content: "진행 중 답변" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "active-sess",
        mainActiveMode: "resume",
        updatedAt: "2026-05-11T03:00:00.000Z",
      },
    });
    const applyInitial = vi.fn();

    renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => {
      expect(applyInitial.mock.lastCall?.[0]).toMatchObject([
        { kind: "user", text: "진행 중 질문" },
        { kind: "assistant", text: "진행 중 답변", streaming: false, route: undefined, restored: true },
      ]);
    });
  });

  // A tile shows its loop's conversation; the primary pointer is only a fallback for an empty loop.
  it("shows the routine conversation the loop already holds instead of the window's main-active session", async () => {
    const { api } = makeMockAveApi({
      currentSession: "routine-sess",
      history: {
        sessionId: "routine-sess",
        sessionKind: "routine",
        sessionTitle: "Daily routine",
        messages: [
          { index: 0, role: "user", content: "루틴 질문" },
          { index: 1, role: "assistant", content: "루틴 답변" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: "main-sess",
        mainActiveMode: "resume",
        updatedAt: "2026-05-11T03:00:00.000Z",
      },
      historyBySession: {
        "main-sess": {
          sessionId: "main-sess",
          sessionKind: "main",
          sessionTitle: "Main session",
          messages: [
            { index: 0, role: "user", content: "메인 질문" },
            { index: 1, role: "assistant", content: "메인 답변" },
          ],
        },
      },
    });
    const applyInitial = vi.fn();

    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(result.current.currentSessionId).toBe("routine-sess"));
    expect(api.chatSessionResume).not.toHaveBeenCalled();
    expect(applyInitial.mock.lastCall?.[0]).toMatchObject([
      { kind: "user", text: "루틴 질문" },
      { kind: "assistant", text: "루틴 답변", streaming: false, route: undefined, restored: true },
    ]);
    expect(result.current.currentSessionKind).toBe("routine");
    expect(result.current.currentSessionTitle).toBe("Daily routine");
  });

  it("keeps a held routine conversation even when the window's main-active state is fresh", async () => {
    const { api } = makeMockAveApi({
      currentSession: "routine-sess",
      history: {
        sessionId: "routine-sess",
        sessionKind: "routine",
        messages: [
          { index: 0, role: "user", content: "루틴 질문" },
        ],
      },
      mainActiveState: {
        mainActiveSessionId: null,
        mainActiveMode: "fresh",
        updatedAt: "2026-05-11T03:00:00.000Z",
      },
    });
    const applyInitial = vi.fn();

    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(result.current.currentSessionId).toBe("routine-sess"));
    expect(api.chatNew).not.toHaveBeenCalled();
    expect(api.chatSessionResume).not.toHaveBeenCalled();
    expect(applyInitial.mock.lastCall?.[0]).toMatchObject([{ kind: "user", text: "루틴 질문" }]);
    expect(result.current.currentSessionKind).toBe("routine");
  });

  it("does not auto-resume the latest listed session when active main state is fresh", async () => {
    const { api } = makeMockAveApi({
      currentSession: "fresh-empty",
      history: { sessionId: "fresh-empty", messages: [] },
      sessions: [
        { id: "today-early", modifiedAt: "2026-05-10T23:00:00.000Z", title: "Today early" },
        { id: "yesterday-late", modifiedAt: "2026-05-10T14:59:59.000Z", title: "Yesterday late" },
        { id: "today-late", modifiedAt: "2026-05-11T02:30:00.000Z", title: "Today late" },
      ],
      mainActiveState: {
        mainActiveSessionId: null,
        mainActiveMode: "fresh",
        updatedAt: "2026-05-11T03:00:00.000Z",
      },
    });
    const applyInitial = vi.fn();

    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(api.chatMainActiveState).toHaveBeenCalled());
    expect(api.chatSessionResume).not.toHaveBeenCalled();
    expect(applyInitial).toHaveBeenCalledWith([]);
    expect(result.current.currentSessionId).toBe("fresh-empty");
  });

  it("resumes the explicit active main session regardless of modified date", async () => {
    const { api } = makeMockAveApi({
      currentSession: "fresh-empty",
      history: { sessionId: "fresh-empty", messages: [] },
      sessions: [
        { id: "today-late", modifiedAt: "2026-05-11T02:30:00.000Z", title: "Today late" },
        { id: "yesterday-late", modifiedAt: "2026-05-10T14:59:59.000Z", title: "Yesterday late" },
      ],
      mainActiveState: {
        mainActiveSessionId: "yesterday-late",
        mainActiveMode: "resume",
        updatedAt: "2026-05-11T03:00:00.000Z",
      },
    });
    api.chatSessionHistory.mockResolvedValueOnce({
      ok: true,
      messages: [
        { index: 0, role: "user", content: "명시 active 질문" },
        { index: 1, role: "assistant", content: "명시 active 답변" },
      ],
    });
    const applyInitial = vi.fn();

    const { result } = renderHook(() =>
      useCurrentSession(api as unknown as AveApi, { applyInitialSession: applyInitial }),
    );

    await waitFor(() => expect(api.chatSessionResume).toHaveBeenCalledWith("yesterday-late"));
    expect(api.chatSessionResume).not.toHaveBeenCalledWith("today-late");
    expect(result.current.currentSessionId).toBe("yesterday-late");
  });
});

describe("useStarred (toggle semantics)", () => {
  it("toggles: addStarred when not starred, removeStarred when already starred", async () => {
    const { api } = makeMockAveApi({
      starred: [
        {
          id: "star-1",
          sessionId: "sess-a",
          messageIndex: 0,
          role: "user",
          text: "hi",
          starredAt: new Date().toISOString(),
        },
      ],
    });
    const { result } = renderHook(() => useStarred(api as unknown as AveApi));
    await waitFor(() => expect(api.starredList).toHaveBeenCalled());
    await waitFor(() => expect(result.current.starred.length).toBe(1));

    const entries: ChatEntry[] = [
      { kind: "user", text: "hi" },
      { kind: "user", text: "next" },
    ];
    await act(async () => {
      await result.current.handleToggleStar(0, entries, "sess-a");
    });
    expect(api.starredRemove).toHaveBeenCalledWith({ id: "star-1" });

    await act(async () => {
      await result.current.handleToggleStar(1, entries, "sess-a");
    });
    expect(api.starredAdd).toHaveBeenCalled();
  });
});

describe("useChatState — a turn interrupted by the next send", () => {
  const mount = () => {
    const { api, emitChatStream } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    return { result, dispatch: (ev: Parameters<typeof emitChatStream>[0]) => act(() => emitChatStream(ev)) };
  };

  it("keeps the interrupted entry open until its own closing frame, which lands after the new question", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial answer" });
    act(() => result.current.markLastAssistantInterrupted());
    act(() => result.current.appendUserEntry("second"));
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user"]);
    expect(result.current.entries[1]).toMatchObject({ interrupted: true, streaming: true });

    dispatch({ type: "done", streamId: 1 });
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user"]);
    expect(result.current.entries[1]).toMatchObject({ kind: "assistant", text: "partial answer", interrupted: true, streaming: false });
  });

  it("keeps the interrupted marker through deltas that were still in flight", async () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "part" });
    act(() => result.current.markLastAssistantInterrupted());
    dispatch({ type: "text_delta", streamId: 1, text: "ial" });
    await waitFor(() => expect(result.current.entries[1]).toMatchObject({ text: "partial", interrupted: true, streaming: true }));
    dispatch({ type: "done", streamId: 1 });
    expect(result.current.entries[1]).toMatchObject({ text: "partial", interrupted: true, streaming: false });
  });

  it("keeps the delivered text when the interrupted turn closes with an error frame", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial answer" });
    act(() => result.current.markLastAssistantInterrupted());
    dispatch({ type: "error", streamId: 1, error: "aborted" });
    expect(result.current.entries[1]).toMatchObject({ text: "partial answer", interrupted: true, streaming: false });
  });

  it("closes the interrupted stream when the next stream speaks first, and gives the new text its own entry", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial answer" });
    act(() => result.current.markLastAssistantInterrupted());
    act(() => result.current.appendUserEntry("second"));
    dispatch({ type: "text_delta", streamId: 2, text: "fresh" });
    dispatch({ type: "done", streamId: 2 });

    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(result.current.entries[1]).toMatchObject({ text: "partial answer", interrupted: true, streaming: false });
    expect(result.current.entries[3]).toMatchObject({ text: "fresh", streaming: false });
    expect(result.current.entries[3]).not.toHaveProperty("interrupted");
    dispatch({ type: "text_delta", streamId: 1, text: " late" });
    expect(result.current.entries[1]).toMatchObject({ text: "partial answer" });
    expect(result.current.entries).toHaveLength(4);
  });

  it("leaves a completed answer alone when an interrupt is requested", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "done answer" });
    dispatch({ type: "assistant_round", streamId: 1, text: "done answer", stopReason: "end_turn" });
    act(() => result.current.markLastAssistantInterrupted());
    expect(result.current.entries[1]).toMatchObject({ text: "done answer", phase: "final", streaming: false });
    expect(result.current.entries[1]).not.toHaveProperty("interrupted");
  });

  it("leaves the previous turn's answer alone when the current turn has produced none yet", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "earlier answer" });
    dispatch({ type: "done", streamId: 1 });
    act(() => result.current.appendUserEntry("second"));
    act(() => result.current.markLastAssistantInterrupted());
    expect(result.current.entries[1]).not.toHaveProperty("interrupted");
    expect(result.current.entries).toHaveLength(3);
  });

  it("takes the marker back when the host refuses the interrupting send, and the turn goes on", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "part" });
    act(() => result.current.markLastAssistantInterrupted());
    act(() => result.current.unmarkLastAssistantInterrupted());
    expect(result.current.entries[1]).not.toHaveProperty("interrupted");
    dispatch({ type: "text_delta", streamId: 1, text: "ial" });
    dispatch({ type: "done", streamId: 1 });
    expect(result.current.entries[1]).toMatchObject({ text: "partial", streaming: false });
    expect(result.current.entries[1]).not.toHaveProperty("interrupted");
  });

  it("supersedes a tool-only turn without leaving a stray entry, and lets the retired stream close its tool card", async () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "tool_start", streamId: 1, name: "slow_tool", groupId: "g1", toolUseId: "t1" });
    act(() => result.current.markLastAssistantInterrupted());
    act(() => result.current.appendUserEntry("second"));
    dispatch({ type: "text_delta", streamId: 2, text: "fresh" });
    await waitFor(() => expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "tool_group", "user", "assistant"]));
    expect(result.current.entries[3]).toMatchObject({ text: "fresh", streaming: true });

    dispatch({ type: "tool_end", streamId: 1, name: "slow_tool", groupId: "g1", toolUseId: "t1", result: "aborted" });
    const group = result.current.entries[1] as Extract<typeof result.current.entries[number], { kind: "tool_group" }>;
    expect(group.tools[0]).toMatchObject({ toolUseId: "t1", status: "done" });
    expect(result.current.entries[3]).toMatchObject({ text: "fresh", streaming: true });

    dispatch({ type: "done", streamId: 2 });
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "tool_group", "user", "assistant"]);
    expect(result.current.entries[3]).toMatchObject({ text: "fresh", streaming: false });
  });

  it("supersedes on the new stream's status frame, before any text of its own", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial answer" });
    act(() => result.current.markLastAssistantInterrupted());
    act(() => result.current.appendUserEntry("second"));
    dispatch({ type: "llm_status", streamId: 2, phase: "retry", attempt: 1, maxAttempts: 5 });
    expect(result.current.entries[1]).toMatchObject({ text: "partial answer", interrupted: true, streaming: false });
    dispatch({ type: "text_delta", streamId: 2, text: "fresh" });
    dispatch({ type: "done", streamId: 2 });
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(result.current.entries[3]).toMatchObject({ text: "fresh", streaming: false });
  });

  it("marks the streaming answer even after guidance was injected behind it", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial" });
    dispatch({ type: "guidance_injected", streamId: 1, text: "steer this way" });
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user"]);
    act(() => result.current.markLastAssistantInterrupted());
    expect(result.current.entries[1]).toMatchObject({ text: "partial", interrupted: true });
  });

  it("does not reach back past a drained queue line to a finished answer", () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "earlier answer" });
    dispatch({ type: "done", streamId: 1 });
    act(() => result.current.appendUserEntry("queued", "queue"));
    dispatch({ type: "tool_start", streamId: 2, name: "slow_tool", groupId: "g2", toolUseId: "t2" });
    act(() => result.current.markLastAssistantInterrupted());
    expect(result.current.entries[1]).not.toHaveProperty("interrupted");
  });

  it("does not let an older stream's straggler take the active slot while an interrupt is armed", async () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "old answer" });
    dispatch({ type: "done", streamId: 1 });
    act(() => result.current.appendUserEntry("second"));
    dispatch({ type: "text_delta", streamId: 2, text: "current" });
    act(() => result.current.markLastAssistantInterrupted());
    dispatch({ type: "text_delta", streamId: 1, text: " late" });
    expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(result.current.entries[3]).toMatchObject({ text: "current", interrupted: true, streaming: true });
    dispatch({ type: "done", streamId: 2 });
    expect(result.current.entries[3]).toMatchObject({ text: "current", interrupted: true, streaming: false });
    act(() => result.current.appendUserEntry("third"));
    dispatch({ type: "text_delta", streamId: 3, text: "next" });
    await waitFor(() => expect(result.current.entries[5]).toMatchObject({ text: "next", streaming: true }));
  });

  it("retains the retired stream high-watermark across a fresh send", async () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "first answer" });
    dispatch({ type: "done", streamId: 1 });

    // Reset ownership before appending the new question; late prior-stream frames may still arrive.
    act(() => result.current.resetStreamAccumulators());
    act(() => result.current.appendUserEntry("second"));
    dispatch({ type: "text_delta", streamId: 1, text: " late" });
    dispatch({ type: "text_delta", streamId: 2, text: "fresh answer" });
    await waitFor(() => expect(result.current.entries[3]).toMatchObject({ text: "fresh answer", streaming: true }));

    expect(result.current.entries.map((entry) => entry.kind)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
    expect(result.current.entries[1]).toMatchObject({ text: "first answer", streaming: false });
    expect(result.current.entries[3]).toMatchObject({ text: "fresh answer", streaming: true });
  });

  it("retains stream ownership when a new chat replaces the transcript", async () => {
    const { result, dispatch } = mount();
    act(() => result.current.appendUserEntry("first"));
    dispatch({ type: "text_delta", streamId: 1, text: "partial" });
    act(() => result.current.markLastAssistantInterrupted());
    dispatch({ type: "text_delta", streamId: 2, text: "fresh" });
    dispatch({ type: "done", streamId: 2 });
    act(() => result.current.clearForNewChat());
    act(() => result.current.appendUserEntry("again"));
    dispatch({ type: "text_delta", streamId: 1, text: "retired stream" });
    dispatch({ type: "text_delta", streamId: 3, text: "fresh stream" });
    await waitFor(() => expect(result.current.entries.map((e) => e.kind)).toEqual(["user", "assistant"]));
    expect(result.current.entries[1]).toMatchObject({ text: "fresh stream", streaming: true });
  });
});
