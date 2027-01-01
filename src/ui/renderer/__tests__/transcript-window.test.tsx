import { triggerIntersection } from "../../../../test/renderer/setup.js";
import { act, fireEvent, render, within } from "@testing-library/react";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { t } from "../../../i18n/runtime.js";
import { makeMockAveApi } from "../../../../test/renderer/mock-ave-api.js";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { type ChatEntry, upsertPermissionReview } from "../../../lib/chat-stream-state.js";
import { formatFileMentionReference } from "../../../shared/file-mention-reference.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import { BLOCK_UNITS, blockEnd, COPY_FILE_BYTES, type Transfer } from "../../../shared/transcript-blocks.js";
import { ContentSearchContext, ProgressiveContent } from "../components/ProgressiveContent.js";
import { ToolPayloadBlock } from "../components/ToolPayloadBlock.js";
import { TranscriptWithView as TranscriptRenderer } from "../../../__tests__/support/transcript-renderer.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";
import { locateStar } from "../hooks/use-starred.js";
import { contentMatch, searchBlockEnd, transcriptFinder } from "../state/transcript-find.js";
import { TranscriptHeights } from "../state/transcript-heights.js";
import { LocalTranscriptRange, locateTurn, RenderBudget, windowNavigation } from "../state/transcript-range.js";
import { transcriptMessages } from "../state/transcript-text.js";
import { childControl, TranscriptView } from "../state/transcript-view.js";
import { historyCursor, moveHistory, openHistory, type HistoryWindow } from "../state/history-window.js";
import { bindTranscriptSelection, hasTranscriptSelection, holdsSelection, selectedText, TranscriptSelection } from "../state/transcript-selection.js";
import { classifyTurnEntries } from "../utils/classify-turn-entries.js";

function makeTurn(start: number, entries: ChatEntry[], active = false): TranscriptTurn {
  const turn = { start, identity: String(start), messageKey: String(start), occurrence: 0, entries,
    classes: classifyTurnEntries(entries, active).entryClassMap, active, followsAnswer: false };
  return turn;
}

function retainedCopy(entry: ChatEntry, before?: (host: HTMLElement) => void) {
  const host = document.createElement("div");
  document.body.append(host);
  Object.defineProperty(host, "clientHeight", { value: 600 });
  const mounted = render(<TooltipProvider><TranscriptRenderer entries={[entry]} currentSessionId="s" streaming={false}
    onPreviewTarget={vi.fn()} windowing={{ viewport: { current: host }, hidden: false }} /></TooltipProvider>, { container: host });
  if (before) act(() => before(host));
  const turns = [makeTurn(0, [entry])];
  const selection = new TranscriptSelection();
  selection.anchor = selection.focus = { turn: 0, offset: 0 };
  const release = bindTranscriptSelection(host, () => turns, "s", undefined, vi.fn(), selection, vi.fn(), vi.fn(), () => ({ text: "", html: "" }));
  try {
    const end = selection.rows.get(0)?.text.length ?? 0;
    return selectedText(turns, selection.rows, selection.anchor, { turn: 0, offset: end });
  } finally {
    release?.();
    mounted.unmount();
    host.remove();
    vi.unstubAllGlobals();
  }
}

/** jsdom has no layout. Stacks the spacers and the mounted rows in a view of 640 by `width` pixels, and lets the rows stick as in the browser. */
function layOut(host: HTMLElement, rowHeight: (row: HTMLElement) => number, width = () => 700) {
  let top = 0;
  const rows = () => host.querySelector<HTMLElement>("[data-window-rows]");
  const height = (el: Element): number => el === rows() ? sum([...el.children])
    : !(el instanceof HTMLElement) || el.hidden ? 0 : el.style.height ? Number.parseFloat(el.style.height) : rowHeight(el);
  const sum = (els: Element[]) => els.reduce((total, el) => total + height(el), 0);
  const list = () => rows()?.parentElement ?? host;
  const total = () => sum([...list().children]);
  const before = (el: Element) => { let y = 0; for (let e = el.previousElementSibling; e; e = e.previousElementSibling) y += height(e); return y; };
  const shift = () => {
    const box = rows();
    if (!box) return 0;
    const start = before(box) - top;
    const end = start + height(box);
    const inset = (name: "top" | "bottom") => box.style[name].endsWith("px") ? Number.parseFloat(box.style[name]) : -Infinity;
    const down = Math.min(Math.max(0, inset("top") - start), total() - top - end);
    return down || -Math.min(Math.max(0, end - 640 + inset("bottom")), start + top);
  };
  Object.defineProperties(host, {
    clientHeight: { value: 640 }, clientWidth: { get: width }, scrollHeight: { get: total },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(y, total() - 640)); } },
  });
  const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this === host) return new DOMRect(0, 0, 700, 640);
    const box = rows();
    const inside = box?.contains(this);
    return new DOMRect(0, before(this) - top + (inside ? shift() + (this === box ? 0 : before(box as Element)) : 0), 700, height(this));
  });
  return { shift, restore: () => measure.mockRestore() };
}

describe("transcript window", () => {
  it("releases the redundant reverse buffer only after a full turn is available before the mounted edge", () => {
    const bytes = 256 * 1024;
    const page = (index: number) => ({ before: String(index), start: index * bytes, end: (index + 1) * bytes, bytes });
    const rows = (index: number) => Array.from({ length: 16 }, (_, offset): ChatEntry => ({
      kind: "user", text: `${index}:${offset}`,
    }));
    const allowance = 24 * 1024 * 1024;
    const read = (window: HistoryWindow | undefined) => {
      assert(window);
      return window;
    };
    let current = read(openHistory("s", page(48)));
    for (let index = 47; index >= 0; index--) {
      current = read(moveHistory(current, "earlier", page(index), rows(index), allowance, current.pages[0]?.entries.at(-1)));
    }
    for (let index = 3; index < 47; index++) {
      current = read(moveHistory(current, "later", page(index), rows(index), allowance, current.pages.at(-1)?.entries.at(-1)));
    }
    const edge = current.pages.at(-1)?.entries;
    assert(edge);
    const back = (row: ChatEntry) => read(moveHistory(current, "later", page(47), rows(47), allowance, row));
    expect(back(edge[0]).pages).toHaveLength(3);
    const live = back(edge[14]);
    expect(live.later).toBeUndefined();
    expect(live.pages.map(slice => slice.start)).toEqual([46 * bytes, 47 * bytes]);
    expect(live.pages[0].entries).toBe(edge);
    expect(historyCursor(live, "earlier")).toBe("46");
    const reverse = read(moveHistory(live, "earlier", page(45), rows(45), allowance));
    expect(reverse.pages[1].entries[14]).toBe(edge[14]);
    expect(reverse.pages[0].entries).toEqual(rows(45));
  });

  it("keeps a hidden viewport's retained selection protected until a new transcript binds", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const bind = (state: TranscriptSelection) => bindTranscriptSelection(root, () => [], "s", undefined,
      vi.fn(), state, vi.fn(), vi.fn(), () => ({ text: "", html: "" }));
    const selected = new TranscriptSelection();
    const release = bind(selected);
    selected.anchor = { turn: 0, offset: 1 };
    selected.focus = { turn: 0, offset: 2 };
    release?.();
    expect(hasTranscriptSelection(root)).toBe(true);
    const releaseNext = bind(new TranscriptSelection());
    try {
      expect(hasTranscriptSelection(root)).toBe(false);
    } finally {
      releaseNext?.();
      root.remove();
    }
  });

  it("retires replaced stream frames without evicting unchanged turns outside the viewport", () => {
    const cache = new WeakMap<TranscriptTurn, object>();
    const budget = new RenderBudget(cache);
    const original = makeTurn(0, []);
    let frame = makeTurn(1, [], true);
    cache.set(original, {});
    budget.retain(original, 0, 1);
    for (let i = 0; i < 150; i++) {
      const next = makeTurn(1, [], true);
      cache.set(next, {});
      budget.retain(next, 1, 2);
      budget.releaseReplaced([original, next]);
      expect(cache.has(frame)).toBe(false);
      frame = next;
    }
    expect(cache.has(original)).toBe(true);
    expect(cache.has(frame)).toBe(true);
    budget.releaseReplaced([original]);
    expect(cache.has(frame)).toBe(false);
    expect(cache.has(original)).toBe(true);
  });

  it("keeps fractional corrections across canvas boundaries and ignores hidden observations", () => {
    const tree = new TranscriptHeights();
    tree.resize(300000);
    tree.measure(0, 400.5);
    tree.measure(31, 70.25);
    tree.measure(32, 30000);
    expect(tree.measure(32, 0)).toBe(false);
    expect(tree.top(33)).toBe(33 * 300 + 100.5 - 229.75 + 29700);
    for (const index of [0, 1, 31, 32, 33, 125000, 299999]) {
      expect(tree.address(tree.top(index))).toBe(index);
      expect(tree.address(tree.top(index + 1) - 0.01)).toBe(index);
    }
    const y = tree.top(125000);
    const around = tree.range(y, 800, 0, 2);
    expect(around.base + around.before).toBe(tree.top(around.first));
    expect(around.base + around.before + (y - tree.top(around.first))).toBe(y);
    expect(around.end).toBeGreaterThan(125003);
    tree.resize(31);
    tree.resize(300000);
    expect(tree.top(33)).toBe(33 * 300 + 100.5);
  });

  it("mounts the painted margin at rest and extends only the moving edge without losing the anchor", () => {
    const tree = new TranscriptHeights();
    tree.resize(100);
    for (let i = 0; i < 100; i++) tree.measure(i, 100);
    const top = tree.top(40);
    for (const ahead of [300, 150]) {
      const idle = tree.range(top, 900, 0, 0, undefined, ahead);
      expect(tree.top(idle.first)).toBeLessThanOrEqual(top - ahead);
      expect(tree.top(idle.end)).toBeGreaterThanOrEqual(top + 900 + ahead);
      expect(idle.end - idle.first).toBeLessThanOrEqual(16);
      const up = tree.range(top, 900, 0, -2, undefined, ahead);
      const down = tree.range(top, 900, 0, 2, undefined, ahead);
      expect(up).toMatchObject({ first: 22, end: idle.end });
      expect(down).toMatchObject({ first: idle.first, end: 68 });
      expect(tree.range(top, 900, 0, 0, 27, ahead).first).toBe(27);
      expect(tree.range(top, 900, 0, 0, 72, ahead).end).toBe(73);
    }
  });

  it("keeps strict schedule ties and skips timestamps inside consumed work", () => {
    const turns = [
      makeTurn(0, [{ kind: "user", text: "start", createdAt: 100 }, { kind: "reasoning", text: "work" },
        { kind: "assistant", phase: "work", text: "hidden", createdAt: 500 }, { kind: "assistant", text: "done", createdAt: 200 }]),
      makeTurn(4, [{ kind: "user", text: "next", createdAt: 300 }]),
      makeTurn(5, [{ kind: "user", text: "later" }]),
    ];
    const records: ScheduleRunRecord[] = [90, 200, 300].map(recordedAt => ({
      recordedAt, kind: "schedule-run", id: String(recordedAt), title: "Digest",
      run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
    }));
    const range = new LocalTranscriptRange();
    range.update(turns, records, () => {});
    expect(range.firstRecord(1)).toBe(1);
    expect(range.firstRecord(2)).toBe(2);
    expect(locateStar(turns.flatMap(turn => turn.entries), 3)).toBe(4);
    expect(locateTurn(turns, 3)).toBe(0);
    expect(locateTurn(turns, 4)).toBe(1);
  });

  it("keeps measured heights through a page shift only between the same surviving rows", () => {
    const rows = Array.from({ length: 48 }, (_, i) => makeTurn(i, [{ kind: "user", text: String(i) }]));
    const heights = new TranscriptHeights();
    heights.resize(rows.length);
    for (let i = 0; i < rows.length; i++) heights.measure(i, 100 + i);
    const shifted = [...rows.slice(16), ...rows.slice(0, 16)].map((turn, start) => ({ ...turn, start }));
    shifted[1] = { ...shifted[1], entries: shifted[1].entries.slice() };
    shifted[3] = { ...shifted[3], identity: "different" };
    shifted[4] = { ...shifted[4], followsAnswer: true };
    heights.movePage(rows, shifted);
    for (const i of [0, 1, 3, 4, 31, 47]) expect(heights.has(i)).toBe(false);
    expect(heights.top(3) - heights.top(2)).toBe(118);
    expect(heights.top(33) - heights.top(32)).toBe(100);
    heights.movePage(shifted, rows);
    expect(heights.top(19) - heights.top(18)).toBe(118);
    expect(heights.top(1)).toBe(100);
  });

  it("reports a height as stale only where another turn takes the place", () => {
    const row = (id: string): ChatEntry => ({ kind: "user", text: id, messageId: id });
    const turn = (index: number, id: string, key = id) => ({ ...makeTurn(index, [row(id)]), identity: id, messageKey: key });
    const range = new LocalTranscriptRange();
    const replaced = (turns: TranscriptTurn[]) => {
      const indices: number[] = [];
      range.update(turns, undefined, index => indices.push(index));
      return indices;
    };
    expect(replaced([turn(0, "a"), turn(1, "b")])).toEqual([0, 1]);
    // The last turn grew, or its answer was regenerated.
    expect(replaced([turn(0, "a"), turn(1, "b")])).toEqual([]);
    // Older history arrived above.
    expect(replaced([turn(0, "z"), turn(1, "a"), turn(2, "b")])).toEqual([0, 1, 2]);
    // The conversation was cut back.
    expect(replaced([turn(0, "z")])).toEqual([1, 2]);
    // Another conversation whose message keys start over.
    expect(replaced([turn(0, "other", "z")])).toEqual([0]);
  });

  it("withholds ambiguous trigger cohorts until their original key context is unique again", () => {
    const trigger: ChatEntry = { kind: "imported_trigger", sessionId: "same", source: "overlay:notes",
      prompt: "note", summary: "from notes", toolCallCount: 0, importedAt: "2026-05-20T00:00:00.000Z" };
    const turns = [makeTurn(0, [trigger]), makeTurn(1, [{ ...trigger, messageId: "second" }])];
    const snapshot = new LocalTranscriptRange();
    snapshot.update(turns, undefined, () => {});
    expect(snapshot.supported).toBe(false);
    snapshot.update(turns.slice(1), undefined, () => {});
    expect(snapshot.supported).toBe(true);
  });

  it("searches masked results once per entry and keeps the active header out of navigation", () => {
    const turn = makeTurn(90, [{ kind: "user", text: "Q" },
      { kind: "reasoning", text: "Needle" }, { kind: "assistant", text: "needle", phase: "status" },
      { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
        tools: [0, 1].map(displayOrder => ({ name: "read", status: "done", toolUseId: String(displayOrder), displayOrder, result: "Needle [masked]" })) },
    ], true);
    expect(transcriptFinder("needle", false, "tools", true)(turn)).toEqual([93]);
    expect(transcriptFinder("needle", true, "full", true)(turn)).toEqual([]);
    expect(transcriptFinder("needle", false, "full", false)(turn)).toEqual([]);
    expect(transcriptFinder("needle", false, "tools", true)(makeTurn(90, turn.entries))).toEqual([91, 92, 93]);
  });

  it("ranks visible results without ranking compacted stub bookkeeping", () => {
    const turn = makeTurn(0, [
      { kind: "tool_group", groupId: "stub", groupIds: ["stub"], status: "done",
        tools: [{ name: "read", status: "done", toolUseId: "stub", displayOrder: 0,
          result: "[tool_result truncated by host: originalBytes=1234]" }] },
      { kind: "tool_group", groupId: "plain", groupIds: ["plain"], status: "done",
        tools: [{ name: "read", status: "done", toolUseId: "plain", displayOrder: 0,
          result: "The response includes originalBytes metadata." }] },
    ]);
    expect(transcriptFinder("originalBytes", true, "full", true)(turn)).toEqual([1]);
  });

  it("copies a reverse selection across evictions without bisecting emoji or crossing revisions", () => {
    const turns = ["하나😀", "둘\n[masked]", "셋👍"].map((text, i) => makeTurn(i, [{ kind: "user", text }]));
    const rows = new Map(turns.map((revision, index) => [index, { revision, text: ["하나😀", "둘\n[masked]", "셋👍"][index] }]));
    const from = { turn: 2, offset: 3 };
    const to = { turn: 0, offset: 2 };
    expect(selectedText(turns, rows, from, to)).toBe("😀\n둘\n[masked]\n셋👍");
    expect(selectedText([...turns].reverse(), rows, from, to)).toBeUndefined();
    rows.delete(1);
    expect(selectedText(turns, rows, from, to)).toBeUndefined();
  });

  it("copies the whole sent message from a selection across a pasted text, open or closed", () => {
    const text = `Why does it fail?\n----- Pasted text #1 (3000 lines) -----\n${Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")}\n----- end Pasted text #1 -----\n`;
    const entry: ChatEntry = { kind: "user", messageId: "u", text };
    expect(retainedCopy(entry)).toBe(text);
    expect(retainedCopy(entry, host => within(host).getByRole("button", { name: /3000/ }).click())).toBe(text);
  });

  it("copies the file mentioned in a prompt but not the message controls", () => {
    const mention = formatFileMentionReference(1, { path: "src/pay.ts", startLine: 3, endLine: 9, turnId: "turn" });
    expect(retainedCopy({ kind: "user", messageId: "u", text: `Fix the bug in ${mention} please ${"x".repeat(BLOCK_UNITS)}` }))
      .toMatch(/^Fix the bug in src\/pay\.ts:3-9 please x+$/);
  });

  it("keeps a long tool result in its scrolling code block and brings a late match into view", () => {
      const text = `${"col1   col2\n".repeat(4000)}Needle`;
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-transcript-hit") ? 900 : 0, 700, 20);
    });
    const draw = (query: string) => <TooltipProvider><div role="log">
      <ContentSearchContext.Provider value={{ query }}>
        <ToolPayloadBlock value={text} result isError />
      </ContentSearchContext.Provider></div></TooltipProvider>;
    const mounted = render(draw(""));
    try {
      const box = mounted.container.querySelector("[data-radix-scroll-area-viewport]");
      const code = box?.querySelector("pre.font-mono.ave-mark-destructive");
      expect(code?.textContent).toContain(text.slice(0, blockEnd(text, 0)));
      mounted.rerender(draw("needle"));
      expect(box?.querySelector("[data-transcript-hit]")?.textContent).toBe("Needle");
      expect(box?.scrollTop).toBe(900);
    } finally {
      mounted.unmount();
      rects.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("continues a long tool result by one block each time its end comes near, until it is complete", () => {
      const text = "col1   col2\n".repeat(BLOCK_UNITS / 4);
    const ends = [blockEnd(text, 0)];
    while (ends[ends.length - 1] < text.length) ends.push(blockEnd(text, ends[ends.length - 1]));
    const mounted = render(<TooltipProvider><ToolPayloadBlock value={text} result /></TooltipProvider>);
    try {
      const box = mounted.container.querySelector("[data-radix-scroll-area-viewport]");
      const code = mounted.getByTestId("tool-payload");
      expect(ends.length).toBeGreaterThan(2);
      for (const end of ends) {
        expect(code.textContent?.length).toBe(end);
        const more = code.querySelector("[data-transcript-more]");
        expect(Boolean(more)).toBe(end < text.length);
        if (more) act(() => { expect(triggerIntersection(more, true, box)).toBe(1); });
      }
      expect(code.textContent).toBe(text);
    } finally {
      mounted.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("renders an answer and its reasoning over one block in full, the answer as Markdown", () => {
      const long = "word ".repeat(BLOCK_UNITS / 5 + 100);
    const host = document.createElement("div");
    document.body.append(host);
    const mounted = render(<TooltipProvider><TranscriptRenderer currentSessionId="s" streaming={false}
      windowing={{ viewport: { current: host }, hidden: false }} workGroupsForceOpen entries={[
        { kind: "user", text: "write a report", messageId: "u" },
        { kind: "reasoning", text: `${long}last thought` },
        { kind: "assistant", text: `${long}\n\n**last words**` },
      ]} /></TooltipProvider>, { container: host });
    try {
      act(() => host.querySelector<HTMLButtonElement>('[data-chat-entry-index="1"] button')?.click());
      expect(host.querySelector('[data-chat-entry-index="1"]')?.textContent).toContain("last thought");
      expect(host.querySelector('[data-chat-entry-index="2"] strong')?.textContent).toBe("last words");
    } finally {
      mounted.unmount();
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("copies table cells, empty ones included, as tab-separated rows", () => {
    expect(retainedCopy({ kind: "assistant", messageId: "a", text: "Costs\n\n| a | b | c |\n| - | - | - |\n| 1 | | 3 |\n| | 5 | |\n\nDone" }))
      .toContain("Costs\n\na\tb\tc\n1\t\t3\n\t5\t\n\nDone");
  });

  it("shows a long result up to a case-sensitive match across a block edge and reads on from there", () => {
    const text = `needle${"a".repeat(BLOCK_UNITS - 8)}Needle😀${"b".repeat(BLOCK_UNITS * 2)}`;
    const draw = (query: string) => (
      <ContentSearchContext.Provider value={{ query, sensitive: true }}>
        <ProgressiveContent text={text} searchable />
      </ContentSearchContext.Provider>
    );
    const result = render(draw(""));
    const shown = () => result.container.textContent;
    expect(shown()).toBe(text.slice(0, BLOCK_UNITS));
    result.rerender(draw("Needle"));
    expect(Array.from(result.container.querySelectorAll("[data-transcript-hit]"), hit => hit.textContent).join("")).toBe("Needle");
    const second = blockEnd(text, BLOCK_UNITS);
    expect(shown()).toBe(text.slice(0, second));
    result.rerender(draw(""));
    expect(shown()).toBe(text.slice(0, second));
    const more = result.container.querySelector("[data-transcript-more]");
    if (!more) throw new Error("Missing continuation");
    act(() => { triggerIntersection(more, true, null); });
    expect(shown()).toBe(text.slice(0, blockEnd(text, second)));
    result.unmount();
  });

  it("restores the shown part of a tool result after eviction and starts a new result at the first block", () => {
      const host = document.createElement("div");
    document.body.append(host);
    const prompts: ChatEntry[] = Array.from({ length: 160 }, (_, i) => ({ kind: "user", messageId: String(i), text: String(i) }));
    const withResult = (result: string): ChatEntry[] => [...prompts, {
      kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: [{ name: "read", status: "done", toolUseId: "tool", displayOrder: 0, result }],
    }, { kind: "assistant", text: "done" }];
    const windowing = { viewport: { current: host }, hidden: false };
    const draw = (items: ChatEntry[]) => <TooltipProvider><TranscriptRenderer entries={items}
      currentSessionId="s" streaming={false} windowing={windowing} workGroupsForceOpen /></TooltipProvider>;
    const mounted = render(draw(withResult(`${"x".repeat(BLOCK_UNITS)}끝`)), { container: host });
    try {
      const body = within(host);
      const open = () => act(() => body.getByTestId("tool-row-header").click());
      const shown = () => body.getByTestId("tool-payload").textContent;
      open();
      expect(shown()).toBe("x".repeat(BLOCK_UNITS));
      const more = host.querySelector("[data-transcript-more]");
      if (!more) throw new Error("Missing continuation");
      act(() => { triggerIntersection(more); });
      expect(shown()).toBe(`${"x".repeat(BLOCK_UNITS)}끝`);
      act(() => windowNavigation(host)?.around(5));
      expect(body.queryByTestId("tool-payload")).toBeNull();
      act(() => windowNavigation(host)?.latest());
      expect(shown()).toContain("끝");
      mounted.rerender(draw(withResult(`${"y".repeat(BLOCK_UNITS)}끝`)));
      if (!body.queryByTestId("tool-payload")) open();
      expect(shown()).toBe("y".repeat(BLOCK_UNITS));
    } finally {
      mounted.unmount();
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("copies the whole tool result from a selection across its shown part, also after it grew and left the page", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
    const text = `${"word ".repeat(BLOCK_UNITS / 2)}끝`;
    const host = document.createElement("div");
    document.body.append(host);
    Object.defineProperty(host, "clientHeight", { value: 200 });
    // Enough turns for rows to leave the page.
    const turns = Array.from({ length: 31 }, (_, i) => makeTurn(i, [{ kind: "user", text: "turn" }]));
    const mounted = render(<TooltipProvider><span data-window-turn="0" /><p>before</p>
      <ToolPayloadBlock value={text} result /><p>after</p></TooltipProvider>, { container: host });
    const selection = new TranscriptSelection();
    const release = bindTranscriptSelection(host, () => turns, "s", undefined, vi.fn(), selection, vi.fn(), vi.fn(), () => ({ text: "", html: "" }));
    try {
      const first = mounted.getByText("before").firstChild;
      const last = mounted.getByText("after").firstChild;
      if (!first || !last) throw new Error("Missing text");
      const shown = host.textContent;
      expect(shown?.length).toBeLessThan(text.length);
      document.getSelection()?.setBaseAndExtent(first, 3, last, 2);
      document.dispatchEvent(new Event("selectionchange"));
      let copied: string | undefined;
      document.addEventListener("copy", () => { copied = document.getSelection()?.toString(); }, { once: true });
      fireEvent.copy(host);
      // The test page also counts the scroll area's style sheet as text.
      expect(copied?.replace(host.querySelector("style")?.textContent ?? "", "")).toBe(`ore${text}af`);
      vi.runAllTimers();
      expect(host.textContent).toBe(shown);
      const logical = () => selection.anchor && selection.focus
        && selectedText(turns, selection.rows, selection.anchor, selection.focus);
      expect(logical()).toBe(`ore\n${text}\naf`);
      const more = host.querySelector("[data-transcript-more]");
      if (!more) throw new Error("Missing continuation");
      await act(async () => { triggerIntersection(more, true, more.closest("[data-radix-scroll-area-viewport]")); });
      expect(host.textContent?.length).toBeGreaterThan(shown?.length ?? 0);
      release?.();
      expect(logical()).toBe(`ore\n${text}\naf`);
    } finally {
      release?.();
      document.getSelection()?.removeAllRanges();
      mounted.unmount();
      host.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps a reverse selection at inline boundaries without retaining unrelated scrollback", () => {
    const host = document.createElement("div");
    document.body.append(host);
    Object.defineProperty(host, "clientHeight", { value: 200 });
    const turns = Array.from({ length: 50 }, (_, i) => makeTurn(i, [{ kind: "user", text: "한😀끝" }]));
    const display = (i: number) => {
      const marker = document.createElement("span");
      marker.dataset.windowTurn = String(i);
      const body = document.createElement("div");
      const first = document.createElement("b");
      const last = document.createElement("em");
      first.textContent = "한";
      last.textContent = "끝";
      body.append(first, "😀", last);
      host.replaceChildren(marker, body);
      return body;
    };
    const row = display(0);
    const state = new TranscriptSelection();
    const release = bindTranscriptSelection(host, () => turns, "s", undefined, vi.fn(), state, display, vi.fn(), () => ({ text: "", html: "" }));
    try {
      document.getSelection()?.setBaseAndExtent(row, 3, row, 1);
      document.dispatchEvent(new Event("selectionchange"));
      document.dispatchEvent(new Event("pointerup"));
      for (let i = 1; i < turns.length; i++) {
        display(i);
        state.onLayout?.();
      }
      expect([...state.rows.keys()]).toEqual([0]);
      expect(state.anchor && state.focus && selectedText(turns, state.rows, state.anchor, state.focus)).toBe("😀끝");
    } finally {
      release?.();
      document.getSelection()?.removeAllRanges();
      host.remove();
    }
  });

  it("tracks original scalar boundaries and yields between turns with large results", () => {
    const source = "İNeedle😀";
    const hit = contentMatch(source, "needle");
    expect(hit && source.slice(hit.start, hit.end)).toBe("Needle");
    expect(contentMatch(source, "needle", true)).toBeUndefined();
    const group: ChatEntry = { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: [{ name: "read", displayOrder: 0, status: "done", toolUseId: "id", result: "x".repeat(1024 * 1024) }] };
    const turns = [makeTurn(0, [group]), makeTurn(1, [{ kind: "user", text: "next" }])];
    expect(searchBlockEnd(turns, 0, true)).toBe(1);
    expect(searchBlockEnd(turns, 1, true)).toBe(2);
    expect(searchBlockEnd(turns, 0, false)).toBe(2);
  });

  it("continues keyboard selection through an unmounted edge and respects composition", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    Object.defineProperty(root, "clientHeight", { value: 200 });
    const rows = ["처음", "😀끝"].map((text, i) => makeTurn(i, [{ kind: "user", text }]));
    const display = (i: number) => {
      const marker = document.createElement("span");
      marker.dataset.windowTurn = String(i);
      const body = document.createElement("div");
      body.textContent = i ? "😀끝" : "처음";
      root.replaceChildren(marker, body);
    };
    display(0);
    const selection = new TranscriptSelection();
    selection.anchor = { turn: 0, offset: 0 };
    selection.focus = { turn: 0, offset: 2 };
    selection.dragging = true;
    expect(selection.limit(100, 2000, 200)).toBe(200);
    selection.dragging = false;
    const release = bindTranscriptSelection(root, () => rows, "s", undefined, vi.fn(), selection, display, vi.fn(), () => ({ text: "", html: "" }));
    const right = (isComposing: boolean) => document.dispatchEvent(new KeyboardEvent("keydown",
      { key: "ArrowRight", shiftKey: true, isComposing, cancelable: true }));
    try {
      right(true);
      expect(selection.focus).toEqual({ turn: 0, offset: 2 });
      right(false);
      await Promise.resolve();
      right(false);
      expect(selection.focus).toEqual({ turn: 1, offset: 2 });
      expect(selectedText(rows, selection.rows, selection.anchor, selection.focus)).toBe("처음\n😀");
      const button = document.createElement("button");
      const field = document.createElement("textarea");
      document.body.append(button, field);
      for (const key of ["ArrowRight", "ArrowDown", "Home", "End"]) document.dispatchEvent(new KeyboardEvent("keydown", { key }));
      button.focus();
      expect(holdsSelection()).toBe(true);
      expect(hasTranscriptSelection(root)).toBe(true);
      expect(hasTranscriptSelection(field)).toBe(false);
      field.focus();
      expect(holdsSelection()).toBe(false);
      expect(hasTranscriptSelection(root)).toBe(false);
      button.remove();
      field.remove();
    } finally {
      release?.();
      root.remove();
    }
  });

  it("copies a drag in an answer being written from its text at the last step of the drag", () => {
    const host = document.createElement("div");
    document.body.append(host);
    Object.defineProperty(host, "clientHeight", { value: 200 });
    const turns = Array.from({ length: 31 }, (_, i) => makeTurn(i, [{ kind: "user", text: String(i) }], i === 30));
    const marker = document.createElement("span");
    marker.dataset.windowTurn = "30";
    const step = document.createElement("p");
    const answer = document.createElement("p");
    step.textContent = "9s";
    answer.textContent = "One two";
    host.append(marker, step, answer);
    const state = new TranscriptSelection();
    const release = bindTranscriptSelection(host, () => turns, "s", undefined, vi.fn(), state, vi.fn(), vi.fn(), () => ({ text: "", html: "" }));
    const drag = (end: number) => {
      document.getSelection()?.setBaseAndExtent(answer.firstChild as Text, 0, answer.firstChild as Text, end);
      document.dispatchEvent(new Event("selectionchange"));
      return state.anchor && state.focus && selectedText(turns, state.rows, state.anchor, state.focus);
    };
    try {
      expect(drag(3)).toBe("One");
      step.textContent = "10s";
      answer.textContent = "One two three";
      expect(drag(13)).toBe("One two three");
    } finally {
      document.getSelection()?.removeAllRanges();
      release?.();
      host.remove();
    }
  });

  it("copies what was selected of an answer that has grown since, and nothing of a finished one that changed", () => {
    const part = { kind: "assistant", text: "First words", streaming: true } as const;
    const before = makeTurn(0, [{ kind: "user", text: "Q" }, part], true);
    const grown = makeTurn(0, [{ kind: "user", text: "Q" }, { ...part, text: "First words and more" }], true);
    const copy = (revision: TranscriptTurn, now: TranscriptTurn) =>
      selectedText([now], new Map([[0, { revision, text: "First words", changed: true }]]), { turn: 0, offset: 0 }, { turn: 0, offset: 5 });
    expect(copy(before, grown)).toBe("First");
    expect(copy({ ...before, active: false }, { ...grown, active: false })).toBeUndefined();
  });

  it("takes the text of a whole conversation from what the page shows of it", () => {
    const work: ChatEntry[] = [{ kind: "user", text: "Question" }, { kind: "reasoning", text: "hidden thought" },
      { kind: "assistant", text: "step", phase: "work" },
      { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done", tools: [{ toolUseId: "t", name: "read_file", displayOrder: 0, status: "done", result: "folded" }] },
      { kind: "assistant", text: "**Answer**", phase: "final" }, { kind: "system", text: "notice" }];
    const live: ChatEntry[] = [{ kind: "user", text: "Next" }, { kind: "assistant", text: "so far", streaming: true }];
    const failed: ChatEntry[] = [{ kind: "user", text: "Again" }, { kind: "assistant", text: "raw failure", systemNotice: "stream-error" }];
    const turns = [makeTurn(0, work), makeTurn(6, failed), makeTurn(8, live, true)];
    const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "s" });
    const text = (level: "full" | "tools") => transcriptMessages(turns, level, view).map(({ text }) => text).join("\n\n");
    expect(text("full")).toBe("Question\n\n**Answer**\n\nAgain\n\nNext\n\nso far");
    // This level does not show an answer that may still turn out to be a step.
    expect(text("tools")).toBe("Question\n\n**Answer**\n\nAgain\n\nNext");
    view.toggle(childControl(view, turns[2].identity, "work", 1, undefined, "Next"), true);
    expect(text("full")).toBe("Question\n\n**Answer**\n\nAgain\n\nNext");
  });

  it("uses complete scalar and line boundaries in both views", () => {
    const value = `${"x".repeat(BLOCK_UNITS - 1)}😀\r\n한글`;
    const end = blockEnd(value, 0);
    expect(value.slice(end)).toBe("😀\r\n한글");
    expect(blockEnd(value, end)).toBe(value.length);
  });

  it("captures each committed drag range before the next correction and rejects changed display text", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    Object.defineProperty(host, "clientHeight", { value: 200 });
    const turns = ["첫째", "둘째😀", "셋째"].map((text, i) => makeTurn(i, [{ kind: "user", text }]));
    const selection = new TranscriptSelection();
    selection.anchor = { turn: 0, offset: 0 };
    selection.focus = { turn: 0, offset: 2 };
    selection.dragging = true;
    const show = (i: number) => {
      const marker = document.createElement("span");
      marker.dataset.windowTurn = String(i);
      const body = document.createElement("div");
      const entry = turns[i].entries[0];
      if (entry.kind === "user") body.textContent = entry.text;
      host.replaceChildren(marker, body);
      selection.onLayout?.();
      return body;
    };
    show(0);
    const release = bindTranscriptSelection(host, () => turns, "s", undefined, vi.fn(), selection, show, vi.fn(), () => ({ text: "", html: "" }));
    try {
      let top = 0;
      for (let i = 0; i < 8; i++) top = selection.limit(top, 1200, 200);
      expect(top).toBe(100);
      show(1);
      expect(selection.limit(top, 1200, 200)).toBe(200);
      const last = show(2);
      selection.focus = { turn: 2, offset: 2 };
      expect(selectedText(turns, selection.rows, selection.anchor, selection.focus)).toBe("첫째\n둘째😀\n셋째");
      if (last.firstChild) last.firstChild.nodeValue = "changed";
      await Promise.resolve();
      expect(selectedText(turns, selection.rows, selection.anchor, selection.focus)).toBeUndefined();
    } finally {
      release?.();
      host.remove();
    }
  });

  it("preserves the mounted work rows and focus when a page shifts the turn", () => {
    const tool: ChatEntry = { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: [{ toolUseId: "t", displayOrder: 0, status: "done", name: "read_file", result: "ok" }] };
    const turn: ChatEntry[] = [{ kind: "user", text: "current", messageId: "m" }, tool, { kind: "assistant", text: "done" }];
    const host = document.createElement("div");
    document.body.append(host);
    const windowing = { viewport: { current: host }, hidden: false, paged: true };
    const draw = (entries: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s"
      entries={entries} streaming={false} windowing={windowing} workGroupsForceOpen /></TooltipProvider>;
    const mounted = render(draw(turn), { container: host });
    const group = mounted.getByTestId("work-group");
    const button = group.querySelector("button");
    const step = group.querySelector("[data-chat-entry-index]");
    if (!button || !step) throw new Error("Missing transcript controls");
    expect(step.getAttribute("data-chat-entry-index")).toBe("1");
    button.focus();
    for (let n = 1; n <= 48; n++) {
      const earlier: ChatEntry[] = n % 2 ? [{ kind: "user", text: "older", messageId: "old" }] : [];
      mounted.rerender(draw([...earlier, ...turn]));
      expect(mounted.getByTestId("work-group") === group).toBe(true);
      expect(document.activeElement === button).toBe(true);
      expect(group.querySelector("[data-chat-entry-index]") === step).toBe(true);
      expect(step.getAttribute("data-chat-entry-index")).toBe(String(1 + earlier.length));
    }
    mounted.unmount();
    host.remove();
  });

  it("does not index every offscreen call for a timeline without reviews or refusals", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const windowing = { viewport: { current: host }, hidden: false };
    let reads = 0;
    const old: ChatEntry = { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: Array.from({ length: 256 }, (_, i) => ({
        get toolUseId() { reads++; return String(i); },
        displayOrder: i, status: "done" as const, name: "read_file", result: "ok",
      })) };
    const entries: ChatEntry[] = [
      { kind: "user", text: "archive", createdAt: 1 }, old,
      ...Array.from({ length: 100 }, (_, i) => ({ kind: "user" as const, text: String(i) })),
    ];
    const mounted = render(<TooltipProvider><TranscriptRenderer currentSessionId="s"
      entries={entries} streaming={false} windowing={windowing} /></TooltipProvider>, { container: host });
    try {
      expect(reads).toBe(0);
    } finally {
      mounted.unmount();
      host.remove();
    }
  });

  it("pairs earlier, late and repeated verdicts with an offscreen tool and restores a no-start card", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const windowing = { viewport: { current: host }, hidden: false };
    const review: ChatEntry = { kind: "permission_review", toolUseId: "same", groupId: "g",
      status: "reviewing", toolName: "read", displayOrder: 0 };
    const tool: ChatEntry = { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: [{ toolUseId: "same", displayOrder: 0, status: "done", name: "read", result: "ok" }] };
    const middle: ChatEntry[] = Array.from({ length: 100 }, (_, i) => ({ kind: "user", text: String(i) }));
    const draw = (entries: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s"
      entries={entries} streaming={false} windowing={windowing} workGroupsForceOpen /></TooltipProvider>;
    const first = [middle[0], review, ...middle];
    const mounted = render(draw([...first, tool]), { container: host });
    const verdicts = () => [...host.querySelectorAll<HTMLElement>('[data-testid="permission-review-status-card"]')]
      .map(node => [node.dataset.variant, node.dataset.status]);
    expect(verdicts()).toEqual([["attached", "reviewing"]]);
    mounted.rerender(draw(upsertPermissionReview([...first, tool], { ...review, status: "auto_approved" })));
    expect(verdicts()).toEqual([["attached", "auto_approved"]]);
    act(() => windowNavigation(host)?.around(1));
    expect(verdicts()).toEqual([]);
    mounted.rerender(draw(first));
    expect(verdicts()).toEqual([["standalone", "reviewing"]]);
    mounted.unmount();
    host.remove();
  });

  it("retains an expanded step through eviction and retires it on an offscreen replacement", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const entries: ChatEntry[] = Array.from({ length: 160 }, (_, i) => ({ kind: "user", text: String(i) }));
    entries.push({ kind: "reasoning", text: "original thought" }, { kind: "assistant", text: "done" });
    const windowing = { viewport: { current: host }, hidden: false };
    const draw = (items: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s"
      entries={items} streaming={false} windowing={windowing} workGroupsForceOpen /></TooltipProvider>;
    const mounted = render(draw(entries), { container: host });
    const step = () => host.querySelector<HTMLButtonElement>('[data-chat-entry-index="160"] button');
    try {
      act(() => step()?.click());
      act(() => windowNavigation(host)?.around(3));
      expect(host.querySelector('[data-chat-entry-index="3"]')).toBeTruthy();
      act(() => windowNavigation(host)?.latest());
      expect(step()?.getAttribute("aria-expanded")).toBe("true");
      act(() => windowNavigation(host)?.around(3));
      const edited = entries.slice();
      edited[160] = { kind: "reasoning", text: "replaced thought" };
      mounted.rerender(draw(edited));
      mounted.rerender(draw(entries));
      act(() => windowNavigation(host)?.latest());
      expect(step()?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      mounted.unmount();
      host.remove();
    }
  });

  it("keeps an opened pasted text open while its message is away and the conversation grows", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const entries: ChatEntry[] = Array.from({ length: 160 }, (_, i) => ({ kind: "user", text: String(i), messageId: String(i) }));
    entries[3] = { kind: "user", messageId: "3", text: "See\n\n----- Pasted text #1 (1 lines) -----\npasted words\n----- end Pasted text #1 -----" };
    const draw = (items: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s" entries={items}
      streaming={false} windowing={{ viewport: { current: host }, hidden: false }} /></TooltipProvider>;
    const mounted = render(draw(entries), { container: host });
    try {
      act(() => windowNavigation(host)?.around(3));
      act(() => within(host).getByTestId("sent-paste-card").querySelector("button")?.click());
      expect(host.textContent).toContain("pasted words");
      act(() => windowNavigation(host)?.latest());
      expect(within(host).queryByTestId("sent-paste-card")).toBeNull();
      mounted.rerender(draw([...entries, { kind: "assistant", text: "next", messageId: "next" }]));
      act(() => windowNavigation(host)?.around(3));
      expect(host.textContent).toContain("pasted words");
    } finally {
      mounted.unmount();
      host.remove();
    }
  });

  it("keeps an opened compaction summary and a closed diff while their rows are away and the conversation grows", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const entries: ChatEntry[] = Array.from({ length: 160 }, (_, i) => ({ kind: "user", text: String(i), messageId: String(i) }));
    entries.splice(4, 0, { kind: "checkpoint", removedMessages: 3, freedTokens: 10, summary: "what was said" },
      { kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done", tools: [{ name: "edit_file", displayOrder: 0, status: "done",
        toolUseId: "edit", input: { path: "a.ts", oldText: "one", newText: "two" }, result: "ok" }] });
    const draw = (items: ChatEntry[]) => <TooltipProvider><TranscriptRenderer currentSessionId="s" entries={items}
      streaming={false} windowing={{ viewport: { current: host }, hidden: false }} workGroupsForceOpen /></TooltipProvider>;
    const mounted = render(draw(entries), { container: host });
    const summary = () => within(host).queryByTestId<HTMLDetailsElement>("summary-toast");
    const diff = () => within(host).getByTestId("file-edit-diff").querySelector("button");
    try {
      act(() => windowNavigation(host)?.around(3));
      await act(async () => {
        summary()?.querySelector("summary")?.click();
        diff()?.click();
        await new Promise(done => setTimeout(done)); // The details element reports its change in a later task.
      });
      expect(summary()?.open).toBe(true);
      expect(diff()?.getAttribute("aria-expanded")).toBe("false");
      act(() => windowNavigation(host)?.latest());
      expect(summary()).toBeNull();
      mounted.rerender(draw([...entries, { kind: "assistant", text: "next", messageId: "next" }]));
      act(() => windowNavigation(host)?.around(3));
      expect(summary()?.open).toBe(true);
      expect(diff()?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      mounted.unmount();
      host.remove();
    }
  });

  it.each([
    { size: 1, evicted: false },
    { size: 1024 * 1024, evicted: true },
  ])("restores expanded captures of $size characters after their turn leaves the window", async ({ size, evicted }) => {
    const host = document.createElement("div");
    document.body.append(host);
    const { api } = makeMockAveApi();
    const fetchResult = vi.fn(async (_sessionId: string, toolUseId: string) => ({
      content: `captured ${toolUseId}\n${"x".repeat(size)}`, lineCount: 2,
    }));
    api.chatGetVerbatimToolResult = fetchResult;
    vi.stubGlobal("aveApi", api);
      const entries: ChatEntry[] = Array.from({ length: 160 }, (_, i) => ({ kind: "user", text: String(i) }));
    entries.push({
      kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
      tools: ["first", "second"].map((toolUseId, displayOrder) => ({
        name: "read", status: "done", toolUseId, displayOrder,
        result: "[tool_result stripped: tool=read, origLen=1200]",
      })),
    }, { kind: "assistant", text: "done" });
    const mounted = render(<TooltipProvider><TranscriptRenderer currentSessionId="s" entries={entries}
      streaming={false} windowing={{ viewport: { current: host }, hidden: false }} workGroupsForceOpen /></TooltipProvider>,
    { container: host });
    try {
      const body = within(host);
      const expand = t("compactedToolResult.expandButton");
      const collapse = t("compactedToolResult.collapseButton");
      const tool = (index: number) => {
        const row = body.getAllByTestId("tool-row-header")[index]?.parentElement;
        if (!row) throw new Error(`Missing tool row ${index}`);
        return within(row);
      };
      act(() => body.getByText(t("toolGroupCard.toolsResult")).click());
      act(() => {
        for (const row of body.getAllByTestId("tool-row-header")) row.click();
      });
      await act(async () => { tool(0).getByText(expand).click(); });
      expect(tool(0).getByText(/^captured first\b/)).toBeTruthy();
      await act(async () => { tool(1).getByText(expand).click(); });
      expect(tool(0).getByText(evicted ? expand : collapse)).toBeTruthy();
      expect(tool(1).getByText(collapse)).toBeTruthy();
      expect(Boolean(tool(0).queryByText(/^captured first\b/))).toBe(!evicted);
      expect(tool(1).getByText(/^captured second\b/)).toBeTruthy();
      act(() => windowNavigation(host)?.around(3));
      expect(body.queryByText(collapse)).toBeNull();
      act(() => windowNavigation(host)?.latest());
      expect(tool(0).getByText(evicted ? expand : collapse)).toBeTruthy();
      expect(tool(1).getByText(/^captured second\b/)).toBeTruthy();
      expect(fetchResult).toHaveBeenCalledTimes(2);
      if (!evicted) act(() => tool(0).getByText(collapse).click());
      await act(async () => { tool(0).getByText(expand).click(); });
      expect(tool(0).getByText(/^captured first\b/)).toBeTruthy();
      expect(fetchResult).toHaveBeenCalledTimes(evicted ? 3 : 2);
    } finally {
      mounted.unmount();
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the first visible row at its pixel after measured scrollback changes width", () => {
    let entries: ChatEntry[] = Array.from({ length: 600 }, (_, i) => ({ kind: "user", text: String(i), messageId: String(i) }));
    const host = document.createElement("div");
    document.body.append(host);
    let scale = 1;
    const layout = layOut(host, row => row.dataset.chatEntryIndex ? 90 * scale : 0, () => 700 / scale);
    const viewport = { current: host };
    const draw = () => <TooltipProvider><TranscriptRenderer entries={entries} currentSessionId="s" streaming={false}
      windowing={{ viewport, hidden: false }} /></TooltipProvider>;
    const mounted = render(draw(), { container: host });
    try {
      for (const i of [100, 125, 150, 175, 200]) act(() => windowNavigation(host)?.around(i));
      const firstVisible = () => Array.from(host.querySelectorAll("[data-chat-entry-index]"))
        .find(node => node.getBoundingClientRect().top >= 0);
      const first = firstVisible();
      expect(first).toBeDefined();
      const y = first?.getBoundingClientRect().top ?? 0;
      scale = 1.25;
      mounted.rerender(draw());
      expect(firstVisible()).toBe(first);
      expect(Math.abs((first?.getBoundingClientRect().top ?? 0) - y)).toBeLessThanOrEqual(2);
      const index = Number(first?.getAttribute("data-chat-entry-index"));
      entries = [{ kind: "user", text: "before" }, ...entries.map(entry => ({ ...entry }))];
      mounted.rerender(draw());
      expect(firstVisible()?.getAttribute("data-chat-entry-index")).toBe(String(index + 1));
      expect(Math.abs((firstVisible()?.getBoundingClientRect().top ?? 0) - y)).toBeLessThanOrEqual(2);
    } finally {
      mounted.unmount();
      layout.restore();
      host.remove();
    }
  });

  describe("a scroll with real row heights", () => {
    const user = (id: string): ChatEntry => ({ kind: "user", text: id, messageId: id });
    const rows = (count: number) => Array.from({ length: count }, (_, i) => user(String(i)));

    function mountRows(entries: ChatEntry[], heightOf: (id: string) => number, transfer?: Transfer, paged = false) {
      const host = document.createElement("div");
      document.body.append(host);
      const layout = layOut(host, row => row.dataset.testid === "session-resume-divider" ? 32
        : row.dataset.chatEntryIndex ? heightOf(shown[Number(row.dataset.chatEntryIndex)]) : 0);
      const frames: FrameRequestCallback[] = [];
      const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(run => frames.push(run));
      const viewport = { current: host };
      let shown: string[] = [];
      const draw = (next: ChatEntry[]) => {
        shown = next.map(entry => "text" in entry ? entry.text : "");
        return <TooltipProvider><TranscriptRenderer entries={next} currentSessionId="s" streaming={false} onPreviewTarget={() => {}}
          windowing={{ viewport, hidden: false, transfer, paged }} /></TooltipProvider>;
      };
      const mounted = render(draw(entries), { container: host });
      onTestFinished(() => {
        mounted.unmount();
        request.mockRestore();
        layout.restore();
        host.remove();
      });
      const settle = () => { while (frames.length) act(() => frames.shift()?.(0)); };
      return {
        host, settle,
        /** Looks at the page as it is painted, right after the frame callbacks. */
        frame: (look: () => void) => { act(() => { while (frames.length) frames.shift()?.(0); look(); }); settle(); },
        show: (next: ChatEntry[]) => { mounted.rerender(draw(next)); settle(); },
        around: (index: number) => { act(() => windowNavigation(host)?.around(index)); settle(); },
        scrollTo: (y: number) => { host.scrollTop = y; fireEvent.scroll(host); },
        /** The rows with their place in the list in view, or the rows that the browser draws there. */
        visible: (drawn = false) => Array.from(host.querySelectorAll<HTMLElement>("[data-chat-entry-index]"), row => {
          const rect = row.getBoundingClientRect();
          if (!drawn) rect.y -= layout.shift();
          return { row, id: shown[Number(row.dataset.chatEntryIndex)], rect };
        }).filter(({ rect }) => rect.bottom > 0 && rect.top < 640),
      };
    }

    it("releases the extra rows after a flick without replacing or moving the visible rows", () => {
      const { host, around, scrollTo, settle, visible } = mountRows(rows(600), () => 120);
      around(300);
      scrollTo(host.scrollTop + 3200);
      settle();
      const moving = host.querySelectorAll("[data-window-turn]").length;
      const before = visible();
      expect(before.length).toBeGreaterThan(0);
      fireEvent(host, new Event("scrollend"));
      settle();
      expect(host.querySelectorAll("[data-window-turn]").length).toBeLessThan(moving);
      const after = visible();
      expect(after.map(item => item.rect.top)).toEqual(before.map(item => item.rect.top));
      before.forEach((item, i) => { expect(after[i]?.row).toBe(item.row); });
    });

    it.each(["updated", "replaced"])("keeps the scroll position when the anchored text node is %s", change => {
      const entries = [user("long response")];
      const { host, scrollTo, settle, show } = mountRows(entries, () => 3400);
      settle();
      const row = host.querySelector<HTMLElement>("[data-chat-entry-index]");
      assert.exists(row);
      const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode();
      assert.exists(text);
      const line = document.createRange();
      line.setStart(text, 1);
      line.collapse(true);
      // The caret is 12px into the view. Resetting its offset puts it at the start of this tall row.
      line.getBoundingClientRect = () => new DOMRect(0, row.getBoundingClientRect().top + (line.startOffset ? 2212 : 0), 0, 20);
      const caret = vi.fn().mockReturnValueOnce(line).mockReturnValue(null);
      Object.defineProperty(document, "caretRangeFromPoint", { value: caret, configurable: true });
      onTestFinished(() => { Reflect.deleteProperty(document, "caretRangeFromPoint"); });
      scrollTo(2200);
      expect(caret).toHaveBeenCalled();
      expect(host.scrollTop).toBe(2200);
      // A live Range resets to offset zero on a text write or moves into the parent on removal.
      if (change === "updated") text.nodeValue += " more";
      else text.parentNode?.replaceChild(document.createTextNode("replacement"), text);
      expect(line.startContainer.nodeType === Node.TEXT_NODE && line.startOffset === 1).toBe(false);
      show([...entries]);
      expect(host.scrollTop).toBe(2200);
    });

    it("stops measuring later turns when a short scroll already has a visible anchor", () => {
      const { host, around, scrollTo, settle, visible } = mountRows(rows(600), () => 120);
      around(300);
      const last = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-entry-index]")).at(-1);
      assert.exists(last);
      expect(last.getBoundingClientRect().top).toBeGreaterThan(640);
      const measure = vi.fn(last.getBoundingClientRect.bind(last));
      Object.defineProperty(last, "getBoundingClientRect", { value: measure, configurable: true });
      scrollTo(host.scrollTop + 20);
      expect(measure).not.toHaveBeenCalled();
      const anchor = visible().find(({ rect }) => rect.top >= 0);
      assert.exists(anchor);
      settle();
      expect(anchor.row.getBoundingClientRect().top).toBeCloseTo(anchor.rect.top);
    });

    it.each([
      ["just under the view height", [630]], ["at the view height", [640]], ["just over it", [650]], ["well over it", [1100]],
      ["twice within one frame", [400, 400]], ["past every mounted row", [30_000]],
    ])("keeps what it shows in place once the rows around it are measured: %s", (_name, steps) => {
      // Heights on both sides of the estimate.
      const { host, settle, around, scrollTo, visible } = mountRows(rows(600), id => 100 + Number(id) * 97 % 450);
      for (const direction of [-1, 1]) {
        around(300 + direction * 100);
        for (const step of steps) scrollTo(host.scrollTop + direction * step);
        const shown = visible();
        const passed = steps[0] > 10_000;
        expect(shown.length > 0).toBe(!passed);
        settle();
        for (const { row, rect } of shown) expect(Math.abs(row.getBoundingClientRect().top - rect.top)).toBeLessThan(1);
        const now = visible();
        expect(now[0].rect.top).toBeLessThanOrEqual(0);
        expect(now[now.length - 1].rect.bottom).toBeGreaterThanOrEqual(640);
        // A jump lands on the row that the estimate puts there.
        const landed = Number(now[0].id) - (300 + direction * 100);
        if (passed) expect(Math.abs(landed - direction * 100)).toBeLessThan(5);
      }
    });

    it("reports the opposite mounted edge including the last answer when a turn spans pages", () => {
      const entries = rows(100).flatMap((prompt, i): ChatEntry[] => [prompt, { kind: "assistant", text: String(i) }]);
      const { host, around } = mountRows(entries, () => 120);
      around(100);
      const navigation = windowNavigation(host);
      const mounted = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-entry-index]"), row => Number(row.dataset.chatEntryIndex));
      expect(mounted[0]).toBeGreaterThan(0);
      expect(mounted.at(-1)).toBeLessThan(entries.length - 1);
      expect(navigation?.mountedEdge?.("earlier")).toBe(entries[mounted[mounted.length - 1]]);
      expect(navigation?.mountedEdge?.("later")).toBe(entries[mounted[0]]);
    });

    it.each(["earlier", "later"] as const)("holds visible rows while paging %s and evicting the opposite end", direction => {
      const entries = rows(230);
      const header: ChatEntry = { kind: "session_resume", preambleChars: 40 };
      const { host, settle, scrollTo, visible, show } = mountRows([header, ...entries.slice(70, 210)], id => 100 + Number(id) * 37 % 120);
      settle();
      if (direction === "earlier") {
        scrollTo(0);
        settle();
      }
      // A newly revealed row may now fill the old divider’s 32px. Every previously visible message stays put.
      const placed = () => visible().filter(({ id }) => Number(id) >= 70 && Number(id) < 210).map(({ id, rect }) => [id, rect.top]);
      const before = placed();
      expect(before.length).toBeGreaterThan(1);
      const navigation = windowNavigation(host);
      expect(navigation?.preparePage?.(false, direction)).toBe(true);
      expect(navigation?.pinned()).toBe(direction === "later");
      expect(navigation?.preparePage?.(true, direction)).toBe(true);
      show([header, ...(direction === "earlier" ? entries.slice(0, 130) : entries.slice(170))]);
      expect(placed()).toEqual(before);
      expect(navigation?.pinned()).toBe(false);
    });

    it("holds the first shared turn when an earlier page beats the scroll frame", () => {
      const entries = rows(250);
      const header: ChatEntry = { kind: "session_resume", preambleChars: 40 };
      const { host, settle, scrollTo, visible, show } = mountRows([header, ...entries.slice(40)], () => 300);
      settle();
      scrollTo(0);
      expect(visible()).toHaveLength(0);
      expect(windowNavigation(host)?.preparePage?.(true, "earlier")).toBe(true);
      show([header, ...entries.slice(0, 180)]);
      expect(visible().map(row => row.id)).toContain("40");
      expect(windowNavigation(host)?.pinned()).toBe(false);
    });

    it("holds the last shared turn when a later page arrives before the bottom rows mount", () => {
      const entries = rows(250);
      const { host, settle, scrollTo, visible, show } = mountRows(entries.slice(0, 180), () => 300);
      settle();
      scrollTo(0);
      settle();
      // A direct jump and page response can precede the scroll frame that mounts the new edge.
      scrollTo(host.scrollHeight);
      expect(visible()).toHaveLength(0);
      expect(windowNavigation(host)?.preparePage?.(true, "later")).toBe(true);
      show(entries.slice(40));
      expect(visible().map(row => row.id)).toContain("179");
      // The old jump must not mount two extra viewports beyond the new boundary.
      expect(host.querySelectorAll("[data-chat-entry-index]").length).toBeLessThanOrEqual(8);
      expect(windowNavigation(host)?.pinned()).toBe(false);
    });

    it.each(["earlier", "later"] as const)("opens the adjacent edge when a single oversized page replaces all rows going %s", direction => {
      const entries = rows(250);
      const { host, settle, scrollTo, visible, show } = mountRows(entries.slice(80, 170), () => 210);
      settle();
      if (direction === "earlier") {
        scrollTo(0);
        settle();
      }
      expect(windowNavigation(host)?.preparePage?.(true, direction)).toBe(true);
      show(direction === "earlier" ? entries.slice(0, 80) : entries.slice(170));
      const drawn = visible();
      if (direction === "earlier") {
        expect(drawn.at(-1)?.id).toBe("79");
        expect(drawn.at(-1)?.rect.bottom).toBe(640);
      } else {
        expect(drawn[0].id).toBe("170");
        expect(drawn[0].rect.top).toBe(0);
      }
    });

    it("ends at the top when one step goes there past a turn that was never measured, and holds it when older turns arrive", () => {
      const turn = (id: string): ChatEntry[] => [user(id), { kind: "assistant", text: `answer ${id}` }];
      const turns = Array.from({ length: 40 }, (_, i) => turn(String(i))).flat();
      const { host, settle, around, scrollTo, show, visible } = mountRows(turns, id => id.startsWith("answer") ? 2_400 : 60);
      around(8);
      scrollTo(3_320);
      settle();
      expect(host.querySelector('[data-chat-entry-index="0"]')).toBeNull();
      scrollTo(0);
      expect(visible().map(({ id }) => id)).toEqual(["1", "answer 1"]);
      settle();
      expect(host.scrollTop).toBe(0);
      const first = visible().map(({ id, rect }) => [id, rect.top]);
      expect(first).toEqual([["0", 0], ["answer 0", 60]]);
      show([...turn("older"), ...turns]);
      expect(visible().map(({ id, rect }) => [id, rect.top])).toEqual(first);
    });

    it.each([
      ["one step up", -1, [3200]], ["one step down", 1, [3200]],
      ["a flick up", -1, Array(8).fill(300)], ["a flick down", 1, Array(8).fill(300)],
    ])("moves the text by the distance scrolled past every mounted row, without an empty frame: %s", (_name, direction, steps) => {
      const { host, frame, around, scrollTo, visible } = mountRows(rows(600), id => 100 + Number(id) * 37 % 120);
      const place = () => {
        const [{ id, rect }] = visible();
        return Array.from({ length: Number(id) }, (_, i) => 100 + i * 37 % 120).reduce((sum, height) => sum + height, -rect.top);
      };
      around(300);
      const before = place();
      for (const step of steps) scrollTo(host.scrollTop + direction * step);
      expect(visible()).toEqual([]);
      frame(() => {
        const rects = visible().map(({ rect }) => rect);
        expect(rects[0]?.top).toBeLessThanOrEqual(0);
        expect(rects[rects.length - 1].bottom).toBeGreaterThanOrEqual(640);
      });
      expect(Math.abs(place() - before - direction * steps.reduce((sum, step) => sum + step))).toBeLessThan(1);
    });

    it.each([["up", -1], ["down", 1]])("holds a line of a row taller than the view on a step %s past every mounted row", (_name, direction) => {
      const height = (id: string) => 900 + Number(id) * 37 % 120;
      const { host, settle, around, scrollTo, visible } = mountRows(rows(600), height);
      // The browser finds the line of 20 pixels at a point of the view.
      const line = (_x: number, y: number) => {
        const found = visible().find(({ rect }) => rect.top <= y && rect.bottom > y);
        const text = found && document.createTreeWalker(found.row, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) return null;
        const inset = Math.floor((y - found.rect.top) / 20) * 20;
        const range = document.createRange();
        range.setStart(text, 0);
        range.getBoundingClientRect = () => new DOMRect(0, found.row.getBoundingClientRect().top + inset, 0, 20);
        return range;
      };
      Object.defineProperty(document, "caretRangeFromPoint", { value: line, configurable: true });
      onTestFinished(() => { Reflect.deleteProperty(document, "caretRangeFromPoint"); });
      const place = () => {
        const [{ id, rect }] = visible();
        return Array.from({ length: Number(id) }, (_, i) => height(String(i))).reduce((sum, height) => sum + height, -rect.top);
      };
      around(300);
      scrollTo(host.scrollTop + 200);
      settle();
      const before = place();
      scrollTo(host.scrollTop + direction * 3200);
      expect(visible()).toEqual([]);
      settle();
      expect(Math.abs(place() - before - direction * 3200)).toBeLessThan(1);
    });

    it.each([-30_000, -3200, -700, 700, 3200, 30_000])("fills the view with painted rows while no script has answered a step of %i yet", step => {
      const { host, around, visible } = mountRows(rows(600), id => 100 + Number(id) * 37 % 120);
      around(300);
      const before = visible();
      host.scrollTop += step;
      const drawn = visible(true);
      expect(drawn[0].rect.top).toBeLessThanOrEqual(0);
      expect(drawn[drawn.length - 1].rect.bottom).toBeGreaterThanOrEqual(640);
      // The browser has painted 300 pixels past the view.
      const stays = step < 0 ? before[0] : before[before.length - 1];
      expect(stays.rect.top - (drawn.find(({ id }) => id === stays.id)?.rect.top ?? 0)).toBe(300 * Math.sign(step));
    });

    it.each([["Home", -1], ["End", 1]])("goes to the very end on the first step of %s, whatever the heights on the way", (name, direction) => {
      const { host, settle, around, scrollTo, visible } = mountRows(rows(600), id => 100 + Number(id) * 97 % 450);
      around(300);
      fireEvent.keyDown(document.body, { key: name });
      scrollTo(host.scrollTop + direction * 40);
      expect(visible(true).map(({ id }) => id)).toContain(direction < 0 ? "0" : "599");
      settle();
      expect(host.scrollTop).toBe(direction < 0 ? 0 : host.scrollHeight - 640);
    });

    it("scrolls by the step after a Home that was typed in a field, answered elsewhere or followed by the wheel", () => {
      const { host, settle, around, scrollTo } = mountRows(rows(600), () => 300);
      const field = document.createElement("textarea");
      document.body.append(field);
      onTestFinished(() => field.remove());
      around(300);
      for (const [target, then] of [[field, () => {}], [document.body, () => scrollTo(host.scrollTop + 40)], [document.body, () => fireEvent.wheel(host)]] as const) {
        fireEvent.keyDown(target, { key: "Home" });
        then();
        const from = host.scrollTop;
        scrollTo(from - 40);
        settle();
        expect(host.scrollTop).toBe(from - 40);
      }
    });

    it("skips settled rows above the pinned view and measures again on an offscreen resize", () => {
      const timeline = rows(28);
      let height = 330;
      const { host, settle, show, visible } = mountRows(timeline, id => id === "6" ? height : 330);
      settle();
      const row = host.querySelector<HTMLElement>('[data-chat-entry-index="6"]');
      assert(row);
      const read = vi.fn(row.getBoundingClientRect.bind(row));
      row.getBoundingClientRect = read;
      show([...timeline, user("28")]);
      expect(read).not.toHaveBeenCalled();
      height = 510;
      show([...timeline, user("28"), user("29")]);
      expect(read).toHaveBeenCalled();
      expect(visible().at(-1)?.id).toBe("29");
    });

    it("keeps every row of a conversation up to 30 turns, and the reader's place when a longer one drops some", () => {
      const { host, settle, scrollTo, show, visible } = mountRows(rows(30), () => 300);
      const mounted = () => host.querySelectorAll("[data-chat-entry-index]").length;
      settle();
      expect(mounted()).toBe(30);
      scrollTo(4000);
      const before = visible();
      show(rows(31));
      expect(mounted()).toBeLessThan(31);
      expect(visible().map(({ id, rect }) => [id, rect.top])).toEqual(before.map(({ id, rect }) => [id, rect.top]));
      expect(visible()[0].row).toBe(before[0].row);
    });

    it("announces rows that arrive at the end but not rows that a scroll or a jump mounts", () => {
      const { host, settle, around, show } = mountRows(rows(600), () => 120);
      const column = host.querySelector('[role="log"]') ?? host;
      settle();
      expect(column).toHaveAttribute("aria-live", "off");
      show(rows(601));
      expect(column).toHaveAttribute("aria-live", "polite");
      around(300);
      expect(column).toHaveAttribute("aria-live", "off");
      act(() => windowNavigation(host)?.latest());
      settle();
      expect(column).toHaveAttribute("aria-live", "off");
    });

    /** A long conversation between two lines of the page, with the browser's copy command. The event of a script would not count. */
    function selectable(at: number, mountedRows = rows(600), transfer?: Transfer, paged = false) {
      const listen = vi.spyOn(document, "addEventListener");
      const before = document.createElement("p");
      const after = document.createElement("p");
      before.textContent = "before";
      after.textContent = "after";
      document.body.append(before);
      const page = mountRows(mountedRows, () => 120, transfer, paged);
      document.body.append(after);
      const selection = document.getSelection() as Selection;
      // What the browser gives: the text that is not hidden.
      const read = vi.spyOn(selection, "toString").mockImplementation(() => {
        const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let all = "";
        while (texts.nextNode()) {
          const { currentNode: node } = texts;
          if (selection.getRangeAt(0).intersectsNode(node) && !node.parentElement?.closest("[data-window-rows]")?.matches('[style*="hidden"]')) all += `${node.nodeValue}\n`;
        }
        return all;
      });
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
        selection.removeAllRanges();
        listen.mockRestore();
        read.mockRestore();
        before.remove();
        after.remove();
      });
      const row = (index: number) => page.host.querySelector<HTMLElement>(`[data-chat-entry-index="${index}"]`);
      const text = (index: number) => document.createTreeWalker(row(index) as Node, NodeFilter.SHOW_TEXT).nextNode() as Text;
      const mounted = () => page.host.querySelectorAll("[data-chat-entry-index]").length;
      const select = (...ends: [Node, number, Node, number]) => {
        act(() => { selection.setBaseAndExtent(...ends); document.dispatchEvent(new Event("selectionchange")); });
        page.settle();
      };
      const send = (name: "copy" | "dragstart", data: object) => {
        const event = { isTrusted: true, defaultPrevented: false, preventDefault: vi.fn(), ...data };
        act(() => { for (const [type, listener] of listen.mock.calls) if (type === name) (listener as (event: unknown) => void)(event); });
        return event.preventDefault.mock.calls.length > 0;
      };
      page.around(at);
      return { ...page, selection, row, text, mounted, select, send, before, after,
        everything: () => {
          act(() => { document.body.dispatchEvent(new Event("selectstart", { bubbles: true })); });
          select(document.body, 0, document.body, document.body.childNodes.length);
        },
        /** The text that the page sets, or undefined where the browser copies by itself. */
        copy: () => {
          const setData = vi.fn();
          const taken = send("copy", { clipboardData: { setData } });
          return taken ? setData.mock.calls[0]?.[1] : undefined;
        },
        settled: () => { act(() => { vi.runAllTimers(); }); page.settle(); } };
    }

    it("windows the first page before paint and keeps the reader anchored on prepend and jump to latest", () => {
      const entries = rows(32).flatMap((prompt, i): ChatEntry[] => [prompt, { kind: "assistant", text: `answer ${i}` }]);
      const { host, visible, settle, scrollTo, show } = mountRows(entries.slice(32), () => 150, undefined, true);
      const mounted = () => host.querySelectorAll("[data-window-turn]").length;
      expect(mounted()).toBeLessThan(16);
      settle();
      expect(visible().at(-1)?.id).toBe("answer 31");
      scrollTo(0);
      settle();
      const placed = () => visible().map(({ id, rect }) => [id, rect.top]);
      const before = placed();
      expect(before[0][0]).toBe("16");
      expect(windowNavigation(host)?.preparePage?.(true, "earlier")).toBe(true);
      show(entries);
      expect(placed()).toEqual(before);
      act(() => windowNavigation(host)?.latest());
      settle();
      expect(visible().at(-1)?.id).toBe("answer 31");
      expect(mounted()).toBeLessThan(16);
    });

    it("copies every loaded turn of a small paged slice without mounting its hidden rows", () => {
      const { mounted, everything, copy } = selectable(16, rows(17), undefined, true);
      const few = mounted();
      expect(few).toBeLessThan(17);
      everything();
      expect(copy()).toBe(["before", ...Array.from({ length: 17 }, (_, i) => String(i)), "after"].join("\n\n"));
      expect(mounted()).toBe(few);
    });

    it("copies everything selected from the conversation, with a turn that came later and the text around it, and mounts no rows", () => {
      const { show, mounted, everything, copy, send, host } = selectable(300);
      const few = mounted();
      everything();
      expect(mounted()).toBe(few);
      show(rows(601));
      const all = ["before", ...rows(601).map(entry => "text" in entry && entry.text), "after"].join("\n\n");
      expect(copy()).toBe(all);
      const data = { types: ["text/html", "text/plain"], clearData: vi.fn(), setData: vi.fn() };
      send("dragstart", { dataTransfer: data });
      expect(data.setData.mock.calls[0]).toEqual(["text/plain", all]);
      expect(data.clearData).toHaveBeenCalledWith();
      expect(mounted()).toBe(few);
      expect(host.querySelector("[data-window-rows]")).not.toHaveStyle({ visibility: "hidden" });
    });

    it.each(["whole", "partial"] as const)("uses the UTF-8 file boundary for a %s selection across unmounted turns", async kind => {
      const transfer = vi.fn<Transfer>().mockResolvedValue({ ok: true });
      const entries = rows(100);
      const { before, select, text, everything, send, show } = selectable(99, entries, transfer);
      const tail = Array.from({ length: 98 }, (_, i) => String(i + 1)).concat(kind === "whole" ? ["99", "after"] : ["9"]);
      const rest = ["before", "", ...tail].join("\n\n").length;
      const size = COPY_FILE_BYTES - rest;
      const body = "😀".repeat(Math.floor(size / 4)) + "x".repeat(size % 4);
      for (const extra of ["", "x"]) {
        show([{ kind: "user", messageId: "0", text: body + extra }, ...entries.slice(1)]);
        if (kind === "whole") everything();
        else select(before, 0, text(99), 1);
        const setData = vi.fn();
        await act(async () => { expect(send("copy", { clipboardData: { setData } })).toBe(true); });
        const expected = ["before", body + extra, ...tail].join("\n\n");
        if (!extra) {
          expect(transfer).not.toHaveBeenCalled();
          expect(setData.mock.calls[0]?.[1] === expected).toBe(true);
          expect(setData.mock.calls[1]?.[0]).toBe("text/html");
        } else {
          expect(setData.mock.calls).toHaveLength(0);
          expect(transfer.mock.calls).toHaveLength(1);
          const request = transfer.mock.calls[0]?.[0];
          expect(request?.action === "copy" && request.sessionId === "s" && request.text === expected).toBe(true);
        }
      }
    });

    it("does not send a large selection across conversations to one session", () => {
      const transfer = vi.fn<Transfer>().mockResolvedValue({ ok: true });
      const { everything, send } = selectable(99, [{ kind: "user", text: "😀".repeat(COPY_FILE_BYTES / 4) }, ...rows(99)], transfer);
      mountRows(rows(3), () => 120);
      everything();
      const setData = vi.fn();
      expect(send("copy", { clipboardData: { setData } })).toBe(true);
      expect(transfer).not.toHaveBeenCalled();
      expect(setData.mock.calls).toHaveLength(0);
    });

    it("copies everything with the formatting of the answers beside the plain text", () => {
      const { everything, send } = selectable(300, [...rows(600), { kind: "assistant",
        text: "**Bold** [ok](https://example.com) [no](javascript:x) ![pic](https://example.com/p.png)\n\n| a |\n|---|\n| 1 |\n\n```js\nconst n = 0;\n```" }]);
      everything();
      const setData = vi.fn();
      send("copy", { clipboardData: { setData } });
      const { body } = new DOMParser().parseFromString(setData.mock.calls.find(([type]) => type === "text/html")?.[1], "text/html");
      expect([...body.querySelectorAll("strong, td, pre")].map(node => node.textContent)).toEqual(["Bold", "1", "const n = 0;\n"]);
      expect([...body.querySelectorAll("a")].map(link => link.getAttribute("href"))).toEqual(["https://example.com", ""]);
      expect(body.querySelector("img, button")).toBeNull();
      expect([body.firstElementChild?.textContent, body.children[1].textContent, body.lastElementChild?.textContent]).toEqual(["before", "0", "after"]);
    });

    it("copies a part that ends in a turn without mounting the rows between", () => {
      const { around, row, text, mounted, select, copy, before, after } = selectable(599);
      select(before, 0, text(598), 1);
      const all = Array.from({ length: 600 }, (_, i) => String(i));
      around(300);
      // The end of the selection stays in the page.
      expect(row(598)).not.toBeNull();
      const kept = mounted();
      expect(kept).toBeLessThan(400);
      expect(copy()?.split("\n\n")).toEqual(["before", ...all.slice(0, 598), "5"]);
      expect(mounted()).toBe(kept);
      select(before, 0, before, 0);
      expect(mounted()).toBeLessThan(kept);
      select(after, 1, text(300), 1);
      expect(copy()?.split("\n\n")).toEqual(["00", ...all.slice(301), "after"]);
    });

    it("keeps the formatting of the turn that a part starts in, without its buttons", () => {
      const { text, select, send, after } = selectable(1, [{ kind: "assistant", text: "**Bold** one\n\n```js\nconst n = 0;\n```" }, ...rows(599)]);
      select(text(0), 2, after, 1);
      const setData = vi.fn();
      send("copy", { clipboardData: { setData } });
      const { body } = new DOMParser().parseFromString(setData.mock.calls.find(([type]) => type === "text/html")?.[1], "text/html");
      expect([...body.querySelectorAll("strong, pre")].map(node => node.textContent)).toEqual(["ld", "const n = 0;\n"]);
      expect(body.querySelector("button")).toBeNull();
    });

    it("mounts the last turn for a key that moves the end of a selection of everything", () => {
      const { row, everything } = selectable(400);
      everything();
      fireEvent.keyDown(document.body, { key: "ArrowLeft", shiftKey: true });
      expect(row(599)).not.toBeNull();
      expect(row(0)).toBeNull();
    });

    it("keeps the text in view and fills it on the next step when rows far away in a selection shrink", () => {
      const { host, before, row, text, select, around, scrollTo, settle, visible } = selectable(50);
      select(before, 0, text(50), 1);
      around(300);
      scrollTo(host.scrollTop + 50);
      settle();
      const shown = visible().map(({ id, rect }) => [id, rect.top]);
      for (let i = 60; i < 100; i++) (row(i) as HTMLElement).style.height = "20px";
      fireEvent(window, new Event("resize"));
      settle();
      expect(visible().map(({ id, rect }) => [id, rect.top])).toEqual(shown);
      for (const step of [600, -1200]) {
        scrollTo(host.scrollTop + step);
        settle();
        const rects = visible().map(({ rect }) => rect);
        expect(rects[0]?.top).toBeLessThanOrEqual(0);
        expect(rects[rects.length - 1].bottom).toBeGreaterThanOrEqual(640);
      }
    });

    it("neither draws nor measures the unchanged rows again for each update while a selection keeps them all", () => {
      const entries = rows(600);
      let drawn = 0;
      entries.splice(10, 1, { ...user("10"), get createdAt() { drawn++; return 5; } } as ChatEntry);
      const { host, show, around, row, text, mounted, select, before, after } = selectable(0, entries);
      select(after, 0, text(0), 1);
      around(599);
      expect(mounted()).toBe(600);
      show([...entries, user("next")]);
      const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect).mock;
      const cheap = (update: () => void) => {
        const measured = rects.calls.length;
        drawn = 0;
        update();
        expect(drawn).toBe(0);
        expect(rects.calls.length - measured).toBeLessThan(200);
      };
      cheap(() => show([...entries, user("next"), user("last")]));
      expect(mounted()).toBe(602);
      show(entries);
      select(before, 0, text(599), 1);
      around(200);
      expect(mounted()).toBeGreaterThan(400);
      // The last answer grows out of view.
      for (const height of [140, 160]) {
        (row(599) as HTMLElement).style.height = `${height}px`;
        cheap(() => show([...entries]));
        expect(host.scrollHeight).toBe(599 * 120 + height);
      }
    });

    it("gives the browser the mounted part of a kept selection for a right click on it, and nothing for one elsewhere", () => {
      const painted = new Map<string, Iterable<Range>>();
      vi.stubGlobal("CSS", { ...window.CSS, highlights: painted });
      vi.stubGlobal("Highlight", Set);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { around, row, text, mounted, select, selection, copy } = selectable(300);
      select(text(299), 1, text(301), 2);
      around(400);
      const few = mounted();
      const point = (node: Node, offset: number) => {
        const range = document.createRange();
        range.setStart(node, offset);
        return range;
      };
      const caret = vi.fn();
      Object.defineProperty(document, "caretRangeFromPoint", { value: caret, configurable: true });
      onTestFinished(() => { Reflect.deleteProperty(document, "caretRangeFromPoint"); });
      const press = (index: number, offset: number) => {
        selection.removeAllRanges();
        caret.mockReturnValue(point(text(index), offset));
        act(() => { fireEvent.pointerDown(row(index) as Element, { button: 2 }); });
      };
      press(400, 1);
      act(() => { fireEvent.pointerDown(document.body, { button: 2 }); });
      expect(selection.rangeCount).toBe(0);
      expect(mounted()).toBe(few);
      around(300);
      press(300, 1);
      expect([selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset]).toEqual([text(299), 1, text(301), 2]);
      expect(copy()).toBe("99\n300\n30");
    });

    /** Drags from a place in the text of row 100 over turns that never were in the page to row 400. */
    function jump({ around, text, select }: ReturnType<typeof selectable>, offset: number) {
      fireEvent.pointerDown(text(100).parentElement as HTMLElement);
      select(text(100), offset, text(101), 1);
      const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
      onTestFinished(() => { frames.mockRestore(); Reflect.deleteProperty(document, "caretRangeFromPoint"); });
      fireEvent.pointerMove(document, { buttons: 1, clientY: 100 });
      around(400);
      const range = document.createRange();
      range.setStart(text(400), 2);
      Object.defineProperty(document, "caretRangeFromPoint", { value: () => range, configurable: true });
      act(() => { frames.mock.lastCall?.[0](0); });
      fireEvent.pointerUp(document);
    }

    it("gives the browser every row for a drag that jumped over turns, and drops them again", () => {
      const page = selectable(100);
      const { text, mounted, copy, settled } = page;
      jump(page, 1);
      const few = mounted();
      expect(copy()).toBeUndefined();
      expect(document.getSelection()?.containsNode(text(250))).toBe(true);
      expect([document.getSelection()?.anchorNode, document.getSelection()?.focusNode]).toEqual([text(100), text(400)]);
      settled();
      expect(mounted()).toBe(few);
    });

    /** Row 100 is the answer to row 99, so its text can change while the message stays the same one. */
    const answered = (answer: string): ChatEntry[] => [...rows(100), { kind: "assistant", text: answer, messageId: "answer" },
      ...rows(500).map((_, i) => user(`later ${i}`))];

    it.each([
      ["refuses the copy of a jumped drag when the text before its end changed", "The first answer", true],
      ["copies a jumped drag when text came after its end only", "Answer one and more", false],
    ])("%s", (_name, now, refused) => {
      const page = selectable(100, answered("Answer one"));
      const { show, send, settled } = page;
      jump(page, 7);
      show(answered(now));
      const setData = vi.fn();
      expect(send("copy", { clipboardData: { setData } })).toBe(refused);
      expect(setData).not.toHaveBeenCalled();
      if (!refused) expect(document.getSelection()?.anchorOffset).toBe(7);
      settled();
    });

    it.each([["is there", 101], ["left again", 400]])("starts anew with a far click with Shift when the row of the last click came back with other text and %s", (_name, last) => {
      const { around, row, text, show, select, selection } = selectable(100, answered("Answer one"));
      const target = text(100).parentElement as HTMLElement;
      fireEvent.pointerDown(target);
      select(text(100), 7, text(100), 7);
      fireEvent.pointerUp(target);
      around(400);
      expect(row(100)).toBeNull();
      show(answered("The first answer"));
      around(101);
      expect(text(100).data).toBe("The first answer");
      around(last);
      fireEvent.pointerDown(text(last).parentElement as HTMLElement, { shiftKey: true });
      expect(selection.rangeCount).toBe(0);
    });

    it.each([["got its late part", true], ["stays different", false]])("copies a kept selection only as it was when its row came back and %s", async (_name, same) => {
      const { around, text, select, copy } = selectable(100);
      select(text(100), 0, text(101), 2);
      around(400);
      around(100);
      const shown = text(100).data;
      await act(async () => { text(100).data = "Loading"; });
      if (same) await act(async () => { text(100).data = shown; });
      around(400);
      expect(copy()).toBe(same ? `${shown}\n10` : undefined);
    });

    it.each(["drag", "drag whose start left the page", "click with Shift"])("copies the text after the last turn with a selection into it: %s", kind => {
      const { host, around, row, text, select, selection, copy } = selectable(300);
      const card = document.createElement("p");
      card.textContent = "card";
      host.append(card);
      const target = text(300).parentElement as HTMLElement;
      const end = [card.firstChild as Node, 4] as const;
      const range = document.createRange();
      range.setStart(...end);
      Object.defineProperty(document, "caretRangeFromPoint", { value: () => range, configurable: true });
      onTestFinished(() => { Reflect.deleteProperty(document, "caretRangeFromPoint"); });
      fireEvent.pointerDown(target);
      if (kind === "click with Shift") {
        select(text(300), 0, text(300), 0);
        fireEvent.pointerUp(target);
        around(599);
        expect(row(300)).toBeNull();
        fireEvent.pointerDown(card, { shiftKey: true });
      } else {
        select(text(300), 0, text(302), 1);
        fireEvent.pointerMove(document, { buttons: 1, clientY: 100 });
        if (kind !== "drag") {
          around(599);
          expect(row(300)).toBeNull();
        }
      }
      // The browser moves the end that it has.
      if (kind !== "drag whose start left the page") select(selection.anchorNode as Node, selection.anchorOffset, ...end);
      fireEvent.pointerUp(card, { shiftKey: kind === "click with Shift" });
      act(() => { document.dispatchEvent(new Event("selectionchange")); });
      around(100);
      expect(row(300)).not.toBeNull();
      expect(copy()).toBe([...Array.from({ length: 300 }, (_, i) => String(300 + i)), "card"].join("\n\n"));
    });

    it("starts anew with a click with Shift after the last turn when the row of the last click mounts with other text", () => {
      const { host, around, row, text, show, select, selection } = selectable(100, answered("Answer one"));
      const card = document.createElement("p");
      card.textContent = "card";
      host.append(card);
      const target = text(100).parentElement as HTMLElement;
      fireEvent.pointerDown(target);
      select(text(100), 7, text(100), 7);
      fireEvent.pointerUp(target);
      around(400);
      expect(row(100)).toBeNull();
      show(answered("Loading"));
      fireEvent.pointerDown(card, { shiftKey: true });
      expect(selection.rangeCount).toBe(0);
    });

    it("refuses a copy whose end in the conversation has no place in a turn", () => {
      const { host, before, select, send } = selectable(300);
      const box = host.querySelector("[data-window-rows]") as HTMLElement;
      const list = box.parentElement as HTMLElement;
      select(before, 0, list, [...list.childNodes].indexOf(box));
      const setData = vi.fn();
      expect(send("copy", { clipboardData: { setData } })).toBe(true);
      expect(setData).not.toHaveBeenCalled();
    });

    it("reads no text for a selection while every row is in the page", () => {
      const { text, select, send } = selectable(3, rows(30));
      const [from, to] = [text(3), text(5)];
      const walk = vi.spyOn(document, "createTreeWalker");
      onTestFinished(() => walk.mockRestore());
      fireEvent.pointerDown(from.parentElement as HTMLElement);
      select(from, 0, to, 1);
      fireEvent.pointerMove(document, { buttons: 1, clientY: 100 });
      fireEvent.pointerUp(to.parentElement as HTMLElement);
      expect(send("copy", { clipboardData: { setData: vi.fn() } })).toBe(false);
      fireEvent.pointerDown(to.parentElement as HTMLElement, { shiftKey: true });
      fireEvent.pointerUp(to.parentElement as HTMLElement, { shiftKey: true });
      expect(walk).not.toHaveBeenCalled();
    });

    it("keeps the selected rows, and the place of a click, when the conversation outgrows the page", () => {
      const { text, row, show, around, select, selection, copy } = selectable(3, rows(30));
      const [from, to] = [text(3), text(5)];
      fireEvent.pointerDown(from.parentElement as HTMLElement);
      select(from, 0, to, 1);
      fireEvent.pointerUp(to.parentElement as HTMLElement);
      show(rows(200));
      around(100);
      expect([selection.anchorNode, selection.focusNode]).toEqual([from, to]);
      expect(from.isConnected && to.isConnected).toBe(true);
      select(from, 0, from, 0);
      around(150);
      expect(row(3)).toBeNull();
      const last = text(150);
      fireEvent.pointerDown(last.parentElement as HTMLElement, { shiftKey: true });
      act(() => { selection.extend(last, 1); document.dispatchEvent(new Event("selectionchange")); });
      fireEvent.pointerUp(last.parentElement as HTMLElement, { shiftKey: true });
      expect(copy()?.split("\n\n").slice(0, 2)).toEqual(["3", "4"]);
    });

    it("copies the turns at the ends and between without hidden text, and as the page shows mentions, pasted texts and lists", () => {
      const mention = formatFileMentionReference(1, { path: "a.ts", startLine: 1, endLine: 2, turnId: "t" });
      const paste = "----- Pasted text #1 (2 lines) -----\none\ntwo\n----- end Pasted text #1 -----";
      const sent = user(`see ${mention} now\n\n${paste}`);
      const list: ChatEntry = { kind: "assistant", text: "- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |" };
      const { around, row, text, select, send, after } = selectable(1, [user("0"), sent, list, user("3"), sent, list, ...rows(500)]);
      const hidden = document.createElement("div");
      hidden.innerHTML = "<details><summary>open</summary><div>secret</div></details><p class=\"hidden group-hover:flex\">secret</p>";
      row(1)?.append(hidden);
      select(text(1), 0, after, 1);
      act(() => { window.dispatchEvent(new Event("copy")); });
      const setData = vi.fn();
      send("copy", { clipboardData: { setData } });
      const [plain, html] = ["text/plain", "text/html"].map(kind => setData.mock.calls.find(([type]) => type === kind)?.[1] as string);
      const shown = plain.replaceAll("\r", "");
      expect(plain + html).not.toContain("secret");
      const [first, second] = shown.split("\n\n3\n\n");
      const answer = "one\ntwo\n\na\tb\n1\t2";
      expect(first).toBe(`see a.ts:1-2 now\n${paste}\nopen\n${answer}`);
      expect(second.startsWith(`see a.ts:1-2 now\n\n${paste}\n\n${answer}\n\n0\n\n`)).toBe(true);
      around(1);
    });

    it("keeps the place of a click when the text above it changes before a far click with Shift", async () => {
      const { around, row, text, select, copy } = selectable(300);
      const target = text(300);
      fireEvent.pointerDown(target.parentElement as HTMLElement);
      select(target, 1, target, 1);
      fireEvent.pointerUp(target.parentElement as HTMLElement);
      const step = document.createElement("p");
      step.textContent = "opened";
      await act(async () => { row(300)?.prepend(step); });
      around(400);
      const last = text(400);
      fireEvent.pointerDown(last.parentElement as HTMLElement, { shiftKey: true });
      act(() => { document.getSelection()?.extend(last, 2); document.dispatchEvent(new Event("selectionchange")); });
      fireEvent.pointerUp(last.parentElement as HTMLElement, { shiftKey: true });
      expect(copy()?.split("\n\n")[0]).toBe("00");
    });

    it.each([["is still away", 400], ["came back", 301]])("starts a click with Shift from an earlier click whose row left the page and %s", (_name, last) => {
      const { around, row, text, mounted, select, selection, copy } = selectable(300);
      const click = (index: number, offset: number, shiftKey = false) => {
        const target = text(index).parentElement as HTMLElement;
        fireEvent.pointerDown(target, { shiftKey });
        if (shiftKey) selection.extend(text(index), offset);
        else selection.collapse(text(index), offset);
        act(() => { document.dispatchEvent(new Event("selectionchange")); });
        fireEvent.pointerUp(target, { shiftKey });
      };
      select(text(300), 1, text(300), 1);
      click(300, 1);
      around(400);
      expect(row(300)).toBeNull();
      around(last);
      const few = mounted();
      click(last, 2, true);
      expect(mounted()).toBe(few);
      expect(copy()).toBe(last === 301 ? undefined : ["00", ...Array.from({ length: 99 }, (_, i) => String(i + 301)), "40"].join("\n\n"));
      expect(mounted()).toBe(few);
    });

    it("lets go of the rows of a click with Shift once the selection is saved", () => {
      const { around, row, text, mounted, select, selection, copy } = selectable(300);
      const target = text(300).parentElement as HTMLElement;
      fireEvent.pointerDown(target);
      select(text(300), 1, text(300), 1);
      fireEvent.pointerUp(target);
      // The browser lost its caret with a row that has come back since.
      around(400);
      around(300);
      const next = text(301).parentElement as HTMLElement;
      fireEvent.pointerDown(next, { shiftKey: true });
      select(selection.anchorNode as Node, selection.anchorOffset, text(301), 2);
      fireEvent.pointerUp(next, { shiftKey: true });
      const few = mounted();
      around(400);
      expect(row(300)).toBeNull();
      expect(mounted()).toBeLessThan(few * 2);
      expect(copy()).toBe("00\n30");
    });

    it("keeps the end of a selection that the browser puts between two elements", () => {
      const { around, text, row, select, copy } = selectable(300);
      const next = row(301) as HTMLElement;
      select(text(299), 0, next, 0);
      around(400);
      expect(copy()).toBe("299\n300");
    });

    it("holds a row that starts below the blank space and runs past the lower edge", () => {
      const { host, settle, around, scrollTo, visible } = mountRows(rows(600), () => 520);
      around(300);
      const first = host.querySelector<HTMLElement>("[data-chat-entry-index]");
      if (!first) throw new Error("Missing row");
      scrollTo(host.scrollTop + first.getBoundingClientRect().top - 300);
      expect(visible().map(({ row, rect }) => [row, rect.top])).toEqual([[first, 300]]);
      settle();
      expect(first.getBoundingClientRect().top).toBe(300);
    });
  });

  it("leaves the previous turn unmounted while a tall last answer grows at the bottom", () => {
    const host = document.createElement("div");
    document.body.append(host);
    // One pixel per character makes the streamed answer the tall row.
    const layout = layOut(host, row => row.textContent?.length ?? 0);
    const viewport = { current: host };
    const before: ChatEntry[] = [...Array.from({ length: 30 }, (_, i): ChatEntry => ({ kind: "user", text: "old", messageId: `o${i}` })),
      { kind: "user", text: "first", messageId: "u1" },
      { kind: "assistant", text: "word ".repeat(1000), messageId: "a1" }, { kind: "user", text: "second", messageId: "u2" }];
    const draw = (words: number) => <TooltipProvider><TranscriptRenderer currentSessionId="s" streaming
      entries={[...before, { kind: "assistant", text: "word ".repeat(words), messageId: "a2", streaming: true }]}
      windowing={{ viewport, hidden: false }} /></TooltipProvider>;
    const mounted = render(draw(800), { container: host });
    const observer = new MutationObserver(() => {});
    try {
      expect(host.querySelector('[data-chat-entry-index="32"]')).toBeTruthy();
      expect(host.querySelector('[data-chat-entry-index="31"]')).toBeNull();
      observer.observe(host, { childList: true, subtree: true });
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      for (const words of [801, 850, 900]) mounted.rerender(draw(words));
      // Flush the coalesced append while the observer still records every transient mount.
      act(() => { vi.advanceTimersByTime(64); });
      expect(host.querySelector('[data-chat-entry-index="33"]')?.textContent?.length).toBeGreaterThan(4400);
      const rows = observer.takeRecords().flatMap(record => [...record.addedNodes])
        .filter((node): node is HTMLElement => node instanceof HTMLElement)
        .flatMap(node => [node, ...node.querySelectorAll<HTMLElement>("[data-chat-entry-index]")]);
      expect(rows.map(row => row.dataset.chatEntryIndex).filter(index => index === "30" || index === "31")).toEqual([]);
    } finally {
      observer.disconnect();
      mounted.unmount();
      layout.restore();
      host.remove();
    }
  });

  it("navigates by absolute index, keeps surviving siblings mounted and shows a silent drag indicator", () => {
    const entries: ChatEntry[] = Array.from({ length: 400 }, (_, i) => ({ kind: "user", text: String(i), messageId: String(i) }));
    const host = document.createElement("div");
    const container = document.createElement("div");
    const thumb = document.createElement("div");
    thumb.setAttribute("data-radix-scroll-area-thumb", "");
    const overlayHost = document.createElement("div");
    container.append(host, thumb, overlayHost);
    document.body.append(container);
    const viewport = { current: host };
    const mounted = render(<TooltipProvider><TranscriptRenderer entries={entries} currentSessionId="s" streaming={false}
      windowing={{ viewport, hidden: false, overlayHost }} /></TooltipProvider>, { container: host });
    const entry = (i: number) => host.querySelector(`[data-chat-entry-index="${i}"]`);
    expect(entry(399)).toBeTruthy();
    expect(host.querySelectorAll("[data-chat-entry-index]").length).toBeLessThan(25);
    act(() => windowNavigation(host)?.around(88));
    const surviving = entry(88);
    expect(surviving).toBeTruthy();
    expect(overlayHost).toBeEmptyDOMElement();
    fireEvent.pointerDown(thumb);
    act(() => windowNavigation(host)?.around(89));
    expect(entry(88)).toBe(surviving);
    expect(within(overlayHost).getByText(/%.*\/ 400$/)).toBeTruthy();
    expect(within(overlayHost).queryByRole("status")).toBeNull();
    fireEvent.pointerUp(thumb);
    act(() => windowNavigation(host)?.latest());
    expect(entry(399)).toBeTruthy();
    expect(overlayHost).toBeEmptyDOMElement();
    mounted.unmount();
    container.remove();
  });
});
