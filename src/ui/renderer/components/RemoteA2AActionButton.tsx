import { ToolbarStatusMenuButton } from "./toolbar-status-menu.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RadioTower, RefreshCw, RotateCcw, Send, Square } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Label } from "../../../components/ui/label.js";
import { NativeSelect } from "../../../components/ui/native-select.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { Textarea } from "../../../components/ui/textarea.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatIpcError } from "../format-ipc-error.js";
import type { RemoteA2AActionStatus } from "../types.js";

type Target = { targetAgentId: number; label: string };
type Translate = ReturnType<typeof useTranslation>["t"];

/** An action that may have reached the remote agent and whose result is not known here. It is never retried on its own, so
 * the owner is told to check the remote rather than shown a "not sent" they could act on twice. */
function isUnknownDelivery(outcome: string | undefined): boolean {
  return outcome !== undefined
    && (outcome === "unknown-manual-reconciliation-required"
      || outcome.startsWith("continue-reconciliation-required:")
      || outcome.startsWith("cancel-reconciliation-required:"));
}

function outcomeCopy(outcome: string | undefined, t: Translate): string {
  switch (outcome) {
    case "a2a-remote-busy":
      return t("remoteA2aActionButton.busy");
    case "replay-retry-not-before":
      return t("remoteA2aActionButton.retryLater");
    case "cancel-already-settled":
      return t("remoteA2aActionButton.alreadySettled");
    case "approval-denied":
      return t("remoteA2aActionButton.approvalDenied");
    case "approval-rejected":
      return t("remoteA2aActionButton.approvalRejected");
    case "approval-expired":
      return t("remoteA2aActionButton.approvalExpired");
    case "approval-cancelled":
      return t("remoteA2aActionButton.approvalCancelled");
    case "approval-unavailable":
      return t("remoteA2aActionButton.approvalUnavailable");
    // Provably never left this desktop: the Task's actions are free again.
    case "not-sent":
      return t("remoteA2aActionButton.neverSentRetry");
    case "a2a-remote-disabled":
    case "a2a-remote-start-failed":
    case "a2a-remote-input-invalid":
    case "a2a-remote-operation-rejected":
      return formatIpcError(outcome, undefined);
    default:
      // Provider and store outcomes are diagnostic codes, not user copy.
      return formatIpcError("a2a-remote-operation-rejected", undefined);
  }
}

function statusCopy(status: RemoteA2AActionStatus | null, t: Translate): string {
  if (!status || status.state === "idle") return t("remoteA2aActionButton.ready");
  if (status.taskState === "TASK_STATE_AUTH_REQUIRED") return t("remoteA2aActionButton.authRequired");
  if (status.state === "awaiting-approval") return t("remoteA2aActionButton.awaitingApproval");
  if (status.outcome === "cancel-already-settled") return outcomeCopy(status.outcome, t);
  if (isUnknownDelivery(status.outcome)) return t("remoteA2aActionButton.deliveryUnknown");
  if (status.state === "sent") {
    return t("remoteA2aActionButton.sentTo", {
      target: status.targetLabel ?? t("remoteA2aActionButton.remoteAgentFallback"),
    });
  }
  return t("remoteA2aActionButton.notSent", { reason: outcomeCopy(status.outcome, t) });
}

/**
 * Wait before the next GetTask poll after `step` polls that saw no change:
 * 2 s doubling to a one-minute cap. A2A v1.0 §3.5.1 names polling GetTask as
 * the baseline way to follow a Task when streaming is not in use and gives no
 * interval, so this backs off rather than hammering a slow agent.
 */
function remoteA2APollDelayMs(step: number): number {
  return Math.min(2_000 * 2 ** Math.min(step, 16), 60_000);
}

/** The approved agents this window can send to, null until the host answers, and a way to ask again. */
export function useRemoteA2ATargets(): { targets: Target[] | null; refresh: () => void } {
  const [targets, setTargets] = useState<Target[] | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    const request = ++latest.current;
    const settle = (next: Target[]) => { if (request === latest.current) setTargets(next); };
    const api = window.aveApi?.remoteA2a;
    if (!api) { settle([]); return; }
    void api.targets().then((result) => settle(result.ok ? result.targets : [])).catch(() => settle([]));
  }, []);
  useEffect(() => {
    refresh();
    return () => { latest.current += 1; };
  }, [refresh]);
  return { targets, refresh };
}

export function RemoteA2AActionButton({ targets }: { targets: Target[] | null }) {
  const { t, locale } = useTranslation();
  const [chosen, setSelected] = useState("");
  const known = targets?.some((target) => String(target.targetAgentId) === chosen);
  const selected = known ? chosen : targets?.[0] ? String(targets[0].targetAgentId) : "";
  const [intent, setIntent] = useState("");
  const [status, setStatus] = useState<RemoteA2AActionStatus | null>(null);
  const [sending, setSending] = useState(false);
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<RemoteA2AActionStatus[]>([]);
  const pollStep = useRef(0);
  const pollKey = useRef<string | null>(null);
  // The Task the popover shows now, and the GetTask poll in flight: a poll answer for another Task is dropped, and an owner
  // action waits it out.
  const shownTask = useRef<string | undefined>(undefined);
  const pollInFlight = useRef<Promise<unknown> | null>(null);

  useEffect(() => {
    let live = true;
    const api = window.aveApi?.remoteA2a;
    if (!api) return;
    void api.status().then((statusResult) => {
      if (!live) return;
      if (statusResult.ok) setStatus(statusResult.status);
    }).catch(() => undefined);
    return () => { live = false; };
  }, []);

  const targetId = Number(selected);
  const canSend = useMemo(() => Number.isSafeInteger(targetId) && targetId > 0
    && intent.trim() === intent && intent.length > 0 && intent.length <= 8_192 && !sending, [intent, sending, targetId]);
  const taskHandle = status?.taskHandle;
  shownTask.current = taskHandle;
  const terminal = status?.taskState === "TASK_STATE_COMPLETED"
    || status?.taskState === "TASK_STATE_FAILED"
    || status?.taskState === "TASK_STATE_CANCELED"
    || status?.taskState === "TASK_STATE_REJECTED";

  // Follow a live Task while the popover is open: GetTask on a growing backoff,
  // reset whenever the Task's state moves. Stops on its own at a terminal
  // state, at a state that waits on the owner (input or out-of-band auth), at
  // an unknown delivery, and on any refusal or failure (authentication, a
  // gone endpoint) — repeating it would only fail again; Refresh is still there.
  const pollable = open && !sending && taskHandle !== undefined && status?.taskAvailable === true && !terminal
    && status.state !== "failed"
    && status.taskState !== "TASK_STATE_INPUT_REQUIRED" && status.taskState !== "TASK_STATE_AUTH_REQUIRED"
    && !isUnknownDelivery(status.outcome);
  useEffect(() => {
    if (!pollable || taskHandle === undefined) return;
    const key = `${taskHandle}:${status?.taskState ?? ""}`;
    if (pollKey.current !== key) {
      pollKey.current = key;
      pollStep.current = 0;
    }
    const timer = window.setTimeout(() => {
      pollStep.current += 1;
      const poll = window.aveApi.remoteA2a.task(taskHandle).then((result) => {
        if (result.ok && shownTask.current === taskHandle) setStatus(result.status);
      }).catch(() => undefined).finally(() => {
        if (pollInFlight.current === poll) pollInFlight.current = null;
      });
      pollInFlight.current = poll;
    }, remoteA2APollDelayMs(pollStep.current));
    return () => window.clearTimeout(timer);
  }, [pollable, taskHandle, status]);

  // Each recent Task keeps its own status in main; read them when the popover opens so the owner can go back to one.
  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.aveApi?.remoteA2a?.tasks?.().then((result) => {
      if (live && result.ok) setRecent(result.tasks);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [open, status?.taskHandle]);

  if (targets === null || targets.length === 0) return null;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    // Same as the Task actions: a background GetTask holds the single slot.
    if (pollInFlight.current) await pollInFlight.current;
    setStatus({ state: "awaiting-approval", targetAgentId: targetId, targetLabel: targets.find((target) => target.targetAgentId === targetId)?.label, updatedAt: new Date().toISOString() });
    try {
      const result = await window.aveApi.remoteA2a.send(targetId, intent);
      if (result.ok) {
        setStatus(result.status);
        if (result.status.state === "sent") setIntent("");
      } else {
        setStatus({ state: "failed", targetAgentId: targetId, outcome: result.error, updatedAt: new Date().toISOString() });
      }
    } catch {
      setStatus({ state: "failed", targetAgentId: targetId, outcome: "a2a-remote-send-failed", updatedAt: new Date().toISOString() });
    } finally {
      setSending(false);
    }
  };

  const runTaskAction = async (action: "get" | "resume" | "cancel" | "replay") => {
    if (!taskHandle || sending || (action === "resume" && !canSend)) return;
    // A refusal at the IPC boundary says nothing about the Task itself: keep what the host last reported about it so its
    // actions stay reachable.
    const known = {
      taskHandle,
      ...(status?.taskAvailable !== undefined ? { taskAvailable: status.taskAvailable } : {}),
      ...(status?.recoveryEligible !== undefined ? { recoveryEligible: status.recoveryEligible } : {}),
      ...(status?.taskState !== undefined ? { taskState: status.taskState } : {}),
      ...(status?.targetLabel !== undefined ? { targetLabel: status.targetLabel } : {}),
    };
    setSending(true);
    try {
      // A background GetTask holds the controller's single slot; wait for it instead of reporting the owner's click as busy.
      if (pollInFlight.current) await pollInFlight.current;
      const result = action === "get"
        ? await window.aveApi.remoteA2a.task(taskHandle)
        : action === "resume"
          ? await window.aveApi.remoteA2a.action("resume", taskHandle, intent)
          : await window.aveApi.remoteA2a.action(action, taskHandle);
      if (result.ok) {
        setStatus(result.status);
        if (action === "resume" && result.status.state === "sent") setIntent("");
      } else {
        setStatus({ state: "failed", ...known, outcome: result.error, updatedAt: new Date().toISOString() });
      }
    } catch {
      setStatus({ state: "failed", ...known, outcome: "a2a-remote-task-action-failed", updatedAt: new Date().toISOString() });
    } finally {
      setSending(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <ToolbarStatusMenuButton
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-dense text-muted-foreground hover:text-foreground"
              data-testid="remote-a2a-trigger"
              aria-label={t("remoteA2aActionButton.triggerAria")}
            >
              <RadioTower className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("remoteA2aActionButton.triggerLabel")}</span>
            </ToolbarStatusMenuButton>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("remoteA2aActionButton.triggerTooltip")}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-80 p-0" data-testid="remote-a2a-panel">
        <div className="border-b border-border px-3 py-2.5">
          <div className="flex items-center gap-2 text-micro font-semibold text-foreground">
            <span className="relative flex h-2 w-5 items-center" aria-hidden="true">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              <span className="h-px flex-1 bg-primary/(--opacity-half)" />
              <span className="h-1.5 w-1.5 rounded-full bg-primary/(--opacity-medium)" />
            </span>
            {t("remoteA2aActionButton.panelTitle")}
          </div>
          <p className="mt-1 text-dense leading-4 text-muted-foreground">{t("remoteA2aActionButton.panelDescription")}</p>
        </div>
        <div className="space-y-3 p-3">
          <div className="space-y-1.5">
            <Label htmlFor="remote-a2a-target" className="text-dense">{t("remoteA2aActionButton.agentLabel")}</Label>
            <NativeSelect id="remote-a2a-target" value={selected} onChange={(event) => setSelected(event.target.value)} data-testid="remote-a2a-target">
              {targets.map((target) => <option key={target.targetAgentId} value={target.targetAgentId}>{target.label}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="remote-a2a-intent" className="text-dense">{t("remoteA2aActionButton.messageLabel")}</Label>
            <Textarea id="remote-a2a-intent" value={intent} onChange={(event) => setIntent(event.target.value)} maxLength={8_192} rows={4} placeholder={t("remoteA2aActionButton.messagePlaceholder")} data-testid="remote-a2a-intent" />
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 flex-1 truncate text-dense text-muted-foreground" data-testid="remote-a2a-status" data-state={status?.state ?? "idle"}>{statusCopy(status, t)}</p>
            <Button type="button" size="sm" className="h-7 shrink-0 gap-1.5" disabled={!canSend} onClick={() => void send()} data-testid="remote-a2a-send">
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {sending ? t("remoteA2aActionButton.waiting") : t("remoteA2aActionButton.send")}
            </Button>
          </div>
          {status?.reply ? (
            <div className="space-y-1" data-testid="remote-a2a-reply">
              <Label className="text-dense">{t("remoteA2aActionButton.replyLabel")}</Label>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/(--opacity-subtle) p-2 text-dense leading-4 text-foreground" data-testid="remote-a2a-reply-text">{status.reply.text}</pre>
              {status.reply.truncated ? (
                <p className="text-dense text-muted-foreground" data-testid="remote-a2a-reply-truncated">{t("remoteA2aActionButton.replyTruncated")}</p>
              ) : null}
            </div>
          ) : null}
          {recent.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor="remote-a2a-recent" className="text-dense">{t("remoteA2aActionButton.recentLabel")}</Label>
              <NativeSelect
                id="remote-a2a-recent"
                value={taskHandle ?? ""}
                onChange={(event) => {
                  const next = recent.find((entry) => entry.taskHandle === event.target.value);
                  if (next) setStatus(next);
                }}
                data-testid="remote-a2a-recent"
              >
                {recent.map((entry) => (
                  <option key={entry.taskHandle} value={entry.taskHandle}>
                    {`${entry.targetLabel ?? t("remoteA2aActionButton.remoteAgentFallback")} · ${new Date(entry.updatedAt).toLocaleTimeString(locale)}`}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          {taskHandle && (status?.taskAvailable || status?.recoveryEligible) ? (
            <div className="flex items-center gap-1.5 border-t border-border pt-2" data-testid="remote-a2a-task-actions">
              {status?.taskAvailable ? <>
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-dense" disabled={sending} onClick={() => void runTaskAction("get")} data-testid="remote-a2a-get">
                  <RefreshCw className="h-3 w-3" aria-hidden="true" /> {t("remoteA2aActionButton.refresh")}
                </Button>
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-dense" disabled={!canSend || status.taskState !== "TASK_STATE_INPUT_REQUIRED"} onClick={() => void runTaskAction("resume")} data-testid="remote-a2a-resume">
                  <Send className="h-3 w-3" aria-hidden="true" /> {t("remoteA2aActionButton.resume")}
                </Button>
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-dense" disabled={sending || terminal} onClick={() => void runTaskAction("cancel")} data-testid="remote-a2a-cancel">
                  <Square className="h-3 w-3" aria-hidden="true" /> {t("remoteA2aActionButton.cancel")}
                </Button>
              </> : null}
              {status?.recoveryEligible ? (
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-dense" disabled={sending} onClick={() => void runTaskAction("replay")} data-testid="remote-a2a-replay">
                  <RotateCcw className="h-3 w-3" aria-hidden="true" /> {t("remoteA2aActionButton.replay")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
