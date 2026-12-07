import { describe, expect, it } from "vitest";
import type { RoutineRun } from "../../../../../shared/routines-types.js";
import type { WorkItemResolved } from "../../../../../shared/work-board-types.js";
import { awayHasNews, awaySummary } from "../away-summary.js";
import { localIso } from "./home-fixtures.js";

const NOW = new Date(2026, 11, 7, 14, 0);
const at = (hour: number, minute = 0, day = 7) => localIso(day, hour, minute);
const SINCE = at(9);

const fire = (routineId: string, firedAt: string, outcome: "done" | "failed" | "blocked" | "skipped"): RoutineRun =>
  outcome === "blocked" ? { routineId, firedAt, status: "failed", reason: "routine-approval-needed" }
    : outcome === "failed" ? { routineId, firedAt, status: "failed", reason: "provider timeout" }
      : outcome === "skipped" ? { routineId, firedAt, status: "skipped", reason: { code: "chat-busy" } }
        : { routineId, firedAt, status: "done" };

type Item = Pick<WorkItemResolved, "runId" | "runStatus" | "runUpdatedAt" | "runHistory" | "workflowRunPins" | "scheduledRunIds" | "templateRunState">;

describe("awaySummary", () => {
  it("counts the routine fires since the home was left by how each reads: done, broke, or stopped for the user", () => {
    const summary = awaySummary({
      since: SINCE, until: NOW, items: [],
      routines: [{
        id: "r1",
        runs: [fire("r1", at(8), "failed"), fire("r1", at(10), "done"), fire("r1", at(11), "failed"), fire("r1", at(12), "blocked"), fire("r1", at(13), "skipped")],
      }, { id: "r2", runs: [fire("r2", at(9), "done")] }],
    });
    // The 08:00 failure is before the span; the fire at exactly 09:00 is in it; a skipped occurrence never ran.
    expect(summary).toEqual({ since: SINCE, completed: 2, failed: 1, needsYou: 1, partial: false });
    expect(awayHasNews(summary)).toBe(true);
  });

  it("counts work runs that ended in the span: completed and error, never a run the user stopped or a plan they denied", () => {
    const items: Item[] = [
      { runId: "c", runStatus: "cancelled", runUpdatedAt: at(12), runHistory: [
        { runId: "a", startedAt: at(8), endedAt: at(8, 30), status: "completed" },
        { runId: "b", startedAt: at(9, 30), endedAt: at(10), status: "completed" },
        { runId: "c", startedAt: at(11), endedAt: at(12), status: "cancelled" },
      ] },
      { runId: "e", runStatus: "error", runUpdatedAt: at(13), runHistory: [
        { runId: "d", startedAt: at(10), endedAt: at(10, 5), status: "denied" },
        { runId: "e", startedAt: at(12), endedAt: at(13), status: "error" },
      ] },
      // Waiting on the user's plan decision since 11:00.
      { runId: "f", runStatus: "awaiting_approval", runUpdatedAt: at(11), runHistory: [{ runId: "f", startedAt: at(10, 50), status: "awaiting_approval" }] },
      // Waiting since before the home was left: not news.
      { runId: "g", runStatus: "awaiting_approval", runUpdatedAt: at(8), runHistory: [{ runId: "g", startedAt: at(7), status: "awaiting_approval" }] },
    ];
    expect(awaySummary({ since: SINCE, until: NOW, routines: [], items })).toEqual({ since: SINCE, completed: 1, failed: 1, needsYou: 1, partial: false });
  });

  it("counts a schedule's template run once, from the schedule, and a fire whose run waits at a stage as needing the user", () => {
    const pin = { templateId: "t", version: 1, graphHash: "h" };
    const scheduled = (runId: string, firedAt: string) => ({ runId, pin, startedAt: firedAt, schedule: { routineId: "nightly", firedAt } });
    const items: Item[] = [
      // Fired at 10:00 and finished at 10:20: the schedule records it done, the item's history records it completed.
      { runId: "w1", runStatus: "completed", runUpdatedAt: at(10, 20), workflowRunPins: [scheduled("w1", at(10))],
        runHistory: [{ runId: "w1", startedAt: at(10), endedAt: at(10, 20), status: "completed" }] },
      // Fired at 12:00 and now waits at a stage gate: the schedule records the parked run as finished.
      { runId: "w2", runStatus: "executing", runUpdatedAt: at(12, 5), templateRunState: "awaiting_review", workflowRunPins: [scheduled("w2", at(12))],
        runHistory: [{ runId: "w2", startedAt: at(12), status: "executing" }] },
      // A run the user started from the same template counts from the board.
      { runId: "u1", runStatus: "completed", runUpdatedAt: at(11, 30), workflowRunPins: [{ runId: "u1", pin, startedAt: at(11) }],
        runHistory: [{ runId: "u1", startedAt: at(11), endedAt: at(11, 30), status: "completed" }] },
    ];
    const routines = [{ id: "nightly", runs: [fire("nightly", at(10), "done"), fire("nightly", at(12), "done")] }];
    expect(awaySummary({ since: SINCE, until: NOW, routines, items })).toEqual({ since: SINCE, completed: 2, failed: 0, needsYou: 1, partial: false });
  });

  it("keeps a scheduled run out of the work count when its attachment is gone and only the row's provenance names it", () => {
    const items: Item[] = [{ runId: "w9", runStatus: "completed", runUpdatedAt: at(10, 20), scheduledRunIds: ["w9"],
      runHistory: [{ runId: "w9", startedAt: at(10), endedAt: at(10, 20), status: "completed" }] }];
    const routines = [{ id: "nightly", runs: [fire("nightly", at(10), "done")] }];
    expect(awaySummary({ since: SINCE, until: NOW, routines, items })).toMatchObject({ completed: 1, failed: 0, needsYou: 0 });
  });

  it("places a routine run at its end where the run kept it, and counts nothing after the visit began", () => {
    const ended: RoutineRun = { routineId: "r1", firedAt: at(8, 50), status: "done", metrics: { startedAt: at(8, 50), durationMs: 20 * 60_000 } };
    const late = fire("r1", at(14, 30), "done");
    // Fired before the home was left, ended after it; the fire at 14:30 is after this visit began at 14:00.
    expect(awaySummary({ since: SINCE, until: NOW, routines: [{ id: "r1", runs: [ended, late] }], items: [] })).toMatchObject({ completed: 1 });
  });

  it("says nothing happened when the records hold nothing in the span", () => {
    const summary = awaySummary({ since: SINCE, until: NOW, routines: [{ id: "r1", runs: [fire("r1", at(8), "done")] }], items: [{ runId: undefined, runHistory: [] }] });
    expect(summary).toMatchObject({ completed: 0, failed: 0, needsYou: 0, partial: false });
    expect(awayHasNews(summary)).toBe(false);
  });

  it("marks the counts a floor when a record has let go of runs from inside the span", () => {
    // A work item keeps its last 20 runs: all 20 started after the home was left.
    const history = Array.from({ length: 20 }, (_, index) => ({ runId: `r${index}`, startedAt: at(10, index), endedAt: at(10, index + 1), status: "completed" as const }));
    expect(awaySummary({ since: SINCE, until: NOW, routines: [], items: [{ runId: "r19", runStatus: "completed", runUpdatedAt: at(10, 20), runHistory: history }] }))
      .toMatchObject({ completed: 20, partial: true });
    // Twenty runs of which the first predates the span: nothing inside it was let go.
    const older = [{ runId: "old", startedAt: at(8), endedAt: at(8, 5), status: "completed" as const }, ...history.slice(1)];
    expect(awaySummary({ since: SINCE, until: NOW, routines: [], items: [{ runId: "r19", runStatus: "completed", runUpdatedAt: at(10, 20), runHistory: older }] }).partial).toBe(false);
    // A routine keeps 35 days of runs: a span longer than that is a floor whatever it holds.
    expect(awaySummary({ since: at(9, 0, 1), until: new Date(2027, 0, 20), routines: [], items: [] }).partial).toBe(true);
  });

  it("refuses a since that is not a date rather than counting from nowhere", () => {
    expect(() => awaySummary({ since: "yesterday", until: NOW, routines: [], items: [] })).toThrow(/away-summary-since-invalid/);
  });
});
