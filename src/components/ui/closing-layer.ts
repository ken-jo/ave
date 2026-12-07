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
 *
 * A layer hands focus back to its trigger when it unmounts, which is after its exit. A press refused while closing never
 * counts as leaving the layer, and Radix ignores focus moving while that press is pending, so whatever the press led to
 * (a card the user returned to, a field they clicked into) took focus that the unmount would then pull back to the trigger.
 * Focus that rests on something else when the layer unmounts stays there; focus that stayed in the layer, and so fell to
 * the body with it, still returns to the trigger.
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
  /** Wrap `onCloseAutoFocus`: the trigger gets focus back only if focus is nowhere else. Runs the caller's handler first. */
  const closeAutoFocus = <E extends Preventable & { defaultPrevented: boolean; target: EventTarget | null }>(
    handler: ((event: E) => void) | undefined,
  ) => (event: E) => {
    handler?.(event);
    if (event.defaultPrevented) return;
    const doc = event.target instanceof Node ? event.target.ownerDocument : null;
    const active = doc?.activeElement;
    if (active && active !== doc.body && active.isConnected) event.preventDefault();
  };
  return { ref, outside, escapeKey, closeAutoFocus };
}
