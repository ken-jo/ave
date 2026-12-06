import { useCallback, useRef, type ForwardedRef } from "react";

type Preventable = { preventDefault(): void };

/**
 * A Radix menu or popover stays on screen through its exit (`.ave-float`, docs/DESIGN.md, Motion), and its dismissable
 * layer with it. A press on the trigger while that exit plays opens the content again, and the same press also reaches the
 * layer as an outside press, which closed it again at once: the menu never reopened. React commits the reopen before the
 * press reaches the layer's document listener, so the layer notes, in the capture phase, whether it was closing when the
 * press began. A press, focus or Escape that began while it was closing has nothing left to dismiss and is refused here;
 * one that began while it was open reaches the caller as before. The listener stands only while the content does.
 */
export function useClosingLayerGuard<T extends HTMLElement, I extends Preventable, E extends Preventable>(
  forwarded: ForwardedRef<T>,
  handlers: { onInteractOutside?: ((event: I) => void) | undefined; onEscapeKeyDown?: ((event: E) => void) | undefined },
) {
  const node = useRef<T | null>(null);
  const pressBeganClosing = useRef(false);
  const release = useRef<(() => void) | null>(null);
  const closing = () => node.current?.dataset.state === "closed";
  const { onInteractOutside, onEscapeKeyDown } = handlers;
  const ref = useCallback((element: T | null) => {
    release.current?.();
    release.current = null;
    node.current = element;
    pressBeganClosing.current = false;
    if (element) {
      const doc = element.ownerDocument;
      const note = () => { pressBeganClosing.current = element.dataset.state === "closed"; };
      doc.addEventListener("pointerdown", note, true);
      release.current = () => doc.removeEventListener("pointerdown", note, true);
    }
    if (typeof forwarded === "function") forwarded(element);
    else if (forwarded) forwarded.current = element;
  }, [forwarded]);
  return {
    ref,
    onInteractOutside: (event: I) => {
      if (closing() || pressBeganClosing.current) event.preventDefault();
      else onInteractOutside?.(event);
    },
    onEscapeKeyDown: (event: E) => {
      if (closing()) event.preventDefault();
      else onEscapeKeyDown?.(event);
    },
  };
}
