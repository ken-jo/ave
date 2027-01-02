/** Task numbers are 1-based and match the numbers shown to the model. */
import { chatSurface } from "./chat-surface.js";
import { useState } from "react";
import { SessionPanelRetry, useSessionPanelRead } from "./SessionPanelRead.js";
import { ListChecks, X } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { useTranslation } from "../../../i18n/react.js";
import {
  isSessionTaskItem,
  type SessionTaskItem,
  type SessionTaskStatus,
} from "../../../shared/session-tasks.js";
import type { AveApi } from "../types.js";

const STATUS_BADGE: Record<SessionTaskStatus, { labelKey: string; cls: string; dot: string }> = {
  pending: {
    labelKey: "sessionTasksPanel.statusPending",
    cls: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground/(--opacity-medium)",
  },
  // Working is activity, the neutral working tone (docs/DESIGN.md, Status): never warning, which is approval risk. It
  // stands apart from pending by its full-strength words and dot.
  in_progress: {
    labelKey: "sessionTasksPanel.statusInProgress",
    cls: "bg-muted text-foreground",
    dot: "bg-muted-foreground",
  },
  completed: {
    labelKey: "sessionTasksPanel.statusCompleted",
    cls: "bg-success-wash text-foreground [&>svg]:text-success-fill",
    dot: "bg-success-fill",
  },
};

function isSessionTaskItemArray(value: unknown): value is SessionTaskItem[] {
  return Array.isArray(value) && value.every(isSessionTaskItem);
}

export function SessionTasksPanel({
  api,
  sessionId,
}: {
  api: AveApi;
  /** Current chat session id. Used to filter incoming `:changed` pushes so a stale session can't clobber the visible list,
   * and to scope the manual dismiss clear to the active session. */
  sessionId?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const state = useSessionPanelRead(sessionId, api.listSessionTasks, api.onSessionTasksChanged, "items", isSessionTaskItemArray);
  if (!state) return null;
  if ("retry" in state) {
    return <SessionPanelRetry label={t("sessionTasksPanel.readFailed")} onRetry={state.retry} busy={state.busy} />;
  }
  const items = state.value;
  if (items.length === 0) return null;

  const visible = items;
  const completedCount = items.filter((i) => i.status === "completed").length;
  const inProgress = items.find((i) => i.status === "in_progress");
  // A completed plan is the trigger for the manual dismiss affordance. Finished tasks stay listed (and persisted) until the
  // user dismisses them or the assistant replaces the plan.
  const allComplete = visible.length > 0 && completedCount === visible.length;
  // Collapsed-header focus: prefer the in-progress item; if none yet (e.g. a
  // freshly-set plan still all-pending before step 1 is marked in_progress),
  // fall back to the first non-completed item so the closed header never goes
  // blank while there is still work to do.
  const collapsedFocus = inProgress ?? visible.find((i) => i.status !== "completed");
  // The working pulse: the one loop a running item may show. Under reduced motion it stops in CSS and colour carries "active".
  const activePulse = "ave-working-pulse";

  const handleDismiss = async () => {
    if (!sessionId?.trim()) return;
    try {
      await api.clearSessionTasks(sessionId);
    } catch (err) {
      // Silent failure: the panel stays visible if the clear didn't land. No user-facing text — the store emit is what actually
      // clears the view.
      console.warn("session-tasks dismiss failed:", err);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {/* A chip in the composer's status row, next to the context ring: the
            plan describes the SESSION's work, which is what that row is for.
            It used to be a full-width band above the composer, which floated
            over an empty toast reserve whenever there was nothing to notify. */}
        {/* Progress is activity, the neutral working tone (docs/DESIGN.md, Status): never warning, which is approval risk.
            Open, it takes the same muted tint as its hover. */}
        <button
          type="button"
          className={`${chatSurface({ shape: "chip", elevation: "flat" })} inline-flex min-w-10 shrink items-center gap-1 px-1.5 tabular-nums text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
            open ? "bg-muted" : ""
          }`}
          data-testid="session-tasks-panel"
          data-session-id={sessionId ?? ""}
          aria-expanded={open}
          title={t("sessionTasksPanel.panelTitle")}
        >
          <ListChecks className="h-3 w-3 shrink-0" />
          <span className="shrink-0">
            {completedCount}/{visible.length}
          </span>
          {/* The focus item (in-progress, else the first not-completed) rides
              on the chip so the active step is readable without opening the
              list. Pulse only when it is actually in progress. */}
          {collapsedFocus && (
            <span
              className={`max-w-[14rem] min-w-0 truncate text-left ${
                collapsedFocus.status === "in_progress" ? activePulse : ""
              }`}
              data-testid="session-tasks-collapsed-active"
              title={collapsedFocus.content}
            >
              {items.indexOf(collapsedFocus) + 1}. {collapsedFocus.content}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className={`${chatSurface({ elevation: "floating" })} w-80 max-w-[calc(100vw-1.5rem)] p-0 text-micro text-input-bar-foreground`} data-testid="session-tasks-list">
        <div className="flex items-center gap-2 px-3 py-1.5">
          <ListChecks className="h-3 w-3" />
          <span className="font-medium">{t("sessionTasksPanel.panelTitle")}</span>
          <Badge variant="outline" className="px-1 py-0 text-tiny">
            {completedCount}/{visible.length}
          </Badge>
          {allComplete && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="ml-auto  shrink-0"
              data-testid="session-tasks-dismiss"
              title={t("sessionTasksPanel.dismissTitle")}
              onClick={() => { void handleDismiss(); }}
            >
              <X className="h-3 w-3" />
            </Button>
          )}
        </div>
        {/* Cap the list so a long plan stays inside the popover — internal
            scroll instead of a popover taller than the window. */}
        <ul className="max-h-[35vh] space-y-1 overflow-y-auto border-t px-3 py-1.5">
          {items.map((it, i) => {
            const meta = STATUS_BADGE[it.status];
            const active = it.status === "in_progress";
            return (
              <li
                key={it.id}
                className={`flex items-start gap-2 transition-opacity duration-(--motion-base) ${
                  active ? activePulse : ""
                }`}
                data-testid={active ? "session-tasks-active-row" : "session-tasks-row"}
                data-status={it.status}
                data-index={i + 1}
              >
                {/* The 1-based number is the task's identity for the user and
                    the model alike — it is what "task 2" refers to. */}
                <span className="mt-px w-4 shrink-0 text-right tabular-nums text-muted-foreground">
                  {i + 1}.
                </span>
                {/* Leading status dot — color alone communicates state
                    even when the user has dimmed text or scaled the chip
                    label below readability. */}
                <span
                  aria-hidden
                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full transition-colors ${meta.dot} ${
                    active ? activePulse : ""
                  }`}
                />
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-tiny font-medium transition-colors ${meta.cls}`}
                >
                  {t(meta.labelKey)}
                </span>
                <span
                  className={`min-w-0 flex-1 transition-opacity duration-(--motion-base) ${
                    it.status === "completed" ? "line-through opacity-70" : ""
                  }`}
                >
                  {it.content}
                </span>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
