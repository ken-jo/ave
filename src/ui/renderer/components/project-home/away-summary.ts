// The project home's 자리 비운 사이 card: what finished, broke or came to need the user since the home was last left. Read from
// the records that hold it (each routine's settled runs and each work item's run history), never estimated.
import {
  MAX_ROUTINE_RUNS, ROUTINE_RUN_RETENTION_MS, routineRunDisplay, type RoutineRecord, type RoutineRun,
} from "../../../../shared/routines-types.js";
import { RUN_HISTORY_CAP, type WorkItemResolved } from "../../../../shared/work-board-types.js";

export interface AwaySummary {
  /** When the home was last left (ISO). */
  since: string;
  /** Routine fires that finished (by when they ended, where the run kept it) and work runs that completed. */
  completed: number;
  /** Routine fires that broke and work runs that ended in error. A run the user stopped or a plan the user denied is the user's
   * own act, not a failure, and is not counted. */
  failed: number;
  /** Routine fires stopped for an approval or an allow rule (`routineRunDisplay`), and work runs that came to wait on the user's
   * plan decision. */
  needsYou: number;
  /** A record had already let go of runs from inside the span (a routine keeps 35 days and 500 runs, a work item its last 20),
   * so the counts are a floor. */
  partial: boolean;
}

type AwayItem = Pick<WorkItemResolved, "runId" | "runStatus" | "runUpdatedAt" | "runHistory" | "workflowRunPins" | "scheduledRunIds" | "templateRunState">;

/**
 * When a routine run ended: its recorded start plus its duration where the run kept them, else when it fired. A run without
 * metrics (a notification, a template run, an older record) is placed at its fire, so a fire just before the home was left that
 * ended after it is not counted. The record keeps no other end time.
 */
function routineRunEnd(run: RoutineRun): number {
  const metrics = run.metrics;
  const started = metrics ? Date.parse(metrics.startedAt) : Number.NaN;
  return metrics && Number.isFinite(started) ? started + metrics.durationMs : Date.parse(run.firedAt);
}

const fireKey = (routineId: string, firedAt: string) => `${routineId}\u0000${firedAt}`;

/**
 * What happened between `since` and `until` (when this visit began). A schedule that runs a template records each fire as one of
 * its runs and also starts a work run for it: the fire is counted once, from the routine, and a fire whose work run now waits at a
 * stage for the user counts as needing the user (the routine records a parked run as finished).
 */
export function awaySummary(input: {
  since: string;
  until: Date;
  routines: readonly Pick<RoutineRecord, "id" | "runs">[];
  items: readonly AwayItem[];
}): AwaySummary {
  const since = Date.parse(input.since);
  if (!Number.isFinite(since)) throw new Error(`away-summary-since-invalid: ${input.since}`);
  const until = input.until.getTime();
  const inside = (at: number) => at >= since && at <= until;
  const insideIso = (iso: string | undefined) => iso !== undefined && inside(Date.parse(iso));
  const summary: AwaySummary = { since: input.since, completed: 0, failed: 0, needsYou: 0, partial: until - since > ROUTINE_RUN_RETENTION_MS };
  const scheduledRuns = new Set<string>();
  const parkedFires = new Set<string>();
  for (const item of input.items) {
    for (const runId of item.scheduledRunIds ?? []) scheduledRuns.add(runId);
    for (const pin of item.workflowRunPins ?? []) {
      if (pin.schedule === undefined) continue;
      scheduledRuns.add(pin.runId);
      if (pin.runId === item.runId && item.templateRunState === "awaiting_review") parkedFires.add(fireKey(pin.schedule.routineId, pin.schedule.firedAt));
    }
  }
  for (const routine of input.routines) {
    const runs = (routine.runs ?? []).filter((run) => run.routineId === routine.id);
    for (const run of runs) {
      if (!inside(routineRunEnd(run))) continue;
      const display = routineRunDisplay(run);
      if (display === "done" && parkedFires.has(fireKey(run.routineId, run.firedAt))) summary.needsYou += 1;
      else if (display === "done") summary.completed += 1;
      else if (display === "failed") summary.failed += 1;
      else if (display === "needs-you") summary.needsYou += 1;
    }
    const oldest = runs.reduce<string | undefined>((min, run) => (min === undefined || run.firedAt < min ? run.firedAt : min), undefined);
    if (runs.length >= MAX_ROUTINE_RUNS && oldest !== undefined && Date.parse(oldest) > since) summary.partial = true;
  }
  for (const item of input.items) {
    const history = item.runHistory ?? [];
    for (const entry of history) {
      if (scheduledRuns.has(entry.runId)) continue;
      if (entry.status === "completed" && insideIso(entry.endedAt)) summary.completed += 1;
      else if (entry.status === "error" && insideIso(entry.endedAt)) summary.failed += 1;
    }
    // The item's current run waits on the user's plan decision, and came to since the home was left.
    if (item.runStatus === "awaiting_approval" && !(item.runId !== undefined && scheduledRuns.has(item.runId)) && insideIso(item.runUpdatedAt)) summary.needsYou += 1;
    const oldest = history[0]?.startedAt;
    if (history.length >= RUN_HISTORY_CAP && oldest !== undefined && Date.parse(oldest) > since) summary.partial = true;
  }
  return summary;
}

/** How many things happened while away. */
export function awayTotal(summary: AwaySummary): number {
  return summary.completed + summary.failed + summary.needsYou;
}

/** Whether anything happened while away. */
export function awayHasNews(summary: AwaySummary): boolean {
  return awayTotal(summary) > 0;
}
