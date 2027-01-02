import { isInterruptionSource } from "../../../shared/host-exit-abort.js";
import {
  applyToolEnd,
  applyToolStart,
  EMPTY_ASSISTANT_RESPONSE_TEXT,
  finalizeStreamingAssistant,
  finalizeStreamingReasoning,
  normalizeSubscriptionUsageList,
  upsertPermissionReview,
  type ChatEntry,
} from "../../../lib/chat-stream-state.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import type { SerializedHistoryMessage } from "../../../shared/chat-history.js";
import { parseResolvedModelPricing, recordedUsageSegmentPricing } from "../../../shared/model-pricing.js";
import {
  isStagedTurnSource,
  STAGED_CARD_SUMMARY_CAP,
  stagedEnvelopeCard,
} from "../../../shared/staged-origins.js";

export type PersistedHistoryMessage = SerializedHistoryMessage;

const HISTORY_GROUP = "hist-tools-";

// EnterScope remembers every arrival until the session changes. Replayed groups
// are never live arrivals, including when a page is read back after eviction.
export function toolArrivalId(entry: ChatEntry): string | undefined {
  if (entry.kind !== "tool_group" && entry.kind !== "permission_review") return;
  if (entry.groupId.startsWith(HISTORY_GROUP)) return;
  return entry.kind === "tool_group" ? `tool:${entry.groupId}` : `review:${entry.toolUseId}`;
}

// Preserve structural work without empty answer bubbles; carry persisted timestamps, summaries and checkpoint metadata
// through reload.
export function historyToEntries(
  messages: PersistedHistoryMessage[],
): ChatEntry[] {
  let out: ChatEntry[] = [];
  let fallbackGroupId: string | null = null;
  const toolGroupByUseId = new Map<string, string>();
  // Results carry a call id but no original group. Once outstanding calls
  // overlap, none of their results can prove which synthetic group owns it.
  const outstanding = new Map<string, { count: number; ambiguous: boolean }>();
  const toolOrderByGroupId = new Map<string, number>();
  let latestCheckpointCreatedAt: number | null = null;

  for (const [position, m] of messages.entries()) {
    if (m.role === "tool_result") {
      const toolUseId = m.toolUseId ?? `hist-tool-${m.index}`;
      const pending = outstanding.get(toolUseId);
      if (pending && --pending.count === 0) outstanding.delete(toolUseId);
      const existingGroupId = toolGroupByUseId.get(toolUseId);
      const groupId: string =
        existingGroupId ?? fallbackGroupId ?? `${HISTORY_GROUP}${m.index}`;
      if (!existingGroupId) {
        fallbackGroupId = groupId;
        const isNewGroup = !toolOrderByGroupId.has(groupId);
        const displayOrder = nextToolOrder(toolOrderByGroupId, groupId);
        out = replayToolStart(out, {
          groupId,
          toolUseId,
          name: m.toolName ?? "tool",
          displayOrder,
        }, isNewGroup);
        toolGroupByUseId.set(toolUseId, groupId);
      }
      out = replayToolEnd(out, {
        groupId,
        toolUseId,
        result: textContent(m.content),
        isError: m.isError,
        ...(m.toolDisplay?.cancelled ? { cancelled: true } : {}),
        ...(m.toolDisplay?.safetyFilter ? { safetyFilter: m.toolDisplay.safetyFilter } : {}),
        ...(m.toolDisplay?.durationMs !== undefined
          ? { durationMs: m.toolDisplay.durationMs }
          : {}),
      });
      if (m.permissionReview) {
        out = upsertPermissionReview(out, {
          status: m.permissionReview.status,
          toolName: m.toolName ?? "tool",
          groupId: pending?.ambiguous ? "" : groupId,
          toolUseId,
          ...(m.permissionReview.verdictLevel
            ? { verdictLevel: m.permissionReview.verdictLevel }
            : {}),
          ...(m.permissionReview.reason ? { reason: m.permissionReview.reason } : {}),
        });
      }
      continue;
    }
    fallbackGroupId = null;
    if (m.role === "user") {
      // The host's stored re-prompt is model input, not something the user said; the live stream never showed it either.
      // Host re-prompts the live view never shows: the reasoning nudge and stop-hook feedback.
      if (m.reasoningNudge === true || m.hostInput === "stop-hook-feedback") continue;
      // Compact-boundary marker — rebuild a CheckpointDivider rather than a normal user bubble so the visual matches what a live
      // structured-compact turn would have rendered.
      if (m.checkpointMeta) {
        latestCheckpointCreatedAt =
          typeof m.createdAt === "number" && Number.isFinite(m.createdAt)
            ? m.createdAt
            : Number.MAX_SAFE_INTEGER;
        out.push({
          kind: "checkpoint",
          removedMessages: m.checkpointMeta.removedMessages,
          freedTokens: m.checkpointMeta.freedTokens,
          ...(m.checkpointMeta.summaryCounts !== undefined ? { summaryCounts: m.checkpointMeta.summaryCounts } : {}),
          ...(m.checkpointMeta.compactNum !== undefined
            ? { compactNum: m.checkpointMeta.compactNum }
            : {}),
          ...(m.checkpointMeta.trigger
            ? { trigger: m.checkpointMeta.trigger }
            : {}),
          ...(m.checkpointMeta.compactStatus
            ? { compactStatus: m.checkpointMeta.compactStatus }
            : {}),
          ...(m.checkpointMeta.summary !== undefined
            ? { summary: m.checkpointMeta.summary }
            : {}),
          ...(m.checkpointMeta.truncatedDir !== undefined
            ? { truncatedDir: m.checkpointMeta.truncatedDir }
            : {}),
        });
        if (
          typeof m.checkpointMeta.contextTokensAfter === "number" &&
          Number.isFinite(m.checkpointMeta.contextTokensAfter) &&
          m.checkpointMeta.contextTokensAfter > 0
        ) {
          out.push({
            kind: "context_usage",
            tokensIn: Math.floor(m.checkpointMeta.contextTokensAfter),
            source: "compact-estimate",
          });
        }
        continue;
      }
      const importedTrigger = importedTriggerFromMessage(m);
      if (importedTrigger) {
        if (m.messageId !== undefined) importedTrigger.messageId = m.messageId;
        out.push(importedTrigger);
        continue;
      }
      out.push({
        kind: "user",
        text: visibleUserText(m),
        // Reload parity with the live `guidance_injected` frame: a persisted child delivery rebuilds as the sub-agent report box,
        // never as a plain user bubble that reads as if the user pasted the envelope.
        ...(m.subAgentReport
          ? {
              injectHint: "sub-agent" as const,
              ...(m.subAgentReport.title !== undefined
                ? { subAgentTitle: m.subAgentReport.title }
                : {}),
            }
          // Reload parity with the live frames: delivered guidance carries its delivery badge, and an agent's turn input
          // its origin badge; neither reads as a plain user bubble.
          : m.hostInput === "guidance" && m.steering !== true
            ? { injectHint: "queue" as const }
            : m.hostInput === "agent-message"
              ? { origin: "agent-message" }
              : {}),
        ...(m.failedTurn === true ? { failedTurn: true as const } : {}),
        ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
        ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
        ...(m.steering === true ? { steering: true as const } : {}),
        ...(m.resumesInterruptedTurn === true ? { resumesInterruptedTurn: true as const } : {}),
        restored: true,
      });
    } else if (m.role === "assistant") {
      const text = textContent(m.content);
      const cleanedText = detectFromStream(text).cleanedText;
      const visibleText =
        cleanedText.trim().length > 0
          ? cleanedText
          : text.trim().length > 0
            ? EMPTY_ASSISTANT_RESPONSE_TEXT
            : "";
      // Replayed rows have no pending streams. Finalize only this round so
      // the live reducers never copy or search the settled history.
      const round = finalizeStreamingReasoning([], m.thought ?? "");
      out.push(...finalizeStreamingAssistant(round, visibleText, {
        // Stamp restored assistant entries here so replayed system notices are not presented as fresh errors.
        restored: true,
        // The text a failed round had shown stays an answer above its error notice, as in the live view.
        ...(m.systemNotice === undefined && !m.toolCalls?.length && messages[position + 1]?.systemNotice !== undefined
          ? { phase: "final" as const }
          : {}),
        ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
        ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
        ...(isReplayableSystemNotice(m.systemNotice)
          ? { systemNotice: m.systemNotice }
          : {}),
        ...(m.interrupted === true ? { interrupted: true } : {}),
        ...(m.interrupted === true && isInterruptionSource(m.interruptedBy)
          ? { interruptedBy: m.interruptedBy }
          : {}),
      }));

      if (m.toolCalls?.length) {
        const groupId = `${HISTORY_GROUP}${m.index}`;
        fallbackGroupId = groupId;
        m.toolCalls.forEach((toolCall, displayOrder) => {
          const prior = outstanding.get(toolCall.id);
          outstanding.set(toolCall.id, { count: (prior?.count ?? 0) + 1, ambiguous: !!prior });
          toolGroupByUseId.set(toolCall.id, groupId);
          const isNewGroup = !toolOrderByGroupId.has(groupId);
          toolOrderByGroupId.set(groupId, displayOrder + 1);
          out = replayToolStart(out, {
            groupId,
            toolUseId: toolCall.id,
            name: toolCall.name,
            displayOrder,
            input: toolCall.input,
            source: toolCall.source,
            category: toolCall.category,
            pluginId: toolCall.pluginId,
            mcpServerId: toolCall.mcpServerId,
          }, isNewGroup);
        });
      }

      // Turn-final assistant — emit a turn_summary ChatEntry so the renderer shows real token / duration totals on reload. Only
      // the turn-final assistant carries `turnSummary` (attached by ConversationLoop right after onTurnSummary fires).
      if (
        m.turnSummary &&
        !isPreservedPreCompactTurn(m, latestCheckpointCreatedAt)
      ) {
        const subscriptionUsage = normalizeSubscriptionUsageList(m.turnSummary.subscriptionUsage);
        const primary = {
          vendorProvider: m.turnSummary.vendorProvider,
          vendorModel: m.turnSummary.vendorModel,
          pricing: parseResolvedModelPricing(m.turnSummary.modelSettings?.pricing),
        };
        const recordedSegments = m.turnSummary.usageByModel;
        const cacheRead = m.turnSummary.cacheReadTokens ?? 0;
        const cacheWrite = m.turnSummary.cacheWriteTokens ?? 0;
        const usageByModel = primary.pricing === undefined ? recordedSegments
          : recordedSegments?.length
          ? recordedSegments.map((segment) => {
              if (segment.pricing !== undefined) return segment;
              const pricing = recordedUsageSegmentPricing(segment, primary);
              return pricing === undefined ? segment : { ...segment, pricing };
            })
          // A turn recorded before per-request segments is one request on its recorded
          // route: its totals take the turn's own price snapshot, as Usage reads it.
          : primary.vendorProvider !== undefined && primary.vendorModel !== undefined && subscriptionUsage === undefined
          ? [{
              vendorProvider: primary.vendorProvider,
              vendorModel: primary.vendorModel,
              pricing: primary.pricing,
              tokenUsage: {
                // Request usage counts cached tokens inside the prompt.
                inputTokens: m.turnSummary.freshInputTokens + cacheRead + cacheWrite,
                outputTokens: m.turnSummary.tokensOut,
                ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
                ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
              },
            }]
          : recordedSegments;
        out.push({
          kind: "turn_summary",
          ...(m.turnSummary.endedByEndTurn === true ? { endedByEndTurn: true as const } : {}),
          turnDurationMs: m.turnSummary.turnDurationMs,
          toolCount: m.turnSummary.toolCount,
          cumulativeToolMs: m.turnSummary.cumulativeToolMs,
          tokensIn: m.turnSummary.tokensIn,
          freshInputTokens: m.turnSummary.freshInputTokens,
          tokensOut: m.turnSummary.tokensOut,
          ...(m.turnSummary.cacheReadTokens !== undefined
            ? { cacheReadTokens: m.turnSummary.cacheReadTokens }
            : {}),
          ...(m.turnSummary.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: m.turnSummary.cacheWriteTokens }
            : {}),
          ...(m.turnSummary.vendorProvider !== undefined
            ? { vendorProvider: m.turnSummary.vendorProvider }
            : {}),
          ...(m.turnSummary.vendorModel !== undefined
            ? { vendorModel: m.turnSummary.vendorModel }
            : {}),
          ...(usageByModel !== undefined
            ? { usageByModel }
            : {}),
          ...(subscriptionUsage !== undefined ? { subscriptionUsage } : {}),
          ...(m.turnSummary.breakdown
            ? { breakdown: m.turnSummary.breakdown }
            : {}),
        });
      }
    }
  }
  return out;
}

// Replayed tool rows usually create or update the tail group; run shared
// reducers on that slice and fall back to the full list for older groups or answers.
function replayToolStart(
  out: ChatEntry[],
  payload: Parameters<typeof applyToolStart>[1],
  isNewGroup: boolean,
): ChatEntry[] {
  const last = out[out.length - 1];
  if (last?.kind === "tool_group" && (isNewGroup || last.groupIds.includes(payload.groupId))) {
    out.splice(out.length - 1, 1, ...applyToolStart([last], payload));
    return out;
  }
  if (isNewGroup) {
    out.push(...applyToolStart([], payload));
    return out;
  }
  return applyToolStart(out, payload);
}

function replayToolEnd(
  out: ChatEntry[],
  payload: Parameters<typeof applyToolEnd>[1],
): ChatEntry[] {
  const last = out[out.length - 1];
  if (last?.kind === "tool_group" && last.groupIds.includes(payload.groupId)) {
    const updated = applyToolEnd([last], payload);
    if (updated.length === 1 && updated[0]) {
      out[out.length - 1] = updated[0];
      return out;
    }
  }
  return applyToolEnd(out, payload);
}

function isPreservedPreCompactTurn(
  message: PersistedHistoryMessage,
  latestCheckpointCreatedAt: number | null,
): boolean {
  if (latestCheckpointCreatedAt === null) return false;
  if (
    typeof message.createdAt !== "number" ||
    !Number.isFinite(message.createdAt)
  ) {
    return true;
  }
  return message.createdAt <= latestCheckpointCreatedAt;
}

function nextToolOrder(
  orderByGroupId: Map<string, number>,
  groupId: string,
): number {
  const next = orderByGroupId.get(groupId) ?? 0;
  orderByGroupId.set(groupId, next + 1);
  return next;
}

function textContent(content: PersistedHistoryMessage["content"]): string {
  return content;
}

function visibleUserText(message: PersistedHistoryMessage): string {
  if (message.displayText !== undefined) return message.displayText;
  return textContent(message.content);
}

function importedTriggerFromMessage(
  message: PersistedHistoryMessage,
): Extract<ChatEntry, { kind: "imported_trigger" }> | null {
  if (message.importedTrigger) {
    if (!isStagedTurnSource(message.importedTrigger.source)) return null;
    return {
      kind: "imported_trigger",
      sessionId: message.importedTrigger.sessionId,
      source: message.importedTrigger.source,
      prompt: message.importedTrigger.prompt,
      summary: message.importedTrigger.summary.slice(0, STAGED_CARD_SUMMARY_CAP),
      toolCallCount: message.importedTrigger.toolCallCount,
      importedAt: message.importedTrigger.importedAt,
    };
  }
  // Older rows carry no `importedTrigger` meta, so provenance is recovered
  // from the envelope still present in the content — for whichever staged
  // kind wrote it. A CLOSED envelope is required: a truncated one is text
  // the user can see, not a provenance claim worth rendering as a card.
  // Guidance delivered during a turn carries a header for the model, so its envelope is read from the text shown to the user.
  const card = stagedEnvelopeCard(message.hostInput === "guidance" ? visibleUserText(message) : textContent(message.content));
  if (!card) return null;
  return {
    kind: "imported_trigger",
    sessionId: `history-imported-${message.index}`,
    source: card.source,
    prompt: card.prompt,
    summary: card.summary,
    toolCallCount: 0,
    importedAt:
      message.createdAt !== undefined
        ? new Date(message.createdAt).toISOString()
        : new Date(0).toISOString(),
  };
}

function isReplayableSystemNotice(
  value: PersistedHistoryMessage["systemNotice"],
): value is Exclude<
  NonNullable<PersistedHistoryMessage["systemNotice"]>,
  "interrupted"
> {
  return value === "context-error" || value === "stream-error";
}

/** Offer Continue only for restored interrupted history: resume saved host-exit work, or rerun a saved question with no
 * answer; live failures do not qualify. */
export function interruptedTurnOffer(entries: readonly ChatEntry[]): "resume" | "rerun" | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === "assistant") {
      return entry.interrupted === true && entry.interruptedBy === "host-exit" ? "resume" : null;
    }
    if (entry.kind === "user") {
      return entry.restored === true && entry.injectHint === undefined ? "rerun" : null;
    }
  }
  return null;
}
