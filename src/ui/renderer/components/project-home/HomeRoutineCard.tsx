import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import type { RoutineRecord } from "../../../../shared/routines-types.js";
import type { AveApi } from "../../types.js";
import { WorkingLoader } from "../AgentStatusGlyph.js";
import { describeSchedule } from "../RoutinePanel.js";
import { routineTitle } from "../schedule/ScheduleItemPopover.js";
import { useScheduleData } from "../schedule/use-schedule-data.js";
import { reasonText } from "../../hooks/use-work-board-run.js";
import {
  countMarks, endOfToday, routineHomeStatus, routineRunMarks, periodStart,
  type HomePeriod, type RoutineHomeStatus, type RunMarkState,
} from "./routine-runs.js";
import { RunMarkShape, RunTrack } from "./run-track.js";

const LEGEND: readonly RunMarkState[] = ["done", "failed", "skipped", "running", "queued"];
const LEGEND_KEYS: Record<RunMarkState, string> = {
  done: "projectHome.markDone",
  failed: "projectHome.markFailed",
  skipped: "projectHome.markSkipped",
  running: "projectHome.markRunning",
  queued: "projectHome.markQueued",
};

/**
 * A routine's status as a flat pill: words and a dot, never colour alone (docs/DESIGN.md, Depth: a pill is flat; Signal).
 * Needing you is the signal pill, the wash with foreground words and the signal dot in its ring. A failure is destructive.
 * A run in progress is the neutral working tone with the working loader, as on the work board.
 */
function StatusPill({ status, failedMarks, testId }: { status: RoutineHomeStatus; failedMarks: number; testId: string }) {
  const { t } = useTranslation();
  const base = "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-micro font-medium";
  switch (status.kind) {
    case "needs-you":
      return (
        <span className={`${base} bg-signal-wash text-foreground`} title={reasonText(status.reason)} data-testid={testId} data-status="needs-you" data-signal="routine">
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" />
          {t("projectHome.statusNeedsYou")}
        </span>
      );
    case "failed":
      return (
        <span className={`${base} text-destructive`} title={reasonText(status.reason)} data-testid={testId} data-status="failed">
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
          {failedMarks > 0 ? t("projectHome.statusFailedCount", { count: failedMarks }) : t("projectHome.statusFailed")}
        </span>
      );
    case "running":
      return (
        <span className={`${base} bg-muted text-foreground`} data-testid={testId} data-status="running">
          <WorkingLoader size={12} />
          {t("projectHome.statusRunning")}
        </span>
      );
    case "paused":
    case "idle":
    case "ok":
      return (
        <span className={`${base} text-muted-foreground`} data-testid={testId} data-status={status.kind}>
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.kind === "ok" ? "bg-success" : "bg-muted-foreground"}`} />
          {t(status.kind === "ok" ? "projectHome.statusOk" : status.kind === "paused" ? "projectHome.statusPaused" : "projectHome.statusIdle")}
        </span>
      );
  }
}

function RoutineRow({ routine, runningAt, occurrences, period, now, onOpenRoutine }: {
  routine: RoutineRecord;
  runningAt: string | undefined;
  occurrences: Parameters<typeof routineRunMarks>[0]["occurrences"];
  period: HomePeriod;
  now: Date;
  onOpenRoutine: (routineId: string) => void;
}) {
  const { t } = useTranslation();
  const marks = routineRunMarks({ routine, runningAt, occurrences, since: periodStart(period, now), now });
  const counts = countMarks(marks);
  const title = routineTitle(routine);
  const summary = marks.length === 0
    ? t("projectHome.runTrackEmpty", { title })
    : t("projectHome.runTrackSummary", { title, ...counts });
  return (
    // Two lines: the name and its status, then the schedule and the track. The track and the pill share the right column, so every
    // row's track lines up whatever its name or status says.
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-border py-2 last:border-b-0" data-testid="home-routine-row" data-routine-id={routine.id}>
      <button
        type="button"
        className="min-w-0 justify-self-start truncate rounded-sm text-left text-body-sm font-medium hover:underline"
        title={title}
        onClick={() => onOpenRoutine(routine.id)}
        data-testid="home-routine-open"
      >
        {title}
      </button>
      <div className="justify-self-end">
        <StatusPill status={routineHomeStatus(routine, runningAt !== undefined)} failedMarks={counts.failed} testId="home-routine-status" />
      </div>
      <p className="min-w-0 truncate text-micro text-muted-foreground">{describeSchedule(routine)}</p>
      <RunTrack marks={marks} summary={summary} testId="home-routine-track" />
    </li>
  );
}

/**
 * The project home's schedule card: one row per schedule item in the project, each with its run track and status pill, and the
 * way to the schedule. The tracks count runs inside the home's period; the queue is the rest of today.
 */
export function HomeRoutineCard({ api, projectRoot, period, onOpenRoutine, onOpenSchedule, now = () => new Date() }: {
  api: AveApi;
  /** Undefined lists every project's items (the all-projects home). */
  projectRoot: string | undefined;
  period: HomePeriod;
  onOpenRoutine: (routineId: string) => void;
  onOpenSchedule: () => void;
  /** Injectable clock (tests). */
  now?: () => Date;
}) {
  const { t } = useTranslation();
  const clock = now();
  const day = clock.toDateString();
  // The queue runs to the end of today; keyed by the day, the range (and the hook's read) stays put within it.
  const range = useMemo(() => {
    const start = new Date(day);
    return { from: start, to: endOfToday(start) };
  }, [day]);
  const { records, occurrences, running, loaded } = useScheduleData(api, projectRoot, range);
  return (
    <section aria-labelledby="home-routines-title" className="flex min-w-0 flex-col gap-2" data-testid="home-routines">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 id="home-routines-title" className="text-body-sm font-semibold">{t("mainToolbar.routines")}</h3>
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-muted-foreground" aria-label={t("projectHome.markLegend")} data-testid="home-routines-legend">
          {LEGEND.map((state) => (
            <li key={state} className="flex items-center gap-1">
              <span className="flex h-4 items-center"><RunMarkShape state={state} /></span>
              {t(LEGEND_KEYS[state])}
            </li>
          ))}
        </ul>
      </div>
      {!loaded ? null : records.length === 0 ? (
        <p className="text-body-sm text-muted-foreground" data-testid="home-routines-empty">
          {t(projectRoot === undefined ? "projectHome.routinesEmptyAll" : "projectHome.routinesEmpty")}
        </p>
      ) : (
        <ul className="min-w-0" data-testid="home-routines-list">
          {records.map((routine) => (
            <RoutineRow
              key={routine.id}
              routine={routine}
              runningAt={running.get(routine.id)}
              occurrences={occurrences}
              period={period}
              now={clock}
              onOpenRoutine={onOpenRoutine}
            />
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <Button type="button" variant="ghost" size="sm" onClick={onOpenSchedule} data-testid="home-routines-open-schedule">
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
          {t("workBoard.openSchedule")}
        </Button>
      </div>
    </section>
  );
}
