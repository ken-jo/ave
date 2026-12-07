// The project home's schedule card reads each routine's own run history (RoutineRecord.runs), the run in progress and the rest
// of today's queue, and turns them into a fixed track of marks and one status. Real data only: an empty slot stays empty.
import { routineFailureNeedsYou, routineRunDisplay, type RoutineOccurrence, type RoutineRecord, type RoutineRun, type RoutineRunDisplay } from "../../../../shared/routines-types.js";

/** The marks one track holds: the latest runs, the run in progress and what is queued after it. */
export const RUN_TRACK_SLOTS = 24;
/** The most of today's queue a track draws, so a frequent schedule never pushes its own history off the track. */
export const RUN_TRACK_QUEUED_SLOTS = 4;

/** Local midnight at the end of today: the queue runs to here. */
function endOfToday(now: Date): Date {
  const end = new Date(now);
  end.setHours(24, 0, 0, 0);
  return end;
}

/** A settled run reads as `routineRunDisplay` says (a fire stopped for an approval or an allow rule needs you), then the run in
 * progress and the queue. */
export type RunMarkState = RoutineRunDisplay | "running" | "queued";

export type RunMark =
  | { state: RoutineRunDisplay; at: string; run: RoutineRun }
  | { state: "running" | "queued"; at: string };

/** A mark's identity across reads: its state and when it fired or is due. A run that settles keeps its time and changes state. */
export function runMarkKey(mark: RunMark): string {
  return `${mark.state}:${mark.at}`;
}

interface RunSource {
  routine: Pick<RoutineRecord, "id" | "runs">;
  /** firedAt of the run in progress, from the host's running list. */
  runningAt: string | undefined;
  occurrences: readonly RoutineOccurrence[];
  now: Date;
}

/** The routine's settled runs, oldest first (the run in progress is not settled yet). */
function settledRuns(input: Pick<RunSource, "routine" | "runningAt">): RoutineRun[] {
  return (input.routine.runs ?? [])
    .filter((run) => run.routineId === input.routine.id && run.firedAt !== input.runningAt)
    .sort((a, b) => a.firedAt.localeCompare(b.firedAt));
}

/** Today's scheduled fires still ahead, soonest first. */
function queuedFires(input: RunSource): string[] {
  const now = input.now.getTime();
  const end = endOfToday(input.now).getTime();
  return input.occurrences
    .filter((occurrence) => {
      const at = Date.parse(occurrence.at);
      return occurrence.routineId === input.routine.id && occurrence.status === "scheduled" && at > now && at < end;
    })
    .map((occurrence) => occurrence.at)
    .sort();
}

/**
 * One routine's track, oldest first: its latest settled runs, then the run in progress, then the next few of today's queue
 * (at most `RUN_TRACK_QUEUED_SLOTS`). The rest of the track is history, so a routine that fires every half hour still shows
 * the runs it made; when the history does not fit, the oldest runs give way.
 */
export function routineRunMarks(input: RunSource & { slots?: number }): RunMark[] {
  const slots = input.slots ?? RUN_TRACK_SLOTS;
  const running: RunMark[] = input.runningAt === undefined ? [] : [{ state: "running", at: input.runningAt }];
  const queued = queuedFires(input)
    .slice(0, Math.min(RUN_TRACK_QUEUED_SLOTS, Math.max(0, slots - running.length)))
    .map((at): RunMark => ({ state: "queued", at }));
  const room = Math.max(0, slots - running.length - queued.length);
  const settled = settledRuns(input).map((run): RunMark => ({ state: routineRunDisplay(run), at: run.firedAt, run }));
  return [...(room === 0 ? [] : settled.slice(-room)), ...running, ...queued];
}

/**
 * What the routine's record holds, whatever the track has room to draw: every settled run it keeps by outcome, the run in
 * progress, and every fire still queued today. The track's accessible summary and the failed pill state these totals.
 */
export function routineRunCounts(input: RunSource): Record<RunMarkState, number> {
  const counts: Record<RunMarkState, number> = {
    done: 0, "needs-you": 0, failed: 0, skipped: 0, running: input.runningAt === undefined ? 0 : 1, queued: queuedFires(input).length,
  };
  for (const run of settledRuns(input)) counts[routineRunDisplay(run)] += 1;
  return counts;
}

/**
 * The one status a routine row's pill shows, the first that holds:
 * `failed`: its latest fire failed for a reason other than an approval or an allow rule, unacknowledged (a run failure, red);
 * `needs-you`: something only the user can settle, unacknowledged: its latest fire was stopped for an approval or an allow rule
 *   (every call refused, or one needing an approver with none there), or it names plugins that are not installed;
 * `running`: a run is in progress;
 * `paused`; `ok`: it has run before; `idle`: it never has.
 * The 확인 필요 stack draws the same split: only a run failure is destructive, everything the user can settle is the signal.
 */
export type RoutineHomeStatus =
  | { kind: "needs-you"; reason: string; missingPluginIds?: readonly string[] }
  | { kind: "failed"; reason: string | undefined }
  | { kind: "running" | "paused" | "ok" | "idle" };

export function routineHomeStatus(
  routine: Pick<RoutineRecord, "lastFailure" | "pausedAt" | "lastFiredAt" | "runs" | "needsAttention" | "dismissedAt">,
  running: boolean,
): RoutineHomeStatus {
  const failure = routine.lastFailure && routine.lastFailure.acknowledgedAt === undefined ? routine.lastFailure : undefined;
  if (failure && !routineFailureNeedsYou(failure)) return { kind: "failed", reason: failure.kind === "error" ? failure.reason : undefined };
  if (failure?.kind === "error") return { kind: "needs-you", reason: failure.reason };
  // The schedule list's own rule for missing plugins: an active (not dismissed) record the host marked.
  if (routine.needsAttention && routine.dismissedAt === undefined) {
    return { kind: "needs-you", reason: "plugins-missing", missingPluginIds: routine.needsAttention.missingPluginIds };
  }
  if (running) return { kind: "running" };
  if (routine.pausedAt) return { kind: "paused" };
  return routine.lastFiredAt || (routine.runs?.length ?? 0) > 0 ? { kind: "ok" } : { kind: "idle" };
}

/**
 * A routine's health over the settled runs its record holds (the store keeps 35 days, at most 500):
 * `rate`: the share of its fires that finished, done over done + failed + needs-you, in whole percent; a skipped occurrence never
 *   ran, so it counts for neither side; null with no such fire, so a routine that never ran has no rate rather than 0%.
 * `failedStreak`: how many of its latest fires in a row broke (`routineRunDisplay` failed). A fire stopped for an approval or an
 *   allow rule needs the user and ends the streak, as a done fire does; a skipped occurrence is passed over.
 */
export interface RoutineHealth {
  done: number;
  counted: number;
  rate: number | null;
  failedStreak: number;
}

export function routineHealth(input: Pick<RunSource, "routine" | "runningAt">): RoutineHealth {
  const runs = settledRuns(input).map(routineRunDisplay);
  const done = runs.filter((state) => state === "done").length;
  const counted = runs.filter((state) => state !== "skipped").length;
  let failedStreak = 0;
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const state = runs[index];
    if (state === "skipped") continue;
    if (state !== "failed") break;
    failedStreak += 1;
  }
  return { done, counted, rate: counted === 0 ? null : Math.round((done / counted) * 100), failedStreak };
}
