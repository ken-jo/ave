import type { InterruptionSource } from "../shared/host-exit-abort.js";
import type { TurnFailureCategory } from "../shared/turn-failure-categories.js";
import type {
  ApprovalPurposeSuggestion,
  RiskLevel,
  PermissionReviewStatus,
  ToolCategory,
  ToolSource,
} from "../shared/permission-review-status.js";
import { isLLMVendor, type LLMVendor } from "../shared/llm-vendor-defaults.js";
import type { HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import type { McpUiPayload } from "../mcp/types.js";
import type { BrowserPreviewImage } from "../shared/browser-workspace.js";
import type { SafetyFilterMark } from "../shared/safety-filter.js";
import {
  normalizeSubscriptionUsageTelemetry,
  type SubscriptionUsageTelemetry,
} from "../shared/subscription-runtime.js";
import { isExternalSurfaceInputOrigin, type GuidanceDropReason, type QueueDelivery } from "../shared/chat-origin.js";
import { stagedEnvelopeCard, stagedOriginForInput } from "../shared/staged-origins.js";
import { t } from "../i18n/index.js";
import { guidanceDropNotice } from "../i18n/guidance-drop-notice.js";
import type { ExecutionMode } from "../shared/permission-mode.js";
import { parseResolvedModelPricing, type ModelUsageSegment } from "../shared/model-pricing.js";
import { detectFromStream } from "./stream-markers.js";

type TokenUsageSegment = ModelUsageSegment<LLMVendor>;

export type CheckpointTrigger = "auto-compact" | "manual";

export const EMPTY_ASSISTANT_RESPONSE_TEXT = t("be_chatStreamState.emptyAssistantResponse");

export type ChatStreamTextReplacement = { type: "text_replaced"; text: string; roundIndex?: number };

export type ChatStreamEvent = {
  type: string;
  stage?: import("../shared/compact-status.js").ResumeProgress["stage"];
  current?: number;
  total?: number;
  streamId?: number;
  sessionId?: string;
  sendRequestId?: string;
  hostSubmitted?: true;
  replayState?: "pending" | "accepted" | "refused";
  replacesMessageId?: string;
  queueDelivery?: QueueDelivery;
  guidanceDropReason?: GuidanceDropReason;
  text?: string;
  /** A tool_output that replaces the row's status note instead of joining its output. */
  note?: boolean;
  origin?: string;
  /** Bind durable history ids so row actions do not depend on mutable transcript positions. */
  messageId?: string;
  /** Live owner receipt on done, keyed to the canonical answer row. */
  answerSucceeded?: { conversationId: string; turnId: string; messageId: string };
  thought?: string;
  name?: string;
  error?: string;
  systemNotice?: "context-error" | "stream-error";
  /** Closed category of a failed turn; never error text. */
  failureCategory?: TurnFailureCategory;
  result?: string;
  isError?: boolean;
  cancelled?: boolean;
  /** A project removal revokes the queued work as well as the current reply. */
  projectWorkRevoked?: true;
  interrupted?: true;
  interruptedBy?: InterruptionSource;
  input?: Record<string, unknown>;
  groupId?: string;
  toolUseId?: string;
  displayOrder?: number;
  reviewStatus?: PermissionReviewStatus;
  toolCategory?: ToolCategory;
  source?: ToolSource;
  pluginId?: string;
  mcpServerId?: string;
  executionPlan?: HostShellExecutionPlanAuditProjection;
  verdictLevel?: RiskLevel;
  approvalPurpose?: ApprovalPurposeSuggestion;
  /** Canonical round index, also carried by live frames following the first round boundary. */
  roundIndex?: number;
  stopReason?: "end_turn" | "tool_use" | "max_tokens";
  endedByEndTurn?: true;
  hasToolCalls?: boolean;
  continuesForGuidance?: true;
  steering?: true;
  roundBoundary?: true;
  removedMessages?: number;
  freedTokens?: number;
  /** Use actual post-compact tokens when present, otherwise subtract freed tokens from the last estimate. */
  estimatedAfter?: number;



  triggerSource?: "estimate" | "context-tokens" | "manual" | "force-recover" | "rate-limit" | "image-count";
  /** Exhausted recovery requires a persistent manual-action banner; compaction can no longer reduce context. */
  recoveryExhausted?: true;
  estimatedBefore?: number;
  preflight?: number;
  trigger?: CheckpointTrigger;
  summary?: string;
  compactNum?: number;



  summaryCounts?: import("../shared/compact-status.js").CompactSummaryCounts;
  compactStatus?: "summarized" | "content_truncated" | "noop" | "reduced_insufficient_forced";
  truncatedDir?: string;
  /** Batch provenance distinguishes child reports from ordinary queued guidance. */
  subAgentReport?: { title?: string };
  route?: "command";
  mode?: ExecutionMode;
  phase?: "attempt" | "retry" | "fallback";
  label?: string;
  attempt?: number;
  maxAttempts?: number;
  from?: string;
  to?: string;
  reason?: string;
  uiPayload?: McpUiPayload;
  browserPreview?: BrowserPreviewImage;
  safetyFilter?: SafetyFilterMark;
  /** Emit tool duration on every terminal path, including denial and rate limiting. */
  durationMs?: number;
  /** Emit one aggregate footer after done; cumulative tool time may be zero on aborted turns. */
  turnDurationMs?: number;
  toolCount?: number;
  cumulativeToolMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  /** Fresh input sums input minus cache reads/writes; projected next-request input remains a separate context value. */
  freshInputTokens?: number;



  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  vendorProvider?: LLMVendor;
  vendorModel?: string;
  usageByModel?: TokenUsageSegment[];
  subscriptionUsage?: SubscriptionUsageTelemetry[];
  breakdown?: Record<string, { count: number; ms: number }>;
};

export type ToolEntryItem = {
  toolUseId: string;
  /** Original address when the display coalesces adjacent groups. */
  sourceGroupId?: string;
  name: string;
  displayOrder: number;
  /** Cancelled is distinct from error so user stops cannot inherit failure styling or group error state. */
  status: "running" | "done" | "error" | "cancelled";
  input?: Record<string, unknown>;
  result?: string;
  source?: ToolSource;
  category?: ToolCategory;
  pluginId?: string;
  mcpServerId?: string;
  executionPlan?: HostShellExecutionPlanAuditProjection;
  uiPayload?: McpUiPayload;
  /** Page thumbnail from a browser tool; validated again before rendering. */
  browserPreview?: BrowserPreviewImage;
  safetyFilter?: SafetyFilterMark;
  /** Duration is absent while running and populated on completion. */
  durationMs?: number;
  /** Use start time for live elapsed display, then replace it with final duration. */
  startedAt?: number;
  /** Keep only a bounded live output tail; completion replaces it with the final result. */
  liveOutput?: string;
  /** A status note shown while the tool waits; cleared by an empty note and on completion. */
  liveNote?: string;
};

export const LIVE_TOOL_OUTPUT_TAIL_CHARS = 16 * 1024;

function applyToolOutput(
  entries: ChatEntry[],
  payload: { groupId: string; toolUseId: string; text: string; note?: true },
): ChatEntry[] {
  if (payload.text.length === 0 && payload.note !== true) return entries;
  const groupIdx = findLastIdx(
    entries,
    (entry): entry is Extract<ChatEntry, { kind: "tool_group" }> =>
      entry.kind === "tool_group" && entry.groupIds.includes(payload.groupId),
  );
  if (groupIdx < 0) return entries;
  const group = entries[groupIdx] as ToolGroupEntry;
  const toolIdx = group.tools.findIndex(
    (tool: ToolEntryItem) => tool.toolUseId === payload.toolUseId && tool.status === "running",
  );
  if (toolIdx < 0) return entries;
  const tool = group.tools[toolIdx]!;
  if (payload.note === true) {
    const next = [...entries];
    next[groupIdx] = { ...group, tools: group.tools.map((entry: ToolEntryItem, index: number) => index === toolIdx ? { ...entry, liveNote: payload.text } : entry) };
    return next;
  }
  const combined = (tool.liveOutput ?? "") + payload.text;
  const liveOutput = combined.length > LIVE_TOOL_OUTPUT_TAIL_CHARS
    ? combined.slice(combined.length - LIVE_TOOL_OUTPUT_TAIL_CHARS)
    : combined;
  const next = [...entries];
  next[groupIdx] = {
    ...group,
    tools: group.tools.map((entry: ToolEntryItem, index: number) =>
      index === toolIdx ? { ...entry, liveOutput } : entry),
  };
  return next;
}

export type ChatEntry =
  | {
      kind: "user";
      text: string;
      /** External-origin badges are live display state; message bodies still persist normally. */
      origin?: string;
      injectHint?: "queue" | "interrupt" | "sub-agent";
      steering?: true;
      subAgentTitle?: string;
      createdAt?: number;
      /** Use durable row ids for rewind, edit, and fork; compaction invalidates positions. Only non-history entries lack ids. */
      messageId?: string;
      /** Renderer-only request id for keyboard echoes. Continue has no request id and uses true. */
      awaitingHostId?: true | string;
      /** Restored unanswered questions belong to interrupted prior runs; this marker is display-only. */
      restored?: true;
      /** The host's "Continue" row that resumes an interrupted turn; it is not the user's own words. */
      resumesInterruptedTurn?: true;
      /** A restored host-injected row of a turn that failed after the model was sent it. */
      failedTurn?: true;
    }
  | {
      kind: "reasoning";
      text: string;
      streaming?: boolean;
      createdAt?: number;
      lastDeltaAt?: number;
      /** Measure thinking from first to last thinking delta, not answer finalization; replay has no reliable end time. */
      durationMs?: number;
    }
  | {
      kind: "assistant";
      text: string;
      streaming?: boolean;
      route?: "command";
      phase?: "status" | "work" | "final";
      messageId?: string;
      /** Live host receipt. History loads do not carry it. */
      answerSucceeded?: true;
      createdAt?: number;
      systemNotice?: "context-error" | "stream-error" | "operation-error";
      /** Renderer-local target for a refused operation; never persisted as model output. */
      noticePaneTabId?: string;
      /** Live failures only; a restored notice has none. */
      failureCategory?: TurnFailureCategory;
      failedAt?: number;
      terminalError?: true;
      interrupted?: boolean;
      interruptedBy?: InterruptionSource;
      /** Only disk replay marks restored entries so old system notices do not appear as fresh errors; never persist this display state. */
      restored?: boolean;
    }
  // Keep reviewer entries as audit history; attach them to matching tools and render standalone only until the tool exists.
  | {
      kind: "permission_review";
      status: PermissionReviewStatus;
      toolName: string;
      toolCategory?: ToolCategory;
      source?: ToolSource;
      groupId: string;
      toolUseId: string;
      displayOrder: number;
      createdAt?: number;
      verdictLevel?: RiskLevel;
      reason?: string;
      approvalPurpose?: ApprovalPurposeSuggestion;
    }
  | { kind: "tool_group"; groupId: string; groupIds: string[]; status: "running" | "done" | "error"; tools: ToolEntryItem[] }
  | {
      kind: "ask_user_answer";
      sourceToolUseId: string;
      dismissed?: boolean;
      rows: Array<{ label: string; value: string }>;
    }
  | { kind: "system"; text: string }
  // Compaction checkpoints retain session identity unless the user explicitly branches.
  | {
      kind: "checkpoint";
      trigger?: CheckpointTrigger;
      removedMessages: number;
      freedTokens: number;
      summary?: string;
      compactNum?: number;



      summaryCounts?: import("../shared/compact-status.js").CompactSummaryCounts;
      compactStatus?: "summarized" | "content_truncated" | "noop" | "reduced_insufficient_forced";
      truncatedDir?: string;
    }

  | {
      kind: "session_resume";
      preambleChars: number;
    }
  // Post-compact context estimates are not provider billing usage; replay must not synthesize them.
  | {
      kind: "context_usage";
      tokensIn: number;
      source: "compact-estimate";
    }

  // Keep imported trigger prompts as provenance markers; normal chat entries carry assistant output and usage.

  // Do not flatten isolated trigger prompts into user-authored messages or erase their origin.
  | {
      kind: "imported_trigger";
      messageId?: string;
      sessionId: string;
      source: string;
      prompt: string;
      summary: string;
      toolCallCount: number;
      importedAt: string;
      queueDelivery?: QueueDelivery;
    }
  // Persist aggregate footers so turn totals survive reload.
  | {
      kind: "turn_summary";
      endedByEndTurn?: true;
      turnDurationMs: number;
      toolCount: number;
      /** Zero cumulative tool time means unavailable; hide that footer slice. */
      cumulativeToolMs: number;
      /** Use the same projected context input for the footer and progress ring. */
      tokensIn: number;
      /** Fresh billing input excludes cache reads and writes and is required at emit time. */
      freshInputTokens: number;
      tokensOut: number;
      /** Optional cache breakdown is present only when nonzero usage was reported. */
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      vendorProvider?: LLMVendor;
      vendorModel?: string;
      usageByModel?: TokenUsageSegment[];
      subscriptionUsage?: SubscriptionUsageTelemetry[];
      breakdown?: Record<string, { count: number; ms: number }>;
    };

type ReasoningEntry = Extract<ChatEntry, { kind: "reasoning" }>;
type AssistantEntry = Extract<ChatEntry, { kind: "assistant" }>;
type UserEntry = Extract<ChatEntry, { kind: "user" }>;
type ToolGroupEntry = Extract<ChatEntry, { kind: "tool_group" }>;
type PermissionReviewEntry = Extract<ChatEntry, { kind: "permission_review" }>;

/** Copy only safe subscription telemetry and discard malformed segments. */
export function normalizeSubscriptionUsageList(
  value: unknown,
): SubscriptionUsageTelemetry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value.flatMap((segment) => {
    const telemetry = normalizeSubscriptionUsageTelemetry(segment);
    return telemetry ? [telemetry] : [];
  });
  return normalized.length > 0 ? normalized : undefined;
}

function isTurnStartEntry(entry: ChatEntry | undefined): boolean {
  return entry?.kind === "user" || entry?.kind === "imported_trigger";
}

/** Only the current draft can be interrupted. */
function currentTurnAssistantIdx(entries: readonly ChatEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind === "assistant") {
      return entry.streaming ? i : -1;
    }
    if (isTurnStartEntry(entry)) {
      if (entry?.kind === "user" && entry.injectHint) {
        continue;
      }
      return -1;
    }
  }
  return -1;
}

export function markTurnAssistantInterrupted(entries: ChatEntry[]): ChatEntry[] {
  const idx = currentTurnAssistantIdx(entries);
  if (idx < 0) return entries;
  const entry = entries[idx] as AssistantEntry;
  if (entry.interrupted) return entries;
  const next = [...entries];
  // Leave streaming set until the turn's closing frame can locate the entry.
  next[idx] = { ...entry, interrupted: true };
  return next;
}

export function clearTurnAssistantInterrupted(entries: ChatEntry[]): ChatEntry[] {
  const idx = currentTurnAssistantIdx(entries);
  if (idx < 0) return entries;
  const entry = entries[idx] as AssistantEntry;
  if (!entry.interrupted) return entries;
  const next = [...entries];
  const { interrupted: _interrupted, ...rest } = entry;
  next[idx] = rest;
  return next;
}

export function appendUserEntry(
  entries: ChatEntry[],
  text: string,
  injectHint?: "queue" | "interrupt",
  resumesInterruptedTurn?: true,
  sendRequestId?: string,
): ChatEntry[] {
  // Stamp optimistic entries immediately so live timestamps and day indexing match later history replay.
  return [
    ...entries,
    {
      kind: "user",
      text,
      createdAt: Date.now(),
      awaitingHostId: sendRequestId ?? true,
      ...(injectHint ? { injectHint } : {}),
      ...(resumesInterruptedTurn ? { resumesInterruptedTurn } : {}),
    },
  ];
}

/** Append external inputs and reconcile local optimistic echoes by request, binding the host's durable row id. */
export function applyUserMessageFrame(
  entries: ChatEntry[],
  frame: Pick<ChatStreamEvent, "text" | "origin" | "messageId" | "hostSubmitted" | "queueDelivery" | "replayState" | "replacesMessageId" | "sendRequestId">,
): ChatEntry[] {
  if (frame.replayState === "accepted") {
    if (!frame.replacesMessageId || !frame.messageId || frame.text === undefined) return entries;
    const index = entries.findIndex(entry => (entry.kind === "user" || entry.kind === "imported_trigger")
      && entry.messageId === frame.replacesMessageId);
    if (index < 0) return entries;
    // The host names both sides of the replacement. No optimistic echo, guidance row or later send can claim its id.
    const prefix = entries.slice(0, index);
    if (stagedOriginForInput(frame.origin)) {
      const next = applyUserMessageFrame(prefix, { origin: frame.origin, text: frame.text, messageId: frame.messageId });
      // Retry sends only the card's visible body, so the same card continues under the new row id.
      return next === prefix ? [...prefix, { ...entries[index]!, messageId: frame.messageId } as ChatEntry] : next;
    }
    return [...prefix, { kind: "user", text: frame.text, messageId: frame.messageId, createdAt: Date.now() }];
  }
  const delivery = frame.queueDelivery ?? (frame.origin === "queue-auto" ? "queue" : undefined);
  // A staged turn (plugin trigger, MCP App message, MCP or plugin prompt) has no optimistic echo. The host announces it once,
  // only when it accepted the send, so its provenance card appears here and never for a refused send; a reload rebuilds the
  // same card from the same row.
  const staged = stagedOriginForInput(frame.origin);
  if (staged) {
    const card = stagedEnvelopeCard(typeof frame.text === "string" ? frame.text : "");
    if (!card || card.kind !== staged) return entries;
    return appendImportedTriggerEntry(entries, { sessionId: crypto.randomUUID(), source: card.source, prompt: card.prompt,
      ...(frame.messageId !== undefined ? { messageId: frame.messageId } : {}),
      summary: card.summary, toolCallCount: 0, importedAt: new Date().toISOString(),
      ...(delivery ? { queueDelivery: delivery } : {}),
    });
  }
  // Host-submitted turns have no local echo; text origin alone cannot identify who initiated a turn. A remote user in a tile of
  // their own has one: only a tile names its send.
  const external = isExternalSurfaceInputOrigin(frame.origin);
  const pending = frame.hostSubmitted || (external && frame.sendRequestId === undefined)
    ? -1 : entries.findIndex(e => e.kind === "user" && e.awaitingHostId === (frame.sendRequestId ?? true));
  if (frame.hostSubmitted === true || (external && pending < 0)) {
    const text = typeof frame.text === "string" ? frame.text : "";
    if (text.length === 0) return entries;
    return [
      ...entries,
      {
        kind: "user",
        text,
        origin: frame.origin,
        ...(delivery ? { injectHint: delivery } : {}),
        createdAt: Date.now(),
        ...(frame.messageId !== undefined ? { messageId: frame.messageId } : {}),
      },
    ];
  }
  if (frame.messageId === undefined || pending < 0) return entries;
  const next = [...entries];
  const { awaitingHostId: _claimed, ...claimedEntry } = next[pending] as UserEntry;
  next[pending] = { ...claimedEntry, messageId: frame.messageId };
  return next;
}

/** Remove only the rejected send's optimistic bubble; delayed prior-turn frames must not cause another entry to be deleted. */
export function dropOptimisticUserEntry(entries: ChatEntry[], text: string, sendRequestId?: string): ChatEntry[] {
  if (sendRequestId !== undefined) {
    const pending = entries.findIndex(e => e.kind === "user" && e.awaitingHostId === sendRequestId);
    return pending < 0 ? entries : [...entries.slice(0, pending), ...entries.slice(pending + 1)];
  }
  const last = entries[entries.length - 1];
  if (!last || last.kind !== "user" || last.text !== text || last.messageId !== undefined || typeof last.awaitingHostId === "string") return entries;
  return entries.slice(0, -1);
}

/** Deduplicate imported trigger cards by session id across reload and delivery retries. */
export function appendImportedTriggerEntry(
  entries: ChatEntry[],
  payload: {
    messageId?: string;
    sessionId: string;
    source: string;
    prompt: string;
    summary: string;
    toolCallCount: number;
    importedAt: string;
    queueDelivery?: QueueDelivery;
  },
): ChatEntry[] {
  const exists = entries.some(
    (e) => e.kind === "imported_trigger" && e.sessionId === payload.sessionId,
  );
  if (exists) return entries;
  return [
    ...entries,
    {
      kind: "imported_trigger",
      ...payload,
    },
  ];
}

interface ReasoningArrival {
  createdAt: number;
  lastDeltaAt: number;
}

export function upsertStreamingReasoning(
  entries: ChatEntry[],
  text: string,
  arrival?: ReasoningArrival,
): ChatEntry[] {
  if (!text) {
    return entries;
  }

  const next = [...entries];
  const reasoningIdx = streamingEntryIdx(next, "reasoning");
  const lastDeltaAt = arrival?.lastDeltaAt ?? Date.now();

  if (reasoningIdx >= 0) {
    next[reasoningIdx] = { ...(next[reasoningIdx] as ReasoningEntry), text, streaming: true, lastDeltaAt };
    return next;
  }
  const reasoning = {
    kind: "reasoning" as const, text, streaming: true,
    createdAt: arrival?.createdAt ?? lastDeltaAt, lastDeltaAt,
  };

  insertReasoning(next, reasoning);
  return next;
}

export function upsertStreamingAssistant(
  entries: ChatEntry[],
  text: string,
  phase?: "status",
): ChatEntry[] {
  if (!text) {
    return entries;
  }

  const next = [...entries];
  const turnStartIdx = findLastIdx(next, isTurnStartEntry);
  const turnEntries = next.slice(turnStartIdx + 1);

  if (phase === "status") {
    const hasSettledTerminalState = turnEntries.some(
      (entry) =>
        entry.kind === "turn_summary" ||
        (
          entry.kind === "assistant" &&
          entry.streaming !== true &&
          (
            entry.phase === "final" ||
            entry.terminalError === true ||
            entry.systemNotice !== undefined ||
            entry.interrupted === true
          )
        ),
    );
    if (hasSettledTerminalState) return entries;

    const hasLiveModelWork = turnEntries.some(
      (entry) =>
        (entry.kind === "assistant" && entry.streaming === true && entry.phase !== "status") ||
        (entry.kind === "reasoning" && entry.streaming === true),
    );
    if (hasLiveModelWork) return entries;

    const relativeStatusIdx = findLastIdx(
      turnEntries,
      (entry): entry is AssistantEntry =>
        entry.kind === "assistant" && entry.streaming === true && entry.phase === "status",
    );
    if (relativeStatusIdx >= 0) {
      const statusIdx = turnStartIdx + 1 + relativeStatusIdx;
      const current = next[statusIdx] as AssistantEntry;
      if (current.text === text && current.streaming === true && current.phase === "status") {
        return entries;
      }
      next[statusIdx] = {
        ...current,
        text,
        streaming: true,
        phase: "status",
      };
    } else {
      next.push({ kind: "assistant" as const, text, streaming: true, phase: "status" });
    }
    return next;
  }

  const relativeAssistantIdx = findLastIdx(
    turnEntries,
    (entry): entry is AssistantEntry => entry.kind === "assistant" && entry.streaming === true,
  );
  if (relativeAssistantIdx >= 0) {
    const assistantIdx = turnStartIdx + 1 + relativeAssistantIdx;
    next[assistantIdx] = {
      ...(next[assistantIdx] as AssistantEntry),
      text,
      streaming: true,
      phase: undefined,
    };
  } else {
    next.push({ kind: "assistant" as const, text, streaming: true });
  }
  return next;
}

export function replaceStreamingAssistantText(entries: ChatEntry[], text: string): ChatEntry[] {
  if (text) return upsertStreamingAssistant(entries, text);
  const index = streamingEntryIdx(entries, "assistant");
  if (index < 0) return entries;
  return [...entries.slice(0, index), ...entries.slice(index + 1)];
}

export function finalizeStreamingReasoning(
  entries: ChatEntry[],
  fallbackText: string,
): ChatEntry[] {
  const next = [...entries];
  const reasoningIdx = streamingEntryIdx(next, "reasoning");

  if (reasoningIdx >= 0) {
    const reasoning = next[reasoningIdx] as ReasoningEntry;
    const text = reasoning.text || fallbackText;
    if (!text) {
      next.splice(reasoningIdx, 1);
      return next;
    }
    next[reasoningIdx] = {
      ...reasoning,
      text,
      streaming: false,
      ...(reasoning.createdAt !== undefined
        ? { durationMs: Math.max(0, (reasoning.lastDeltaAt ?? Date.now()) - reasoning.createdAt) }
        : {}),
    };
    return next;
  }

  if (!fallbackText) {
    return next;
  }

  const reasoning = {
    kind: "reasoning" as const,
    text: fallbackText,
    streaming: false,
  };
  insertReasoning(next, reasoning);
  return next;
}

export function markAnswerSucceeded(entries: ChatEntry[], messageId: string): ChatEntry[] {
  const index = entries.findIndex((entry) => entry.kind === "assistant" && entry.messageId === messageId);
  const entry = entries[index];
  if (entry?.kind !== "assistant" || entry.answerSucceeded) return entries;
  const next = entries.slice();
  next[index] = { ...entry, answerSucceeded: true };
  return next;
}

export function finalizeStreamingAssistant(
  entries: ChatEntry[],
  fallbackText: string,
  opts?: {
    route?: "command";
    phase?: "work" | "final";
    overrideText?: string;
    /** Keep learned row ids when omitted on re-finalization; later rounds may explicitly replace them. */
    messageId?: string;
    /** Replay timestamps override live construction time so reload preserves original turn dates. */
    createdAt?: number;
    /** Preserve host system-notice markers on both live and replay paths for error styling. */
    systemNotice?: "context-error" | "stream-error";
    /** A committed round clears an optimistic interruption marker. */
    interrupted?: boolean;
    interruptedBy?: InterruptionSource;
    /** Only replay marks restored entries so live and historical system notices remain distinguishable. */
    restored?: boolean;
  },
): ChatEntry[] {
  const next = [...entries];
  const assistantIdx = streamingEntryIdx(next, "assistant");

  if (assistantIdx >= 0) {
    const { interrupted, ...assistant } = next[assistantIdx] as AssistantEntry;
    const text = opts?.overrideText !== undefined ? opts.overrideText : assistant.text || fallbackText;
    if (!text) {
      // Keep empty assistant rows with same-turn tool or checkpoint siblings; splice only orphans without crossing turn boundaries.
      const turnStartIdx = findLastIdx(next.slice(0, assistantIdx), isTurnStartEntry);
      const nextTurnStartIdx = next.findIndex((e, i) => i > assistantIdx && isTurnStartEntry(e));
      const hasTurnSiblings = next
        .slice(turnStartIdx + 1, nextTurnStartIdx === -1 ? next.length : nextTurnStartIdx)
        .some((e) => e.kind === "tool_group" || e.kind === "checkpoint");
      if (!hasTurnSiblings) {
        next.splice(assistantIdx, 1);
        return next;
      }
    }
    next[assistantIdx] = {
      ...assistant,
      text,
      streaming: false,
      // Always assign route, including undefined, so finalization clears stale streaming state.
      route: opts?.route,
      phase: opts?.phase,
      // Stamp the first finalization time and preserve it on later finalizations.
      createdAt: opts?.createdAt ?? assistant.createdAt ?? Date.now(),
      ...(opts?.messageId ?? assistant.messageId
        ? { messageId: opts?.messageId ?? assistant.messageId }
        : {}),
      ...(opts?.systemNotice !== undefined
        ? { systemNotice: opts.systemNotice }
        : assistant.systemNotice !== undefined
          ? { systemNotice: assistant.systemNotice }
          : {}),
      ...((opts?.interrupted ?? interrupted) === true
        ? { interrupted: true }
        : {}),
      ...(opts?.interruptedBy ?? assistant.interruptedBy
        ? { interruptedBy: opts?.interruptedBy ?? assistant.interruptedBy }
        : {}),
      ...(opts?.restored === true || assistant.restored === true
        ? { restored: true }
        : {}),
    };
    return next;
  }

  // A lost session owner can interrupt before the first token or during a tool.
  const showInterruption = opts?.interrupted === true && (opts.interruptedBy === "core-lost"
    || (opts.restored === true && opts.interruptedBy === "host-exit"));
  if (!fallbackText && !showInterruption) {
    return next;
  }

  // Replay without an original timestamp must leave it absent rather than inventing the load time.
  next.push({
    kind: "assistant",
    text: fallbackText,
    streaming: false,
    route: opts?.route,
    phase: opts?.phase,
    ...(opts?.createdAt !== undefined ? { createdAt: opts.createdAt } : {}),
    ...(opts?.messageId !== undefined ? { messageId: opts.messageId } : {}),
    ...(opts?.systemNotice !== undefined ? { systemNotice: opts.systemNotice } : {}),
    ...(opts?.interrupted === true ? { interrupted: true } : {}),
    ...(opts?.interruptedBy !== undefined ? { interruptedBy: opts.interruptedBy } : {}),
    ...(opts?.restored === true ? { restored: true } : {}),
  });
  return next;
}

export function setAssistantError(
  entries: ChatEntry[],
  message: string,
  fallbackThought: string = "",
  systemNotice?: AssistantEntry["systemNotice"],
  noticePaneTabId?: string,
  partialText = "",
  failureCategory?: TurnFailureCategory,
): ChatEntry[] {
  // Stamp live host-error notices immediately so styling matches replay.
  const settled = finalizeStreamingReasoning(entries, fallbackThought);
  const next = partialText
    ? finalizeStreamingAssistant(settled, partialText, { overrideText: partialText, phase: "final" })
    : settled;
  const assistantIdx = streamingEntryIdx(next, "assistant");

  const current = assistantIdx >= 0 ? (next[assistantIdx] as AssistantEntry) : undefined;
  // Aborts retain partial content, even empty; do not replace it with an error message.
  const interrupted = current?.interrupted === true;
  const baseEntry: AssistantEntry = {
    ...current,
    kind: "assistant" as const,
    text: interrupted ? current?.text ?? "" : message,
    streaming: false,
    // Retain partial-response lifecycle state on abort; remove provider-status identity when a terminal error replaces it.
    phase: interrupted ? current?.phase : undefined,
    terminalError: true,
    ...(systemNotice !== undefined ? { systemNotice } : {}),
    ...(noticePaneTabId !== undefined ? { noticePaneTabId } : {}),
    ...(failureCategory !== undefined ? { failureCategory, failedAt: Date.now() } : {}),
  };

  if (assistantIdx >= 0) {
    next[assistantIdx] = baseEntry;
  } else {
    next.push(baseEntry);
  }
  return next;
}

export function upsertPermissionReview(
  entries: ChatEntry[],
  payload: {
    status: PermissionReviewStatus;
    toolName: string;
    toolCategory?: ToolCategory;
    source?: ToolSource;
    groupId: string;
    toolUseId: string;
    displayOrder?: number;
    verdictLevel?: RiskLevel;
    reason?: string;
    approvalPurpose?: ApprovalPurposeSuggestion;
  },
): ChatEntry[] {
  const next = [...entries];
  const idx = findLastIdx(
    next,
    (candidate): candidate is PermissionReviewEntry =>
      candidate.kind === "permission_review" &&
      candidate.groupId === payload.groupId &&
      candidate.toolUseId === payload.toolUseId,
  );
  const previous = idx >= 0 ? next[idx] : undefined;
  const previousCreatedAt = previous?.kind === "permission_review" ? previous.createdAt : undefined;
  const entry: PermissionReviewEntry = {
    kind: "permission_review",
    status: payload.status,
    toolName: payload.toolName,
    groupId: payload.groupId,
    toolUseId: payload.toolUseId,
    displayOrder: payload.displayOrder ?? 0,
    createdAt: previousCreatedAt ?? Date.now(),
    ...(payload.toolCategory ? { toolCategory: payload.toolCategory } : {}),
    ...(payload.source ? { source: payload.source } : {}),
    ...(payload.verdictLevel ? { verdictLevel: payload.verdictLevel } : {}),
    ...(payload.reason ? { reason: payload.reason } : {}),
    ...(payload.approvalPurpose ? { approvalPurpose: payload.approvalPurpose } : {}),
  };
  if (idx >= 0) {
    next[idx] = entry;
    return next;
  }
  next.push(entry);
  return next;
}

export function applyToolStart(
  entries: ChatEntry[],
  payload: {
    groupId: string;
    toolUseId: string;
    name: string;
    displayOrder?: number;
    input?: Record<string, unknown>;
    source?: ToolSource;
    category?: ToolCategory;
    pluginId?: string;
    mcpServerId?: string;
  },
): ChatEntry[] {
  const next = [...entries];
  let groupIdx = findLastIdx(
    next,
    (entry): entry is Extract<ChatEntry, { kind: "tool_group" }> =>
      entry.kind === "tool_group" && entry.groupIds.includes(payload.groupId),
  );
  const adjacentGroupIdx = getAdjacentToolGroupIndex(next);

  const tool: ToolEntryItem = {
    toolUseId: payload.toolUseId,
    name: payload.name,
    displayOrder: payload.displayOrder ?? 0,
    status: "running",
    input: payload.input,
    ...(payload.source ? { source: payload.source } : {}),
    ...(payload.category ? { category: payload.category } : {}),
    ...(payload.pluginId ? { pluginId: payload.pluginId } : {}),
    ...(payload.mcpServerId ? { mcpServerId: payload.mcpServerId } : {}),
    startedAt: Date.now(),
  };

  if (groupIdx >= 0) {
    const group = next[groupIdx] as ToolGroupEntry;
    const toolIdx = group.tools.findIndex((entry: ToolEntryItem) => entry.toolUseId === payload.toolUseId);
    if (group.groupIds.length > 1) tool.sourceGroupId = payload.groupId;
    const previous = group.tools[toolIdx];
    if (previous?.sourceGroupId && previous.sourceGroupId !== payload.groupId) {
      // A later sibling reused an id after the groups coalesced. Separate
      // their rows before updating either call by its local id.
      const rows = group.groupIds.map((groupId): ToolGroupEntry => {
        const tools = group.tools.filter(item => (item.sourceGroupId ?? group.groupId) === groupId);
        if (groupId === payload.groupId) tools.push(tool);
        return { kind: "tool_group", groupId, groupIds: [groupId], tools,
          status: tools.some(item => item.status === "running") ? "running" : "done" };
      });
      next.splice(groupIdx, 1, ...rows);
      return next;
    }
    const tools =
      toolIdx >= 0
        ? group.tools.map((entry: ToolEntryItem, index: number) => (index === toolIdx ? tool : entry))
        : [...group.tools, tool];

    next[groupIdx] = { ...group, status: "running", tools };
    return next;
  }

  // A display row addresses each call by its local id. Keep collisions separate.
  const adjacent = next[adjacentGroupIdx];
  if (adjacent?.kind === "tool_group" && !adjacent.tools.some(item => item.toolUseId === payload.toolUseId)) {
    const group = adjacent;
    const groupIds = group.groupIds.includes(payload.groupId)
      ? group.groupIds
      : [...group.groupIds, payload.groupId];
    next[adjacentGroupIdx] = {
      ...group,
      groupIds,
      status: "running",
      tools: [
        ...group.tools.map(item => item.sourceGroupId ? item : { ...item, sourceGroupId: group.groupId }),
        { ...tool, sourceGroupId: payload.groupId },
      ],
    };
    return next;
  }

  const newGroup: ToolGroupEntry = {
    kind: "tool_group",
    groupId: payload.groupId,
    groupIds: [payload.groupId],
    status: "running",
    tools: [tool],
  };

  next.push(newGroup);
  return next;
}

export function applyToolEnd(
  entries: ChatEntry[],
  payload: {
    groupId: string;
    toolUseId: string;
    result?: string;
    isError?: boolean;
    cancelled?: boolean;
    uiPayload?: ToolEntryItem["uiPayload"];
    browserPreview?: ToolEntryItem["browserPreview"];
    safetyFilter?: ToolEntryItem["safetyFilter"];
    durationMs?: number;
    source?: ToolSource;
    category?: ToolCategory;
    pluginId?: string;
    mcpServerId?: string;
    executionPlan?: ToolEntryItem["executionPlan"];
  },
): ChatEntry[] {
  const next = [...entries];
  const groupIdx = findLastIdx(
    next,
    (entry): entry is Extract<ChatEntry, { kind: "tool_group" }> =>
      entry.kind === "tool_group" && entry.groupIds.includes(payload.groupId),
  );
  if (groupIdx < 0) {
    return entries;
  }

  const group = next[groupIdx] as ToolGroupEntry;
  const tools = group.tools.map((tool: ToolEntryItem) => {
    if (tool.toolUseId !== payload.toolUseId) return tool;
    const { startedAt: _startedAt, liveOutput: _liveOutput, liveNote: _liveNote, ...rest } = tool;
    return {
      ...rest,
      status: (payload.cancelled
        ? "cancelled"
        : payload.isError
          ? "error"
          : "done") as "done" | "error" | "cancelled",
      result: payload.result,
      ...(payload.source ? { source: payload.source } : {}),
      ...(payload.category ? { category: payload.category } : {}),
      ...(payload.pluginId ? { pluginId: payload.pluginId } : {}),
      ...(payload.mcpServerId ? { mcpServerId: payload.mcpServerId } : {}),
      ...(payload.executionPlan !== undefined
        ? { executionPlan: payload.executionPlan }
        : {}),
      ...(payload.uiPayload && { uiPayload: payload.uiPayload }),
      ...(payload.browserPreview && { browserPreview: payload.browserPreview }),
      ...(payload.safetyFilter && { safetyFilter: payload.safetyFilter }),
      ...(typeof payload.durationMs === "number" && { durationMs: payload.durationMs }),
    };
  });
  const completedTool = tools.find((tool: ToolEntryItem) => tool.toolUseId === payload.toolUseId);
  const stillRunning = tools.some((tool: ToolEntryItem) => tool.status === "running");
  next[groupIdx] = { ...group, status: stillRunning ? "running" : "done", tools };
  const answerEntry = completedTool ? askUserAnswerEntryFromTool(completedTool) : null;
  if (answerEntry && !next.some((entry) => entry.kind === "ask_user_answer" && entry.sourceToolUseId === answerEntry.sourceToolUseId)) {
    next.push(answerEntry);
  }
  return next;
}

function askUserAnswerEntryFromTool(
  tool: ToolEntryItem,
): Extract<ChatEntry, { kind: "ask_user_answer" }> | null {
  if (tool.name !== "ask_user_question") return null;
  if (!tool.result) return null;

  const parsed = safeJsonParse(tool.result);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const result = parsed as { answers?: unknown; dismissed?: unknown };
  if (result.dismissed === true) {
    return {
      kind: "ask_user_answer",
      sourceToolUseId: tool.toolUseId,
      dismissed: true,
      rows: [],
    };
  }
  if (!Array.isArray(result.answers)) return null;

  const questions = extractAskQuestions(tool.input);
  const rows = result.answers
    .map((answer, index) => {
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
      const record = answer as { choice?: unknown; choices?: unknown; freeText?: unknown };
      const selectedChoices = Array.isArray(record.choices)
        ? record.choices
            .filter((choice): choice is string => typeof choice === "string" && choice.trim().length > 0)
            .map((choice) => choice.trim())
        : [];
      const primaryChoices =
        typeof record.choice === "string" && record.choice.trim().length > 0
          ? [record.choice.trim()]
          : selectedChoices;
      const freeText =
        typeof record.freeText === "string" && record.freeText.trim().length > 0
          ? record.freeText.trim()
          : undefined;
      const value = formatAskUserAnswer(primaryChoices, freeText);
      if (!value) return null;
      return {
        label: answerLabel(questions[index], index),
        value,
      };
    })
    .filter((row): row is { label: string; value: string } => row !== null);

  if (rows.length === 0) return null;
  return {
    kind: "ask_user_answer",
    sourceToolUseId: tool.toolUseId,
    rows,
  };
}

/** Label picked and typed answers separately; return empty when neither exists. */
export function formatAskUserAnswer(choices: string[], freeText?: string): string {
  const parts: string[] = [];
  if (choices.length > 0) {
    parts.push(`${t("askUserQuestionCard.answerChoicePrefix")}: ${choices.join(", ")}`);
  }
  if (freeText && freeText.trim().length > 0) {
    parts.push(`${t("askUserQuestionCard.answerFreeTextPrefix")}: ${freeText.trim()}`);
  }
  return parts.join(" / ");
}

function extractAskQuestions(input: ToolEntryItem["input"]): Array<{ question?: string; summaryHint?: string }> {
  const raw = input?.questions;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return {};
    const record = item as { question?: unknown; summaryHint?: unknown };
    return {
      question: typeof record.question === "string" ? record.question : undefined,
      summaryHint: typeof record.summaryHint === "string" ? record.summaryHint : undefined,
    };
  });
}

function answerLabel(question: { question?: string; summaryHint?: string } | undefined, index: number): string {
  const hint = question?.summaryHint?.trim();
  if (hint) return hint;
  const text = question?.question?.trim();
  if (!text) return t("be_chatStreamState.answerLabel", { index: String(index + 1) });
  return text.length <= 14 ? text : `${text.slice(0, 13)}…`;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function findLastIdx<T>(items: T[], predicate: (value: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) {
      return index;
    }
  }
  return -1;
}

function streamingEntryIdx(entries: ChatEntry[], kind: "assistant" | "reasoning"): number {
  return findLastIdx(entries, (entry) => entry.kind === kind && !!entry.streaming);
}

function insertReasoning(entries: ChatEntry[], reasoning: ReasoningEntry): void {
  const assistantIdx = streamingEntryIdx(entries, "assistant");
  entries.splice(assistantIdx < 0 ? entries.length : assistantIdx, 0, reasoning);
}

function getAdjacentToolGroupIndex(entries: ChatEntry[]): number {
  if (entries[entries.length - 1]?.kind === "tool_group") {
    return entries.length - 1;
  }
  return -1;
}

// Share transcript frame reduction across chat surfaces; hooks retain only stream-local state.

type TurnSummaryEntry = Extract<ChatEntry, { kind: "turn_summary" }>;

/** Any real activity or closing frame supersedes the provider-status placeholder. */
export function dropPendingLlmStatusAssistant(entries: ChatEntry[]): ChatEntry[] {
  const idx = findLastIdx(
    entries,
    (entry): entry is AssistantEntry =>
      entry.kind === "assistant" &&
      entry.streaming === true &&
      entry.phase === "status",
  );
  if (idx < 0) return entries;
  return [...entries.slice(0, idx), ...entries.slice(idx + 1)];
}

export function applyReasoningDelta(entries: ChatEntry[], thought: string, arrival?: ReasoningArrival): ChatEntry[] {
  return upsertStreamingReasoning(dropPendingLlmStatusAssistant(entries), thought, arrival);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseUsageByModel(value: unknown): TurnSummaryEntry["usageByModel"] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = value.flatMap((segment) => {
    if (!segment || typeof segment !== "object") return [];
    const s = segment as {
      vendorProvider?: unknown;
      vendorModel?: unknown;
      pricing?: unknown;
      tokenUsage?: {
        inputTokens?: unknown;
        outputTokens?: unknown;
        cacheReadTokens?: unknown;
        cacheWriteTokens?: unknown;
        reasoningTokens?: unknown;
      };
    };
    if (!isLLMVendor(s.vendorProvider) || typeof s.vendorModel !== "string" || s.vendorModel.length === 0) return [];
    const usage = s.tokenUsage;
    if (!usage || !isFiniteNonNegative(usage.inputTokens) || !isFiniteNonNegative(usage.outputTokens)) {
      return [];
    }
    const pricing = parseResolvedModelPricing(s.pricing);
    return [{
      vendorProvider: s.vendorProvider,
      vendorModel: s.vendorModel,
      ...(pricing !== undefined ? { pricing } : {}),
      tokenUsage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(isFiniteNonNegative(usage.cacheReadTokens) ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(isFiniteNonNegative(usage.cacheWriteTokens) ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(isFiniteNonNegative(usage.reasoningTokens) ? { reasoningTokens: usage.reasoningTokens } : {}),
      },
    }];
  });
  return parsed.length > 0 ? parsed : undefined;
}

/** Reject summary totals missing finite non-negative counts. */
export function parseTurnSummaryEvent(ev: ChatStreamEvent): Pick<
  TurnSummaryEntry,
  | "endedByEndTurn"
  | "turnDurationMs"
  | "toolCount"
  | "cumulativeToolMs"
  | "tokensIn"
  | "freshInputTokens"
  | "tokensOut"
  | "vendorProvider"
  | "vendorModel"
  | "usageByModel"
  | "subscriptionUsage"
> | null {
  if (ev.type !== "turn_summary") return null;
  const { turnDurationMs, toolCount, cumulativeToolMs, tokensIn, freshInputTokens, tokensOut, vendorProvider, vendorModel } = ev;
  if (
    !isFiniteNonNegative(turnDurationMs) ||
    !isFiniteNonNegative(toolCount) ||
    !isFiniteNonNegative(cumulativeToolMs) ||
    !isFiniteNonNegative(tokensIn) ||
    !isFiniteNonNegative(freshInputTokens) ||
    !isFiniteNonNegative(tokensOut)
  ) {
    return null;
  }
  const usageByModel = parseUsageByModel(ev.usageByModel);
  const subscriptionUsage = normalizeSubscriptionUsageList(ev.subscriptionUsage);
  return {
    ...(ev.endedByEndTurn === true ? { endedByEndTurn: true as const } : {}),
    turnDurationMs,
    toolCount,
    cumulativeToolMs,
    tokensIn,
    freshInputTokens,
    tokensOut,
    ...(isLLMVendor(vendorProvider) ? { vendorProvider } : {}),
    ...(typeof vendorModel === "string" && vendorModel.length > 0 ? { vendorModel } : {}),
    ...(usageByModel !== undefined ? { usageByModel } : {}),
    ...(subscriptionUsage !== undefined ? { subscriptionUsage } : {}),
  };
}

const TRANSCRIPT_FRAME_TYPES: ReadonlySet<ChatStreamEvent["type"]> = new Set<ChatStreamEvent["type"]>([
  "guidance_injected",
  "guidance_dropped",
  "permission_review",
  "tool_start",
  "tool_output",
  "tool_end",
  "turn_summary",
  "compact_notice",
]);

export function isTranscriptFrame(ev: ChatStreamEvent): boolean {
  return TRANSCRIPT_FRAME_TYPES.has(ev.type);
}

export function isNewerChatStream(event: ChatStreamEvent, lastStreamId: number): boolean {
  return typeof event.streamId === "number" && event.streamId > lastStreamId;
}

export type AssistantRoundState = {
  streamId: number | undefined;
  highestCommittedRound: number;
  openRound: number | null;
};

// Only presentation needs to remember the answer that is visible while Stop runs.
export type AssistantRoundView = AssistantRoundState & {
  pendingStop?: { messageId: string | undefined };
};

/** Advance the owned assistant stream. Legacy deltas omit the index of the first round. */
export function advanceAssistantRound(
  state: AssistantRoundState,
  event: Pick<ChatStreamEvent, "type" | "streamId" | "roundIndex">,
): AssistantRoundState | null {
  const roundIndex = event.roundIndex ?? state.openRound ?? state.highestCommittedRound + 1;
  if (event.streamId !== state.streamId || !Number.isSafeInteger(roundIndex)
    || roundIndex <= state.highestCommittedRound || (state.openRound !== null && roundIndex !== state.openRound)) return null;
  return event.type === "assistant_round"
    ? { ...state, highestCommittedRound: roundIndex, openRound: null }
    : { ...state, openRound: roundIndex };
}

/** Tool events have their own identities and can follow the assistant commit that requested them. */
export function acceptAssistantRoundFrame(
  event: ChatStreamEvent,
  state: { current: AssistantRoundView | null },
  boundaries: TranscriptBoundaries,
  updateEntries: (update: (entries: ChatEntry[]) => ChatEntry[]) => void,
  streamedThought: string,
): boolean {
  if (event.type !== "text_delta" && event.type !== "text_replaced" && event.type !== "reasoning_delta" && event.type !== "assistant_round") return boundaries.accept(event);
  const round: AssistantRoundView = state.current ?? { streamId: event.streamId, highestCommittedRound: -1, openRound: null };
  // A new round after Stop must identify itself. An unindexed late frame cannot revise a committed answer.
  if (round.pendingStop && event.roundIndex === undefined) return false;
  // A provider retry can replace the current draft only while its round is still open.
  if (event.type === "text_replaced" && round.openRound === null) return false;
  const next = advanceAssistantRound(round, event);
  if (!next || !boundaries.accept(event)) return false;
  const pendingStop = event.type === "assistant_round" && event.stopReason === "end_turn" && !event.hasToolCalls
    && !event.continuesForGuidance && (visibleRoundText(event.text ?? "") || !(event.thought ?? streamedThought).trim())
    ? { messageId: event.messageId }
    : undefined;
  state.current = { ...next, pendingStop };
  const messageId = round.pendingStop?.messageId;
  if (messageId !== undefined) {
    updateEntries((entries) => entries.map((entry) => entry.kind === "assistant" && entry.messageId === messageId
      ? { ...entry, phase: "work" }
      : entry));
  }
  return true;
}

export function applyAssistantStatus(entries: ChatEntry[], message: string, round: AssistantRoundView | null): ChatEntry[] {
  return round?.pendingStop ? entries : upsertStreamingAssistant(entries, message, "status");
}

type AssistantRoundSettlement =
  | { type: "error"; message: string; systemNotice?: AssistantEntry["systemNotice"]; noticePaneTabId?: string; failureCategory?: TurnFailureCategory }
  | { type: "done"; route?: "command"; interrupted?: boolean; interruptedBy?: InterruptionSource };

function visibleRoundText(rawText: string): string {
  const { cleanedText } = detectFromStream(rawText);
  return cleanedText.trim().length > 0 ? cleanedText : "";
}

export function commitAssistantRound(entries: ChatEntry[], event: ChatStreamEvent, thought: string): ChatEntry[] {
  const text = visibleRoundText(event.text ?? "");
  return finalizeStreamingAssistant(finalizeStreamingReasoning(entries, event.thought ?? thought), text, {
    phase: text && event.stopReason === "end_turn" && !event.hasToolCalls ? "final" : "work",
    overrideText: text,
    messageId: event.messageId,
    interrupted: false,
  });
}

/** Settle the live draft and leave prior committed rounds and tool rows intact. */
export function settleAssistantRound(
  entries: ChatEntry[],
  rawText: string,
  thought: string,
  outcome: AssistantRoundSettlement,
): ChatEntry[] {
  const text = visibleRoundText(rawText);
  if (outcome.type === "error") {
    return setAssistantError(entries, outcome.message, thought, outcome.systemNotice, outcome.noticePaneTabId, text, outcome.failureCategory);
  }
  const next = dropPendingLlmStatusAssistant(entries);
  if (!rawText && !thought && !outcome.interrupted) return next;
  return finalizeStreamingAssistant(finalizeStreamingReasoning(next, thought), text, {
    overrideText: text,
    route: outcome.route,
    phase: text || !outcome.interrupted ? "final" : undefined,
    interrupted: outcome.interrupted,
    interruptedBy: outcome.interruptedBy,
  });
}

/** Record identities before scheduling renderer updates, including rounds that produce no visible row. */
export class TranscriptBoundaries {
  private streamId: number | undefined;
  private applied = new Set<string>();

  accept(event: ChatStreamEvent): boolean {
    const identity = event.type === "assistant_round"
      ? (event.messageId ?? event.roundIndex)
      : event.type === "guidance_injected" && event.roundBoundary ? event.messageId : undefined;
    if (identity === undefined) return true;
    if (event.streamId !== this.streamId) {
      this.streamId = event.streamId;
      this.applied.clear();
    }
    const key = `${event.type}:${identity}`;
    if (this.applied.has(key)) return false;
    this.applied.add(key);
    return true;
  }

  clear(): void {
    this.applied.clear();
  }
}

/** Ignore invalid or unowned frames; text and closing branches retain hook-local state. */
export function applyTranscriptFrame(entries: ChatEntry[], ev: ChatStreamEvent): ChatEntry[] {
  switch (ev.type) {
    case "guidance_dropped": {
      if (!ev.text) return entries;
      return [...entries, { kind: "system", text: guidanceDropNotice(ev.guidanceDropReason, stagedEnvelopeCard(ev.text)?.summary ?? ev.text) }];
    }
    case "guidance_injected": {
      if (typeof ev.text !== "string" || ev.text.length === 0) return entries;
      const report = ev.subAgentReport;
      // The card a reload rebuilds from the same row: another surface's message never reads as the user's own words.
      const card = report || ev.steering ? null : stagedEnvelopeCard(ev.text);
      const row: ChatEntry = card ? {
        kind: "imported_trigger",
        sessionId: crypto.randomUUID(),
        source: card.source,
        prompt: card.prompt,
        summary: card.summary,
        toolCallCount: 0,
        importedAt: new Date().toISOString(),
        ...(typeof ev.messageId === "string" ? { messageId: ev.messageId } : {}),
      } : {
        kind: "user",
        text: ev.text,
        createdAt: Date.now(),
        ...(typeof ev.messageId === "string" ? { messageId: ev.messageId } : {}),
        ...(report ? { injectHint: "sub-agent", ...(report.title !== undefined ? { subAgentTitle: report.title } : {}) }
          : ev.steering ? { steering: true } : { injectHint: "queue" }),
      };
      if (!ev.roundBoundary) return [...entries, row];
      const segmentStart = findLastIdx(entries, isTurnStartEntry);
      const firstDraft = entries.findIndex((entry, index) => index > segmentStart
        && (entry.kind === "assistant" || entry.kind === "reasoning") && entry.streaming);
      if (firstDraft < 0) return [...entries, row];
      return [...entries.slice(0, firstDraft), row, ...entries.slice(firstDraft)];
    }
    case "permission_review": {
      if (!ev.reviewStatus || !ev.name || !ev.groupId || ev.toolUseId === undefined) return entries;
      const { reviewStatus, name, toolCategory, source, groupId, toolUseId, displayOrder = 0, verdictLevel, reason, approvalPurpose } = ev;
      return upsertPermissionReview(dropPendingLlmStatusAssistant(entries), {
        status: reviewStatus,
        toolName: name,
        groupId,
        toolUseId,
        displayOrder,
        ...(toolCategory ? { toolCategory } : {}),
        ...(source ? { source } : {}),
        ...(verdictLevel ? { verdictLevel } : {}),
        ...(reason ? { reason } : {}),
        ...(approvalPurpose ? { approvalPurpose } : {}),
      });
    }
    case "tool_start": {
      if (!ev.name || !ev.groupId || ev.toolUseId === undefined) return entries;
      const { groupId, toolUseId, displayOrder = 0, name, input, source, toolCategory, pluginId, mcpServerId } = ev;
      return applyToolStart(dropPendingLlmStatusAssistant(entries), {
        groupId,
        toolUseId,
        displayOrder,
        name,
        input,
        ...(source ? { source } : {}),
        ...(toolCategory ? { category: toolCategory } : {}),
        ...(pluginId ? { pluginId } : {}),
        ...(mcpServerId ? { mcpServerId } : {}),
      });
    }
    case "tool_output": {
      if (!ev.groupId || ev.toolUseId === undefined || typeof ev.text !== "string") return entries;
      return applyToolOutput(entries, { groupId: ev.groupId, toolUseId: ev.toolUseId, text: ev.text, ...(ev.note === true ? { note: true as const } : {}) });
    }
    case "tool_end": {
      if (!ev.name || !ev.groupId || ev.toolUseId === undefined) return entries;
      const { groupId, toolUseId, result, isError, cancelled, uiPayload, browserPreview, safetyFilter, durationMs, source, toolCategory, pluginId, mcpServerId, executionPlan } = ev;
      return applyToolEnd(entries, {
        groupId,
        toolUseId,
        result,
        isError,
        ...(cancelled ? { cancelled: true } : {}),
        uiPayload,
        ...(browserPreview ? { browserPreview } : {}),
        ...(safetyFilter ? { safetyFilter } : {}),
        durationMs,
        ...(source ? { source } : {}),
        ...(toolCategory ? { category: toolCategory } : {}),
        ...(pluginId ? { pluginId } : {}),
        ...(mcpServerId ? { mcpServerId } : {}),
        ...(executionPlan !== undefined ? { executionPlan } : {}),
      });
    }
    case "turn_summary": {
      const summary = parseTurnSummaryEvent(ev);
      if (!summary) {
        console.warn("Malformed turn_summary stream event ignored", ev);
        return entries;
      }
      return [
        ...entries,
        {
          kind: "turn_summary",
          ...summary,
          ...(ev.cacheReadTokens !== undefined ? { cacheReadTokens: ev.cacheReadTokens } : {}),
          ...(ev.cacheWriteTokens !== undefined ? { cacheWriteTokens: ev.cacheWriteTokens } : {}),
          ...(ev.breakdown ? { breakdown: ev.breakdown } : {}),
        },
      ];
    }
    case "compact_notice": {
      const estimatedAfter = ev.estimatedAfter;
      const checkpointEntry = {
        kind: "checkpoint" as const,
        removedMessages: ev.removedMessages ?? 0,
        freedTokens: ev.freedTokens ?? 0,
        ...(ev.trigger ? { trigger: ev.trigger } : {}),
        ...(ev.summary ? { summary: ev.summary } : {}),
        ...(ev.compactNum !== undefined ? { compactNum: ev.compactNum } : {}),
        ...(ev.summaryCounts !== undefined ? { summaryCounts: ev.summaryCounts } : {}),
        ...(ev.compactStatus !== undefined ? { compactStatus: ev.compactStatus } : {}),
        ...(ev.truncatedDir !== undefined ? { truncatedDir: ev.truncatedDir } : {}),
      };
      if (typeof estimatedAfter !== "number" || estimatedAfter < 0) return [...entries, checkpointEntry];
      return [
        ...entries,
        checkpointEntry,
        { kind: "context_usage" as const, tokensIn: estimatedAfter, source: "compact-estimate" as const },
      ];
    }
    default:
      return entries;
  }
}
