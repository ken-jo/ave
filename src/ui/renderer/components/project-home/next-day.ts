// The project home's 앞으로 24시간 card: each schedule item's fires still ahead in the next 24 hours and each open work item due in
// them, drawn as marks on a strip from now to +24h and listed beside it. Real data only: the routine occurrences the host
// projects and the due dates the board holds.
import { routineHomeStatus } from "./routine-runs.js";
import type { RoutineOccurrence, RoutineRecord } from "../../../../shared/routines-types.js";
import type { WorkItemResolved } from "../../../../shared/work-board-types.js";

export const NEXT_DAY_MS = 24 * 60 * 60 * 1000;
/** The strip's slots: one mark per half hour holding anything, so a routine that fires every half hour stays 48 readable marks
 * rather than a smear, and two items at the same time share one mark that names both. */
export const NEXT_DAY_SLOTS = 48;
const SLOT_MS = NEXT_DAY_MS / NEXT_DAY_SLOTS;
/** The most sources the list names; the rest are counted under it. */
export const NEXT_DAY_ROW_LIMIT = 5;

/** One thing ahead: a schedule item's fire or a work item's due time. */
export interface NextDayEvent {
  kind: "routine" | "due";
  /** The routine's id, or the work item's id. */
  id: string;
  title: string;
  at: string;
  /** It cannot go ahead without the user: a routine whose latest fire was stopped for an approval or an allow rule, or that
   * names missing plugins, or a work item whose plan waits on the user's decision. */
  needsYou: boolean;
}

/** One source in the list: its next time and how many more times it comes in the window. */
export interface NextDayRow extends NextDayEvent {
  key: string;
  more: number;
}

/** One mark on the strip: the half hour it stands for (0 = the first half hour from now) and what falls in it, soonest first. */
export interface NextDayMark {
  slot: number;
  events: NextDayEvent[];
  needsYou: boolean;
}

export interface NextDay {
  events: NextDayEvent[];
  marks: NextDayMark[];
  rows: NextDayRow[];
  /** Sources past `NEXT_DAY_ROW_LIMIT`. */
  hiddenRows: number;
  routineFires: number;
  dueItems: number;
}

export function nextDay(input: {
  now: Date;
  records: readonly RoutineRecord[];
  occurrences: readonly RoutineOccurrence[];
  running: ReadonlyMap<string, string>;
  items: readonly WorkItemResolved[];
  routineTitle: (routine: RoutineRecord) => string;
}): NextDay {
  const now = input.now.getTime();
  const end = now + NEXT_DAY_MS;
  const ahead = (iso: string) => {
    const at = Date.parse(iso);
    return at > now && at <= end;
  };
  const byId = new Map(input.records.map((record) => [record.id, record]));
  const events: NextDayEvent[] = [];
  for (const occurrence of input.occurrences) {
    if (occurrence.status !== "scheduled" || !ahead(occurrence.at)) continue;
    const routine = byId.get(occurrence.routineId);
    // The board's schedule cards read the same pair the same way: a fire of an item the list leaves out is not drawn.
    if (!routine) continue;
    events.push({
      kind: "routine", id: routine.id, title: input.routineTitle(routine), at: occurrence.at,
      needsYou: routineHomeStatus(routine, input.running.has(routine.id)).kind === "needs-you",
    });
  }
  for (const item of input.items) {
    if (item.status_resolved === "completed" || item.due_at === undefined || !ahead(item.due_at)) continue;
    events.push({
      kind: "due", id: String(item.id), title: item.title, at: item.due_at,
      needsYou: item.runStatus === "awaiting_approval" || item.planApproval?.status === "pending",
    });
  }
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));

  const slots = new Map<number, NextDayEvent[]>();
  for (const event of events) {
    const slot = Math.min(NEXT_DAY_SLOTS - 1, Math.floor((Date.parse(event.at) - now) / SLOT_MS));
    slots.set(slot, [...(slots.get(slot) ?? []), event]);
  }
  const marks = [...slots.entries()].sort(([a], [b]) => a - b)
    .map(([slot, held]) => ({ slot, events: held, needsYou: held.some((event) => event.needsYou) }));

  const rowsByKey = new Map<string, NextDayRow>();
  for (const event of events) {
    const key = `${event.kind}:${event.id}`;
    const row = rowsByKey.get(key);
    if (row) row.more += 1;
    else rowsByKey.set(key, { ...event, key, more: 0 });
  }
  // A needs-you source comes first, then by its next time (the map keeps that order).
  const allRows = [...rowsByKey.values()].sort((a, b) => Number(b.needsYou) - Number(a.needsYou));
  return {
    events,
    marks,
    rows: allRows.slice(0, NEXT_DAY_ROW_LIMIT),
    hiddenRows: Math.max(0, allRows.length - NEXT_DAY_ROW_LIMIT),
    routineFires: events.filter((event) => event.kind === "routine").length,
    dueItems: events.filter((event) => event.kind === "due").length,
  };
}
