import "../setup.js";
import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../helpers.js";
import { makeMockAveApi } from "../mock-ave-api.js";
import type { SavedChatHistory } from "../../../src/shared/chat-history-types.js";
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
    return { ...chat, loadEarlier, open: (id: string) => session.handleLoadSession(id, chat.applyLoadedSession) };
  });
  await waitFor(() => expect(result.current.entries).toHaveLength(2));
  return { result, history, emitChatStream, api };
}

describe("earlier conversation turns", () => {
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
    rerender(<EarlierMessagesButton viewport={{ current }} history={{ status: "failed", load }} />);
    fireEvent.wheel(current, { deltaY: -80 });
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(getByRole("button"));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
