import { describe, expect, it } from "vitest";
import type { RoutineRecord } from "../../../../../shared/routines-types.js";
import { localIso as at, occurrence as scheduled } from "./home-fixtures.js";
import type { WorkItemResolved } from "../../../../../shared/work-board-types.js";
import { NEXT_DAY_ROW_LIMIT, nextDay } from "../next-day.js";

const NOW = new Date(2026, 11, 7, 14, 10);

function routine(id: string, patch: Partial<RoutineRecord> = {}): RoutineRecord {
  return { id, title: id, trigger: "schedule", execution: "llm-session", prePrompt: "p", createdAt: at(1, 8), ...patch };
}
function item(id: number, patch: Partial<WorkItemResolved>): WorkItemResolved {
  return {
    id, title: `item ${id}`, status: "planned", priority: "medium", created_at: at(1, 8), updated_at: at(1, 8), status_resolved: "planned", ...patch,
  };
}
const read = (input: Partial<Parameters<typeof nextDay>[0]>) => nextDay({
  now: NOW, records: [], occurrences: [], running: new Map(), items: [], routineTitle: (r) => r.title ?? r.id, ...input,
});

describe("nextDay", () => {
  it("keeps the scheduled fires and open due items after now and within 24 hours, soonest first", () => {
    const day = read({
      records: [routine("brief"), routine("paused")],
      occurrences: [
        scheduled("brief", at(7, 14, 0)), // before now
        scheduled("brief", at(7, 18)),
        scheduled("brief", at(8, 14, 10)), // exactly +24h
        scheduled("brief", at(8, 14, 11)), // past the window
        scheduled("paused", at(7, 20), "paused"),
      ],
      items: [
        item(1, { due_at: at(7, 21) }),
        item(2, { due_at: at(7, 22), status: "completed", status_resolved: "completed" }),
        item(3, { due_at: at(7, 9), status_resolved: "overdue" }),
        item(4, {}),
      ],
    });
    expect(day.events.map((event) => `${event.kind}:${event.id}@${event.at}`)).toEqual([
      `routine:brief@${at(7, 18)}`, `due:1@${at(7, 21)}`, `routine:brief@${at(8, 14, 10)}`,
    ]);
    expect([day.routineFires, day.dueItems]).toEqual([2, 1]);
  });

  it("marks what cannot go ahead without the user: a routine stopped on an approval, a plan waiting on a decision", () => {
    const blocked = routine("deps", { lastFailure: { kind: "error", reason: "routine-tool-calls-blocked", firedAt: at(7, 9), at: at(7, 9) } });
    const day = read({
      records: [blocked, routine("brief")],
      occurrences: [scheduled("deps", at(7, 16)), scheduled("brief", at(7, 17))],
      items: [item(5, { due_at: at(7, 19), runStatus: "awaiting_approval" }), item(6, { due_at: at(7, 20) })],
    });
    expect(day.events.map((event) => [event.id, event.needsYou])).toEqual([["deps", true], ["brief", false], ["5", true], ["6", false]]);
  });

  it("holds a half-hourly routine to one mark per half hour, and one list row with how many more times it comes", () => {
    const fires = Array.from({ length: 48 }, (_, index) => scheduled("review", new Date(NOW.getTime() + (index + 1) * 30 * 60_000 - 60_000).toISOString()));
    const day = read({ records: [routine("review", { title: "PR 리뷰 요약" })], occurrences: fires });
    expect(day.marks).toHaveLength(48);
    expect(day.marks.map((mark) => mark.slot)).toEqual(Array.from({ length: 48 }, (_, index) => index));
    expect(day.rows).toHaveLength(1);
    expect(day.rows[0]).toMatchObject({ title: "PR 리뷰 요약", at: fires[0]?.at, more: 47 });
  });

  it("puts things in the same half hour on one mark that names each, a needs-you one making the mark needs-you", () => {
    const blocked = routine("deps", { lastFailure: { kind: "error", reason: "routine-approval-needed", firedAt: at(7, 9), at: at(7, 9) } });
    const day = read({
      records: [routine("brief"), blocked],
      occurrences: [scheduled("brief", at(7, 15, 0)), scheduled("deps", at(7, 15, 5))],
    });
    expect(day.marks).toHaveLength(1);
    expect(day.marks[0]?.events.map((event) => event.id)).toEqual(["brief", "deps"]);
    expect(day.marks[0]?.needsYou).toBe(true);
  });

  it("lists a needs-you source first, then by next time, at most five, counting the rest", () => {
    const records = Array.from({ length: 7 }, (_, index) => routine(`r${index}`));
    records.push(routine("late-block", { lastFailure: { kind: "error", reason: "routine-tool-calls-blocked", firedAt: at(7, 9), at: at(7, 9) } }));
    const occurrences = records.map((record, index) => scheduled(record.id, at(7, 15 + index)));
    const day = read({ records, occurrences });
    expect(day.rows.map((row) => row.id)).toEqual(["late-block", "r0", "r1", "r2", "r3"]);
    expect(day.rows).toHaveLength(NEXT_DAY_ROW_LIMIT);
    expect(day.hiddenRows).toBe(3);
  });

  it("draws nothing when nothing is ahead", () => {
    expect(read({})).toEqual({ events: [], marks: [], rows: [], hiddenRows: 0, routineFires: 0, dueItems: 0 });
  });
});
