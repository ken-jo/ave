import { isReportableTurnFailure } from "../../../shared/error-report.js";
import { ReportProblemButton } from "./ReportProblem.js";
import { Loader } from "../../../components/ui/loader.js";
import { Pin, AlertTriangle, History } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CONFIRM_CLASS, useToggleConfirm } from "../../../components/ui/motion/use-toggle-confirm.js";
import { useEntersLive } from "../../../components/ui/motion/enter-scope.js";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { clampDanglingMarkdownLink } from "../utils/streaming-markdown.js";
import { MARKDOWN_REMARK_PLUGINS } from "../utils/markdown-plugins.js";
import { markdownSectionStarts } from "../utils/markdown-sections.js";
import { LONG_ANSWER_CHARS, useKeptAnswer, type KeptAnswer } from "../hooks/use-kept-answer.js";
import { MARKDOWN_SAFE_COMPONENTS, markdownUrlTransform } from "../utils/markdown-safe.js";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock.js";
import { replaceToolNamesInText } from "../utils/tool-display.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import { usePaneChatNavigation } from "../context/PaneChatNavigationContext.js";
import { GuideShownMark } from "../onboarding/GuideShownMark.js";

type AssistantEntry = Extract<ChatEntry, { kind: "assistant" }>;

/**
 * Trailing "[중단됨]"-style markers that older engine versions appended to the
 * assistant TEXT on abort. New turns carry `entry.interrupted` instead; these
 * literals survive only in already-persisted sessions, so they are stripped at
 * render and replaced by the same badge — one visual language for both eras.
 * Tail-anchored on the exact known catalog values: prose that merely mentions
 * the marker mid-sentence is left alone.
 */
const LEGACY_INTERRUPT_TAIL = /\[(?:Interrupted|중단됨|中断|Interrompu|Interrumpido|Unterbrochen)\]\s*$/;
function splitLegacyInterruptTail(text: string): { text: string; hadMarker: boolean } {
  // Trimming only on a match avoids retrying whitespace runs from every possible offset.
  const marker = LEGACY_INTERRUPT_TAIL.exec(text);
  return marker
    ? { text: text.slice(0, marker.index).trimEnd(), hadMarker: true }
    : { text, hadMarker: false };
}

/** Safe overrides plus a fenced-code header (language + copy). */
const ASSISTANT_MARKDOWN_COMPONENTS = { ...MARKDOWN_SAFE_COMPONENTS, pre: MarkdownCodeBlock };

// A later definition can change a link at the very start of the answer. Preserve references across frames and
// combine consecutive appends to long answers. Replacements, notices, copies and the final answer never wait.
const STREAM_FRAME_MS = 64;

function useAnswerFrame(text: string, streaming: boolean): string {
  const batch = streaming && text.length >= LONG_ANSWER_CHARS;
  const previous = useRef<string | undefined>(undefined);
  const publishedAt = useRef(0);
  const [frame, setFrame] = useState<string>();
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = batch ? text : undefined;
    if (!batch) {
      if (prior !== undefined) setFrame(undefined);
      return;
    }
    const publish = () => {
      publishedAt.current = performance.now();
      setFrame(text);
    };
    const remaining = STREAM_FRAME_MS - (performance.now() - publishedAt.current);
    if (prior === undefined || !text.startsWith(prior) || remaining <= 0) {
      publish();
      return;
    }
    // Keep the same deadline as deltas arrive. Cleanup cancels an older pending suffix before publishing an edit.
    const timer = setTimeout(publish, remaining);
    return () => clearTimeout(timer);
  }, [batch, text]);
  return batch && frame !== undefined && text.startsWith(frame) ? frame : text;
}

function InterruptedBadge({ by }: { by: AssistantEntry["interruptedBy"] }) {
  const { t } = useTranslation();
  return (
    <span
      data-testid="assistant-interrupted-badge"
      data-interrupted-by={by ?? "user"}
      className="min-w-0 truncate rounded-full border border-warning/(--opacity-medium) bg-warning/(--opacity-soft) px-1.5 py-px text-tiny font-medium normal-case tracking-normal text-warning"
    >
      {by === "host-exit" ? t("assistantCard.interruptedByHostExitBadge") : t("assistantCard.interruptedBadge")}
    </span>
  );
}

/** The mark of a stopped answer for the action bar under it. Above the text it would push down what the person reads. */
export function StoppedMark({ entry }: { entry: AssistantEntry }) {
  const stopped = entry.interrupted === true || splitLegacyInterruptTail(entry.text || "").hadMarker;
  return stopped && entry.systemNotice === undefined ? <InterruptedBadge by={entry.interruptedBy} /> : null;
}

function AssistantCardImpl({
  entry,
  isStarred,
  enterId,
  hasActionBar,
}: {
  entry: AssistantEntry;
  isStarred?: boolean;
  /** This entry's place in its transcript; it plays the entry animation only when it arrives live (EnterScope). */
  enterId?: string;
  /** An action bar stands under this card and carries the mark of a stopped answer. */
  hasActionBar?: boolean;
}) {
  const { t } = useTranslation();
  const starConfirm = useToggleConfirm(isStarred === true);
  const enter = useEntersLive(enterId) ? " ave-anim-message-in" : "";
  const paneChatNavigation = usePaneChatNavigation();
  const noticePane = entry.systemNotice === "operation-error" && entry.noticePaneTabId
    ? paneChatNavigation?.resolvePane(entry.noticePaneTabId)
    : undefined;
  // Distinguish host-emitted system notices from model replies.
  const isSystemNotice = entry.systemNotice !== undefined;
  // Style restored system notices as previous-session errors; keep live notices destructive without re-alarming on reload.
  const isRestoredNotice = isSystemNotice && entry.restored === true;
  const systemNoticeLabel =
    entry.systemNotice === "context-error"
      ? t("assistantCard.systemNoticeContextError")
      : entry.systemNotice === "stream-error"
        ? t("assistantCard.systemNoticeStreamError")
        : entry.systemNotice === "operation-error"
          ? t("assistantCard.systemNoticeOperationError")
        : t("assistantCard.systemNotice");
  const title = isSystemNotice
    ? systemNoticeLabel
    : entry.streaming
      ? t("assistantCard.titleStreaming")
      : t("assistantCard.title");
  const legacySplit = useMemo(() => splitLegacyInterruptTail(entry.text || ""), [entry.text]);
  const wasInterrupted = entry.interrupted === true || legacySplit.hadMarker;
  const answer = useMemo(() => answerMarkdown(legacySplit.text, entry.route), [legacySplit.text, entry.route]);
  const markdownText = noticePane
    ? t("assistantCard.conversationOpenInPane", { surface: noticePane.name })
    : answer;
  const body = useRef<HTMLDivElement>(null);
  const frame = useAnswerFrame(markdownText, !!entry.streaming && !isSystemNotice && !wasInterrupted && entry.phase !== "status");
  const kept = useKeptAnswer(frame, !!entry.streaming, body);
  const hasRenderableText = markdownText.trim().length > 0;
  const hasHeaderTitle = title.trim().length > 0;
  const showHeader = isSystemNotice || (wasInterrupted && !hasActionBar) || (entry.streaming && hasHeaderTitle);

  if (entry.streaming && !isSystemNotice && !hasRenderableText) {
    return null;
  }
  return (
    <div
      className={
        isRestoredNotice
          ? `group relative min-w-0 w-full max-w-full overflow-visible rounded-lg border border-border/(--opacity-medium) bg-card p-3 text-body-sm${enter}`
          : isSystemNotice
            ? `group relative min-w-0 w-full max-w-full overflow-visible rounded-lg border border-destructive/(--opacity-medium) bg-card p-3 text-body-sm shadow-e1${enter}`
            : `group relative min-w-0 w-full max-w-full overflow-visible py-1 text-body-sm${enter}`
      }
    >
      {/* Header bar — mirrors WorkBoardPanel's SectionShell header pattern */}
      {showHeader && (
        <div
          className={
            isRestoredNotice
              ? "mb-2 flex items-center gap-1.5 rounded border-b border-border/(--opacity-light) pb-2 text-dense font-semibold uppercase tracking-wider text-muted-foreground"
              : isSystemNotice
                ? "mb-2 flex items-center gap-1.5 rounded border-b border-destructive/(--opacity-light) pb-2 text-dense font-semibold uppercase tracking-wider text-destructive"
                : "mb-2 flex items-center gap-1.5 rounded pb-2 text-dense font-semibold uppercase tracking-wider text-muted-foreground"
          }
        >
          {isRestoredNotice ? (
            <History className="h-3 w-3" />
          ) : isSystemNotice ? (
            <AlertTriangle className="h-3 w-3" />
          ) : null}
          {title}
          {isRestoredNotice ? (
            <span
              data-testid="assistant-restored-notice-badge"
              className="rounded-full border border-border/(--opacity-medium) bg-muted/(--opacity-half) px-1.5 py-px text-tiny font-medium normal-case tracking-normal text-muted-foreground"
            >
              {t("assistantCard.restoredNoticeBadge")}
            </span>
          ) : null}
          {wasInterrupted && !entry.streaming ? <InterruptedBadge by={entry.interruptedBy} /> : null}
          {entry.streaming ? <Loader size={12} /> : null}
          {isStarred ? <Pin className={`h-3 w-3 fill-emphasis text-emphasis ${starConfirm ? CONFIRM_CLASS : ""}`} /> : null}
        </div>
      )}

      <div
        className={`prose prose-sm ave-prose max-h-none max-w-none overflow-y-visible break-words [overflow-wrap:anywhere] ${entry.route === "command" ? "whitespace-pre-wrap" : ""}`}
        ref={body}
        data-testid="assistant-message-body"
      >
        {entry.answerSucceeded && hasRenderableText ? <GuideShownMark key={entry.messageId} milestone="reply" shown /> : null}
        <AnswerMarkdown text={frame} streaming={entry.streaming} components={ASSISTANT_MARKDOWN_COMPONENTS} kept={kept} />
      </div>

      {noticePane ? (
        <div className="mt-2 flex items-center gap-2" data-testid="assistant-notice-pane-action">
          <Button type="button" variant="outline" size="sm" onClick={() => paneChatNavigation?.openPaneChat(noticePane.tabId)}>
            {t("assistantCard.openPaneChat")}
          </Button>
        </div>
      ) : null}
      {isReportableTurnFailure(entry.failureCategory) ? (
        <ReportProblemButton className="mt-2" problem={{ kind: "conversation", code: entry.failureCategory, at: entry.failedAt }} />
      ) : null}
    </div>
  );
}

function answerMarkdown(text: string, route: AssistantEntry["route"]): string {
  const shown = replaceToolNamesInText(detectFromStream(text).cleanedText);
  return route === "command" ? preserveCommandLineBreaks(shown) : shown;
}

function AnswerMarkdown({ text, streaming, components, kept }: {
  text: string; streaming?: boolean; components: Components; kept?: KeptAnswer;
}) {
  const [streamed, setStreamed] = useState(streaming || kept?.taken);
  if (streaming && !streamed) setStreamed(true);
  const shown = streaming ? clampDanglingMarkdownLink(text) : text;
  // An answer opened from history never grows: one parser is the cheapest. One that was streamed keeps its sections.
  const single = !streaming && (!streamed || shown.length < LONG_ANSWER_CHARS);
  const starts = useMemo(() => (single ? [0] : markdownSectionStarts(shown)), [single, shown]);
  const drawn = useRef(kept?.sections);
  const sections = useMemo(() => starts.map((start, index) => {
    const section = shown.slice(start, starts[index + 1]);
    const prior = drawn.current?.[index];
    // The same element again tells React to leave the section alone.
    return prior?.text === section ? prior : { text: section, element: ReactMarkdown({
      remarkPlugins: MARKDOWN_REMARK_PLUGINS, urlTransform: markdownUrlTransform, components, children: section,
    }) };
  }), [starts, shown, components]);
  useLayoutEffect(() => {
    drawn.current = sections;
    if (kept) kept.sections = sections;
  }, [kept, sections]);
  if (sections.length === 1) return sections[0].element;
  // Preserve the newline react-markdown emits between root block elements.
  return sections.map(({ element }, index) => (
    <Fragment key={starts[index]}>
      {index > 0 ? "\n" : null}
      {element}
    </Fragment>
  ));
}

/** An answer as formatted text for a copy, without the controls of its card. */
export function AnswerForCopy({ entry }: { entry: AssistantEntry }) {
  const { text } = splitLegacyInterruptTail(entry.text || "");
  return <AnswerMarkdown text={answerMarkdown(text, entry.route)} streaming={entry.streaming} components={MARKDOWN_SAFE_COMPONENTS} />;
}

function preserveCommandLineBreaks(text: string): string {
  return text.replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
}

export const AssistantCard = memo(AssistantCardImpl);
