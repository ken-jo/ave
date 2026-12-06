import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "../../../ui/renderer/hooks/use-prefers-reduced-motion.js";
import { isMotionReady } from "./motion-ready.js";
import { MOTION_EASE, MOTION_MS, timing } from "./motion-tokens.js";

/** A CSS `cubic-bezier()` as a function of progress, so a JS tween follows the same curve the CSS token names. */
function cubicBezier(definition: string): (progress: number) => number {
  const match = /^cubic-bezier\(([^)]+)\)$/.exec(definition);
  const points = match?.[1]?.split(",").map(Number);
  if (!points || points.length !== 4 || points.some((n) => !Number.isFinite(n))) {
    throw new Error(`Not a cubic-bezier curve: ${definition}`);
  }
  const [x1, y1, x2, y2] = points as [number, number, number, number];
  const axis = (a: number, b: number) => (s: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s ** 2 * (1 - s) + s ** 3;
  const x = axis(x1, x2);
  const y = axis(y1, y2);
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let low = 0;
    let high = 1;
    for (let i = 0; i < 30; i++) {
      const mid = (low + high) / 2;
      if (x(mid) < progress) low = mid;
      else high = mid;
    }
    return y((low + high) / 2);
  };
}

const STANDARD = cubicBezier(MOTION_EASE.standard);
const defaultFormat = (n: number) => String(Math.round(n));

/**
 * A number that tweens to each new value (Motion row 11): on the standard curve, never overshooting, retargeting from the
 * shown value when a new one lands mid-tween. The first value, any change under reduced motion or before the motion gate
 * opens, and a change of zero show the value at once. Pair it with `tabular-nums` and a fixed inline size so the digits do
 * not shift the layout, and keep the final value in an accessible sibling (see `AnimatedNumber`).
 */
export function useAnimatedNumber(
  value: number,
  options: { step?: "base" | "slow"; format?: (n: number) => string } = {},
): string {
  const { step = "slow", format = defaultFormat } = options;
  const reducedMotion = usePrefersReducedMotion();
  const [shown, setShown] = useState(value);
  const shownRef = useRef(value);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const from = shownRef.current;
    if (reducedMotion || from === value || !isMotionReady()) {
      shownRef.current = value;
      setShown(value);
      return;
    }
    const duration = MOTION_MS[step];
    let start: number | null = null;
    let frame = 0;
    const tick = (now: number) => {
      start ??= now;
      const progress = Math.min(1, (now - start) / duration);
      const next = from + (value - from) * STANDARD(progress);
      shownRef.current = next;
      setShown(next);
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, reducedMotion, step]);
  return format(reducedMotion ? value : shown);
}

/** The tweened digits, hidden from assistive technology, beside the final value that a screen reader reads once. */
export function AnimatedNumber({ value, step, format = defaultFormat, className }: {
  value: number;
  step?: "base" | "slow";
  format?: (n: number) => string;
  className?: string;
}) {
  const shown = useAnimatedNumber(value, { ...(step ? { step } : {}), format });
  return (
    <span className={["tabular-nums", className].filter(Boolean).join(" ")}>
      <span aria-hidden="true">{shown}</span>
      <span className="sr-only">{format(value)}</span>
    </span>
  );
}

/**
 * A small count that swaps (Motion row 12): the old digits leave upward and the new ones rise in when it grows, and the
 * other way round when it shrinks. The first value and any change under reduced motion swap at once.
 */
export function CountSwap({ value, format = defaultFormat, className }: {
  value: number;
  format?: (n: number) => string;
  className?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const [swap, setSwap] = useState<{ current: number; previous: number | null; generation: number }>({
    current: value, previous: null, generation: 0,
  });
  if (swap.current !== value) {
    const animate = !reducedMotion && isMotionReady();
    setSwap({ current: value, previous: animate ? swap.current : null, generation: swap.generation + 1 });
  }
  const incoming = useRef<HTMLSpanElement | null>(null);
  const outgoing = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (swap.previous === null) return;
    const rising = swap.current > swap.previous;
    const travel = (sign: number) => `translateY(${sign * 40}%)`;
    incoming.current?.animate(
      [{ opacity: 0, transform: travel(rising ? 1 : -1) }, { opacity: 1, transform: "none" }],
      timing("fast", "enter", false),
    );
    const leave = outgoing.current?.animate(
      [{ opacity: 1, transform: "none" }, { opacity: 0, transform: travel(rising ? -1 : 1) }],
      timing("fast", "exit", false, { fill: "forwards" }),
    );
    const generation = swap.generation;
    const settle = () => setSwap((current) => current.generation === generation ? { ...current, previous: null } : current);
    if (leave) void leave.finished.then(settle, settle);
    else settle();
  }, [swap.generation, swap.current, swap.previous]);
  return (
    <span className={["relative inline-grid tabular-nums", className].filter(Boolean).join(" ")}>
      {swap.previous !== null ? (
        <span ref={outgoing} aria-hidden="true" data-motion-exiting="" className="col-start-1 row-start-1">
          {format(swap.previous)}
        </span>
      ) : null}
      <span ref={incoming} aria-hidden="true" className="col-start-1 row-start-1">{format(swap.current)}</span>
      <span className="sr-only">{format(swap.current)}</span>
    </span>
  );
}
