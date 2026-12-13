/**
 * What an automatic surface guide or release card waits for before it may appear, apart from the onboarding blocker registry
 * (modals, Welcome, approvals and questions) and the host's per-launch budget: a visible, focused window, a user who is not in
 * the middle of typing or composing text, and an anchor that is actually on screen.
 */
import { GUIDE_ANCHOR_ATTRIBUTE, type GuideAnchorName } from "./surface-guides.js";

/** Typing this recently counts as active editing; a guide waits for the pause. */
export const EDITING_QUIET_MS = 1500;

/** On screen: attached, not inside a hidden, inert or aria-hidden subtree, and with a box. */
function isGuideAnchorVisible(element: Element): boolean {
  if (!element.isConnected) return false;
  if (element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** The first visible anchor in `scope`, trying the names in order. */
export function findGuideAnchor(scope: ParentNode, names: readonly GuideAnchorName[]): HTMLElement | null {
  for (const name of names) {
    for (const element of scope.querySelectorAll<HTMLElement>(`[${GUIDE_ANCHOR_ATTRIBUTE}="${name}"]`)) {
      if (isGuideAnchorVisible(element)) return element;
    }
  }
  return null;
}

/** The window is shown and has the user's focus: an automatic guide never opens in a window the user is not looking at. */
export function windowAttended(doc: Document = document): boolean {
  return doc.visibilityState === "visible" && doc.hasFocus();
}

export interface EditingTracker {
  /** An IME composition is open, or a key went down within the quiet period. */
  editing: (now?: number) => boolean;
  /** Called when editing begins and after the full quiet period. */
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
}

/**
 * Follows typing and IME composition anywhere in the window. A focused composer or terminal alone is not editing; a terminal
 * holds xterm's hidden textarea for as long as it has focus, so focus would keep a terminal guide away for good.
 */
export function createEditingTracker(target: Window = window): EditingTracker {
  let composing = false;
  let lastKeyAt = Number.NEGATIVE_INFINITY;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const armQuiet = () => {
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = null;
      if (composing) return;
      notify();
    }, EDITING_QUIET_MS);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Modifier presses alone and the keys a guide itself answers to are not typing.
    if (event.key === "Escape" || event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
    if ((event.metaKey || event.ctrlKey) && !event.getModifierState("AltGraph")) return;
    lastKeyAt = Date.now();
    armQuiet();
    notify();
  };
  const onCompositionStart = () => {
    composing = true;
    notify();
  };
  const onCompositionEnd = () => {
    composing = false;
    lastKeyAt = Date.now();
    armQuiet();
  };
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("compositionstart", onCompositionStart, true);
  target.addEventListener("compositionend", onCompositionEnd, true);
  return {
    editing: (now = Date.now()) => composing || now - lastKeyAt < EDITING_QUIET_MS,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      target.removeEventListener("keydown", onKeyDown, true);
      target.removeEventListener("compositionstart", onCompositionStart, true);
      target.removeEventListener("compositionend", onCompositionEnd, true);
      listeners.clear();
    },
  };
}
