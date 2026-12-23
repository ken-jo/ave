// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { connectWindow } from "../../state/transcript-range.js";
import { TranscriptView } from "../../state/transcript-view.js";
import { useChatScroll } from "../use-chat-scroll.js";

/** A tile that leaves the view is kept mounted but hidden (`display:none`), which zeroes its viewport's geometry and
 * `scrollTop`. Showing it again must put the transcript back where the user left it, not at the top or the bottom. */

const ENTRIES = [
  { kind: "user", text: "question", createdAt: 1 },
  { kind: "assistant", text: "answer", createdAt: 2 },
] as unknown as ChatEntry[];

type Geometry = { scrollHeight: number; clientHeight: number };

function installViewportGeometry(element: HTMLElement, geometry: Geometry): { scrollTop: () => number } {
  let top = 0;
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => geometry.scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => geometry.clientHeight });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, Math.max(0, geometry.scrollHeight - geometry.clientHeight)));
    },
  });
  return { scrollTop: () => top };
}

function Transcript({ hidden, view, match, navigation }: {
  hidden: boolean; view: TranscriptView; match?: number; navigation?: Parameters<typeof connectWindow>[1];
}) {
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const { scrollViewportRef } = useChatScroll({
    view,
    entries: ENTRIES,
    currentSessionId: "session-hidden-restore",
    chatEndRef,
    viewMode: null,
    searchOpen: match !== undefined,
    searchQuery: "answer", windowed: navigation !== undefined,
    searchMatches: match === undefined ? [] : [match],
    searchIdx: 0,
    hidden,
  });
  useLayoutEffect(() => {
    if (scrollViewportRef.current && navigation) return connectWindow(scrollViewportRef.current, navigation);
  }, [scrollViewportRef, navigation]);
  return (
    <div ref={scrollViewportRef} data-testid="viewport">
      <div ref={chatEndRef} />
    </div>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("preserves the reading position on unhide and navigates to a changed Find target", () => {
  const view = new TranscriptView(document, { tile: "one", scope: "main", lineage: "session-hidden-restore" });
  const navigation = { pinned: () => false, around: vi.fn(), latest: vi.fn() };
  const draw = (hidden: boolean, match: number) => <Transcript view={view} hidden={hidden} navigation={navigation} match={match} />;
  const { rerender } = render(draw(false, 0));
  expect(navigation.around).toHaveBeenCalledExactlyOnceWith(0);
  rerender(draw(true, 0));
  rerender(draw(false, 0));
  expect(navigation.around).toHaveBeenCalledTimes(1);
  rerender(draw(true, 1));
  expect(navigation.around).toHaveBeenCalledTimes(1);
  rerender(draw(false, 1));
  expect(navigation.around.mock.calls).toEqual([[0], [1]]);
});

describe("useChatScroll — a hidden tile shown again", () => {
  it("restores a hidden view and opens a new view at the latest message", () => {
    const identity = { tile: "one", scope: "main", lineage: "session-hidden-restore" };
    const view = new TranscriptView(document, identity);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const geometry: Geometry = { scrollHeight: 2400, clientHeight: 600 };
    // Geometry has to exist before the hook's layout effects measure it, so it is installed on the prototype for the first
    // commit and moved onto the element right after.
    const proto = HTMLDivElement.prototype;
    const restore = [
      Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
      Object.getOwnPropertyDescriptor(proto, "clientHeight"),
    ];
    Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => geometry.scrollHeight });
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => geometry.clientHeight });
    try {
      const { getByTestId, rerender } = render(<Transcript view={view} hidden={false} />);
      const viewport = getByTestId("viewport");
      const metrics = installViewportGeometry(viewport, geometry);

      act(() => {
        viewport.scrollTop = 720;
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(metrics.scrollTop()).toBe(720);

      // Hidden: display:none zeroes the geometry and the scroll offset.
      act(() => {
        geometry.scrollHeight = 0;
        geometry.clientHeight = 0;
        viewport.scrollTop = 0;
        rerender(<Transcript view={view} hidden={true} />);
      });
      // The browser can report the zeroing as a scroll; it must not be saved.
      act(() => {
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(metrics.scrollTop()).toBe(0);

      // Shown again: same transcript, same entries — only `hidden` changed.
      act(() => {
        geometry.scrollHeight = 2400;
        geometry.clientHeight = 600;
        rerender(<Transcript view={view} hidden={false} />);
      });
      expect(metrics.scrollTop()).toBe(720);
      const other = new TranscriptView(document, { ...identity, tile: "two" });
      rerender(<Transcript view={other} hidden={false} />);
      expect(metrics.scrollTop()).toBe(1800);
      rerender(<Transcript view={view} hidden={false} />);
      expect(metrics.scrollTop()).toBe(720);
    } finally {
      for (const [index, name] of (["scrollHeight", "clientHeight"] as const).entries()) {
        const descriptor = restore[index];
        if (descriptor) Object.defineProperty(proto, name, descriptor);
        else delete (proto as unknown as Record<string, unknown>)[name];
      }
    }
  });
});
