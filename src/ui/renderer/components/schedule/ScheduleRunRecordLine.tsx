import { useSyncExternalStore } from "react";
import { type TranscriptControl, useControlValue } from "../../state/transcript-view.js";
import { useTranslation } from "../../../../i18n/react.js";
import { t } from "../../../../i18n/runtime.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { routineRunDisplay, type ScheduleRunRecord } from "../../../../shared/routines-types.js";
import type { AveApi } from "../../types.js";
import { formatIpcError } from "../../format-ipc-error.js";
import { RunMetrics } from "./RunMetrics.js";
import { ScheduleRunIcon, scheduleRunLabel } from "./ScheduleRecentRuns.js";

// A dispatch can outlive its originating tile. Publish only the pending bit
// across records and views. Results are private to the originating record.
const pendingRuns = new Set<string>();
const subscribers = new Set<() => void>();

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}

function publish() {
  for (const notify of subscribers) notify();
}

export function ScheduleRunRecordLine({ control, target, record, onRun, onOpen }: {
  target: string;
  control: TranscriptControl;
  record: ScheduleRunRecord;
  onRun?: AveApi["triggerRoutineNow"];
  onOpen: (id: string) => void;
}) {
  const { locale } = useTranslation();
  const error = useControlValue(control, (view, key) => view.schedule(key));
  const { run } = record;
  const address = JSON.stringify([run.routineId, target]);
  const pending = useSyncExternalStore(subscribe, () => pendingRuns.has(address), () => false);
  const handleRun = async () => {
    if (!onRun || !control.view.active || pendingRuns.has(address)) return;
    pendingRuns.add(address);
    const finish = control.view.start(control.key);
    publish();
    let failure: string | undefined;
    try {
      const result = await onRun(run.routineId);
      if (!result.ok) failure = result.error ? formatIpcError(result.error, undefined) : t("schedulePanel.errorActionFailed");
    } catch {
      failure = t("schedulePanel.errorActionFailed");
    } finally {
      pendingRuns.delete(address);
      publish();
      finish(failure);
    }
  };
  return (
    <div data-transcript-row={control.key} id={record.id} data-testid="schedule-run-record" className="mx-3 my-1 flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border bg-muted/(--opacity-subtle) px-2 py-1 text-micro">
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
