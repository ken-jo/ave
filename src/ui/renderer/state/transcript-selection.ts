import { COPY_FILE_BYTES, type Transfer, type TransferResult } from "../../../shared/transcript-blocks.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";

interface Point { turn: number; offset: number }
/** One content for the clipboard, plain and formatted. */
export interface CopyText { text: string; html: string }
interface Projection { revision: TranscriptTurn; text: string; changed?: boolean }
// Keep the logical selection in memory with its view, independent of the
// lifetime of a mounted viewport or of the browser's native selection.
export class TranscriptSelection {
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

function project(root: HTMLElement, turns: TranscriptTurn[], rows: Map<number, Projection>, include?: (turn: number) => boolean) {
  const runs: Run[] = [];
  for (const marker of root.querySelectorAll<HTMLElement>("[data-window-turn]")) {
    const turn = Number(marker.dataset.windowTurn);
    if (include && !include(turn)) continue;
    let text = "";
    let block: Element | null = null;
    for (let row = marker.nextElementSibling; row && !row.hasAttribute("data-window-turn") && !row.hasAttribute("data-window-end");
      row = row.nextElementSibling) {
      const walker = root.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || parent.closest("button:not([data-file-mention]),textarea,script,style,[hidden],[aria-hidden=true],.sr-only,.select-none")) continue;
        text += unshownText.get(node) ?? "";
        if (node.nodeName === "BR") text += "\n";
        // Separate rows and cells by element: an empty cell has no text node.
        if (node.nodeName === "TR" && text && !text.endsWith("\n")) text += "\n";
        if (node.nodeName === "TD" || node.nodeName === "TH") {
          if ((node as Element).previousElementSibling) text += "\t";
          block = node as Element;
        }
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const next = parent.closest("div,p,li,pre,td,th,h1,h2,h3,h4,h5,h6,blockquote");
        if (block && next !== block && text && !text.endsWith("\n")) text += "\n";
        block = next;
        runs.push({ node: node as Text, turn, offset: text.length });
        text += node.nodeValue;
      }
    }
    const saved = rows.get(turn);
    if (!saved && turns[turn]) rows.set(turn, { revision: turns[turn], text });
    else if (saved && saved.text !== text) saved.changed = true;
  }
  return runs;
}

const bound = new Map<HTMLElement, { state: TranscriptSelection; copy: () => CopyText }>();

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

/** The content of a selection that covers whole transcripts. Theirs comes from their messages, and the text around them from the
 * page: it is read once with a mark in the place of each transcript. */
function wholeCopy(selection: Selection): CopyText | undefined {
  const parts = [...bound].flatMap(([root, { copy }], index) => {
    const [gap] = gapsOf(root);
    return gap ? [{ root, copy, gap, rows: root.querySelector<HTMLElement>("[data-window-rows]"), mark: `\uE000${index}\uE000` }] : [];
  });
  if (parts.some(({ root }) => root.contains(selection.anchorNode) || root.contains(selection.focusNode))) return;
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
  const pieces = all.trim().split(/\s*\uE000(\d+)\uE000\s*/).map((text, i) => {
    if (i % 2) return parts.find(({ mark }) => mark === `\uE000${text}\uE000`)?.copy();
    const around = document.createElement("p");
    around.style.whiteSpace = "pre-wrap";
    around.textContent = text;
    return { text, html: text && around.outerHTML };
  }).filter(piece => !!piece?.text) as CopyText[];
  return { text: pieces.map(({ text }) => text).join("\n\n"), html: pieces.map(({ html }) => html).join("") };
}

export function bindTranscriptSelection(
  root: HTMLElement, turns: () => TranscriptTurn[], sessionId: string, transfer: Transfer | undefined,
  notify: (result: TransferResult) => void, state: TranscriptSelection, around: (entry: number) => void,
  mount: (first?: number, last?: number) => void, copy: () => CopyText,
) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return;
  const events = new win.AbortController();
  const options = { capture: true, signal: events.signal };
  const { rows } = state;
  bound.set(root, { state, copy });
  let pending: { turn: number; forward: boolean } | undefined;
  let pointer: PointerEvent | undefined;
  let frame = 0;
  let highlight: Highlight | undefined;
  // Where the last click put the caret. A click with Shift selects from there, however far the view has moved since.
  let caret: Point & { message: string } | undefined;
  // Where a click with Shift starts from while that row is not mounted.
  let origin: Point | undefined;
  let pressed = false;
  // Every row is in the page for the length of a copy.
  let copying = false;
  // Turns that stay mounted for the browser's selection.
  let kept: [first?: number, last?: number] = [];
  const keep = (...span: typeof kept) => {
    kept = span;
    mount(...span);
  };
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
  const clear = () => { detach(); state.clear(); };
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
  const point = (runs: Run[], node: Node | null, offset: number, start = true) => {
    const run = runs.find(candidate => candidate.node === node);
    if (run) return { turn: run.turn, offset: run.offset + offset };
    // Native selection may end between elements, or in one without text of its own. The offset then
    // counts children, not characters. Resolve toward the selected text.
    if (!node || !root.contains(node) || node === root || node === root.querySelector('[role="log"]')) return;
    const boundary = doc.createRange();
    boundary.setStart(node, offset);
    boundary.collapse(true);
    const eligible = (item: Run) => boundary.comparePoint(item.node, 0) === (start ? 1 : -1);
    const edge = start ? runs.find(eligible) : runs.findLast(eligible);
    return edge && { turn: edge.turn, offset: edge.offset + (start ? 0 : edge.node.length) };
  };
  const turnOf = (node: Node | null) => {
    if (!node || !root.contains(node)) return -1;
    return Number([...root.querySelectorAll<HTMLElement>("[data-window-turn]")]
      .findLast(marker => marker.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)?.dataset.windowTurn ?? -1);
  };
  const capture = () => {
    const selection = doc.getSelection();
    if (root.clientHeight && selection?.isCollapsed) keep();
    else if (root.clientHeight && selection && root.contains(selection.anchorNode) !== root.contains(selection.focusNode)) {
      // One end is a place in a turn, which has to stay. The turns next to it let a key move that end.
      const turn = Math.max(turnOf(selection.anchorNode), turnOf(selection.focusNode));
      if (turn >= 0) keep(Math.max(0, turn - 1), turn + 1);
    }
    if (state.retained || !root.clientHeight || !selection || !root.contains(selection.anchorNode)) return;
    if (selection.isCollapsed) {
      if (!pointer && state.anchor && mounted(state.anchor.turn)) clear();
      return;
    }
    const runs = project(root, turns(), rows);
    const range = selection.getRangeAt(0);
    const forward = range.startContainer === selection.anchorNode && range.startOffset === selection.anchorOffset;
    const start = point(runs, selection.anchorNode, selection.anchorOffset, forward);
    const end = point(runs, selection.focusNode, selection.focusOffset, !forward);
    if (start && end) {
      state.anchor = origin ?? start;
      state.focus = end;
      // The selection is saved now and needs no rows.
      if (kept.length) keep();
    }
    state.trim();
    if (origin) {
      origin = undefined;
      refresh();
    }
  };
  const refresh = () => {
    const { anchor, focus } = state;
    if (copying || !anchor || !focus || !root.clientHeight) return;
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
      const runs = project(root, turns(), rows);
      state.focus = point(runs, caret.startContainer, caret.startOffset) ?? state.focus;
      paint(runs);
    }
    if (dy) frame = win.requestAnimationFrame(extend);
  };
  // The browser's own selection, from one point to another. Its rows and those up to the view are mounted for it.
  const select = (from: Point, to: Point) => {
    keep(Math.min(from.turn, to.turn), Math.max(from.turn, to.turn));
    const runs = project(root, turns(), new Map(), turn => turn === from.turn || turn === to.turn);
    const [start, end] = [from, to].map(({ turn, offset }) => {
      const run = runs.findLast(item => item.turn === turn && item.offset <= offset);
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
    if (!event.shiftKey || !caret || !root.contains(event.target as Node)) return;
    const { message, offset } = caret;
    const turn = turns().findIndex(item => item.messageKey === message);
    const selection = doc.getSelection();
    const held = selection && point(project(root, turns(), new Map()), selection.anchorNode, selection.anchorOffset);
    // The browser extends its selection from the caret, and loses the caret with its row.
    if (turn < 0 || (held?.turn === turn && held.offset === offset)) return;
    if (mounted(turn)) {
      select({ turn, offset }, { turn, offset });
      return;
    }
    const runs = project(root, turns(), new Map());
    const edge = turn < (runs[0]?.turn ?? 0) ? runs[0] : runs[runs.length - 1];
    if (!edge) return;
    origin = { turn, offset };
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
    if (root.clientHeight && !event.shiftKey) {
      const place = selection && root.contains(selection.anchorNode)
        ? point(project(root, turns(), new Map()), selection.anchorNode, selection.anchorOffset) : undefined;
      caret = place && { ...place, message: turns()[place.turn].messageKey };
    }
    pointer = undefined;
    pressed = false;
    mount(...kept);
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
      if (selection && !root.contains(selection.focusNode)) {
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
    if (!event.isTrusted || event.defaultPrevented || !root.clientHeight || doc.hidden) return;
    const covers = !retained && gapsOf(root).length > 0;
    if (!covers && doc.querySelector('[aria-modal="true"],dialog[open]')) return;
    const selection = doc.getSelection();
    if (!retained && (!selection || selection.isCollapsed || !selection.containsNode(root, true))) return;
    if (covers && selection && event.clipboardData) {
      const all = wholeCopy(selection);
      if (all) {
        event.preventDefault();
        write(event.clipboardData, all);
        return;
      }
    }
    // Turns that were never in the page since they were selected have no text kept.
    const unseen = retained && anchor && focus && !pending
      && turns().some((_, i) => i >= Math.min(anchor.turn, focus.turn) && i <= Math.max(anchor.turn, focus.turn) && !rows.has(i));
    if (covers || unseen) {
      // The browser copies after this event. It gets every row, and what a row hides is filled in by that row.
      const before = kept;
      copying = true;
      if (unseen) select(anchor, focus);
      else mount(0, Infinity);
      win.dispatchEvent(new win.Event("copy"));
      win.setTimeout(() => {
        if (unseen) selection?.removeAllRanges();
        keep(...before);
        copying = false;
        refresh();
      });
      if (gapsOf(root).length || (unseen && !(mounted(anchor.turn) && mounted(focus.turn)))) {
        event.preventDefault();
        fail();
        return;
      }
      retained = false;
    }
    if (!retained && (!root.contains(selection?.anchorNode ?? null) || !root.contains(selection?.focusNode ?? null))) return;
    if (pending) { event.preventDefault(); fail(); return; }
    const text = retained && anchor && focus ? selectedText(turns(), rows, anchor, focus) : selection?.toString();
    if (text === undefined) { event.preventDefault(); fail(); return; }
    if (new Blob([text]).size <= COPY_FILE_BYTES) {
      if (!retained) return;
      event.preventDefault();
      if (event.clipboardData) write(event.clipboardData, { text });
      else fail();
      return;
    }
    event.preventDefault();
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
    let content: { text: string; html?: string } | undefined = wholeCopy(selection);
    if (!content) {
      mount(0, Infinity);
      content = { text: selection.toString() };
    }
    dataTransfer.clearData();
    write(dataTransfer, content);
  }, options);
  const observer = new win.MutationObserver(refresh);
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  // A layout correction can commit a second range before mutation delivery.
  // Save the displayed runs synchronously before those siblings disappear.
  state.onLayout = () => {
    state.projected();
    if (observer.takeRecords().length) refresh();
  };
  refresh();
  return () => {
    bound.delete(root);
    state.onLayout = undefined;
    state.projected();
    observer.disconnect();
    events.abort();
    if (state.anchor && state.focus) state.retained = true;
    detach();
    state.trim();
  };
}
