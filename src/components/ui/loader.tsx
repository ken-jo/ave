import { Loader2, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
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

/** Keep a busy region during the reveal delay without flashing or announcing a fast load. */
export function LoadingStatus({ phase, label, className, ...props }: {
  phase: LoadingPhase;
  label: string;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <div {...props} aria-busy="true" className={cn("flex min-h-4 items-center text-dense text-muted-foreground", className)}>
      {phase === "shown" && <span role="status" className="flex items-center gap-2"><Loader />{label}</span>}
    </div>
  );
}

/**
 * When a usually-fast load shows its loading state: after the reveal delay, and then for at least the minimum time.
 *
 * The minimum only holds a loading state that was actually on screen. The reveal timer can fire after the data has
 * arrived but before this hook's effects have run (the result rendered, the timer was not yet cleared); that late
 * reveal must not take the content away again. So the timer only marks the delay as passed, the phase is derived from
 * `loading` in render, and the hold starts from the commit that really showed the loading state.
 */
export function useLoadingReveal(loading: boolean): LoadingPhase {
  const [delayPassed, setDelayPassed] = useState(false);
  const [shownSince, setShownSince] = useState<number | null>(null);
  const phase: LoadingPhase = loading
    ? (delayPassed || shownSince !== null ? "shown" : "waiting")
    : (shownSince !== null ? "shown" : "settled");
  useLayoutEffect(() => {
    if (phase === "shown" && shownSince === null) setShownSince(Date.now());
  }, [phase, shownSince]);
  useEffect(() => {
    if (loading) {
      if (delayPassed || shownSince !== null) return;
      const reveal = setTimeout(() => setDelayPassed(true), LOADING_REVEAL_DELAY_MS);
      return () => clearTimeout(reveal);
    }
    if (delayPassed) setDelayPassed(false);
    if (shownSince === null) return;
    const hold = setTimeout(() => setShownSince(null), Math.max(0, shownSince + LOADING_MIN_VISIBLE_MS - Date.now()));
    return () => clearTimeout(hold);
  }, [loading, delayPassed, shownSince]);
  return phase;
}
