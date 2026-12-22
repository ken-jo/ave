import { BLOCK_UNITS } from "../../../shared/transcript-blocks.js";
import { ProgressiveBlocksContext, ProgressiveContent } from "./LargeContentDialog.js";
import { RenderBudget, offscreenControls } from "../state/transcript-range.js";
import { useTranscriptWindow, type WindowOptions } from "../hooks/use-transcript-window.js";
import { transcriptRow } from "../hooks/use-transcript-interactions.js";
import { useTranscriptTurns, type TranscriptTurn } from "../hooks/use-transcript-turns.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import type { AveApi } from "../types.js";
import { ScheduleRunRecordLine } from "./schedule/ScheduleRunRecordLine.js";
import { Loader } from "../../../components/ui/loader.js";
import { childControl, messageTarget, resolveMessage, type TranscriptControl, type TranscriptView, useControlValue, useExpansion } from "../state/transcript-view.js";
import { memo, useCallback, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type React from "react";
import { useTranslation } from "../../../i18n/react.js";
import { chatSurface } from "./chat-surface.js";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_REMARK_PLUGINS } from "../utils/markdown-plugins.js";
import { parseStagedEnvelope } from "../../../shared/staged-origins.js";
import { Button } from "../../../components/ui/button.js";
import { Bot, Brain, ChevronDown, ChevronRight, GitBranch, Pencil, Undo2 } from "lucide-react";
import type { ChatEntry, CheckpointTrigger } from "../../../lib/chat-stream-state.js";
import type { LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { debugLog } from "../../../lib/debug-stream.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import { formatDuration, KOREAN_DURATION_UNITS } from "../../../lib/turn-summary-format.js";
import { highlightText } from "../utils/html-preview.js";
import { trustOriginLabel } from "../utils/trust-origin-label.js";
import { isTurnStartEntry } from "../utils/classify-turn-entries.js";
import { formatHhMm } from "../../../shared/format-time.js";
import { entryRenderRevision } from "../utils/chat-entry-revision.js";
import { TerminalObservationCommands, useTerminalObservation } from "./TerminalObservationContent.js";
import { BrowserToolPageLines, browserPageTrail } from "./BrowserToolPageLine.js";
import { AssistantCard } from "./AssistantCard.js";
import { GuideReplyShownContext } from "../onboarding/GuideShownMark.js";
import { UserMessageEditor } from "./UserMessageEditor.js";
import { ToolGroupCard, toolSandboxModes } from "./ToolGroupCard.js";
import type { ViewModeState } from "./ViewModeBanner.js";
import { WorkGroup } from "./WorkGroup.js";
import { PermissionReviewStatusCard } from "./PermissionReviewStatusCard.js";
import { TurnActionBar } from "./TurnActionBar.js";
import { useNativeContextMenu } from "../hooks/use-native-context-menu.js";
import {
  DEFAULT_PROCESSING_DISPLAY_LEVEL,
  type ProcessingDisplayLevel,
} from "../../../shared/processing-display-level.js";
import { shouldShowAssistantEntry } from "../utils/processing-display-policy.js";
import { fileMentionReferenceLabel, parseFileMentionReferences } from "../../../shared/file-mention-reference.js";
import { fileMentionPreviewTarget, type ChatPreviewTarget } from "../preview/preview-targets.js";
import { EnterScope, useEntersLive } from "../../../components/ui/motion/enter-scope.js";

const copyTextByEntry = new WeakMap<Extract<ChatEntry, { kind: "assistant" }>, string>();

function assistantCopyText(entry: Extract<ChatEntry, { kind: "assistant" }>): string | undefined {
  let text = copyTextByEntry.get(entry);
  if (text === undefined) {
    text = detectFromStream(entry.text || "").cleanedText;
    copyTextByEntry.set(entry, text);
  }
  return text || undefined;
}

type PermissionReviewEntry = Extract<ChatEntry, { kind: "permission_review" }>;

/** Per-turn provider-reported usage summary, keyed by turn-start entry index. Built by the caller (from `turn_summary`
 * entries) and consumed here to feed the WorkGroup step count / duration and the final TurnActionBar cost badge. */
export type TurnSummary = {
  /** Present only when the engine reached a natural `end_turn`. */
  endedByEndTurn?: true;
  turnDurationMs: number;
  toolCount: number;
  cumulativeToolMs: number;
  tokensIn: number;
  freshInputTokens: number;
  tokensOut: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  vendorProvider?: LLMVendor;
  vendorModel?: string;
  usageByModel?: Extract<ChatEntry, { kind: "turn_summary" }>["usageByModel"];
  subscriptionUsage?: Extract<ChatEntry, { kind: "turn_summary" }>["subscriptionUsage"];
};

/** Edit-cluster props: cohesion group co-derived from the transcript in the caller. Presence enables the inline
 * user-message editor + the "edit" hover action. Omit to render the transcript read-only (side-chat / sub-agent). */
interface TranscriptEditProps {
  editBusy: boolean;
  onEditSave: (idx: number, text: string) => void | Promise<void>;
}

/** Search-cluster props: highlight + match-ring state. Omit to render without search highlighting (defaults collapse to no
 * ring, no highlight). */
interface TranscriptSearchProps {
  searchOpen: boolean;
  searchMatches: number[];
  searchMatchSet: Set<number>;
  searchIdx: number;
  searchHighlight: string;
}

/**
 * Action-cluster props: mutating per-entry / per-turn actions (fork, rewind,
 * star, retry, feedback) + checkpoint navigation. Each action renders only when
 * its callback is present (side-chat omits the cluster to opt out of all
 * actions). `isEntryStarred` defaults to `() => null` so the star indicator is
 * inert when the caller does not track starred state.
 */
interface TranscriptActionProps {
  isEntryStarred?: (idx: number) => string | null;
  onFork?: (idx: number) => void | Promise<void>;
  /** Rewind to just before this user message: the conversation from it onward is discarded and its text goes back into the
   * composer, unsent. Distinct from edit (which resends) and fork (which branches into a new session). */
  onReturnHere?: (idx: number) => void | Promise<{ ok: boolean }>;
  onToggleStar?: (idx: number) => void | Promise<void>;
  onRetryEffort?: () => void | Promise<void>;
  onFeedback?: (messageIdx: number, rating: "up" | "down", reason?: string) => void | Promise<void>;
  handleEnterView?: (compactNum: number) => Promise<void> | void;
  handleBranchFrom?: (compactNum: number) => Promise<void> | void;
}

export interface SharedTranscriptProps {
  view: TranscriptView;
  windowing?: WindowOptions;
  entries: ChatEntry[];
  scheduleRunRecords?: readonly ScheduleRunRecord[];
  onOpenRoutine?: (id: string) => void;
  onRunRoutine?: AveApi["triggerRoutineNow"];
  runnableRoutineIds?: ReadonlySet<string>;
  streaming: boolean;
  observeTerminal?: boolean;
  currentSessionId: string;

  // Optional capability clusters suppress features when absent.
  turnSummaryByTurnStart?: Map<number, TurnSummary>;
  edit?: TranscriptEditProps;
  search?: TranscriptSearchProps;
  actions?: TranscriptActionProps;

  /** Checkpoint read-only slice banner state. Suppresses mutating actions on the main path even when the action callbacks are
   * present. Omit (default `null`) for sources that never enter a checkpoint slice. */
  viewMode?: ViewModeState | null;

  /** Final TurnActionBar vendor fallback when a turn_summary has no vendor. */
  activeVendor?: LLMVendor;

  /** False when the active runtime has no API-key billing contract. A validated subscription telemetry segment still renders
   * its token-only badge. */
  showTokenCostBadge?: boolean;

  /** When true, WorkGroup render decisions are traced via debugLog. */
  debugStreamEnabled?: boolean;

  /** Read-only companion surfaces such as the sub-agent side panel need the same WorkGroup / ToolGroup SOT as main chat, but
   * with historical content visible immediately after selecting a row. */
  workGroupsForceOpen?: boolean;

  /** Controls which model work items are visible inside each WorkGroup. */
  processingDisplayLevel?: ProcessingDisplayLevel;
  onPreviewTarget?: (target: ChatPreviewTarget) => void;
  /** Drawn right under the user row with this message id (a memory notice anchored to that message). */
  renderAfterUserMessage?: (messageId: string) => React.ReactNode;
}

// Event handlers can close over a new transcript every frame. Keep capability presence reactive
// and dispatch through the most recently committed callback.
function useTranscriptHandler<Args extends unknown[], Result>(handler: ((...args: Args) => Result) | undefined) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; }, [handler]);
  const dispatch = useCallback((...args: Args) => latest.current?.(...args), []);
  return handler && dispatch;
}

type ToolGroupEntry = Extract<ChatEntry, { kind: "tool_group" }>;

// Immutable display objects provide an exact invalidation signal even when
// two revisions share a compact fingerprint. Weak keys never retain history.
const revisions = new WeakMap<object, number>();
let nextRevision = 0;
function objectRevision(value: object) {
  let revision = revisions.get(value);
  if (revision === undefined) {
    revision = ++nextRevision;
    revisions.set(value, revision);
  }
  return revision;
}

interface TurnTools {
  reviews: Map<ToolGroupEntry, Map<string, PermissionReviewEntry>>;
  attached: Set<PermissionReviewEntry>;
  callCounts: Map<string, number>;
  pageTrail: ReadonlyMap<string, string>;
}

// A later turn can attach a review to an earlier call or navigate a page opened there.
function sameTurnTools(turn: TranscriptTurn, before: TurnTools, after: TurnTools) {
  return before === after || turn.entries.every(entry => {
    if (entry.kind === "permission_review") {
      return before.attached.has(entry) === after.attached.has(entry);
    }
    return entry.kind !== "tool_group" || entry.tools.every(({ toolUseId }) =>
      before.reviews.get(entry)?.get(toolUseId) === after.reviews.get(entry)?.get(toolUseId)
      && before.pageTrail.get(toolUseId) === after.pageTrail.get(toolUseId));
  });
}

interface TurnInputs {
  tools: TurnTools;
  turn: TranscriptTurn;
  last: boolean;
  firstRecord: number;
  summary?: TurnSummary;
  currentMatch?: number;
  matches?: ReadonlySet<number>;
  stars?: ReadonlySet<number>;
}

interface RenderedTurn extends TurnInputs {
  nodes: React.ReactElement[];
  controls: TranscriptControl[];
  nextRecord: number;
}

function sameMembership(turn: TranscriptTurn, a?: ReadonlySet<number>, b?: ReadonlySet<number>) {
  return a === b || turn.entries.every((_, i) => !!a?.has(turn.start + i) === !!b?.has(turn.start + i));
}

// Browser page ownership also depends on the timestamps preceding a tool. Ignore only the
// suffix beyond the last tool or review, where text and reasoning deltas normally land.
function useToolTimeline(entries: ChatEntry[]) {
  const previous = useRef<ChatEntry[]>([]);
  const end = entries.findLastIndex(entry => entry.kind === "tool_group" || entry.kind === "permission_review") + 1;
  if (previous.current.length !== end || previous.current.some((entry, i) => entry !== entries[i])) {
    previous.current = entries.slice(0, end);
  }
  return previous.current;
}

/** Read-only transcript sources omit mutating callbacks; render each action only when its capability is present. */
export const TranscriptRenderer = memo(function TranscriptRenderer({
  view,
  windowing,
  entries,
  scheduleRunRecords,
  onOpenRoutine,
  onRunRoutine,
  runnableRoutineIds,
  streaming,
  observeTerminal = false,
  currentSessionId,
  turnSummaryByTurnStart,
  edit,
  search,
  actions,
  viewMode = null,
  activeVendor,
  showTokenCostBadge = true,
  debugStreamEnabled = false,
  workGroupsForceOpen = false,
  processingDisplayLevel = DEFAULT_PROCESSING_DISPLAY_LEVEL,
  onPreviewTarget: previewTarget,
  renderAfterUserMessage,
}: SharedTranscriptProps): React.ReactElement {
  const { t, locale } = useTranslation();
  const terminalObservation = useTerminalObservation(currentSessionId, observeTerminal, entries.length);
  const openNativeContextMenu = useNativeContextMenu();

  // Cluster fields with explicit inert defaults. These defaults ARE the no-regression contract: forgetting one produces
  // wrong runtime output (footers / actions silently vanish) with no type error.
  const turns = useTranscriptTurns(entries, streaming);
  const records = onOpenRoutine ? scheduleRunRecords : undefined;
  const range = useTranscriptWindow(windowing, turns, currentSessionId,
    [locale, processingDisplayLevel, workGroupsForceOpen, search?.searchHighlight].join("|"), view, records);
  const windowed = !!range;
  const streamedRow = useMemo<{ view: TranscriptView; current?: string } | undefined>(() => window.ave?.env?.transcriptWindow ? { view } : undefined, [view]);
  const detached = useRef<HTMLDivElement>(null);
  const editBusy = edit?.editBusy ?? false;
  const target = useControlValue({ view, key: "editor" }, owner => owner.editing?.target);
  const editor = useMemo(() => target ? resolveMessage(entries, target) : -1, [entries, target]);
  useLayoutEffect(() => {
    const row = entries[editor];
    const draft = view.editing;
    if (!target || !draft || draft.target !== target || viewMode || editBusy) return;
    if (row?.kind !== "user") {
      // Across a gap or a tie, only the original object can resume the draft.
      if (!target.suspended) view.edit({ ...draft, target: { ...target, suspended: true } });
      return;
    }
    const matches = target.matches;
    if (target.suspended || target.reference.deref() !== row
      || (matches && entries.some(other => other !== row && matches(other)))) {
      view.edit({ ...draft, target: messageTarget(entries, row) });
    }
  }, [editor, entries, target, view, viewMode, editBusy]);
  const activeTurn = streaming && entries.length ? turns.at(-1)?.identity : undefined;
  useLayoutEffect(() => {
    if (!streaming || activeTurn) view.settle(activeTurn);
  }, [view, activeTurn, streaming]);
  const handleEdit = useTranscriptHandler(edit && ((index: number) => {
    if (view.editing?.target.suspended) {
      detached.current?.querySelector("textarea")?.focus();
      return;
    }
    const entry = entries[index];
    const turn = turns.find(candidate => candidate.start === index);
    if (turn && entry?.kind === "user") {
      view.edit({ key: turn.identity, text: entry.text, focus: true, target: messageTarget(entries, entry) });
    }
  }));
  const onEditSave = useTranscriptHandler(edit && ((origin: TranscriptView, index: number, text: string) => {
    if (origin !== view || viewMode || view.editMessageId(entries, index, text) === undefined) return;
    void edit.onEditSave(index, text);
  }));

  const searchOpen = search?.searchOpen ?? false;
  const searchMatches = search?.searchMatches;
  const searchMatchSet = search?.searchMatchSet;
  const searchIdx = search?.searchIdx ?? 0;
  const searchHighlight = search?.searchHighlight ?? "";

  const onPreviewTarget = useTranscriptHandler(previewTarget);
  const isEntryStarred = actions?.isEntryStarred;
  const stars = useMemo(() => {
    if (!isEntryStarred) return undefined;
    const starred = new Set<number>();
    entries.forEach((entry, i) => {
      if (entry.kind === "assistant" && isEntryStarred(i)) starred.add(i);
    });
    return starred;
  }, [entries, isEntryStarred]);
  const onFork = useTranscriptHandler(actions?.onFork);
  const onReturnHere = useTranscriptHandler(actions?.onReturnHere);
  const onToggleStar = useTranscriptHandler(actions?.onToggleStar);
  const onRetryEffort = useTranscriptHandler(actions?.onRetryEffort);
  const onFeedback = useTranscriptHandler(actions?.onFeedback);
  const handleEnterView = useTranscriptHandler(actions?.handleEnterView);
  const handleBranchFrom = useTranscriptHandler(actions?.handleBranchFrom);

  const captureMessage = useTranscriptHandler((row: Extract<ChatEntry, { kind: "user" }>) => messageTarget(entries, row));
  // A native menu can outlive the row's position, its session, or the ability to mutate it.
  const selectMessage = useTranscriptHandler((
    origin: TranscriptView, sessionId: string, message: ReturnType<typeof messageTarget>,
    command: "copy" | "edit" | "fork" | "returnHere",
  ) => {
    if (origin !== view || !origin.active || sessionId !== currentSessionId) return;
    const index = resolveMessage(entries, message);
    if (index < 0) return;
    if (command === "copy") return void navigator.clipboard?.writeText(message.original);
    if (viewMode) return;
    if (command === "edit") handleEdit?.(index);
    if (command === "fork") void actions?.onFork?.(index);
    if (command === "returnHere" && !streaming) void actions?.onReturnHere?.(index);
  });

  const toolEntries = useToolTimeline(entries);
  const tools = useMemo(() => {
    const byCall = new Map<string, Map<string, PermissionReviewEntry>>();
    const reviews = new Map<ToolGroupEntry, Map<string, PermissionReviewEntry>>();
    const attached = new Set<PermissionReviewEntry>();
    const callCounts = new Map<string, number>();
    for (const entry of toolEntries) {
      if (entry.kind === "tool_group") {
        for (const { toolUseId } of entry.tools) callCounts.set(toolUseId, (callCounts.get(toolUseId) ?? 0) + 1);
      }
      if (entry.kind !== "permission_review") continue;
      const groups = byCall.get(entry.toolUseId) ?? new Map<string, PermissionReviewEntry>();
      groups.set(entry.groupId, entry);
      byCall.set(entry.toolUseId, groups);
    }
    for (const group of toolEntries) {
      if (group.kind !== "tool_group") continue;
      for (const { toolUseId, sourceGroupId } of group.tools) {
        const candidates = byCall.get(toolUseId);
        if (!candidates) continue;
        // A replay without a verified source needs a unique call across all turns.
        const address = sourceGroupId ?? (group.groupIds.length > 1 ? undefined : group.groupId);
        const exact = address ? candidates.get(address) : undefined;
        const review = exact ?? (callCounts.get(toolUseId) === 1 ? candidates.get("") : undefined);
        if (!review) continue;
        attached.add(review);
        const calls = reviews.get(group) ?? new Map<string, PermissionReviewEntry>();
        calls.set(toolUseId, review);
        reviews.set(group, calls);
      }
    }
    return { reviews, attached, callCounts, pageTrail: browserPageTrail(toolEntries, performance.timeOrigin) };
  }, [toolEntries]);
  const sandboxModesByToolUseId = useMemo(() => toolSandboxModes(terminalObservation.commands), [terminalObservation.commands]);

  const hasSteering = entries.some(entry => entry.kind === "user" && entry.steering);
  const renderTurn = useCallback((inputs: TurnInputs): RenderedTurn => {
  const { reviews, attached, callCounts, pageTrail } = inputs.tools;
  const { turn, last, firstRecord, summary, currentMatch, matches, stars } = inputs;
  const reveal = windowed ? currentMatch : undefined;
  const { start, entries: activeEntries, classes: entryClassMap } = turn;
  const end = start + activeEntries.length;
  const lastTurnStartIdx = last && isTurnStartEntry(activeEntries[0]) ? start : -1;
  const lastAssistantIdx = start + activeEntries.findLastIndex(entry => entry.kind === "assistant");
  const latestPrompt = activeEntries[0];
  const identity = turn.identity;
  const controls: TranscriptControl[] = [];
  const prompt = latestPrompt?.kind === "user" ? latestPrompt.text
    : latestPrompt?.kind === "imported_trigger" ? latestPrompt.prompt : undefined;
  const control = (index: number, role: string, entry?: ChatEntry) => {
    const row = childControl(view, identity, role, index - start, entry, prompt);
    if (role === "work" || role === "reasoning" || role === "tools" || role === "active-start") controls.push(row);
    return row;
  };
  const latestPromptIsSteering = latestPrompt?.kind === "user" && latestPrompt.steering === true;

  // A verdict stays standalone until its call can be identified.
  const rendersOnToolRow = (candidate: PermissionReviewEntry): boolean =>
    attached.has(candidate);

  // Cached turns contribute siblings to one list. A schedule line can cross a turn boundary
  // and a filtered group can disappear without reparenting any surviving row.
  const rendered: React.ReactElement[] = [];
  const pushTerminalCommands = (groups: ChatEntry[], key: string): void => {
    const toolIds = new Set(groups.flatMap((entry) => entry.kind === "tool_group" ? entry.tools.flatMap((tool) => tool.toolUseId ? [tool.toolUseId] : []) : []));
    const commands = terminalObservation.commands.filter((command) => toolIds.has(command.toolUseId));
    if (commands.length > 0) rendered.push(<TerminalObservationCommands key={key} observation={terminalObservation} commands={commands} />);
  };
  // Pages the agent opened stay reachable below the turn's work, which folds away when the turn ends.
  const pushBrowserPages = (groups: ChatEntry[], key: string): void => {
    if (groups.some((entry) => entry.kind === "tool_group")) rendered.push(<BrowserToolPageLines key={key} groups={groups} sessionId={currentSessionId} trail={pageTrail} />);
  };
  // Reasoning, permission-review and tool-group rows draw the same whether the entry is the live tail of a turn or an
  // unclassified straggler.
  const pushSideEntry = (
    entry: (typeof activeEntries)[number],
    idx: number,
    ringCls: string,
  ): boolean => {
    if (entry.kind === "reasoning") {
      const reasoning = control(idx, "reasoning", entry);
      if (processingDisplayLevel !== "tools" || reveal === idx) {
        rendered.push(
          <div
            key={idx}
            data-chat-entry-index={idx}
            className={`min-w-0 w-full max-w-full rounded-md${ringCls ? ` ${ringCls}` : ""}`}
          >
            <ReasoningCard control={reasoning} reveal={reveal === idx} entry={entry} enterId={`entry:${idx}`} />
          </div>,
        );
      }
      return true;
    }
    if (entry.kind === "permission_review") {
      if (!rendersOnToolRow(entry)) {
        rendered.push(<PermissionReviewStatusCard key={JSON.stringify(["review", entry.groupId, entry.toolUseId])} rowKey={control(idx, "review", entry).key} entry={entry} />);
      }
      return true;
    }
    if (entry.kind === "tool_group") {
      rendered.push(
        <ToolGroupCard
          key={entry.groupId}
          control={control(idx, "tools", entry)}
          reveal={reveal === idx}
          entryIndex={windowed ? idx : undefined}
          group={entry}
          sessionId={currentSessionId}
          permissionReviews={reviews.get(entry)}
          sandboxModes={sandboxModesByToolUseId}
        />,
      );
      pushTerminalCommands([entry], `terminal-${entry.groupId}`);
      pushBrowserPages([entry], `pages-${entry.groupId}`);
      return true;
    }
    return false;
  };
  let i = start;
  let nextRecord = firstRecord;
  const pushScheduleRecordsThrough = (before: number) => {
    if (!onOpenRoutine || !scheduleRunRecords) return;
    while (nextRecord < scheduleRunRecords.length) {
      const record = scheduleRunRecords[nextRecord];
      if (!record || record.recordedAt >= before) break;
      nextRecord++;
      const onRun = onRunRoutine && runnableRoutineIds?.has(record.run.routineId)
        ? (id: string) => onRunRoutine(id, currentSessionId)
        : undefined;
      const schedule = { view, key: JSON.stringify(["schedule", record.id, record.run.routineId, record.run.firedAt, record.recordedAt]) };
      controls.push(schedule);
      rendered.push(<ScheduleRunRecordLine key={record.id} control={schedule}
        record={record} onOpen={onOpenRoutine} onRun={onRun} />);
    }
  };
  while (i < end) {
    const entry = activeEntries[i - start];
    if (!entry) { i++; continue; }
    if ((entry.kind === "user" || entry.kind === "assistant") && entry.createdAt !== undefined) {
      pushScheduleRecordsThrough(entry.createdAt);
    }
    // Capture idx by value — closures in this loop must not close over mutable `i`
    const idx = i;

    const ringClassFor = (entryIdx: number) => {
      const isMatch = matches?.has(entryIdx) ?? false;
      const isCurrentMatch = currentMatch === entryIdx;
      // A match is a primary tint laid over the entry's own ground (a background-image layer, so a bubble keeps its fill),
      // stronger on the current match; never a drawn ring.
      return isCurrentMatch
        ? "bg-linear-to-b from-primary/(--opacity-light) to-primary/(--opacity-light)"
        : isMatch ? "bg-linear-to-b from-primary/(--opacity-subtle) to-primary/(--opacity-subtle)" : "";
    };
    const ringCls = ringClassFor(idx);

    if (entry.kind === "user") {
      // Add turn spacing only after completed answers; the important utility must override the parent sibling-spacing selector.
      const userGapCls = turn.followsAnswer ? "!mt-4" : "";
      // A sub-agent report enters the parent transcript as a user-role message
      // because that is how the model receives it — but it is not the user's
      // text and must not read as such. It gets its own left-aligned box with
      // the reporting child named, and none of the edit/fork/pin affordances
      // that only make sense on something the user wrote.
      // A restored host row of a failed turn: the model was sent it but never answered.
      const failedTurnMark = entry.failedTurn ? (
        <span
          data-testid="failed-turn-mark"
          title={t("chatView.failedTurnTitle")}
          className="mb-1 ml-1 inline-flex items-center rounded bg-destructive/(--opacity-subtle) px-1.5 py-0.5 text-micro text-destructive/(--opacity-near)"
        >
          {t("chatView.failedTurnMark")}
        </span>
      ) : null;
      if (entry.injectHint === "sub-agent") {
        rendered.push(
          <div
            key={turn.messageKey}
            data-chat-entry-index={idx}
            ref={transcriptRow({ view, key: identity, prompt: entry.text })}
            data-transcript-row={identity}
            data-testid="subagent-report-entry"
            className={`mr-auto w-fit min-w-0 max-w-[85%] ${userGapCls}`}
          >
            <div
              data-testid="subagent-report-bubble"
              className={`min-w-0 overflow-hidden rounded-lg bg-muted/(--opacity-subtle) px-3.5 py-2.5 text-body-sm text-foreground shadow-(--depth-plane) ${ringCls}`}
            >
              <div
                data-testid="subagent-report-label"
                className="mb-1 inline-flex items-center gap-1 rounded bg-muted/(--opacity-medium) px-1.5 py-0.5 text-micro tracking-(--type-tracking-wide) text-muted-foreground"
                title={t("chatView.subAgentReportTitle")}
              >
                <Bot className="h-3 w-3 text-primary" />
                {entry.subAgentTitle
                  ? t("chatView.subAgentReportLabelNamed", { title: entry.subAgentTitle })
                  : t("chatView.subAgentReportLabel")}
              </div>
              {failedTurnMark}
              <div className="cursor-text select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {entry.text.length > BLOCK_UNITS && window.ave?.env?.transcriptWindow
                  ? <ProgressiveContent source={entry} text={entry.text} />
                  : searchHighlight ? highlightText(entry.text, searchHighlight) : entry.text}
              </div>
            </div>
          </div>,
        );
      } else if (editor === idx && onEditSave && view.editing) {
        const draftKey = view.editing.key;
        rendered.push(
          <div key={`editor-${draftKey}`} className={userGapCls} data-transcript-row={draftKey}>
            <UserMessageEditor
              control={{ view, key: draftKey }}
              initialText={entry.text}
              busy={editBusy}
              onCancel={() => view.edit()}
              onSave={(next) => onEditSave(view, idx, next)}
            />
          </div>
        );
      } else {
        // Hover actions render only when their callbacks are present. Main passes them (identical to pre-extraction); read-only
        // sources omit the edit/action clusters, so no dangling handlers are wired.
        const showHoverActions =
          !viewMode && (!!handleEdit || !!onFork || !!onReturnHere);
        // The send time is persisted on the message, so it is shown as recorded or not at all — a card with no recorded time must
        // not invent one.
        const deliveryKey = entry.steering ? "chatView.steered"
          : entry.injectHint === "interrupt" ? "chatView.sentNow"
          : entry.injectHint === "queue" || entry.origin === "queue-auto" ? "chatView.sentAfterResponse" : undefined;
        const origin = !entry.origin?.startsWith("queue-") ? entry.origin : undefined;
        const sentAtLabel = formatHhMm(entry.createdAt, locale);
        rendered.push(
          <div
            key={turn.messageKey}
            data-chat-entry-index={idx}
            ref={transcriptRow({ view, key: identity, prompt: entry.text })}
            data-transcript-row={identity}
            className={`group relative ml-auto w-fit min-w-0 max-w-[75%] ${userGapCls}`}
            onContextMenu={(event) => {
              const message = captureMessage?.(entry);
              if (!message) return;
              openNativeContextMenu(event, "message", {
                "message.copy": () => selectMessage?.(view, currentSessionId, message, "copy"),
                ...(!viewMode && handleEdit
                  ? { "message.edit": () => selectMessage?.(view, currentSessionId, message, "edit") }
                  : {}),
                ...(!viewMode && onFork
                  ? { "message.fork": () => selectMessage?.(view, currentSessionId, message, "fork") }
                  : {}),
                ...(!viewMode && onReturnHere && !streaming
                  ? { "message.returnHere": () => selectMessage?.(view, currentSessionId, message, "returnHere") }
                  : {}),
              });
            }}
          >
            <div
              data-testid="user-message-bubble"
              className={`min-w-0 overflow-hidden rounded-lg bg-message-user px-3.5 py-2.5 text-body-sm text-message-user-foreground shadow-(--depth-plane) ${ringCls}`}
            >
              {/* Sender is implicit. Metadata stays above the selectable body. */}
              {deliveryKey || origin ? (
                <div
                  data-testid={deliveryKey ? "user-message-delivery-badge" : "user-message-origin-badge"}
                  className="mb-1 inline-flex items-center rounded bg-message-user-muted/(--opacity-subtle) px-1.5 py-0.5 text-micro text-message-user-foreground"
                >
                  {deliveryKey ? t(deliveryKey) : trustOriginLabel(origin)}
                </div>
              ) : null}
              {failedTurnMark}
              <div className="cursor-text select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {entry.text.length > BLOCK_UNITS && window.ave?.env?.transcriptWindow
                  ? <ProgressiveContent source={entry} text={entry.text}
                    renderSlice={onPreviewTarget && ((start, end, match) =>
                      renderUserMessageText(entry.text, "", onPreviewTarget, start, end, match))} />
                  : renderUserMessageText(entry.text, searchHighlight, onPreviewTarget)}
              </div>
            </div>
            {/* Keep a fixed footer slot outside the bubble. The send time holds
                the row open, so revealing the controls changes only opacity and
                transform, never message or transcript height. The time is the
                last child of this `justify-end` row so it stays pinned to the
                trailing edge; the controls occupy the leading side and slide in
                beside it. */}
            {(showHoverActions || sentAtLabel) && (
              <div className="mt-1 flex h-7 items-center justify-end gap-1">
                {showHoverActions ? (
                  <div
                    data-testid="user-message-actions"
                    className="flex translate-x-1 gap-1 opacity-0 pointer-events-none transition-[opacity,transform] duration-(--motion-fast) ease-enter group-hover:translate-x-0 group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:translate-x-0 group-focus-within:opacity-100 group-focus-within:pointer-events-auto motion-reduce:transition-none motion-reduce:transform-none"
                  >
                    {handleEdit ? (
                      <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring" title={t("chatView.editButtonTitle")} onClick={() => handleEdit(idx)}>
                        <Pencil className="h-3 w-3" />
                      </Button>
                    ) : null}
                    {onFork ? (
                      <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring" title={t("chatView.forkButtonTitle")} onClick={() => void onFork(idx)}>
                        <GitBranch className="h-3 w-3" />
                      </Button>
                    ) : null}
                    {/* Rewinding drops the turns after this message, so it is
                        offered only when no turn is producing more of them. */}
                    {onReturnHere ? (
                      <Button type="button" variant="ghost" size="icon-xs" disabled={streaming} aria-haspopup="dialog" className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring" title={t("chatView.returnHereButtonTitle")} onClick={() => void onReturnHere(idx)}>
                        <Undo2 className="h-3 w-3" />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {sentAtLabel ? (
                  <span data-testid="user-message-time" className="shrink-0 px-1 text-micro text-muted-foreground">
                    {sentAtLabel}
                  </span>
                ) : null}
              </div>
            )}
          </div>
        );
      }
      if (renderAfterUserMessage && entry.messageId) {
        const after = renderAfterUserMessage(entry.messageId);
        if (after) rendered.push(<div key={`after-${idx}`} className="min-w-0">{after}</div>);
      }
      // Only the active turn's start can need the placeholder, so only it pays for the scan (a scan per user message made long
      // sessions quadratic).
      const needsActiveStart =
        streaming &&
        idx === lastTurnStartIdx &&
        !activeEntries.some(
          (nextEntry, nextIdx) =>
            nextIdx > 0 &&
            (nextEntry.kind === "assistant" ||
              nextEntry.kind === "reasoning" ||
              nextEntry.kind === "tool_group" ||
              nextEntry.kind === "permission_review"),
        );
      if (needsActiveStart) {
        rendered.push(
          <WorkGroup
            key={`wg-${currentSessionId}:${idx}:active-start`}
            control={control(idx, "active-start")}
            stepCount={0}
            streaming
            revision={`${currentSessionId}:${idx}:active-start`}
          >
            {null}
          </WorkGroup>,
        );
      }
      i++;
      continue;
    }

    if (entry.kind === "ask_user_answer") {
      rendered.push(<AskUserAnswerBubble key={idx} rowKey={control(idx, "answer", entry).key} entry={entry} />);
      i++;
      continue;
    }

    if (entry.kind === "system") {
      rendered.push(
        <div
          key={idx}
          data-transcript-row={control(idx, "system").key}
          data-testid="system-entry"
          className="mx-auto text-center text-micro text-muted-foreground py-1 px-3 rounded-full bg-muted/(--opacity-medium) border border-border/(--opacity-medium)"
        >
          {entry.text.length > BLOCK_UNITS && window.ave?.env?.transcriptWindow ? <ProgressiveContent source={entry} text={entry.text} /> : entry.text}
        </div>,
      );
      i++;
      continue;
    }

    // turn_summary entry — 데이터 carrier 로 history 에 남기되 standalone 렌더링 안 함. 같은 turn 의 final AssistantCard / WorkGroup 이
    // turnSummaryByTurnStart 에서 lookup 해 inline 으로 표시한다.
    if (entry.kind === "turn_summary" || entry.kind === "context_usage") {
      i++;
      continue;
    }

    // Keep the checkpoint label, available navigation and summary in one history unit.
    if (entry.kind === "checkpoint") {
      rendered.push(
        <CheckpointDivider
          key={`cp-${idx}`}
          rowKey={control(idx, "checkpoint", entry).key}
          trigger={entry.trigger}
          messageCount={entry.removedMessages}
          summaryCounts={entry.summaryCounts}
          compactNum={entry.compactNum}
          compactStatus={entry.compactStatus}
          truncatedDir={entry.truncatedDir}
          summary={entry.summary}
          {...(handleEnterView ? { onEnterView: handleEnterView } : {})}
          {...(handleBranchFrom ? { onBranchFrom: handleBranchFrom } : {})}
        />,
      );
      i++;
      continue;
    }

    if (entry.kind === "session_resume") {
      rendered.push(
        <SessionResumeDivider
          key={`sr-${idx}`}
          rowKey={control(idx, "resume").key}
          preambleChars={entry.preambleChars}
        />,
      );
      i++;
      continue;
    }

    if (entry.kind === "imported_trigger") {
      rendered.push(
        <ImportedTriggerCard
          key={`trigger:${entry.sessionId}`}
          rowKey={identity}
          entry={entry}
        />,
      );
      i++;
      continue;
    }

    if (entryClassMap.get(i - start) === "intermediate") {
      const groupStart = i;
      const groupTurnStart = start;
      // Spinner is shown only while this WorkGroup belongs to the currently active turn
      const groupIsActiveTurn = groupTurnStart === lastTurnStartIdx && streaming;
      if (debugStreamEnabled && groupIsActiveTurn) {
        debugLog("ChatView", "WorkGroup:render-decision", {
          groupStart,
          groupTurnStart,
          lastTurnStartIdx,
          globalStreaming: streaming,
          groupIsActiveTurn,
        });
      }
      const groupEntries: { idx: number; node: React.ReactNode }[] = [];
      const groupRevisions: string[] = latestPrompt && isTurnStartEntry(latestPrompt)
        ? [`prompt:${objectRevision(latestPrompt)}`] : [];
      let groupHasPermissionReview = false;
      let progressLabel: string | undefined;

      while (i < end) {
        const e = activeEntries[i - start];
        if (!e) { i++; continue; }
        const cls = entryClassMap.get(i - start);
        if (cls === "final") break;
        if (e.kind === "reasoning") {
          if (cls === "intermediate") {
            groupRevisions.push(`reasoning:${objectRevision(e)}`);
            // The active WorkGroup header is the one live thinking status. Keep its underlying reasoning in the group, but reveal the
            // card only after the turn settles so the transcript does not repeat it.
            const reasoning = control(i, "reasoning", e);
            if (!groupIsActiveTurn && (processingDisplayLevel !== "tools" || reveal === i)) {
              groupEntries.push({ idx: i, node: <ReasoningCard key={i} control={reasoning} reveal={reveal === i} entry={e} enterId={`entry:${i}`} /> });
            }
          } else {
            break;
          }
        } else if (e.kind === "permission_review") {
          if (cls === "intermediate") {
            if (
              e.status === "reviewing" ||
              e.status === "auto_approved"
            ) {
              groupHasPermissionReview = true;
            }
            groupRevisions.push(`review:${objectRevision(e)}:${attached.has(e)}`);
            if (!rendersOnToolRow(e)) {
              groupEntries.push({
                idx: i,
                node: <PermissionReviewStatusCard key={JSON.stringify(["review", e.groupId, e.toolUseId])} entry={e} />,
              });
            }
          } else {
            break;
          }
        } else if (e.kind === "tool_group") {
          if (cls === "intermediate") {
            groupRevisions.push(entryRenderRevision({ entry: e, idx: i, searchHighlight, starred: false }));
            // A review may arrive in a different turn, outside this group's own entries.
            for (const tool of e.tools) {
              if (tool.input) groupRevisions.push(`input:${objectRevision(tool.input)}`);
              const review = reviews.get(e)?.get(tool.toolUseId);
              if (review) groupRevisions.push(`review:${objectRevision(review)}`);
            }
            // Commands are observed after their rows exist: a chip that arrives later must re-render the settled group.
            groupRevisions.push(`sandbox:${e.tools.map((tool) => sandboxModesByToolUseId.get(tool.toolUseId) ?? "").join(",")}`);
            groupEntries.push({
              idx: i,
              node: (
                <ToolGroupCard
                  key={e.groupId}
                  control={control(i, "tools", e)}
                  reveal={reveal === i}
                  group={e}
                  sessionId={currentSessionId}
                  permissionReviews={reviews.get(e)}
                  sandboxModes={sandboxModesByToolUseId}
                />
              ),
            });
          } else {
            break;
          }
        } else if (e.kind === "assistant") {
          if (cls === "intermediate") {
            const starred = !!stars?.has(i);
            groupRevisions.push(entryRenderRevision({ entry: e, idx: i, searchHighlight, starred }));
            if (e.phase === "status" && groupIsActiveTurn) {
              progressLabel = e.text;
            } else if (reveal === i || shouldShowAssistantEntry(e, cls, processingDisplayLevel)) {
              groupEntries.push({
                idx: i,
                node: (
                  <AssistantCard
                    key={i}
                    entry={e}
                    isStarred={starred}
                    isFinal={false}
                    enterId={`entry:${i}`}
                    streamedRow={streamedRow}
                  />
                ),
              });
            }
          } else {
            break;
          }
        } else if (e.kind === "ask_user_answer") {
          if (isTurnStartEntry(activeEntries[0])) {
            groupRevisions.push(entryRenderRevision({ entry: e, idx: i, searchHighlight, starred: false }));
            groupEntries.push({
              idx: i,
              node: <AskUserAnswerBubble key={`ask-${i}`} entry={e} />,
            });
          } else {
            break;
          }
        } else {
          break;
        }
        i++;
      }

      // A filtered completed turn can have no visible intermediate rows. Do not leave a collapsed, empty work group behind; an
      // active turn still needs its single progress header even before a visible row arrives.
      const work = control(groupStart, "work");
      if (groupEntries.length > 0 || groupIsActiveTurn) {
        // Prefer the turn_summary's authoritative `toolCount` over
        // groupEntries.length — the latter includes reasoning /
        // assistant bubbles / ask_user_answer and would diverge from the actual
        // tool-call count.
        // Without an authoritative host summary, count exactly the rows that
        // this group renders. In particular, a permission review attached to a
        // tool row must not be counted once here and again inside that tool.
        const fallbackStepCount = groupEntries.length;
        const turnEntries = activeEntries.slice(1);
        const transcriptSummary = turnEntries.find(
          (candidate): candidate is Extract<ChatEntry, { kind: "turn_summary" }> =>
            candidate.kind === "turn_summary",
        );
        // The map is the normal main/side surface path. Falling back to the carried entry keeps direct read-only transcript
        // consumers from mistaking an incomplete summary for a completed turn.
        const groupSummary = summary ?? transcriptSummary;
        // A summary carries usage totals, but an error/interrupt can still settle the renderer after it. Do not turn that terminal
        // state into a successful-looking completion label.
        const hasTerminalFailure = turnEntries.some(
          (candidate) =>
            candidate.kind === "assistant" &&
            (
              candidate.terminalError === true ||
              candidate.systemNotice !== undefined ||
              candidate.interrupted === true
            ),
        );
        const hasCleanFinalResponse = turnEntries.some(
          (candidate, offset) => {
            return (
              candidate.kind === "assistant" &&
              entryClassMap.get(1 + offset) === "final" &&
              candidate.terminalError !== true &&
              candidate.systemNotice === undefined &&
              candidate.interrupted !== true
            );
          },
        );
        const groupHasCurrentSearchMatch =
          currentMatch !== undefined && groupEntries.some((groupEntry) => groupEntry.idx === currentMatch);
        const groupSearchRevision = groupEntries
          .map((groupEntry) => `${groupEntry.idx}:${ringClassFor(groupEntry.idx)}`)
          .join("|");
        rendered.push(
          <WorkGroup
            key={`wg-${currentSessionId}:${groupStart}`}
            control={work}
            stepCount={groupSummary?.toolCount ?? fallbackStepCount}
            streaming={groupIsActiveTurn}
            turnDurationMs={groupSummary?.turnDurationMs}
            completed={!hasTerminalFailure && (
              groupSummary !== undefined
                ? groupSummary.endedByEndTurn === true
                : hasCleanFinalResponse
            )}
            progressLabel={groupIsActiveTurn ? progressLabel : undefined}
            revision={[currentSessionId, processingDisplayLevel, groupSearchRevision, ...groupRevisions].join("||")}
            forceOpen={workGroupsForceOpen || groupHasPermissionReview || groupHasCurrentSearchMatch}
          >
            {groupEntries.map((ge) => (
              <div
                key={ge.idx}
                data-chat-entry-index={ge.idx}
                data-transcript-row={control(ge.idx, "step", activeEntries[ge.idx - start]).key}
                className={ringClassFor(ge.idx) || undefined}
              >
                {ge.node}
              </div>
            ))}
          </WorkGroup>
        );
      }
      pushTerminalCommands(activeEntries.slice(groupStart - start, i - start), `terminal-${groupStart}`);
      pushBrowserPages(activeEntries.slice(groupStart - start, i - start), `pages-${groupStart}`);
      continue;
    }

    if (entryClassMap.get(i - start) === "live") {
      if (!pushSideEntry(entry, idx, ringCls) && entry.kind === "assistant") {
        // Before assistant_round closes, streamed text has no trustworthy
        // work/final signal. Filtered modes withhold that ambiguous text and
        // reveal it as soon as the round is stamped `final`; guessing here
        // would leak intermediate narration in the modes meant to hide it.
        if (reveal === idx || shouldShowAssistantEntry(entry, "live", processingDisplayLevel)) {
          rendered.push(
            <div key={JSON.stringify([turn.messageKey, "answer", idx - start])} data-chat-entry-index={idx} data-transcript-row={control(idx, "answer", entry).key} className={`min-w-0 w-full max-w-full overflow-x-hidden rounded-lg${ringCls ? ` ${ringCls}` : ""}`}>
              <AssistantCard
                entry={entry}
                isStarred={!!stars?.has(idx)}
                isFinal={true}
                enterId={`entry:${idx}`}
                streamedRow={streamedRow}
              />
            </div>
          );
        }
      }
      i++;
      continue;
    }

    if (entryClassMap.get(i - start) === "final" && entry.kind === "assistant") {
      const turnStartIdx = start;
      const summaryVendor = summary?.vendorProvider;
      const hasSubscriptionUsage = (summary?.subscriptionUsage?.length ?? 0) > 0;
      // Retry replays the latest segment from the host. A historical answer cannot target its own prompt.
      const canMutate = !viewMode && !(streaming && turnStartIdx === lastTurnStartIdx);
      const canRetry = !streaming && (!hasSteering || (i === lastAssistantIdx && turnStartIdx === lastTurnStartIdx
        && !(latestPromptIsSteering && entry.interrupted) && !entry.terminalError && !entry.systemNotice && !!entry.text.trim()));
      const barActions =
        canMutate
          ? {
              ...(onRetryEffort && canRetry ? { onRetry: () => void onRetryEffort() } : {}),
              ...(onFork ? { onFork: () => void onFork(idx) } : {}),
              ...(onToggleStar ? { onToggleStar: () => void onToggleStar(idx) } : {}),
            }
          : {};
      rendered.push(
          <div key={JSON.stringify([turn.messageKey, "answer", idx - start])} data-chat-entry-index={idx} data-transcript-row={control(idx, "answer", entry).key} className={`${ringCls} min-w-0 w-full max-w-full overflow-x-hidden rounded-lg`}>
          <AssistantCard
            entry={entry}
            isStarred={!!stars?.has(idx)}
            isFinal={true}
            enterId={`entry:${idx}`}
            streamedRow={streamedRow}
          />
          {/* Suppress mutating TurnActionBar actions in view-mode / when the
              source omits the action callbacks. */}
          <TurnActionBar
            timestamp={entry.createdAt}
            turnSummary={showTokenCostBadge || hasSubscriptionUsage ? summary : undefined}
            vendor={hasSubscriptionUsage ? undefined : summaryVendor ?? activeVendor}
            isStarred={!!stars?.has(idx)}
            copyText={assistantCopyText(entry)}
            actions={barActions}
            onFeedback={canMutate && onFeedback ? (rating, reason) => void onFeedback(idx, rating, reason) : undefined}
          />
        </div>
      );
      i++;
      continue;
    }

    pushSideEntry(entry, idx, ringCls);
    i++;
  }
  if (last) {
    const refusedCommands = terminalObservation.commands.filter((command) =>
      command.route?.kind === "not-run" && !callCounts.has(command.toolUseId));
    if (refusedCommands.length > 0 || terminalObservation.error) {
      rendered.push(<TerminalObservationCommands key="unattached-terminal-observation" observation={terminalObservation} commands={refusedCommands} />);
    }
  }
  if (last) pushScheduleRecordsThrough(Infinity);
  return { ...inputs, nodes: rendered, controls, nextRecord };
  }, [
    hasSteering,
    windowed,
    streamedRow,
    view,
    editor,
    t,
    activeVendor,
    currentSessionId,
    locale,
    debugStreamEnabled,
    editBusy,
    handleBranchFrom,
    handleEnterView,
    onEditSave,
    onFeedback,
    onFork,
    onRetryEffort,
    onReturnHere,
    onToggleStar,
    onPreviewTarget,
    onOpenRoutine,
    onRunRoutine,
    runnableRoutineIds,
    scheduleRunRecords,
    openNativeContextMenu,
    selectMessage,
    captureMessage,
    renderAfterUserMessage,
    searchHighlight,
    handleEdit,
    showTokenCostBadge,
    streaming,
    viewMode,
    workGroupsForceOpen,
    processingDisplayLevel,
    terminalObservation,
    sandboxModesByToolUseId,
  ]);

  // The turn object covers the immutable entries, their absolute positions, classification and
  // preceding answer. The render callback covers shared props. Compare the remaining per-turn
  // inputs below, including the incoming schedule cursor, and replay the original flat siblings.
  const cache = useMemo(() => new WeakMap<TranscriptTurn, RenderedTurn>(), [renderTurn]);
  const budget = useMemo(() => windowed ? new RenderBudget(cache) : undefined, [cache, windowed]);
  useLayoutEffect(() => budget?.attach(view.document), [budget, view]);
  const selected = range?.reveal ?? (searchOpen ? searchMatches?.[searchIdx] : undefined);
  let firstRecord = range?.firstRecord ?? 0;
  const retained: TranscriptControl[][] | undefined = view.retainedCount ? [] : undefined;
  const rendered: React.ReactElement[] = [];
  const first = range?.first ?? 0;
  const end = range?.end ?? turns.length;
  for (let index = first; index < end; index++) {
    const turn = turns[index];
    const last = index === turns.length - 1;
    const summary = turnSummaryByTurnStart?.get(turn.start);
    const currentMatch = selected !== undefined && selected >= turn.start && selected < turn.start + turn.entries.length
      ? selected : undefined;
    let result = cache.get(turn);
    if (!result || result.last !== last || result.summary !== summary || result.firstRecord !== firstRecord
      || (last ? result.tools !== tools : !sameTurnTools(turn, result.tools, tools))
      || result.currentMatch !== currentMatch || !sameMembership(turn, result.matches, searchMatchSet)
      || !sameMembership(turn, result.stars, stars)) {
      result = renderTurn({ turn, tools, last, summary, firstRecord, currentMatch, matches: searchMatchSet, stars });
      cache.set(turn, result);
    }
    firstRecord = result.nextRecord;
    if (result.controls.length) retained?.push(result.controls);
    if (range) {
      rendered.push(<span hidden aria-hidden="true" key={`position:${turn.start}`} data-window-turn={index} />);
      budget?.retain(turn, result.nodes.length);
    }
    for (const node of result.nodes) rendered.push(node);
  }

  useLayoutEffect(() => {
    if (retained && !windowed) view.retain(retained);
  });
  // Only a timeline change can retire offscreen rows. Scrolling between
  // unchanged turns must not rebuild their controls or clear their state.
  const retainTimeline = useEffectEvent((owner: TranscriptView, timeline: TranscriptTurn[], schedules: typeof records) => {
    if (retained) owner.retain(offscreenControls(retained, owner, timeline, first, end, schedules));
  });
  useLayoutEffect(() => {
    if (windowed) retainTimeline(view, turns, records);
  }, [view, windowed, turns, records]);
  if (range) {
    rendered.unshift(<div key="window-start" data-window-start="" aria-hidden="true" style={{ height: range.before, margin: 0 }} />);
    rendered.push(<div key="window-end" aria-hidden="true" data-window-end="" style={{ height: range.after, margin: 0 }} />);
  }

  const draft = view.editing;
  if (draft && edit && !viewMode && editor < 0 && !editBusy) {
    rendered.push(
      <div key={`editor-${draft.key}`} ref={detached} data-transcript-row="detached-editor">
        <UserMessageEditor control={{ view, key: draft.key }} initialText={draft.text}
          busy={editBusy} onCancel={() => view.edit()} />
      </div>,
    );
  }

  const fullCount = windowed ? 0 : entries.length;
  const enterIds = useMemo(() => transcriptEnterIds(toolEntries, fullCount), [toolEntries, fullCount]);
  const replyShown = useContext(GuideReplyShownContext);

  // A session, and a checkpoint view of it, is its own population: what it shows on arrival is restored, not new. The
  // scope gets every enter id the entries hold, so an item inside a collapsed group is known before it ever mounts.
  return (
    <EnterScope scopeKey={`${currentSessionId ?? ""}:${viewMode ? "view" : "live"}`} ids={enterIds} entryCount={windowed ? entries.length : 0}>
      <GuideReplyShownContext.Provider value={replyShown && !viewMode}>
        {range ? <><ProgressiveBlocksContext.Provider value={range.blocks}>{rendered}</ProgressiveBlocksContext.Provider>
        {windowing?.overlayHost && createPortal(<>
          {range.indicator && <div className="pointer-events-none absolute right-4 top-1/2 z-10 rounded-md bg-popover px-3 py-2 text-dense text-popover-foreground">{range.indicator}</div>}
          {range.notice && <div role="status" className="pointer-events-none absolute inset-x-4 bottom-14 z-10 flex justify-end">
            <div className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-md bg-popover px-3 py-2 text-dense text-popover-foreground">
              {range.notice.ok ? <>{t("transcriptContent.copied")} <Button size="sm" onClick={range.show}>{t("transcriptContent.show")}</Button></>
                : t("transcriptContent.failed")}
              <Button size="sm" onClick={range.dismiss}>{t("common.close")}</Button>
            </div>
          </div>}
        </>, windowing.overlayHost)}</> : rendered}
      </GuideReplyShownContext.Provider>
    </EnterScope>
  );
});

function renderUserMessageText(
  text: string, searchHighlight: string, onPreviewTarget?: (target: ChatPreviewTarget) => void,
  from = 0, to = text.length, match?: { start: number; end: number },
): React.ReactNode {
  const labelText = (value: string) => searchHighlight ? highlightText(value, searchHighlight) : value;
  const plain = (start: number, end: number) => {
    if (!match || start === end || match.start >= end || match.end <= start) return labelText(text.slice(start, end));
    const hitStart = Math.max(start, match.start);
    const hitEnd = Math.min(end, match.end);
    return <>{text.slice(start, hitStart)}<mark data-transcript-hit="">{text.slice(hitStart, hitEnd)}</mark>{text.slice(hitEnd, end)}</>;
  };
  if (!onPreviewTarget) return plain(from, to);
  let references: ReturnType<typeof parseFileMentionReferences>;
  try {
    references = parseFileMentionReferences(text);
  } catch {
    return plain(from, to);
  }
  if (references.length === 0) return plain(from, to);
  const parts: React.ReactNode[] = [];
  let position = from;
  for (const { start, end, reference } of references) {
    if (end <= from || start >= to) continue;
    parts.push(<span key={`text-${position}`}>{plain(position, Math.max(position, start))}</span>);
    const label = fileMentionReferenceLabel(reference);
    parts.push(
      <button key={`reference-${start}`} type="button" data-file-mention={window.ave?.env?.transcriptWindow || undefined}
        className="inline rounded bg-message-user-muted/(--opacity-soft) px-1.5 py-0.5 align-baseline font-mono text-micro hover:bg-message-user-muted/(--opacity-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        title={reference.turnId}
        onClick={() => onPreviewTarget(fileMentionPreviewTarget(reference))}>
        {match && match.start < end && match.end > start
          ? <mark data-transcript-hit="">{label}</mark> : labelText(label)}
      </button>,
    );
    position = end;
  }
  parts.push(<span key={`text-${position}`}>{plain(position, Math.max(position, to))}</span>);
  return parts;
}

// Small render-only pieces of the transcript. They live here rather than in
// their own modules because TranscriptRenderer is their only consumer.

function SessionResumeDivider({ rowKey, preambleChars }: { rowKey?: string; preambleChars: number }) {
  const { t } = useTranslation();
  return (
    <div
      data-transcript-row={rowKey}
      data-testid="session-resume-divider"
      className="flex items-center gap-2 py-2 my-2"
    >
      <span className="h-px flex-1 bg-success/(--opacity-muted)" />
      <span className="text-tiny text-success/(--opacity-emphatic) font-medium">
        {t("sessionResumeDivider.resumeLabel", { preambleChars })}
      </span>
      <span className="h-px flex-1 bg-success/(--opacity-muted)" />
    </div>
  );
}

export function SummaryToast({ summary }: { summary: string }) {
  const { t } = useTranslation();
  return (
    <details
      data-testid="summary-toast"
      className="group w-full min-w-0 max-w-full text-foreground"
    >
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 rounded-lg text-micro font-medium normal-case tracking-normal text-muted-foreground marker:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform duration-(--motion-fast) ease-enter group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        <span className="inline-block lowercase first-letter:uppercase">{t("summaryToast.previousSummary")}</span>
      </summary>
      <div
        className="prose prose-sm ave-prose mt-2 max-w-none break-words text-micro text-muted-foreground [overflow-wrap:anywhere]"
        data-testid="summary-toast-body"
      >
        <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>
          {summary}
        </ReactMarkdown>
      </div>
    </details>
  );
}

type ImportedTriggerEntry = Extract<ChatEntry, { kind: "imported_trigger" }>;

function ImportedTriggerCard({ rowKey, entry }: { rowKey?: string; entry: ImportedTriggerEntry }) {
  const { t } = useTranslation();
  // Read staged provenance from the actual prompt envelope through the origin table so display agrees with engine
  // classification.
  const envelopeSource = parseStagedEnvelope(entry.prompt)?.source;
  return (
    <div
      data-transcript-row={rowKey}
      className="mx-3 my-1 rounded border border-action-view/(--opacity-light) bg-action-view/(--opacity-faint) px-3 py-2 text-micro"
    >
      <div className="flex min-w-0 items-center gap-1 text-action-view font-medium">
        <span className="shrink-0">●</span>
        <span className="min-w-0 break-words [overflow-wrap:anywhere]">{envelopeSource ?? entry.summary.slice(0, 60)}</span>
      </div>
      {entry.queueDelivery && (
        <span data-testid="user-message-delivery-badge" className="text-muted-foreground">
          {t(entry.queueDelivery === "interrupt" ? "chatView.sentNow" : "chatView.sentAfterResponse")}
        </span>
      )}
      {entry.summary && (
        <div className="mt-1 text-muted-foreground prose prose-sm ave-prose max-w-none break-words [overflow-wrap:anywhere]">
          <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>
            {entry.summary}
          </ReactMarkdown>
        </div>
      )}
    </div>
  );
}

function AskUserAnswerBubble({
  rowKey,
  entry,
}: {
  rowKey?: string;
  entry: Extract<ChatEntry, { kind: "ask_user_answer" }>;
}) {
  const { t } = useTranslation();
  if (entry.dismissed) {
    return (
      <div
        className="ml-auto w-fit min-w-0 max-w-[75%] rounded-lg border-l-2 border-l-muted-foreground/(--opacity-strong) bg-card/(--opacity-intense) px-3 py-2 text-micro text-muted-foreground shadow-(--depth-plane)"
        data-transcript-row={rowKey} data-testid="ask-user-answer-bubble"
      >
        <div className="text-dense text-muted-foreground/(--opacity-intense)">{t("chatView.askAnswerSkippedLabel")}</div>
        <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{t("chatView.askAnswerSkippedProceed")}</div>
      </div>
    );
  }

  return (
    <div
      className="ml-auto w-fit min-w-0 max-w-[75%] rounded-lg border-l-2 border-l-message-user bg-card/(--opacity-near) px-3 py-2.5 text-micro text-card-foreground shadow-(--depth-plane)"
      data-transcript-row={rowKey} data-testid="ask-user-answer-bubble"
    >
      <div className="mb-1 text-dense text-muted-foreground">
        {entry.rows.length > 1 ? t("chatView.askAnswerMyAnswerMultiple", { count: entry.rows.length }) : t("chatView.askAnswerMyAnswerSingle")}
      </div>
      <div className="space-y-0.5">
        {entry.rows.map((row, idx) => (
          <div key={`${idx}:${row.label}`} className="flex min-w-0 items-baseline gap-2">
            <span className="w-[4.5rem] shrink-0 truncate text-dense text-muted-foreground">{row.label}</span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-body-sm [overflow-wrap:anywhere]">{row.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Keep reasoning collapsed during and after streaming; only user interaction reveals it. */
export function ReasoningCard({
  control,
  reveal,
  entry,
  enterId,
}: {
  control: TranscriptControl;
  reveal?: boolean;
  entry: Extract<ChatEntry, { kind: "reasoning" }>;
  /** This entry's place in its transcript; it plays the entry animation only when it arrives live (EnterScope). */
  enterId?: string;
}) {
  const { locale, t } = useTranslation();
  const enter = useEntersLive(enterId);
  const streaming = entry.streaming === true;
  const [streamed] = useState(streaming);
  // Always collapsed by default — even while streaming. Expands only on click.
  const { open, toggle } = useExpansion(control);

  const title = streaming
    ? t("reasoningCard.thinkingTitle")
    : entry.durationMs !== undefined && entry.durationMs >= 1000
      // Sub-second thinking says nothing a duration would add.
      ? t("reasoningCard.thoughtForDuration", {
          duration: formatDuration(entry.durationMs, locale.startsWith("ko") ? KOREAN_DURATION_UNITS : undefined),
        })
      : t("reasoningCard.thoughtCompleteTitle");
  const hasBody = entry.text.trim().length > 0;
  const bodyVisible = (open || !!reveal) && hasBody;

  return (
    <div ref={transcriptRow(control)} data-transcript-row={control.key} className={`min-w-0 w-full max-w-full rounded-md text-body-sm text-muted-foreground${enter ? " ave-anim-message-in" : ""}`}>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-dense text-muted-foreground hover:bg-muted/(--opacity-muted)"
        onClick={toggle}
        aria-expanded={bodyVisible}
      >
        {streaming
          ? <Loader size={12} />
          : <Brain className="h-3 w-3 flex-shrink-0" />}
        <span className="min-w-0 font-medium">{title}</span>
        {/* Chevron always shown (even while streaming) so the folded block reads
            as expandable. */}
        <span className="shrink-0">
          {bodyVisible
            ? <ChevronDown className="h-3 w-3 flex-shrink-0" />
            : <ChevronRight className="h-3 w-3 flex-shrink-0" />}
        </span>
      </button>
      {bodyVisible && (
        <div className="ml-3 min-w-0 whitespace-pre-wrap break-words border-l-2 border-muted py-1 pl-3 text-dense italic leading-5 text-muted-foreground/(--opacity-intense) [overflow-wrap:anywhere] ave-anim-fade-in">
          {!streaming && !streamed && entry.text.length > BLOCK_UNITS && window.ave?.env?.transcriptWindow ? <ProgressiveContent source={entry} text={entry.text} /> : entry.text}
        </div>
      )}
    </div>
  );
}

type CompactStatus =
  | "summarized"
  | "content_truncated"
  | "noop"
  | "reduced_insufficient_forced";

interface Variant {
  label: string;
  lineCls: string;
  textCls: string;
}

const STATUS_VARIANTS: Record<CompactStatus, Variant> = {
  summarized: {
    label: "checkpointDivider.statusSummarized",
    lineCls: "bg-border-subtle",
    textCls: "text-muted-foreground",
  },
  content_truncated: {
    label: "checkpointDivider.statusContentTruncated",
    lineCls: "bg-warning/(--opacity-medium)",
    textCls: "text-warning/(--opacity-near)",
  },
  noop: {
    label: "checkpointDivider.statusNoop",
    lineCls: "bg-muted-foreground/25",
    textCls: "text-muted-foreground/(--opacity-stronger)",
  },
  reduced_insufficient_forced: {
    label: "checkpointDivider.statusReducedInsufficient",
    lineCls: "bg-destructive/(--opacity-medium)",
    textCls: "text-destructive/(--opacity-near)",
  },
};

const TRIGGER_VARIANTS: Record<CheckpointTrigger | "default", Variant> = {
  "auto-compact": {
    label: "checkpointDivider.triggerAutoCompact",
    lineCls: "bg-border-subtle",
    textCls: "text-muted-foreground",
  },
  "manual": {
    label: "checkpointDivider.triggerManual",
    lineCls: "bg-border-subtle",
    textCls: "text-muted-foreground",
  },
  default: {
    label: "checkpointDivider.triggerAutoCompact",
    lineCls: "bg-border-subtle",
    textCls: "text-muted-foreground",
  },
};

export function CheckpointDivider({
  rowKey,
  trigger,
  messageCount,
  summaryCounts,
  compactNum,
  compactStatus,
  truncatedDir,
  summary,
  onEnterView,
  onBranchFrom,
}: {
  rowKey?: string;
  trigger?: CheckpointTrigger;
  messageCount: number;
  summaryCounts?: import("../../../shared/compact-status.js").CompactSummaryCounts;
  /** Compact sequence number — enables view/branch action buttons. */
  compactNum?: number;

  compactStatus?: CompactStatus;

  truncatedDir?: string;
  summary?: string;
  /** Enter view-mode for this checkpoint. */
  onEnterView?: (compactNum: number) => void | Promise<void>;
  /** Fork a new session from this checkpoint. */
  onBranchFrom?: (compactNum: number) => void | Promise<void>;
}) {
  const { t } = useTranslation();

  const variant: Variant = compactStatus !== undefined
    ? STATUS_VARIANTS[compactStatus]
    : TRIGGER_VARIANTS[trigger ?? "default"];

  const hasBoundary = compactStatus === undefined
    || compactStatus === "summarized"
    || compactStatus === "reduced_insufficient_forced";
  const hasActions =
    hasBoundary && compactNum !== undefined && (onEnterView !== undefined || onBranchFrom !== undefined);
  const summarized = summaryCounts?.summarized ?? messageCount;
  const dropped = summaryCounts?.dropped ?? 0;
  return (
    <div
      data-transcript-row={rowKey}
      data-testid="checkpoint-divider"
      data-trigger={trigger ?? "default"}
      data-compact-status={compactStatus ?? "summarized"}
      data-compact-num={compactNum}
      className={`${chatSurface({ edge: "quiet", elevation: "flat" })} my-2 flex min-w-0 flex-col gap-2 px-3 py-2`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className={`h-px flex-1 ${variant.lineCls}`} />
        <span className={`min-w-0 text-center text-micro ${variant.textCls} font-medium`}>
          {t("checkpointDivider.checkpoint")}{compactNum !== undefined ? ` #${compactNum}` : ""} · {t(variant.label)}
          {summarized > 0 ? ` (${t(summaryCounts ? "checkpointDivider.summarizedMessages" : "checkpointDivider.messageCount", { count: summarized })})` : ""}
        </span>
        <span className={`h-px flex-1 ${variant.lineCls}`} />
      </div>
      {dropped > 0 && (
        <div className="text-center text-micro text-muted-foreground">
          {t("checkpointDivider.droppedMessages", { count: dropped })}
        </div>
      )}
      {truncatedDir !== undefined && (
        <div className="break-words text-center text-micro text-muted-foreground [overflow-wrap:anywhere]">
          {t("checkpointDivider.originalPreserved", { dir: truncatedDir })}
        </div>
      )}
      {hasActions && (
        <div
          data-testid="checkpoint-actions"
          className="flex flex-wrap items-center justify-center gap-2"
        >
          {onEnterView !== undefined && compactNum !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              data-testid="ck-btn-view"
              onClick={() => { void onEnterView(compactNum); }}
              aria-label={t("checkpointDivider.viewAriaLabel", { num: compactNum })}
            >
              {t("checkpointDivider.viewButton")}
            </Button>
          )}
          {onBranchFrom !== undefined && compactNum !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              data-testid="ck-btn-fork"
              onClick={() => { void onBranchFrom(compactNum); }}
              aria-label={t("checkpointDivider.branchAriaLabel", { num: compactNum })}
            >
              {t("checkpointDivider.branchButton")}
            </Button>
          )}
        </div>
      )}
      {summary && <SummaryToast summary={summary} />}
    </div>
  );
}

/**
 * The enter ids the transcript's cards ask for (`entry:<index>`, a tool group's `tool:<groupId>`, a standalone review's
 * `review:<toolUseId>`), for every entry whether or not its card is mounted.
 */
function transcriptEnterIds(entries: readonly ChatEntry[], length: number): string[] {
  const ids: string[] = [];
  for (let index = 0; index < length; index++) ids.push(`entry:${index}`);
  for (const entry of entries) {
    if (entry?.kind === "tool_group") ids.push(`tool:${entry.groupId}`);
    if (entry?.kind === "permission_review") ids.push(`review:${entry.toolUseId}`);
  }
  return ids;
}
