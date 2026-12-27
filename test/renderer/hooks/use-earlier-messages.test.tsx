import "../setup.js";
import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../helpers.js";
import { makeMockAveApi } from "../mock-ave-api.js";
import type { RefusedChatHistory, SavedChatHistory } from "../../../src/shared/chat-history-types.js";
import { EarlierMessagesButton } from "../../../src/ui/renderer/components/ChatTranscript.js";
import { useChatState } from "../../../src/ui/renderer/hooks/use-chat-state.js";
import { useCurrentSession } from "../../../src/ui/renderer/hooks/use-sessions.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";

function page(index: number, before?: string): SavedChatHistory {
  return { ok: true, historyPage: { before }, messages: [
    { index, role: "user", content: `Question ${index}`, messageId: `q${index}` },
    { index: index + 1, role: "assistant", content: `Answer ${index}`, messageId: `a${index}` },
  ] };
}

async function mount() {
  const { api, emitChatStream } = makeMockAveApi();
  const bound = api as unknown as AveApi;
  api.chatGetHistory.mockResolvedValueOnce({ ...page(8, "before-8"), sessionId: "one", sessionKind: "main" });
  const history = vi.spyOn(bound, "chatSessionHistory");
  const { result } = renderHook(() => {
    const chat = useChatState(bound, () => {});
    const session = useCurrentSession(bound, chat);
    const loadEarlier = () => {
      if (!chat.earlierMessages) throw new Error("Expected earlier messages");
      return chat.earlierMessages.load();
    };
    return { ...chat, openingSession: session.openingSession, loadEarlier, open: (id: string) => session.handleLoadSession(id, chat.applyLoadedSession) };
  });
  await waitFor(() => expect(result.current.entries).toHaveLength(2));
  return { result, history, emitChatStream, api };
}

describe("earlier conversation turns", () => {
  it("shows a pending open only during the read, including a failed initial read that keeps input locked", async () => {
    const { api } = makeMockAveApi();
    const initial = deferred<RefusedChatHistory>();
    const bound = api as unknown as AveApi;
    vi.spyOn(bound, "chatGetHistory").mockReturnValueOnce(initial.promise);
    const { result } = renderHook(() => useCurrentSession(bound));
    expect(result.current.openingSession).toBe(true);
    await act(async () => initial.resolve({ ok: false, error: "chat-group-closed" }));
    expect(result.current.openingSession).toBe(false);
    expect(result.current.sessionChangePending).toBe(true);
  });

  it("tracks a delayed switch until the selected conversation is applied", async () => {
    const { result, history } = await mount();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    await act(async () => { void result.current.open("two"); });
    expect(result.current.openingSession).toBe(true);
    await act(async () => pending.resolve(page(4)));
    expect(result.current.openingSession).toBe(false);
  });

  it("keeps progress out of transcript rows and clears it before the model starts", async () => {
    const { result, emitChatStream } = await mount();
    const original = result.current.entries;
    act(() => { result.current.beginStreamingRequest(); });
    for (const stage of ["reading", "planning", "summarizing", "merging", "archiving", "ready"] as const) {
      const progress = stage === "summarizing" ? { stage, current: 2, total: 3 } : { stage };
      act(() => emitChatStream({ type: "resume_progress", streamId: 5, ...progress }));
      expect(result.current.resumeProgress).toEqual(progress);
      expect(result.current.entries).toBe(original);
    }
    act(() => emitChatStream({ type: "text_delta", streamId: 5, text: "answer" }));
    expect(result.current.resumeProgress).toBeUndefined();
  });

  it.each(["interrupt", "switch", "error", "done"])("drops progress and ignores old frames on %s", async (cause) => {
    const { result, emitChatStream } = await mount();
    const frame = { type: "resume_progress", streamId: 3, stage: "reading" } as const;
    act(() => {
      result.current.beginStreamingRequest();
      emitChatStream(frame);
    });
    expect(result.current.resumeProgress?.stage).toBe("reading");
    act(() => {
      if (cause === "interrupt") result.current.markLastAssistantInterrupted();
      else if (cause === "switch") result.current.applyLoadedSession([]);
      else emitChatStream({ type: cause, streamId: 3 });
      emitChatStream(frame);
    });
    expect(result.current.resumeProgress).toBeUndefined();
  });

  it("restores a live cursor, coalesces demand and keeps the newest row identity", async () => {
    const { result, history } = await mount();
    const tail = result.current.entries;
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page(0));
    act(() => { void result.current.loadEarlier(); void result.current.loadEarlier(); });
    expect(history).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledWith("one", "before-8");
    await act(async () => pending.resolve(page(4, "before-4")));
    await act(async () => result.current.loadEarlier());
    expect(history).toHaveBeenLastCalledWith("one", "before-4");
    expect(result.current.earlierMessages).toBeUndefined();
    expect(result.current.entries.map(e => "messageId" in e ? e.messageId : null)).toEqual(["q0", "a0", "q4", "a4", "q8", "a8"]);
    expect(result.current.entries[4]).toBe(tail[0]);
    expect(result.current.entries[5]).toBe(tail[1]);
  });

  it.each(["one", "two"])("ignores a late response after selecting %s, even with the same cursor", async id => {
    const { result, history } = await mount();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page(12, "before-8"));
    act(() => { void result.current.loadEarlier(); });
    await act(async () => { expect(await result.current.open(id)).toBe(true); });
    const latest = result.current.entries;
    await act(async () => pending.resolve(page(4)));
    expect(result.current.entries).toBe(latest);
    expect(latest[0]).toMatchObject({ messageId: "q12" });
    expect(result.current.earlierMessages?.status).toBe("ready");
  });

  it("keeps the displayed page on refusal and never prepends a non-paged latest response", async () => {
    const { result, history } = await mount();
    const tail = result.current.entries;
    history.mockResolvedValueOnce({ ok: false, messages: [] })
      .mockResolvedValueOnce({ ok: true, messages: page(8).messages })
      .mockResolvedValueOnce(page(0));
    for (let n = 0; n < 2; n++) {
      await act(async () => result.current.loadEarlier());
      expect(result.current.earlierMessages?.status).toBe("failed");
      expect(result.current.entries).toBe(tail);
    }
    await act(async () => result.current.loadEarlier());
    expect(result.current.entries).toHaveLength(4);
  });

  it("drops a pending read on send and continues from the archived cursor after compaction", async () => {
    const { result, history, emitChatStream, api } = await mount();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    act(() => { void result.current.loadEarlier(); });
    let request = 0;
    act(() => { request = result.current.beginStreamingRequest(); });
    await act(async () => pending.resolve(page(4)));
    expect(result.current.entries).toHaveLength(2);
    act(() => emitChatStream({ type: "compact_notice", removedMessages: 9, freedTokens: 42, trigger: "auto-compact", summary: "summary" }));
    api.chatGetHistory.mockResolvedValueOnce({ sessionId: "one", sessionKind: "main", messages: [], historyPage: { before: "archive-head" } });
    await act(async () => result.current.finishStreamingRequest(request));
    history.mockResolvedValueOnce(page(0));
    await act(async () => result.current.loadEarlier());
    expect(history).toHaveBeenLastCalledWith("one", "before-8");
    expect(result.current.entries[0]).toMatchObject({ messageId: "q0" });
    expect(result.current.earlierMessages).toBeUndefined();
  });

  it.each([true, false])("checks the active file after a turn without dropping displayed history (still large: %s)", async large => {
    const { result, api } = await mount();
    const tail = result.current.entries;
    api.chatGetHistory.mockResolvedValueOnce({
      sessionId: "one", sessionKind: "main", messages: [], historyPage: large ? { before: "before-8" } : undefined,
    });
    await act(async () => {
      const request = result.current.beginStreamingRequest();
      result.current.finishStreamingRequest(request);
    });
    expect(!!result.current.earlierMessages).toBe(large);
    expect(result.current.entries).toBe(tail);
  });

  it("loads on upward scroll at the head and offers manual retry after a failed read", () => {
    const current = document.createElement("div");
    const load = vi.fn(async () => {});
    const { rerender, getByRole } = render(<EarlierMessagesButton viewport={{ current }} history={{ status: "ready", load }} />);
    expect(load).not.toHaveBeenCalled();
    current.scrollTop = 160;
    fireEvent.scroll(current);
    current.scrollTop = 20;
    fireEvent.scroll(current);
    expect(load).toHaveBeenCalledTimes(1);
    rerender(<EarlierMessagesButton viewport={{ current }} history={{ status: "loading", load }} />);
    expect(getByRole("button")).toBeDisabled();
    expect(getByRole("button").querySelector("[data-loader]")).toBeTruthy();
    rerender(<EarlierMessagesButton viewport={{ current }} history={{ status: "failed", load }} />);
    expect(getByRole("button").querySelector("[data-loader]")).toBeNull();
    fireEvent.wheel(current, { deltaY: -80 });
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(getByRole("button"));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
