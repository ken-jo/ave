import { useEffect, useState } from "react";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import type { AveApi } from "../types.js";

const NO_RECORDS: readonly ScheduleRunRecord[] = [];

export function useScheduleRunRecords(api: AveApi, sessionId: string | null | undefined, enabled: boolean): readonly ScheduleRunRecord[] {
  const [loaded, setLoaded] = useState<{ sessionId: string; records: ScheduleRunRecord[] }>();
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    let active = true;
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      const result = await api.listScheduleRunRecords(sessionId);
      if (active && request === sequence && result.ok) {
        const records = [...result.records].sort((a, b) => a.recordedAt - b.recordedAt);
        setLoaded({ sessionId, records });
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
  return loaded && loaded.sessionId === sessionId ? loaded.records : NO_RECORDS;
}
