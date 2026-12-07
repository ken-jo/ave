import { describe, expect, it } from "vitest";
import { MAX_OCCURRENCES_PER_ROUTINE, type RoutineRecord } from "../../../../../shared/routines-types.js";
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

  it("draws a half-hourly routine as one band rather than a mark a slot, so a needs-you mark stays in sight, and counts it exactly", () => {
    const fires = Array.from({ length: 48 }, (_, index) => scheduled("review", new Date(NOW.getTime() + (index + 1) * 30 * 60_000 - 60_000).toISOString()));
    const blocked = routine("deps", { lastFailure: { kind: "error", reason: "routine-approval-needed", firedAt: at(7, 9), at: at(7, 9) } });
    const day = read({ records: [routine("review", { title: "PR 리뷰 요약" }), blocked], occurrences: [...fires, scheduled("deps", at(8, 0, 30))] });
    expect(day.bands).toEqual([expect.objectContaining({ id: "review", count: 48, truncated: false, firstAt: fires[0]?.at, lastAt: fires[47]?.at, lastTomorrow: true })]);
    expect(day.bands[0]?.from).toBeCloseTo(29 / (24 * 60), 5);
    expect(day.marks.map((mark) => mark.events.map((event) => event.id))).toEqual([["deps"]]);
    expect(day.marks[0]?.needsYou).toBe(true);
    expect(day.routineFires).toBe(49);
    expect(day.rows[1]).toMatchObject({ title: "PR 리뷰 요약", at: fires[0]?.at, more: 47, truncated: false });
  });

  it("keeps a needs-you frequent routine to one signal mark at its next fire", () => {
    const blocked = routine("sync", { lastFailure: { kind: "error", reason: "routine-approval-needed", firedAt: at(7, 9), at: at(7, 9) } });
    const fires = Array.from({ length: 6 }, (_, index) => scheduled("sync", at(7, 15, index * 10)));
    const day = read({ records: [blocked], occurrences: fires });
    expect(day.bands.map((band) => band.id)).toEqual(["sync"]);
    expect(day.marks).toEqual([expect.objectContaining({ needsYou: true, events: [expect.objectContaining({ at: fires[0]?.at })] })]);
  });

  it("says a count is a floor when the projection stopped listing a routine inside the window", () => {
    // Every five minutes: the projection's 200 stop 1,000 minutes in, short of the 24 hours.
    const fires = Array.from({ length: MAX_OCCURRENCES_PER_ROUTINE }, (_, index) => scheduled("tick", new Date(NOW.getTime() + (index + 1) * 5 * 60_000).toISOString()));
    const day = read({ records: [routine("tick")], occurrences: fires });
    expect(day.firesTruncated).toBe(true);
    expect(day.bands[0]).toMatchObject({ count: 200, truncated: true });
    expect(day.rows[0]).toMatchObject({ more: 199, truncated: true });
    // Two hundred that reach past the window are all of it.
    const hourly = Array.from({ length: MAX_OCCURRENCES_PER_ROUTINE }, (_, index) => scheduled("hourly", new Date(NOW.getTime() + (index + 1) * 3_600_000).toISOString()));
    expect(read({ records: [routine("hourly")], occurrences: hourly }).firesTruncated).toBe(false);
  });

  it("says which times fall tomorrow", () => {
    const day = read({ records: [routine("brief")], occurrences: [scheduled("brief", at(7, 23, 30)), scheduled("brief", at(8, 0, 30))] });
    expect(day.events.map((event) => event.tomorrow)).toEqual([false, true]);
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
    expect(read({})).toEqual({ events: [], marks: [], bands: [], rows: [], hiddenRows: 0, routineFires: 0, firesTruncated: false, dueItems: 0 });
  });
});
