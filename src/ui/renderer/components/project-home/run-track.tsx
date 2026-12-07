import { useRef, useState, type KeyboardEvent } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../../components/ui/tooltip.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { scheduleRunLabel } from "../schedule/ScheduleRecentRuns.js";
import { RUN_TRACK_SLOTS, type RunMark, type RunMarkState } from "./routine-runs.js";

/**
 * Each state's mark (docs/DESIGN.md, Depth role `run-track`). Every mark is 8px wide whatever the type scale, and draws in a colour that clears 3:1 on
 * the track's sink (schemes.test.ts holds it in every scheme); a skipped run is the short mark, a queued fire only the outline.
 * Done, failed and running share the full bar and differ by colour, so the legend, each mark's tooltip and accessible name, and
 * the track's summary say every state in words.
 */
const RUN_MARK_CLASS: Record<RunMarkState, string> = {
  done: "h-4 bg-muted-foreground",
  failed: "h-4 bg-destructive",
  skipped: "h-[8px] bg-muted-foreground",
  running: "h-4 bg-info",
  queued: "h-4 shadow-(--mark-queued)",
};

/** The mark itself, shared by the track and the card's legend. */
export function RunMarkShape({ state, className = "" }: { state: RunMarkState; className?: string }) {
  return <span aria-hidden="true" className={`block w-[8px] shrink-0 rounded-sm ${RUN_MARK_CLASS[state]} ${className}`} data-mark={state} />;
}

function markLabel(mark: RunMark, t: ReturnType<typeof useTranslation>["t"]): string {
  const when = formatMediumDateTime(mark.at);
  if ("run" in mark) return `${when} · ${scheduleRunLabel(mark.run)}`;
  return t(mark.state === "running" ? "projectHome.markRunningAt" : "projectHome.markQueuedAt", { when });
}

/**
 * A routine's recent runs as a run-value track: a sink (concave: it holds the runs as they come) with up to 24 marks, oldest on
 * the left and empty slots before them. The track is one tab stop; the arrow keys, Home and End move between the marks, and
 * each mark names its run in a tooltip on focus and on hover. The track's own label states the counts.
 *
 * The tooltip follows the track's own focus and pointer state rather than the tooltip's: the mark the keyboard is on, or the
 * one under the pointer, shows its tooltip until focus and pointer both leave it or Escape dismisses it. Left to its own
 * state, the tooltip of a mark reached with End closed at once in the app while focus stayed on the mark.
 */
export function RunTrack({ marks, summary, testId }: { marks: readonly RunMark[]; summary: string; testId: string }) {
  const { t } = useTranslation();
  const [active, setActive] = useState(Math.max(0, marks.length - 1));
  const refs = useRef<(HTMLSpanElement | null)[]>([]);
  const [focused, setFocused] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const shown = dismissed ? null : (hovered ?? focused);
  const current = Math.min(active, Math.max(0, marks.length - 1));
  const empty = Math.max(0, RUN_TRACK_SLOTS - marks.length);
  const move = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.key === "Escape" && shown !== null) {
      setDismissed(true);
      return;
    }
    const last = marks.length - 1;
    const next = event.key === "ArrowRight" ? Math.min(last, current + 1)
      : event.key === "ArrowLeft" ? Math.max(0, current - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (next === null || last < 0) return;
    event.preventDefault();
    setActive(next);
    refs.current[next]?.focus();
  };
  return (
    <TooltipProvider delayDuration={150}>
      <fieldset
        aria-label={summary}
        onKeyDown={move}
        className="grid shrink-0 grid-cols-[repeat(24,8px)] items-center gap-0.5 rounded-md bg-sink px-1.5 py-1 shadow-(--depth-sink)"
        data-depth="sink"
        data-depth-role="track"
        data-testid={testId}
      >
        {empty > 0 ? <span aria-hidden="true" className="h-4" style={{ gridColumn: `span ${empty} / span ${empty}` }} data-empty-slots={empty} /> : null}
        {marks.map((mark, index) => {
          const label = markLabel(mark, t);
          return (
            <Tooltip key={`${mark.state}-${mark.at}`} open={shown === index} onOpenChange={() => {}}>
              <TooltipTrigger asChild>
                <span
                  ref={(node) => { refs.current[index] = node; }}
                  role="img"
                  aria-label={label}
                  tabIndex={index === current ? 0 : -1}
                  onFocus={() => { setActive(index); setFocused(index); setDismissed(false); }}
                  onBlur={() => setFocused((at) => (at === index ? null : at))}
                  onPointerEnter={() => { setHovered(index); setDismissed(false); }}
                  onPointerLeave={() => setHovered((at) => (at === index ? null : at))}
                  className="flex h-4 w-[8px] items-center justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  data-testid="run-mark"
                  data-run-state={mark.state}
                >
                  <RunMarkShape state={mark.state} />
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </fieldset>
    </TooltipProvider>
  );
}
