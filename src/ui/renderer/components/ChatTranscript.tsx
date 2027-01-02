import type React from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import type { EarlierMessages } from "../hooks/use-earlier-messages.js";
import { hasTranscriptSelection } from "../state/transcript-selection.js";
import { windowNavigation } from "../state/transcript-range.js";
import { SkillBadge, type SkillBadgeProps } from "./SkillBadge.js";
import { ResumeInProgressContext, TranscriptLogContext } from "./transcript-log-context.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

export interface ChatTranscriptProps {
  earlierMessages?: EarlierMessages;
  laterMessages?: EarlierMessages;
  scrollViewportRef: RefObject<HTMLDivElement | null>;
  readingColumnClass: string;
  loadedSkills: SkillBadgeProps[];
  visibleEntries: ChatEntry[];
  hasApiKey: boolean | null;
  hasAskQuestions: boolean;
  suggestedRepliesActive: boolean;
  transcriptEntries: React.ReactNode;
  chatEndRef: RefObject<HTMLDivElement | null>;
  streaming?: boolean;
  resumeProgress?: import("../../../shared/compact-status.js").ResumeProgress;
  /** Shown in place of the transcript on an empty conversation (suggested tasks). */
  emptyState?: React.ReactNode;
}

const PAGE_EDGE = 48;

const noSubscription = () => () => {};
function usePageStatus(history?: EarlierMessages) {
  return useSyncExternalStore(history?.subscribe ?? noSubscription, () => history?.status);
}

export function HistoryPageButton({ history, viewport, later = false }: {
  later?: boolean;
  history: EarlierMessages;
  viewport: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const edge = useRef<HTMLDivElement>(null);
  const load = useCallback(() => {
    const root = viewport.current;
    if (!root) return;
    const start = root.scrollTop;
    // Measuring virtual rows can shrink scrollTop by hundreds of pixels while
    // the reader remains pinned to the bottom. Only discard a real retreat.
    const movedAway = () => later
      ? start - root.scrollTop > PAGE_EDGE && root.scrollHeight - root.clientHeight - root.scrollTop > PAGE_EDGE
      : root.scrollTop - start > PAGE_EDGE;
    // A pending read must not drop the page the reader has returned to or begun selecting.
    const canApply = (applying = false) => {
      if (!edge.current || viewport.current !== root) return false;
      if (applying && movedAway()) return false;
      if (hasTranscriptSelection(root)) return false;
      return windowNavigation(root)?.preparePage?.(applying, later ? "later" : "earlier") ?? true;
    };
    if (canApply()) void history.load(canApply, windowNavigation(root)?.mountedEdge);
  }, [history, later, viewport]);
  useEffect(() => {
    const root = viewport.current;
    if (!root || history.status !== "ready") return;
    // Only motion towards this edge can page. Mounting a short conversation must not drain its history.
    const atEdge = () => (later ? root.scrollHeight - root.clientHeight - root.scrollTop : root.scrollTop) <= PAGE_EDGE;
    let top = root.scrollTop;
    const scroll = () => {
      if ((later ? root.scrollTop > top : root.scrollTop < top) && atEdge()) load();
      top = root.scrollTop;
    };
    const wheel = (event: WheelEvent) => {
      if ((later ? event.deltaY > 0 : event.deltaY < 0) && atEdge()) load();
    };
    root.addEventListener("scroll", scroll);
    root.addEventListener("wheel", wheel, { passive: true });
    return () => {
      root.removeEventListener("scroll", scroll);
      root.removeEventListener("wheel", wheel);
    };
  }, [history.status, later, load, viewport]);
  return (
    <div ref={edge} className="flex justify-center">
      <Button type="button" size="sm" variant="ghost" data-testid={later ? "load-later-messages" : "load-earlier-messages"}
        className="h-auto min-h-8 min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]"
        disabled={history.status === "loading"} onClick={load}>
        {history.status === "loading" && <Loader size={14} />}
        {history.status === "loading" ? t(later ? "chatView.loadingLater" : "chatView.loadingEarlier")
          : history.status === "failed" ? t(later ? "chatView.laterFailed" : "chatView.earlierFailed")
          : t(later ? "chatView.laterMessages" : "chatView.earlierMessages")}
      </Button>
    </div>
  );
}

/** Scroll behavior belongs to useChatScroll; this component only draws supplied nodes and viewport refs. */
export function ChatTranscript({
  earlierMessages,
  laterMessages,
  scrollViewportRef,
  readingColumnClass,
  loadedSkills,
  visibleEntries,
  hasApiKey,
  hasAskQuestions,
  suggestedRepliesActive,
  transcriptEntries,
  chatEndRef,
  emptyState,
  streaming = false,
  resumeProgress,
}: ChatTranscriptProps) {
  const { t } = useTranslation();
  // Hold ARIA log announcements while streaming; announce completion once from a separate status node.
  const earlier = usePageStatus(earlierMessages);
  const later = usePageStatus(laterMessages);
  const loading = earlier === "loading" ? t("chatView.loadingEarlier")
    : later === "loading" ? t("chatView.loadingLater") : "";
  const reconnecting = streaming && resumeProgress?.stage === "reconnecting";
  const wasStreamingRef = useRef(streaming);
  const wasReconnecting = useRef(reconnecting);
  const [completionNotice, setCompletionNotice] = useState("");
  useEffect(() => {
    if (wasStreamingRef.current && !streaming) {
      setCompletionNotice(t(wasReconnecting.current ? "formatIpcError.turnStoppedBeforeStart" : "chatView.responseComplete"));
    } else if (streaming || loading) setCompletionNotice("");
    wasStreamingRef.current = streaming;
    wasReconnecting.current = reconnecting;
  }, [streaming, reconnecting, t, loading]);
  return (
    <>
    {/* Outside the log on purpose: a live region nested in another live
        region is double-read or swallowed depending on the screen reader. */}
    <div className="sr-only" role="status" data-testid="chat-transcript-status">
      {reconnecting ? t("chatView.reconnecting") : loading || completionNotice}
    </div>
    <ScrollArea type="always" className="ave-chat-scroll h-full min-h-0 min-w-0 max-w-full" viewportRef={scrollViewportRef}><div
      className={`min-w-0 overflow-x-clip space-y-4 py-5 ${readingColumnClass}`}
      role="log"
      aria-label={t("chatView.transcriptLabel")}
      aria-busy={streaming}
      data-testid="chat-transcript-log"
    >
      <TranscriptLogContext.Provider value>
      {earlierMessages && <HistoryPageButton history={earlierMessages} viewport={scrollViewportRef} />}
      {/* Workflow tools (S1+S2): skill badges + ask-user inline.
          SessionTasksPanel is intentionally NOT here — it sits above the input
          cluster (see below the ScrollArea) so it stays visible regardless of
          chat scroll position. */}
      {loadedSkills.length > 0 && (
        <div className="flex w-full max-w-full flex-wrap gap-2" data-testid="skill-badges-row">
          {loadedSkills.map((skill) => (
            <SkillBadge key={skill.name} {...skill} />
          ))}
        </div>
      )}
      {/* Ready-state empty-prompt: only when we know `hasApiKey === true`.
          `null` (still loading) and `false` (no key) both suppress the
          ready copy so the user never sees a fake-logged-in race
          where the empty state paints before the boot probe resolves
          (#1014 tracer: Stage B). */}
      {visibleEntries.length === 0 && hasApiKey === true && !hasAskQuestions && !suggestedRepliesActive && (
        <div className="sr-only">
          {t("chatView.emptyState")}
        </div>
      )}
      {/* No-key state is NOT surfaced here: the affordance lives in the
          composer's reserved top strip as `ComposerApiKeyChip`, an
          absolutely-positioned chip + overlay popover that keeps both of the
          retired card's destinations (settings / marketplace). */}
      {visibleEntries.length === 0 ? emptyState : null}
      <ResumeInProgressContext.Provider value={reconnecting ? "reconnecting" : Boolean(resumeProgress)}>
        {transcriptEntries}
      </ResumeInProgressContext.Provider>
      {laterMessages && <HistoryPageButton later history={laterMessages} viewport={scrollViewportRef} />}
      <div ref={chatEndRef} />
      </TranscriptLogContext.Provider>
    </div></ScrollArea>
    </>
  );
}
