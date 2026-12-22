// The chat header chip for the schedule items connected to this chat (routine case 15). Every action is the user's own and applies
// at once; 삭제 is undone from the chip's own notice, not confirmed.
import { useRunNow } from "./run-now.js";
import { useTranslation } from "../../../../i18n/react.js";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { AlarmClock, AlertCircle, CalendarDays, ChevronDown, CircleDot, Pause, Pencil, Play, Trash2, Unlink } from "lucide-react";
import { t } from "../../../../i18n/runtime.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../../components/ui/dropdown-menu.js";
import { routineFailureNeedsYou, routineRunDisplay, scheduleRunKey, type RoutineRecord, type RoutineRun } from "../../../../shared/routines-types.js";
import { isRecord } from "../../../../shared/is-record.js";
import { formatLocalClock, formatMediumDateTime } from "../../../../shared/format-time.js";
import type { AveApi } from "../../types.js";
import { formatIpcError } from "../../format-ipc-error.js";
import { reasonText } from "../../hooks/use-work-board-run.js";

import { describeSchedule } from "../RoutinePanel.js";
import { ScheduleRecentRuns, ScheduleRunIcon, scheduleRunLabel } from "./ScheduleRecentRuns.js";
import { RunMetrics } from "./RunMetrics.js";
import { routineTitle }
 from "./ScheduleItemPopover.js";

/** As long as the panel's: the delete commits when it runs out. */
const CHIP_UNDO_MS = 6_000;
/** As often as the schedule panel re-reads: an item added or changed from the panel has no event of its own. */
const CHIP_REFRESH_MS = 30_000;

type ChipApi = Pick<AveApi,
  | "listRoutines" | "pauseRoutine" | "resumeRoutine" | "triggerRoutineNow" | "updateRoutine" | "removeRoutine"
  | "acknowledgeRoutineFailure" | "onRoutinesChanged" | "onRoutineFired" | "onRoutineRunningStarted" | "onRoutineRunningFinished" | "onRoutineFailed">;

/** "매일 09:00": the item's repeat and time, short enough for a header chip. */
function chipSchedule(routine: Pick<RoutineRecord, "schedule" | "trigger">): string {
  const s = routine.schedule;
  if (s?.repeat?.kind === "cron") return t("schedulePanel.chipCron");
  if (!s?.at) return describeSchedule(routine);
  const time = formatLocalClock(s.at);
  const at = new Date(s.at);
  switch (s.repeat?.kind) {
    case "daily": return t("schedulePanel.chipDaily", { time });
    case "weekly": return t("schedulePanel.chipWeekly", { weekday: t(`schedulePanel.weekday${at.getDay()}`), time });
    case "monthly": return t("schedulePanel.chipMonthly", { day: String(at.getDate()), time });
    case "interval": return t("schedulePanel.chipInterval", { mins: String(Math.round(s.repeat.intervalMs / 60_000)) });
    default: return t("schedulePanel.chipOnce", { date: `${at.getMonth() + 1}/${at.getDate()}`, time });
  }
}

const failed = (r: RoutineRecord) => Boolean(r.lastFailure && !r.lastFailure.acknowledgedAt);

/** The items connected to `sessionId`, read from the host. Read again on every schedule event, every 30 seconds, and whenever
 * `refreshKey` changes (a turn ended, or the chat came back into view). */
function useConnectedItems(api: ChipApi, sessionId: string | null | undefined, refreshKey: unknown, onRead: () => void) {
  const [items, setItems] = useState<RoutineRecord[]>([]);
  const [running, setRunning] = useState<ReadonlyMap<string, string>>(() => new Map());
  const mounted = useRef(true);
  const readSequence = useRef(0);
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const refresh = useCallback(async () => {
    const sequence = ++readSequence.current;
    if (!sessionId) { setItems([]); return; }
    try {
      const list = await api.listRoutines({ targetSessionId: sessionId });
      if (!mounted.current || activeSession.current !== sessionId || readSequence.current !== sequence) return;
      setItems(list.routines.filter((r) => r.targetSessionId === sessionId));
      if (list.running) setRunning(new Map(list.running.map(({ routineId, firedAt }) => [routineId, firedAt])));
      onReadRef.current();
    } catch {
      if (mounted.current && activeSession.current === sessionId && readSequence.current === sequence) setItems([]);
    }
  }, [api, sessionId]);
  useEffect(() => { void refresh(); }, [refresh, refreshKey]);
  useEffect(() => {
    if (!sessionId) return undefined;
    const timer = setInterval(() => void refresh(), CHIP_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, sessionId]);
  useEffect(() => {
    const unsubs = [
      api.onRoutinesChanged?.(() => void refresh()),
      api.onRoutineFired?.(() => void refresh()),
      api.onRoutineFailed?.(() => void refresh()),
      api.onRoutineRunningStarted?.(({ routineId, firedAt }) => { setRunning((prev) => new Map(prev).set(routineId, firedAt)); void refresh(); }),
      api.onRoutineRunningFinished?.((routineId) => {
        setRunning((prev) => { const next = new Map(prev); next.delete(routineId); return next; });
        void refresh();
      }),
    ];
    return () => { for (const off of unsubs) off?.(); };
  }, [api, refresh]);
  return { items, running, refresh };
}

export function ScheduleChatChip({ api, sessionId, refreshKey, onOpenRoutine }: {
  api: ChipApi;
  sessionId: string | null | undefined;
  refreshKey?: unknown;
  /** Open the schedule panel on this item: 스케줄에서 보기, and 시각·프롬프트 편집 in its popover. */
  onOpenRoutine: (routineId: string) => void;
}) {
  const { locale } = useTranslation();
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  // A successful read clears an old error: whatever failed is now shown as it stands.
  const { items, running, refresh } = useConnectedItems(api, sessionId, refreshKey, () => setNotice(""));

  const pendingRef = useRef<string | null>(null);
  pendingRef.current = pendingDelete;
  const commitDelete = useCallback(async (id: string) => {
    const result = await api.removeRoutine(id);
    setPendingDelete((current) => (current === id ? null : current));
    await refresh();
    if (!result.ok) setNotice(result.error ? formatIpcError(result.error, undefined) : t("schedulePanel.errorActionFailed"));
  }, [api, refresh]);
  useEffect(() => {
    if (!pendingDelete) return undefined;
    const timer = setTimeout(() => void commitDelete(pendingDelete), CHIP_UNDO_MS);
    return () => clearTimeout(timer);
  }, [pendingDelete, commitDelete]);
  // The user already chose it: leaving the chat does not bring the item back.
  useEffect(() => () => { if (pendingRef.current) void api.removeRoutine(pendingRef.current); }, [api]);
  // Another chat in this tile: the delete the user chose commits now, and this chat's notice goes with it.
  useEffect(() => {
    const pending = pendingRef.current;
    if (pending) {
      void api.removeRoutine(pending);
      setPendingDelete(null);
    }
    setNotice("");
  }, [api, sessionId]);

  const runNow = useRunNow();
  const runAction = async (action: () => Promise<{ ok: boolean; error?: string } | undefined>) => {
    setNotice("");
    const result = await action();
    if (!result) return;
    await refresh();
    if (!result.ok) {
      setNotice(result.error === "paused" ? t("schedulePanel.errorPaused")
        : result.error ? formatIpcError(result.error, undefined) : t("schedulePanel.errorActionFailed"));
    }
  };
  const startDelete = (id: string) => {
    if (pendingDelete && pendingDelete !== id) void commitDelete(pendingDelete);
    setPendingDelete(id);
  };

  const shown = items.filter((r) => r.targetSessionId === sessionId && r.id !== pendingDelete);
  const undo = pendingDelete ? (
    <span role="status" className="flex shrink-0 items-center gap-2 text-micro text-muted-foreground" data-testid="schedule-chip-undo">
      {t("schedulePanel.deleted")}
      <button type="button" className="font-semibold text-foreground underline" onClick={() => setPendingDelete(null)}>{t("schedulePanel.undo")}</button>
    </span>
  ) : null;
  const noticeRow = notice ? (
    <span role="alert" className="max-w-56 shrink truncate text-micro text-destructive" title={notice} data-testid="schedule-chip-notice">{notice}</span>
  ) : null;
  if (shown.length === 0) return undo || noticeRow ? <>{undo}{noticeRow}</> : null;

  const one = shown.length === 1 ? shown[0] : null;
  const anyRunning = shown.some((r) => running.has(r.id));
  // The latest fire's unacknowledged failure, split as every surface splits it: one stopped for an approval or an allow rule
  // needs the user (the signal), any other broke (danger).
  const latestFailure = (routine: RoutineRecord) => {
    const last = routine.runs?.at(-1);
    return failed(routine) && (!last || last.firedAt === routine.lastFailure?.firedAt) ? routine.lastFailure : undefined;
  };
  const anyFailed = shown.some((routine) => { const failure = latestFailure(routine); return failure !== undefined && !routineFailureNeedsYou(failure); });
  const anyNeedsYou = !anyFailed && shown.some((routine) => { const failure = latestFailure(routine); return failure !== undefined && routineFailureNeedsYou(failure); });
  const allPaused = shown.every((r) => r.pausedAt);
  const label = anyRunning ? t("schedulePanel.chipRunning")
    : anyFailed ? t("schedulePanel.chipFailed")
    : anyNeedsYou ? t("schedulePanel.chipNeedsYou")
    : allPaused ? t("schedulePanel.chipPaused")
    : one ? t("schedulePanel.chip", { when: chipSchedule(one) })
    : t("schedulePanel.chipCount", { count: String(shown.length) });
  const needsYouTone = anyNeedsYou && !anyRunning;
  const tone = anyFailed && !anyRunning ? "border-destructive/(--opacity-strong) text-destructive"
    : needsYouTone ? "border-transparent bg-signal-wash text-foreground"
    : allPaused && !anyRunning ? "border-border text-muted-foreground"
    : "border-info/(--opacity-medium) bg-info/(--opacity-subtle) text-info";
  const latest = shown.flatMap((routine) => routine.runs?.at(-1) ?? []).sort((a, b) => b.firedAt.localeCompare(a.firedAt))[0];
  const dot = !anyRunning && !anyFailed && !anyNeedsYou
    ? latest?.status === "done" ? "bg-success" : latest?.status === "skipped" ? "bg-warning" : undefined
    : undefined;
  const Icon = anyFailed && !anyRunning ? AlertCircle : needsYouTone ? CircleDot : allPaused && !anyRunning ? Pause : AlarmClock;

  return (
    <>
      <DropdownMenu onOpenChange={(open) => { if (open) void refresh(); }}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-micro font-medium ${tone}`}
            aria-label={t("schedulePanel.chipAriaLabel", { label })}
            data-testid="schedule-chat-chip"
            data-signal={needsYouTone ? "routine" : undefined}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden />
            <span className="truncate">{label}</span>
            {dot && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} title={t("schedulePanel.lastResult")} />}
            <ChevronDown className="h-3 w-3" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-80 overflow-y-auto" data-testid="schedule-chat-chip-menu">
          {shown.map((routine, index) => {
            const runningAt = running.get(routine.id);
            const target = sessionId ?? undefined;
            const runDisabled = Boolean(routine.pausedAt || routine.orphanedAt || routine.chatDeletionStatus || runningAt)
              || runNow.pending(routine.id, target);
            const handleRun = () => void runAction(() => runNow.run(routine.id, target, () => api.triggerRoutineNow(routine.id, target)));
            const runs = [...(routine.runs ?? [])].reverse();
            return (
              <Fragment key={routine.id}>
                {index > 0 && <DropdownMenuSeparator />}
                <div className="space-y-0.5 px-2 py-1.5">
                  <div className="flex items-center gap-1 text-body-sm font-semibold text-info">
                    <AlarmClock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{routineTitle(routine)} · {chipSchedule(routine)}</span>
                  </div>
                  <p className="text-micro text-muted-foreground">
                    {routine.dismissedAt ? t("schedulePanel.runDone") : routine.pausedAt ? t("schedulePanel.nextRunPaused")
                      : routine.schedule?.at ? t("schedulePanel.chipNext", { when: formatMediumDateTime(routine.schedule.at, locale) })
                      : describeSchedule(routine)}
                    {" · "}{t("schedulePanel.chipConnected")}
                  </p>
                  {routine.chatDeletionStatus === "failed" && (
                    <p className="text-micro text-warning" role="status">{t("schedulePanel.chatDeletionFailed")}</p>
                  )}
                  {routine.prePrompt ? <p className="line-clamp-2 text-micro text-foreground">{routine.prePrompt}</p> : null}
                </div>
                <ScheduleLastResult routine={routine} last={runs[0]} runningAt={runningAt}
                  runDisabled={runDisabled} onRun={handleRun}
                  onDismiss={(firedAt) => void runAction(() => api.acknowledgeRoutineFailure(routine.id, firedAt))}
                  onReveal={(firedAt) => requestAnimationFrame(() => {
                    document.getElementById(scheduleRunKey(routine.id, firedAt))?.scrollIntoView?.({ block: "center" });
                  })} />
                <div className="px-2 py-1.5">
                  <ScheduleRecentRuns runs={runs} runningAt={runningAt} limit={4}
                    renderAction={() => (
                      <DropdownMenuItem className="px-0 py-0 text-micro underline" onSelect={() => onOpenRoutine(routine.id)}>
                        {t("schedulePanel.viewRun")}
                      </DropdownMenuItem>
                    )} />
                </div>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => onOpenRoutine(routine.id)}>
                  <CalendarDays className="mr-2 h-4 w-4" aria-hidden />{t("schedulePanel.chipOpenInSchedule")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={runDisabled} onSelect={handleRun}>
                  <Play className="mr-2 h-4 w-4" aria-hidden />
                  <span className="flex flex-col"><span>{t("schedulePanel.chipRunNow")}</span><span className="text-micro text-muted-foreground">{t("schedulePanel.chipRunNowHint")}</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={Boolean(routine.dismissedAt)} onSelect={() => void runAction(() => routine.pausedAt ? api.resumeRoutine(routine.id) : api.pauseRoutine(routine.id))}>
                  {routine.pausedAt ? <Play className="mr-2 h-4 w-4" aria-hidden /> : <Pause className="mr-2 h-4 w-4" aria-hidden />}
                  {t(routine.pausedAt ? "schedulePanel.resume" : "schedulePanel.pause")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={Boolean(routine.dismissedAt)} onSelect={() => onOpenRoutine(routine.id)}>
                  <Pencil className="mr-2 h-4 w-4" aria-hidden />{t("schedulePanel.chipEdit")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={Boolean(routine.dismissedAt)} onSelect={() => void runAction(() => api.updateRoutine(routine.id, { targetSessionId: null }))}>
                  <Unlink className="mr-2 h-4 w-4" aria-hidden />
                  <span className="flex flex-col"><span>{t("schedulePanel.chipUnlink")}</span><span className="text-micro text-muted-foreground">{t("schedulePanel.chipUnlinkHint")}</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => startDelete(routine.id)}>
                  <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                  <span className="flex flex-col"><span>{t("schedulePanel.chipDelete")}</span><span className="text-micro text-muted-foreground">{t("schedulePanel.chipDeleteHint")}</span></span>
                </DropdownMenuItem>
              </Fragment>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {undo}
      {noticeRow}
    </>
  );
}

function ScheduleLastResult({ routine, last, runningAt, runDisabled, onRun, onDismiss, onReveal }: {
  routine: RoutineRecord;
  last?: RoutineRun;
  runningAt?: string;
  runDisabled: boolean;
  onRun: () => void;
  onDismiss: (firedAt: string) => void;
  onReveal: (firedAt: string) => void;
}) {
  const { locale } = useTranslation();
  const failure = failed(routine) ? routine.lastFailure : undefined;
  const lastFailure = routine.lastFailure;
  const matchingFailure = last?.status === "failed" && last.firedAt === lastFailure?.firedAt ? lastFailure : undefined;
  const previousFailure = last && failure && !matchingFailure ? failure : undefined;
  const resultFailure = last ? matchingFailure : failure;
  const resultRunningAt = last ? undefined : runningAt;
  const legacyTime = routine.lastFiredAt;
  const status = last?.status ?? (resultRunningAt ? "running" : resultFailure ? "failed" : undefined)
    ?? (routine.lastSkippedReason ? "skipped" : legacyTime ? "done" : undefined);
  const at = last?.firedAt ?? resultRunningAt ?? resultFailure?.firedAt ?? legacyTime;
  const failureReason = (last?.status === "failed" ? last.reason : undefined)
    ?? (resultFailure?.kind === "error" ? resultFailure.reason : undefined);
  const needsYou = status === "failed"
    && ((resultFailure !== undefined && routineFailureNeedsYou(resultFailure)) || (last !== undefined && routineRunDisplay(last) === "needs-you"));
  const label = resultRunningAt ? t("schedulePanel.runningSince", { when: formatMediumDateTime(resultRunningAt, locale) })
    : resultFailure?.kind === "shutdown-timeout" ? t("schedulePanel.lastRunTimedOut")
    : needsYou && failureReason ? t("schedulePanel.lastRunNeedsYou", { reason: reasonText(failureReason) ?? failureReason })
    : status === "failed" ? failureReason
      ? t("schedulePanel.lastRunFailed", { reason: reasonText(failureReason) ?? failureReason })
      : t("schedulePanel.lastRunFailedWithoutReason")
    : last ? scheduleRunLabel(last)
    : status === "skipped" ? routine.lastSkippedReason === "chat-busy" && at
      ? t("schedulePanel.chatBusySkipped", { when: formatMediumDateTime(at, locale) }) : t("schedulePanel.runSkippedMissingPlugins")
    : status === "done" ? t("schedulePanel.runDone") : t("schedulePanel.neverRun");
  return (
    <div className="space-y-1 px-2 py-1.5" data-testid="schedule-last-result">
      <div className="text-micro font-medium text-muted-foreground">{t("schedulePanel.lastResult")}</div>
      <div className="flex items-start gap-1.5 break-words text-micro">
        {status && <ScheduleRunIcon status={needsYou ? "needs-you" : status} />}
        <span>
          {label}
          {at && status !== "running" && status !== "skipped" && <> · {formatMediumDateTime(at, locale)}</>}
          {!status && routine.schedule?.at && <> · {t("schedulePanel.firstRun", { when: formatMediumDateTime(routine.schedule.at, locale) })}</>}
          {status !== "running" && last?.firedAt === at && <RunMetrics metrics={last?.metrics} />}
        </span>
      </div>
      {previousFailure && (
        <div className="flex items-start gap-1.5 break-words text-micro" data-testid="schedule-previous-failure">
          <ScheduleRunIcon status={routineFailureNeedsYou(previousFailure) ? "needs-you" : "failed"} />
          <span>
            {t("schedulePanel.previousFailure", { when: formatMediumDateTime(previousFailure.firedAt, locale) })}{" "}
            {previousFailure.kind === "error" ? reasonText(previousFailure.reason) ?? previousFailure.reason : t("schedulePanel.lastRunTimedOut")}
          </span>
        </div>
      )}
      {failure && (
        <div className="flex gap-2">
          <DropdownMenuItem disabled={runDisabled} onSelect={onRun}>{t("schedulePanel.chipRunNow")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onDismiss(failure.firedAt)}>{t("schedulePanel.dismissFailure")}</DropdownMenuItem>
        </div>
      )}
      {status === "done" && last && (
        <DropdownMenuItem className="px-0 py-0 text-micro underline" onSelect={() => onReveal(last.firedAt)}>
          {t("schedulePanel.viewResultInChat")}
        </DropdownMenuItem>
      )}
    </div>
  );
}

/** Under a routine_schedule
 add's tool row (boards 15 and 21): "스케줄 추가됨 · 이 대화에 연결 · 다음 …" with 스케줄에서 보기. A
 * change, a removal and a failed call keep only their tool row. */
export function ScheduleToolResultLine({ name, input, result, failed, onOpenRoutine }: {
  name: string;
  input: unknown;
  result: unknown;
  failed: boolean;
  onOpenRoutine?: (routineId: string) => void;
}) {
  const { locale } = useTranslation();
  if (name !== "routine_schedule" || failed || typeof result !== "string") return null;
  const action = isRecord(input) ? input.action : undefined;
  if (action !== undefined && action !== "add") return null;
  let value: unknown;
  try { value = JSON.parse(result); } catch { return null; }
  if (!isRecord(value) || typeof value.routineId !== "string") return null;
  const routineId = value.routineId;
  const at = isRecord(value.schedule) && typeof value.schedule.at === "string" ? value.schedule.at : undefined;
  const parts = [
    t("schedulePanel.toolLineAdded"),
    ...(value.connectedToThisChat === true ? [t("schedulePanel.chipConnected")] : []),
    ...(at ? [t("schedulePanel.chipNext", { when: formatMediumDateTime(at, locale) })] : []),
  ];
  return (
    <div className="mx-3 my-1 flex min-w-0 items-center gap-2 rounded-md border border-info/(--opacity-medium) bg-info/(--opacity-subtle) px-2 py-1 text-micro text-info">
      <AlarmClock className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate" data-testid="schedule-tool-line">{parts.join(" · ")}</span>
      {onOpenRoutine ? (
        <button type="button" className="shrink-0 font-medium underline" onClick={() => onOpenRoutine(routineId)}>
          {t("schedulePanel.chipOpenInSchedule")}
        </button>
      ) : null}
    </div>
  );
}
