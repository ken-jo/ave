import { AlertCircle, Check, CircleDot, LoaderCircle, SkipForward } from "lucide-react";
import { useTranslation } from "../../../../i18n/react.js";
import { Loader } from "../../../../components/ui/loader.js";
import { getLocale, t } from "../../../../i18n/runtime.js";
import { formatMediumDateTime } from "../../../../shared/format-time.js";
import { routineRunDisplay, type RoutineRun, type RoutineRunDisplay } from "../../../../shared/routines-types.js";
import { reasonText } from "../../hooks/use-work-board-run.js";
import { RunMetrics } from "./RunMetrics.js";

/** A settled run in words, as `routineRunDisplay` reads it: a fire stopped for an approval or an allow rule needs you. */
export function scheduleRunLabel(run: RoutineRun): string {
  const locale = getLocale();
  switch (run.status) {
    case "done": return t("schedulePanel.runDone");
    case "failed":
      if (routineRunDisplay(run) === "needs-you" && run.reason) return t("schedulePanel.runNeedsYou", { reason: reasonText(run.reason) ?? run.reason });
      return run.reason
      ? t("schedulePanel.runFailedWithReason", { reason: reasonText(run.reason) ?? run.reason })
      : t("schedulePanel.runFailed");
    case "skipped":
      if (run.reason.code === "chat-busy") return t("schedulePanel.chatBusySkipped", { when: formatMediumDateTime(run.firedAt, locale) });
      if (run.reason.code === "plugins-missing") return t("schedulePanel.runSkippedMissingPlugins");
      return t("schedulePanel.runSkipped");
  }
}

/** A run's state as an icon: pass `routineRunDisplay(run)` for a settled run, so a fire that needs you is the signal, not red. */
export function ScheduleRunIcon({ status }: { status: RoutineRunDisplay | "running" }) {
  if (status === "running") return <Loader icon={LoaderCircle} className="text-info-fill" />;
  const Icon = { done: Check, "needs-you": CircleDot, failed: AlertCircle, skipped: SkipForward }[status];
  const tone = { done: "text-success-fill", "needs-you": "text-signal", failed: "text-destructive-fill", skipped: "text-warning-fill" }[status];
  return <Icon className={`h-3.5 w-3.5 shrink-0 ${tone}`} aria-hidden />;
}

export function ScheduleRecentRuns({ runs, runningAt, limit, renderAction }: {
  runs: readonly RoutineRun[];
  runningAt?: string;
  limit: number;
  renderAction?: (run: RoutineRun) => React.ReactNode;
}) {
  const { locale } = useTranslation();
  if (runs.length === 0 && !runningAt) return null;
  return (
    <div className="space-y-1">
      <div className="text-micro font-medium text-muted-foreground">{t("schedulePanel.recentRuns")}</div>
      <ul className="space-y-1 text-micro" data-testid="schedule-recent-runs">
        {runningAt && (
          <li className="flex items-center gap-2">
            <ScheduleRunIcon status="running" />
            <span>{formatMediumDateTime(runningAt, locale)} · {t("schedulePanel.chipRunning")}</span>
          </li>
        )}
        {runs.filter((run) => run.firedAt !== runningAt).slice(0, limit - (runningAt ? 1 : 0)).map((run) => {
          const label = scheduleRunLabel(run);
          return (
            <li key={run.firedAt} className="flex items-center gap-2">
              <ScheduleRunIcon status={routineRunDisplay(run)} />
              <span className="min-w-0 flex-1 truncate" title={label}>
                {formatMediumDateTime(run.firedAt, locale)} · {label}<RunMetrics metrics={run.metrics} />
              </span>
              {renderAction?.(run)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
