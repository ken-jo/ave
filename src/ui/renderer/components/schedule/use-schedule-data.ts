// One project's schedule items, their occurrences and runs in a range, and which items are running right now. The schedule
// panel and the work board's schedule cards read the same data, so they never disagree about an item's state.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AveApi } from "../../types.js";
import { errorMessage } from "../../../../shared/error-message.js";
import { t } from "../../../../i18n/runtime.js";
import { formatIpcError } from "../../format-ipc-error.js";
import type { InvalidRoutine, RoutineOccurrence, RoutineRecord, RoutineRun } from "../../../../shared/routines-types.js";

/** Keep the time-based range current even when the schedule store is idle. */
const SCHEDULE_REFRESH_MS = 30_000;

export interface ScheduleData {
  records: RoutineRecord[];
  invalid: InvalidRoutine[];
  occurrences: RoutineOccurrence[];
  runs: RoutineRun[];
  loaded: boolean;
  /** Why the last read failed: the list or the occurrences call refused (its IPC code) or threw; null once a read succeeds. */
  error: { code: string | undefined; message: string | undefined } | null;
  /** routineId → firedAt of the run in progress. */
  running: ReadonlyMap<string, string>;
  refresh: () => Promise<void>;
}

/** The sentence every reader of the schedule shows for a failed read, in place of an empty schedule. */
export function scheduleReadErrorText(error: NonNullable<ScheduleData["error"]>): string {
  return t("schedulePanel.loadFailed", { reason: formatIpcError(error.code, error.message) });
}

export function useScheduleData(
  api: AveApi,
  projectRoot: string | undefined,
  range: { from: Date; to: Date },
  enabled = true,
  includeCompletedConnected = false,
): ScheduleData {
  const [records, setRecords] = useState<RoutineRecord[]>([]);
  const [invalid, setInvalid] = useState<InvalidRoutine[]>([]);
  const [occurrences, setOccurrences] = useState<RoutineOccurrence[]>([]);
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<ScheduleData["error"]>(null);
  const [running, setRunning] = useState<Map<string, string>>(() => new Map());
  const mounted = useRef(true);
  const readSequence = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const fromIso = range.from.toISOString();
  const toIso = range.to.toISOString();

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const refresh = useCallback(async () => {
    if (!enabledRef.current) return;
    const sequence = ++readSequence.current;
    const filter = projectRoot ? { projectRoot } : undefined;
    let list: Awaited<ReturnType<AveApi["listRoutines"]>>;
    let occ: Awaited<ReturnType<AveApi["listRoutineOccurrences"]>>;
    try {
      [list, occ] = await Promise.all([
        api.listRoutines(includeCompletedConnected ? { ...filter, includeCompletedConnected } : filter),
        api.listRoutineOccurrences({ ...filter, from: fromIso, to: toIso }),
      ]);
    } catch (thrown) {
      if (!mounted.current || !enabledRef.current || sequence !== readSequence.current) return;
      setError({ code: undefined, message: errorMessage(thrown) });
      setLoaded(true);
      return;
    }
    if (!mounted.current || !enabledRef.current || sequence !== readSequence.current) return;
    setError(occ.ok ? null : { code: occ.error, message: undefined });
    setRecords(list.routines);
    setInvalid(list.invalid);
    if (occ.ok) {
      setOccurrences(occ.occurrences);
      setRuns(occ.runs);
      // The host's list of runs in progress is the truth; events only keep it current between reads.
      setRunning(new Map(occ.running.map((r) => [r.routineId, r.firedAt])));
    }
    setLoaded(true);
  }, [api, projectRoot, fromIso, toIso, includeCompletedConnected]);

  // Fetching follows `enabled`; a hidden view reads again when it is shown.
  useEffect(() => {
    if (!enabled) return undefined;
    const unsubscribe = api.onRoutinesChanged(() => void refresh());
    void refresh();
    const timer = setInterval(() => void refresh(), SCHEDULE_REFRESH_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [api, refresh, enabled]);

  // Running events are always followed, so a run that ends while the view is hidden does not leave a stale running state.
  useEffect(() => {
    const stopped = (routineId: string) => {
      setRunning((prev) => { const next = new Map(prev); next.delete(routineId); return next; });
      void refresh();
    };
    const unsubs = [
      api.onWorkflowTemplatesChanged?.(() => void refresh()),
      api.onRoutineFired?.(() => void refresh()),
      api.onRoutineRunningStarted?.(({ routineId, firedAt }) => {
        setRunning((prev) => new Map(prev).set(routineId, firedAt));
        void refresh();
      }),
      api.onRoutineRunningFinished?.((routineId) => stopped(routineId)),
      api.onRoutineFailed?.(({ routineId }) => stopped(routineId)),
    ];
    return () => { for (const unsub of unsubs) unsub?.(); };
  }, [api, refresh]);

  return { records, invalid, occurrences, runs, loaded, error, running, refresh };
}
