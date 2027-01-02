// Drive semantic turn events without transport-specific channel knowledge.
import type {
  PlatformConversationEvent,
  PlatformConversationEventSink,
} from "../../engine/conversation-platform-protocol.js";
import { deriveTurnFailureSummary } from "../../engine/turn-failure-summary.js";
import { InputAttestationError, type ChatInputOrigin, type QueueDelivery, type RemoteControllerAuthority } from "../../shared/chat-origin.js";
import type { ActiveRolePrompt } from "../../data/role-presets.js";
import { redactOutgoingContent } from "../../audit/outgoing-dlp.js";
import { bindUserKeyboardIntent, type VerifiedUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import type { SettingsService } from "../../data/settings-store.js";
import type { ConversationLoop, RunTurnOptions, TurnResult } from "../../engine/conversation-loop.js";
import type { UserContentPart } from "../../engine/llm/types.js";
import { suggestedReplySkipReason, type SuggestionModelRoute } from "../../engine/suggested-replies.js";
import { detectFromStream } from "../../lib/stream-markers.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import { raceWithAbort } from "../../shared/abortable-deadline.js";
import { restoreSessionInputOwner, sessionTurnOwnerPaused, sessionTurnOwnerSignal, sessionTurnPending } from "../../shared/ave-home-configuration-access.js";
import type { UnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { parseStagedEnvelope, stagedOriginForInput } from "../../shared/staged-origins.js";
import {
  countResourceAttachmentFences,
  MCP_RESOURCE_ATTACHMENTS_PER_TURN,
} from "../../shared/mcp-resource-bounds.js";

export type ConversationStreamEventSink = PlatformConversationEventSink;

/** Hold the terminal event while its caller finishes post-turn work that still owns the turn lease. */
export function deferTurnCompletion(sink: ConversationStreamEventSink): {
  sink: ConversationStreamEventSink;
  failHostSubmittedTurn(): void;
  publish(): void;
  afterPublish(callback: () => void): void;
  publishAfterTurnSettles(onTurnSettled: (listener: () => void) => () => void): void;
} {
  let terminal: Extract<PlatformConversationEvent, { kind: "turn.completed" | "turn.error" }> | undefined;
  let afterPublish: (() => void) | undefined;
  let hostSubmitted = false;
  let reportedError = false;
  const publish = (): void => {
    if (!terminal) return;
    const event = terminal;
    terminal = undefined;
    sink(event);
    const callback = afterPublish;
    afterPublish = undefined;
    if (event.kind === "turn.completed") callback?.();
  };
  return {
    sink: (event) => {
      if (event.kind === "turn.completed") {
        terminal = event;
      } else {
        if (event.kind === "user.message") hostSubmitted = event.ownerDetail.hostSubmitted === true;
        if (event.kind === "turn.error") reportedError = true;
        sink(event);
      }
    },
    failHostSubmittedTurn: () => {
      // A host-submitted prelude has no renderer invoke to settle its draft on rejection.
      if (!hostSubmitted) return;
      terminal = reportedError ? undefined : {
        kind: "turn.error",
        failure: deriveTurnFailureSummary({}),
        ownerDetail: { message: "" }, // The owning renderer supplies its localized fallback.
      };
    },
    publish,
    afterPublish: (callback) => { afterPublish = callback; },
    publishAfterTurnSettles: (onTurnSettled) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const handleSettled = (): void => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        unsubscribe = undefined;
        publish();
      };
      unsubscribe = onTurnSettled(handleSettled);
      // Preserve one-shot cleanup even if an alternate coordinator invokes the listener during registration.
      if (settled) {
        unsubscribe();
        unsubscribe = undefined;
      }
    },
  };
}

function reportRedaction(sink: ConversationStreamEventSink, { totalCount, counts }: ReturnType<typeof redactOutgoingContent>): void {
  if (totalCount > 0) sink({ kind: "privacy.redacted", count: totalCount, byKind: counts });
}

/**
 * Start a turn for any surface. Outgoing DLP runs here, once, so no surface can start a turn without it. A keyboard proof the
 * core received is bound to the redacted input before any event is sent or history changes; without one this throws InputAttestationError.
 */
export async function runStreamedTurn(
  conversationLoop: ConversationLoop,
  originalInput: string,
  sink: ConversationStreamEventSink,
  options: {
    /** Carries the privacy setting that outgoing DLP follows. */
    settingsService: Pick<SettingsService, "get">;
    attachments?: UserContentPart[];
    thinkingOverride?: RunTurnOptions["thinkingOverride"];
    inputOrigin: ChatInputOrigin;
    /** The received proof and the session it was for; required for a desktop user-keyboard turn and never defaulted. */
    keyboard?: { intent: VerifiedUserKeyboardIntent | undefined; sessionId: string };
    /** DLP-before-send keyboard text used only to mint a host RequestAnchor. */
    requestAnchorRawIntent?: string;
    rolePrompt?: ActiveRolePrompt;
    /** Plugin of the host-resolved, user-selected plugin prompt; scopes this turn only. */
    turnScopedPluginIds?: ReadonlySet<string>;
    initialGuidance?: string;
    initialGuidanceDisplayText?: string;
    subAgentReport?: { title?: string };
    hostInjectionId?: string;
    approvalReasonPrefix?: string;
    reportsOnlyFileReads?: true;
    /** Host-owned remote-controller authority, never parsed from chat input. */
    remoteControllerAuthority?: RemoteControllerAuthority;
    /** Host-issued unattended lane for a windowless one-shot turn; never from chat input. */
    unattendedAuthority?: UnattendedTurnAuthority;
    routineScope?: RunTurnOptions["routineScope"];
    watchedSchedule?: true;
    continuesGoal?: true;
    displayText?: string;
    resumesInterruptedTurn?: true;
    replay?: NonNullable<RunTurnOptions["replay"]> & { replacesMessageId: string };
    // Host-started turns have no echoed bubble; surfaces must draw the announced input row.
    hostSubmitted?: true;
    onInputAccepted?: () => void;
    queueDelivery?: QueueDelivery;
    typedText?: readonly string[];
    typedAddresses?: readonly string[];
    abortSignal?: AbortSignal;
    maxRounds?: number;
    compactTools?: true;
    /** The main composer input before file mentions expand it into model context. */
    suggestionInput?: string;
    afterCompletion?: (callback: () => void) => void;
  },
): Promise<TurnResult> {
  // Mint row identity before timeline emission and pass that same id into history persistence.
  const userMessageId = createDlpSafeUuid();
  if (options.abortSignal?.aborted) {
    throw new Error("turn-cancelled-before-start");
  }
  // Refuse before the input row is announced; ConversationLoop.runTurn refuses again for direct callers.
  if (conversationLoop.holdsDeletedSession?.()) throw new Error("session-changed");
  // Spend the local proof before it can restart a stopped service.
  let verifiedIntent: RunTurnOptions["userKeyboardIntent"];
  if (options.keyboard) {
    if (options.keyboard.sessionId !== conversationLoop.getSessionId()) throw new InputAttestationError("keyboard-intent-mismatch");
    verifiedIntent = bindUserKeyboardIntent(options.keyboard.intent);
  }
  // Replay, queue and remote delivery must never initiate a restart.
  const freshInput = options.inputOrigin === "user-keyboard" && verifiedIntent !== undefined && !options.replay &&
    !options.resumesInterruptedTurn && !options.hostSubmitted && !options.unattendedAuthority && !options.remoteControllerAuthority;
  // A queued row is consumed at input acceptance. Let the queue retain a refused
  // claim for manual retry rather than carrying it into another generation.
  const queued = options.hostSubmitted && options.queueDelivery !== undefined && !options.remoteControllerAuthority;
  // Registration can precede recording the remote input. A failed generation
  // must not acknowledge a paired message or consume its attachment.
  const reserved = queued || options.remoteControllerAuthority !== undefined;
  let owner = freshInput || reserved ? sessionTurnOwnerSignal() : undefined;
  // Do not bind a new local message to the generation still draining Stop.
  // This wait precedes runTurn, so no input or model work can be replayed.
  const pendingSessionId = freshInput && owner && !owner.aborted && options.keyboard && sessionTurnPending(options.keyboard.sessionId)
    ? options.keyboard.sessionId : undefined;
  const ownerError = () => {
    if (sessionTurnOwnerPaused()) return new Error(reserved ? "session-owner-paused" : "session-owner-retry");
    const current = sessionTurnOwnerSignal();
    return new Error(current && !current.aborted ? "session-owner-retry" : "session-owner-unavailable");
  };
  const beforeStartError = () => {
    // The caller's stop wins even if the owner also went away while waiting.
    if (options.abortSignal?.aborted || !owner?.aborted) return new Error("turn-cancelled-before-start");
    return ownerError();
  };
  if (owner?.aborted || pendingSessionId !== undefined) {
    if (reserved) throw beforeStartError();
    const epoch = conversationLoop.sessionEpoch;
    const checkInput = () => {
      if (options.abortSignal?.aborted) throw new Error("turn-cancelled-before-start");
      if (epoch !== conversationLoop.sessionEpoch || options.keyboard?.sessionId !== conversationLoop.getSessionId()
          || conversationLoop.holdsDeletedSession?.()) throw new Error("session-changed");
    };
    // Match the loading reveal delay. Never open a turn or announce the input
    // for a wait, and never publish progress if the claim settles promptly.
    let reveal: ReturnType<typeof setTimeout> | undefined;
    let announced = false;
    try {
      const pending = raceWithAbort(restoreSessionInputOwner(checkInput, options.abortSignal, pendingSessionId), options.abortSignal);
      const ready = await Promise.race([pending, new Promise<undefined>(resolve => {
        reveal = setTimeout(() => resolve(undefined), 100);
      })]);
      if (!ready) {
        checkInput();
        sink({ kind: "resume.progress", ownerDetail: { stage: "reconnecting" } });
        announced = true;
      }
      owner = ready ?? await pending;
    } catch {
      checkInput();
      throw ownerError();
    } finally {
      clearTimeout(reveal);
    }
    checkInput();
    if (owner.aborted) throw ownerError();
    if (announced) sink({ kind: "resume.progress", ownerDetail: { stage: "reconnected" } });
  }
  const { settingsService } = options;
  const redacted = redactOutgoingContent(settingsService, originalInput, options.attachments);
  const { input, attachments } = redacted;

  const display = options.displayText === undefined ? undefined : redactOutgoingContent(settingsService, options.displayText, undefined);
  // A replay reports after it cuts history, or when it is refused or ends without cutting any.
  let redactionReported = false;
  const reportRedactions = () => {
    if (redactionReported) return;
    redactionReported = true;
    reportRedaction(sink, redacted);
    // Host-submitted display text repeats the input it stands for.
    if (display && !options.hostSubmitted) reportRedaction(sink, display);
  };
  const send = (event: PlatformConversationEvent) => sink(event);
  // Staged envelopes carry provenance, not authority; send and replay must bind them to a host-minted origin.
  const claimedKind = stagedOriginForInput(options.inputOrigin);
  const envelope = claimedKind ? parseStagedEnvelope(input) : null;
  // Fail closed on unreadable staged envelopes, including headers rewritten by outgoing DLP.
  if (claimedKind && !envelope) {
    reportRedactions();
    throw new Error(claimedKind.missingEnvelopeError);
  }
  // Enforce resource bounds at shared turn entry because main and side-chat sends parse independently.
  if (countResourceAttachmentFences(attachments) > MCP_RESOURCE_ATTACHMENTS_PER_TURN) {
    reportRedactions();
    throw new Error("too-many-resource-attachments");
  }
  const inputOrigin = envelope?.kind.inputOrigin ?? options.inputOrigin;
  const userKeyboardIntent = inputOrigin === "user-keyboard" ? verifiedIntent : undefined;
  const originSource = envelope?.source ?? null;
  let suggestionRoute: SuggestionModelRoute | undefined;
  let suggestionInput = options.suggestionInput;
  let hasFinalAnswer = false;
  let answerMessageId: string | undefined;
  let turnFailed = false;
  // Whether a tool of the latest tool batch failed; a new tool-calling round starts a new batch.
  let endedOnToolError = false;
  const { replay } = options;
  let pending = replay !== undefined;
  const sessionEpoch = conversationLoop.sessionEpoch;
  const sessionReplaced = () => replay && conversationLoop.sessionEpoch !== sessionEpoch;
  const refusePendingReplay = () => {
    if (!pending) return {};
    pending = false;
    return { replayState: "refused" as const };
  };
  const announce = () => {
    if (replay) {
      if (!pending) throw new Error("Replay already settled");
      replay.accept();
      reportRedactions();
      pending = false;
    }
    send({
      kind: "user.message",
      ...(replay ? { replayState: "accepted" as const } : {}),
      origin: options.continuesGoal ? "agent-message" : inputOrigin,
      ownerDetail: {
        ...(replay ? { replacesMessageId: replay.replacesMessageId } : {}),
        text: display?.input ?? input,
        messageId: userMessageId,
        ...(options.hostSubmitted ? { hostSubmitted: options.hostSubmitted } : {}),
        ...(options.queueDelivery ? { queueDelivery: options.queueDelivery } : {}),
      },
    });
  };
  let streamStarted = false;
  const beginStream = () => {
    if (streamStarted) return;
    streamStarted = true;
    if (!replay) reportRedactions();
    send({ kind: "turn.started", ...(replay ? { replayState: "pending" as const } : {}) });
  };
  let admitted = false;
  const start = () => {
    if (admitted) return;
    admitted = true;
    options.onInputAccepted?.();
    beginStream();
    if (!replay) announce();
  };
  // The composer already shows its optimistic row. Transfer the draft,
  // queue claim or paired attachments only after the first save settles.
  const awaitAdmission = freshInput || reserved || (!!options.onInputAccepted && !replay);
  if (!awaitAdmission) start();
  const result = await conversationLoop.runTurn(
    input,
    {
      ...(awaitAdmission && { onInputAdmitted: start }),
      onReasoningDelta: (text) => send({
        kind: "assistant.reasoning.delta",
        ownerDetail: { text },
      }),
      onTextDelta: (text) => {
        if (sessionReplaced()) return;
        hasFinalAnswer = false;
        send({ kind: "assistant.text.delta", text });
      },
      onTextReplaced: (text) => send({ kind: "assistant.text.replaced", ownerDetail: { text } }),
      ...(options.suggestionInput === undefined ? {} : {
        onModelAttempt: (route: SuggestionModelRoute) => { suggestionRoute = route; },
      }),
      onAssistantRound: ({ roundIndex, text, thought, stopReason, hasToolCalls, messageId, continuesForGuidance }) => {
        hasFinalAnswer = stopReason === "end_turn" && !hasToolCalls && !continuesForGuidance
          && detectFromStream(text).cleanedText.trim() !== "";
        if (hasToolCalls) endedOnToolError = false;
        answerMessageId = hasFinalAnswer ? messageId : undefined;
        send({
          kind: "assistant.round.completed",
          round: {
            roundIndex,
            text,
            stopReason,
            hasToolCalls,
            ...(continuesForGuidance ? { continuesForGuidance } : {}),
            ownerDetail: { thought, messageId },
          },
        });
      },
      onToolStart: (name, toolInput, meta) =>
        send({
          kind: "tool.started",
          tool: {
            name,
            groupId: meta.groupId,
            toolUseId: meta.toolUseId,
            displayOrder: meta.displayOrder,
            ...(meta.source === undefined ? {} : { source: meta.source }),
            ...(meta.category === undefined ? {} : { category: meta.category }),
            ...(meta.pluginId === undefined ? {} : { pluginId: meta.pluginId }),
            ...(meta.mcpServerId === undefined ? {} : { mcpServerId: meta.mcpServerId }),
          },
          ownerDetail: { input: toolInput },
        }),
      onToolOutput: (name, text, meta, options) =>
        send({
          kind: "tool.output.delta",
          tool: {
            name,
            groupId: meta.groupId,
            toolUseId: meta.toolUseId,
            displayOrder: meta.displayOrder,
            ...(meta.source === undefined ? {} : { source: meta.source }),
            ...(meta.category === undefined ? {} : { category: meta.category }),
            ...(meta.pluginId === undefined ? {} : { pluginId: meta.pluginId }),
            ...(meta.mcpServerId === undefined ? {} : { mcpServerId: meta.mcpServerId }),
          },
          ownerDetail: { text, ...(options?.note === true ? { note: true as const } : {}) },
        }),
      onPermissionReview: (event) =>
        send({
          kind: "permission.reviewed",
          review: {
            status: event.status,
            tool: {
              name: event.toolName,
              groupId: event.groupId,
              toolUseId: event.toolUseId,
              displayOrder: event.displayOrder,
              ...(event.source === undefined ? {} : { source: event.source }),
              ...(event.toolCategory === undefined ? {} : { category: event.toolCategory }),
            },
            ...(event.verdictLevel === undefined ? {} : { verdictLevel: event.verdictLevel }),
            ownerDetail: {
              ...(event.reason === undefined ? {} : { reason: event.reason }),
              ...(event.approvalPurpose === undefined
                ? {}
                : { approvalPurpose: event.approvalPurpose }),
            },
          },
        }),
      onToolEnd: (name, toolResult, isError, meta, uiPayload, durationMs) => {
        if (isError) endedOnToolError = true;
        send({
          kind: "tool.completed",
          ...(meta.cancelled ? { cancelled: true } : {}),
          ...(meta.hostDenial === undefined ? {} : { hostDenial: meta.hostDenial }),
          tool: {
            name,
            groupId: meta.groupId,
            toolUseId: meta.toolUseId,
            displayOrder: meta.displayOrder,
            ...(meta.source === undefined ? {} : { source: meta.source }),
            ...(meta.category === undefined ? {} : { category: meta.category }),
            ...(meta.pluginId === undefined ? {} : { pluginId: meta.pluginId }),
            ...(meta.mcpServerId === undefined ? {} : { mcpServerId: meta.mcpServerId }),
          },
          isError,
          durationMs,
          ownerDetail: {
            result: toolResult,
            ...(meta.hostDenialReason === undefined ? {} : { hostDenialReason: meta.hostDenialReason }),
            ...(meta.refusalNotice === undefined ? {} : { refusalNotice: meta.refusalNotice }),
            ...(meta.executionPlan === undefined
              ? {}
              : { executionPlan: meta.executionPlan }),
            ...(uiPayload === undefined ? {} : { uiPayload }),
            ...(meta.browserPreview === undefined ? {} : { browserPreview: meta.browserPreview }),
            ...(meta.safetyFilter === undefined ? {} : { safetyFilter: meta.safetyFilter }),
          },
        });
      },
      onError: (error, systemNotice, classifierCategory, operation) => {
        if (reserved && !admitted) return;
        beginStream();
        if (operation === "compaction") {
          send({ kind: "compaction.failed" });
          return;
        }
        turnFailed = true;
        hasFinalAnswer = false;
        send({
          kind: "turn.error",
          ...refusePendingReplay(),
          // Derive share-safe failures from a closed table, never raw errors.
          failure: deriveTurnFailureSummary({
            ...(systemNotice === undefined ? {} : { systemNotice }),
            ...(classifierCategory === undefined ? {} : { classifierCategory }),
          }),
          ownerDetail: {
            message: error,
            ...(systemNotice === undefined ? {} : { systemNotice }),
          },
        });
      },
      onPermissionModeChanged: (mode) => send({ kind: "permission.mode.changed", mode }),
      onResumeProgress: (ownerDetail) => {
        if (reserved && !admitted) return;
        beginStream();
        send({ kind: "resume.progress", ownerDetail });
      },
      onCompactStarted: ({ triggerSource, estimatedBefore, preflight }) =>
        send({
          kind: "compaction.started",
          triggerSource,
          estimatedBefore,
          preflight,
        }),
      onRecoveryExhausted: () =>
        send({ kind: "compaction.recovery.exhausted" }),
      onCompactOccurred: ({ removedMessages, freedTokens, estimatedAfter, trigger, summary, compactNum, compactStatus, summaryCounts, truncatedDir }) =>
        send({
          kind: "compaction.completed",
          removedMessages,
          freedTokens,
          estimatedAfter,
          ...(trigger !== undefined ? { trigger } : {}),
          ...(compactNum !== undefined ? { compactNum } : {}),
          ...(summaryCounts !== undefined ? { summaryCounts } : {}),
          ...(compactStatus !== undefined ? { compactStatus } : {}),
          ownerDetail: {
            ...(summary === undefined ? {} : { summary }),
            ...(truncatedDir === undefined ? {} : { truncatedDir }),
          },
        }),
      onTurnSummary: ({ endedByEndTurn, turnDurationMs, toolCount, cumulativeToolMs, tokensIn, freshInputTokens, tokensOut, cacheReadTokens, cacheWriteTokens, vendorProvider, vendorModel, usageByModel, subscriptionUsage, decisionCounts, breakdown }) =>
        send({
          kind: "usage.reported",
          ownerDetail: {
            ...(endedByEndTurn === true ? { endedByEndTurn: true as const } : {}),
            turnDurationMs,
            toolCount,
            cumulativeToolMs,
            tokensIn,
            freshInputTokens,
            tokensOut,
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            vendorProvider,
            vendorModel,
            ...(usageByModel !== undefined ? { usageByModel } : {}),
            ...(subscriptionUsage !== undefined ? { subscriptionUsage } : {}),
            ...(decisionCounts !== undefined ? { decisionCounts } : {}),
            ...(breakdown ? { breakdown } : {}),
          },
        }),
      onLlmStatus: (status) => send({ kind: "model.status", ownerDetail: { status } }),
      onFallback: (from, to) => send({ kind: "model.fallback", from, to }),
      onGuidanceInjected: (text, row) => {
        if (row.roundBoundary) hasFinalAnswer = false;
        if (row.steering && suggestionInput !== undefined) suggestionInput = text;
        send({
          kind: "guidance.applied",
          text,
          ...(row.steering ? { steering: true as const } : {}),
          ...(row.source
            ? { subAgentReport: row.source.title === undefined ? {} : { title: row.source.title } }
            : {}),
          ownerDetail: {
            messageId: row.messageId,
            ...(row.roundBoundary ? { roundBoundary: row.roundBoundary } : {}),
          },
        });
      },
      onGuidanceDropped: (text, reason) => send({ kind: "guidance.dropped", text, reason }),
      onDecision: (decision) => send({ kind: "loop.decision", decision }),
    },
    owner && options.abortSignal ? AbortSignal.any([owner, options.abortSignal]) : owner ?? options.abortSignal,
    {
      ...(options.compactTools ? { compactTools: true } : {}),
      ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
      ...(options.thinkingOverride === undefined ? {} : { thinkingOverride: options.thinkingOverride }),
      ...(originSource ? { originSource } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      inputOrigin,
      // A staged envelope's origin replaces a claimed keyboard one; its intent is then not forwarded.
      ...(userKeyboardIntent ? { userKeyboardIntent } : {}),
      ...(options.requestAnchorRawIntent !== undefined
        ? { requestAnchorRawIntent: options.requestAnchorRawIntent }
        : {}),
      ...(options.rolePrompt ? { rolePrompt: options.rolePrompt } : {}),
      ...(options.routineScope ? { routineScope: options.routineScope } : {}),
      ...(options.watchedSchedule ? { watchedSchedule: true as const } : {}),
      ...(options.continuesGoal ? { continuesGoal: true as const } : {}),
      ...(options.turnScopedPluginIds ? { turnScopedPluginIds: options.turnScopedPluginIds } : {}),
      ...(options.initialGuidance ? { initialGuidance: options.initialGuidance } : {}),
      ...(options.initialGuidanceDisplayText !== undefined ? { initialGuidanceDisplayText: options.initialGuidanceDisplayText } : {}),
      ...(options.subAgentReport ? { subAgentReport: options.subAgentReport } : {}),
      ...(options.hostInjectionId !== undefined ? { hostInjectionId: options.hostInjectionId } : {}),
      ...(options.approvalReasonPrefix
        ? { approvalReasonPrefix: options.approvalReasonPrefix }
        : {}),
      ...(options.reportsOnlyFileReads ? { reportsOnlyFileReads: true as const } : {}),
      ...(options.remoteControllerAuthority
        ? { remoteControllerAuthority: options.remoteControllerAuthority }
        : {}),
      ...(options.unattendedAuthority
        ? { unattendedAuthority: options.unattendedAuthority }
        : {}),
      ...(display ? { displayText: display.input } : {}),
      ...(options.typedText ? { typedText: options.typedText } : {}),
      ...(options.typedAddresses ? { typedAddresses: options.typedAddresses } : {}),
      ...(replay ? { replay: { from: replay.from, accept: announce } } : {}),
      ...(options.resumesInterruptedTurn ? { resumesInterruptedTurn: true as const } : {}),
      userMessageId,
    },
  ).catch((error: unknown) => {
    if (!admitted && (owner?.aborted || options.abortSignal?.aborted)) throw beforeStartError();
    // The invoke reports the exception. Close the replay stream if the loop did not report it.
    if (replay && !turnFailed) send({ kind: "turn.completed", ...refusePendingReplay(), interrupted: true });
    throw error;
  }).finally(reportRedactions);
  // Project revocation is a terminal result even if it won the race
  // before a keyboard input was accepted. Keep the draft in that case.
  if (!admitted && !(freshInput && result.projectWorkRevoked)) throw beforeStartError();
  const userInitiated = userKeyboardIntent !== undefined
    || (inputOrigin === "queue-auto" && options.queueDelivery !== undefined);
  const answerSucceeded = userInitiated && result.stopReason === "end_turn" && result.route !== "command"
    && !turnFailed && !options.abortSignal?.aborted && !result.projectWorkRevoked
    && hasFinalAnswer ? answerMessageId
    : undefined;
  send({
    kind: "turn.completed",
    ...(sessionReplaced() ? { replayState: "accepted" as const } : refusePendingReplay()),
    ...(answerSucceeded === undefined ? {} : { ownerDetail: { answerMessageId: answerSucceeded } }),
    ...(result.stopReason === "interrupted" ? { interrupted: true as const, ...(result.interruptedBy && { interruptedBy: result.interruptedBy }) } : {}),
    ...(result.projectWorkRevoked ? { projectWorkRevoked: true as const } : {}),
    ...(result.route === "command" ? { route: "command" } : {}),
  });
  if (suggestionRoute && hasFinalAnswer && !turnFailed && suggestionInput?.trim()
    && result.stopReason === "end_turn" && !result.projectWorkRevoked) {
    const answer = detectFromStream(result.text).cleanedText;
    if (answer.trim() && result.route !== "command"
      && suggestedReplySkipReason({ answer, endedOnToolError }) === undefined) {
      conversationLoop.requestSuggestedReplies(
        suggestionRoute, suggestionInput, answer,
        (reply) => send({ kind: "suggestions.updated", reply }),
        { turnSignal: options.abortSignal, afterCompletion: options.afterCompletion },
      );
    }
  }
  return result;
}
