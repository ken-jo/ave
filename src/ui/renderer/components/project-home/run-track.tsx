import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../../components/ui/tooltip.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { scheduleRunLabel } from "../schedule/ScheduleRecentRuns.js";
import { RUN_TRACK_SLOTS, runMarkKey, type RunMark, type RunMarkState } from "./routine-runs.js";

/**
 * Each state's mark (docs/DESIGN.md, Depth role `run-track`), 8px wide whatever the type scale, in a colour that clears 3:1 on
 * the track's sink (schemes.test.ts holds it in every scheme). Every state has its own silhouette, so none is told by colour
 * alone: done is the full bar, needs-you the signal diamond (a fire stopped for an approval or an allow rule, which the record
 * keeps as failed), failed the broken bar (two pieces), skipped the short bar, running the half-filled outline (the working
 * tone; only the fill pulses, `.ave-working-pulse`, still under reduced motion, so the outline alone keeps the mark at 3:1 on
 * every frame) and queued the empty outline. The legend, each mark's tooltip and accessible name, and the track's summary also
 * say every state in words.
 */
export function RunMarkShape({ state }: { state: RunMarkState }) {
  const box = "flex h-4 w-[8px] shrink-0 flex-col";
  switch (state) {
    case "done":
      return <span aria-hidden="true" className="block h-4 w-[8px] shrink-0 rounded-sm bg-muted-foreground" data-mark={state} data-mark-shape="bar" />;
    case "needs-you":
      return (
        <span aria-hidden="true" className={`${box} items-center justify-center`} data-mark={state} data-mark-shape="diamond">
          <span className="block size-[6px] rotate-45 rounded-(--shape-radius-xs) bg-signal-fill" />
        </span>
      );
    case "failed":
      return (
        <span aria-hidden="true" className={`${box} justify-between`} data-mark={state} data-mark-shape="broken">
          <span className="block h-[6px] rounded-sm bg-destructive-fill" />
          <span className="block h-[6px] rounded-sm bg-destructive-fill" />
        </span>
      );
    case "skipped":
      return <span aria-hidden="true" className="block h-[8px] w-[8px] shrink-0 rounded-sm bg-muted-foreground" data-mark={state} data-mark-shape="short" />;
    case "running":
      return (
        <span aria-hidden="true" className={`${box} justify-end rounded-sm shadow-(--mark-queued)`} data-mark={state} data-mark-shape="half">
          <span className="ave-working-pulse block h-[8px] rounded-sm bg-foreground" data-mark-pulse="" />
        </span>
      );
    case "queued":
      return <span aria-hidden="true" className="block h-4 w-[8px] shrink-0 rounded-sm shadow-(--mark-queued)" data-mark={state} data-mark-shape="outline" />;
  }
}

function markLabel(mark: RunMark, t: ReturnType<typeof useTranslation>["t"], locale: string): string {
  const when = formatMediumDateTime(mark.at, locale);
  if ("run" in mark) return `${when} · ${scheduleRunLabel(mark.run)}`;
  return t(mark.state === "running" ? "projectHome.markRunningAt" : "projectHome.markQueuedAt", { when });
}

/** How long the pointer may take to cross from a mark to its tooltip (or back) before the tooltip closes. */
const HOVER_GRACE_MS = 120;

/**
 * A routine's latest runs as a run-value track: a sink (concave: it holds the runs as they come) with up to 24 marks, oldest
 * on the left and empty slots before them. The track is one tab stop; the arrow keys, Home and End move between the marks, and
 * each mark names its run in a tooltip on focus and on hover. Each mark stands in its own column, the track's whole height and
 * the full pitch with no gap between columns (10px, down to the mark's own 8px on the narrowest plate, where the track shrinks
 * rather than run past it), so the pointer has the column rather than the 8px mark to aim at. The track's own label states the counts.
 *
 * The tooltip follows the track's own focus and pointer state rather than the tooltip's: the mark the keyboard is on, or the
 * one under the pointer (or the tooltip itself, which the pointer can move onto), shows its tooltip until focus and pointer
 * both leave or Escape dismisses it, however it was opened (WCAG 1.4.13). Left to its own state, the tooltip of a mark reached
 * with End closed at once in the app while focus stayed on the mark. The roving tab stop is the mark's run, not its position,
 * so a refresh that adds a run does not move it.
 */
export function RunTrack({ marks, summary, testId }: { marks: readonly RunMark[]; summary: string; testId: string }) {
  const { t, locale } = useTranslation();
  const keys = marks.map(runMarkKey);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLSpanElement>());
  const [focused, setFocused] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (leaveTimer.current) clearTimeout(leaveTimer.current); }, []);
  const shown = dismissed ? null : (hovered ?? focused);
  // The tab stop: the run the user last moved to while it is still drawn, else the latest mark.
  const current = activeKey !== null && keys.includes(activeKey) ? activeKey : (keys[keys.length - 1] ?? null);
  const empty = Math.max(0, RUN_TRACK_SLOTS - marks.length);
  const hoverOn = (key: string) => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = null;
    setHovered(key);
    setDismissed(false);
  };
  const hoverOff = (key: string) => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null;
      setHovered((at) => (at === key ? null : at));
    }, HOVER_GRACE_MS);
  };
  const move = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    const last = keys.length - 1;
    const index = current === null ? -1 : keys.indexOf(current);
    const next = event.key === "ArrowRight" ? Math.min(last, index + 1)
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (next === null || last < 0) return;
    event.preventDefault();
    const key = keys[next] as string;
    setActiveKey(key);
    refs.current.get(key)?.focus();
  };
  return (
    <TooltipProvider delayDuration={150}>
      <fieldset
        aria-label={summary}
        onKeyDown={move}
        className="grid min-w-0 max-w-full grid-cols-[repeat(24,minmax(8px,10px))] items-center rounded-md bg-sink px-1.5 shadow-(--depth-sink)"
        data-depth="sink"
        data-depth-role="track"
        data-testid={testId}
      >
        {empty > 0 ? <span aria-hidden="true" className="h-[24px]" style={{ gridColumn: `span ${empty} / span ${empty}` }} data-empty-slots={empty} /> : null}
        {marks.map((mark, index) => {
          const key = keys[index] as string;
          const label = markLabel(mark, t, locale);
          return (
            <Tooltip key={key} open={shown === key} onOpenChange={() => {}}>
              <TooltipTrigger asChild>
                <span
                  ref={(node) => { if (node) refs.current.set(key, node); else refs.current.delete(key); }}
                  role="img"
                  aria-label={label}
                  tabIndex={key === current ? 0 : -1}
                  onFocus={() => { setActiveKey(key); setFocused(key); setDismissed(false); }}
                  onBlur={() => setFocused((at) => (at === key ? null : at))}
                  onPointerEnter={() => hoverOn(key)}
                  onPointerLeave={() => hoverOff(key)}
                  className="flex h-[24px] w-full items-center justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  data-testid="run-mark"
                  data-run-state={mark.state}
                  data-run-key={key}
                >
                  <RunMarkShape state={mark.state} />
                </span>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                onPointerEnter={() => hoverOn(key)}
                onPointerLeave={() => hoverOff(key)}
                onEscapeKeyDown={() => setDismissed(true)}
                data-testid="run-mark-tooltip"
              >
                {label}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </fieldset>
    </TooltipProvider>
  );
}
