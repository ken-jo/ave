// Fixtures the project home's tests share.
import type { RoutineOccurrence } from "../../../../../shared/routines-types.js";

/** A local time in December 2026, as ISO. */
export const localIso = (day: number, hour: number, minute = 0): string => new Date(2026, 11, day, hour, minute).toISOString();

/** One projected fire of a schedule item. */
export const occurrence = (routineId: string, at: string, status: RoutineOccurrence["status"] = "scheduled"): RoutineOccurrence => ({ routineId, at, status });
