import { useState } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import { t } from "../../../../i18n/runtime.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { routineRunDisplay, type ScheduleRunRecord } from "../../../../shared/routines-types.js";
import type { AveApi } from "../../types.js";
import { formatIpcError } from "../../format-ipc-error.js";
import { RunMetrics } from "./RunMetrics.js";
import { ScheduleRunIcon, scheduleRunLabel } from "./ScheduleRecentRuns.js";

export function ScheduleRunRecordLine({ record, onRun, onOpen }: {
  record: ScheduleRunRecord;
  onRun?: AveApi["triggerRoutineNow"];
  onOpen: (id: string) => void;
}) {
  const { locale } = useTranslation();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const { run } = record;
  const handleRun = async () => {
    if (!onRun) return;
    setError(undefined);
    setPending(true);
    try {
      const result = await onRun(run.routineId);
      if (!result.ok) setError(result.error ? formatIpcError(result.error, undefined) : t("schedulePanel.errorActionFailed"));
    } catch {
      setError(t("schedulePanel.errorActionFailed"));
    } finally {
      setPending(false);
    }
  };
  return (
    <div id={record.id} data-testid="schedule-run-record" className="mx-3 my-1 flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border bg-muted/(--opacity-subtle) px-2 py-1 text-micro">
      <ScheduleRunIcon status={routineRunDisplay(run)} />
      <span className="min-w-0 flex-1 break-words">
        {record.title} · {scheduleRunLabel(run)} · {formatMediumDateTime(run.firedAt, locale)}
        <RunMetrics metrics={run.metrics} />
      </span>
      {onRun && <button type="button" disabled={pending} className="shrink-0 font-medium underline" onClick={() => void handleRun()}>{t("schedulePanel.chipRunNow")}</button>}
      <button type="button" className="shrink-0 font-medium underline" onClick={() => onOpen(run.routineId)}>{t("schedulePanel.chipOpenInSchedule")}</button>
      {error && <span className="w-full text-destructive" role="alert">{error}</span>}
    </div>
  );
}
