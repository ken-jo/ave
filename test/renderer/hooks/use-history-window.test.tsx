import "../setup.js";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../helpers.js";
import { makeMockAveApi } from "../mock-ave-api.js";
import type { SavedChatHistory } from "../../../src/shared/chat-history-types.js";
import type { ChatEntry } from "../../../src/lib/chat-stream-state.js";
import type { HistoryPageOptions } from "../../../src/ui/renderer/hooks/use-earlier-messages.js";
import { HISTORY_IDLE_MS } from "../../../src/ui/renderer/hooks/use-earlier-messages.js";
import { useChatState } from "../../../src/ui/renderer/hooks/use-chat-state.js";
import { transcriptBudget, transcriptPageCost } from "../../../src/ui/renderer/state/transcript-budget.js";
import { historyCursor, moveHistory, openHistory } from "../../../src/ui/renderer/state/history-window.js";
import { messageTarget, TranscriptView } from "../../../src/ui/renderer/state/transcript-view.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";

const pageBytes = 256 * 1024;
const cost = transcriptPageCost(pageBytes);
const mib = 1024 * 1024;
const cursor = (n: number) => `cursor-${n}`;
function page(n: number, bytes = pageBytes) {
  return {
    ok: true as const,
    historyPage: { ...(n > 0 && { before: cursor(n) }), start: n * bytes, end: (n + 1) * bytes, bytes },
    messages: [
      { index: n * 2, role: "user" as const, content: `Question ${n}`, messageId: `q${n}` },
      { index: n * 2 + 1, role: "assistant" as const, content: `Answer ${n}`, messageId: `a${n}` },
    ],
  };
}

function mount(sessionId = "one", options: HistoryPageOptions = {}, bytes = pageBytes) {
  const { api, emitChatStream } = makeMockAveApi();
  const bound = api as unknown as AveApi;
  const history = vi.spyOn(bound, "chatSessionHistory").mockImplementation(async (_, before) =>
    page(Number(before?.slice("cursor-".length)) - 1, bytes));
  const { result, unmount, rerender } = renderHook((props: HistoryPageOptions) =>
    useChatState(bound, () => {}, undefined, props), { initialProps: options });
  const latest: ChatEntry = { kind: "user", messageId: "q48", text: "Latest" };
  act(() => {
    result.current.applyLoadedSession([latest]);
    result.current.resetHistoryPage(sessionId, cursor(48), page(48, bytes).historyPage);
  });
  async function load(direction: "earlierMessages" | "laterMessages" = "earlierMessages") {
    const control = result.current[direction];
    if (!control) throw new Error(`Missing ${direction}`);
    await act(() => control.load());
  }
  const ids = () => result.current.entries.filter(e => e.kind === "user").map(e => e.messageId);
  return { result, history, load, ids, latest, api, emitChatStream, unmount, rerender };
}

describe("resident conversation history", () => {
  it("pushes and pops one address per move through 3 GiB without copying the previous stack", () => {
    const count = 3 * 1024 * 1024 * 1024 / pageBytes;
    const entries: ChatEntry[] = [{ kind: "user", text: "one turn" }];
    let active = openHistory("one", page(count).historyPage);
    if (!active) throw new Error("Missing latest page");
    for (let n = count - 1; n >= 0; n--) {
      const prior = active.later;
      const next = moveHistory(active, "earlier", page(n).historyPage, entries, 24 * mib);
      if (!next || next.later?.next !== prior) throw new Error(`Invalid address stack at ${n}`);
      active = next;
    }
    expect(active.pages).toHaveLength(6);
    expect(active.bytes).toBe(6 * cost);
    for (let n = 6; n < count; n++) {
      if (historyCursor(active, "later") !== cursor(n + 1)) throw new Error(`Wrong address at ${n}`);
      const next = moveHistory(active, "later", page(n).historyPage, entries, 24 * mib);
      if (!next || next.later !== active.later?.next) throw new Error(`Invalid return address at ${n}`);
      active = next;
    }
    expect(historyCursor(active, "later")).toBeUndefined();
    expect(historyCursor(active, "earlier")).toBe(cursor(count - 6));
  });

  it("crosses 48 boundaries, evicts only the far edge and reads the exact dropped ranges back", async () => {
    const { result, history, load, ids, latest, unmount } = mount();
    const budget = transcriptBudget(document);
    for (let i = 47; i >= 0; i--) {
      await load();
      expect(ids()).toEqual(Array.from({ length: i >= 42 ? 49 - i : 6 }, (_, n) => `q${i + n}`));
      expect(history).toHaveBeenLastCalledWith("one", cursor(i + 1));
      expect(budget.available({}, "one")).toBe(24 * mib - Math.min(48 - i, 6) * cost);
    }
    expect(result.current.earlierMessages).toBeUndefined();
    for (let i = 6; i <= 47; i++) {
      await load("laterMessages");
      expect(history).toHaveBeenLastCalledWith("one", cursor(i + 1));
      expect(ids()).toEqual(Array.from({ length: i === 47 ? 7 : 6 }, (_, n) => `q${i - 5 + n}`));
    }
    expect(result.current.laterMessages).toBeUndefined();
    expect(result.current.entries.at(-1)).toBe(latest);
    unmount();
    expect(budget.available({}, "one")).toBe(24 * mib);
  });

  it("keeps the mounted page and one neighbour on return, and can reverse across the released range", async () => {
    const { result, load, ids, history } = mount();
    for (let n = 0; n < 10; n++) await load();
    expect(ids()).toEqual(["q38", "q39", "q40", "q41", "q42", "q43"]);
    const mounted = result.current.entries.at(-1);
    await act(async () => { await result.current.laterMessages?.load(undefined, () => mounted); });
    expect(ids()).toEqual(["q42", "q43", "q44"]);
    expect(transcriptBudget(document).available({}, "one")).toBe(24 * mib - 3 * cost);
    await load();
    expect(history).toHaveBeenLastCalledWith("one", cursor(42));
    expect(ids()).toEqual(["q41", "q42", "q43", "q44"]);
    const unmatched: ChatEntry = { kind: "assistant", text: "unmatched" };
    await act(async () => { await result.current.laterMessages?.load(undefined, () => unmatched); });
    expect(ids()).toEqual(["q41", "q42", "q43", "q44", "q45"]);
  });

  it("trims detached pages only beyond the last mounted row and its neighbour, then restores exact cursors", async () => {
    const { result, load, ids, history, latest } = mount();
    const older = () => result.current.earlierMessages?.load(undefined, direction => {
      expect(direction).toBe("earlier");
      return result.current.entries[1];
    });
    // Do not detach a short history just because its viewport is small.
    for (let n = 0; n < 6; n++) await act(async () => { await older(); });
    expect(result.current.laterMessages).toBeUndefined();
    expect(result.current.entries.at(-1)).toBe(latest);
    await load();
    expect(ids()).toEqual(["q41", "q42", "q43", "q44", "q45", "q46"]);
    const mounted = result.current.entries[1];
    await act(async () => { await older(); });
    expect(ids()).toEqual(["q40", "q41", "q42", "q43", "q44"]);
    expect(result.current.entries[3]).toBe(mounted);
    await act(async () => { await older(); });
    expect(ids()).toEqual(["q39", "q40", "q41", "q42"]);
    await act(async () => { await older(); });
    expect(ids()).toEqual(["q38", "q39", "q40"]);
    expect(transcriptBudget(document).available({}, "one")).toBe(24 * mib - 3 * cost);
    expect(history).toHaveBeenCalledTimes(10);
    for (let n = 41; n <= 47; n++) {
      await load("laterMessages");
      expect(history).toHaveBeenLastCalledWith("one", cursor(n + 1));
    }
    expect(result.current.entries.at(-1)).toBe(latest);
    expect(result.current.laterMessages).toBeUndefined();
  });

  it("samples the mounted boundary after a pending read and leaves the old window intact if navigation is cancelled", async () => {
    const { result, history, load, ids, latest } = mount();
    for (let i = 0; i < 7; i++) await load();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    let mounted = result.current.entries[1];
    act(() => { void result.current.earlierMessages?.load(undefined, () => mounted); });
    mounted = result.current.entries[7];
    await act(async () => pending.resolve(page(40)));
    expect(ids()).toEqual(["q40", "q41", "q42", "q43", "q44", "q45"]);
    const before = result.current.entries;
    await act(async () => { await result.current.earlierMessages?.load(applying => !applying, () => before[1]); });
    expect(result.current.entries).toBe(before);
    await load("laterMessages");
    expect(history).toHaveBeenLastCalledWith("one", cursor(47));
    act(() => result.current.laterMessages?.latest?.());
    expect(result.current.entries).toEqual([latest]);
  });

  it("shares allowances between sessions and never revokes another tile's visible page", async () => {
    const first = mount("one");
    const second = mount("two");
    const third = mount("three");
    for (const pane of [first, second, third]) for (let n = 0; n < 6; n++) await pane.load();
    const fourth = mount("four");
    await fourth.load();
    expect(first.ids()).toHaveLength(7);
    expect(fourth.ids()).toEqual(["q47", "q48"]);
    const budget = transcriptBudget(document);
    expect(budget.available({}, "other")).toBe(0);
    first.unmount();
    expect(budget.available({}, "other")).toBe(64 * mib - 13 * cost);
    for (const pane of [second, third, fourth]) pane.unmount();
  });

  it("holds a single oversized turn, then drops it on the next move", async () => {
    const { load, ids, result, latest } = mount("one", {}, 3 * mib);
    await load();
    await load();
    expect(ids()).toEqual(["q46"]);
    await load("laterMessages");
    expect(ids()).toEqual(["q47", "q48"]);
    expect(result.current.entries.at(-1)).toBe(latest);
  });

  it("refuses misaligned pages in either direction and preserves both cursors for retry", async () => {
    const { result, history, load, ids } = mount();
    history.mockResolvedValueOnce({ ...page(47), historyPage: { ...page(47).historyPage, bytes: 1 } });
    await load();
    expect(result.current.earlierMessages?.status).toBe("failed");
    expect(ids()).toEqual(["q48"]);
    history.mockResolvedValueOnce(page(42));
    await load();
    expect(result.current.earlierMessages?.status).toBe("failed");
    expect(ids()).toEqual(["q48"]);
    for (let n = 0; n < 7; n++) await load();
    const earlier = result.current.entries;
    history.mockResolvedValueOnce(page(44));
    await load("laterMessages");
    expect(result.current.laterMessages?.status).toBe("failed");
    expect(result.current.entries).toBe(earlier);
    await load("laterMessages");
    expect(result.current.laterMessages).toBeUndefined();
  });

  it("cancels a read when a selection starts, the viewport leaves the edge, or a turn starts", async () => {
    let protectedRows = false;
    const { result, history, load } = mount("one", { protected: () => protectedRows });
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    act(() => { void result.current.earlierMessages?.load(); });
    protectedRows = true;
    await act(async () => pending.resolve(page(47)));
    await load();
    expect(history).toHaveBeenCalledTimes(1);
    protectedRows = false;
    const guard = vi.fn((applying?: boolean) => !applying);
    await act(async () => { await result.current.earlierMessages?.load(guard); });
    expect(guard.mock.calls).toEqual([[], [true]]);
    act(() => { result.current.beginStreamingRequest(); });
    await load();
    expect(history).toHaveBeenCalledTimes(2);
    expect(result.current.entries).toHaveLength(1);
  });

  it("notifies the loading indicator without rendering the session until the read settles", async () => {
    const { result, history } = mount();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    const before = result.current;
    const pageControl = before.earlierMessages;
    const changed = vi.fn();
    const unsubscribe = pageControl?.subscribe?.(changed);
    act(() => { void pageControl?.load(); });
    expect(changed).toHaveBeenCalledOnce();
    expect(result.current).toBe(before);
    expect(pageControl?.status).toBe("loading");
    unsubscribe?.();
    await act(async () => pending.resolve(page(47)));
    expect(result.current.earlierMessages?.status).toBe("ready");
    expect(result.current.earlierMessages).not.toBe(pageControl);
  });

  it("returns to the intact live tail on a remote send, even during a read of a dropped page", async () => {
    const { result, history, load, emitChatStream, ids, latest } = mount();
    for (let i = 0; i < 7; i++) await load();
    const pending = deferred<SavedChatHistory>();
    history.mockReturnValueOnce(pending.promise);
    act(() => { void result.current.laterMessages?.load(); });
    act(() => emitChatStream({ type: "user_message", streamId: 8, hostSubmitted: true,
      messageId: "new", text: "Incoming", origin: "user-keyboard" }));
    await act(async () => pending.resolve(page(47)));
    expect(result.current.entries[0]).toBe(latest);
    expect(ids()).toEqual(["q48", "new"]);
    expect(result.current.laterMessages).toBeUndefined();
    expect(result.current.streaming).toBe(true);
  });

  it("releases only a hidden tile at the live edge after the idle delay", async () => {
    const { load, ids, rerender } = mount();
    await load();
    vi.useFakeTimers();
    try {
      rerender({ hidden: true, protected: true });
      act(() => vi.advanceTimersByTime(HISTORY_IDLE_MS));
      expect(ids()).toEqual(["q47", "q48"]);
      rerender({ hidden: false });
      rerender({ hidden: true });
      act(() => vi.advanceTimersByTime(HISTORY_IDLE_MS));
      expect(ids()).toEqual(["q48"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebinds a compacted live tail to its archived page without duplicating rows", async () => {
    const { api, result, load, ids, history } = mount();
    await load();
    api.chatGetHistory.mockResolvedValueOnce({ sessionId: "one", sessionKind: "main",
      messages: page(49).messages, historyPage: { before: "archive-head" } });
    await act(async () => result.current.finishStreamingRequest(result.current.beginStreamingRequest()));
    expect(ids()).toEqual(["q49"]);
    history.mockResolvedValueOnce(page(48));
    await load();
    expect(history).toHaveBeenLastCalledWith("one", "archive-head");
    expect(ids()).toEqual(["q48", "q49"]);
  });

  it("keeps a detached historical prompt editable by id until the replacement is accepted", async () => {
    const { result, load, api, emitChatStream, ids } = mount();
    for (let i = 0; i < 7; i++) await load();
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "one" });
    const original = result.current.entries[2];
    if (original.kind !== "user") throw new Error("Missing prompt");
    view.edit({ target: messageTarget(result.current.entries, original), key: "q42", text: "Edited", focus: false });
    api.chatEditResend.mockImplementationOnce(async () => {
      emitChatStream({ type: "turn_started", streamId: 5, replayState: "pending" });
      emitChatStream({ type: "user_message", streamId: 5, replayState: "accepted", replacesMessageId: "q42",
        origin: "user-keyboard", text: "Edited", messageId: "updated" });
      return { ok: true };
    });
    await act(() => result.current.handleEditSave(2, "Edited", view));
    expect(ids()).toEqual(["q41", "updated"]);
    expect(result.current.laterMessages).toBeUndefined();
  });
});
