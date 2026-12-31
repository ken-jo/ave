import type { Direction } from "../state/history-window.js";
import type { TranscriptView } from "../state/transcript-view.js";
import { bindTranscriptSelection, TranscriptSelection } from "../state/transcript-selection.js";
import type { Transfer, TransferResult } from "../../../shared/transcript-blocks.js";
import { type RefObject, useLayoutEffect, useMemo, useReducer } from "react";
import { flushSync } from "react-dom";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import { CHAT_BOTTOM_THRESHOLD_PX } from "../state/chat-scroll-store.js";
import { findHit } from "../state/find-bar.js";
import { TranscriptHeights } from "../state/transcript-heights.js";
import { connectWindow, LocalTranscriptRange, locateTurn, windowNavigation } from "../state/transcript-range.js";
import type { TranscriptTurn } from "./use-transcript-turns.js";

export interface WindowOptions {
  viewport: RefObject<HTMLElement | null>;
  hidden: boolean;
  paged?: boolean;
  transfer?: Transfer;
  overlayHost?: HTMLElement | null;
}

interface Anchor {
  entry: TranscriptTurn["entries"][number];
  index: number;
  y: number;
  top: number;
  line?: { range: Range; offset: number; fromRow: number };
  row: number;
}

// How far a step may go and still mount every row on its way.
const HOLD_VIEWS = 6;

type MeasuredRow = { index: number; siblings: DOMRect[] };

// Scroll capture can stop after the first fully visible sibling. Layout
// consumes the whole batch and reuses it after adjusting the scroll offset.
function* measureRows(root: HTMLElement, shift = 0, skip?: (turn: number) => boolean): Iterable<MeasuredRow> {
  for (const marker of root.querySelectorAll<HTMLElement>("[data-window-turn]")) {
    const siblings: DOMRect[] = [];
    const index = Number(marker.dataset.windowTurn);
    if (skip?.(index)) {
      yield { index, siblings };
      continue;
    }
    for (let row = marker.nextElementSibling; row && !row.hasAttribute("data-window-turn") && !row.hasAttribute("data-window-end");
      row = row.nextElementSibling) {
      const bounds = row.getBoundingClientRect();
      bounds.y -= shift;
      if (bounds.height > 0) siblings.push(bounds);
    }
    yield { index, siblings };
  }
}

// How far the mounted rows are from their place in the list while they stick to the view.
function stuck(root: HTMLElement, rowsTop?: number) {
  const start = root.querySelector("[data-window-start]")?.getBoundingClientRect().bottom ?? 0;
  return (rowsTop ?? root.querySelector("[data-window-rows]")?.getBoundingClientRect().top ?? start) - start;
}

// Device pixels that the browser paints ahead around the view.
const PAINTED_AHEAD = 300;

// The browser draws a scroll before any script hears of it, so a long step can show space where no row is mounted or painted
// yet. The rows follow such a step only as far as they are painted, and stick there until the next layout.
function stick(root: HTMLElement, ahead: number) {
  const rows = root.querySelector<HTMLElement>("[data-window-rows]");
  if (!rows) return;
  const view = root.getBoundingClientRect();
  const { top, bottom, height } = rows.getBoundingClientRect();
  const shift = stuck(root, top);
  const inset = (gap: number) => `${Math.min(0, Math.max(view.height - height, gap - ahead))}px`;
  rows.style.top = inset(top - shift - view.top);
  rows.style.bottom = inset(view.bottom - bottom + shift);
}

function capture(root: HTMLElement, turns: TranscriptTurn[], shift = stuck(root), rows = measureRows(root, shift), moved = 0, line = true): Anchor | undefined {
  const rect = root.getBoundingClientRect();
  const top = root.scrollTop;
  let fallback: Anchor | undefined;
  for (const { index, siblings } of rows) {
    const entry = turns[index]?.entries[0];
    if (!entry) continue;
    for (const [row, bounds] of siblings.entries()) {
      const y = bounds.top - moved - rect.top;
      if (y >= rect.height) break;
      const anchor = { index, row, entry, y, top };
      if (y >= 0 && bounds.bottom - moved <= rect.bottom) return anchor;
      if (bounds.bottom - moved > rect.top && (y <= 0 || !fallback)) fallback = anchor;
    }
  }
  if (line && fallback && fallback.y <= 0 && !shift) {
    const text = root.ownerDocument.caretRangeFromPoint?.(rect.left + rect.width / 2, rect.top + 12);
    if (text && root.contains(text.startContainer) && text.startContainer.nodeType === Node.TEXT_NODE) {
      const y = text.getBoundingClientRect().top - rect.top;
      fallback.line = { range: text, offset: text.startOffset, fromRow: y - fallback.y };
      fallback.y = y;
    }
  }
  return fallback;
}

function windowState() {
  return {
    previous: undefined as (ReturnType<TranscriptHeights["range"]> & { held: boolean }) | undefined,
    blocks: new WeakMap<object, number>(),
    selection: new TranscriptSelection(), snapshot: new LocalTranscriptRange(), heights: new TranscriptHeights(), turns: [] as TranscriptTurn[],
    copy: (_part?: [first: number, end?: number]) => ({ text: "", html: "" }),
    reveal: undefined as number | undefined,
    notice: undefined as TransferResult | undefined,
    origin: 0, top: 0, height: 800, lead: 0, ahead: PAINTED_AHEAD, pinned: true, layout: "", dragging: false,
    page: undefined as Direction | undefined,
    anchor: undefined as Anchor | undefined, target: undefined as number | undefined,
    frame: 0, restoring: true, locked: false,
    span: undefined as { first: number; last: number } | undefined, // Turns that stay mounted for a selection.
    shown: false, live: false,
  };
}

function rangeOf(state: ReturnType<typeof windowState>, count: number) {
  // The find bar can push a visible anchor outside the estimated paint margin.
  // Rendering and the layout check must agree on keeping that same row.
  const keep = state.pinned ? undefined : state.anchor?.index;
  // A targeted jump needs the original full measurement window to place an
  // unmeasured row that may itself be several viewports tall.
  const margin = state.target !== undefined || state.lead ? state.height : state.ahead;
  const range = state.heights.range(state.pinned ? state.heights.top(count) : state.top, state.height, state.origin, state.lead, keep, margin);
  const span = state.selection.whole(count) ? { first: 0, last: count } : state.span;
  if (!span) return { ...range, held: false };
  const first = Math.min(range.first, span.first);
  const end = Math.min(count, Math.max(range.end, span.last + 1));
  return { first, end, base: 0, before: state.heights.top(first), after: state.heights.top(count) - state.heights.top(end), held: true };
}

const views = new WeakMap<TranscriptView, ReturnType<typeof windowState>>();

// The tile still owns its view after the idle renderer unmounts. Only the
// progress of surviving blocks and the last copy receipt can carry over;
// the range, anchors and copy callback all reference the outgoing timeline.
export function retireTranscriptWindow(owner: TranscriptView) {
  const state = views.get(owner);
  if (state) views.set(owner, { ...windowState(), blocks: state.blocks, notice: state.notice });
}

export function useTranscriptWindow(
  options: WindowOptions | undefined, turns: TranscriptTurn[], scope: string, style: string,
  owner: TranscriptView, records?: readonly ScheduleRunRecord[], copy = (_part?: [first: number, end?: number]) => ({ text: "", html: "" }),
) {
  const viewport = options?.viewport;
  const hidden = options?.hidden;
  const transfer = options?.transfer;
  const state = useMemo(() => {
    if (!viewport) return;
    const saved = views.get(owner);
    if (saved) return saved;
    const next = windowState();
    views.set(owner, next);
    return next;
  }, [viewport, owner]);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // A ref on the ancestor viewport is attached after descendant layout effects.
  // Revisit it once in the mount commit before relying on scroll events.
  const element = viewport?.current;
  useLayoutEffect(() => {
    if (viewport && !element) redraw();
  }, [viewport, element]);
  if (state) {
    const previousTop = state.anchor && state.heights.top(state.anchor.index);
    // Schedule records can cross turn boundaries when the clock range moves.
    const moving = state.page && turns !== state.turns && !records?.length;
    if (moving) state.heights.movePage(state.turns, turns);
    state.snapshot.update(turns, records, i => { if (!moving) state.heights.forget(i); });
    if (!moving) state.heights.resize(turns.length);
    if (state.anchor && turns[state.anchor.index]?.entries[0] !== state.anchor.entry) {
      const prior = state.turns[state.anchor.index];
      // Turn reconciliation already matches surviving rows across prepends.
      const found = turns.findIndex(turn => turn.messageKey === prior.messageKey);
      if (found >= 0 && turns[found].entries[0]) {
        state.anchor.index = found;
        state.anchor.entry = turns[found].entries[0];
      } else state.anchor = undefined;
    }
    if (state.page && turns !== state.turns) {
      // An oversized page can leave no shared row. Open its edge next to the page just left.
      if (!state.anchor) {
        // A jump may beat the frame mounting the requested edge. Anchor on the
        // first surviving message, never the resume divider shared by all pages.
        const earlier = state.page === "earlier";
        const edge = earlier
          ? state.turns.find(turn => turn.entries[0] && turn.entries[0].kind !== "session_resume")
          : state.turns.at(-1);
        const entry = edge?.entries[0];
        const shared = entry && entry.kind !== "session_resume"
          ? turns.findLastIndex(turn => turn.entries[0] === entry) : -1;
        state.pinned = earlier && shared < 0;
        state.top = shared < 0 ? 0 : earlier
          ? state.heights.top(shared)
          : Math.max(0, state.heights.top(shared + 1) - state.height);
      }
      state.page = undefined;
    }
    // A hidden view skips layout. Track pending announcements without keeping
    // a second timeline alive after its pages have been released.
    if (state.turns !== turns) state.shown = false;
    state.turns = turns;
    state.selection.paged = !!options?.paged;
    state.copy = copy;
    if (state.anchor && previousTop !== undefined && !state.pinned) {
      state.top += state.heights.top(state.anchor.index) - previousTop;
    }
  }
  const enabled = state?.snapshot.supported;
  const range = enabled && state
    ? ((state.locked || hidden) && state.previous && state.previous.end <= turns.length ? state.previous
      : rangeOf(state, turns.length))
    : undefined;

  useLayoutEffect(() => {
    const root = element;
    if (!root || !state || !enabled || hidden) return;
    return bindTranscriptSelection(root, () => state.turns, scope, transfer, result => {
      state.notice = result;
      redraw();
    }, state.selection, index => windowNavigation(root)?.around(index), (first, last) => {
      if (first === state.span?.first && last === state.span?.last) return;
      state.span = first === undefined || last === undefined ? undefined : { first, last };
      if (!state.selection.whole(state.turns.length)) flushSync(redraw);
    }, part => state.copy(part));
  }, [state, element, enabled, scope, transfer, hidden]);

  useLayoutEffect(() => {
    const root = element;
    const win = root?.ownerDocument.defaultView;
    if (!state || !root || !win || !enabled || hidden) return;
    const old = root.style.overflowAnchor;
    root.style.overflowAnchor = "none";
    const frame = () => {
      if (state.frame) return;
      state.frame = win.requestAnimationFrame(() => {
        state.frame = 0;
        // Mount the rows before this frame is painted.
        if (root.clientHeight) flushSync(redraw);
      });
    };
    let time = performance.now();
    // Home or End was pressed, and no scroll has answered it yet.
    let edge = 0;
    const key = (event: Event) => {
      const { key, metaKey, shiftKey, altKey, defaultPrevented, target } = event as KeyboardEvent;
      const typing = (target as Element | null)?.closest?.("textarea,input,select,[contenteditable=true]");
      edge = event.type !== "keydown" || defaultPrevented || shiftKey || altKey || typing ? 0
        : key === "Home" || (metaKey && key === "ArrowUp") ? -1 : key === "End" || (metaKey && key === "ArrowDown") ? 1 : 0;
    };
    const scroll = () => {
      if (!root.clientHeight) return;
      if (state.locked && state.anchor) {
        root.scrollTop = state.anchor.top;
        return;
      }
      const now = performance.now();
      const requested = state.selection.limit(state.top - state.origin, root.scrollTop, state.height);
      if (requested !== root.scrollTop) root.scrollTop = requested;
      const delta = root.scrollTop + state.origin - state.top;
      if (Math.abs(delta) < 1) return;
      const jump = Math.sign(delta) === edge && state.previous && state.previous.end - state.previous.first < state.turns.length;
      edge = 0;
      if (jump) {
        // The browser animates to the end that it knew when the key went down. The rows measured on the way move that end.
        flushSync(() => delta < 0 ? navigate(-1) : navigate());
        return;
      }
      state.target = undefined;
      const revealed = state.reveal !== undefined;
      state.reveal = undefined;
      state.pinned = root.scrollHeight - root.clientHeight - root.scrollTop <= CHAT_BOTTOM_THRESHOLD_PX
        && state.origin + root.scrollHeight >= state.heights.top(state.turns.length) - CHAT_BOTTOM_THRESHOLD_PX;
      state.top = state.origin + root.scrollTop;
      // Any mounted row still in view holds its place while the rows around it are measured. A step past the
      // mounted rows keeps its distance to the last one held: estimates would move the text by another amount.
      // A farther jump keeps the requested position. The very top stays the top while the turns above are
      // still to be mounted.
      const held = state.anchor && { ...state.anchor, y: state.anchor.y - delta, top: root.scrollTop };
      state.anchor = state.top <= 0 && state.previous?.first !== 0 ? undefined : capture(root, state.turns)
        ?? (held && !state.dragging && Math.abs(held.y) <= HOLD_VIEWS * state.height ? held : undefined);
      const travel = 34 * Math.abs(delta) / Math.max(1, now - time);
      state.lead = travel <= state.ahead ? 0 : Math.sign(delta) * Math.min(3, Math.ceil(travel / state.height));
      time = now;
      if (!revealed && !state.dragging && !state.selection.dragging && state.previous && !state.frame) {
        const next = rangeOf(state, state.turns.length);
        if (next.first === state.previous.first && next.end === state.previous.end && next.base === state.origin) return stick(root, state.ahead);
      }
      frame();
    };
    const navigate = (index?: number, reveal = false) => {
      if (state.locked) return;
      state.reveal = reveal ? index : undefined;
      state.pinned = index === undefined;
      state.anchor = undefined;
      state.target = index === -1 ? undefined : index;
      state.top = state.heights.top(index === undefined ? state.turns.length : locateTurn(state.turns, index));
      state.restoring = true;
      redraw();
    };
    const preparePage = (applying: boolean, direction: Direction) => {
      if (state.locked) return false;
      if (applying) {
        // The end of a page is not the end of the conversation. Keep a visible row across the
        // replacement even if the browser clamps scrollTop when a page above it is evicted.
        state.page = direction;
        // The jump to the old boundary is not a velocity sample for the newly loaded rows.
        state.lead = 0;
        // The resume divider is shared by every page. It must not displace a surviving message.
        const shift = stuck(root);
        const rows = measureRows(root, shift, i => state.turns[i]?.entries[0]?.kind === "session_resume");
        state.anchor = capture(root, state.turns, shift, rows);
        state.pinned = false;
        state.restoring = true;
        state.target = state.reveal = undefined;
      }
      return true;
    };
    const disconnect = connectWindow(root, {
      pinned: () => state.pinned, latest: () => navigate(), around: navigate, preparePage,
      mountedEdge: direction => {
        const range = state.previous;
        if (!range) return;
        return direction === "earlier" ? state.turns[range.end - 1]?.entries.at(-1) : state.turns[range.first]?.entries[0];
      },
    });
    const observer = win.ResizeObserver && new win.ResizeObserver(frame);
    observer?.observe(root);
    const column = root.querySelector('[role="log"]');
    if (column) observer?.observe(column);
    state.shown = true;
    state.live = false;
    const drag = (event: Event) => {
      if (event.type === "pointerdown" && !(event.target as Element)?.closest('[data-radix-scroll-area-thumb],[data-orientation="vertical"]')) return;
      if (event.type !== "pointerdown" && !state.dragging) return;
      state.dragging = event.type === "pointerdown";
      frame();
    };
    const lock = (event: Event) => {
      state.locked = event.type === "compositionstart" || event.type === "dragstart";
      frame();
    };
    const settled = () => {
      if (!state.lead || state.dragging || state.locked || state.selection.dragging || root.contains(root.ownerDocument.activeElement)) return;
      state.lead = 0;
      frame();
    };
    const container = root.parentElement;
    root.addEventListener("scroll", scroll, { passive: true });
    root.addEventListener("scrollend", settled);
    for (const name of ["keydown", "wheel", "pointerdown"]) win.addEventListener(name, key, { passive: true });
    container?.addEventListener("pointerdown", drag, true);
    win.addEventListener("pointerup", drag);
    win.addEventListener("pointercancel", drag);
    for (const name of ["compositionstart", "compositionend", "dragstart", "dragend"]) root.addEventListener(name, lock);
    win.addEventListener("resize", frame);
    root.ownerDocument.fonts?.addEventListener("loadingdone", frame);
    return () => {
      observer?.disconnect();
      disconnect();
      win.cancelAnimationFrame(state.frame);
      state.frame = 0;
      state.restoring = true;
      state.locked = state.dragging = false;
      column?.removeAttribute("aria-live");
      root.style.overflowAnchor = old;
      root.removeEventListener("scroll", scroll);
      root.removeEventListener("scrollend", settled);
      for (const name of ["keydown", "wheel", "pointerdown"]) win.removeEventListener(name, key);
      container?.removeEventListener("pointerdown", drag, true);
      win.removeEventListener("pointerup", drag);
      win.removeEventListener("pointercancel", drag);
      win.removeEventListener("resize", frame);
      root.ownerDocument.fonts?.removeEventListener("loadingdone", frame);
      for (const name of ["compositionstart", "compositionend", "dragstart", "dragend"]) root.removeEventListener(name, lock);
    };
  }, [state, element, hidden, enabled]);

  useLayoutEffect(() => {
    const root = element;
    if (!range || !state || !root || hidden) return;
    const grown = state.span && state.previous && (range.first < state.previous.first || range.end > state.previous.end);
    state.previous = range;
    if (!root.clientHeight) return;
    state.selection.onLayout?.();
    const column = root.querySelector<HTMLElement>('[role="log"]') ?? root;
    const win = root.ownerDocument.defaultView;
    if (!win) return;
    const css = win.getComputedStyle(column);
    state.ahead = PAINTED_AHEAD / (win.devicePixelRatio || 1);
    const layout = [style, column.clientWidth, css.font, css.lineHeight, win.devicePixelRatio, win.visualViewport?.scale].join(":");
    if (layout !== state.layout) {
      state.layout = layout;
      state.heights = new TranscriptHeights();
      state.heights.resize(turns.length);
    }
    const mounted = root.querySelector<HTMLElement>("[data-window-rows]");
    if (mounted) mounted.style.top = mounted.style.bottom = "auto"; // Measure the rows in their place.
    // A selection or short conversation can hold the whole history. Away from the view one measurement of each will do
    // while the first and the last of them are as far apart as measured. The last turn can be growing.
    const reuseHeights = state.span || (range.held && state.pinned && state.target === undefined);
    const near = reuseHeights && state.heights.range(state.pinned ? state.heights.top(turns.length) : state.top, state.height, 0, 0,
      state.pinned ? undefined : state.anchor?.index);
    const end = root.querySelector("[data-window-end]")?.getBoundingClientRect().top;
    const measure = (skip?: (turn: number) => boolean) => {
      const rows = Array.from(measureRows(root, 0, skip));
      let next = end;
      for (let i = rows.length - 1; i >= 0; i--) {
        const y = rows[i].siblings[0]?.top;
        if (next !== undefined && y !== undefined) state.heights.measure(range.first + i, next - y);
        if (y !== undefined || skip) next = y;
      }
      return rows;
    };
    let rows = measure(near ? (turn => (turn < near.first || turn >= near.end) && turn > range.first && turn < turns.length - 1
      && state.heights.has(turn)) : undefined);
    const start = rows[0]?.siblings[0]?.top;
    if (near && start !== undefined && end !== undefined
      && Math.abs(end - start - state.heights.top(range.end) + state.heights.top(range.first)) >= 1) rows = measure();
    state.height = root.clientHeight;
    const anchor = state.anchor;
    const top = root.scrollTop;
    let held: Anchor | undefined;
    if (state.target !== undefined) {
      const target = findHit(root, state.target);
      const y = target?.getBoundingClientRect().top ?? rows[locateTurn(turns, state.target) - range.first]?.siblings[0]?.top;
      if (y !== undefined) {
        const inset = parseFloat(root.style.scrollPaddingTop) || 0;
        root.scrollTop += y - root.getBoundingClientRect().top - inset
          - Math.max(0, (state.height - inset - (target?.offsetHeight ?? 0)) / 2);
        state.target = undefined;
      }
    } else if (state.pinned) {
      root.scrollTop = root.scrollHeight;
    } else if (anchor && (state.restoring || Math.abs(top - anchor.top) < 1)) {
      const marker = rows[anchor.index - range.first];
      // Replacing a streaming text node moves its live Range to the parent,
      // and writing nodeValue can reset the offset to zero. If that happens
      // restore the row relative to its own previous position, not the caret.
      const line = anchor.line;
      const rowTop = marker?.siblings[anchor.row]?.top;
      const valid = line && line.range.startContainer.nodeType === Node.TEXT_NODE
        && line.range.startOffset === line.offset && root.contains(line.range.startContainer);
      const y = valid ? line.range.getBoundingClientRect().top : rowTop;
      if (y !== undefined) {
        const prior = valid ? anchor.y : anchor.y - (line?.fromRow ?? 0);
        root.scrollTop += y - root.getBoundingClientRect().top - prior;
        held = valid && rowTop !== undefined
          ? { ...anchor, line: { ...line, fromRow: y - rowTop } }
          : { index: anchor.index, row: anchor.row, entry: anchor.entry, top, y: prior };
      } else root.scrollTop = state.top - range.base;
    } else if (state.restoring || state.origin !== range.base) root.scrollTop = state.top - range.base;
    state.restoring = false;
    state.origin = range.base;
    // The DOM still has the old spacer. Zoom, font changes and evicted
    // corrections can shift the logical start of this window by many screens.
    // Translate through the mounted first row before locating the next range.
    state.top = state.heights.top(range.first) + root.scrollTop - range.before;
    // The end needs no line of text to hold on to, and a line held in place stays the one. Looking one up lays out again.
    // A long step leaves its line far outside the view. The next range would drop that row and a redraw would mount it again.
    state.anchor = held?.line && Math.abs(held.y) < state.height ? { ...held, top: root.scrollTop }
      : capture(root, turns, 0, rows, root.scrollTop - top, !state.pinned) ?? (held && { ...held, top: root.scrollTop });
    if (range.first > 0 || range.end < turns.length) stick(root, state.ahead);
    // Rows that a scroll mounts are not news. Rows that arrive while the end is in view are.
    state.live = state.pinned && ((state.live && !grown) || !state.shown);
    state.shown = true;
    column.setAttribute("aria-live", state.live || (!state.span && range.first === 0 && range.end === turns.length) ? "polite" : "off");
    const updated = rangeOf(state, turns.length);
    if (!state.locked && (updated.first !== range.first || updated.end !== range.end
      || Math.abs(updated.before - range.before) >= 1 || Math.abs(updated.after - range.after) >= 1)) redraw();
  });

  if (!state || !range) return;
  const index = state.heights.address(state.top);
  const entry = turns[index]?.entries[0];
  const date = state.dragging && entry && "createdAt" in entry && entry.createdAt ? new Date(entry.createdAt).toLocaleDateString() : "";
  const last = turns[turns.length - 1];
  return { ...range, blocks: state.blocks, firstRecord: state.snapshot.firstRecord(range.first),
    reveal: state.reveal, notice: state.notice, dismiss: () => { state.notice = undefined; redraw(); },
    show: () => {
      if (state.notice?.ok && state.notice.receipt) void transfer?.({ action: "show", sessionId: scope, receipt: state.notice.receipt });
    },
    indicator: state.dragging ? [date, `${Math.round((index + 1) * 100 / turns.length)}%`,
      `${turns[index].start + 1} / ${last.start + last.entries.length}`].join(" · ") : undefined };
}
