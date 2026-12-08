// Schedule projections for the day, week and month grids. Future times use the scheduler's next-fire arithmetic,
// and missed one-shots stay at their original time so the user can act on them.
import { MAX_OCCURRENCES_PER_ROUTINE, type RoutineOccurrence, type RoutineRecord } from "../shared/routines-types.js";
import { advanceRepeatAt, isOneShotMissed, isOneShotSlotConsumed } from "./schedule-advance.js";
import { parseCronExpression, nextCronFire } from "./cron-evaluator.js";


export interface OccurrenceRange {
  /** Inclusive start, epoch ms. */
  from: number;
  /** Exclusive end, epoch ms. */
  to: number;
  now: number;
}

// Past runs come from the item's sessions and lastFiredAt. Projection only adds pending and missed occurrences.
export function listRoutineOccurrences(records: readonly RoutineRecord[], range: OccurrenceRange): RoutineOccurrence[] {
  const out: RoutineOccurrence[] = [];
  const start = Math.max(range.from, range.now);
  for (const record of records) {
    if (record.dismissedAt || record.trigger !== "schedule" || !record.schedule) continue;
    const { at } = record.schedule;
    if (at !== undefined && isOneShotMissed(record, range.now)) {
      // Draw the miss where it was due so its controls stay accessible.
      const due = Date.parse(at);
      if (due >= range.from && due < range.to) out.push({ routineId: record.id, at, status: "missed" });
      continue;
    }
    const status = record.orphanedAt || record.chatDeletionStatus ? "orphaned" : record.pausedAt ? "paused" : "scheduled";
    for (const at of expand(record, start, range.to, range.now)) out.push({ routineId: record.id, at, status });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.routineId.localeCompare(b.routineId));
}

function expand(record: RoutineRecord, start: number, end: number, now: number): string[] {
  const schedule = record.schedule!;
  const repeat = schedule.repeat;
  const times: string[] = [];
  if (repeat?.kind === "cron") {
    const fields = parseCronExpression(repeat.expression);
    if (!fields) return times;
    // nextCronFire scans from the minute after its argument, so start one minute early to include `start` itself.
    let cursor = new Date(start - 60_000);
    while (times.length < MAX_OCCURRENCES_PER_ROUTINE) {
      const minutesLeft = Math.ceil((end - cursor.getTime()) / 60_000);
      if (minutesLeft <= 0) break;
      const next = nextCronFire(fields, cursor, minutesLeft);
      if (!next || next.getTime() >= end) break;
      times.push(next.toISOString());
      cursor = next;
    }
    return times;
  }
  if (!schedule.at) return times;
  if (isOneShotSlotConsumed(record)) return times;
  let at = Date.parse(schedule.at);
  if (!Number.isFinite(at)) return times;
  // A next fire already past is due on the next scheduler pass: it runs once now, then the series continues after now.
  if (at < now) {
    if (now < end && now >= start) times.push(new Date(now).toISOString());
    const after = advanceRepeatAt(schedule.at, repeat, now);
    if (after === null) return times;
    at = Date.parse(after);
  }
  let iso = new Date(at).toISOString();
  // Jump fixed-length repeats straight to the range; monthly keeps chaining because each fire re-reads its day from the clamped `at`.
  if (at < start && repeat && repeat.kind !== "monthly" && repeat.kind !== "none") {
    const jumped = advanceRepeatAt(iso, repeat, start - 1);
    if (jumped !== null) {
      iso = jumped;
      at = Date.parse(jumped);
    }
  }
  while (times.length < MAX_OCCURRENCES_PER_ROUTINE && at < end) {
    if (at >= start) times.push(iso);
    const next = advanceRepeatAt(iso, repeat, at);
    if (next === null) break;
    iso = next;
    at = Date.parse(next);
  }
  return times;
}
