import { type RefObject, useLayoutEffect } from "react";
import type { TranscriptControl, TranscriptView } from "../state/transcript-view.js";
// Keep exact replay evidence only for the focused control and selected runs.
// Three 80 Ki-code-unit records fit in the view's interaction reserve.
const MAX_ANCHOR = 80 * 1024;
const controls = new WeakMap<HTMLElement, TranscriptControl>();

export function transcriptRow(control: TranscriptControl | undefined) {
  return (node: HTMLElement | null) => {
    if (node && control) controls.set(node, control);
  };
}

function content(row: HTMLElement) {
  const control = controls.get(row);
  return control && JSON.stringify([control.prompt, control.input]);
}

const ROW = "[data-transcript-row]";
const CONTROLS = "button,textarea,input,a[href],[tabindex],summary";
interface Endpoint {
  row: string;
  run: number;
  offset: number;
  text: string;
  content?: string;
}
interface Intent {
  focus?: {
    row: string;
    index: number;
    control: string;
    content?: string;
    node: WeakRef<HTMLElement>;
    caret?: { start: number; end: number; direction: "forward" | "backward" | "none" };
  };
  selection?: { anchor: Endpoint; focus: Endpoint; backward: boolean; startNode: WeakRef<Node>; endNode: WeakRef<Node> };
}

const intents = new WeakMap<TranscriptView, Intent>();

function selectionDetached(saved: NonNullable<Intent["selection"]>) {
  return !saved.startNode.deref()?.isConnected || !saved.endNode.deref()?.isConnected;
}

function runs(row: HTMLElement) {
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const text: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(ROW) === row) text.push(node);
  }
  return text;
}

function controlId(node: HTMLElement) {
  return JSON.stringify([node.tagName, node.getAttribute("type"), node.getAttribute("data-testid"),
    node.getAttribute("aria-label"), node.title, node.getAttribute("href")]);
}

function bind(view: TranscriptView, root: HTMLElement) {
  const doc = view.document;
  const intent = intents.get(view) ?? {};
  intents.set(view, intent);
  const rowOf = (target: EventTarget | null) =>
    target instanceof Element && root.contains(target) ? target.closest<HTMLElement>(ROW) : null;
  const keyOf = (target: EventTarget | null) => rowOf(target)?.dataset.transcriptRow;
  const find = (key: string) => {
    for (const row of root.querySelectorAll<HTMLElement>(ROW)) if (row.dataset.transcriptRow === key) return row;
  };

  const captureFocus = () => {
    const node = doc.activeElement;
    const row = rowOf(node);
    const key = row?.dataset.transcriptRow;
    if (!row || !key || !(node instanceof HTMLElement)) {
      intent.focus = undefined;
      return;
    }
    const index = [...row.querySelectorAll(CONTROLS)].indexOf(node);
    const control = controlId(node);
    const proof = content(row);
    if (key.length + control.length + (proof?.length ?? 0) > MAX_ANCHOR) {
      intent.focus = undefined;
      return;
    }
    intent.focus = { row: key, index, control, content: proof, node: new WeakRef(node),
      caret: node instanceof HTMLTextAreaElement ? {
        start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection,
      } : undefined };
    if (view.editing?.key === key && intent.focus.caret) view.editing.caret = intent.focus.caret;
  };

  const endpoint = (node: Node | null, offset: number): Endpoint | undefined => {
    const row = rowOf(node?.parentElement ?? null);
    const key = row?.dataset.transcriptRow;
    if (!row || !key || node?.nodeType !== Node.TEXT_NODE) return;
    const text = node.nodeValue ?? "";
    const proof = content(row);
    if (key.length + text.length + (proof?.length ?? 0) > MAX_ANCHOR) return;
    return { row: key, run: runs(row).indexOf(node), offset, text, content: proof };
  };
  // Removing one end of a range moves that boundary to its parent. The
  // surviving end must still be exactly where this view left it.
  const partiallyDetached = (selection: Selection, saved: NonNullable<Intent["selection"]>) => {
    const anchor = saved.startNode.deref();
    const focus = saved.endNode.deref();
    const moved = (node: Node | null) => node?.nodeType === Node.ELEMENT_NODE && root.contains(node);
    return (!anchor?.isConnected && moved(selection.anchorNode)
        && selection.focusNode === focus && selection.focusOffset === saved.focus.offset)
      || (!focus?.isConnected && moved(selection.focusNode)
        && selection.anchorNode === anchor && selection.anchorOffset === saved.anchor.offset);
  };
  const captureSelection = () => {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode) {
      if (intent.selection && !selectionDetached(intent.selection)) intent.selection = undefined;
      return;
    }
    if (intent.selection && partiallyDetached(selection, intent.selection)) return;
    const anchor = endpoint(selection.anchorNode, selection.anchorOffset);
    const focus = endpoint(selection.focusNode, selection.focusOffset);
    const range = selection.getRangeAt(0);
    intent.selection = anchor && focus ? { anchor, focus, startNode: new WeakRef(selection.anchorNode), endNode: new WeakRef(selection.focusNode),
      backward: selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset } : undefined;
  };
  const resolve = (point: Endpoint) => {
    const row = find(point.row);
    if (!row) return;
    const node = runs(row)[point.run];
    const text = node?.nodeValue;
    return text?.startsWith(point.text) && content(row) === point.content ? node : null;
  };

  const cancel = () => {
    intent.selection = undefined;
    intent.focus = undefined;
    if (view.editing) view.editing.focus = false;
  };
  const restore = () => {
    if (!view.active || !root.isConnected || root.ownerDocument !== doc || doc.hidden) return;
    if (doc.querySelector('[data-approval-request-id],[data-testid="question-overlay"]')) {
      cancel();
      return;
    }
    if (doc.querySelector('[aria-modal="true"],dialog[open]')) return;
    const focus = intent.focus;
    const editor = view.editing;
    if (editor?.focus && (doc.activeElement === doc.body || root.contains(doc.activeElement))) {
      const input = find(editor.key)?.querySelector("textarea");
      if (input) {
        editor.focus = false;
        input.focus({ preventScroll: true });
      }
    } else if (focus && !focus.node.deref()?.isConnected && doc.activeElement === doc.body) {
      const row = find(focus.row);
      const node = row?.querySelectorAll<HTMLElement>(CONTROLS)[focus.index];
      if (node && row && content(row) === focus.content && controlId(node) === focus.control) {
        node.focus({ preventScroll: true });
        const caret = focus.caret;
        if (caret && node instanceof HTMLTextAreaElement) node.setSelectionRange(caret.start, caret.end, caret.direction);
      }
    }
    const saved = intent.selection;
    const selection = doc.getSelection();
    if (!saved || !selection || !selectionDetached(saved)) return;
    if (doc.activeElement !== doc.body && !root.contains(doc.activeElement)) {
      intent.selection = undefined;
      return;
    }
    if (!selection.isCollapsed && !partiallyDetached(selection, saved)) return;
    const anchor = resolve(saved.anchor);
    const end = resolve(saved.focus);
    if (anchor === null || end === null) {
      intent.selection = undefined;
      return;
    }
    if (anchor && end) {
      const backward = anchor === end ? saved.anchor.offset > saved.focus.offset
        : Boolean(anchor.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_PRECEDING);
      if (backward !== saved.backward) {
        intent.selection = undefined;
        return;
      }
      selection.setBaseAndExtent(anchor, saved.anchor.offset, end, saved.focus.offset);
      saved.startNode = new WeakRef(anchor);
      saved.endNode = new WeakRef(end);
    }
  };

  const listeners = new (doc.defaultView?.AbortController ?? AbortController)();
  function listen(type: string, callback: (event: Event) => void) {
    doc.addEventListener(type, callback, { capture: true, signal: listeners.signal });
  }
  listen("focusin", event => {
    if (!keyOf(event.target)) {
      if (!(event.target instanceof Element && event.target.closest('[role="dialog"]'))) cancel();
    } else captureFocus();
  });
  doc.defaultView?.addEventListener("blur", cancel, { signal: listeners.signal });
  listen("select", captureFocus);
  listen("input", captureFocus);
  listen("selectionchange", () => {
    if (doc.activeElement instanceof HTMLTextAreaElement && keyOf(doc.activeElement)) captureFocus();
    else captureSelection();
  });
  listen("pointerdown", cancel);
  const changes = new MutationObserver(() => {
    if ((intent.focus && !intent.focus.node.deref()?.isConnected)
      || (intent.selection && selectionDetached(intent.selection)) || view.editing?.focus) restore();
  });
  changes.observe(root, { childList: true, subtree: true });
  restore();
  return () => {
    changes.disconnect();
    listeners.abort();
  };
}

export function useTranscriptInteractions(view: TranscriptView, viewport: RefObject<HTMLElement | null>, blocked: boolean) {
  useLayoutEffect(() => {
    if (blocked) {
      intents.delete(view);
      if (view.editing) view.editing.focus = false;
      return;
    }
    if (viewport.current) return bind(view, viewport.current);
  }, [view, viewport, blocked]);
}
