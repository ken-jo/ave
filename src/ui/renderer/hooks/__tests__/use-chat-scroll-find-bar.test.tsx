// @vitest-environment jsdom
import { setContainerWidths } from "../../../../../test/renderer/setup.js";
import { act, fireEvent, render } from "@testing-library/react";
import { useMemo, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { ContentSearchContext } from "../../components/ProgressiveContent.js";
import { TranscriptRenderer } from "../../components/TranscriptRenderer.js";
import { UnifiedSearchPanel } from "../../components/UnifiedSearchPanel.js";
import type { AveApi } from "../../types.js";
import { useChatScroll } from "../use-chat-scroll.js";
import { useTranscriptView } from "../../state/transcript-view.js";

const VIEW = { top: 50, width: 900, height: 600 };
const ROW = 100;
const TALL = 1200;
const LONG_ANSWER = 20;
const CODE = 25;
const ENTRIES: ChatEntry[] = Array.from({ length: 40 }, (_, i): ChatEntry => {
  if (i === LONG_ANSWER) return { kind: "assistant", messageId: "long", text: "a long answer with the needle" };
  if (i === CODE) return { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
    tools: [{ name: "read", status: "done", toolUseId: "tool", displayOrder: 0, result: `${"line\n".repeat(200)}needle` }] };
  return { kind: "user", messageId: String(i), text: `needle ${i}` };
});
const noop = () => {};

function Find({ api, match, windowed, entries }: { api: AveApi; match?: number; windowed: boolean; entries: ChatEntry[] }) {
  const view = useTranscriptView({ tile: "main", scope: "main", lineage: "s" });
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const open = match !== undefined;
  // Like the app, a changed transcript publishes a new list even when the hit stays the same.
  const matches = useMemo(() => match === undefined || !entries.length ? [] : [match], [match, entries]);
  const query = open ? "needle" : "";
  const { scrollViewportRef } = useChatScroll({
    view, entries, currentSessionId: "s", chatEndRef, viewMode: null, hidden: false,
    searchOpen: open, searchQuery: query, searchMatches: matches, searchIdx: 0, windowed,
  });
  return <TooltipProvider><ContentSearchContext.Provider value={{ query }}>
    {open && <UnifiedSearchPanel api={api} open query={query} caseSensitive={false} entries={entries} conversationMatches={matches}
      currentConversationMatch={0} sessions={[]} starred={[]} onChangeQuery={noop} onToggleCase={noop} onToggleExtended={noop} onNextConversationMatch={noop}
      onPrevConversationMatch={noop} onJumpToConversationMatch={noop} onOpen={noop} onClose={noop} onLoadSession={noop}
      onOpenMemoryView={noop} onOpenRoutinesView={noop} />}
    <div><div ref={scrollViewportRef} data-testid="viewport"><div data-testid="content" role="log">
      <TranscriptRenderer view={view} entries={entries} currentSessionId="s" streaming={false} workGroupsForceOpen
        windowing={windowed ? { viewport: scrollViewportRef, hidden: false } : undefined}
        search={{ searchOpen: open, searchMatches: matches, searchMatchSet: new Set(matches), searchIdx: 0, searchHighlight: query }} />
    </div></div></div>
  </ContentSearchContext.Provider></TooltipProvider>;
}

let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
function flushFrames() {
  for (let i = 0; i < 5 && frames.size; i++) act(() => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(0);
  });
}

// jsdom has no layout. Stack the mounted entries between the spacers of the windowed transcript, below the room above them.
let barHeight = 0;
/** Set while smooth scrolls take their time; `arrive` ends the one on its way. Setting the offset cancels it, as in the browser. */
let slow = false;
let arrive: (() => void) | undefined;
const viewport = () => document.querySelector<HTMLElement>('[data-testid="viewport"]');
const room = () => parseFloat(document.querySelector<HTMLElement>('[data-testid="content"]')?.style.marginTop ?? "") || 0;
const heightOf = (index: number) => index === LONG_ANSWER || index === CODE ? TALL : ROW;
const spacer = (side: "start" | "end") => parseFloat(document.querySelector<HTMLElement>(`[data-window-${side}]`)?.style.height ?? "") || 0;
const mounted = () => [...document.querySelectorAll("[data-chat-entry-index]")].map(entry => Number(entry.getAttribute("data-chat-entry-index")));
const offsetOf = (index: number) => mounted().filter(i => i < index).reduce((sum, i) => sum + heightOf(i), spacer("start"));
const entryTop = (index: number) => VIEW.top + room() + offsetOf(index) - (viewport()?.scrollTop ?? 0);
function rectOf(node: Element): DOMRect {
  const view = viewport();
  if (node === view) return new DOMRect(0, VIEW.top, VIEW.width, VIEW.height);
  if (node.matches('[data-testid="unified-search-panel"]')) return new DOMRect(70, 12, 760, barHeight);
  if (view && node.matches("[data-window-end]")) return new DOMRect(0, entryTop(Infinity), VIEW.width, spacer("end"));
  const entry = node.closest("[data-chat-entry-index]");
  if (!view || !entry) return new DOMRect();
  const index = Number(entry.getAttribute("data-chat-entry-index"));
  const top = entryTop(index);
  return node.matches("mark") ? new DOMRect(400, top + (index === CODE ? 700 : 10), 60, 20) : new DOMRect(0, top, VIEW.width, heightOf(index));
}

const originals = ["getBoundingClientRect", "scrollIntoView"].map(name => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const);
const scrolls: unknown[] = [];
beforeEach(() => {
  frames = new Map(); nextFrame = 0; scrolls.length = 0; slow = false; arrive = undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this === viewport() ? VIEW.height : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this === viewport() ? Math.max(VIEW.height, room() + offsetOf(Infinity) + spacer("end")) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return rectOf(this).height; });
  Object.defineProperty(Element.prototype, "getBoundingClientRect", { configurable: true, writable: true, value(this: Element) { return rectOf(this); } });
  // The browser aligns within the scroll port that `scroll-padding` leaves.
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value(this: Element, options: ScrollIntoViewOptions) {
    const view = viewport();
    if (!view) return;
    scrolls.push(options);
    const align = () => {
      const inset = parseFloat(view.style.scrollPaddingTop) || 0;
      const { top, height } = rectOf(this);
      view.scrollTop += top - VIEW.top - inset - (options.block === "center" ? (VIEW.height - inset - height) / 2 : 0);
      view.dispatchEvent(new Event("scroll"));
    };
    if (slow && options.behavior === "smooth") arrive = align;
    else align();
  } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
    else Reflect.deleteProperty(Element.prototype, name);
  }
});

function mount(windowed: boolean, entries = ENTRIES) {
  const { api } = makeMockAveApi();
  let shown = entries;
  let current: number | undefined;
  const draw = () => <Find api={api as unknown as AveApi} match={current} windowed={windowed} entries={shown} />;
  const { rerender } = render(draw());
  flushFrames();
  const view = viewport();
  if (!view) throw new Error("Missing viewport");
  // The offset has the browser's limits: a hit in the first message can only move down when there is room above it.
  let offset = Math.max(0, view.scrollHeight - VIEW.height);
  Object.defineProperty(view, "scrollTop", { configurable: true,
    get: () => offset = Math.min(offset, view.scrollHeight - VIEW.height),
    set: (value: number) => { arrive = undefined; offset = Math.max(0, Math.min(value, view.scrollHeight - VIEW.height)); } });
  const update = () => { rerender(draw()); flushFrames(); };
  return { view,
    find: (match?: number) => { current = match; update(); },
    stream: (next: ChatEntry[]) => { shown = next; update(); } };
}

function hitTop(index: number) {
  const entry = document.querySelector(`[data-chat-entry-index="${index}"]`);
  if (!entry) throw new Error(`Entry ${index} is not mounted`);
  return rectOf(entry.querySelector("mark") ?? entry).top;
}
const barBottom = () => 12 + barHeight;
const resizeBar = (height: number) => { barHeight = height; act(() => { setContainerWidths({ canvasWidth: VIEW.width }); }); flushFrames(); };

describe.each([{ windowed: true }, { windowed: false }])("find bar over the transcript, windowed: $windowed", ({ windowed }) => {
  it("keeps every hit below the bar", () => {
    barHeight = 420;
    const { view, find } = mount(windowed);
    // The first message, next, previous, the last message, a long answer, and a hit inside a long code block. Find looks into
    // tool results only in the windowed transcript.
    for (const match of [0, 1, 0, 39, LONG_ANSWER, ...(windowed ? [CODE] : []), 2]) {
      find(match);
      expect(hitTop(match), `hit ${match}`).toBeGreaterThanOrEqual(barBottom());
      expect(hitTop(match), `hit ${match}`).toBeLessThan(VIEW.top + VIEW.height);
    }
    const reading = hitTop(2);
    find();
    expect(room()).toBe(0);
    expect(view.style.scrollPaddingTop).toBe("");
    expect(hitTop(2)).toBeLessThanOrEqual(reading);
  });

  it("makes room in a conversation too short to scroll", () => {
    barHeight = 420;
    const { find } = mount(windowed, ENTRIES.slice(0, 1));
    find(0);
    expect(hitTop(0)).toBeGreaterThanOrEqual(barBottom());
  });

  it("moves the hit below a bar that grows, until the reader scrolls away", () => {
    barHeight = 60;
    const { view, find } = mount(windowed);
    find(10);
    resizeBar(420);
    expect(hitTop(10)).toBeGreaterThanOrEqual(barBottom());
    fireEvent.wheel(view);
    act(() => { view.scrollTop += 300; fireEvent.scroll(view); });
    const reading = hitTop(10);
    resizeBar(440);
    expect(hitTop(10)).toBe(reading);
  });

  it("keeps the text in place when find closes at the end of the conversation", () => {
    barHeight = 420;
    const { view, find } = mount(windowed);
    find(39);
    act(() => { view.scrollTop = view.scrollHeight; fireEvent.scroll(view); });
    const reading = entryTop(39);
    find();
    expect(entryTop(39)).toBe(reading);
  });

  it("still reaches the hit when the bar shrinks during the scroll", () => {
    barHeight = 420;
    const { find } = mount(windowed);
    slow = true;
    find(10);
    resizeBar(200);
    arrive?.();
    expect(hitTop(10)).toBeGreaterThanOrEqual(barBottom());
    expect(hitTop(10)).toBeLessThan(VIEW.top + VIEW.height);
  });

  it("leaves the reader alone while an answer streams, once they have scrolled", () => {
    barHeight = 420;
    const { view, find, stream } = mount(windowed);
    const answer = (length: number): ChatEntry[] => [...ENTRIES, ...Array.from({ length }, (_, i): ChatEntry => ({ kind: "user", messageId: `new ${i}`, text: "more" }))];
    find(10);
    fireEvent.wheel(view);
    act(() => { view.scrollTop += 200; fireEvent.scroll(view); });
    const reading = hitTop(10);
    stream(answer(1));
    expect(hitTop(10)).toBe(reading);
    // At the end the reader follows the answer.
    fireEvent.wheel(view);
    act(() => { view.scrollTop = view.scrollHeight; fireEvent.scroll(view); });
    stream(answer(2));
    expect(view.scrollTop).toBe(view.scrollHeight - VIEW.height);
    // Stepping to another hit scrolls again.
    find(12);
    expect(hitTop(12)).toBeGreaterThanOrEqual(barBottom());
  });
});

it("scrolls without animation when the reader prefers reduced motion", () => {
  barHeight = 420;
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({
    matches: query.includes("reduce"), addEventListener: noop, removeEventListener: noop,
  }) as unknown as MediaQueryList);
  mount(false).find(5);
  expect(scrolls).toEqual([{ behavior: "auto", block: "center" }]);
});
