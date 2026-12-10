/**
 * How long a New Chat composer keeps focus that falls to nothing, counted from the moment it took focus.
 *
 * People often double-click a New Chat launcher, such as a project in the rail's project picker. The first click opens
 * the chat and its composer takes focus. The second lands 80-300 ms later on whatever is under the pointer by then. A
 * closing picker takes no pointer events (`.ave-float[data-state="closed"]`), so that is usually an empty part of the
 * rail that cannot take focus, and the browser moves focus from the new composer to the body. Typed keys then reach no
 * chat at all.
 *
 * The double-click interval defaults to 500 ms on both Windows (GetDoubleClickTime) and macOS
 * (NSEvent.doubleClickInterval). The window starts when the composer takes focus, after the first click and main
 * starting the conversation, so that interval is already an upper bound; the extra 100 ms is slack for a slower
 * double-click setting and for a stray click just after the picker's exit animation.
 */
export const NEW_CHAT_FOCUS_SETTLE_MS = 600;

/**
 * Keep a New Chat composer focused through the settle window: focus that leaves it for nothing (no `relatedTarget`,
 * landing on the body) goes back to it.
 *
 * Moving focus somewhere real ends the hold for good: a click or Tab to another chat, a rail item or a button is
 * deliberate and is left alone. The hold also ends when the window runs out, when `canRestore` says the chat is no
 * longer the place for focus, and when the caller disposes it (the composer unmounts or a later New Chat arrives).
 * Focus leaving the window itself (another app comes to the front) keeps `activeElement` on the composer and is left
 * alone.
 *
 * Returns the disposer.
 */
export function holdNewChatFocus(
  textarea: HTMLTextAreaElement,
  canRestore: () => boolean,
  settleMs: number = NEW_CHAT_FOCUS_SETTLE_MS,
): () => void {
  const doc = textarea.ownerDocument;
  const view = doc.defaultView;
  let active = true;
  const release = () => {
    if (!active) return;
    active = false;
    textarea.removeEventListener("focusout", onFocusOut);
    doc.removeEventListener("focusin", onFocusIn, true);
    view?.clearTimeout(timer);
  };
  const onFocusIn = (event: FocusEvent) => {
    if (event.target !== textarea) release();
  };
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget) { release(); return; }
    // Engines differ on whether `activeElement` has already moved while `focusout` runs, so read it once the change has
    // settled. A microtask still runs before anything that would react to the body holding focus, such as a closing
    // popover handing focus back to its trigger.
    queueMicrotask(() => {
      if (!active) return;
      const now = doc.activeElement;
      if (now === textarea) return;
      if ((now === null || now === doc.body) && textarea.isConnected && !textarea.disabled && canRestore()) {
        textarea.focus({ preventScroll: true });
        return;
      }
      release();
    });
  };
  textarea.addEventListener("focusout", onFocusOut);
  doc.addEventListener("focusin", onFocusIn, true);
  const timer = view?.setTimeout(release, settleMs);
  return release;
}
