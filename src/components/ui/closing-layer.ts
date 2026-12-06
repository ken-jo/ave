import { useCallback, useRef, type Ref } from "react";

type Preventable = { preventDefault(): void };
type OutsideEvent = Preventable & { detail: { originalEvent: Event } };

/**
 * A Radix menu, popover or select stays on screen through its exit (`.ave-float`, docs/DESIGN.md, Motion), and its
 * dismissable layer with it. A press on the trigger while that exit plays opens the content again, and the same press
 * also reaches the layer as an outside press, which closed it again at once: it never reopened.
 *
 * Each press keeps the state it began in, the same rule as `DialogContent`: the layer notes, in the capture phase, the
 * presses that begin while it is closing, and refuses exactly those as outside presses. Every other press, and focus
 * leaving the layer, reach the caller as before, so a layer that reopened dismisses like any open one. Escape is refused
 * only while the layer is closing. The press listener stands only while the content does.
 */
export function useClosingLayerGuard<T extends HTMLElement>(forwarded: Ref<T> | undefined) {
  const node = useRef<T | null>(null);
  const pressesWhileClosing = useRef(new WeakSet<Event>());
  const release = useRef<(() => void) | null>(null);
  const ref = useCallback((element: T | null) => {
    release.current?.();
    release.current = null;
    node.current = element;
    if (element) {
      const doc = element.ownerDocument;
      const note = (event: PointerEvent) => {
        if (element.dataset.state === "closed") pressesWhileClosing.current.add(event);
      };
      doc.addEventListener("pointerdown", note, true);
      release.current = () => doc.removeEventListener("pointerdown", note, true);
    }
    if (typeof forwarded === "function") forwarded(element);
    else if (forwarded) forwarded.current = element;
  }, [forwarded]);
  /** Wrap an outside handler (`onInteractOutside`, `onPointerDownOutside`): a press begun while closing is refused. */
  const outside = <E extends OutsideEvent>(handler: ((event: E) => void) | undefined) => (event: E) => {
    if (pressesWhileClosing.current.has(event.detail.originalEvent)) event.preventDefault();
    else handler?.(event);
  };
  /** Wrap `onEscapeKeyDown`: a layer already closing has nothing left to dismiss. */
  const escapeKey = <E extends Preventable>(handler: ((event: E) => void) | undefined) => (event: E) => {
    if (node.current?.dataset.state === "closed") event.preventDefault();
    else handler?.(event);
  };
  return { ref, outside, escapeKey };
}
