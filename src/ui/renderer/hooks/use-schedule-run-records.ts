import { useEffect, useState } from "react";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import type { AveApi } from "../types.js";

const EMPTY = { records: [], runnableRoutineIds: new Set<string>() };

export function useScheduleRunRecords(api: AveApi, sessionId: string | null | undefined, enabled: boolean): {
  records: readonly ScheduleRunRecord[];
  runnableRoutineIds: ReadonlySet<string>;
} {
  const [loaded, setLoaded] = useState<{ sessionId: string; records: ScheduleRunRecord[]; runnableRoutineIds: ReadonlySet<string> }>();
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    let active = true;
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      const result = await api.listScheduleRunRecords(sessionId);
      if (active && request === sequence && result.ok) {
        const records = [...result.records].sort((a, b) => a.recordedAt - b.recordedAt);
        setLoaded({ sessionId, records, runnableRoutineIds: new Set(result.runnableRoutineIds) });
      }
    };
    const update = () => { void refresh().catch(() => {}); };
    const unsubscribe = api.onRoutinesChanged(update);
    update();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, sessionId, enabled]);
  return enabled && loaded && loaded.sessionId === sessionId ? loaded : EMPTY;
}
