import { unreadSettingsPath } from "../../data/settings-read-state.js";
import { floorFromFileReads, holdsOnlyFiles, takenInBefore, type TurnContent } from "../../shared/turn-content.js";
import { approvalSurfaceNow } from "./approval-surface-now.js";
import { beganUnseen, nobodyToAsk, wokenForPerson } from "../../shared/turn-start.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { routeInput } from "../../core/route-input.js";
import { markCodeCheckpointUnavailable, withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { runWithAgentObservationTurn } from "../../tools/agent-observation-context.js";
import { runWithHostTerminalTurn } from "../../tools/host-terminal-turn.js";
import { runWithTurnDenials } from "../../tools/pipeline/turn-denials.js";
import { randomUUID } from "node:crypto";
import { raceWithAbort } from "../../shared/abortable-deadline.js";
import type { ConversationLoop as LoopContext } from "../conversation-loop.js";
import type {
  RunTurnOptions,
  TurnCallbacks,
  TurnDecisionEvent,
  TurnDecisionKind,
  TurnResult,
  TurnStopReason,
} from "./types.js";
import type { Span, Tracer } from "@opentelemetry/api";
import { context as otelContext, SpanStatusCode, trace as otelTrace } from "@opentelemetry/api";
import {
  DECISION_EVENT_NAME,
  decisionAttributes,
  TOOL_SPAN_PREFIX,
  TURN_SPAN_NAME,
} from "../telemetry/tracing.js";
import type { ChatInputOrigin } from "../../shared/chat-origin.js";
import { userContentText, type MessageMeta } from "../llm/types.js";
import { ARCHIVED_NOTE } from "../summary-transcript.js";
import type * as QueryLoopModule from "./query-loop.js";
import { isOwnComputerJob, isOwnersConnection, isRemoteConnection, isRemoteControllerAuthorityCurrent, isRemoteControllerBoundToSession, isRemoteUserOrigin } from "../../shared/chat-origin.js";
import { typedOwnAddressMeta } from "../typed-own-address.js";
import { continuedTurnHeldOtherContent, continuedTurnHeldOtherInput, continuedTurnTookExternalContent, initialToolTrustOrigin, otherPrincipalOf, summarizePermissionUserIntent, turnContent, turnStartToolTrustOrigin,
} from "./trust-origin.js";
import { projectNextTurnInputTokens } from "../request-input-projection.js";
import { carriedPluginIds } from "./tool-scope.js";
import { fireContinuableStop } from "./lifecycle-hooks.js";
import { otherPrincipalFloor } from "../../permissions/decision-pipeline.js";
import { isUnattendedTurn, turnExtensionPolicyContext, turnFloor } from "../../shared/turn-extension-policy.js";
import { stripLeadingSlash } from "../../shared/slash-sanitizer.js";
import { approveSkillMemoryEvidence } from "../../memory/skill-memory-policy.js";
import { claimScheduledSkillEvidence, isDirectSkillMemoryOwnerInput } from "../../memory/skill-memory-service.js";
import { isUntaintedToolTrustOrigin, isUserKeyboardOrigin } from "../../shared/chat-origin.js";
import { spendUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { consumeUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { countResourceAttachmentFences } from "../../shared/mcp-resource-bounds.js";
import {
  parseStagedEnvelopePayload,
  stagedOriginForInput,
} from "../../shared/staged-origins.js";
import { sessionContext } from "../session-context.js";
import { t } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import { memoryTurnQuery } from "./memory-query.js";
import { isAveHomeMemoryNoteReadmissionDue } from "../../shared/ave-home-trust.js";
import { createRequestAnchor } from "../../tools/pipeline/rationale-control.js";
import { providerMatchesActiveChatRuntime } from "./provider.js";
import { BUILTIN_SLASH_COMMANDS } from "./commands.js";
import { chatRouteUnavailableMessage, conversationLlmSettings } from "../conversation-route.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import type { LeaveReason } from "../../shared/orchestrator.js";
import { aggregateSubscriptionUsage } from "./subscription-usage-telemetry.js";
import { TurnJournal, isHostExitAbort, registerRunningTurn } from "./turn-journal.js";
import { interruptionDetail } from "../../shared/host-exit-abort.js";
import { prepareLargeResume } from "./session.js";
import { HOST_EXIT_INTERRUPTION } from "../../memory/session-turn-journal.js";
import type { MemoryCaptureTaintReason } from "../../memory/memory-capture-service.js";
import { hookInfluenceContext } from "../../hooks/hook-influence.js";
import { runWithWindowsExtensionDesktopOwner } from "../../permissions/windows-extension-launch.js";
import { settlePendingExtensionStarts } from "../../permissions/extension-start-consent.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

const log = createLogger("ave");

interface TurnTrace {
  readonly tracer: Tracer;
  readonly span: Span;
  // Close leftover tool spans on turn exit; aborted tools may never emit onToolEnd.
  readonly toolSpans: Map<string, Span>;
}

// Export only sizes and identifiers; traces must never contain prompt text or tool input/output.
function toolSpanEndAttributes(
  result: string,
  isError: boolean,
  durationMs: number,
): Record<string, string | number | boolean> {
  return {
    "ave.tool.is_error": isError,
    "ave.tool.result_chars": result.length,
    "ave.tool.duration_ms": durationMs,
  };
}

async function expandKeyboardCommand(command: string, args: string, projectRoot: string | undefined): Promise<string | null> {
  const { loadCustomCommand, expandCustomCommand } = await import("../../core/custom-commands.js");
  const definition = await loadCustomCommand(command, projectRoot);
  return definition ? expandCustomCommand(definition.body, args) : null;
}

function commitsHostInjectedMessages(stopReason: TurnStopReason | undefined,
): boolean {
  return stopReason === "end_turn" || stopReason === "input-required";
}

/** Flush accepted history even when queryLoop throws; repeated whole-session writes are idempotent.
 * Log durability failures without replacing the turn error already being reported. */
async function flushTranscript(self: LoopContext, reason: string): Promise<boolean> {
  if (self.deps.disableSessionPersistence) return true;
  try {
    const sessions = self.deps.memoryManager.sessions;
    const messages = self.history.getMessages();
    if (reason === "turn-accepted") await sessions.saveSession(self.sessionId, messages, "before-journal");
    else await sessions.saveSession(self.sessionId, messages);
    return true;
  } catch (err) {
    if (reason === "turn-accepted") log.warn("Input save could not be confirmed");
    else log.warn(`transcript flush failed (${reason}): %s`, err);
    return false;
  }
}

/** Says that a turn failed, never why: the reason and the conversation stay in the app. */
async function notifyTurnFailed(self: LoopContext): Promise<void> {
  try {
    await self.deps.notificationService?.fire({
      kind: "turn-failed",
      title: t("be_conversationLoop.notificationTurnFailedTitle"),
      body: t("be_conversationLoop.notificationTurnFailedBody"),
      contextRef: { sessionId: self.sessionId },
    });
  } catch {
    // A cue must not change the outcome of the turn.
  }
}

/** The answer is on screen but not on disk. Says it once until a save works again. */
async function notifyUnsaved(self: LoopContext, sessionId: string): Promise<void> {
  if (self.deps.disableSessionPersistence) return;
  try {
    if (!self.deps.memoryManager.sessions.claimUnsavedNotice?.(sessionId)) return;
    await self.deps.notificationService?.fire({
      kind: "system",
      title: t("be_conversationLoop.notificationUnsavedTitle"),
      body: t("be_conversationLoop.notificationUnsavedBody"),
      contextRef: { sessionId },
      bypassFocusGate: true,
      sticky: true,
    });
  } catch {
    // A cue must not change the outcome of the turn.
  }
}

/** Run under an active turn span so generated spans inherit it; no tracer creates no span. */
export async function runTurn(
  self: LoopContext,
  input: string,
  callbacks?: TurnCallbacks,
  abortSignal?: AbortSignal,
  options?: RunTurnOptions,
): Promise<TurnResult> {
  const tracer = self.deps.tracer ?? otelTrace.getTracer("ave");
  return tracer.startActiveSpan(
    TURN_SPAN_NAME,
    {
      attributes: {
        "ave.session_id": options?.sessionIdOverride ?? self.sessionId,
        "ave.turn_id": randomUUID(),
        "ave.input_origin": options?.inputOrigin ?? "",
      },
    },
    async (span) => {
      const toolSpans = new Map<string, Span>();
      try {
        const result = await hookInfluenceContext.run({ context: [] }, () => runTurnInSpan(self, input, callbacks, abortSignal, options, {
          tracer,
          span,
          toolSpans,
        }));
        if (result.stopReason === "context-error" || result.stopReason === "stream-error") await notifyTurnFailed(self);
        return result;
      } catch (error) {
        if (!abortSignal?.aborted && !(error instanceof Error && error.name === "AbortError")) await notifyTurnFailed(self);
        throw error;
      } finally {
        for (const toolSpan of toolSpans.values()) {
          toolSpan.setAttribute("ave.tool.unfinished", true);
          toolSpan.end();
        }
        toolSpans.clear();
        span.end();
      }
    },
  );
}

async function runTurnInSpan(
  self: LoopContext,
    input: string,
    callbacks?: TurnCallbacks,
    abortSignal?: AbortSignal,
    options?: RunTurnOptions,
    turnTrace?: TurnTrace | null,
  ): Promise<TurnResult> {
    const effectiveSessionId = options?.sessionIdOverride ?? self.sessionId;
    if (!options?.inputOrigin) {
      throw new Error("ConversationLoop.runTurn requires an explicit inputOrigin",
    );
    }
    const inputOrigin: ChatInputOrigin = options.inputOrigin;
    const start = turnExtensionPolicyContext.getStore()?.start;
    if (!start) throw new Error("runTurn requires the record of the turn's start");
    const isRemoteControllerTurn = options.remoteControllerAuthority !== undefined;
    if (!isRemoteControllerBoundToSession(options.remoteControllerAuthority, effectiveSessionId) || (isRemoteUserOrigin(inputOrigin) && !isRemoteControllerTurn)) {
      throw new Error("Remote controller authentication or session binding is unavailable");
    }
    // Spend only host-minted unattended authority once; lookalikes and replay fail closed.
    if (
      options.unattendedAuthority !== undefined
      && !consumeUnattendedTurnAuthority(options.unattendedAuthority)
    ) {
      throw new Error("ConversationLoop.runTurn received an unattended authority this host did not issue for this turn");
    }
    // A user-keyboard turn is one main verified a gesture for (a spent core proof of the main-minted intent), or a command-line turn whose owner proof is the
    // spent unattended authority just above; an origin string alone never makes one (fail clearly, never downgrade).
    const userKeyboardVerified = options.userKeyboardIntent !== undefined && spendUserKeyboardIntent(options.userKeyboardIntent);
    if (options.userKeyboardIntent !== undefined && !userKeyboardVerified) {
      throw new Error("ConversationLoop.runTurn received a keyboard intent this host did not mint for this turn");
    }
    if (userKeyboardVerified && !isUserKeyboardOrigin(inputOrigin)) {
      throw new Error("ConversationLoop.runTurn: a verified keyboard intent was passed with a non-keyboard inputOrigin");
    }
    if (isUserKeyboardOrigin(inputOrigin) && !userKeyboardVerified && options.unattendedAuthority === undefined) {
      throw new Error("ConversationLoop.runTurn: inputOrigin user-keyboard requires a verified keyboard intent");
    }
    let turnInput = isUserKeyboardOrigin(inputOrigin) ? input : stripLeadingSlash(input);
    let customCommandDisplayText: string | undefined;
    const attachmentParts = options.attachments ?? [];
    const memoryCaptureTaint = new Set<MemoryCaptureTaintReason>();
    if (!isUserKeyboardOrigin(inputOrigin) && !isRemoteControllerTurn) memoryCaptureTaint.add("non-keyboard-origin");
    if (attachmentParts.length > 0) memoryCaptureTaint.add("attachment");
    if (options.initialGuidance) memoryCaptureTaint.add("initial-guidance");
    if (options.a2aCausalContext) memoryCaptureTaint.add("a2a-causal-context");
    if (options.originSource) memoryCaptureTaint.add("overlay-origin");
    // An admitted, session-bound remote controller is the user (owner decision 2026-11-02): its turn enters the permission tree with keyboard provenance.
    const permissionInputOrigin: ChatInputOrigin = isRemoteControllerTurn ? "user-keyboard" : inputOrigin;
    // What the conversation's helpers read counts like its own file reads (owner decision 2026-12-25).
    const reportsOnlyFileReads = options.reportsOnlyFileReads === true;
    const toolTrustOrigin = turnStartToolTrustOrigin(wokenForPerson(start) || start.caller === undefined && beganUnseen(start) ? "llm-tool-arg" : permissionInputOrigin, turnInput, attachmentParts);
    const reportTrustOrigin = reportsOnlyFileReads && isUntaintedToolTrustOrigin(toolTrustOrigin) ? "file-content" : toolTrustOrigin;
    let lifecycleProvenance: { toolTrustOrigin: ChatInputOrigin; overlayTriggerOrigin: string | null; approvalReasonPrefix?: string; content?: TurnContent } = {
      toolTrustOrigin: reportTrustOrigin, overlayTriggerOrigin: options.originSource ?? null, approvalReasonPrefix: options.approvalReasonPrefix,
    };
    const permissionUserIntent = summarizePermissionUserIntent(permissionInputOrigin, turnInput,
  );
    const requestAnchor = options.requestAnchorRawIntent !== undefined
      ? createRequestAnchor({
          sessionId: effectiveSessionId,
          turnId: randomUUID(),
          inputMessageId: randomUUID(),
          inputOrigin: permissionInputOrigin,
          rawIntent: options.requestAnchorRawIntent,
        })
      : null;

    self.tracer.step("REQUEST_ENTRY", { inputLen: turnInput.length, inputOrigin,
  });
    // Admission exposes cancellation before the first provider-readiness await.
    const sessionEpoch = self.sessionEpoch;
    const ac = new AbortController();
    self.currentAbortController = ac;
    const onParentAbort = () => ac.abort(abortSignal?.reason ?? new Error("parent aborted turn"));
    if (abortSignal?.aborted) {
      ac.abort(abortSignal.reason ?? new Error("parent aborted turn"));
    } else {
      abortSignal?.addEventListener(
        "abort",
        onParentAbort,
        { once: true },
      );
    }
    const turnSignal = ac.signal;
    const interruptedBeforeRun = (): TurnResult => ({
      text: "", toolCalls: [], route: "general", stopReason: "interrupted", ...interruptionDetail(turnSignal.reason),
    });
    if (!turnSignal.aborted) self.notifyTurnActivated();
    const noApprover = nobodyToAsk(self.deps);
    const skillProject = self.deps.skillMemory ? self.getSessionProjectContext().projectRoot : undefined;
    const scheduledOwnerEvidence = skillProject && !options.remoteControllerAuthority && !userKeyboardVerified
      && self.sessionKind !== "subagent" && !turnExtensionPolicyContext.getStore()?.unattendedStage
      ? claimScheduledSkillEvidence(effectiveSessionId, skillProject, input) : undefined;
    const skillRunKind = scheduledOwnerEvidence ? "scheduled" : options.unattendedAuthority !== undefined ? "headless" : "attended";
    const skillMemory = self.deps.skillMemory?.trackTurn(
      skillProject && !options.remoteControllerAuthority && (scheduledOwnerEvidence || (
        ((userKeyboardVerified && !noApprover) || options.unattendedAuthority !== undefined)
        && !turnExtensionPolicyContext.getStore()?.withholdSessionAuthority))
        && !turnExtensionPolicyContext.getStore()?.unattendedStage
        && self.sessionKind !== "subagent"
        ? {
            sessionId: effectiveSessionId,
            projectRoot: skillProject,
            runKind: skillRunKind,
            scheduled: scheduledOwnerEvidence,
            activeSkills: self.deps.skillOverlay?.list
              ? () => self.deps.skillOverlay?.list?.(effectiveSessionId) ?? [] : undefined,
            isCurrent: () => !turnSignal.aborted && self.sessionEpoch === sessionEpoch
              && self.getSessionProjectContext().projectRoot === skillProject,
          }
        : null,
    );
    let skillEvidenceCommitted = false;
    let skillCommand: string | undefined;
    // Extension starts nothing confines wait for a person: a turn the owner sent, here or from a paired device of theirs, asks one card each
    // (owner decision 2027-01-02); a turn nobody can answer starts none.
    // Any other turn only runs the ones a backend has come to confine since.
    const nobodyNow = () => nobodyToAsk({ headless: self.deps.headless, approvalSurface: approvalSurfaceNow(self.deps, effectiveSessionId, options.remoteControllerAuthority) });
    const sentByOwner = isRemoteControllerTurn ? isRemoteUserOrigin(inputOrigin) && isOwnersConnection(options.remoteControllerAuthority) : userKeyboardVerified;
    const personPresent = () => sentByOwner && isRemoteControllerAuthorityCurrent(options.remoteControllerAuthority) && options.unattendedAuthority === undefined && !nobodyNow();
    const runWithLocalOwner = <T>(operation: () => T): T => personPresent()
      ? runWithWindowsExtensionDesktopOwner(effectiveSessionId, turnSignal, operation)
      : operation();
    void runWithLocalOwner(() => settlePendingExtensionStarts(personPresent() || nobodyNow() ? { sessionId: effectiveSessionId, attended: personPresent() } : undefined));
    const runLifecycle = <T>(operation: () => Promise<T>): Promise<T> => {
      const inherited = turnExtensionPolicyContext.getStore();
      const otherPrincipal = otherPrincipalOf(lifecycleProvenance.toolTrustOrigin, lifecycleProvenance.approvalReasonPrefix) ||
        memoryCaptureTaint.has("staged-guidance");
      return runWithLocalOwner(() => turnExtensionPolicyContext.run(Object.freeze({
        ...inherited,
        allowExternalHooks: inherited?.allowExternalHooks !== false,
        headless: self.deps.headless,
        get approvalSurface() { return approvalSurfaceNow(self.deps, effectiveSessionId, options.remoteControllerAuthority); },
        remoteControllerAuthority: options.remoteControllerAuthority,
        floor: turnFloor(inherited?.floor, otherPrincipal ? otherPrincipalFloor(lifecycleProvenance.approvalReasonPrefix ?? "This principal requires local approval for the action.", floorFromFileReads(lifecycleProvenance.content)) : undefined),
        overlayTriggerOrigin: lifecycleProvenance.overlayTriggerOrigin, abortSignal: turnSignal,
      }), operation));
    };
    let initialGuidanceId: string | null = null;
    let agentMessageInputId: string | null = null;
    let retainHostInjectedMessages = false;
    let turnStateFinalized = false;
    let userTurnAppended = false;
    let inputSaveFailed = false;
    let transcriptPersistedAfterLoop = false;
    let journal: TurnJournal | null = null;
    // Host exit aborts and waits for turns to settle after their final durability write.
    const runningTurn = registerRunningTurn((reason) => ac.abort(reason));

    // Cover every path after exposing the controller; detach guidance before callbacks for idempotent cleanup.
    const finalizeTurnState = async (stepLimitReached = false) => {
      if (turnStateFinalized) return;
      turnStateFinalized = true;
      abortSignal?.removeEventListener("abort", onParentAbort);
      if (self.sessionEpoch !== sessionEpoch || (self.currentAbortController !== null && self.currentAbortController !== ac)) {
        if (self.currentAbortController === ac) self.currentAbortController = null;
        return;
      }
      self.currentAbortController = null;
      self.turnAdditionalDirectories = [];
      await self.dropPendingGuidance(stepLimitReached && !turnSignal.aborted ? "step-limit" : "turn-ended", callbacks);
    };

    let releaseTurn: (() => Promise<void>) | undefined;
    try {
    const settingsPath = unreadSettingsPath();
    if (settingsPath !== undefined) {
      const err = t("be_conversationLoop.settingsNotRead", { path: settingsPath });
      callbacks?.onError?.(err);
      throw new Error(err);
    }
    let routeResult = routeInput(turnInput);
    // The row this turn will add, which a move away from an easy model that lost its provider names before the row exists.
    const userMessageId = options.userMessageId ?? createDlpSafeUuid();
    try {
      // A pre-cancelled local chat still records its interruption. A command
      // or a turn requiring a separate writer must not start without a claim.
      const sessions = self.deps.memoryManager.sessions;
      if (turnSignal.aborted && (routeResult.route === "command" || sessions?.turnOwnerSignal)) {
        return interruptedBeforeRun();
      }
      const admission = !turnSignal.aborted && sessions?.beginOwnedTurn?.(
        effectiveSessionId,
        // Turn finalization detaches the parent before we return the ticket.
        abortSignal ? AbortSignal.any([turnSignal, abortSignal]) : turnSignal,
      );
      if (admission) {
        // An in-flight claim can still succeed after Stop. Collect the ticket
        // so the outer finally releases it before the next turn starts.
        releaseTurn = await admission;
        turnSignal.throwIfAborted();
      }
      if (self.providerPending) {
        await raceWithAbort(self.whenProviderReady(), turnSignal);
        turnSignal.throwIfAborted();
      }
      let activeLlm = conversationLlmSettings(self);
      if (!providerMatchesActiveChatRuntime(self.provider, activeLlm)) {
        try {
          // Revalidate provider posture at execution for stale loops missed by settings refresh.
          await raceWithAbort(self.refreshProvider(), turnSignal);
        } catch {
          // A failed rebuild clears the client and records its kind; the route stays unconfigured.
        }
        turnSignal.throwIfAborted();
        activeLlm = conversationLlmSettings(self);
      }
      // `/model` is the way off a conversation route that cannot be used, so it must not need that route.
      const leavesRoute = self.conversationRoute !== undefined && routeResult.route === "command" && routeResult.command === "model";
      if (!leavesRoute && !providerMatchesActiveChatRuntime(self.provider, activeLlm)
        && !await (await import("../orchestrator.js")).leaveEasy(self, userMessageId, "easy-unavailable", turnSignal)) {
        const err = chatRouteUnavailableMessage(self, self.providerBuildError);
        callbacks?.onError?.(err);
        throw new Error(err);
      }
    } catch (error) {
      if (turnSignal.aborted) return interruptedBeforeRun();
      throw error;
    }
    const classification = routeResult.route === "command" ? "command" : "general";
    self.tracer.step("ROUTE_RESOLVE", { route: routeResult.route });

    if (routeResult.route === "command") {
      // Builtins precede keyboard-only command files; expansion retains typed-input trust and permission intent.
      const expandedCommand = isUserKeyboardOrigin(inputOrigin) && !BUILTIN_SLASH_COMMANDS.has(routeResult.command)
        ? await expandKeyboardCommand(routeResult.command, routeResult.args, self.getSessionProjectContext().projectRoot)
        : null;
      if (expandedCommand !== null) {
        customCommandDisplayText = turnInput;
        turnInput = expandedCommand;
        routeResult = { route: "llm", input: turnInput };
      } else if (
        !BUILTIN_SLASH_COMMANDS.has(routeResult.command) &&
        self.deps.isSkillName?.(routeResult.command) === true
      ) {
        if (isUserKeyboardOrigin(inputOrigin)) skillCommand = routeResult.command;
        // Skills run as model turns with visible loading; builtins and user command files win name collisions.
        routeResult = { route: "llm", input: turnInput };
      } else {
        if (turnSignal.aborted) return interruptedBeforeRun();
        callbacks?.onInputAdmitted?.();
        // Session commands must release the turn controller before entering a session transition.
        if (routeResult.command !== "compact") self.currentAbortController = null;
        const replay = options.replay && { ...options.replay, signal: turnSignal };
        return await self.handleCommand(routeResult.command, routeResult.args, inputOrigin, callbacks, options.userMessageId, replay);
      }
    }

    self.tracer.step("TURN_ORCHESTRATE", { sessionId: self.sessionId });

    // Fire observe-only SessionStart once per session after command short-circuiting.
    if (self.sessionStartFiredFor !== effectiveSessionId) {
      self.sessionStartFiredFor = effectiveSessionId;
      await runLifecycle(() => self.fireLifecycleEvent(
        "SessionStart",
        { sessionMeta: self.sessionMetaForLifecycle(), sessionSource: self.sessionSource },
        effectiveSessionId,
      ));
    }

    // Blocking prompt hooks run before queryLoop and fail closed; unmatched trusted hooks allow.
    const promptGate = await runLifecycle(() => self.fireUserPromptSubmit(
          {
            inputText: options?.initialGuidance
              ? `${turnInput}\n\n${options.initialGuidance}`
              : turnInput,
            inputOrigin,
            route: routeResult.route,
            classification,
          },
          effectiveSessionId,
        ));
    if (promptGate.decision === "deny") {
      // Refused input is displayed but never accepted into history or query execution.
      if (callbacks?.onInputAdmitted && turnSignal.aborted) return interruptedBeforeRun();
      callbacks?.onInputAdmitted?.();
      self.currentAbortController = null;
      const refusalText = t("be_conversationLoop.userPromptBlocked", {
        reason: promptGate.reason,
      });
      const hookContext = hookInfluenceContext.getStore()?.context ?? [];
      const refusal = hookContext.length ? `${refusalText}\n\n${hookContext.map(({ text }) => text).join("\n\n")}` : refusalText;
      callbacks?.onTextDelta?.(refusal);
      callbacks?.onTurnComplete?.(refusal);
      log.warn(
        `runTurn: UserPromptSubmit hook REFUSED the prompt (turn blocked) — ${promptGate.reason}`,
      );
      return {
        text: refusal,
        toolCalls: [],
        route: routeResult.route,
        stopReason: "blocked",
      };
    }

    // Aggregate tool duration by call ID so parallel starts do not collide; prefer executor measurements.
    const turnStartedAt = Date.now();
    let turnTokensIn = 0;
    let turnTokensOut = 0;
    // Calibrate final projected context from the latest provider input and post-turn projection delta.
    self.lastRoundProviderInputTokens = 0;
    self.lastRoundInputProjection = null;
    let turnToolCount = 0;
    let turnCumulativeToolMs = 0;
    const turnToolStarts = new Map<string, number>();
    const turnToolBreakdown = new Map<string, { count: number; ms: number }>();
    const turnDecisionCounts = new Map<TurnDecisionKind, number>();
    const recordDecision = (event: TurnDecisionEvent): void => {
      turnDecisionCounts.set(event.kind, (turnDecisionCounts.get(event.kind) ?? 0) + 1);
      turnTrace?.span.addEvent(DECISION_EVENT_NAME, decisionAttributes(event));
      callbacks?.onDecision?.(event);
    };
    const wrappedCallbacks: TurnCallbacks | undefined = callbacks
      ? {
          ...callbacks,
          onDecision: recordDecision,
          onCompactStarted: (info) => {
            turnTrace?.span.addEvent("ave.compact.preflight", {
              "ave.compact.trigger_source": info.triggerSource,
              "ave.compact.estimated_before": info.estimatedBefore,
              "ave.compact.preflight": info.preflight,
            });
            callbacks.onCompactStarted?.(info);
          },
          onCompactOccurred: (result) => {
            turnTrace?.span.addEvent("ave.compact.applied", {
              "ave.compact.removed_messages": result.removedMessages,
              "ave.compact.freed_tokens": result.freedTokens,
              "ave.compact.estimated_after": result.estimatedAfter,
              ...(result.trigger ? { "ave.compact.trigger": result.trigger } : {}),
            });
            callbacks.onCompactOccurred?.(result);
          },
          onGuidanceInjected: (text, row) => {
            turnTrace?.span.addEvent("ave.guidance.staged", {
              "ave.guidance.disposition": "applied",
              "ave.guidance.chars": text.length,
            });
            callbacks.onGuidanceInjected?.(text, row);
          },
          onGuidanceDropped: (text, reason) => {
            turnTrace?.span.addEvent("ave.guidance.staged", {
              "ave.guidance.disposition": "dropped",
              "ave.guidance.chars": text.length,
            });
            callbacks.onGuidanceDropped?.(text, reason);
          },
          // Trace switches from the status stream: `onFallback` stays the caller's own notice sink, and the fallback chain
          // reads its presence to decide whether a mid-conversation switch can be shown.
          onLlmStatus: (status) => {
            if (status.phase === "fallback") {
              turnTrace?.span.addEvent("ave.provider.fallback", {
                ...(status.from !== undefined ? { "ave.provider.from": status.from } : {}),
                ...(status.to !== undefined ? { "ave.provider.to": status.to } : {}),
              });
            }
            callbacks.onLlmStatus?.(status);
          },
          onError: (error, systemNotice, classifierCategory, operation) => {
            if (!operation) turnTrace?.span.setStatus({
              code: SpanStatusCode.ERROR,
              ...(systemNotice ? { message: systemNotice } : {}),
            });
            callbacks.onError?.(error, systemNotice, classifierCategory, operation);
          },
          onToolStart: (name, input, meta) => {
            turnToolStarts.set(meta.toolUseId, Date.now());
            if (turnTrace) {
              turnTrace.toolSpans.set(
                meta.toolUseId,
                turnTrace.tracer.startSpan(`${TOOL_SPAN_PREFIX}${name}`, {
                  attributes: {
                    "gen_ai.tool.name": name,
                    "gen_ai.tool.call.id": meta.toolUseId,
                    "ave.tool.group_id": meta.groupId,
                    ...(meta.source ? { "ave.tool.source": meta.source } : {}),
                    ...(meta.category ? { "ave.tool.category": meta.category } : {}),
                    ...(meta.pluginId ? { "ave.tool.plugin_id": meta.pluginId } : {}),
                  },
                },
                // Set tool-span parents explicitly; this relation must not rely on an installed context manager.
                otelTrace.setSpan(otelContext.active(), turnTrace.span)),
              );
            }
            callbacks.onToolStart?.(name, input, meta);
          },
          onToolEnd: (name, result, isError, meta, uiPayload, durationMs) => {
            const startedAt = turnToolStarts.get(meta.toolUseId);
            turnToolStarts.delete(meta.toolUseId);
            // Prefer executor duration, then start/end wall time; missing start contributes zero.
            const elapsed =
              typeof durationMs === "number" &&
              Number.isFinite(durationMs) &&
              durationMs >= 0
                ? durationMs
                : startedAt !== undefined
                  ? Math.max(0, Date.now() - startedAt)
                  : 0;
            turnToolCount += 1;
            turnCumulativeToolMs += elapsed;
            const toolSpan = turnTrace?.toolSpans.get(meta.toolUseId);
            if (toolSpan) {
              turnTrace?.toolSpans.delete(meta.toolUseId);
              toolSpan.setAttributes(toolSpanEndAttributes(result, isError, elapsed));
              if (isError) toolSpan.setStatus({ code: SpanStatusCode.ERROR });
              toolSpan.end();
            }
            const prev = turnToolBreakdown.get(name) ?? { count: 0, ms: 0 };
            turnToolBreakdown.set(name, {
              count: prev.count + 1,
              ms: prev.ms + elapsed,
            });
            callbacks.onToolEnd?.(
              name,
              result,
              isError,
              meta,
              uiPayload,
              elapsed,
            );
          },
        }
      : undefined;
    const callbacksForLoop = wrappedCallbacks ?? callbacks;
    await prepareLargeResume(self, effectiveSessionId, turnSignal, callbacksForLoop);
    // An interrupted turn inherits the restored tool and input provenance, never the empty display placeholder.
    const resumedExternalContent = options.resumesInterruptedTurn === true
      && continuedTurnTookExternalContent(self.history.getMessages(), (name) => self.deps.toolRegistry.findByName(name));
    if (resumedExternalContent) memoryCaptureTaint.add("external-tool-result");
    const resumedOtherContent = resumedExternalContent
      || options.resumesInterruptedTurn === true && continuedTurnHeldOtherContent(self.history.getMessages());
    const resumesOtherInput = resumedExternalContent
      || options.resumesInterruptedTurn === true && continuedTurnHeldOtherInput(self.history.getMessages());

    const userContent: string | import("../llm/types.js").UserContentPart[] =
      attachmentParts.length > 0
        ? [{ type: "text" as const, text: turnInput }, ...attachmentParts]
        : turnInput;
    const personaPromptMeta = options?.rolePrompt?.id
      ? {
          id: options.rolePrompt.id,
          name: options.rolePrompt.name,
          ...(options.rolePrompt.origin ? { origin: options.rolePrompt.origin } : {}),
        }
      : undefined;
    // Render staged input with provenance from its claimed origin envelope, never as genuine user text.
    // Direct callers also need origin-envelope binding to prevent impersonating another source.
    const stagedKind = stagedOriginForInput(inputOrigin);
    const importedTrigger = stagedKind
      ? (() => {
          const parsed = parseStagedEnvelopePayload(turnInput);
          return parsed && parsed.kind === stagedKind ? parsed : null;
        })()
      : null;
    if (inputOrigin === "agent-message" || options.continuesGoal) {
      // The id handed in belongs to the report that comes with a goal's turn, not to the goal's own row.
      agentMessageInputId = (options.continuesGoal ? undefined : options.hostInjectionId) ?? randomUUID();
    }
    // Show typed resource markers rather than server attachment bodies in the user transcript bubble.
    const carriesResourceAttachment = countResourceAttachmentFences(attachmentParts) > 0;
    // A replayed row stays what it was: the click does not show who wrote it.
    const replacedRow = options.replay && self.history.getMessages()[options.replay.from];
    const replaced = replacedRow?.meta;
    const provenByKeyboard = userKeyboardVerified && !isRemoteControllerTurn && options.unattendedAuthority === undefined && !options.resumesInterruptedTurn;
    // The archive stays with a text that still starts with its preview; any other edit is a new text.
    const archived = replacedRow?.role === "user" && turnInput.startsWith(userContentText(replacedRow.content).slice(0, replaced?.archivedText?.shown)) ? replaced?.archivedText : undefined;
    const typedAnew = !archived && replaced?.archivedText?.typed === true && !ARCHIVED_NOTE.test(options.displayText ?? turnInput);
    const typedText = options.typedText ?? (provenByKeyboard ? replaced?.typedText?.filter((text) => turnInput.includes(text)) : undefined) ?? [];
    const typedByUser = options.typedText || typedText.length ? typedText.length === 1 && typedText[0] === (options.displayText ?? turnInput)
      : provenByKeyboard && (!options.replay || replaced?.typedByUser === true || typedAnew);
    const userMeta: MessageMeta = {
      // Preserve a caller-announced row ID; append mints one only if absent.
      messageId: userMessageId,
      ...(agentMessageInputId ? { hostInjectionId: agentMessageInputId, ...(options.continuesGoal ? { continuesGoal: true as const } : { hostInputKind: "agent-message" as const }) } : {}),
      ...(personaPromptMeta ? { activePersonaPrompt: personaPromptMeta } : {}),
      ...(options.resumesInterruptedTurn ? { resumesInterruptedTurn: true as const } : {}),
      ...(typedByUser ? { typedByUser: true as const } : typedText.length ? { typedText } : {}),
      ...(archived ? { archivedText: { file: archived.file, sha256: archived.sha256, shown: archived.shown, ...(archived.typed && provenByKeyboard ? { typed: true as const } : {}) } } : {}),
      ...(options.displayText !== undefined
        ? { displayText: options.displayText }
        : customCommandDisplayText !== undefined
          ? { displayText: customCommandDisplayText }
          : carriesResourceAttachment
          ? { displayText: turnInput }
          : {}),
      ...(importedTrigger
        ? {
            displayText: importedTrigger.body,
            importedTrigger: {
              sessionId: `history-imported-${self.sessionId}-${turnStartedAt}`,
              source: importedTrigger.source,
              prompt: turnInput,
              summary: importedTrigger.body,
              toolCallCount: 0,
              importedAt: new Date(turnStartedAt).toISOString(),
            },
          }
        : {}),
    };

    const fromOwner = isRemoteUserOrigin(inputOrigin) && (isOwnersConnection(options.remoteControllerAuthority) || isOwnComputerJob(options.remoteControllerAuthority));
    // The composer or the command line says what was typed there. A job and the phone page report nothing, and their text counts as typed
    // (owner decision 2026-11-02); a message sent again keeps what it had.
    const reportsTyping = !fromOwner || isRemoteConnection(options.remoteControllerAuthority);
    if ((isUserKeyboardOrigin(inputOrigin) || inputOrigin === "queue-auto" || fromOwner) && options.resumesInterruptedTurn !== true) {
      const kept = replaced?.typedOwnAddresses?.sessionId === effectiveSessionId ? replaced.typedOwnAddresses.addresses : [];
      Object.assign(userMeta, typedOwnAddressMeta(effectiveSessionId, input,
        reportsTyping ? [...options.typedAddresses ?? [], ...kept] : "all"));
    }

    // Stamp exactly the row holding a child report, whether turn input or guidance.
    if (options?.subAgentReport && !options.initialGuidance && inputOrigin === "agent-message") {
      userMeta.subAgentReport = options.subAgentReport;
    }
    // Persist the prefix choice before even an interrupted first turn can leave a transcript.
    if (self.sessionToolHelp && !self.deps.disableSessionPersistence && self.history.length === 0
      && self.sessionKind === "main" && effectiveSessionId === self.sessionId) {
      const { sessions } = self.deps.memoryManager;
      // The update below looks again under the lock, and refuses a record it cannot read.
      const stored = metadataIfReadable(sessions.readSessionMetadataStrict(effectiveSessionId));
      if (!stored?.toolHelp) {
        const toolHelp = self.sessionToolHelp;
        const project = self.sessionProjectIsDefault ? undefined : self.getSessionProjectContext();
        await sessions.updateSessionMetadata(effectiveSessionId, (current) => {
          if (current?.toolHelp) return undefined;
          return { ...project, ...current, sessionKind: "main", toolHelp };
        }, { projectRoot: project?.projectRoot, hint: "before-journal" });
      }
    }
    // The prompt gate can still refuse or be cancelled. Only now may replay revoke the old rows' quote evidence.
    if ((options.replay || callbacks?.onInputAdmitted) && turnSignal.aborted) {
      return interruptedBeforeRun();
    }
    options.replay?.accept();
    const isFirstMessage = self.history.length === 0;
    if (options.compactTools && options.unattendedAuthority && isFirstMessage && self.sessionSource !== "resume"
      && self.sessionKind === "main"
      && effectiveSessionId === self.sessionId) {
      self.compactToolsSessionId = effectiveSessionId;
    }
    const memoryQuery = memoryTurnQuery(input, self.history.getMessages());
    const turnUserMessage = self.history.append({
      role: "user",
      content: userContent,
      ...(Object.keys(userMeta).length > 0 ? { meta: userMeta } : {}),
    }, (isUserKeyboardOrigin(inputOrigin) || isRemoteControllerTurn) && options?.resumesInterruptedTurn !== true
      ? { principal: "user-keyboard", userText: { sessionId: effectiveSessionId, text: input } }
      : undefined);
    if (options?.initialGuidance) {
      initialGuidanceId = options?.hostInjectionId ?? randomUUID();
      self.history.append({
        role: "user",
        content: options.subAgentReport ? options.initialGuidance : t("be_conversationLoop.guidanceInjectionHeader", {
          joined: options.initialGuidance,
        }),
        meta: {
          hostInjectionId: initialGuidanceId,
          hostInputKind: "guidance",
          withinTurn: true,
          ...(options.initialGuidanceDisplayText !== undefined ? { displayText: options.initialGuidanceDisplayText } : {}),
          ...(options.subAgentReport ? { subAgentReport: options.subAgentReport } : {}),
        },
      });
    }
    const influence = hookInfluenceContext.getStore();
    // Persist hook context with the question, but publish its progress only
    // once the receiving surface has a turn to attach it to.
    let pendingGuidance: Array<() => void> | undefined = influence ? [] : undefined;
    if (influence) {
      influence.onContext = ({ text, ownHook }) => {
        memoryCaptureTaint.add(ownHook ? "own-hook" : "staged-guidance");
        const row = self.history.append({ role: "user", content: text, meta: { hostInjectionId: randomUUID(), withinTurn: true, hostInputKind: "guidance", ...(ownHook ? { ownHook } : {}) } });
        const publish = () => callbacks?.onGuidanceInjected?.(text, { messageId: row.meta.messageId });
        if (pendingGuidance) pendingGuidance.push(publish);
        else publish();
      };
      for (const added of influence.context) influence.onContext(added);
    }
    self.tracer.step("HISTORY_APPEND", {
      role: "user",
      historySize: self.history.length,
    });
    // The existing baseline write is the receipt boundary. A save failure
    // leaves one live in-memory turn, with one notice per storage outage.
    inputSaveFailed = !await flushTranscript(self, "turn-accepted");
    userTurnAppended = true;
    callbacks?.onInputAdmitted?.();
    if (pendingGuidance) for (const publish of pendingGuidance) publish();
    pendingGuidance = undefined;
    if (inputSaveFailed) void notifyUnsaved(self, effectiveSessionId);

    const judged = self.deps.picksModelByTask && self.sessionKind === "main" && !noApprover
      && (userKeyboardVerified || isRemoteControllerTurn) && options.unattendedAuthority === undefined
      && !options.routineScope && !turnExtensionPolicyContext.getStore()?.unattendedStage && !self.deps.modelOverride;
    // Only a host-validated plugin-prompt turn may carry turn-scoped plugin ids.
    const resolveScope = () => self.resolveToolScope(input,
      inputOrigin === "plugin-prompt-emitted" ? options.turnScopedPluginIds : undefined, effectiveSessionId);
    const delegated = self.sessionKind === "subagent" && !noApprover && !self.deps.modelOverride && !isUnattendedTurn(effectiveSessionId)
      ? options.delegatedTask : undefined;
    const taskMessage = {
      messageId: turnUserMessage.meta.messageId, text: delegated?.text ?? input, profile: options.rolePrompt?.name, signal: turnSignal,
      ...(delegated ? { isDelegated: true as const } : {}),
      hasImages: attachmentParts.some((part) => part.type === "image"),
      requestTokens: () => {
        const messageScope = resolveScope();
        return self.projectProviderRequestInput({
          systemPrompt: self.buildSystemPromptForScope(messageScope, effectiveSessionId),
          messages: [turnUserMessage],
          toolSchemas: self.rebuildToolSchemas(messageScope),
        }).totalTokens;
      },
    };
    // Runs beside the steps below that do not depend on the model; the first one that does waits for it.
    const picking = judged ? (await import("../orchestrator.js")).judgeTask(self, isFirstMessage, taskMessage)
      : delegated ? (await import("../orchestrator.js")).judgeDelegated(self, delegated.fromOutside, taskMessage) : undefined;
    // Start append journaling after the baseline flush; snapshot partial streaming text for crash recovery.
    if (!self.deps.disableSessionPersistence) {
      journal = new TurnJournal(self.deps.memoryManager, self.sessionId, self.history);
      journal.begin();
      self.activeTurnJournal = journal;
    }

    // Once per turn, before any request is measured or built, so every round's selection for this query can use it.
    await self.prepareMemoryQuery(memoryQuery, turnSignal);
    if (picking) await picking;

    // Set tool scope before prompt building so advertised schemas match execution scope.
    const scope = resolveScope();
    const initialToolSchemas = self.rebuildToolSchemas(scope);

    // A turn recovers once from a request that was too long; one that starts with that recovery has used it.
    const tooLongRecovery = { used: self.contextErrorPending };
    // Preflight measures the outgoing prompt, wire history, and schemas; rebuild after compact mutation.
    if (self.provider && !self.deps.disableSessionPersistence) {
      const projectionContext = self.createRequestProjectionContext(
        scope,
        options?.originSource ?? null,
        options?.rolePrompt,
        initialToolSchemas,
        effectiveSessionId,
        memoryQuery,
      );
      self.clearAgedToolResultsAtTurnStart(projectionContext, callbacksForLoop);
      await self.runPreflightGuard(projectionContext, turnSignal, callbacks, { turnStartMessageId: turnUserMessage.meta.messageId });
    }

    // The first attended turn re-admits, once, the notes Ave's own change history vouches for, before this turn's prompt reads notes
    // (owner decision 2026-12-21). A failure leaves them held out, which is the safe state, and the next attended turn tries again.
    if (personPresent() && !isRemoteControllerTurn && self.sessionKind !== "subagent" && isAveHomeMemoryNoteReadmissionDue()) {
      try {
        const readmission = await self.deps.memoryManager.readmitLegacyMemoryNotesOnce();
        if (readmission) {
          log.info({ readmitted: readmission.readmitted, heldOut: readmission.heldOut.length }, "memory note re-admission finished");
        }
      } catch (error) {
        log.warn({ err: error }, "memory note re-admission failed; notes Ave cannot vouch for stay held out");
      }
    }
    const systemPrompt = self.buildSystemPromptForScope(scope, effectiveSessionId);
    self.tracer.step("PROMPT_ASSEMBLE", {
      promptLen: systemPrompt.length,
      activePlugins: scope.activePluginIds.size,
    });
    // Lazy-load the round loop on first turn; load failures reject through normal cleanup.
    const { queryLoop } = await import("./query-loop.js");
    const { leaveEasy, mayMoveUp, watchForStuck } = await import("../orchestrator.js");
    let result: Awaited<ReturnType<typeof QueryLoopModule.queryLoop>>;
    // Clean root turns dispatch Stop; child runs dispatch SubagentStop; other nested turns observe only.
    let stopHookDispatched = false;
    const subagentStop = options?.subagentStop;
    const onStopHook = subagentStop || !options?.spawnDepth
      ? async ({ toolCount, stopHookActive }: { toolCount: number; stopHookActive: boolean }) => runLifecycle(async () => {
          stopHookDispatched = true;
          if (subagentStop) {
            subagentStop.onDispatched();
            return fireContinuableStop(self.deps, self.sessionId, "SubagentStop", {
              ...(subagentStop.agentId !== undefined ? { agentId: subagentStop.agentId } : {}),
              ...(subagentStop.agentType !== undefined ? { agentType: subagentStop.agentType } : {}),
              stopReason: "end_turn",
              stopHookActive,
            }, effectiveSessionId, self.getSessionExecutionCwd());
          }
          return fireContinuableStop(self.deps, self.sessionId, "Stop", {
            stopReason: "end_turn",
            toolCount,
            durationMs: Math.max(0, Date.now() - turnStartedAt),
            stopHookActive,
          }, effectiveSessionId, self.getSessionExecutionCwd());
        })
      : undefined;
    // Bind async context to the effective session ID so delegates read isolated session activations.
    // Only an authenticated user turn, with nothing else speaking through it, may type into the user's own host terminal.
    const hostTerminalTurn = (userKeyboardVerified || isRemoteControllerTurn) && isUntaintedToolTrustOrigin(toolTrustOrigin) && memoryCaptureTaint.size === 0
      && options?.unattendedAuthority === undefined && self.sessionKind !== "subagent"
      ? { sessionId: effectiveSessionId, turnId: turnUserMessage.meta.messageId } : undefined;
    const stuckWatch = judged || delegated ? watchForStuck(self, turnUserMessage.meta.messageId) : undefined;
    const sentBy = {
      inputOrigin, keyboardVerified: userKeyboardVerified, remoteControllerAuthority: options.remoteControllerAuthority,
      delegated: options.unattendedAuthority !== undefined || self.sessionKind === "subagent" && !isOwnComputerJob(options.remoteControllerAuthority),
      helper: self.deps.helpedConversation !== undefined && options.unattendedAuthority === undefined,
    };
    const callerContent = start.caller?.content, callerBefore = callerContent && takenInBefore(callerContent);
    const took = {
      external: false, commands: false,
      before: resumesOtherInput || callerBefore === "external" ? "external" as const : resumedOtherContent || callerBefore === "commands" ? "commands" as const : "nothing" as const,
    };
    if (influence) {
      // What a hook from outside answered weighs on the turn and on memory like the answer of a web page.
      influence.onOutside = () => { memoryCaptureTaint.add("external-tool-result"); took.external = true; };
      if (influence.outside) influence.onOutside();
    }
    // The memory rule marks a report too; here it is only what its helper read.
    const contentNow = (current: Pick<Parameters<typeof turnContent>[0], "trustOrigin" | "approvalReasonPrefix" | "stagedOrigin" | "agentMessageJoined">) => turnContent({
      ...current, ...sentBy, ...took, start, startTrustOrigin: toolTrustOrigin,
      taintReasons: reportsOnlyFileReads ? [...memoryCaptureTaint].filter((reason) => reason !== "initial-guidance") : memoryCaptureTaint,
    });
    // A helper begins as the turn that started or continued it stood, so its calls ask where that turn's own would.
    const callerOrigin = isUntaintedToolTrustOrigin(toolTrustOrigin) && (callerContent?.files || callerContent?.speaks === "others") ? "file-content" as const : undefined;
    const runQueryWithContext = () => runWithTurnDenials(() => runWithHostTerminalTurn(hostTerminalTurn, () => runWithAgentObservationTurn({ sessionId: effectiveSessionId, turnId: turnUserMessage.meta.messageId }, () => sessionContext.run({ sessionId: effectiveSessionId }, () =>
      queryLoop(
        self,
        systemPrompt,
        scope,
        callbacksForLoop,
        turnSignal,
        options?.originSource ?? null,
        {
          maxRounds: options?.maxRounds,
          claimRound: options?.claimRound,
          thinkingOverride: options?.thinkingOverride,
          sessionIdOverride: options?.sessionIdOverride,
          spawnDepth: options?.spawnDepth,
          stageSubAgents: options?.stageSubAgents,
          approvalReasonPrefix: options?.approvalReasonPrefix,
          remoteControllerAuthority: options?.remoteControllerAuthority,
          start,
          inputOrigin,
          a2aCausalContext: options?.a2aCausalContext,
          toolTrustOrigin: callerOrigin ?? reportTrustOrigin,
          ...(requestAnchor ? { requestAnchor } : {}),
          permissionUserIntent,
          rolePrompt: options?.rolePrompt,
          onMemoryCaptureTaint: (reason) => memoryCaptureTaint.add(reason),
          onPermissionProvenanceChanged: (provenance) => { lifecycleProvenance = provenance; },
          memoryQuery,
          turnMessageId: turnUserMessage.meta.messageId,
          tooLongRecovery,
          isMemoryWriteTainted: () => memoryCaptureTaint.size > 0,
          onOtherContent: (kind) => { took[kind] = true; },
          contentNow,
          ...(stuckWatch ? { stuckWatch } : {}),
          ...(mayMoveUp(self) ? { leaveEasy: (reason: LeaveReason) => leaveEasy(self, turnUserMessage.meta.messageId, reason, turnSignal) } : {}),
          isMemoryExternalToolResult: () => memoryCaptureTaint.has("external-tool-result"),
          ...(onStopHook ? { onStopHook } : {}),
        },
      ),
    ))));
    // A child's edits belong to the turn that started it, which records those of a helper of its conversation. A job from another own computer has none: it keeps its own, like a chat turn.
    const editsForParent = self.sessionKind === "subagent" && options?.remoteControllerAuthority?.kind !== "own-computer";
    if (editsForParent && self.deps.helpedConversation === undefined) await markCodeCheckpointUnavailable();
    const runQuery = () => runWithLocalOwner(() => skillMemory ? skillMemory.run(runQueryWithContext) : runQueryWithContext());
    const { guidanceStepLimitReached, ...queryResult } = self.deps.disableSessionPersistence || editsForParent
      ? await runQuery()
      : await withCodeCheckpoint({ sessionId: effectiveSessionId, messageId: turnUserMessage.meta.messageId }, runQuery);
    result = queryResult;
    // Read after the loop, which may have left the easy model for the hard one.
    const subscriptionRuntime = self.provider?.subscriptionRuntime;
    const isSubscriptionRuntime = subscriptionRuntime !== undefined;
    const subscriptionAuditRoute = subscriptionRuntime
      ? `subscription:${subscriptionRuntime.provider}/${subscriptionRuntime.model || "default"}`
      : undefined;
    await finalizeTurnState(guidanceStepLimitReached || result.stopReason === "round-cap");
    const committedHostInput = commitsHostInjectedMessages(result.stopReason);
    // A failed turn keeps the input rows a sent request carried (marked failedTurn) and removes the rest.
    for (const injectionId of committedHostInput ? [] : [initialGuidanceId, agentMessageInputId]) {
      if (injectionId) self.history.retireHostInjection(injectionId);
    }
    // A kept report counts as delivered, committed or not: the model has seen it, so the renderer shows it too.
    const reportRow = options.initialGuidance
      ? self.history.getMessages().find((message) => message.meta?.hostInjectionId === initialGuidanceId)
      : inputOrigin === "agent-message"
        && (committedHostInput || self.history.getMessages().some((message) => message.meta?.messageId === turnUserMessage.meta.messageId))
        ? turnUserMessage
        : undefined;
    // Only a sent guidance row survives retirement. Persist its receipts with
    // the row so a failed save cannot consume mail the next attempt still needs.
    if ((result.initialProviderUnavailable || result.providerFailurePasses) && options.resumeGuidanceReceipts && reportRow?.meta?.failedTurn
      && reportRow.meta.hostInputKind === "guidance") {
      self.history.updateRowMeta(reportRow, { resumeGuidanceReceipts: options.resumeGuidanceReceipts });
    }
    if (!committedHostInput) {
      initialGuidanceId = null;
      agentMessageInputId = null;
    }
    if (options.subAgentReport && reportRow) {
      const messageId = reportRow?.meta?.messageId;
      if (messageId) {
        try {
          callbacks?.onGuidanceInjected?.(
            options.initialGuidanceDisplayText ?? options.displayText ?? options.initialGuidance ?? input,
            { messageId, source: { kind: "sub-agent", ...options.subAgentReport } },
          );
        } catch {
          // Display delivery cannot invalidate a committed report.
        }
      }
    }
    // Carry newly activated plugin scope into the next turn; prompt-only scope ends here.
    if (!options?.routineScope) {
      self.lastTurnScope = carriedPluginIds(scope);
    }
    const projectFinalInput = () => self.projectProviderRequestInput({
      systemPrompt: result.finalSystemPrompt,
      messages: self.history.getMessages(),
      toolSchemas: result.finalToolSchemas,
    });
    const postTurnToolExposure = self.buildToolExposureMetrics(
      scope,
      result.finalToolSchemas,
      projectFinalInput(),
      result.lookedUpToolNames,
    );

    // Observe terminal Stop before persistence; a lifecycle hook cannot block the internal save chain.
    if (!(stopHookDispatched && result.stopReason === "end_turn" && !subagentStop)) await runLifecycle(() => self.fireLifecycleEvent(
      "Stop",
      {
        ...(result.stopReason !== undefined
          ? { stopReason: result.stopReason }
          : {}),
        toolCount: result.toolCalls.length,
        durationMs: Math.max(0, Date.now() - turnStartedAt),
      },
      effectiveSessionId,
    ));

    self.tracer.step("POST_TURN", {
      toolCallCount: result.toolCalls.length,
      stopReason: result.stopReason,
      ...postTurnToolExposure,
    });
    let terminalTranscriptCommitted = false;
    if (self.deps.postTurnHookChain) {
      const hookResult = await self.deps.postTurnHookChain.run({
        sessionId: self.sessionId,
        turnMessageId: turnUserMessage.meta.messageId,
        ...self.getSessionProjectContext(),
        messages: self.history.getMessages(),
        // Only original textual user input can be capture evidence, never attachments or generated content.
        input: turnInput,
        inputOrigin,
        memoryCaptureTaint: [...memoryCaptureTaint],
        findTool: (name) => self.deps.toolRegistry.findByName(name),
        output: result.text,
        stopReason: result.stopReason,
        toolCalls: result.toolCalls.map((tc) => ({
          name: tc.name,
          isError: false,
        })),
        toolExposure: postTurnToolExposure,
        extensionToolsHeldBack: self.extensionToolsHeldBack,
        route: subscriptionAuditRoute ?? routeResult.route,
        ...(isSubscriptionRuntime && result.subscriptionUsage.length > 0
          ? { subscriptionUsage: result.subscriptionUsage }
          : {}),
        ...(!isSubscriptionRuntime
          ? {
              tokenUsage: result.usage,
              usageByModel: result.usageByModel,
              vendorProvider: result.vendorProvider,
              vendorModel: result.vendorModel,
              ...(result.modelSettings ? { modelSettings: result.modelSettings } : {}),
            }
          : {}),
      });
      // Align memory with marker-stripped output before the final summary save can overwrite clean history.
      terminalTranscriptCommitted = hookResult.transcriptPersisted === true;
      const shouldRestoreHookHistory = hookResult.detector.cleanedText !== result.text;
      if (shouldRestoreHookHistory) {
        const beforeCount = self.history.getMessages().length;
        const afterCount = hookResult.messagesForPersistence.length;
        log.info(
          `post-turn: history mutation — ${beforeCount} → ${afterCount} msgs (canonical persistence applied to history reference)`,
        );
        self.history.clear();
        self.history.restore(hookResult.messagesForPersistence);
      }
      if (hookResult.detector.cleanedText !== result.text) {
        result = { ...result, text: hookResult.detector.cleanedText };
      }
    } else {
      // Child fallback saves stay isolated from parent audit and extraction hooks.
      // Do not stub after the turn: preserving the reusable prefix avoids cache churn.
      if (!self.deps.disableSessionPersistence) {
        await self.deps.memoryManager.sessions.saveSession(
          self.sessionId,
          self.history.getMessages(),
        );
        terminalTranscriptCommitted = true;
      }
      // Child fallback audits use the same vendor/model route format as post-turn hooks.
      const auditRoute = subscriptionAuditRoute
        ?? (result.usage && result.vendorProvider && result.vendorModel
          ? `${result.vendorProvider}/${result.vendorModel}`
          : routeResult.route);
      logPermissionEvent("conversation_turn_finished", { sessionId: permissionLogId(self.sessionId, "session"), route: permissionLogId(auditRoute) });
      self.deps.idleScheduler?.signalConversation();
    }
    transcriptPersistedAfterLoop = true;

    // Summarize completed text or reasoning spend; suppress interrupted, error, and authorization-only turns.
    const turnProducedAnswer =
      result.text.trim().length > 0 ||
      self.history.getLastAssistantThought().trim().length > 0;
    const willEmitSummary =
      result.stopReason !== "interrupted" &&
      result.stopReason !== "context-error" &&
      // Error notice rows must not receive completed-turn badges from partial failed-round usage.
      result.stopReason !== "stream-error" &&
      turnProducedAnswer;
    // Record diagnostic shape even when interrupted or failed turns suppress their summary.
    if (turnTrace) {
      turnTrace.span.setAttributes({
        "ave.turn.tool_count": turnToolCount,
        "ave.turn.duration_ms": Math.max(0, Date.now() - turnStartedAt),
        "ave.turn.stop_reason": result.stopReason ?? "",
      });
      for (const [kind, count] of turnDecisionCounts) {
        turnTrace.span.setAttribute(`ave.decision.${kind}`, count);
      }
    }
    const billableTurnUsage = isSubscriptionRuntime ? undefined : result.usage;
    const billableUsageByModel = isSubscriptionRuntime ? [] : result.usageByModel;
    const subscriptionTurnUsage = isSubscriptionRuntime ? result.subscriptionUsage : [];
    const subscriptionTotals = aggregateSubscriptionUsage(subscriptionTurnUsage);
    log.info(
      `turn_summary: emit decision — stopReason="${result.stopReason}" textLen=${result.text.trim().length} thoughtLen=${self.history.getLastAssistantThought().trim().length} usage=${billableTurnUsage ? `in=${billableTurnUsage.inputTokens} out=${billableTurnUsage.outputTokens}` : "MISSING"} → willEmit=${willEmitSummary}`,
    );
    if (willEmitSummary) {
      // Input fullness is provider-calibrated final request context; output and cache usage aggregate every round.
      // Fresh billing input subtracts per-round cache usage, never turn cache from last-round input.
      const postTurnProjection = projectFinalInput();
      const lastRoundProjection =
        self.lastRoundInputProjection ?? postTurnProjection;
      turnTokensIn = projectNextTurnInputTokens({
        providerInputTokens: self.lastRoundProviderInputTokens,
        lastRoundProjection,
        postTurnProjection,
      });
      self.lastContextInputTokens = turnTokensIn;
      self.lastContextInputProjectionTokens = postTurnProjection.totalTokens;
      turnTokensOut = billableTurnUsage?.outputTokens
        ?? (subscriptionTotals.outputTokens + subscriptionTotals.reasoningOutputTokens);
      const turnCacheRead = billableTurnUsage?.cacheReadTokens ?? subscriptionTotals.cacheReadTokens;
      const turnCacheWrite = billableTurnUsage?.cacheWriteTokens ?? subscriptionTotals.cacheWriteTokens;
      const turnFreshInput = isSubscriptionRuntime
        ? subscriptionTotals.inputTokens
        : Math.max(
          0,
          (billableTurnUsage?.inputTokens ?? 0) - turnCacheRead - turnCacheWrite,
        );
      const breakdown =
        turnToolBreakdown.size > 0
          ? Object.fromEntries(turnToolBreakdown.entries())
          : undefined;
      const uniqueUsageModelKeys = new Set(
        billableUsageByModel.map(
          (segment) => `${segment.vendorProvider}\u0000${segment.vendorModel}`,
        ),
      );
      const singleUsageModel =
        uniqueUsageModelKeys.size === 1 && billableUsageByModel[0]
          ? billableUsageByModel[0]
          : undefined;
      const turnSummaryPayload = {
        ...(result.stopReason === "end_turn" ? { endedByEndTurn: true as const } : {}),
        turnDurationMs: Math.max(0, Date.now() - turnStartedAt),
        toolCount: turnToolCount,
        cumulativeToolMs: turnCumulativeToolMs,
        tokensIn: turnTokensIn,
        freshInputTokens: turnFreshInput,
        tokensOut: turnTokensOut,
        usageReported: billableTurnUsage !== undefined || billableUsageByModel.length > 0 || subscriptionTurnUsage.length > 0,
        ...(turnCacheRead > 0 ? { cacheReadTokens: turnCacheRead } : {}),
        ...(turnCacheWrite > 0 ? { cacheWriteTokens: turnCacheWrite } : {}),
        ...(singleUsageModel
          ? {
              vendorProvider: singleUsageModel.vendorProvider,
              vendorModel: singleUsageModel.vendorModel,
            }
          : {}),
        ...(billableUsageByModel.length > 0
          ? { usageByModel: billableUsageByModel }
          : {}),
        ...(subscriptionTurnUsage.length > 0
          ? { subscriptionUsage: subscriptionTurnUsage }
          : {}),
        ...(turnDecisionCounts.size > 0
          ? { decisionCounts: Object.fromEntries(turnDecisionCounts) }
          : {}),
        ...(breakdown ? { breakdown } : {}),
        ...(!isSubscriptionRuntime && result.modelSettings
          ? {
              modelSettings: {
                ...result.modelSettings,
                // Remaining window is diagnostic; it does not clamp requests.
                remainingContextOutputTokens: Math.max(0, result.modelSettings.contextWindow.tokens - turnTokensIn),
              },
            }
          : {}),
      };
      if (turnTrace) {
        turnTrace.span.setAttributes({
          "gen_ai.usage.input_tokens": billableTurnUsage?.inputTokens ?? 0,
          "gen_ai.usage.output_tokens": turnTokensOut,
          "gen_ai.usage.cache_read_input_tokens": turnCacheRead,
          "ave.usage.fresh_input_tokens": turnFreshInput,
        });
      }
      // Persist summary on the final assistant row so reload reproduces usage and cost without rerunning.
      let attachedTurnSummary = false;
      try {
        attachedTurnSummary =
          self.history.attachTurnSummaryToLastAssistant(turnSummaryPayload);
      } catch {
      }
      let turnSummaryDurable =
        attachedTurnSummary && self.deps.disableSessionPersistence === true;
      if (attachedTurnSummary && !self.deps.disableSessionPersistence) {
        try {
          await self.deps.memoryManager.sessions.saveSession(
            self.sessionId,
            self.history.getMessages(),
          );
          turnSummaryDurable = true;
        } catch (err) {
          log.warn("turn_summary final save failed: %s", err);
        }
      }
      if (turnSummaryDurable) {
        try {
          callbacks?.onTurnSummary?.(turnSummaryPayload);
        } catch {
        }
      }
    }

    callbacks?.onTurnComplete?.(result.text);

    // Only clean turns re-arm exhausted context and TPM recovery budgets.
    if (
      result.stopReason !== "context-error" &&
      result.stopReason !== "stream-error" &&
      result.stopReason !== "interrupted"
    ) {
      // Reset consecutive recovery counts after clean completion; aborted turns cannot reset the spending cap.
      self.contextErrorRecoveryCount = 0;
      if (self.recoveryExhausted || self.rateLimitRecoveryAttempted) {
        const wasRecoveryExhausted = self.recoveryExhausted;
        self.recoveryExhausted = false;
        self.rateLimitRecoveryAttempted = false;
        log.info(
          wasRecoveryExhausted
            ? "runTurn: recoveryExhausted reset — clean turn, recovery re-armed"
            : "runTurn: rate-limit recovery reset — clean turn, recovery re-armed",
        );
      }
    }

    // Notify only completed text answers, excluding interruption and provider/context failures.
    if (
      result.stopReason !== "interrupted" &&
      result.stopReason !== "context-error" &&
      result.stopReason !== "stream-error" &&
      typeof result.text === "string" &&
      result.text.trim().length > 0
    ) {
      try {
        await self.deps.notificationService?.fire({
          kind: "turn-end",
          title: t("be_conversationLoop.notificationTurnEndTitle"),
          body: result.text,
          contextRef: { sessionId: self.sessionId },
        });
        // Hooks receive the full answer after the presenter has submitted its preview.
        await runLifecycle(() => self.fireLifecycleEvent("Notification", { message: result.text, notificationType: "agent_completed" }));
      } catch {
      }
    }

    retainHostInjectedMessages = commitsHostInjectedMessages(result.stopReason);
    const succeeded = terminalTranscriptCommitted && result.stopReason === "end_turn" && !result.inputRequired && !turnSignal.aborted;
    await skillMemory?.finish(succeeded ? approveSkillMemoryEvidence({
      id: turnUserMessage.meta.messageId,
      input,
      skillCommand,
      verified: isDirectSkillMemoryOwnerInput(input) && (userKeyboardVerified || options.unattendedAuthority !== undefined)
        || scheduledOwnerEvidence !== undefined,
      // The external-tool-result reason is scoped to memory writes and capture (owner decision 2026-12-21); skill-memory evidence
      // keeps its own tree rule and is not widened by it.
      tainted: [...memoryCaptureTaint].some(reason => reason !== "external-tool-result" && (!scheduledOwnerEvidence || reason !== "non-keyboard-origin"))
        || (scheduledOwnerEvidence ? initialToolTrustOrigin("user-keyboard", input) === "file-content" : !isUntaintedToolTrustOrigin(toolTrustOrigin))
        || options.resumesInterruptedTurn === true || customCommandDisplayText !== undefined,
    }) : null, succeeded, result.toolCalls.length > 0, skillCommand);
    skillEvidenceCommitted = true;
    const end = lifecycleProvenance;
    const onlyFileReads = holdsOnlyFiles(contentNow({ trustOrigin: end.toolTrustOrigin, approvalReasonPrefix: end.approvalReasonPrefix, stagedOrigin: end.overlayTriggerOrigin, agentMessageJoined: false }));
    return {
      ...result, route: routeResult.route, endTrustOrigin: end.toolTrustOrigin,
      ...(onlyFileReads ? { onlyFileReads: true as const } : {}),
      ...(result.stopReason === "interrupted" ? interruptionDetail(turnSignal.reason) : {}),
    };
  } finally {
    if (!skillEvidenceCommitted) void skillMemory?.finish(null, false);
    try {
    // Counts rows removed or newly marked as part of the failed turn; either change needs a flush.
    let removedHostInjectionRows = 0;
    for (const injectionId of retainHostInjectedMessages ? [] : [initialGuidanceId, agentMessageInputId]) {
      if (!injectionId) continue;
      const { removed, marked } = self.history.retireHostInjection(injectionId);
      removedHostInjectionRows += removed + marked;
    }
    // Flush accepted history after throws; load repairs unpaired calls without synthetic end markers.
    // Record host-exit interruption even when it lands between rounds.
    const hostExitMarked = userTurnAppended && isHostExitAbort(turnSignal.reason)
      && markHostExitInterruption(self);
    if (
      userTurnAppended
      && (!transcriptPersistedAfterLoop || removedHostInjectionRows > 0 || hostExitMarked)
    ) {
      await flushTranscript(
        self,
        hostExitMarked
          ? "host-exit"
          : transcriptPersistedAfterLoop ? "host-injection-rollback" : "mid-turn-failure",
      );
    }
    if (journal) {
      if (self.activeTurnJournal === journal) self.activeTurnJournal = null;
      await journal.end();
    }
    if (!inputSaveFailed) await notifyUnsaved(self, effectiveSessionId);
    await finalizeTurnState();
    } finally {
      try {
        if (releaseTurn) await releaseTurn();
      } finally {
        // A failed release cannot strand listeners waiting for settlement.
        try { self.emitTurnSettled(effectiveSessionId); }
        finally { runningTurn.settle(); }
      }
    }
  }
}

// Mark host-exit stops lacking a streamed interrupted row; do not add prose after unanswered user input.
function markHostExitInterruption(self: LoopContext): boolean {
  const messages = self.history.getMessages();
  const tail = messages[messages.length - 1];
  if (!tail || tail.role === "user") return false;
  if (tail.role === "assistant" && tail.meta?.interrupted === true) {
    if (tail.meta.interruptedBy === HOST_EXIT_INTERRUPTION) return false;
    self.history.updateRowMeta(tail, { interruptedBy: HOST_EXIT_INTERRUPTION });
    return true;
  }
  self.history.append({
    role: "assistant",
    content: "",
    meta: { interrupted: true, interruptedBy: HOST_EXIT_INTERRUPTION },
  });
  return true;
}
