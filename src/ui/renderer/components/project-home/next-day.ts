// The project home's 앞으로 24시간 card: each schedule item's fires still ahead in the next 24 hours and each open work item due in
// them, drawn as marks on a strip from now to +24h and listed beside it. Real data only: the routine occurrences the host
// projects and the due dates the board holds.
import { routineHomeStatus } from "./routine-runs.js";
import { MAX_OCCURRENCES_PER_ROUTINE, type RoutineOccurrence, type RoutineRecord } from "../../../../shared/routines-types.js";
import type { WorkItemResolved } from "../../../../shared/work-board-types.js";

export const NEXT_DAY_MS = 24 * 60 * 60 * 1000;
/** The strip's slots: one mark per half hour holding anything, and two items at the same time share one mark that names both. */
export const NEXT_DAY_SLOTS = 48;
const SLOT_MS = NEXT_DAY_MS / NEXT_DAY_SLOTS;
/** The most sources the list names; the rest are counted under it. */
export const NEXT_DAY_ROW_LIMIT = 5;
/** A routine firing this often (on average at least once a slot, three times or more) is drawn as one band, not a mark a slot,
 * so it cannot bury the marks that need the user. */
const BAND_MIN_FIRES = 3;

/** One thing ahead: a schedule item's fire or a work item's due time. */
export interface NextDayEvent {
  kind: "routine" | "due";
  /** The routine's id, or the work item's id. */
  id: string;
  title: string;
  at: string;
  /** It falls on the next local day, so a list in time order never reads as going backwards. */
  tomorrow: boolean;
  /** It cannot go ahead without the user: a routine whose latest fire was stopped for an approval or an allow rule, or that
   * names missing plugins, or a work item whose plan waits on the user's decision. */
  needsYou: boolean;
}

/** One source in the list: its next time and how many more times it comes in the window. */
export interface NextDayRow extends NextDayEvent {
  key: string;
  more: number;
  /** The projection stopped listing this routine inside the window, so `more` is a floor. */
  truncated: boolean;
}

/** One mark on the strip: the half hour it stands for (0 = the first half hour from now) and what falls in it, soonest first. */
export interface NextDayMark {
  slot: number;
  events: NextDayEvent[];
  needsYou: boolean;
}

/** A routine that fires so often it is one stretch of the strip: from its first fire in the window to its last listed one. */
export interface NextDayBand {
  id: string;
  title: string;
  firstAt: string;
  lastAt: string;
  /** Each end falls on the next local day. */
  firstTomorrow: boolean;
  lastTomorrow: boolean;
  /** Where the stretch starts and ends on the strip, 0 (now) to 1 (+24h). */
  from: number;
  to: number;
  count: number;
  /** The projection stopped listing it inside the window: `count` is a floor and the stretch goes on past `lastAt`. */
  truncated: boolean;
}

export interface NextDay {
  events: NextDayEvent[];
  marks: NextDayMark[];
  bands: NextDayBand[];
  rows: NextDayRow[];
  /** Sources past `NEXT_DAY_ROW_LIMIT`. */
  hiddenRows: number;
  routineFires: number;
  /** A routine's fires were cut short by the projection's limit, so `routineFires` is a floor. */
  firesTruncated: boolean;
  dueItems: number;
}

const localDay = (at: number) => new Date(at).toDateString();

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
  const today = localDay(now);
  const ahead = (iso: string) => {
    const at = Date.parse(iso);
    return at > now && at <= end;
  };
  const event = (fields: Omit<NextDayEvent, "tomorrow">): NextDayEvent => ({ ...fields, tomorrow: localDay(Date.parse(fields.at)) !== today });
  const byId = new Map(input.records.map((record) => [record.id, record]));
  // The projection lists each routine at most MAX_OCCURRENCES_PER_ROUTINE times over its range; a routine listed that many times
  // has fires past its last listed one, and if that is inside the window the window's count for it is a floor.
  const listed = new Map<string, { count: number; last: string }>();
  for (const occurrence of input.occurrences) {
    const seen = listed.get(occurrence.routineId);
    listed.set(occurrence.routineId, { count: (seen?.count ?? 0) + 1, last: seen && seen.last > occurrence.at ? seen.last : occurrence.at });
  }
  const truncated = new Set([...listed.entries()]
    .filter(([, { count, last }]) => count >= MAX_OCCURRENCES_PER_ROUTINE && Date.parse(last) < end).map(([id]) => id));
  const events: NextDayEvent[] = [];
  for (const occurrence of input.occurrences) {
    if (occurrence.status !== "scheduled" || !ahead(occurrence.at)) continue;
    const routine = byId.get(occurrence.routineId);
    // The board's schedule cards read the same pair the same way: a fire of an item the list leaves out is not drawn.
    if (!routine) continue;
    events.push(event({
      kind: "routine", id: routine.id, title: input.routineTitle(routine), at: occurrence.at,
      needsYou: routineHomeStatus(routine, input.running.has(routine.id)).kind === "needs-you",
    }));
  }
  for (const item of input.items) {
    if (item.status_resolved === "completed" || item.due_at === undefined || !ahead(item.due_at)) continue;
    events.push(event({
      kind: "due", id: String(item.id), title: item.title, at: item.due_at,
      needsYou: item.runStatus === "awaiting_approval" || item.planApproval?.status === "pending",
    }));
  }
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));

  const firesOf = new Map<string, NextDayEvent[]>();
  for (const each of events) if (each.kind === "routine") firesOf.set(each.id, [...(firesOf.get(each.id) ?? []), each]);
  const position = (iso: string) => (Date.parse(iso) - now) / NEXT_DAY_MS;
  const bands: NextDayBand[] = [];
  for (const [id, fires] of firesOf) {
    const first = fires[0];
    const last = fires[fires.length - 1];
    if (!first || !last || fires.length < BAND_MIN_FIRES) continue;
    if ((Date.parse(last.at) - Date.parse(first.at)) / (fires.length - 1) > SLOT_MS) continue;
    bands.push({
      id, title: first.title, firstAt: first.at, lastAt: last.at, firstTomorrow: first.tomorrow, lastTomorrow: last.tomorrow, from: position(first.at), to: position(last.at), count: fires.length, truncated: truncated.has(id),
    });
  }
  const banded = new Set(bands.map((band) => band.id));

  // A banded routine's fires are its band; one that needs the user keeps a single signal mark at its next fire.
  const slots = new Map<number, NextDayEvent[]>();
  for (const each of events) {
    if (each.kind === "routine" && banded.has(each.id) && !(each.needsYou && firesOf.get(each.id)?.[0] === each)) continue;
    const slot = Math.min(NEXT_DAY_SLOTS - 1, Math.floor((Date.parse(each.at) - now) / SLOT_MS));
    slots.set(slot, [...(slots.get(slot) ?? []), each]);
  }
  const marks = [...slots.entries()].sort(([a], [b]) => a - b)
    .map(([slot, held]) => ({ slot, events: held, needsYou: held.some((each) => each.needsYou) }));

  const rowsByKey = new Map<string, NextDayRow>();
  for (const each of events) {
    const key = `${each.kind}:${each.id}`;
    const row = rowsByKey.get(key);
    if (row) row.more += 1;
    else rowsByKey.set(key, { ...each, key, more: 0, truncated: each.kind === "routine" && truncated.has(each.id) });
  }
  // A needs-you source comes first, then by its next time (the map keeps that order).
  const allRows = [...rowsByKey.values()].sort((a, b) => Number(b.needsYou) - Number(a.needsYou));
  return {
    events,
    marks,
    bands,
    rows: allRows.slice(0, NEXT_DAY_ROW_LIMIT),
    hiddenRows: Math.max(0, allRows.length - NEXT_DAY_ROW_LIMIT),
    routineFires: events.filter((each) => each.kind === "routine").length,
    firesTruncated: [...firesOf.keys()].some((id) => truncated.has(id)),
    dueItems: events.filter((each) => each.kind === "due").length,
  };
}
