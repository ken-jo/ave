import { describe, expect, it } from "vitest";
import type { RoutineOccurrence, RoutineRecord, RoutineRun } from "../../../../../shared/routines-types.js";
import { occurrence as fire } from "./home-fixtures.js";
import { routineHealth, routineHomeStatus, routineRunCounts, routineRunMarks, runMarkKey, RUN_TRACK_QUEUED_SLOTS, RUN_TRACK_SLOTS, type RunMark } from "../routine-runs.js";

const NOW = new Date(2026, 11, 7, 14, 20);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
const run = (firedAt: string, status: "done" | "failed" = "done"): RoutineRun =>
  status === "failed" ? { routineId: "r1", firedAt, status } : { routineId: "r1", firedAt, status };
const occurrence = (iso: string, status: RoutineOccurrence["status"] = "scheduled", routineId = "r1"): RoutineOccurrence => fire(routineId, iso, status);

describe("routineRunMarks", () => {
  it("lays the latest settled runs oldest first, whatever the day, then the run in progress, then the rest of today's queue", () => {
    const source = {
      routine: { id: "r1", runs: [run(at(7, 10), "failed"), run(at(6, 9)), run(at(7, 8)), { routineId: "r1", firedAt: at(7, 12), status: "skipped" as const, reason: { code: "chat-busy" as const } }] },
      runningAt: at(7, 14),
      occurrences: [occurrence(at(7, 16)), occurrence(at(7, 15)), occurrence(at(8, 9)), occurrence(at(7, 13)), occurrence(at(7, 18), "paused"), occurrence(at(7, 17), "scheduled", "other")],
      now: NOW,
    };
    expect(routineRunMarks(source).map((mark) => [mark.state, mark.at])).toEqual([
      ["done", at(6, 9)], ["done", at(7, 8)], ["failed", at(7, 10)], ["skipped", at(7, 12)], ["running", at(7, 14)], ["queued", at(7, 15)], ["queued", at(7, 16)],
    ]);
    expect(routineRunCounts(source)).toEqual({ done: 2, "needs-you": 0, failed: 1, skipped: 1, running: 1, queued: 2 });
  });

  it("never shows the run in progress twice once its fire is also recorded", () => {
    const marks = routineRunMarks({ routine: { id: "r1", runs: [run(at(1, 0)), run(at(7, 14))] }, runningAt: at(7, 14), occurrences: [], now: NOW });
    expect(marks.map((mark) => [mark.state, mark.at])).toEqual([["done", at(1, 0)], ["running", at(7, 14)]]);
  });

  it("keeps the track to 24 marks, letting the oldest runs go first", () => {
    const runs = Array.from({ length: 30 }, (_, index) => run(new Date(2026, 11, 7, 0, index).toISOString()));
    const marks = routineRunMarks({ routine: { id: "r1", runs }, runningAt: undefined, occurrences: [occurrence(at(7, 15)), occurrence(at(7, 16))], now: NOW });
    expect(marks).toHaveLength(RUN_TRACK_SLOTS);
    expect(marks.at(0)?.at).toBe(runs[8]?.firedAt);
    expect(marks.slice(-2).map((mark) => mark.state)).toEqual(["queued", "queued"]);
  });

  it("keeps a frequent routine's history: a 30-minute item with 16 runs and 31 fires queued draws its 16 runs and the next few", () => {
    const morning = new Date(2026, 11, 7, 8, 20);
    const runs = Array.from({ length: 16 }, (_, index) => run(new Date(2026, 11, 7, 0, index * 30).toISOString()));
    // Every half hour from 08:30 to 23:30: 31 fires still ahead today.
    const occurrences = Array.from({ length: 31 }, (_, index) => occurrence(new Date(2026, 11, 7, 8, 30 + index * 30).toISOString()));
    const source = { routine: { id: "r1", runs }, runningAt: undefined, occurrences, now: morning };
    const marks = routineRunMarks(source);
    expect(marks.filter((mark) => mark.state === "done")).toHaveLength(16);
    expect(marks.filter((mark) => mark.state === "queued")).toHaveLength(RUN_TRACK_QUEUED_SLOTS);
    // The summary counts every queued fire today, not the few the track draws.
    expect(routineRunCounts(source)).toEqual({ done: 16, "needs-you": 0, failed: 0, skipped: 0, running: 0, queued: 31 });
  });

  it("counts every failed run the record holds, though the track draws 24", () => {
    const runs = Array.from({ length: 100 }, (_, index) => run(new Date(2026, 11, 3, 0, index).toISOString(), "failed"));
    const source = { routine: { id: "r1", runs }, runningAt: undefined, occurrences: [], now: NOW };
    expect(routineRunMarks(source)).toHaveLength(RUN_TRACK_SLOTS);
    expect(routineRunCounts(source).failed).toBe(100);
  });

  it("marks a fire stopped on an approval or an allow rule needs-you and counts it apart from the runs that broke", () => {
    const runs: RoutineRun[] = [
      run(at(7, 8), "failed"),
      { routineId: "r1", firedAt: at(7, 9), status: "failed", reason: "routine-tool-calls-blocked" },
      { routineId: "r1", firedAt: at(7, 10), status: "failed", reason: "routine-approval-needed" },
    ];
    const source = { routine: { id: "r1", runs }, runningAt: undefined, occurrences: [], now: NOW };
    expect(routineRunMarks(source).map((mark) => mark.state)).toEqual(["failed", "needs-you", "needs-you"]);
    expect(routineRunCounts(source)).toMatchObject({ failed: 1, "needs-you": 2 });
  });

  it("draws nothing for a routine with no runs and nothing queued", () => {
    expect(routineRunMarks({ routine: { id: "r1" }, runningAt: undefined, occurrences: [], now: NOW })).toEqual([]);
  });

  it("gives each mark a key that stays with its run across reads", () => {
    const first = routineRunMarks({ routine: { id: "r1", runs: [run(at(7, 8))] }, runningAt: undefined, occurrences: [], now: NOW });
    const later = routineRunMarks({ routine: { id: "r1", runs: [run(at(7, 8)), run(at(7, 9))] }, runningAt: undefined, occurrences: [], now: NOW });
    expect(later.map(runMarkKey)).toContain(runMarkKey(first[0] as RunMark));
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

  it("says an active routine with missing plugins needs you, and a run failure beside it stays failed", () => {
    const needsAttention = { missingPluginIds: ["gh"] };
    expect(routineHomeStatus({ needsAttention, lastFiredAt: at(7, 1) }, false)).toEqual({ kind: "needs-you", reason: "plugins-missing", missingPluginIds: ["gh"] });
    expect(routineHomeStatus({ needsAttention, dismissedAt: at(7, 2), lastFiredAt: at(7, 1) }, false)).toEqual({ kind: "ok" });
    expect(routineHomeStatus({ needsAttention, lastFailure: failure("provider timeout") }, false)).toEqual({ kind: "failed", reason: "provider timeout" });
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

describe("routineHealth", () => {
  const blocked = (firedAt: string): RoutineRun => ({ routineId: "r1", firedAt, status: "failed", reason: "routine-tool-calls-blocked" });
  const skipped = (firedAt: string): RoutineRun => ({ routineId: "r1", firedAt, status: "skipped", reason: { code: "chat-busy" } });

  it("rates done over the fires that ran, leaving skipped occurrences out of both sides", () => {
    const health = routineHealth({
      routine: { id: "r1", runs: [run(at(1, 8)), run(at(2, 8)), run(at(3, 8), "failed"), skipped(at(4, 8)), blocked(at(5, 8)), run(at(6, 8))] },
      runningAt: undefined,
    });
    // 3 done of 5 that ran (done, done, failed, needs-you, done): 60%.
    expect(health).toEqual({ done: 3, counted: 5, rate: 60, failedStreak: 0 });
  });

  it("has no rate for a routine that never ran, rather than 0%", () => {
    expect(routineHealth({ routine: { id: "r1" }, runningAt: undefined })).toEqual({ done: 0, counted: 0, rate: null, failedStreak: 0 });
    expect(routineHealth({ routine: { id: "r1", runs: [skipped(at(1, 8))] }, runningAt: undefined }).rate).toBeNull();
  });

  it("counts the latest fires that broke in a row, passing over skips; a needs-you or done fire ends the streak", () => {
    const streak = (runs: RoutineRun[]) => routineHealth({ routine: { id: "r1", runs }, runningAt: undefined }).failedStreak;
    expect(streak([run(at(1, 8)), run(at(2, 8), "failed"), skipped(at(3, 8)), run(at(4, 8), "failed"), run(at(5, 8), "failed")])).toBe(3);
    expect(streak([run(at(1, 8), "failed"), blocked(at(2, 8)), run(at(3, 8), "failed")])).toBe(1);
    expect(streak([run(at(1, 8), "failed"), run(at(2, 8))])).toBe(0);
    // Order is by fire time, whatever order the record lists them in.
    expect(streak([run(at(5, 8), "failed"), run(at(1, 8)), run(at(4, 8), "failed")])).toBe(2);
  });

  it("leaves the run in progress out: it has not settled", () => {
    const health = routineHealth({ routine: { id: "r1", runs: [run(at(1, 8)), run(at(2, 8), "failed")] }, runningAt: at(2, 8) });
    expect(health).toEqual({ done: 1, counted: 1, rate: 100, failedStreak: 0 });
  });
});
