import { Loader2, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.js";

/** The icon steps of DESIGN.md: 12px beside captions, 14px in dense chrome, 16px in comfortable rows. */
export type LoaderSize = 12 | 14 | 16;

const SIZE_CLASS: Record<LoaderSize, string> = {
  12: "h-3 w-3",
  14: "h-3.5 w-3.5",
  16: "h-4 w-4",
};

/**
 * The one in-progress mark. It spins while motion is allowed; under `prefers-reduced-motion` it stands still, because a
 * continuous spin is exactly the motion that setting asks to stop and the busy state is carried by the adjacent label or
 * disabled control anyway. `icon` lets a control that already shows a glyph (a refresh button) spin that glyph instead of
 * swapping it, under the same rule.
 */
export function Loader({
  size = 14,
  icon: Icon = Loader2,
  className,
}: {
  size?: LoaderSize;
  icon?: LucideIcon;
  className?: string;
}) {
  return (
    <Icon
      aria-hidden="true"
      data-loader=""
      className={cn(SIZE_CLASS[size], "shrink-0 animate-spin motion-reduce:animate-none", className)}
    />
  );
}

/** A wait shorter than this shows nothing: a fast load must not flash a loading state for a frame. */
export const LOADING_REVEAL_DELAY_MS = 100;
/** Once shown, a loading state stays at least this long, so a load that ends just after the delay cannot flash it either. */
export const LOADING_MIN_VISIBLE_MS = 300;

/**
 * - `waiting`: loading, not yet worth showing. Render an empty `aria-busy` region (no spinner, no label).
 * - `shown`: render the loading state (`role="status"`, `aria-busy`). It may outlast `loading` by up to the minimum.
 * - `settled`: render the content.
 */
export type LoadingPhase = "waiting" | "shown" | "settled";

/** When a usually-fast load shows its loading state: after the reveal delay, and then for at least the minimum time. */
export function useLoadingReveal(loading: boolean): LoadingPhase {
  const [phase, setPhase] = useState<LoadingPhase>(loading ? "waiting" : "settled");
  const shownAt = useRef<number | null>(null);
  useEffect(() => {
    if (loading) {
      if (shownAt.current !== null) {
        setPhase("shown");
        return;
      }
      setPhase("waiting");
      const reveal = setTimeout(() => {
        shownAt.current = Date.now();
        setPhase("shown");
      }, LOADING_REVEAL_DELAY_MS);
      return () => clearTimeout(reveal);
    }
    const settle = () => {
      shownAt.current = null;
      setPhase("settled");
    };
    const remaining = shownAt.current === null ? 0 : shownAt.current + LOADING_MIN_VISIBLE_MS - Date.now();
    if (remaining <= 0) {
      settle();
      return;
    }
    const hold = setTimeout(settle, remaining);
    return () => clearTimeout(hold);
  }, [loading]);
  // The render before the effect runs already follows `loading`, so content never shows stale and a finished fast load
  // never renders an empty waiting frame.
  if (loading && phase === "settled") return "waiting";
  if (!loading && phase === "waiting") return "settled";
  return phase;
}
