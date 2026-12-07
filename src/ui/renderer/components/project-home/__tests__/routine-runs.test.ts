import { describe, expect, it } from "vitest";
import type { RoutineOccurrence, RoutineRecord, RoutineRun } from "../../../../../shared/routines-types.js";
import { countMarks, periodStart, routineHomeStatus, routineRunMarks, RUN_TRACK_SLOTS } from "../routine-runs.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
const run = (firedAt: string, status: "done" | "failed" = "done"): RoutineRun =>
  status === "failed" ? { routineId: "r1", firedAt, status } : { routineId: "r1", firedAt, status };
const occurrence = (iso: string, status: RoutineOccurrence["status"] = "scheduled", routineId = "r1"): RoutineOccurrence => ({ routineId, at: iso, status });

describe("routineRunMarks", () => {
  it("lays the period's settled runs oldest first, then the run in progress, then the rest of today's queue", () => {
    const marks = routineRunMarks({
      routine: { id: "r1", runs: [run(at(7, 10), "failed"), run(at(6, 9)), run(at(7, 8)), { routineId: "r1", firedAt: at(7, 12), status: "skipped", reason: { code: "chat-busy" } }] },
      runningAt: at(7, 14),
      occurrences: [occurrence(at(7, 16)), occurrence(at(7, 15)), occurrence(at(8, 9)), occurrence(at(7, 13)), occurrence(at(7, 18), "paused"), occurrence(at(7, 17), "scheduled", "other")],
      since: periodStart("today", NOW),
      now: NOW,
    });
    expect(marks.map((mark) => [mark.state, mark.at])).toEqual([
      ["done", at(7, 8)], ["failed", at(7, 10)], ["skipped", at(7, 12)], ["running", at(7, 14)], ["queued", at(7, 15)], ["queued", at(7, 16)],
    ]);
    expect(countMarks(marks)).toEqual({ done: 1, failed: 1, skipped: 1, running: 1, queued: 2 });
  });

  it("counts a longer period, and never shows the run in progress twice once its fire is also recorded", () => {
    const marks = routineRunMarks({
      routine: { id: "r1", runs: [run(new Date(2026, 10, 30, 23, 59).toISOString()), run(at(1, 0)), run(at(7, 14))] },
      runningAt: at(7, 14),
      occurrences: [],
      since: periodStart("week", NOW),
      now: NOW,
    });
    expect(marks.map((mark) => [mark.state, mark.at])).toEqual([["done", at(1, 0)], ["running", at(7, 14)]]);
    expect(periodStart("month", NOW)).toEqual(new Date(2026, 10, 8));
  });

  it("keeps the track to 24 marks, letting the oldest runs go first", () => {
    const runs = Array.from({ length: 30 }, (_, index) => run(new Date(2026, 11, 7, 0, index).toISOString()));
    const marks = routineRunMarks({
      routine: { id: "r1", runs },
      runningAt: undefined,
      occurrences: [occurrence(at(7, 15)), occurrence(at(7, 16))],
      since: periodStart("today", NOW),
      now: NOW,
    });
    expect(marks).toHaveLength(RUN_TRACK_SLOTS);
    expect(marks.at(0)?.at).toBe(runs[8]?.firedAt);
    expect(marks.slice(-2).map((mark) => mark.state)).toEqual(["queued", "queued"]);
  });

  it("draws nothing for a routine with no runs and nothing queued", () => {
    expect(routineRunMarks({ routine: { id: "r1" }, runningAt: undefined, occurrences: [], since: periodStart("today", NOW), now: NOW })).toEqual([]);
  });
});

describe("routineHomeStatus", () => {
  const failure = (reason: string, acknowledgedAt?: string): RoutineRecord["lastFailure"] => ({
    kind: "error", reason, firedAt: at(7, 10), at: at(7, 10), ...(acknowledgedAt ? { acknowledgedAt } : {}),
  });

  it("puts a run stopped on an approval or an allow rule first: it needs you, even while another run goes", () => {
    for (const reason of ["routine-approval-needed", "routine-tool-calls-blocked"]) {
      expect(routineHomeStatus({ lastFailure: failure(reason) }, true)).toEqual({ kind: "needs-you", reason });
    }
  });

  it("calls any other unacknowledged failure failed, then running, paused, ok and never run", () => {
    expect(routineHomeStatus({ lastFailure: failure("provider timeout") }, true)).toEqual({ kind: "failed", reason: "provider timeout" });
    expect(routineHomeStatus({ lastFailure: { kind: "shutdown-timeout", firedAt: at(7, 1), at: at(7, 1) } }, false)).toEqual({ kind: "failed", reason: undefined });
    expect(routineHomeStatus({ lastFailure: failure("routine-approval-needed", at(7, 11)), lastFiredAt: at(7, 10) }, true)).toEqual({ kind: "running" });
    expect(routineHomeStatus({ pausedAt: at(6, 1), lastFiredAt: at(6, 0) }, false)).toEqual({ kind: "paused" });
    expect(routineHomeStatus({ lastFiredAt: at(6, 0) }, false)).toEqual({ kind: "ok" });
    expect(routineHomeStatus({}, false)).toEqual({ kind: "idle" });
  });
});
