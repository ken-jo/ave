// What the project home reads once and hands to every card: the schedule (one read for the routine card, the next 24 hours, the
// away summary and the chips) and the work board's items, both kept current by their stores' change events.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { WorkItemResolved } from "../../../../shared/work-board-types.js";
import type { AveApi } from "../../types.js";
import { useScheduleData, type ScheduleData } from "../schedule/use-schedule-data.js";
import { NEXT_DAY_MS } from "./next-day.js";

const HOUR_MS = 60 * 60 * 1000;
const CLOCK_TICK_MS = 60_000;

/** The current time, moved on once a minute, so relative times and the next-24-hours window keep up with an idle home. */
export function useMinuteClock(now: () => Date): Date {
  const [clock, setClock] = useState(now);
  const nowRef = useRef(now);
  nowRef.current = now;
  useEffect(() => {
    const timer = setInterval(() => setClock(nowRef.current()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return clock;
}

/**
 * The schedule from local midnight today to an hour past now + 24 hours: today's runs and queue for the routine card, and every
 * fire the next-24-hours card can draw. Named by the day and the hour, the range (and the hook's read) stays put within the hour.
 */
function homeScheduleRangeKey(now: Date): string {
  return `${Math.floor(now.getTime() / HOUR_MS)}|${now.toDateString()}`;
}

function homeScheduleRange(key: string): { from: Date; to: Date } {
  const split = key.indexOf("|");
  const hour = Number(key.slice(0, split));
  const from = new Date(key.slice(split + 1));
  if (!Number.isInteger(hour) || Number.isNaN(from.getTime())) throw new Error(`home-schedule-range-key-invalid: ${key}`);
  return { from, to: new Date((hour + 1) * HOUR_MS + NEXT_DAY_MS) };
}

export function useHomeSchedule(api: AveApi, projectRoot: string | undefined, now: Date): ScheduleData {
  const key = homeScheduleRangeKey(now);
  const range = useMemo(() => homeScheduleRange(key), [key]);
  return useScheduleData(api, projectRoot, range);
}

export interface HomeBoard {
  items: WorkItemResolved[];
  loaded: boolean;
  /** The last read refused or threw; the items are then the last ones read (none before the first). */
  failed: boolean;
}

/** The work board's items for the home: one project's (the default project's also holds items without a project), or every
 * project's in the all-projects home, the same filter the board itself reads with. */
export function useHomeBoard(
  api: Pick<AveApi, "listWorkBoard" | "onWorkBoardItemChanged">,
  project: ProjectIdentity | undefined,
  allProjects: boolean,
): HomeBoard {
  const [state, setState] = useState<HomeBoard>({ items: [], loaded: false, failed: false });
  const sequence = useRef(0);
  const root = allProjects ? undefined : project?.projectRoot;
  const isDefault = project?.isDefault === true;
  const refresh = useCallback(async () => {
    const issued = ++sequence.current;
    const filter = root === undefined ? undefined : { projectRoot: root, includeUnscoped: isDefault };
    try {
      const result = await api.listWorkBoard(filter);
      if (issued !== sequence.current) return;
      if ("status" in result && result.status === "ok") setState({ items: result.items, loaded: true, failed: false });
      else setState((current) => ({ ...current, loaded: true, failed: true }));
    } catch {
      if (issued === sequence.current) setState((current) => ({ ...current, loaded: true, failed: true }));
    }
  }, [api, root, isDefault]);
  useEffect(() => {
    void refresh();
    const unsubscribe = api.onWorkBoardItemChanged(() => { void refresh(); });
    return () => {
      sequence.current += 1;
      unsubscribe();
    };
  }, [api, refresh]);
  return state;
}
