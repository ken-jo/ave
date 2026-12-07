// The project home's 자리 비운 사이 card: what finished, broke or came to need the user since the home was last left. Read from
// the records that hold it (each routine's settled runs and each work item's run history), never estimated.
import {
  MAX_ROUTINE_RUNS, ROUTINE_RUN_RETENTION_MS, routineRunDisplay, type RoutineRecord,
} from "../../../../shared/routines-types.js";
import { RUN_HISTORY_CAP, type WorkItem } from "../../../../shared/work-board-types.js";

export interface AwaySummary {
  /** When the home was last left (ISO). */
  since: string;
  /** Routine fires that finished and work runs that completed. */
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

export function awaySummary(input: {
  since: string;
  now: Date;
  routines: readonly Pick<RoutineRecord, "id" | "runs">[];
  items: readonly Pick<WorkItem, "runId" | "runStatus" | "runUpdatedAt" | "runHistory">[];
}): AwaySummary {
  const since = Date.parse(input.since);
  if (!Number.isFinite(since)) throw new Error(`away-summary-since-invalid: ${input.since}`);
  const now = input.now.getTime();
  const inside = (iso: string | undefined) => {
    if (iso === undefined) return false;
    const at = Date.parse(iso);
    return at >= since && at <= now;
  };
  const summary: AwaySummary = { since: input.since, completed: 0, failed: 0, needsYou: 0, partial: now - since > ROUTINE_RUN_RETENTION_MS };
  for (const routine of input.routines) {
    const runs = (routine.runs ?? []).filter((run) => run.routineId === routine.id);
    for (const run of runs) {
      if (!inside(run.firedAt)) continue;
      const display = routineRunDisplay(run);
      if (display === "done") summary.completed += 1;
      else if (display === "failed") summary.failed += 1;
      else if (display === "needs-you") summary.needsYou += 1;
    }
    const oldest = runs.reduce<string | undefined>((min, run) => (min === undefined || run.firedAt < min ? run.firedAt : min), undefined);
    if (runs.length >= MAX_ROUTINE_RUNS && oldest !== undefined && Date.parse(oldest) > since) summary.partial = true;
  }
  for (const item of input.items) {
    const history = item.runHistory ?? [];
    for (const entry of history) {
      if (entry.status === "completed" && inside(entry.endedAt)) summary.completed += 1;
      else if (entry.status === "error" && inside(entry.endedAt)) summary.failed += 1;
    }
    // The item's current run waits on the user's plan decision, and came to since the home was left.
    if (item.runStatus === "awaiting_approval" && inside(item.runUpdatedAt)) summary.needsYou += 1;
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
