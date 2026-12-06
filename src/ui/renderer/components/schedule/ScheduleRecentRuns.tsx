import { AlertCircle, Check, LoaderCircle, SkipForward } from "lucide-react";
import { Loader } from "../../../../components/ui/loader.js";
import { t } from "../../../../i18n/runtime.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import type { RoutineRun } from "../../../../shared/routines-types.js";
import { reasonText } from "../../hooks/use-work-board-run.js";
import { RunMetrics } from "./RunMetrics.js";

export function scheduleRunLabel(run: RoutineRun): string {
  switch (run.status) {
    case "done": return t("schedulePanel.runDone");
    case "failed": return run.reason
      ? t("schedulePanel.runFailedWithReason", { reason: reasonText(run.reason) ?? run.reason })
      : t("schedulePanel.runFailed");
    case "skipped":
      if (run.reason.code === "chat-busy") return t("schedulePanel.chatBusySkipped", { when: formatMediumDateTime(run.firedAt) });
      if (run.reason.code === "plugins-missing") return t("schedulePanel.runSkippedMissingPlugins");
      return t("schedulePanel.runSkipped");
  }
}

export function ScheduleRunIcon({ status }: { status: RoutineRun["status"] | "running" }) {
  if (status === "running") return <Loader icon={LoaderCircle} className="text-info" />;
  const Icon = { done: Check, failed: AlertCircle, skipped: SkipForward }[status];
  const tone = { done: "text-success", failed: "text-destructive", skipped: "text-warning" }[status];
  return <Icon className={`h-3.5 w-3.5 shrink-0 ${tone}`} aria-hidden />;
}

export function ScheduleRecentRuns({ runs, runningAt, limit, renderAction }: {
  runs: readonly RoutineRun[];
  runningAt?: string;
  limit: number;
  renderAction?: (run: RoutineRun) => React.ReactNode;
}) {
  if (runs.length === 0 && !runningAt) return null;
  return (
    <div className="space-y-1">
      <div className="text-micro font-medium text-muted-foreground">{t("schedulePanel.recentRuns")}</div>
      <ul className="space-y-1 text-micro" data-testid="schedule-recent-runs">
        {runningAt && (
          <li className="flex items-center gap-2">
            <ScheduleRunIcon status="running" />
            <span>{formatMediumDateTime(runningAt)} · {t("schedulePanel.chipRunning")}</span>
          </li>
        )}
        {runs.filter((run) => run.firedAt !== runningAt).slice(0, limit - (runningAt ? 1 : 0)).map((run) => {
          const label = scheduleRunLabel(run);
          return (
            <li key={run.firedAt} className="flex items-center gap-2">
              <ScheduleRunIcon status={run.status} />
              <span className="min-w-0 flex-1 truncate" title={label}>
                {formatMediumDateTime(run.firedAt)} · {label}<RunMetrics metrics={run.metrics} />
              </span>
              {renderAction?.(run)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
