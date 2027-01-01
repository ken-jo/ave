// Schedule cards drawn inside the work board's columns. They are read-only summaries: editing happens in the schedule panel,
// which a card opens.
import { useTranslation } from "../../../../i18n/react.js";
import { Loader } from "../../../../components/ui/loader.js";
import { RunMetrics } from "./RunMetrics.js";
import { useEffect, useState } from "react";
import { AlarmClock, AlertCircle, CalendarClock, ChevronDown, ChevronRight } from "lucide-react";
import { t } from "../../../../i18n/runtime.js";
import { Badge } from "../../../../components/ui/badge.js";
import { Button } from "../../../../components/ui/button.js";
import { formatLocalClock, formatMediumDateTime } from "../../../../shared/format-time.js";
import type { RoutineRecord } from "../../../../shared/routines-types.js";
import { describeSchedule } from "../RoutinePanel.js";
import { routineTitle } from "./ScheduleItemPopover.js";
import { CONNECTED_BAR } from "./chat-link.js";
import type { PlannedScheduleCard, RunningScheduleCard, BoardScheduleCards } from "./board-schedule.js";

function runsAs(routine: RoutineRecord): string {
  if (routine.chatDeletionStatus) return t(routine.chatDeletionStatus === "failed" ? "schedulePanel.chatDeletionFailed" : "schedulePanel.chatDeletionFinalizing");
  if (routine.execution === "notification-only") return t("schedulePanel.runsAsNotification");
  return t(routine.targetSessionId ? "schedulePanel.runsInConnectedChat" : "schedulePanel.runsInNewChat");
}

/** The repeat rule and how it runs; a one-shot's rule would only repeat its time, so it shows how it runs alone. */
function ruleLine(routine: RoutineRecord): string {
  const repeats = routine.schedule?.repeat !== undefined && routine.schedule.repeat.kind !== "none";
  return repeats ? `${describeSchedule(routine)} · ${runsAs(routine)}` : runsAs(routine);
}

function ScheduleBadge() {
  return (
    <Badge variant="secondary" className="shrink-0 gap-1 px-1.5 py-0 text-tiny">
      <CalendarClock className="h-3 w-3" aria-hidden="true" />
      {t("workBoard.scheduleBadge")}
    </Badge>
  );
}


export function PlannedScheduleCardView({ card, onOpen }: { card: PlannedScheduleCard; onOpen?: (routineId: string) => void }) {
  const { locale } = useTranslation();
  return (
    <button
      type="button"
      // Not a work item yet, only the next time a routine fires: flat on the column's well, a dashed edge and no plate. Hover
      // lays the plate's ground under it, so it still reads as something to open.
      className={`w-full rounded-lg border border-dashed border-border-strong bg-transparent p-3 text-left hover:bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
        card.routine.targetSessionId ? CONNECTED_BAR : ""}`}
      data-testid={`board-schedule-card-${card.routine.id}`}
      data-connected={card.routine.targetSessionId ? "true" : undefined}
      onClick={() => onOpen?.(card.routine.id)}
    >
      <div className="flex items-center gap-1.5">
        <ScheduleBadge />
        {card.routine.targetSessionId && <AlarmClock className="h-3.5 w-3.5 shrink-0 text-info-fill" aria-hidden="true" />}
        <span className="min-w-0 truncate text-body-sm font-semibold">{routineTitle(card.routine)}</span>
      </div>
      <p className="mt-1 truncate text-micro text-foreground">{t("workBoard.scheduleNextRun", { when: formatMediumDateTime(card.nextAt, locale) })}</p>
      <p className="truncate text-micro text-muted-foreground">{ruleLine(card.routine)}</p>
    </button>
  );
}

/** Whole minutes since `firedAt`, re-rendered as each minute passes. The timer lives only while the running card is shown. */
function useElapsedMinutes(firedAt: string): number {
  const started = Date.parse(firedAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const current = Date.now();
      setNow(current);
      timer = setTimeout(schedule, 60_000 - (Math.max(0, current - started) % 60_000));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [started]);
  return Math.max(0, Math.floor((now - started) / 60_000));
}

export function RunningScheduleCardView({ card, onOpenSession }: { card: RunningScheduleCard; onOpenSession?: (sessionId: string) => void }) {
  const sessionId = card.sessionId;
  const elapsedMinutes = useElapsedMinutes(card.firedAt);
  return (
    // A run in progress is a plate like any card. Running is activity, carried by the loader and its words in the neutral
    // working tone, not by a heavy foreground frame.
    <div className={`w-full rounded-lg bg-card p-3 shadow-(--depth-plane) ${card.routine.targetSessionId ? CONNECTED_BAR : ""}`}
      data-testid={`board-schedule-running-${card.routine.id}`} data-connected={card.routine.targetSessionId ? "true" : undefined}>
      <div className="flex items-center gap-1.5">
        <ScheduleBadge />
        <span className="min-w-0 truncate text-body-sm font-semibold">{routineTitle(card.routine)}</span>
      </div>
      <p className="mt-1 flex items-center gap-1 text-micro text-foreground">
        <Loader size={12} />
        <span className="truncate">{`${t("workBoard.scheduleRunning")} · ${t("workBoard.scheduleStartedAt", { time: formatLocalClock(card.firedAt) })} · ${
          t("workBoard.scheduleElapsed", { minutes: String(elapsedMinutes) })}`}</span>
      </p>
      <p className="truncate text-micro text-muted-foreground">{ruleLine(card.routine)}</p>
      {sessionId && onOpenSession && (
        <Button type="button" size="sm" variant="outline" className="mt-2 h-7" onClick={() => onOpenSession(sessionId)}>
          {t("schedulePanel.openChat")}
        </Button>
      )}
    </div>
  );
}

/** The needs-you signal dot (docs/DESIGN.md, Signal), named in words for assistive tech. */
function SignalDot({ label, testId }: { label: string; testId: string }) {
  return (
    <span role="img" aria-label={label} title={label} className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" data-signal="routine" data-testid={testId} />
  );
}

export function ScheduleWeekBundle({ week, onOpen }: { week: BoardScheduleCards["week"]; onOpen?: (routineId: string) => void }) {
  const { locale } = useTranslation();
  const [open, setOpen] = useState(false);
  const failed = week.rows.reduce((sum, row) => sum + row.failed, 0);
  const needsYou = week.rows.reduce((sum, row) => sum + row.needsYou, 0);
  return (
    <div className="w-full rounded-lg bg-card p-3 shadow-(--depth-plane)" data-testid="board-schedule-week">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        <ScheduleBadge />
        <span className="min-w-0 truncate text-body-sm font-semibold">{t("workBoard.scheduleWeekRuns", { count: String(week.total) })}</span>
        {needsYou > 0 && <SignalDot label={t("workBoard.scheduleNeedsYouCount", { count: String(needsYou) })} testId="board-schedule-week-needs-you" />}
        {failed > 0 && <AlertCircle className="h-3.5 w-3.5 shrink-0 text-destructive-fill" aria-label={t("workBoard.scheduleFailedCount", { count: String(failed) })} />}
      </button>
      {open && (
        <ul className="mt-2 space-y-1 text-micro">
          {week.rows.map((row) => (
            <li key={row.routine.id} className="flex items-center gap-2" data-testid={`board-schedule-week-row-${row.routine.id}`}>
              <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpen?.(row.routine.id)}>
                {routineTitle(row.routine)}
                {row.latestRun?.metrics && (
                  <span className="block truncate text-muted-foreground">
                    {formatMediumDateTime(row.latestRun.firedAt, locale)} · <RunMetrics metrics={row.latestRun.metrics} className="inline" />
                  </span>
                )}
              </button>
              <span className="shrink-0 tabular-nums text-muted-foreground">{t("workBoard.scheduleRunCount", { count: String(row.count) })}</span>
              {row.needsYou > 0 && (
                <span className="flex shrink-0 items-center gap-1 text-foreground" data-signal="routine" data-testid="board-schedule-week-row-needs-you">
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" />
                  {t("workBoard.scheduleNeedsYouCount", { count: String(row.needsYou) })}
                </span>
              )}
              {row.failed > 0 && (
                <span className="shrink-0 ave-mark-destructive">{t("workBoard.scheduleFailedCount", { count: String(row.failed) })}</span>
              )}
            </li>
          ))}
          {week.skipped.map((routine) => (
            <li key={`skipped:${routine.id}`} className="flex flex-col gap-0.5" data-testid={`board-schedule-week-skipped-${routine.id}`}>
              <span className="flex items-center gap-2">
                <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpen?.(routine.id)}>
                  {routineTitle(routine)}
                </button>
                <span className="shrink-0 ave-mark-warning">{t("workBoard.scheduleSkipped")}</span>
              </span>
              <span className="truncate text-muted-foreground">
                {t("routinePanel.pluginsMissing", { plugins: routine.needsAttention?.missingPluginIds.join(", ") ?? "" })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
