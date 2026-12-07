import { useEffect, useRef } from "react";

// Requests already carried out. Module-wide, so a component that remounts (a split, a maximise) does not carry one out again.
const handled = new WeakSet<object>();

/**
 * Carry out a focus request once: `request` is an object made for that one request (or one the request is about), and `focus`
 * runs on the next frame the first time it is seen, never again for the same object, even after the component remounts. A request
 * cancelled before its frame (an unmount first) stays pending for the next mount.
 */
export function useFocusOnce(request: object | null, focus: () => void): void {
  const run = useRef(focus);
  run.current = focus;
  useEffect(() => {
    if (request === null || handled.has(request)) return;
    const frame = requestAnimationFrame(() => {
      handled.add(request);
      run.current();
    });
    return () => cancelAnimationFrame(frame);
  }, [request]);
}
