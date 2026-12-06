import { MOTION_EASE, MOTION_MS } from "../../../ui/renderer/theme/design-tokens.js";

/**
 * Motion values for JS animation (Web Animations). Durations and curves come from the same table that writes the CSS
 * tokens, so a primitive never carries a number of its own: build options with `timing()` (check:motion-tokens rejects a
 * literal `duration:` or `easing:` beside `.animate(`).
 */
export { MOTION_EASE, MOTION_MS };

export type MotionStep = "instant" | "fast" | "base" | "slow";
export type MotionEase = keyof typeof MOTION_EASE;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** The live reduced-motion preference, for code outside React's render (a class component's commit hooks). */
export function prefersReducedMotion(win: Window | undefined = typeof window === "undefined" ? undefined : window): boolean {
  return typeof win?.matchMedia === "function" && win.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/**
 * Options for `element.animate()`. Under reduced motion every animation is zero-length. `fill` stays `none`: an effect
 * that outlives its animation would leave a transform behind (FLIP) or fight the element's own style. `stagger` is the
 * item's position in a group, clamped to four steps.
 */
export function timing(
  step: MotionStep,
  ease: MotionEase,
  reducedMotion: boolean,
  options: { stagger?: number; fill?: FillMode } = {},
): KeyframeAnimationOptions {
  if (reducedMotion) return { duration: 0, fill: "none" };
  const stagger = Math.min(Math.max(options.stagger ?? 0, 0), 4);
  return {
    duration: MOTION_MS[step],
    easing: MOTION_EASE[ease],
    delay: stagger * MOTION_MS.stagger,
    fill: options.fill ?? "none",
  };
}
