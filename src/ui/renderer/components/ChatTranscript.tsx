import type React from "react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { ScrollArea } from "../../../components/ui/scroll-area.js";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import type { EarlierMessages } from "../hooks/use-earlier-messages.js";
import { SkillBadge, type SkillBadgeProps } from "./SkillBadge.js";
import { TranscriptLogContext } from "./transcript-log-context.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

export interface ChatTranscriptProps {
  earlierMessages?: EarlierMessages;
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
  /** Shown in place of the transcript on an empty conversation (suggested tasks). */
  emptyState?: React.ReactNode;
}

export function EarlierMessagesButton({ history, viewport }: {
  history: EarlierMessages;
  viewport: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    const root = viewport.current;
    if (!root || history.status !== "ready") return;
    // Respond to upward motion only. Mounting a short conversation must not drain its history.
    let top = root.scrollTop;
    const scroll = () => {
      if (root.scrollTop < top && root.scrollTop <= 48) void history.load();
      top = root.scrollTop;
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && root.scrollTop <= 48) void history.load();
    };
    root.addEventListener("scroll", scroll);
    root.addEventListener("wheel", wheel, { passive: true });
    return () => {
      root.removeEventListener("scroll", scroll);
      root.removeEventListener("wheel", wheel);
    };
  }, [history, viewport]);
  return (
    <div className="flex justify-center">
      <Button type="button" size="sm" variant="ghost" data-testid="load-earlier-messages"
        className="h-auto min-h-8 min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]"
        disabled={history.status === "loading"} onClick={() => void history.load()}>
        {history.status === "loading" && <Loader size={14} />}
        {history.status === "loading" ? t("chatView.loadingEarlier")
          : history.status === "failed" ? t("chatView.earlierFailed") : t("chatView.earlierMessages")}
      </Button>
    </div>
  );
}

/** Scroll behavior belongs to useChatScroll; this component only draws supplied nodes and viewport refs. */
export function ChatTranscript({
  earlierMessages,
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
}: ChatTranscriptProps) {
  const { t } = useTranslation();
  // Hold ARIA log announcements while streaming; announce completion once from a separate status node.
  const wasStreamingRef = useRef(streaming);
  const [completionNotice, setCompletionNotice] = useState("");
  useEffect(() => {
    if (wasStreamingRef.current && !streaming) setCompletionNotice(t("chatView.responseComplete"));
    else if (streaming || earlierMessages?.status === "loading") setCompletionNotice("");
    wasStreamingRef.current = streaming;
  }, [streaming, t, earlierMessages?.status]);
  return (
    <>
    {/* Outside the log on purpose: a live region nested in another live
        region is double-read or swallowed depending on the screen reader. */}
    <div className="sr-only" role="status" data-testid="chat-transcript-status">
      {earlierMessages?.status === "loading" ? t("chatView.loadingEarlier") : completionNotice}
    </div>
    <ScrollArea type="always" className="ave-chat-scroll h-full min-h-0 min-w-0 max-w-full" viewportRef={scrollViewportRef}><div
      className={`min-w-0 overflow-x-clip space-y-4 py-5 ${readingColumnClass}`}
      role="log"
      aria-label={t("chatView.transcriptLabel")}
      aria-busy={streaming}
      data-testid="chat-transcript-log"
    >
      <TranscriptLogContext.Provider value>
      {earlierMessages && <EarlierMessagesButton history={earlierMessages} viewport={scrollViewportRef} />}
      {/* Workflow tools (S1+S2): skill badges + ask-user inline.
          SessionTasksPanel is intentionally NOT here — it sits above the input
          cluster (see below the ScrollArea) so it stays visible regardless of
          chat scroll position. */}
      {loadedSkills.length > 0 && (
        <div className="flex w-full max-w-full flex-wrap gap-2" data-testid="skill-badges-row">
          {loadedSkills.map((s, i) => (
            <SkillBadge key={`${s.name}:${i}`} {...s} />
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
      {transcriptEntries}
      <div ref={chatEndRef} />
      </TranscriptLogContext.Provider>
    </div></ScrollArea>
    </>
  );
}
