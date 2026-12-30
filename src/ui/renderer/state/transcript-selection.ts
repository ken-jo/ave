import { COPY_FILE_BYTES, type Transfer, type TransferResult } from "../../../shared/transcript-blocks.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";

interface Point { turn: number; offset: number }
/** One content for the clipboard, plain and formatted. */
export interface CopyText { text: string; html: string }
interface Projection { revision: TranscriptTurn; text: string; changed?: boolean }
/** An end of a selection with the text that its offset was counted in. */
interface End extends Point { text: string }

const WHOLE_TURNS = 30;

/** Whether an offset is the same place in this text: only after the same characters. */
function holds(text: string, end: { text: string; offset: number }) {
  return text.startsWith(end.text.slice(0, end.offset));
}

// Keep the logical selection in memory with its view, independent of the
// lifetime of a mounted viewport or of the browser's native selection.
export class TranscriptSelection {
  // A small slice of a paged conversation is still a window. Use the same
  // rule for mounting, retaining selections and copying across missing rows.
  paged = false;
  whole(turnCount: number) {
    return !this.paged && turnCount <= WHOLE_TURNS;
  }

  readonly rows = new Map<number, Projection>();
  anchor?: Point;
  focus?: Point;
  retained = false;
  dragging = false;
  onLayout?: () => void;
  private dragTop?: number;

  // During a drag visit overlapping windows even when native auto-scroll
  // jumps several screens between frames. Only the rendered, masked text
  // can tell us what was actually expanded in this view.
  limit(top: number, requested: number, height: number) {
    if (!this.dragging || !this.anchor) return requested;
    // Multiple native scroll events can arrive before one layout. All of
    // them share the last projected frame's budget.
    this.dragTop ??= top;
    const delta = requested - this.dragTop;
    return this.dragTop + Math.sign(delta) * Math.min(Math.abs(delta), height / 2);
  }

  projected() {
    this.dragTop = undefined;
  }

  // Keep the pinned display only for the selected interval. Scrolling a
  // settled selection through history must not retain every intervening turn.
  trim() {
    if (this.dragging || !this.anchor || !this.focus) return;
    const start = Math.min(this.anchor.turn, this.focus.turn);
    const end = Math.max(this.anchor.turn, this.focus.turn);
    for (const turn of this.rows.keys()) if (turn < start || turn > end) this.rows.delete(turn);
  }

  clear() {
    this.rows.clear();
    this.projected();
    this.anchor = this.focus = undefined;
    this.retained = this.dragging = false;
  }
}

/** Display text that is not laid out, such as the rest of a long result or a closed pasted text, by its placeholder. */
export const unshownText = new WeakMap<Node, string>();

interface Run { node: Text; turn: number; offset: number }

function sameRevision(saved: TranscriptTurn, current: TranscriptTurn | undefined) {
  return !!saved && (saved === current || (!!current && saved.start === current.start && saved.active === current.active
    && saved.entries.length === current.entries.length && saved.entries.every((entry, i) => entry === current.entries[i])));
}

function compare(a: Point, b: Point) {
  return a.turn - b.turn || a.offset - b.offset;
}

// The map is scoped to a single selection. Never substitute a raw tool result,
// a hidden step or a freshly rendered revision for a missing displayed run.
export function selectedText(
  turns: TranscriptTurn[], rows: Map<number, Projection>, anchor: Point, focus: Point,
) {
  const [from, to] = compare(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
  const text: string[] = [];
  for (let i = from.turn; i <= to.turn; i++) {
    const row = rows.get(i);
    // Of an answer still being written, the selected text is what was there when it was selected.
    const written = row?.revision.active && row.revision.messageKey === turns[i]?.messageKey;
    if (!row || (!written && (row.changed || !sameRevision(row.revision, turns[i])))) return;
    const start = i === from.turn ? from.offset : 0;
    const end = i === to.turn ? to.offset : row.text.length;
    if (start < 0 || end > row.text.length || start > end) return;
    text.push(row.text.slice(start, end));
  }
  return text.join("\n");
}

const UNSELECTED = "button:not([data-file-mention]),textarea,script,style,[hidden],[aria-hidden=true],.hidden,.sr-only,.select-none,details:not([open])>:not(summary)";

function rowsAfter(marker: Element) {
  const found: Element[] = [];
  for (let row = marker.nextElementSibling; row && !row.hasAttribute("data-window-turn") && !row.hasAttribute("data-window-end");
    row = row.nextElementSibling) found.push(row);
  return found;
}

/** The text of rows as a selection of them gives it. */
export function read(elements: Element[], turn = 0) {
  const runs: Run[] = [];
  let text = "";
  // Asking the growing text for its end would copy all of it each time.
  let last = "\n";
  const add = (more: string) => {
    text += more;
    last = more.at(-1) ?? last;
  };
  let filled = false;
  let block: Element | null = null;
  for (const row of elements) {
    if (row.closest(UNSELECTED)) continue;
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, node =>
      node.nodeType === Node.ELEMENT_NODE && !unshownText.has(node) && (node as Element).matches(UNSELECTED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      // A placeholder can be filled in for the copy already.
      if (!parent || unshownText.has(parent)) continue;
      const unshown = unshownText.get(node);
      if (unshown) filled = true;
      add(unshown ?? "");
      if (node.nodeName === "BR") add("\n");
      // Separate rows and cells by element: an empty cell has no text node.
      if (node.nodeName === "TR" && last !== "\n") add("\n");
      if (node.nodeName === "TD" || node.nodeName === "TH") {
        if ((node as Element).previousElementSibling) add("\t");
        block = node as Element;
      }
      // The line ends between list items or table rows are not shown.
      if (node.nodeType !== Node.TEXT_NODE || /^(UL|OL|TABLE|THEAD|TBODY|TR)$/.test(parent.nodeName)) continue;
      const next = parent.closest("div,p,li,pre,td,th,h1,h2,h3,h4,h5,h6,blockquote");
      if (block && next !== block && last !== "\n") add("\n");
      block = next;
      runs.push({ node: node as Text, turn, offset: text.length });
      add(node.nodeValue ?? "");
    }
  }
  return { runs, text, filled };
}

/** Reads the mounted turns. A text saved before is only marked while it differs, unless `renew` lets the current one replace it. */
function project(root: HTMLElement, turns: TranscriptTurn[], rows: Map<number, Projection>, include?: (turn: number) => boolean,
  renew?: (turn: number, text: string, saved: Projection) => boolean) {
  const all: Run[] = [];
  for (const marker of root.querySelectorAll<HTMLElement>("[data-window-turn]")) {
    const turn = Number(marker.dataset.windowTurn);
    if (include && !include(turn)) continue;
    const { runs, text } = read(rowsAfter(marker), turn);
    for (const run of runs) all.push(run);
    const saved = rows.get(turn);
    if (turns[turn] && (!saved || renew?.(turn, text, saved))) rows.set(turn, { revision: turns[turn], text });
    else if (saved) saved.changed = saved.text !== text;
  }
  return all;
}

/** Text without formatting of its own, for the formatted side of a copy. */
function plain(text: string): CopyText {
  const paragraph = document.createElement("p");
  paragraph.style.whiteSpace = "pre-wrap";
  paragraph.textContent = text;
  return { text, html: text && paragraph.outerHTML };
}

function join(pieces: (CopyText | undefined)[]): CopyText {
  const filled = pieces.filter(piece => !!piece?.text) as CopyText[];
  return { text: filled.map(({ text }) => text).join("\n\n"), html: filled.map(({ html }) => html).join("") };
}

/** The rows of one turn from a place in their text on, or up to it. */
function part(elements: Element[], offset: number, after: boolean): CopyText {
  const { runs, text, filled } = read(elements, 0);
  const slice = after ? text.slice(offset) : text.slice(0, offset);
  const run = runs.findLast(item => item.offset <= offset);
  if (filled || !run) return plain(slice);
  const host = document.createElement("div");
  let passed = false;
  for (const row of elements) {
    if (!row.contains(run.node)) {
      if (passed === after) host.append(row.cloneNode(true));
      continue;
    }
    passed = true;
    const range = document.createRange();
    range.selectNodeContents(row);
    const at = Math.min(run.node.length, offset - run.offset);
    if (after) range.setStart(run.node, at);
    else range.setEnd(run.node, at);
    const shell = row.cloneNode(false) as Element;
    shell.append(range.cloneContents());
    host.append(shell);
  }
  for (const node of host.querySelectorAll(UNSELECTED)) node.remove();
  return { text: slice, html: host.innerHTML };
}

// Track just the flag while a hidden tile has no DOM listeners. Its view owns the selected rows.
const detachedSelections = new WeakSet<HTMLElement>();
const bound = new Map<HTMLElement, { state: TranscriptSelection; copy: () => CopyText | undefined }>();

/** Protect this viewport only. A selection can outlive the native range when a selected row is virtualized. */
export function hasTranscriptSelection(root: HTMLElement): boolean {
  const state = bound.get(root)?.state;
  if (state?.dragging || state?.retained || detachedSelections.has(root)) return true;
  const selection = root.ownerDocument.getSelection();
  return !!selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(root);
}

/** Whether a transcript in view holds a selection that the browser no longer has, because rows of it left the page. */
export function holdsSelection() {
  return [...bound].some(([root, { state }]) => root.clientHeight > 0 && state.retained && state.anchor && state.focus);
}

/** The spacers of turns that the browser's selection covers and that are not mounted. */
function gapsOf(root: HTMLElement) {
  const selection = root.ownerDocument.getSelection();
  if (!root.clientHeight || !selection?.rangeCount || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  return [...root.querySelectorAll<HTMLElement>("[data-window-start],[data-window-end]")]
    .filter(gap => gap.getBoundingClientRect().height > 0 && range.intersectsNode(gap));
}

/** The content of a selection that covers turns out of the page. Each transcript gives its own, and the text around them comes from
 * the page: it is read once with a mark in the place of each transcript. Undefined if an end has no place in a transcript. */
function copyAround(selection: Selection): CopyText | undefined {
  const parts = [...bound].flatMap(([root, { copy }], index) => {
    const [gap] = gapsOf(root);
    return gap ? [{ root, copy, gap, rows: root.querySelector<HTMLElement>("[data-window-rows]"), mark: `\uE000${index}\uE000` }] : [];
  });
  for (const { gap, rows, mark } of parts) {
    if (rows) rows.style.visibility = "hidden";
    gap.textContent = mark;
  }
  const all = selection.toString();
  for (const { gap, rows } of parts) {
    if (rows) rows.style.visibility = "";
    gap.textContent = "";
  }
  // Every second piece is the number of a mark.
  const pieces = all.trim().split(/\s*\uE000(\d+)\uE000\s*/).map((text, i) =>
    i % 2 ? parts.find(({ mark }) => mark === `\uE000${text}\uE000`)?.copy() : plain(text));
  return pieces.includes(undefined) ? undefined : join(pieces);
}

export function bindTranscriptSelection(
  root: HTMLElement, turns: () => TranscriptTurn[], sessionId: string, transfer: Transfer | undefined,
  notify: (result: TransferResult) => void, state: TranscriptSelection, around: (entry: number) => void,
  mount: (first?: number, last?: number) => void, copy: (part?: [first: number, end?: number]) => CopyText,
) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return;
  const events = new win.AbortController();
  const options = { capture: true, signal: events.signal };
  const { rows } = state;
  let pending: { turn: number; forward: boolean } | undefined;
  let pointer: PointerEvent | undefined;
  let frame = 0;
  let highlight: Highlight | undefined;
  // Where the last click put the caret. A click with Shift selects from there, however far the view has moved since.
  let caret: { message: string; elements: Element[]; node: Node | null; at: number; data: string; end?: End } | undefined;
  // Where a click with Shift starts from while that row is not mounted, with the row as it was.
  let origin: End & { message: string; elements: Element[] } | undefined;
  let clicked: typeof origin;
  let pressed = false;
  // Every row is in the page for the length of a copy.
  let copying = false;
  // Turns that stay mounted for the browser's selection.
  let kept: [first?: number, last?: number] = [];
  const keep = (...span: typeof kept) => {
    kept = span;
    mount(...span);
  };
  const short = () => state.whole(turns().length);
  const mounted = (turn: number) => !!root.querySelector(`[data-window-turn="${turn}"]`);
  // The browser writes the line ends of the system. It leaves those of a text that a page sets.
  const write = (data: DataTransfer, { text, html }: { text: string; html?: string }) => {
    data.setData("text/plain", win.navigator.platform.startsWith("Win") ? text.replace(/\r?\n/g, "\r\n") : text);
    if (html) data.setData("text/html", html);
  };
  const fail = () => notify({ ok: false, error: "transfer-failed" });
  const detach = () => {
    if (highlight && win.CSS.highlights.get("transcript-selection") === highlight) win.CSS.highlights.delete("transcript-selection");
    highlight = origin = undefined;
    pending = pointer = undefined;
    state.dragging = false;
    win.cancelAnimationFrame(frame);
    frame = 0;
  };
  const clear = () => { detach(); clicked = undefined; state.clear(); };
  const paint = (runs: Run[]) => {
    const { anchor, focus } = state;
    if (!anchor || !focus || !win.CSS?.highlights || !win.Highlight) return;
    const [from, to] = compare(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
    highlight = new win.Highlight();
    for (const run of runs) {
      const saved = rows.get(run.turn);
      if (run.turn < from.turn || run.turn > to.turn || !saved || saved.changed || !sameRevision(saved.revision, turns()[run.turn])) continue;
      const start = from.turn === run.turn ? Math.max(0, from.offset - run.offset) : 0;
      const end = to.turn === run.turn ? Math.min(run.node.length, to.offset - run.offset) : run.node.length;
      if (start >= end) continue;
      const range = doc.createRange();
      range.setStart(run.node, start);
      range.setEnd(run.node, end);
      highlight.add(range);
    }
    win.CSS.highlights.set("transcript-selection", highlight);
  };
  /** Text after the last turn, such as a notice, is always in the page and counts as outside of the conversation. */
  const inTurns = (node: Node | null) => !!node && root.contains(node)
    && !((root.querySelector("[data-window-end]")?.compareDocumentPosition(node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING);
  const point = (runs: Run[], node: Node | null, offset: number, start = true) => {
    const run = runs.find(candidate => candidate.node === node);
    if (run) return { turn: run.turn, offset: run.offset + offset };
    // Native selection may end between elements, or in one without text of its own. The offset then
    // counts children, not characters. Resolve toward the selected text.
    if (!node || !inTurns(node) || node === root || node === root.querySelector('[role="log"]')) return;
    const boundary = doc.createRange();
    boundary.setStart(node, offset);
    boundary.collapse(true);
    const eligible = (item: Run) => boundary.comparePoint(item.node, 0) === (start ? 1 : -1);
    const edge = start ? runs.find(eligible) : runs.findLast(eligible);
    return edge && { turn: edge.turn, offset: edge.offset + (start ? 0 : edge.node.length) };
  };
  const turnOf = (node: Node | null) => {
    if (!node || !inTurns(node)) return -1;
    return Number([...root.querySelectorAll<HTMLElement>("[data-window-turn]")]
      .findLast(marker => marker.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)?.dataset.windowTurn ?? -1);
  };
  const elementsOf = (turn: number) => {
    const marker = root.querySelector(`[data-window-turn="${turn}"]`);
    return marker ? rowsAfter(marker) : [];
  };
  // Of a selection that ends in a turn: that turn from the page, the ones between from their messages.
  const covered = (): CopyText | undefined => {
    const range = doc.getSelection()?.getRangeAt(0);
    const reaches = (gap: Element | null) => !!gap && !!range?.isPointInRange(gap, 0);
    const runs = project(root, turns(), new Map());
    const place = (node: Node | undefined, offset = 0, after = false) => node && root.contains(node) ? point(runs, node, offset, after) : undefined;
    const from = place(range?.startContainer, range?.startOffset, true);
    const to = place(range?.endContainer, range?.endOffset);
    // An end without a place has to be outside of all turns.
    if (!from && !reaches(root.querySelector("[data-window-start]"))) return;
    if (!to && !reaches(root.querySelector("[data-window-end]"))) return;
    if (!from && !to) return copy();
    return join([from && part(elementsOf(from.turn), from.offset, true), copy([from ? from.turn + 1 : 0, to?.turn]),
      to && part(elementsOf(to.turn), to.offset, false)]);
  };
  detachedSelections.delete(root);
  bound.set(root, { state, copy: covered });
  // Of a selection from a click to a far click with Shift.
  const between = (from: Point & { elements: Element[] }, to: Point): CopyText => {
    const back = to.turn < from.turn;
    const elements = elementsOf(to.turn);
    const saved = rows.get(to.turn)?.text ?? "";
    const text = back ? saved.slice(to.offset) : saved.slice(0, to.offset);
    const shown = part(elements, to.offset, back);
    // A turn that changed since keeps its selected text.
    const end = shown.text === text ? shown : plain(text);
    const pieces = [part(from.elements, from.offset, !back), copy([Math.min(from.turn, to.turn) + 1, Math.max(from.turn, to.turn)]), end];
    return join(back ? pieces.reverse() : pieces);
  };
  const capture = () => {
    const selection = doc.getSelection();
    if (root.clientHeight && selection?.isCollapsed) keep();
    else if (root.clientHeight && selection && inTurns(selection.anchorNode) !== inTurns(selection.focusNode)) {
      // One end is a place in a turn, which has to stay. The turns next to it let a key move that end.
      const turn = Math.max(turnOf(selection.anchorNode), turnOf(selection.focusNode));
      if (turn >= 0) keep(Math.max(0, turn - 1), turn + 1);
      // The browser has this selection. An end saved on the way there is not one of it.
      if (!pointer && !state.retained) state.anchor = state.focus = undefined;
    }
    if (copying || state.retained || !root.clientHeight || !selection || !inTurns(selection.anchorNode)) return;
    if (selection.isCollapsed) {
      if (!pointer && state.anchor && mounted(state.anchor.turn)) clear();
      return;
    }
    if (short()) {
      // Nothing leaves the page. Should the conversation outgrow that, the turns selected stay.
      const [from, to] = [turnOf(selection.anchorNode), turnOf(selection.focusNode)];
      state.clear();
      if (from >= 0 && to >= 0) keep(Math.min(from, to), Math.max(from, to));
      return;
    }
    // Both ends are counted now, so the texts are saved as they are now.
    const runs = project(root, turns(), rows, undefined, () => true);
    const range = selection.getRangeAt(0);
    const forward = range.startContainer === selection.anchorNode && range.startOffset === selection.anchorOffset;
    const start = point(runs, selection.anchorNode, selection.anchorOffset, forward);
    const end = point(runs, selection.focusNode, selection.focusOffset, !forward);
    if (start && end) {
      state.anchor = origin ?? start;
      if (origin) rows.set(origin.turn, { revision: turns()[origin.turn], text: origin.text });
      state.focus = end;
      // The selection is saved now and needs no rows.
      if (kept.length) keep();
    }
    state.trim();
    if (origin) {
      clicked = origin;
      origin = undefined;
      refresh();
    }
  };
  const refresh = () => {
    const { anchor, focus } = state;
    if (!anchor || !focus || !root.clientHeight) return;
    const first = Math.min(anchor.turn, focus.turn);
    const last = Math.max(anchor.turn, focus.turn);
    const runs = project(root, turns(), rows, turn =>
      state.dragging || turn === pending?.turn || (turn >= first && turn <= last));
    if (pending) {
      const next = rows.get(pending.turn);
      if (next) {
        state.focus = { turn: pending.turn, offset: pending.forward ? 0 : next.text.length };
        pending = undefined;
        state.trim();
      }
    }
    if (!runs.some(run => run.turn === anchor?.turn) || !runs.some(run => run.turn === focus?.turn)) state.retained = true;
    if (state.retained) paint(runs);
  };
  const extend = () => {
    frame = 0;
    if (!pointer || !state.anchor || !root.clientHeight) return;
    const bounds = root.getBoundingClientRect();
    const y = pointer.clientY;
    const dy = y < bounds.top + 16 ? -24 : y > bounds.bottom - 16 ? 24 : 0;
    if (dy) root.scrollTop += dy;
    const caret = doc.caretRangeFromPoint?.(pointer.clientX, Math.max(bounds.top + 4, Math.min(y, bounds.bottom - 4)));
    if (caret && state.retained) {
      const { anchor } = state;
      const runs = project(root, turns(), rows, undefined, (turn, text, { text: saved }) =>
        turn !== anchor.turn || holds(text, { text: saved, offset: anchor.offset }));
      const place = point(runs, caret.startContainer, caret.startOffset);
      // Both ends of one turn are counted in the same text.
      if (place && !rows.get(place.turn)?.changed) state.focus = place;
      paint(runs);
    }
    if (dy) frame = win.requestAnimationFrame(extend);
  };
  // The browser's own selection, from one end to another. Its rows and those up to the view are mounted for it.
  // False if the text before an end is not the one that it was counted in.
  const select = (from: End, to: End) => {
    keep(Math.min(from.turn, to.turn), Math.max(from.turn, to.turn));
    const [start, end] = [from, to].map(item => {
      const { runs, text } = read(elementsOf(item.turn), item.turn);
      const { offset } = item;
      const run = holds(text, item) ? runs.findLast(run => run.offset <= offset) : undefined;
      return run && { node: run.node, offset: Math.min(run.node.length, offset - run.offset) };
    });
    if (start && end) doc.getSelection()?.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
    return !!start && !!end;
  };
  const secondary = (event: PointerEvent) => event.button > 0 || (event.ctrlKey && win.navigator.platform.startsWith("Mac"));
  doc.addEventListener("pointerdown", event => {
    if (secondary(event)) {
      // The menu needs a selection of the browser. The rows of the kept one that are mounted will do: Copy takes the text kept.
      const place = root.clientHeight && state.retained && root.contains(event.target as Node)
        ? doc.caretRangeFromPoint?.(event.clientX, event.clientY) : undefined;
      const painted = place && highlight ? [...highlight] as Range[] : [];
      if (!painted.some(range => place && range.isPointInRange(place.startContainer, place.startOffset))) return;
      const [first, last] = [painted[0], painted[painted.length - 1]];
      doc.getSelection()?.setBaseAndExtent(first.startContainer, first.startOffset, last.endContainer, last.endOffset);
      return;
    }
    pressed = true;
    if (!root.clientHeight) return;
    clear();
    if (!event.shiftKey || !caret || short() || !root.contains(event.target as Node)) return;
    const { message, node, at, data } = caret;
    const turn = turns().findIndex(item => item.messageKey === message);
    const shown = elementsOf(turn);
    const elements = shown.length ? shown : caret.elements;
    const selection = doc.getSelection();
    // What the turn shows above the caret can have changed since the click.
    const { runs: own, text } = read(elements);
    const run = own.find(item => item.node === node && holds(item.node.data, { text: data, offset: at }));
    const end = run ? { turn, text, offset: run.offset + at } : caret.end && { ...caret.end, turn };
    if (turn < 0 || !end || !holds(text, end)) {
      // The place is lost: this click starts anew.
      caret = undefined;
      selection?.removeAllRanges();
      return;
    }
    const runs = project(root, turns(), new Map());
    const held = selection && point(runs, selection.anchorNode, selection.anchorOffset);
    // The browser extends its selection from the caret, and loses the caret with its row.
    if (held?.turn === turn && held.offset === end.offset) return;
    if (shown.length || !inTurns(event.target as Node)) {
      if (!select(end, end)) {
        caret = undefined;
        selection?.removeAllRanges();
      }
      return;
    }
    const edge = turn < (runs[0]?.turn ?? 0) ? runs[0] : runs[runs.length - 1];
    if (!edge) return;
    origin = { ...end, text, elements, message };
    selection?.collapse(edge.node, edge === runs[0] ? 0 : edge.node.length);
  }, options);
  // The command that selects everything, from a key or a menu, starts at an element around the transcript.
  doc.addEventListener("selectstart", event => {
    if (!pressed && root.clientHeight && event.target !== root && (event.target as Node).contains(root)) {
      caret = undefined;
      clear();
      keep();
    }
  }, options);
  doc.addEventListener("focusin", event => {
    const target = event.target as Element;
    if (root.clientHeight && !root.contains(target) && target.closest?.("textarea,input,[contenteditable=true]")) clear();
  }, options);
  doc.addEventListener("selectionchange", capture, options);
  doc.addEventListener("pointermove", event => {
    if (state.anchor && event.buttons === 1 && root.clientHeight) {
      state.dragging = true;
      pointer = event;
      if (!frame) frame = win.requestAnimationFrame(extend);
    }
  }, options);
  const release = (event: PointerEvent) => {
    if (secondary(event)) return;
    const selection = doc.getSelection();
    if (root.clientHeight && (!event.shiftKey || !caret)) {
      const shown = new Map<number, Projection>();
      const node = selection?.anchorNode ?? null;
      const at = selection?.anchorOffset ?? 0;
      // Without rows that leave, the row itself is enough to count in later.
      const place = short() ? undefined : point(project(root, turns(), shown), node, at);
      const turn = place?.turn ?? (short() ? turnOf(node) : -1);
      caret = turn < 0 ? undefined : { message: turns()[turn].messageKey, elements: elementsOf(turn), node, at, data: node?.nodeValue ?? "",
        end: place && { ...place, text: shown.get(turn)?.text ?? "" } };
    }
    pointer = undefined;
    pressed = false;
    mount(...kept);
    const { anchor } = state;
    const over = state.retained && state.dragging ? doc.caretRangeFromPoint?.(event.clientX, event.clientY) : undefined;
    if (anchor && over && root.contains(over.startContainer) && !inTurns(over.startContainer)) {
      // A drag whose start left the page ends after the last turn: the browser takes it from its start again.
      const start = { ...anchor, text: rows.get(anchor.turn)?.text ?? "" };
      clear();
      if (select(start, start)) selection?.extend(over.startContainer, over.startOffset);
      else selection?.removeAllRanges();
    }
    if (selection && inTurns(selection.anchorNode) !== inTurns(selection.focusNode)) capture();
    state.dragging = false;
    state.projected();
    state.trim();
  };
  doc.addEventListener("pointerup", release, options);
  doc.addEventListener("pointercancel", release, options);
  doc.addEventListener("keydown", event => {
    const { anchor, focus } = state;
    if (event.shiftKey && /^(Arrow|Home|End)/.test(event.key) && gapsOf(root).length) {
      // The key moves the end of the selection from its place outside the transcript to the turn next to it.
      const selection = doc.getSelection();
      if (selection && !inTurns(selection.focusNode)) {
        const last = turns().length - 1;
        if (selection.getRangeAt(0).endContainer === selection.focusNode) keep(last - 1, last);
        else keep(0, 1);
      }
    }
    if (event.isComposing || !anchor || !focus || !root.clientHeight) return;
    if (event.key === "Escape") return clear();
    const arrow = ["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key);
    if (state.retained && !event.shiftKey && event.key.toLowerCase() === "a" && (event.ctrlKey || event.metaKey)) {
      const selection = doc.getSelection();
      if (root.contains(selection?.anchorNode ?? null)) selection?.removeAllRanges();
      return clear();
    }
    if (pending || !event.shiftKey || !arrow) return;
    if ((event.target as Element | null)?.closest?.("textarea,input,[contenteditable=true]")) return;
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const text = rows.get(focus.turn)?.text;
    if (text === undefined) return;
    const edge = forward ? focus.offset === text.length : focus.offset === 0;
    const nextTurn = focus.turn + (forward ? 1 : -1);
    if (!state.retained && (!edge || !turns()[nextTurn] || mounted(nextTurn))) return;
    event.preventDefault();
    state.retained = true;
    if (edge && turns()[nextTurn]) {
      pending = { turn: nextTurn, forward };
      around(turns()[nextTurn].start);
    }
    else if (event.key === "ArrowDown") {
      const next = text.indexOf("\n", focus.offset);
      focus.offset = next < 0 ? text.length : next + 1;
    } else if (event.key === "ArrowUp") focus.offset = focus.offset < 2 ? 0 : text.lastIndexOf("\n", focus.offset - 2) + 1;
    else if (forward) focus.offset = Math.min(text.length, focus.offset + ((text.codePointAt(focus.offset) ?? 0) > 65535 ? 2 : 1));
    else focus.offset = Math.max(0, focus.offset - ((text.codePointAt(focus.offset - 2) ?? 0) > 65535 ? 2 : 1));
    refresh();
  }, options);
  doc.addEventListener("copy", event => {
    const { anchor, focus } = state;
    let { retained } = state;
    if (!retained && short()) return;
    if (!event.isTrusted || event.defaultPrevented || !root.clientHeight || doc.hidden) return;
    const covers = !retained && gapsOf(root).length > 0;
    if (!covers && doc.querySelector('[aria-modal="true"],dialog[open]')) return;
    const selection = doc.getSelection();
    if (!retained && (!selection || selection.isCollapsed || !selection.getRangeAt(0).intersectsNode(root))) return;
    const rebuilt = covers && selection ? copyAround(selection) : undefined;
    if (covers && !rebuilt) { event.preventDefault(); fail(); return; }
    const far = retained && clicked && clicked === anchor && focus && clicked.turn !== focus.turn
      && turns()[clicked.turn]?.messageKey === clicked.message ? between(clicked, focus) : undefined;
    // A drag that jumped over turns has no text of them. The browser copies after this event and gets every row for it.
    if (retained && anchor && focus && !pending && !far
      && [anchor, focus].every(({ turn }) => rows.has(turn) && rows.get(turn)?.revision.messageKey === turns()[turn]?.messageKey)
      && turns().some((_, i) => i > Math.min(anchor.turn, focus.turn) && i < Math.max(anchor.turn, focus.turn) && !rows.has(i))) {
      const before = kept;
      copying = true;
      const [from, to] = [anchor, focus].map(end => ({ ...end, text: rows.get(end.turn)?.text ?? "" }));
      const whole = select(from, to) && !gapsOf(root).length;
      win.dispatchEvent(new win.Event("copy"));
      win.setTimeout(() => {
        selection?.removeAllRanges();
        keep(...before);
        copying = false;
        refresh();
      });
      if (!whole) { event.preventDefault(); fail(); return; }
      retained = false;
    }
    if (!rebuilt && !retained && (!root.contains(selection?.anchorNode ?? null) || !root.contains(selection?.focusNode ?? null))) return;
    if (pending) { event.preventDefault(); fail(); return; }
    const text = rebuilt?.text ?? far?.text ?? (retained && anchor && focus ? selectedText(turns(), rows, anchor, focus) : selection?.toString());
    if (text === undefined) { event.preventDefault(); fail(); return; }
    if (new Blob([text]).size <= COPY_FILE_BYTES) {
      if (!retained && !rebuilt) return;
      event.preventDefault();
      if (event.clipboardData) write(event.clipboardData, rebuilt ?? { text, html: far?.html });
      else fail();
      return;
    }
    event.preventDefault();
    // A file receipt belongs to one session. A page selection can span several visible conversations.
    if (rebuilt && [...bound.keys()].some(other => other !== root && other.clientHeight && selection?.getRangeAt(0).intersectsNode(other))) return fail();
    if (!transfer) return fail();
    void transfer({ action: "copy", sessionId, text }).then(result => {
      if (!events.signal.aborted) notify(result);
    }, fail);
  }, options);
  doc.addEventListener("dragstart", event => {
    const { dataTransfer } = event;
    const selection = doc.getSelection();
    // A link, an image or a draggable control brings its own data.
    if (!selection || !dataTransfer?.types.includes("text/html") || dataTransfer.types.includes("text/uri-list") || !gapsOf(root).length) return;
    const content = copyAround(selection);
    if (!content) { event.preventDefault(); fail(); return; }
    dataTransfer.clearData();
    write(dataTransfer, content);
  }, options);
  const changed = () => {
    const current = caret && !short() ? elementsOf(turns().findIndex(({ messageKey }) => messageKey === caret?.message)) : [];
    if (caret && current.length) caret.elements = current;
    refresh();
  };
  const observer = new win.MutationObserver(changed);
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  // A layout correction can commit a second range before mutation delivery.
  // Save the displayed runs synchronously before those siblings disappear.
  state.onLayout = () => {
    state.projected();
    if (observer.takeRecords().length) changed();
  };
  refresh();
  return () => {
    bound.delete(root);
    state.onLayout = undefined;
    state.projected();
    observer.disconnect();
    events.abort();
    if (state.anchor && state.focus) {
      state.retained = true;
      detachedSelections.add(root);
    }
    detach();
    state.trim();
  };
}
