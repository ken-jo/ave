// Next-fire arithmetic for at-based repeats. The store advances a fired item with it and the schedule panel expands occurrences with it,
// so the grid draws exactly the times the scheduler will fire. Each function returns the first fire strictly after `nowMs`.
import type { RoutineRecord, RoutineRepeat, RoutineSchedule } from "../shared/routines-types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function advanceFixed(atIso: string, intervalMs: number, nowMs: number): string {
  const d = new Date(atIso);
  if (intervalMs <= 0) return d.toISOString();
  if (d.getTime() <= nowMs) {
    const skips = Math.floor((nowMs - d.getTime()) / intervalMs) + 1;
    d.setTime(d.getTime() + skips * intervalMs);
  }
  return d.toISOString();
}

// Keep the original calendar day across skipped months so February clamping does not permanently shift a 31st-day schedule.
function advanceMonthly(atIso: string, nowMs: number, originalDay: number): string {
  const d = new Date(atIso);
  while (d.getTime() <= nowMs) {
    // Set day=1 first to avoid month-overflow when current day > target-month days.
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const maxDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(originalDay, maxDay));
  }
  return d.toISOString();
}

/** The first fire of an at-based repeat after `nowMs`, or null for a kind that does not advance `at` (none, cron). */
export function advanceRepeatAt(atIso: string, repeat: RoutineRepeat | undefined, nowMs: number): string | null {
  switch (repeat?.kind) {
    case "daily": return advanceFixed(atIso, DAY_MS, nowMs);
    case "weekly": return advanceFixed(atIso, 7 * DAY_MS, nowMs);
    case "monthly": return advanceMonthly(atIso, nowMs, new Date(atIso).getUTCDate());
    case "interval": return advanceFixed(atIso, repeat.intervalMs, nowMs);
    default: return null;
  }
}

export function isOneShot(record: RoutineRecord): boolean {
  const repeat = record.schedule?.repeat;
  return !repeat || repeat.kind === "none";
}

/** A run before the scheduled instant leaves the one-shot slot pending. */
export function isOneShotSlotConsumed(record: RoutineRecord): boolean {
  const { schedule, lastFiredAt, oneShotSlotConsumed } = record;
  if (!isOneShot(record)) return false;
  if (oneShotSlotConsumed !== undefined) return oneShotSlotConsumed;
  // Older records only stored the fire's history timestamp.
  return !!lastFiredAt && (schedule?.at === undefined || Date.parse(lastFiredAt) >= Date.parse(schedule.at));
}

/** A one-shot whose time passed while it was paused was missed; resuming does not catch it up. */
function isMissedWhilePaused(record: RoutineRecord): boolean {
  if (!isOneShot(record) || !record.schedule?.at) return false;
  return Date.parse(record.schedule.at) <= Date.parse(record.resumedAt ?? "");
}

function isOneShotOverdue(record: RoutineRecord, nowMs: number): boolean {
  return isOneShot(record) && !isOneShotSlotConsumed(record) && Date.parse(record.schedule?.at ?? "") <= nowMs;
}

export function hasUnrecordedPausedOneShotMiss(record: RoutineRecord, nowMs: number): boolean {
  return record.trigger === "schedule" && !!record.pausedAt && record.missedAt === undefined && isOneShotOverdue(record, nowMs);
}

export function isOneShotMissed(record: RoutineRecord, nowMs: number): boolean {
  return (isOneShot(record) && record.missedAt !== undefined) || isMissedWhilePaused(record)
    || hasUnrecordedPausedOneShotMiss(record, nowMs);
}

export function isOneShotSpent(record: RoutineRecord, nowMs: number): boolean {
  return isOneShotSlotConsumed(record) || isOneShotMissed(record, nowMs);
}

export function recordScheduleMiss(record: RoutineRecord, now: string): boolean {
  if (record.missedAt !== undefined || !(isMissedWhilePaused(record) || isOneShotOverdue(record, Date.parse(now)))) return false;
  record.missedAt = now;
  return true;
}

export function recordScheduleResume(record: RoutineRecord, now: string): void {
  recordScheduleMiss(record, now);
  record.resumedAt = now;
}

const REPEAT_KINDS = new Set(["none", "daily", "weekly", "monthly", "interval", "cron"]);

/** The structural shape of a schedule, from disk or IPC; value limits are checked separately by the store's validation. */
export function isRoutineScheduleShape(value: unknown): value is RoutineSchedule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (s.at !== undefined && typeof s.at !== "string") return false;
  if (s.repeat === undefined) return true;
  if (!s.repeat || typeof s.repeat !== "object" || Array.isArray(s.repeat)) return false;
  const r = s.repeat as Record<string, unknown>;
  if (typeof r.kind !== "string" || !REPEAT_KINDS.has(r.kind)) return false;
  if (r.kind === "interval" && typeof r.intervalMs !== "number") return false;
  if (r.kind === "cron" && typeof r.expression !== "string") return false;
  return true;
}

/**
 * Two schedules fire at the same times when these keys match. A cron schedule is its expression alone, with whitespace
 * runs collapsed, because cron ignores `at`. Any other schedule is `at` as an instant plus its repeat ("none" when absent).
 */
export function scheduleIdentity(schedule: RoutineSchedule | undefined): string {
  if (!schedule) return "none";
  const repeat = schedule.repeat;
  if (repeat?.kind === "cron") return JSON.stringify(["cron", repeat.expression.trim().replace(/\s+/g, " ")]);
  const at = schedule.at === undefined ? null : Date.parse(schedule.at);
  return JSON.stringify([at, repeat?.kind ?? "none", repeat?.kind === "interval" ? repeat.intervalMs : null]);
}
