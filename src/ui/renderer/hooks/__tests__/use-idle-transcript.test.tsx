// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, render, renderHook } from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageTarget, TranscriptView } from "../../state/transcript-view.js";
import { LocalTranscriptRange } from "../../state/transcript-range.js";
import { useTranscriptWindow } from "../use-transcript-window.js";
import { HISTORY_IDLE_MS } from "../use-earlier-messages.js";
import { useIdleTranscript } from "../use-idle-transcript.js";

function tile() {
  const view = new TranscriptView(document, { tile: "a", scope: "main", lineage: "one" });
  const historyProtection = createRef<() => boolean>();
  return { view, historyProtection };
}

function Conversation({ view, historyProtection, hidden, busy = false, readingHistory = false }: ReturnType<typeof tile> & {
  hidden: boolean; busy?: boolean; readingHistory?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const parked = useIdleTranscript({ view, viewport, historyProtection, hidden, busy, readingHistory });
  return <div hidden={hidden}>
    <div ref={viewport}>{!parked && <p>answer</p>}</div>
    <textarea defaultValue="draft" />
  </div>;
}

function wait(ms = HISTORY_IDLE_MS) {
  act(() => { vi.advanceTimersByTime(ms); });
}

describe("hidden conversation rows", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("releases idle rows only after a continuous absence and reopens with the same composer", () => {
    const owner = tile();
    const { rerender, getByText, queryByText, getByDisplayValue, unmount } = render(<Conversation {...owner} hidden />);
    const composer = getByDisplayValue("draft");
    const row = getByText("answer");
    wait(HISTORY_IDLE_MS - 1);
    rerender(<Conversation {...owner} hidden={false} />);
    wait();
    expect(getByText("answer")).toBe(row);
    rerender(<Conversation {...owner} hidden />);
    wait();
    expect(queryByText("answer")).toBeNull();
    rerender(<Conversation {...owner} hidden={false} />);
    expect(getByText("answer")).not.toBe(row);
    expect(getByDisplayValue("draft")).toBe(composer);
    unmount();
    expect(owner.historyProtection.current).toBeNull();
  });

  it("retires the page index with the idle renderer but preserves progress for surviving blocks", () => {
    const owner = tile();
    const options = { viewport: createRef<HTMLDivElement>(), hidden: true };
    const update = vi.spyOn(LocalTranscriptRange.prototype, "update");
    const block = {};
    const mount = () => renderHook(() => useTranscriptWindow(options, [], "one", "", owner.view));
    try {
      const first = mount();
      const index = update.mock.contexts.at(-1);
      expect(index).toBeInstanceOf(LocalTranscriptRange);
      first.result.current?.blocks.set(block, 42);
      first.unmount();
      const tileView = render(<Conversation {...owner} hidden />);
      wait();
      expect(tileView.queryByText("answer")).toBeNull();
      tileView.unmount();
      const next = mount();
      expect(update.mock.contexts.at(-1)).not.toBe(index);
      expect(next.result.current?.blocks.get(block)).toBe(42);
      next.unmount();
    } finally {
      update.mockRestore();
    }
  });

  it("retains an active turn, detached history or a saved scroll gap", () => {
    const owner = tile();
    const { view, historyProtection } = owner;
    const { rerender, getByText } = render(<Conversation {...owner} hidden busy />);
    const row = getByText("answer");
    wait();
    expect(historyProtection.current?.()).toBe(true);
    rerender(<Conversation {...owner} hidden readingHistory />);
    wait();
    expect(historyProtection.current?.()).toBe(true);
    view.saveScroll({ sessionId: "one", top: 50, bottomGap: 440, entryCount: 3 });
    rerender(<Conversation {...owner} hidden />);
    wait();
    expect(getByText("answer")).toBe(row);
    expect(historyProtection.current?.()).toBe(true);
    rerender(<Conversation {...owner} hidden={false} readingHistory />);
    expect(historyProtection.current?.()).toBe(false);
  });

  it("checks selections and edits again when the pending read or idle timer settles", () => {
    const owner = tile();
    const { view, historyProtection } = owner;
    const { getByText } = render(<Conversation {...owner} hidden />);
    const row = getByText("answer");
    const selection = document.getSelection();
    selection?.selectAllChildren(row);
    expect(historyProtection.current?.()).toBe(true);
    wait();
    expect(getByText("answer")).toBe(row);
    selection?.removeAllRanges();
    expect(historyProtection.current?.()).toBe(false);
    const prompt = { kind: "user", text: "example", messageId: "q" } as const;
    view.edit({ target: messageTarget([prompt], prompt), key: "q", text: "edit", focus: false });
    expect(historyProtection.current?.()).toBe(true);
  });
});
