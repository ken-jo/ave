import { useEffect } from "react";

/**
 * First paint never moves (docs/DESIGN.md, Motion R2). Every mount-enter class in styles.css applies only under
 * `:root[data-motion="ready"]`, which is set two animation frames after the first React commit, once the theme and the
 * first layout have painted. Content that is already on screen when the gate opens is not new, so any enter animation the
 * flip itself would start is cancelled in the same task, before a frame can show it.
 */
const READY = "ready";

export function isMotionReady(doc: Document = document): boolean {
  return doc.documentElement.dataset.motion === READY;
}

function isFiniteCssAnimation(animation: Animation): boolean {
  if (typeof CSSAnimation === "undefined" || !(animation instanceof CSSAnimation)) return false;
  return animation.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY;
}

/** Open the gate now. Idempotent. */
export function markMotionReady(doc: Document = document): void {
  const root = doc.documentElement;
  if (root.dataset.motion === READY) return;
  const running = new Set(typeof doc.getAnimations === "function" ? doc.getAnimations() : []);
  root.dataset.motion = READY;
  if (typeof doc.getAnimations !== "function") return;
  // Reading the animations forces the style update the attribute change queued, so the gated rules have matched.
  for (const animation of doc.getAnimations()) {
    if (!running.has(animation) && isFiniteCssAnimation(animation)) animation.cancel();
  }
}

/** Open the gate after two frames. A hidden window paints no frames and shows nothing to protect, so it opens at once. */
export function scheduleMotionReady(win: Window = window): () => void {
  let cancelled = false;
  let second = 0;
  const open = () => {
    if (!cancelled) markMotionReady(win.document);
  };
  const first = win.requestAnimationFrame(() => {
    second = win.requestAnimationFrame(open);
  });
  const timer = win.document.visibilityState === "hidden" ? win.setTimeout(open, 0) : 0;
  return () => {
    cancelled = true;
    win.cancelAnimationFrame(first);
    if (second) win.cancelAnimationFrame(second);
    if (timer) win.clearTimeout(timer);
  };
}

/** Mounted once at the root of a renderer: its effect runs after the whole tree's first commit. */
export function MotionReadyGate(): null {
  useEffect(() => scheduleMotionReady(window), []);
  return null;
}
