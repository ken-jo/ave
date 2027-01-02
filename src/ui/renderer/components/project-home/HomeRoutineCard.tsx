import type { ReactNode } from "react";
import { Loader, useLoadingReveal } from "../../../../components/ui/loader.js";
import { ArrowRight } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import type { InvalidRoutine, RoutineRecord } from "../../../../shared/routines-types.js";
import { WorkingLoader } from "../AgentStatusGlyph.js";
import { describeSchedule } from "../RoutinePanel.js";
import { routineTitle } from "../schedule/ScheduleItemPopover.js";
import { scheduleReadErrorText, type ScheduleData } from "../schedule/use-schedule-data.js";
import { reasonText } from "../../hooks/use-work-board-run.js";
import {
  routineHealth, routineHomeStatus, routineRunCounts, routineRunMarks,
  type RoutineHealth, type RoutineHomeStatus, type RunMarkState,
} from "./routine-runs.js";
import { RunMarkShape, RunTrack } from "./run-track.js";

const LEGEND: readonly RunMarkState[] = ["done", "needs-you", "failed", "skipped", "running", "queued"];
const LEGEND_KEYS: Record<RunMarkState, string> = {
  done: "projectHome.markDone",
  "needs-you": "projectHome.markNeedsYou",
  failed: "projectHome.markFailed",
  skipped: "projectHome.markSkipped",
  running: "projectHome.markRunning",
  queued: "projectHome.markQueued",
};

/** What a needs-you pill asks of the user, in the words the schedule and the 확인 필요 stack use for the same reason. */
function needsYouText(status: Extract<RoutineHomeStatus, { kind: "needs-you" }>, t: ReturnType<typeof useTranslation>["t"]): string | undefined {
  if (status.reason === "plugins-missing") return t("routinePanel.pluginsMissing", { plugins: (status.missingPluginIds ?? []).join(", ") });
  if (status.reason === "invalid-plugin-id") return t("workApprovals.routineInvalidPluginId");
  return reasonText(status.reason);
}

/**
 * A routine's one status pill: words and a dot, never colour alone (docs/DESIGN.md, Depth: a pill is flat; Signal). The pills
 * keep `routineHomeStatus`'s order, failed, needs you, running, paused, ok, never run, and the health adds no pill of its own:
 * a failure says how many of the latest fires broke in a row, and the success rate stands beside the pill as words.
 * Needing you is the signal pill, the wash with foreground words and the signal dot in its ring. A failure is destructive.
 * A run in progress is the neutral working tone with the working loader, as on the work board.
 */
function StatusPill({ status, failedStreak, testId }: { status: RoutineHomeStatus; failedStreak: number; testId: string }) {
  const { t } = useTranslation();
  const base = "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-micro font-medium";
  switch (status.kind) {
    case "needs-you":
      return (
        <span className={`${base} bg-signal-wash text-foreground`} title={needsYouText(status, t)} data-testid={testId} data-status="needs-you" data-signal="routine">
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" />
          {t("projectHome.statusNeedsYou")}
        </span>
      );
    case "failed":
      return (
        <span className={`${base} ave-mark-destructive`} title={reasonText(status.reason)} data-testid={testId} data-status="failed">
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive-fill" />
          {failedStreak > 1 ? t("projectHome.statusFailedStreak", { count: failedStreak }) : t("projectHome.statusFailed")}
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
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.kind === "ok" ? "bg-success-fill" : "bg-muted-foreground"}`} />
          {t(status.kind === "ok" ? "projectHome.statusOk" : status.kind === "paused" ? "projectHome.statusPaused" : "projectHome.statusIdle")}
        </span>
      );
  }
}

/** The success rate over the runs the record holds, in words, with the counts behind it; nothing for a routine with no fire
 * that ran. */
function HealthRate({ health }: { health: RoutineHealth }) {
  const { t } = useTranslation();
  if (health.rate === null) return null;
  return (
    <span
      className="shrink-0 whitespace-nowrap text-micro text-muted-foreground tabular-nums"
      title={t("projectHome.healthRateTitle", { done: health.done, counted: health.counted })}
      data-testid="home-routine-health"
      data-rate={health.rate}
    >
      {t("projectHome.healthRate", { rate: health.rate })}
    </span>
  );
}

function RoutineRow({ routine, runningAt, occurrences, now, onOpenRoutine }: {
  routine: RoutineRecord;
  runningAt: string | undefined;
  occurrences: Parameters<typeof routineRunMarks>[0]["occurrences"];
  now: Date;
  onOpenRoutine: (routineId: string) => void;
}) {
  const { t } = useTranslation();
  const source = { routine, runningAt, occurrences, now };
  const marks = routineRunMarks(source);
  // The summary and the failed pill state what the record holds, not what the track has room to draw.
  const counts = routineRunCounts(source);
  const health = routineHealth(source);
  const title = routineTitle(routine);
  const drawnQueued = marks.filter((mark) => mark.state === "queued").length;
  const summary = marks.length === 0
    ? t("projectHome.runTrackEmpty", { title })
    : `${t("projectHome.runTrackSummary", { title, ...counts, needsYou: counts["needs-you"] })}. ${t("projectHome.runTrackShown", { runs: marks.length - drawnQueued, queued: drawnQueued })}`;
  return (
    <RowFrame
      routineId={routine.id}
      second={(
        <>
          <p className="min-w-0 flex-1 basis-32 truncate text-micro text-muted-foreground">{describeSchedule(routine)}</p>
          <RunTrack marks={marks} summary={summary} testId="home-routine-track" />
        </>
      )}
    >
      <button
        type="button"
        className="min-w-0 flex-1 basis-32 truncate rounded-sm text-left text-body-sm font-medium hover:underline"
        title={title}
        onClick={() => onOpenRoutine(routine.id)}
        data-testid="home-routine-open"
      >
        {title}
      </button>
      <HealthRate health={health} />
      <StatusPill status={routineHomeStatus(routine, runningAt !== undefined)} failedStreak={health.failedStreak} testId="home-routine-status" />
    </RowFrame>
  );
}

/**
 * A row: the name and its status, then the schedule and the track. Each pair shares a line while the plate is wide enough and
 * wraps, the track to a line of its own, when it is not, so the track never runs past the plate. A wrapping pair keeps its
 * second item at the right edge, so every row's pill and track line up.
 */
function RowFrame({ routineId, children, second }: { routineId: string; children: ReactNode; second: ReactNode }) {
  const line = "flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1";
  return (
    <li className="flex min-w-0 flex-col gap-1 border-b border-border py-2 last:border-b-0" data-testid="home-routine-row" data-routine-id={routineId}>
      <div className={line}>{children}</div>
      <div className={line}>{second}</div>
    </li>
  );
}

/** A schedule item the host could not read (an invalid plugin id): it cannot run until fixed, so it needs the user. */
function InvalidRoutineRow({ invalid, onOpenRoutine }: { invalid: InvalidRoutine; onOpenRoutine: (routineId: string) => void }) {
  const { t } = useTranslation();
  return (
    <RowFrame
      routineId={invalid.id}
      second={(
        <p className="min-w-0 flex-1 text-micro text-muted-foreground" data-testid="home-routine-invalid">
          {t("projectHome.routineInvalid")} · {t("workApprovals.routineInvalidPluginId")}
        </p>
      )}
    >
      <button
        type="button"
        className="min-w-0 flex-1 basis-32 truncate rounded-sm text-left text-body-sm font-medium hover:underline"
        title={invalid.id}
        onClick={() => onOpenRoutine(invalid.id)}
        data-testid="home-routine-open"
      >
        {invalid.id}
      </button>
      <StatusPill status={{ kind: "needs-you", reason: invalid.reason }} failedStreak={0} testId="home-routine-status" />
    </RowFrame>
  );
}

/**
 * The project home's schedule card: one row per schedule item in the project (and one per item the host could not read), each
 * with its run track, its health and status pill, and the way to the schedule. Each track holds the item's latest runs; the
 * queue is the rest of today. Until the first read it says it is loading; a read that fails says so, never an empty list.
 * The home reads the schedule once (`useHomeSchedule`) and hands the same read to this card and its others.
 */
export function HomeRoutineCard({ schedule, projectRoot, now, onOpenRoutine, onOpenSchedule }: {
  schedule: ScheduleData;
  /** Undefined lists every project's items (the all-projects home). */
  projectRoot: string | undefined;
  now: Date;
  onOpenRoutine: (routineId: string) => void;
  onOpenSchedule: () => void;
}) {
  const { t } = useTranslation();
  const clock = now;
  const { records, invalid, occurrences, running, loaded, error } = schedule;
  const loading = useLoadingReveal(!loaded);
  const body = (() => {
    if (loading === "waiting") return <div aria-busy="true" className="min-h-10" data-testid="home-routines-waiting" />;
    if (loading === "shown") {
      return (
        <p role="status" aria-busy="true" className="flex items-center gap-1.5 text-body-sm text-muted-foreground" data-testid="home-routines-loading">
          <Loader size={14} />
          {t("projectHome.routinesLoading")}
        </p>
      );
    }
    const failure = error ? (
      <p role="alert" className="text-micro ave-mark-destructive" data-testid="home-routines-error">
        {scheduleReadErrorText(error)}
      </p>
    ) : null;
    if (records.length === 0 && invalid.length === 0) {
      return failure ?? (
        <p className="text-body-sm text-muted-foreground" data-testid="home-routines-empty">
          {t(projectRoot === undefined ? "projectHome.routinesEmptyAll" : "projectHome.routinesEmpty")}
        </p>
      );
    }
    return (
      <>
        {failure}
        <ul className="min-w-0" data-testid="home-routines-list">
          {records.map((routine) => (
            <RoutineRow
              key={routine.id}
              routine={routine}
              runningAt={running.get(routine.id)}
              occurrences={occurrences}
              now={clock}
              onOpenRoutine={onOpenRoutine}
            />
          ))}
          {invalid.map((entry) => <InvalidRoutineRow key={`invalid:${entry.id}`} invalid={entry} onOpenRoutine={onOpenRoutine} />)}
        </ul>
      </>
    );
  })();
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
      {body}
      <div className="flex justify-end">
        <Button type="button" variant="ghost" size="sm" onClick={onOpenSchedule} data-testid="home-routines-open-schedule">
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
          {t("workBoard.openSchedule")}
        </Button>
      </div>
    </section>
  );
}
