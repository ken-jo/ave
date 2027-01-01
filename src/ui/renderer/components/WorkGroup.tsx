import { transcriptRow } from "../hooks/use-transcript-interactions.js";
import { Loader } from "../../../components/ui/loader.js";
import { type TranscriptControl, useExpansion } from "../state/transcript-view.js";
import { Children, memo, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ResumeInProgressContext } from "./transcript-log-context.js";
import { ChevronDown, ChevronRight } from "lucide-react";
import { debugLog, isDebugStreamEnabled } from "../../../lib/debug-stream.js";
import { formatDuration, KOREAN_DURATION_UNITS } from "../../../lib/turn-summary-format.js";
import { useTranslation } from "../../../i18n/react.js";

interface WorkGroupProps {
  control: TranscriptControl;
  stepCount: number;
  streaming: boolean;
  children: React.ReactNode;
  /** Optional total wall-clock duration of the turn (ms). When provided and the group is not streaming, the completion header
   * names it using the shared turn-summary rounding rules. */
  turnDurationMs?: number;
  /** True only after a clean final response or an end_turn-confirmed summary. */
  completed?: boolean;
  /** A provider-status detail owned by this active group. It replaces the generic thinking label instead of becoming a second
   * nested status row. */
  progressLabel?: string;
  /** Stable content signature for memoization. ChatView can rebuild element children while an active turn streams; unchanged
   * historical groups should not rerender just because the active group changed. */
  revision: string;
  /**
   * Hold the group open regardless of its own collapse state. Two callers set
   * it: a read-only companion surface that wants historical content visible on
   * selection (the sub-agent side panel), and a group containing a permission
   * review — where a collapsed group would be the user's only view of a
   * decision made without them. When the override ends, the view's expansion
   * choice takes effect again.
   */
  forceOpen?: boolean;
  /**
   * The turn this group belongs to is the newest one. When its work ends in front of the person, folding it must not
   * move the answer they have begun to read: it folds at once where the view can follow (the scroll position takes up
   * what the fold removes), and otherwise stays as it was until the next message starts a new turn or the person folds it.
   */
  latest?: boolean;
}

/** The nearest ancestor that scrolls its content vertically. */
function scrollerOf(node: HTMLElement): HTMLElement | null {
  for (let el = node.parentElement; el; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight) return el;
  }
  return null;
}

// Monotonic per-instance id so multiple WorkGroups in one turn can be distinguished in the debug logs without relying on
// React internals.
let __wgInstanceCounter = 0;

function WorkGroupImpl({ control, stepCount, streaming, children, turnDurationMs, completed = false, progressLabel, forceOpen = false, latest = false }: WorkGroupProps) {
  // Live work starts open. Settled work uses the view's saved choice, including on remount.
  const { locale, t } = useTranslation();
  const debugStreamEnabled = isDebugStreamEnabled();
  const { open, toggle } = useExpansion(control, streaming);
  const prevStreaming = useRef(streaming);
  const hasChildren = Children.count(children) > 0;
  // What the group looked like while it ran, so the moment it ends can keep it: state derived from the props, settled in the
  // same render the turn ends in, so no frame shows the group folded.
  const [phase, setPhase] = useState({ streaming, open, held: false });
  const endedOpen = phase.streaming && !streaming && phase.open;
  if (phase.streaming !== streaming || (streaming && phase.open !== open)) {
    setPhase({ streaming, open: streaming ? open : phase.open, held: endedOpen });
  }
  const held = latest && !streaming && (phase.streaming !== streaming ? endedOpen : phase.held);
  const displayOpen = forceOpen || open || held;
  const rowRef = useRef<HTMLDivElement | null>(null);
  // The group's lower edge before a fold that the view is to follow; the answer begins there.
  const follow = useRef<{ scroller: HTMLElement; bottom: number } | null>(null);
  // Before the first paint after the turn ended: decide whether the fold can happen without moving the answer.
  useLayoutEffect(() => {
    if (!held || forceOpen || open) return;
    const row = rowRef.current;
    const lost = row?.querySelector<HTMLElement>(":scope > [data-work-body]")?.getBoundingClientRect().height ?? 0;
    const scroller = row ? scrollerOf(row) : null;
    // Nothing is laid out or nothing would be removed: folding moves nothing.
    if (!row || lost <= 0) { setPhase((current) => ({ ...current, held: false })); return; }
    // The view can take up what the fold removes: fold now and keep the lower edge where it is.
    if (scroller && scroller.scrollTop >= lost) {
      follow.current = { scroller, bottom: row.getBoundingClientRect().bottom };
      setPhase((current) => ({ ...current, held: false }));
    }
    // Otherwise (a short conversation) the group stays as it was.
  }, [held, forceOpen, open]);
  useLayoutEffect(() => {
    const kept = follow.current;
    if (!kept || displayOpen) return;
    follow.current = null;
    const row = rowRef.current;
    if (row) kept.scroller.scrollTop += row.getBoundingClientRect().bottom - kept.bottom;
  }, [displayOpen]);
  const completedDuration =
    completed && turnDurationMs !== undefined && turnDurationMs >= 0
      ? formatDuration(
          turnDurationMs,
          locale.startsWith("ko") ? KOREAN_DURATION_UNITS : undefined,
        )
      : undefined;
  const resuming = useContext(ResumeInProgressContext) && streaming;
  const headerLabel = streaming && !resuming
    ? progressLabel ?? t("workGroup.working")
    : completed
      ? completedDuration
        ? t("workGroup.completedWithDuration", { duration: completedDuration })
        : t("workGroup.completed")
      : t("workGroup.work");

  // Diagnostic-only: stable per-instance id (mount-time only). Lets the user
  // correlate "WG[3] mount", "WG[3] render", "WG[3] effect" across logs.
  // Skip allocation + `data-wg-id` attribute when diagnostics are off (#566
  // item 3) — keeps the disabled-mode renderer free of debug-only side
  // effects.
  const idRef = useRef<number | null>(null);
  if (debugStreamEnabled && idRef.current === null) {
    idRef.current = ++__wgInstanceCounter;
  }
  const wgId = idRef.current;

  // Diagnostic: log mount + every unmount.
  useEffect(() => {
    if (debugStreamEnabled) {
      debugLog("WG", "mount", { wgId, streaming, stepCount, openInitial: open });
    }
    return () => {
      if (debugStreamEnabled) debugLog("WG", "unmount", { wgId });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const willCollapse = prevStreaming.current && !streaming;
    if (debugStreamEnabled) {
      debugLog("WG", "effect", {
        wgId,
        streaming,
        prevStreaming: prevStreaming.current,
        open: displayOpen,
        forceOpen,
        willCollapse,
      });
    }
    prevStreaming.current = streaming;
  }, [displayOpen, forceOpen, streaming]);

  // Log render churn only for active streaming groups so historical groups do not spam diagnostics.
  if (debugStreamEnabled && streaming) {
    debugLog("WG", "render", { wgId, streaming, open: displayOpen, forceOpen, stepCount });
  }

  if (resuming && !hasChildren) return null;
  return (
    <div ref={(node) => { rowRef.current = node; transcriptRow(control)(node); }} data-transcript-row={control.key} className="min-w-0 w-full max-w-full overflow-x-hidden text-micro text-muted-foreground" data-testid="work-group" {...(wgId !== null ? { "data-wg-id": wgId } : {})}>
      <button
        type="button"
        className="flex max-w-full min-w-0 items-center gap-1.5 px-1 py-1 enabled:hover:opacity-80 disabled:cursor-default"
        disabled={!hasChildren}
        aria-expanded={hasChildren ? displayOpen : undefined}
        onClick={() => {
          if (!hasChildren) return;
          if (debugStreamEnabled) {
            debugLog("WG", "click-toggle", { wgId, prevOpen: open });
          }
          // A group kept open after its turn folds on the first press: the hold ends, and a saved "open" with it.
          if (held) {
            setPhase((current) => ({ ...current, held: false }));
            if (open) toggle();
            return;
          }
          toggle();
        }}
      >
        {streaming && !resuming
          ? <Loader size={12} />
          : null}
        <span className="min-w-0 font-medium text-foreground/(--opacity-near)">
          {headerLabel}
        </span>
        {/*
          Single-step intermediate entries still render the WorkGroup header
          (this `{stepCount}` line + the chevron) for parity with multi-step
          turns; a uniform multi-step affordance is more discoverable
          than collapsing single-step turns into inline rendering, which would
          remove the expand/collapse UI for half the chat history. Reviewed
          in #565; intentional, not a candidate for inline rendering.
        */}
        {!streaming && !completed && stepCount > 0 && (
          <span className="shrink-0 text-muted-foreground">
            {t(stepCount === 1 ? "workGroup.stepCount.one" : "workGroup.stepCount.other", { count: stepCount })}
          </span>
        )}
        {!streaming && hasChildren && (
          displayOpen
            ? <ChevronDown className="h-3 w-3 flex-shrink-0 opacity-50" />
            : <ChevronRight className="h-3 w-3 flex-shrink-0 opacity-50" />
        )}
      </button>
      {displayOpen && hasChildren && (
        <div className="min-w-0 space-y-1.5 pl-1 pt-1 text-foreground" data-work-body="">
          {children}
        </div>
      )}
    </div>
  );
}

export const WorkGroup = memo(WorkGroupImpl, (prev, next) => (
  prev.control.view === next.control.view && prev.control.key === next.control.key &&
  prev.stepCount === next.stepCount &&
  prev.streaming === next.streaming &&
  prev.turnDurationMs === next.turnDurationMs &&
  prev.completed === next.completed &&
  prev.progressLabel === next.progressLabel &&
  prev.revision === next.revision &&
  prev.forceOpen === next.forceOpen &&
  prev.latest === next.latest
));
