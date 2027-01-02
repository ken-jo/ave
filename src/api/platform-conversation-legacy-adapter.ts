// Adapt the canonical semantic timeline to legacy IPC and SSE frames.
import { CHANNELS } from "../contract/app-contract.js";
import type { ChatStreamTextReplacement } from "../lib/chat-stream-state.js";
import { createStreamBroadcaster } from "./stream-broadcaster.js";
import { createPlatformTurnId } from "../engine/conversation-platform-protocol.js";
import type {
  LegacyChatStreamSink,
  PlatformConversationEvent,
  PlatformConversationEventEnvelope,
  PlatformConversationTimeline,
} from "../engine/conversation-platform-protocol.js";

export interface LegacyChatStreamEventSource {
  subscribe(fn: LegacyChatStreamSink): () => void;
  subscriberCount(): number;
}

interface LegacyChatStreamProjectionOptions {
  readonly streamId?: number;
  readonly sessionId?: string;
  readonly streamChannel?: string;
  readonly fallbackChannel?: string;
  /** Live renderer delivery may carry the owner-only answer identity. */
  readonly answerConversationId?: string;
}

interface LegacyChatStreamFrame {
  readonly channel: string;
  readonly payload: Record<string, unknown>;
}

type CompletedRound = Extract<PlatformConversationEvent, { kind: "assistant.round.completed" }>["round"];

// The ordered host stream commits a round before running its tools or starting the next provider round.
function createLegacyRoundProjection() {
  let completed: CompletedRound | undefined;
  const toolRounds = new Map<string, number>();
  return (event: PlatformConversationEvent, options: LegacyChatStreamProjectionOptions) => {
    if (event.kind === "turn.started") {
      completed = undefined;
      toolRounds.clear();
    }
    if (event.kind === "assistant.round.completed") completed = event.round;
    const nextRoundIndex = completed === undefined ? undefined : completed.roundIndex + 1;
    let toolRoundIndex: number | undefined;
    const tool = "tool" in event ? event.tool : event.kind === "permission.reviewed" ? event.review.tool : undefined;
    if (tool) {
      const key = JSON.stringify([tool.groupId, tool.toolUseId]);
      toolRoundIndex = toolRounds.get(key);
      if (toolRoundIndex === undefined && (event.kind === "tool.started" || event.kind === "permission.reviewed")) {
        toolRoundIndex = completed?.hasToolCalls ? completed.roundIndex : nextRoundIndex ?? 0;
        toolRounds.set(key, toolRoundIndex);
      }
    }
    return projectPlatformConversationEventToLegacyChatFrame(event, options, nextRoundIndex, toolRoundIndex);
  };
}

// Keep legacy event names and numeric stream ids confined to this adapter.
function projectPlatformConversationEventToLegacyChatFrame(
  event: PlatformConversationEvent,
  options: LegacyChatStreamProjectionOptions,
  nextRoundIndex?: number,
  toolRoundIndex?: number,
): LegacyChatStreamFrame | undefined {
  const streamChannel = options.streamChannel ?? CHANNELS.chat.stream;
  const fallbackChannel = options.fallbackChannel ?? CHANNELS.chat.fallback;
  const withStreamId = (payload: Record<string, unknown>): Record<string, unknown> => (
    options.streamId === undefined ? payload : { streamId: options.streamId, ...payload }
  );

  switch (event.kind) {
    case "turn.started":
      return event.replayState === "pending"
        ? streamFrame(streamChannel, withStreamId({ type: "turn_started", replayState: event.replayState }))
        : undefined;
    case "user.message":
      return streamFrame(streamChannel, withStreamId({
        type: "user_message",
        ...(event.replayState ? { replayState: event.replayState, replacesMessageId: event.ownerDetail.replacesMessageId } : {}),
        text: event.ownerDetail.text,
        origin: event.origin,
        messageId: event.ownerDetail.messageId,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(event.ownerDetail.sendRequestId !== undefined ? { sendRequestId: event.ownerDetail.sendRequestId } : {}),
        ...(event.ownerDetail.queueDelivery ? { queueDelivery: event.ownerDetail.queueDelivery } : {}),
        ...(event.ownerDetail.hostSubmitted
          ? { hostSubmitted: event.ownerDetail.hostSubmitted }
          : {}),
      }));
    case "assistant.reasoning.delta":
      return streamFrame(streamChannel, withStreamId({
        type: "reasoning_delta",
        text: event.ownerDetail.text,
        ...(nextRoundIndex === undefined ? {} : { roundIndex: nextRoundIndex }),
      }));
    case "assistant.text.delta":
      return streamFrame(streamChannel, withStreamId({
        type: "text_delta",
        text: event.text,
        ...(nextRoundIndex === undefined ? {} : { roundIndex: nextRoundIndex }),
      }));
    case "assistant.text.replaced":
      return streamFrame(streamChannel, withStreamId({
        type: "text_replaced",
        text: event.ownerDetail.text,
        ...(nextRoundIndex === undefined ? {} : { roundIndex: nextRoundIndex }),
      } satisfies ChatStreamTextReplacement));
    case "assistant.round.completed":
      return streamFrame(streamChannel, withStreamId({
        type: "assistant_round",
        messageId: event.round.ownerDetail.messageId,
        roundIndex: event.round.roundIndex,
        text: event.round.text,
        thought: event.round.ownerDetail.thought,
        stopReason: event.round.stopReason,
        hasToolCalls: event.round.hasToolCalls,
        ...(event.round.continuesForGuidance ? { continuesForGuidance: true as const } : {}),
      }));
    case "tool.started":
      return streamFrame(streamChannel, withStreamId({
        type: "tool_start",
        ...(toolRoundIndex === undefined ? {} : { roundIndex: toolRoundIndex }),
        ...legacyToolReference(event.tool),
        input: event.ownerDetail.input,
      }));
    case "tool.completed":
      return streamFrame(streamChannel, withStreamId({
        type: "tool_end",
        ...(toolRoundIndex === undefined ? {} : { roundIndex: toolRoundIndex }),
        ...legacyToolReference(event.tool),
        result: event.ownerDetail.result,
        isError: event.isError,
        ...(event.cancelled ? { cancelled: true } : {}),
        ...(event.ownerDetail.executionPlan === undefined
          ? {}
          : { executionPlan: event.ownerDetail.executionPlan }),
        ...(event.ownerDetail.uiPayload === undefined ? {} : { uiPayload: event.ownerDetail.uiPayload }),
        ...(event.ownerDetail.browserPreview === undefined ? {} : { browserPreview: event.ownerDetail.browserPreview }),
        ...(event.ownerDetail.safetyFilter === undefined ? {} : { safetyFilter: event.ownerDetail.safetyFilter }),
        durationMs: event.durationMs,
      }));
    case "tool.output.delta":
      return streamFrame(streamChannel, withStreamId({
        type: "tool_output",
        ...(toolRoundIndex === undefined ? {} : { roundIndex: toolRoundIndex }),
        ...legacyToolReference(event.tool),
        text: event.ownerDetail.text,
        ...(event.ownerDetail.note === true ? { note: true } : {}),
      }));
    case "permission.reviewed":
      return streamFrame(streamChannel, withStreamId({
        type: "permission_review",
        ...(toolRoundIndex === undefined ? {} : { roundIndex: toolRoundIndex }),
        reviewStatus: event.review.status,
        ...legacyToolReference(event.review.tool),
        ...(event.review.verdictLevel === undefined ? {} : { verdictLevel: event.review.verdictLevel }),
        ...(event.review.ownerDetail.reason === undefined ? {} : { reason: event.review.ownerDetail.reason }),
        ...(event.review.ownerDetail.approvalPurpose === undefined
          ? {}
          : { approvalPurpose: event.review.ownerDetail.approvalPurpose }),
      }));
    case "turn.error":
      return streamFrame(streamChannel, withStreamId({
        type: "error",
        ...(event.replayState ? { replayState: event.replayState } : {}),
        error: event.ownerDetail.message,
        ...(event.ownerDetail.systemNotice === undefined
          ? {}
          : { systemNotice: event.ownerDetail.systemNotice }),
        ...(event.failure === undefined ? {} : { failureCategory: event.failure.category }),
      }));
    case "permission.mode.changed":
      return streamFrame(streamChannel, withStreamId({ type: "permission_mode_changed", mode: event.mode }));
    case "resume.progress":
      return streamFrame(streamChannel, withStreamId({ type: "resume_progress", ...event.ownerDetail }));
    case "compaction.started":
      return streamFrame(streamChannel, withStreamId({
        type: "compact_started",
        triggerSource: event.triggerSource,
        estimatedBefore: event.estimatedBefore,
        preflight: event.preflight,
      }));
    case "compaction.failed":
      return streamFrame(streamChannel, withStreamId({ type: "compact_failed" }));
    case "compaction.recovery.exhausted":
      return streamFrame(streamChannel, withStreamId({ type: "recovery_exhausted" }));
    case "compaction.completed":
      return streamFrame(streamChannel, withStreamId({
        type: "compact_notice",
        removedMessages: event.removedMessages,
        freedTokens: event.freedTokens,
        estimatedAfter: event.estimatedAfter,
        ...(event.trigger === undefined ? {} : { trigger: event.trigger }),
        ...(event.ownerDetail.summary === undefined ? {} : { summary: event.ownerDetail.summary }),
        ...(event.compactNum === undefined ? {} : { compactNum: event.compactNum }),
        ...(event.summaryCounts === undefined ? {} : { summaryCounts: event.summaryCounts }),
        ...(event.compactStatus === undefined ? {} : { compactStatus: event.compactStatus }),
        ...(event.ownerDetail.truncatedDir === undefined ? {} : { truncatedDir: event.ownerDetail.truncatedDir }),
      }));
    case "usage.reported":
      return streamFrame(streamChannel, withStreamId({ type: "turn_summary", ...event.ownerDetail }));
    case "model.status":
      return streamFrame(streamChannel, withStreamId({ type: "llm_status", ...event.ownerDetail.status }));
    case "model.fallback":
      return streamFrame(fallbackChannel, withStreamId({ from: event.from, to: event.to }));
    case "guidance.applied":
      return streamFrame(streamChannel, withStreamId({
        type: "guidance_injected",
        text: event.text,
        ...(event.steering ? { steering: true as const } : {}),
        messageId: event.ownerDetail.messageId,
        ...(event.ownerDetail.roundBoundary ? { roundBoundary: true as const } : {}),
        ...(event.subAgentReport ? { subAgentReport: event.subAgentReport } : {}),
      }));
    case "guidance.dropped":
      return streamFrame(streamChannel, withStreamId({ type: "guidance_dropped", text: event.text, guidanceDropReason: event.reason }));
    case "loop.decision":
      // Conversation frames omit loop decisions; decision consumers read platform events directly.
      return undefined;
    case "suggestions.updated":
      return streamFrame(streamChannel, withStreamId({ type: "suggested_replies", reply: event.reply }));
    case "turn.completed": {
      const answerSucceeded = event.ownerDetail && options.answerConversationId && options.streamId !== undefined
        ? {
          conversationId: options.answerConversationId,
          turnId: createPlatformTurnId(options.streamId),
          messageId: event.ownerDetail.answerMessageId,
        }
        : undefined;
      return streamFrame(streamChannel, withStreamId({
        type: "done",
        ...(event.replayState ? { replayState: event.replayState } : {}),
        ...(answerSucceeded === undefined ? {} : { answerSucceeded }),
        ...(event.interrupted ? { interrupted: true as const } : {}),
        ...(event.interrupted && event.interruptedBy ? { interruptedBy: event.interruptedBy } : {}),
        ...(event.projectWorkRevoked ? { projectWorkRevoked: true } : {}),
        ...(event.route === "command" ? { route: "command" } : {}),
      }));
    }
    case "privacy.redacted":
      return streamFrame(streamChannel, {
        type: "redact_notice",
        count: event.count,
        byKind: event.byKind,
      });
  }
}

/** The one projection of conversation events to stream frames, whichever way the events arrive. */
export function createLegacyStreamProjector(
  { includeAnswerSucceeded, includeSessionId, ...channels }: {
    readonly includeAnswerSucceeded?: boolean;
    readonly includeSessionId?: boolean;
    readonly streamChannel?: string;
    readonly fallbackChannel?: string;
  } = {},
) {
  const turns = new Map<string, { turnId: string; project: ReturnType<typeof createLegacyRoundProjection> }>();
  return ({ conversationId, event, turnId }: Pick<PlatformConversationEventEnvelope, "conversationId" | "event" | "turnId">) => {
    const streamId = readStreamIdFromTurnId(turnId);
    // Each conversation runs one turn at a time. Keep round state only for the turn that announced its start.
    if (event.kind === "turn.started" && turnId !== undefined && streamId !== undefined) {
      turns.set(conversationId, { turnId, project: createLegacyRoundProjection() });
    }
    const turn = turns.get(conversationId);
    const options = {
      ...channels,
      streamId,
      ...(includeSessionId ? { sessionId: conversationId } : {}),
      ...(includeAnswerSucceeded ? { answerConversationId: conversationId } : {}),
    };
    const frame = turn && turn.turnId === turnId
      ? turn.project(event, options)
      : projectPlatformConversationEventToLegacyChatFrame(event, options);
    if (turn && turn.turnId === turnId && event.kind === "turn.completed") turns.delete(conversationId);
    return frame;
  };
}

// Display adapters may subscribe to the semantic timeline but cannot publish to it.
export function createPlatformConversationLegacyStreamAdapter(
  timeline: PlatformConversationTimeline,
): LegacyChatStreamEventSource {
  const broadcaster = createStreamBroadcaster();
  let project = createLegacyStreamProjector();
  let unsubscribeTimeline: (() => void) | undefined;

  const attach = () => {
    if (unsubscribeTimeline || broadcaster.subscriberCount() === 0) return;
    unsubscribeTimeline = timeline.subscribe(deliver).unsubscribe;
  };
  const detach = () => {
    if (broadcaster.subscriberCount() !== 0 || !unsubscribeTimeline) return;
    unsubscribeTimeline();
    unsubscribeTimeline = undefined;
    project = createLegacyStreamProjector();
  };
  const deliver = (envelope: PlatformConversationEventEnvelope) => {
    const frame = project(envelope);
    if (frame) broadcaster.sink(frame.channel, frame.payload);
  };

  return {
    subscribe: (subscriber) => {
      const unsubscribe = broadcaster.subscribe(subscriber);
      attach();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        unsubscribe();
        detach();
      };
    },
    subscriberCount: broadcaster.subscriberCount,
  };
}

function streamFrame(channel: string, payload: Record<string, unknown>): LegacyChatStreamFrame {
  return { channel, payload };
}

function legacyToolReference(
  tool: Extract<PlatformConversationEvent, { readonly kind: "tool.started" }> ["tool"],
): Record<string, unknown> {
  return {
    name: tool.name,
    groupId: tool.groupId,
    toolUseId: tool.toolUseId,
    displayOrder: tool.displayOrder,
    ...(tool.source === undefined ? {} : { source: tool.source }),
    ...(tool.category === undefined ? {} : { toolCategory: tool.category }),
    ...(tool.pluginId === undefined ? {} : { pluginId: tool.pluginId }),
    ...(tool.mcpServerId === undefined ? {} : { mcpServerId: tool.mcpServerId }),
  };
}

function readStreamIdFromTurnId(turnId: string | undefined): number | undefined {
  const match = /^local-stream\/(\d+)$/.exec(turnId ?? "");
  if (!match) return undefined;
  const streamId = Number(match[1]);
  return Number.isSafeInteger(streamId) && streamId >= 0 ? streamId : undefined;
}
