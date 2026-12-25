import { reasonToLeave, refusesImages, type StuckWatch } from "../orchestrator.js";
import type { LeaveReason } from "../../shared/orchestrator.js";
import type { ApprovalPort } from "../../permissions/approval-gate.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { browserHandbacks } from "../browser-handbacks.js";
import { execTurnRequested } from "../../main/exec-mode.js";
import { isBrowserToolName } from "../../shared/browser-tools.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { observeRoutineTurnUsage } from "../routine-run-metrics.js";
import {
  DEFAULT_SUBSCRIPTION_REASONING_SPEED,
  subscriptionReasoningSpeedEffort,
  subscriptionRuntimeDescriptor,
} from "../../shared/subscription-runtime.js";
import type { ToolOutputCapture } from "../../shared/tool-output-artifact.js";
import { hostContextBaseline, hostPartsPatch, latestSystemPromptSha256, SKILL_MEMORY_KEY, systemPromptSha256, turnContextBaseline } from "./host-parts.js";
import { renderTurnContext } from "../../prompts/turn-context.js";
import { NO_APPROVER_MESSAGE, otherPrincipalFloor } from "../../permissions/decision-pipeline.js";
import { isUnattendedTurn, turnExtensionPolicyContext, turnFloor } from "../../shared/turn-extension-policy.js";
import { randomUUID } from "node:crypto";
import type { ConversationLoop as LoopContext } from "../conversation-loop.js";
import type { CachedChatRequest, GuidanceInjectionSource, PreflightGuardOptions, RunTurnOptions, TurnCallbacks, TurnDecisionEvent, TurnInputRequired, TurnStopReason, TurnToolCall, ToolScope } from "./types.js";
import { isUserTurnMessage, type GenericMessage, type LLMProvider, type LLMVendor, type MessageMeta, type TokenUsage, type TokenUsageByModel, type ToolCallBlock, type ToolSchema } from "../llm/types.js";
import { selectAssistantWireThinkingBlocks } from "../llm/assistant-wire-content.js";
import { takeReadPointer } from "../../tools/file-read-state.js";
import { claudeThinkingIsAdaptive } from "../llm/thinking-route.js";
import { isUntaintedToolTrustOrigin, isOwnComputerJob, type ChatInputOrigin } from "../../shared/chat-origin.js";
import type { PermissionReviewEvent } from "../../shared/permission-review-status.js";
import type { ToolTrustOrigin } from "../../tools/types.js";
import type { RequestAnchor } from "../../tools/pipeline/rationale-control.js";
import {
  createCancelledSiblingProposalGuard,
  FOREGROUND_RATIONALE_PRODUCTION_ENABLED,
  isForegroundRationaleOrchestrationEnabled,
} from "../../tools/pipeline/rationale-control.js";
import {
  executeRationaleAwareConversationBatch,
  prepareRationaleConversationRuntime,
  RATIONALE_SIBLING_REPLAY_BLOCKED_RESULT,
  RATIONALE_TRIGGER_FAILED_RESULT,
} from "./rationale-conversation-orchestration.js";
import type { ActiveRolePrompt } from "../../data/role-presets.js";
import type {
  ConversationExecuteOptions,
  InterceptedMetaToolHandler,
  ToolCallMeta,
  ToolResult,
  ToolUseBlock,
} from "../../tools/executor.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../tools/registry.js";
import { canDeferBuiltins, MAX_TOOL_SEARCH_PER_SESSION, MAX_TOOL_SEARCH_PER_TURN } from "../../shared/tool-exposure-policy.js";
import { admitApprovalAnswer, approvalFailureKind, type ApprovalFailureKind, type ApprovalRequestInput } from "../../permissions/approval-gate.js";
import { approvalFailureOutcome } from "../../tools/pipeline/approval-outcome.js";
import { collectActiveRuntimeRoundStream, type ActiveRuntimeStreamGuard } from "./stream-collector.js";
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import { withoutRepeatedTail } from "./repeated-tail.js";
import { vendorSupportsLengthContinuation } from "../llm/vendor-capabilities.js";
import { rejectedToolNameFromError, withoutDroppedTools } from "../llm/rejected-tool-schema.js";
import { createToolResultCheck, shownResultTexts, wakeSafetyFilter } from "../safety-filter.js";
import { earlierTurnsMayHoldOutsideContent, nextToolTrustOrigin, type conversationAnswersHold, type floorComesFromFileReads, type onlyFileReadsAddedContent, otherPrincipalOf, rationaleProvenanceFor, roundTookExternalContent, toolResultProducerIn, turnTookMemoryContent } from "./trust-origin.js";
import { compactRearmGrowth, contextBudgetForCurrentRuntime, requestPressure, routePrefixChecksThinking, warnUnstatedReasoningOnce, type PreviousCompactionTurn } from "./compaction.js";
import { apiRouteIdentity } from "./provider.js";
import { dropToolResultImages, countRequestImages, applyRequestImageBound } from "../auto-compact.js";
import { promptCacheLifetimeMs, writtenPromptCacheTtl } from "../llm/vercel/prompt-cache.js";
import { isHostExitAbort } from "./turn-journal.js";
import { HOST_EXIT_INTERRUPTION } from "../../memory/session-turn-journal.js";
import { GUIDE_JOINED_MAX_CHARS, mergeGuidanceApprovalReasonPrefixes } from "./guidance-limits.js";
import { isStagedTurnSource, parseStagedEnvelope } from "../../shared/staged-origins.js";
import { clearTurnDenials, clearUnansweredInTurn, UNANSWERED_REPEAT_LIMIT } from "../../tools/pipeline/turn-denials.js";
import { t } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import { MAX_TOOL_CALLS_PER_ROUND } from "../../shared/subagent-policy.js";
import { getLlmVendorSettings } from "../../shared/llm-vendor-defaults.js";
import { apiRoundLlmSettings } from "./round-llm-settings.js";
import { planReasoning } from "../llm/reasoning-plan.js";
import { activeModelCatalog } from "../../shared/model-catalog/active.js";
import type { ContextWindowSource } from "../../shared/context-budget.js";
import type { ImageTokenRoute } from "../../shared/multimodal-token-estimate.js";
import { backgroundOutputTokenLimitWithRoom, type OutputRoomRoute } from "../llm/output-token-limit.js";
import { estimateRequestInputProjection } from "../request-input-projection.js";
import type { RunModelSettings } from "../../shared/run-model-settings.js";
import {
  resolveModelPricing,
  type ModelPricingRoute,
  type ResolvedModelPricing,
} from "../../shared/model-pricing.js";
import { servedPricingRoute } from "../llm/pricing.js";
import { resolvePricingOverrides, type PricingOverride } from "../../shared/pricing-overrides.js";
import { isA2AQuestionInputRequiredControl } from "../../tools/agent-send.js";
import {
  isA2AAgentCausalContext,
  mergeA2AAgentCausalContexts,
  type A2AAgentCausalContext,
} from "../a2a-agent-message-envelope.js";
import { createSubscriptionUsageCollector, recordSubscriptionRoundTelemetry } from "./subscription-usage-telemetry.js";
import { errorMessage } from "../../shared/error-message.js";
import { isConnectionFailure } from "../llm/error-classifier.js";
import { directoryInstructionsForToolResult, liveDirectoryInstructions } from "./directory-instructions.js";
import { toolResultContentReachesWire } from "../wire-serialize.js";
import { stripRoutineSummary } from "../../shared/routine-summary.js";
import { toolResultCaps } from "../../shared/tool-result-trim.js";
import { conversationLlmSettings, conversationModelOverride } from "../conversation-route.js";
import type { TurnMemoryUse } from "../../prompts/system-prompt-builder.js";
import type { MemoryTurnQuery } from "../../memory/memory-manager.js";
import type { UnattendedTurnAuthority } from "../../shared/authorization-required.js";

const log = createLogger("ave");

/** Whether the turn in progress (the rows after the last user message that is not a tool result) sends signed thinking. */
function openTurnSendsThinking(rows: readonly GenericMessage[], vendor: LLMVendor): boolean {
  const openTurn = rows.slice(rows.findLastIndex((row) => row.role === "user") + 1);
  return openTurn.some((row) => row.role === "assistant" && row.meta?.replayedThinkingWithheld !== true
    && selectAssistantWireThinkingBlocks(row.thinkingBlocks, vendor).length > 0);
}
// Parent turns are unbounded without maxRounds; child loops always receive a budget.
const PARENT_UNLIMITED_ROUNDS = Number.MAX_SAFE_INTEGER;
// Stop continuation at its cap, zero progress, or the assigned round budget, whichever comes first.
const MAX_LENGTH_CONTINUATIONS = 3;
// Bound reasoning-only re-prompts per turn and charge them against the ordinary round budget.
const MAX_REASONING_ONLY_NUDGES = 2;
// Cap stop-hook continuations as well as rounds so an always-blocking hook cannot keep a turn alive.
export const MAX_STOP_HOOK_CONTINUATIONS = 8;
// Bound schema drops despite a shrinking tool set so pathological rejections cannot burn the turn.
const MAX_TOOL_SCHEMA_DROPS_PER_TURN = 5;
// A few recoverable tool failures do not justify an early progress notification.
const PROGRESS_NUDGE_TOOL_ERROR_THRESHOLD = 3;
// Retry ineffective compaction only after substantial new growth can produce a different boundary.
// Images from earlier turns become a placeholder at the turn boundary; inside a turn they stay, so a long screenshot
// turn compacts before it reaches the smallest documented per-request image limit (Claude: 100 images on models with
// a 200k-token window, platform.claude.com/docs/en/build-with-claude/vision), at the same 0.8 fill as the token preflight.
const REQUEST_IMAGE_COMPACT_THRESHOLD = 80;
// The bound itself does not depend on compaction: when compaction cannot run or leaves the request at the threshold, the
// oldest images become the placeholder down to this count, one declared prefix break that leaves room for 10 more.
const REQUEST_IMAGE_PLACEHOLDER_TARGET = 70;

/** Conversations in which a command contacted a host or ran without isolation. */
const loopsWithOtherCommandContent = new WeakSet<object>();

export async function queryLoop(
  self: LoopContext,
    initialSystemPrompt: string,
    scope: ToolScope,
    callbacks: TurnCallbacks | undefined,
    abortSignal: AbortSignal | undefined,
    overlayTriggerOrigin: string | null,
    bounds: {
      maxRounds?: number;
      claimRound?: () => boolean;
      thinkingOverride?: RunTurnOptions["thinkingOverride"];
      sessionIdOverride?: string;
      spawnDepth?: number;
      stageSubAgents?: true;
      approvalReasonPrefix?: string;
      remoteControllerAuthority?: import("../../shared/chat-origin.js").RemoteControllerAuthority;
      unattendedAuthority?: UnattendedTurnAuthority;
      a2aCausalContext?: A2AAgentCausalContext;
      inputOrigin: ChatInputOrigin;
      toolTrustOrigin: ToolTrustOrigin;
      requestAnchor?: RequestAnchor;
      permissionUserIntent?: string;
      rolePrompt?: ActiveRolePrompt;
      onMemoryCaptureTaint?: (reason: "staged-guidance" | "external-tool-result") => void;
      onPermissionProvenanceChanged?: (state: { toolTrustOrigin: ToolTrustOrigin; overlayTriggerOrigin: string | null; approvalReasonPrefix?: string; fromFileReads?: boolean }) => void;
      memoryQuery?: MemoryTurnQuery;
      /** The user message that opened this turn; anchors memory use rows. */
      turnMessageId?: string;
      /** The turn's one recovery from a request that was too long: a forced shortening and one repeat, also after a model change. */
      tooLongRecovery?: { used: boolean };
      /** Whether anything other than the user's own keyboard text has entered this turn; memory writes refuse while it is. */
      isMemoryWriteTainted?: () => boolean;
      /** Content that is not the turn's own file reads came in; see `tookOtherContent` of {@link onlyFileReadsAddedContent}. */
      onOtherContent?: () => void;
      /** Rule "Work after reading": the run-turn facts of {@link onlyFileReadsAddedContent} joined with the loop's current ones. */
      onlyFileReadsAddedContent?: (current: Pick<Parameters<typeof onlyFileReadsAddedContent>[0],
        "trustOrigin" | "approvalReasonPrefix" | "stagedOrigin" | "tookOtherContent">) => boolean;
      /** {@link conversationAnswersHold} joined with the loop's current facts. */
      conversationAnswersHold?: (current: Pick<Parameters<typeof conversationAnswersHold>[0], "trustOrigin" | "approvalReasonPrefix" | "stagedOrigin">) => boolean;
      /** Rule "Reading in Allow mode": the run-turn facts of {@link floorComesFromFileReads} joined with the loop's current ones. */
      floorComesFromFileReads?: (current: Pick<Parameters<typeof floorComesFromFileReads>[0], "trustOrigin" | "approvalReasonPrefix" | "stagedOrigin" | "tookExternalContent">) => boolean;
      /** True once this turn took in external tool output; memory tools then name that reason (owner decision 2026-12-21). */
      isMemoryExternalToolResult?: () => boolean;
      /** Set while the conversation may still move up to the model for hard tasks. */
      stuckWatch?: StuckWatch;
      /** Set while the turn runs on an easy model the orchestrator chose: moves it to the hard one, true when it did. */
      leaveEasy?: (reason: LeaveReason) => Promise<boolean>;
      onStopHook?: (state: { toolCount: number; stopHookActive: boolean }) => Promise<string | undefined>;
    },
  ): Promise<{
    text: string;
    toolCalls: TurnToolCall[];
    allToolCallsRefused?: true;
    guidanceStepLimitReached?: true;
    usage?: TokenUsage;
    stopReason?: TurnStopReason;
    inputRequired?: TurnInputRequired;
    usageByModel: TokenUsageByModel[];
    subscriptionUsage: ReturnType<typeof createSubscriptionUsageCollector>["values"];
    vendorProvider?: LLMVendor;
    vendorModel?: string;
    modelSettings?: RunModelSettings;
    finalToolSchemas: ToolSchema[];
    promotedToolNames: string[];
  }> {
    // What history stores of an answer. A routine loop keeps its <summary> block out of the conversation; the turn's return keeps it.
    const storedText = (text: string, partial = false): string => (self.deps.stripRoutineSummary ? stripRoutineSummary(text, { partial }) : text);
    const llmSettings = conversationLlmSettings(self);
    const modelOverride = conversationModelOverride(self);
    const route = apiRouteIdentity(self.deps.settingsService, llmSettings);
    const activeRuntime: ActiveRuntimeStreamGuard = {
      getLlm: () => conversationLlmSettings(self),
      onMismatch: () => self.abortCurrentTurn(new Error("active chat route became unavailable")),
    };
    const storedBlock = getLlmVendorSettings(
      llmSettings.vendors,
      llmSettings.provider,
    );
    const activeBlock = bounds.thinkingOverride ? { ...storedBlock, ...bounds.thinkingOverride } : storedBlock;
    const subscriptionRuntime = self.provider?.subscriptionRuntime;
    // Subscription usage requires an explicit telemetry contract, never an inferred API-key billing identity.
    const subscriptionUsageIsOpaque = subscriptionRuntime !== undefined;
    const runtimeContextBudget = contextBudgetForCurrentRuntime(self);
    const model = runtimeContextBudget.model;
    // One set of result limits per turn, from this route's window: read_file fits to the per-result cap, the history
    // marks against it, and each round's results together stay within the round budget.
    const turnToolResultCaps = toolResultCaps(runtimeContextBudget);
    self.history.setToolResultCaps(turnToolResultCaps);
    const turnToolResultTokenCap = turnToolResultCaps.perResult;
    // Subscription reasoning never inherits inactive API-key settings.
    // API thinking budgets share the route-resolved effective output limit.
    const effectiveOutput = runtimeContextBudget.output;
    if (!subscriptionRuntime && effectiveOutput === undefined) {
      throw new Error("API route resolved without an output limit");
    }
    const apiRound = subscriptionRuntime || effectiveOutput === undefined
      ? undefined
      : apiRoundLlmSettings(activeBlock, effectiveOutput, llmSettings.streamSmoothing, runtimeContextBudget);
    // A subscription runtime on Ave's own request path takes the user's speed; the others own their reasoning.
    const subscriptionSpeed = subscriptionRuntime
      && subscriptionRuntimeDescriptor(subscriptionRuntime.provider).offersReasoningSpeed === true
      ? llmSettings.subscriptionReasoningSpeed ?? DEFAULT_SUBSCRIPTION_REASONING_SPEED
      : undefined;
    const roundLlmSettings = apiRound ?? (subscriptionSpeed === undefined
      ? { streamSmoothing: llmSettings.streamSmoothing, enableThinking: false }
      : {
          streamSmoothing: llmSettings.streamSmoothing,
          enableThinking: true,
          reasoningEffort: subscriptionReasoningSpeedEffort(subscriptionSpeed),
        });
    // Subscription max-token responses remain partial until native assistant-prefill support is verified.
    const supportsLengthContinuation = subscriptionRuntime === undefined
      && vendorSupportsLengthContinuation(llmSettings.provider);
    let systemPrompt = initialSystemPrompt;
    let activeApprovalReasonPrefix = bounds.approvalReasonPrefix;
    let servingVendorProvider: LLMVendor | undefined = subscriptionUsageIsOpaque
      ? undefined
      : llmSettings.provider;
    let servingVendorModel: string | undefined = subscriptionUsageIsOpaque
      ? undefined
      : model;
    const usageByModel: TokenUsageByModel[] = [];
    const turnPricingOverrides = resolvePricingOverrides(llmSettings.pricingOverrides);
    const subscriptionUsage = createSubscriptionUsageCollector();
    // Decision reporting is observational; listener errors must not change execution.
    const decide = (event: TurnDecisionEvent): void => {
      try {
        callbacks?.onDecision?.(event);
      } catch {
      }
    };
    // Rejected tool schemas stay excluded only for this turn.
    const droppedToolSchemaNames = new Set<string>();
    // Host-only same-anchor digests prevent replay of siblings canceled by a rationale batch.
    const cancelledSiblingProposalDigests = new Set<string>();
    let cancelledSiblingProposalGuardIncomplete = false;
    // Scope rebuilds must retain activations, excluded rejected tools, and resolved tool-capability denials.
    const toolsWithheld = runtimeContextBudget.toolCall?.supported === false ? runtimeContextBudget.toolCall : undefined;
    // self.rebuildToolSchemas already withholds image-only tools from a route that cannot take image input.
    let toolSearches = 0;
    const rebuildTurnToolSchemas = (): ToolSchema[] => {
      if (toolsWithheld) return [];
      // A successful search can spend the last slot, and guidance can introduce a separate approval for discovery.
      if (scope.deferredBuiltinNames && !canDeferBuiltins(toolSearches, self.sessionToolSearches, activeApprovalReasonPrefix)) {
        for (const name of scope.deferredBuiltinNames) scope.activeToolNames.add(name);
      }
      return withoutDroppedTools(self.rebuildToolSchemas(scope), droppedToolSchemaNames);
    };
    let toolSchemas: ToolSchema[] = rebuildTurnToolSchemas();
    const pluginActivationMessage = (content: string): string => {
      const loadedCount = toolSchemas.filter((tool) => self.deps.toolRegistry.findByName(tool.name)?.source !== "builtin").length;
      if (!scope.deferral) return t("be_conversationLoop.pluginToolsEager", { content, loadedCount });
      const catalogCount = self.deps.toolRegistry.getToolCatalogForScope(scope).filter((entry) => entry.source !== "builtin").length;
      return t("be_conversationLoop.pluginToolsDeferred", { content, catalogCount, loadedCount });
    };
    // Where the primary route's model list was read, and what it reported. Each request's
    // recorded address decides whether these apply to it.
    const primaryPricingRoute = subscriptionRuntime
      ? undefined
      : {
          ...(runtimeContextBudget.baseUrl !== undefined ? { baseUrl: runtimeContextBudget.baseUrl } : {}),
          ...(runtimeContextBudget.reportedPricing !== undefined ? { reported: runtimeContextBudget.reportedPricing } : {}),
          ...(runtimeContextBudget.reportedPricingEndpoint !== undefined ? { reportedAt: runtimeContextBudget.reportedPricingEndpoint } : {}),
        };
    // Capacity is turn-stable; record reasoning at each request because retries may change its shape.
    const modelSettingsBase: RunModelSettings | undefined = apiRound === undefined || effectiveOutput === undefined
      ? undefined
      : {
          modelCatalogSha256: activeModelCatalog().sha256,
          contextWindow: {
            tokens: runtimeContextBudget.contextWindow ?? 0,
            source: runtimeContextBudget.contextWindowSource as ContextWindowSource,
            ...(runtimeContextBudget.catalogEntry !== undefined ? { catalogEntry: runtimeContextBudget.catalogEntry } : {}),
            ...(runtimeContextBudget.inputLimit !== undefined && runtimeContextBudget.inputLimitSource !== undefined
              ? { inputLimit: { tokens: runtimeContextBudget.inputLimit, source: runtimeContextBudget.inputLimitSource } }
              : {}),
          },
          output: effectiveOutput,
          ...(toolsWithheld
            ? { tools: { sent: false as const, source: toolsWithheld.source, catalogEntry: toolsWithheld.catalogEntry } }
            : {}),
          // A price is recorded when a request answers. The pre-send estimate is the
          // composer's; a turn whose requests all fail records no price.
          pricing: { source: "unknown" },
        };
    let turnModelSettings: RunModelSettings | undefined;
    // The price the turn's last answered primary request was recorded at. Until a request
    // answers, the turn record carries no price.
    let primaryRequestPricing: ResolvedModelPricing | undefined;
    const withServingIdentity = (
      result: {
        text: string;
        toolCalls: TurnToolCall[];
        allToolCallsRefused?: true;
        guidanceStepLimitReached?: true;
        usage?: TokenUsage;
        stopReason?: TurnStopReason;
        inputRequired?: TurnInputRequired;
      },
    ) => ({
      ...result,
      usageByModel: [...usageByModel],
      subscriptionUsage: subscriptionUsage.values,
      ...(servingVendorProvider !== undefined && servingVendorModel !== undefined
        ? {
            vendorProvider: servingVendorProvider,
            vendorModel: servingVendorModel,
          }
        : {}),
      // Fallbacks resolve their own facts even when labels match; retain only last primary request facts.
      ...(turnModelSettings !== undefined
        && servingVendorProvider === llmSettings.provider && servingVendorModel === model
        ? { modelSettings: turnModelSettings }
        : {}),
      finalToolSchemas: [...toolSchemas],
      promotedToolNames: [...new Set(promotedToolNamesForTurn)],
    });
    // A fallback model answered the current round: its cache is not the one the chat route keeps.
    let roundFellBack = false;
    // Whether the turn already has something of an answer. Until then it may start over on another model.
    let answered = false;
    let unreachable = false;
    let triesUsedUp = false;
    // The turn starts over: everything above and below is bound to the route, so the loop is entered anew instead of changed.
    const startOver = () => queryLoop(self, initialSystemPrompt, scope, callbacks, abortSignal, overlayTriggerOrigin,
      { ...bounds, leaveEasy: undefined, stuckWatch: undefined });
    const turnProvider = self.provider instanceof FallbackProvider
      ? self.provider.withCallbacks({
        onAttempt: (provider, params) => callbacks?.onModelAttempt?.({
          provider, model: params.model, catalogModel: params.catalogModel,
        }),
        onFallback: callbacks?.onFallback,
        get givesUpOn() {
          return bounds.leaveEasy && !answered
            ? (error: unknown) => {
              unreachable = isConnectionFailure(errorMessage(error));
              return unreachable || refusesImages(errorMessage(error));
            } : undefined;
        },
        onStatus: (status) => {
          if (status.phase === "attempt") triesUsedUp = status.attempt === status.maxAttempts;
          if (status.phase === "fallback") {
            turnModelSettings = undefined;
            roundFellBack = true;
          }
          if (
            !subscriptionUsageIsOpaque &&
            (status.phase === "attempt" || status.phase === "retry") &&
            status.provider &&
            status.model
          ) {
            servingVendorProvider = status.provider;
            servingVendorModel = status.model;
          }
          callbacks?.onLlmStatus?.(status);
        },
      })
      : self.provider!;
    const allToolCalls: TurnToolCall[] = [];
    // Count model calls separately from summary rows, including intercepted meta calls and capped calls.
    let attemptedToolCalls = 0;
    let refusedToolCalls = 0;
    const toolMetaByUseId = new Map<string, ToolCallMeta>();
    // Persist the last live review verdict on its tool result so reload shows the same decision.
    const permissionReviewByUseId = new Map<string, PermissionReviewEvent>();
    let turnUsage: TokenUsage | undefined;
    observeRoutineTurnUsage(() => ({ usage: turnUsage, subscriptionUsage: subscriptionUsage.values }));
    const recordProviderUsage = (
      usage: TokenUsage,
      updateContextCalibration: boolean,
    ): void => {
      if (subscriptionUsageIsOpaque) {
        return;
      }
      const cacheRead = usage.cacheReadTokens ?? 0;
      const cacheWrite = usage.cacheWriteTokens ?? 0;
      const adjustedInput = Math.max(
        0,
        usage.inputTokens - cacheRead - cacheWrite,
      );

      if (updateContextCalibration) {
        self.lastRoundProviderInputTokens = usage.inputTokens;
        self.lastContextInputTokens = usage.inputTokens;
        self.lastContextInputProjectionTokens =
          self.lastRoundInputProjection?.totalTokens ?? 0;
      }

      turnUsage = {
        inputTokens: (turnUsage?.inputTokens ?? 0) + usage.inputTokens,
        outputTokens: (turnUsage?.outputTokens ?? 0) + usage.outputTokens,
        cacheReadTokens: (turnUsage?.cacheReadTokens ?? 0) + cacheRead,
        cacheWriteTokens: (turnUsage?.cacheWriteTokens ?? 0) + cacheWrite,
      };
      const servedByPrimaryLabel = servingVendorProvider === llmSettings.provider && servingVendorModel === model;
      const requestPricing = appendUsageForServingModel(
        usageByModel,
        servingVendorProvider,
        servingVendorModel,
        {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        },
        turnPricingOverrides,
        {
          ...(servedByPrimaryLabel ? primaryPricingRoute : {}),
          ...(usage.servedRoute !== undefined
            ? { served: servedPricingRoute(usage.servedRoute, servedByPrimaryLabel ? primaryPricingRoute?.baseUrl : undefined) }
            : {}),
        },
      );
      if (requestPricing !== undefined && servedByPrimaryLabel && turnModelSettings !== undefined) {
        primaryRequestPricing = requestPricing;
        turnModelSettings = { ...turnModelSettings, pricing: requestPricing };
      }
      self.cumulativeUsage.inputTokens += adjustedInput;
      self.cumulativeUsage.outputTokens += usage.outputTokens;
      self.cumulativeUsage.cacheReadTokens =
        (self.cumulativeUsage.cacheReadTokens ?? 0) + cacheRead;
      self.cumulativeUsage.cacheWriteTokens =
        (self.cumulativeUsage.cacheWriteTokens ?? 0) + cacheWrite;
    };
    let pluginExpansions = 0;
    const promotedToolNamesForTurn: string[] = [];
    let pendingBuiltinNotice = "";
    const searchTools = (uses: ToolUseBlock[]) => {
      const loadedToolNames = new Set(toolSchemas.map((tool) => tool.name));
      const outcome = handleToolSearch(uses, {
        turnSearches: toolSearches,
        sessionSearches: self.sessionToolSearches,
        activeToolNames: scope.activeToolNames,
        loadedToolNames,
        loadedTools: toolSchemas.map(({ name, description }) => ({ name, description })),
        catalog: self.deps.toolRegistry.getToolCatalogForScope(scope),
      });
      toolSearches = outcome.nextTurnSearches;
      self.sessionToolSearches = outcome.nextSessionSearches;
      promotedToolNamesForTurn.push(...outcome.promotedToolNames);
      if (!outcome.promotedToolNames.length) return { ...outcome, addedSchemas: 0 };

      const previousCount = toolSchemas.length;
      toolSchemas = rebuildTurnToolSchemas();
      const addedSchemas = Math.max(0, toolSchemas.length - previousCount);
      // Only announce schemas actually sent, excluding earlier loads and explicit matches.
      const automatic = toolSchemas.map((tool) => tool.name).filter((name) =>
        scope.deferredBuiltinNames?.has(name) && !loadedToolNames.has(name) && !outcome.promotedToolNames.includes(name),
      );
      const notice = automatic.length ? t("be_conversationLoop.builtinsLoaded", { names: automatic.join(", ") }) : "";
      if (notice) pendingBuiltinNotice = notice;
      for (const result of outcome.results) {
        if (result.is_error) continue;
        result.content = t("be_conversationLoop.searchToolLoaded", {
          content: notice ? `${result.content} ${notice}` : result.content,
          loadedCount: toolSchemas.length,
          added: addedSchemas,
        });
      }
      return { ...outcome, addedSchemas };
    };
    let roundIndex = 0;
    // Every round assembled for send rebuilds the same memory selection; record its injected ids once for the turn.
    const turnMemoryUse: TurnMemoryUse = {
      sessionId: bounds.sessionIdOverride ?? self.sessionId,
      ...(bounds.turnMessageId !== undefined ? { anchorMessageId: bounds.turnMessageId } : {}),
      recorded: new Set<string>(),
    };
    let toolTrustOrigin = bounds.toolTrustOrigin;
    // Kept apart from the rows: compaction can drop the row that shows it.
    let tookOtherContent = false;
    let tookExternalContent = false;
    const noteOtherContent = (): void => { tookOtherContent = true; bounds.onOtherContent?.(); };
    const onOtherCommandContent = (): void => { noteOtherContent(); loopsWithOtherCommandContent.add(self); };
    // Staged origin only tightens; non-user guidance forces remaining write, shell, and network calls to ask.
    let stagedOrigin = overlayTriggerOrigin;
    // Activation writes, reads, and clears must use the same overridden session ID as sessionContext.
    const effectiveSessionId = bounds.sessionIdOverride ?? self.sessionId;
    // Turn context is rendered for the scope, role preset and session the system prompt is built for.
    const turnContextView = { scope, rolePrompt: bounds.rolePrompt, sessionId: effectiveSessionId };
    // An interactive main chat asks the Claude route for one-hour cache entries on every breakpoint but the newest: the
    // older message entry covers the conversation up to the last assistant message, so the next turn still reads it after
    // a pause longer than five minutes. Headless and exec runs, unattended stages, routines and sub-agents keep five
    // minutes: nobody comes back to them after a pause.
    const extendedPromptCache = self.deps.settingsService.get("chat").promptCacheExtendedTtl
      && self.sessionKind === "main" && self.deps.headless !== true && self.deps.approvalSurface !== "unavailable"
      && bounds.unattendedAuthority === undefined && !execTurnRequested(process.argv);
    let firstBrowserResultId: string | undefined;
    wakeSafetyFilter(self.deps);
    // Tool result rows stay built inside history.appendToolResult (the host-terminal chokepoint);
    // this only records which committed row was the round's first browser result.
    const noteFirstBrowserResult = (toolName: string | undefined, result: { meta: { messageId: string } }) => {
      if (toolName && isBrowserToolName(toolName)) firstBrowserResultId ??= result.meta.messageId;
    };
    if ((bounds.spawnDepth ?? 0) === 0) self.deps.permissionManager?.beginPermissionTurn(effectiveSessionId);
    let activeA2ACausalContext =
      isA2AAgentCausalContext(bounds.a2aCausalContext)
      && bounds.a2aCausalContext.recipientChildSessionId === effectiveSessionId
        ? bounds.a2aCausalContext
        : undefined;
    if (activeA2ACausalContext) toolTrustOrigin = "agent-message";
    const isFloorFromFileReads = (): boolean => bounds.floorComesFromFileReads?.({ trustOrigin: toolTrustOrigin, approvalReasonPrefix: activeApprovalReasonPrefix, stagedOrigin, tookExternalContent }) === true;
    const refreshExtensionPolicy = (): void => {
      const inherited = turnExtensionPolicyContext.getStore();
      const otherPrincipal = otherPrincipalOf(toolTrustOrigin, activeApprovalReasonPrefix) || isStagedTurnSource(stagedOrigin);
      turnExtensionPolicyContext.enterWith(Object.freeze({
        ...inherited,
        allowExternalHooks: inherited?.allowExternalHooks !== false,
        floor: turnFloor(inherited?.floor, otherPrincipal ? otherPrincipalFloor(activeApprovalReasonPrefix ?? "This principal requires local approval for the action.", isFloorFromFileReads()) : undefined),
        overlayTriggerOrigin: stagedOrigin,
      }));
      bounds.onPermissionProvenanceChanged?.({ toolTrustOrigin, overlayTriggerOrigin: stagedOrigin, approvalReasonPrefix: activeApprovalReasonPrefix, fromFileReads: isFloorFromFileReads() });
    };
    refreshExtensionPolicy();

    let assistantRoundsRun = 0;
    // Count progress outside history because compaction must not make a long turn appear short.
    const turnStartedAtMs = Date.now();
    let toolErrorsRun = 0;
    let toolErrorsAtLastProgressNudge = 0;
    // Continuations and schema retries hold roundIndex; record the last notification to avoid duplicate sends.
    let roundIndexAtLastProgressNudge = -1;
    const progressNudgeRounds =
      self.deps.settingsService.get("chat").progressNudgeRounds;
    // Re-arm only after sufficient growth following an ineffective in-turn compaction.
    let roundCompactArmedAbove = 0;
    const roundCompactRearmGrowth = compactRearmGrowth(runtimeContextBudget.preflight);
    // Accumulate raw continuation text and reasoning; append and notify once for the final merged answer.
    let continuationsRun = 0;
    let continuationCarryText = "";
    let continuationCarryThought = "";
    let continuationPrefillText: string | undefined = undefined;
    // Re-prompts are stored rows; the count bounds them per turn.
    let reasoningNudgesRun = 0;
    let stopHookContinuationsRun = 0;
    // Turn context is written for the turn's first request and for rounds that carry new input; never for a host notice.
    let turnContextWritten = false;
    let guidanceInjectedThisRound = false;
    // Honor the exact caller-assigned round budget, including values above the default.
    const requestedMaxRounds = bounds?.maxRounds;
    const effectiveMaxRounds =
      typeof requestedMaxRounds === "number" && Number.isFinite(requestedMaxRounds) && requestedMaxRounds > 0
        ? Math.floor(requestedMaxRounds)
        : PARENT_UNLIMITED_ROUNDS;

    type PendingGuidanceDelivery = {
      entries: Array<(typeof self.guidanceQueue)[number]>;
      joined: string;
      rows: Array<{
        text: string;
        source?: GuidanceInjectionSource;
        historyMessage: ReturnType<typeof self.history.append>;
        steering?: true;
      }>;
      round: number;
    };
    let pendingGuidanceDelivery: PendingGuidanceDelivery | null = null;
    const ownedOutputCaptures = new Set<ToolOutputCapture>();

    const rollbackPendingGuidance = (): void => {
      const delivery = pendingGuidanceDelivery;
      if (!delivery) return;
      // Guidance a sent request carried was seen by the model: it stays, as part of the failed turn, and counts as delivered.
      if (delivery.rows.some((row) => self.history.wasSent(row.historyMessage))) {
        for (const row of delivery.rows) {
          const injectionId = row.historyMessage.meta.hostInjectionId;
          if (injectionId !== undefined) self.history.retireHostInjection(injectionId);
        }
        const delivered = publishCommittedGuidance();
        void Promise.allSettled((delivered ?? []).map((entry) => Promise.resolve().then(() => entry.onInjected?.())));
        return;
      }
      pendingGuidanceDelivery = null;
      for (const row of delivery.rows) {
        const injectionId = row.historyMessage.meta.hostInjectionId;
        self.history.removeExact(row.historyMessage);
        // Compaction can replace object identity; revoke its durable copy as well.
        if (injectionId !== undefined) self.history.removeByHostInjectionId(injectionId);
      }
      // Requeue drained entries; outer cleanup clears the controller before delivering drop dispositions.
      self.guidanceQueue = [...delivery.entries, ...self.guidanceQueue];
    };

    const publishCommittedGuidance = () => {
      const delivery = pendingGuidanceDelivery;
      if (!delivery) return;
      pendingGuidanceDelivery = null;
      // A committed delivery without its appended row violates the injection invariant.
      if (delivery.rows.length === 0) {
        throw new Error("[guidance] committed a guidance batch that never reached history");
      }
      for (const row of delivery.rows) {
        try {
          callbacks?.onGuidanceInjected?.(row.text, {
            messageId: row.historyMessage.meta.messageId,
            roundBoundary: true,
            ...(row.source ? { source: row.source } : {}),
            ...(row.steering ? { steering: true as const } : {}),
          });
        } catch {
          // Renderer notification failure must not invalidate a committed round.
        }
      }
      self.tracer.step("GUIDANCE_INJECTED", {
        round: delivery.round,
        len: delivery.joined.length,
      });
      return delivery.entries;
    };
    const assembleProviderRequest = (assistantPrefill?: string) => {
      const rows = self.history.getMessages();
      const handbacks = browserHandbacks.pending(effectiveSessionId);
      const retainedIds = new Set(handbacks.length > 0 ? rows.flatMap((row) => row.meta?.browserHandbackNoticeIds ?? []) : []);
      const projected = handbacks.filter(({ id }) => !retainedIds.has(id));
      const browserResultIndex = firstBrowserResultId === undefined ? -1
        : rows.findIndex((row) => row.meta?.messageId === firstBrowserResultId);
      const carrierIndex = browserResultIndex >= 0 ? browserResultIndex : rows.length - 1;
      const carrier = rows[carrierIndex];
      const patch = carrier && projected.length > 0 ? {
        ...hostPartsPatch(carrier, projected.map(({ tabId }) =>
          `[Host browser control for ${tabId}]\nThe user returned control of this tab. The page may have changed. Use a fresh browser.snapshot() taken after Resume before interacting. Keep the current values unless the user asks you to change them.`), {}),
        browserHandbackNoticeIds: [...(carrier.meta?.browserHandbackNoticeIds ?? []), ...projected.map(({ id }) => id)],
      } : undefined;
      // Preview the exact history update on a request-local copy. A failed request leaves the notice pending.
      if (carrier && patch) rows[carrierIndex] = { ...carrier, meta: { ...carrier.meta, ...patch } };
      const messages = self.buildProviderMessages(rows, effectiveSessionId);
      // Prefill is wire-only and must follow every transcript row, including a late schedule result.
      if (assistantPrefill !== undefined) messages.push({ role: "assistant", content: assistantPrefill });
      return { messages, handbacks, carrier, patch };
    };
    const commitRequestHandbacks = ({ handbacks, carrier, patch }: ReturnType<typeof assembleProviderRequest>): void => {
      if (handbacks.length === 0 || abortSignal?.aborted) return;
      const rows = self.history.getMessages();
      if (carrier && patch && rows.includes(carrier)) self.history.updateRowMeta(carrier, patch);
      const committedIds = new Set(rows.flatMap((row) => row.meta?.browserHandbackNoticeIds ?? []));
      browserHandbacks.acknowledge(effectiveSessionId, handbacks.filter(({ id }) => committedIds.has(id)));
    };

    // An open tool round's thinking goes back with its results, except on a route that checks each block against what
    // came before it: there a changed prefix fails every block sent, and adaptive thinking needs none.
    const keepOpenToolRound = () => !routePrefixChecksThinking(self);
    // Turn boundary: every image still in history came from an earlier turn. It becomes a text placeholder (VS Code
    // Copilot's "[Image was previously shown to you.]"); with the tool-result clear before the turn-start preflight, the
    // only host rewrites besides compaction. Images inside this turn are kept until it ends.
    {
      const withImages = self.history.getMessages();
      const { messages: withoutImages, dropped } = dropToolResultImages(withImages);
      if (dropped > 0) {
        self.history.clear();
        self.history.restore(withoutImages, "image-placeholder");
        // The placeholder rewrites what those rows sent, so later replayed thinking no longer matches its prefix.
        const firstChanged = self.history.getMessages()[withoutImages.findIndex((row, index) => row !== withImages[index])];
        // An earlier turn can end with its tool round still open (one that ends with a question adds no assistant row).
        if (firstChanged) self.history.withholdReplayedThinkingAfter(firstChanged, { keepOpenToolRound: keepOpenToolRound() });
        // The last request carried those images; it can no longer be repeated as a prefix, so its bytes are let go.
        self.rememberCachedChatRequest(undefined);
        decide({ kind: "image.placeholder", branch: "turn-boundary", data: { images: dropped } });
      }
    }
    // The system prompt keeps its bytes for the whole conversation (volatile context travels in turn context), so it
    // changes only on a resident change, and the tool definitions only when the turn's scope does. That changes the prefix of every replayed thinking block, which the provider
    // then rejects or drops: stop sending them, as for any other rewrite of what earlier requests carried.
    let withheldForSha: string | undefined;
    const withholdThinkingOnPrefixChange = (branch: "turn-start" | "compaction" | "round") => {
      const sha = systemPromptSha256(systemPrompt, toolSchemas);
      if (self.lastSentSystemPromptSha256 === undefined || self.lastSentSystemPromptSha256 === sha || sha === withheldForSha) return;
      withheldForSha = sha;
      const first = self.history.getMessages()[0];
      // A round can be open at turn start too: one that ends with a question stops on a tool
      // result without an assistant row, so the next user row joins that result. A no-op when no round is open.
      const withheld = first ? self.history.withholdReplayedThinkingAfter(first, { keepOpenToolRound: keepOpenToolRound() }) : 0;
      decide({ kind: "system_prompt.changed", branch, data: { withheldThinking: withheld } });
    };
    withholdThinkingOnPrefixChange("turn-start");
    // Record the round's system prompt by hash on the newest row, before that row is first sent, whenever it differs from
    // the latest one history holds: a resumed session (or one whose stamped rows compaction removed) reads it back. A row
    // this process already sent (a turn re-run on an existing user row) is left alone, since changing its metadata would
    // cost compaction's cached prefix; the hash then lands on the next unsent row, and until it does a resume can at worst
    // withhold replayed thinking once more than needed. A row read back from disk is not known as sent, so a re-run right
    // after a resume may stamp it: metadata only, never on the wire, costing at most that one cached-prefix reuse.
    const stampSystemPrompt = () => {
      const rows = self.history.getMessages();
      const newest = rows[rows.length - 1];
      const sha = systemPromptSha256(systemPrompt, toolSchemas);
      if (newest && !self.history.wasSent(newest) && latestSystemPromptSha256(rows) !== sha) {
        self.history.updateRowMeta(newest, { systemPromptSha256: sha });
      }
    };
    let loopRoundBound = effectiveMaxRounds;
    try {
    for (let round = 0; round < loopRoundBound; round++) {
      // Track whether guidance already ran preflight so the same round cannot compact twice.
      let preflightRanThisRound = false;
      if (assistantRoundsRun >= effectiveMaxRounds) {
        log.warn(
          `queryLoop: EARLY-EXIT(round-cap) — assistantRoundsRun=${assistantRoundsRun} effectiveMaxRounds=${effectiveMaxRounds} totalToolCalls=${allToolCalls.length}`,
        );
        decide({
          kind: "early_exit",
          branch: "round-cap",
          data: {
            assistantRoundsRun,
            effectiveMaxRounds,
            toolCalls: allToolCalls.length,
          },
        });
        callbacks?.onError?.(
          t("be_conversationLoop.roundCapError", { max: effectiveMaxRounds }),
        );
        // Round-cap is resumable budget exhaustion, not natural completion.
        await self.activeTurnJournal?.settled();
        while (browserHandbacks.deliveryPending) await browserHandbacks.deliveryPending;
        const request = assembleProviderRequest();
        const finalized = await finalizeAfterRoundCap({
          provider: turnProvider, model, systemPrompt,
          messages: request.messages,
          onResponse: () => commitRequestHandbacks(request),
          ...(apiRound?.modelCapabilities !== undefined ? { modelCapabilities: apiRound.modelCapabilities } : {}),
          ...(modelSettingsBase === undefined ? {} : {
            route: {
              vendor: llmSettings.provider,
              contextWindow: modelSettingsBase.contextWindow.tokens,
              source: modelSettingsBase.contextWindow.source,
              ...(runtimeContextBudget.baseUrl !== undefined ? { baseUrl: runtimeContextBudget.baseUrl } : {}),
              output: modelSettingsBase.output,
              imageTokenRoute: runtimeContextBudget.imageTokenRoute,
            },
          }),
          ...(abortSignal ? { abortSignal } : {}),
        });
        turnUsage = mergeFinalizeUsage(turnUsage, finalized);
        return withServingIdentity({
          text: resolveRoundCapText(
            finalized,
            self.history.getMessages(),
            t("be_conversationLoop.roundCapError", { max: effectiveMaxRounds }),
          ),
          toolCalls: allToolCalls,
          usage: turnUsage,
          stopReason: "round-cap",
        });
      }
      // Drain guidance only after round zero and outside continuation chains.
      // Guidance after assistant prefill would violate its final-assistant-message contract.
      if (
        round > 0
        && pendingGuidanceDelivery === null
        && self.guidanceQueue.length > 0
        && continuationPrefillText === undefined
      ) {
        const previousProvenance = { stagedOrigin, toolTrustOrigin, activeApprovalReasonPrefix };
        // Inspect the whole queue before truncation so staged provenance cannot be dropped.
        // Once non-user guidance enters, its stricter origin applies to the rest of the turn.
        const stagedGuidance = self.guidanceQueue
          .map((entry) => parseStagedEnvelope(entry.text))
          .find((parsed) => parsed !== null);
        if (stagedGuidance) {
          bounds.onMemoryCaptureTaint?.("staged-guidance");
          stagedOrigin = stagedGuidance.source;
          toolTrustOrigin = stagedGuidance.kind.inputOrigin;
        }
        const { kept, dropped, joined } = truncateGuidanceBatch(self.guidanceQueue);
        clearTurnDenials();
        activeApprovalReasonPrefix = mergeGuidanceApprovalReasonPrefixes(
          activeApprovalReasonPrefix,
          kept.map((entry) => entry.approvalReasonPrefix),
        );
        self.guidanceQueue = [];
        // A helper that took in nothing but files reports what the conversation could have read itself (owner decision 2026-12-25); memory stays held.
        if (kept.some((entry) => entry.onlyFileReads)) {
          bounds.onMemoryCaptureTaint?.("external-tool-result");
          if (isUntaintedToolTrustOrigin(toolTrustOrigin)) toolTrustOrigin = "file-content";
        }
        const queuedCausalContexts = kept
          .map((entry) => entry.a2aCausalContext)
          .filter((context): context is A2AAgentCausalContext => context !== undefined);
        if (queuedCausalContexts.length > 0) {
          const mergedCausalContext = mergeA2AAgentCausalContexts(
            effectiveSessionId,
            [
              ...(activeA2ACausalContext ? [activeA2ACausalContext] : []),
              ...queuedCausalContexts,
            ],
          );
          if (mergedCausalContext) {
            activeA2ACausalContext = mergedCausalContext;
            toolTrustOrigin = "agent-message";
          }
        }
        if (previousProvenance.stagedOrigin !== stagedOrigin || previousProvenance.toolTrustOrigin !== toolTrustOrigin || previousProvenance.activeApprovalReasonPrefix !== activeApprovalReasonPrefix) refreshExtensionPolicy();
        if (!previousProvenance.activeApprovalReasonPrefix && activeApprovalReasonPrefix && scope.deferredBuiltinNames) {
          toolSchemas = rebuildTurnToolSchemas();
        }

        if (dropped.length > 0) {
          await self.reportGuidanceDrops(dropped, "joined-limit", callbacks);
        }
        const delivery: PendingGuidanceDelivery = {
          entries: kept,
          joined,
          rows: [],
          round,
        };
        pendingGuidanceDelivery = delivery;
        // Compact before appending guidance so the newly injected instruction cannot be summarized away.
        if (self.provider && !self.deps.disableSessionPersistence) {
          preflightRanThisRound = true;
          const compacted = await self.runPreflightGuard(
            {
              systemPrompt,
              toolSchemas,
              estimateCurrent: () => self.estimateCurrentRequestProjection({
                turnContext: self.pendingTurnContext(turnContextView, bounds.memoryQuery, stagedOrigin),
                systemPrompt: self.buildSystemPromptForScope(scope, effectiveSessionId),
                toolSchemas,
              }),
            },
            abortSignal,
            callbacks,
          );
          if (compacted) {
            systemPrompt = self.buildSystemPromptForScope(scope, effectiveSessionId);
            withholdThinkingOnPrefixChange("compaction");
          }
        }
        // Split display roles at this same boundary, after computing permission provenance for the entire batch.
        const groups: typeof kept[] = [];
        for (const entry of kept) {
          const previous = groups.at(-1);
          if (previous && !entry.steering && !previous[0]?.steering
            // A staged message (an app's draft) names its source on its own row.
            && parseStagedEnvelope(entry.text) === null && parseStagedEnvelope(previous[0]?.text ?? "") === null
            && previous[0]?.source?.kind === entry.source?.kind) previous.push(entry);
          else groups.push([entry]);
        }
        for (const group of groups) {
          const source = subAgentSourceForBatch(group);
          const promptText = groups.length === 1 ? joined : group.map((entry) => entry.text).join("\n\n");
          const displayText = groups.length === 1 && group.every((entry) => entry.displayText === undefined)
            ? joined : group.map((entry) => entry.displayText ?? entry.text).join("\n\n");
          const first = group[0];
          const steeringText = first?.steering && parseStagedEnvelope(first.text) === null ? first.text : undefined;
          const historyMessage = self.history.append({
            role: "user",
            content: steeringText ?? (source ? promptText : t("be_conversationLoop.guidanceInjectionHeader", { joined: promptText })),
            // Mixed child/user batches must not become parent-authored evidence.
            meta: {
              hostInjectionId: randomUUID(),
              withinTurn: true,
              hostInputKind: "guidance",
              displayText,
              ...(steeringText === undefined ? {} : { steering: true as const }),
              ...(group.every(isUserTypedGuidance) ? { userGuidance: true as const } : {}),
              ...(subAgentHistoryMeta(source).meta ?? {}),
            },
          }, kept.every(isUserTypedGuidance) ? { principal: "user-keyboard", userText: { sessionId: effectiveSessionId, text: joined } } : undefined);
          delivery.rows.push({ text: displayText, ...(source ? { source } : {}),
            ...(steeringText === undefined ? {} : { steering: true as const }), historyMessage });
          guidanceInjectedThisRound = true;
        }
      }

      // Progress notifications are request-only and count assistant rounds, not retry or continuation iterations.
      // Record a notification only when the model is actually handed it.
      const progressNudgeBranch: "cadence" | "tool-errors" | null =
        progressNudgeRounds === 0
          ? null
          : roundIndex > 0
            && roundIndex % progressNudgeRounds === 0
            && roundIndex !== roundIndexAtLastProgressNudge
            ? "cadence"
            : toolErrorsRun - toolErrorsAtLastProgressNudge >= PROGRESS_NUDGE_TOOL_ERROR_THRESHOLD
              ? "tool-errors"
              : null;

      const repaired = self.history.repairToolPairInvariant();
      if (repaired.removedMessages > 0 || repaired.removedToolCalls > 0) {
        log.warn(
          `queryLoop: repaired invalid tool history before provider call (removedMessages=${repaired.removedMessages}, removedToolCalls=${repaired.removedToolCalls})`,
        );
      }

      // Host text for this round is written into history before the first request that carries it, and every later
      // request repeats it unchanged (see host-parts.ts). It goes on the last row: the turn's own user row on the round
      // that opens it, else the newest tool result. Writing it is metadata-only, so it is not new content for the turn.
      let progressNudgeText: string | undefined;
      if (continuationPrefillText === undefined && progressNudgeBranch !== null) {
        const elapsedSeconds = Math.round((Date.now() - turnStartedAtMs) / 1000);
        progressNudgeText = t("be_conversationLoop.progressNudge", {
          round: roundIndex,
          elapsedSeconds,
          toolCalls: allToolCalls.length,
          toolErrors: toolErrorsRun,
        });
        decide({
          kind: "progress.nudge",
          branch: progressNudgeBranch,
          data: {
            round: roundIndex,
            elapsedSeconds,
            toolCalls: allToolCalls.length,
            toolErrors: toolErrorsRun,
          },
        });
        if (progressNudgeBranch === "cadence") bounds.stuckWatch?.progressNote();
        toolErrorsAtLastProgressNudge = toolErrorsRun;
        roundIndexAtLastProgressNudge = roundIndex;
      }
      if (continuationPrefillText === undefined) {
        // Continuations carry no extra context: their request must end with the assistant prefill.
        const rows = self.history.getMessages();
        const lastRow = rows[rows.length - 1];
        const baseline = hostContextBaseline(rows);
        const texts: string[] = [];
        let emitted: Record<string, string> = {};
        // Turn context goes with new input: the turn's first request, guidance injected this round, or a row of the user's
        // own. A reasoning nudge or stop-hook feedback round carries none. Building it with turnMemoryUse is what records memory use.
        const carriesInput = !turnContextWritten || guidanceInjectedThisRound || (lastRow !== undefined && isUserTurnMessage(lastRow));
        turnContextWritten = true;
        guidanceInjectedThisRound = false;
        if (lastRow?.role === "user" && carriesInput) {
          const rendered = renderTurnContext(
            self.turnContextItems(turnContextView, bounds.memoryQuery, stagedOrigin, turnMemoryUse),
            turnContextBaseline(baseline),
          );
          if (rendered.text !== undefined) texts.push(rendered.text);
          emitted = rendered.emitted;
        }
        // Correct the earlier catalog on the new row without rewriting the cached request prefix.
        if (pendingBuiltinNotice) {
          const update = renderTurnContext([{ key: "loadedBuiltins", text: pendingBuiltinNotice, perTurn: true }]);
          if (update.text) texts.push(update.text);
          pendingBuiltinNotice = "";
        }
        if (progressNudgeText !== undefined) texts.push(progressNudgeText);
        // Results the safety filter held back and the person chose to show. As outside content they weigh on memory like the first time.
        const shownResults = await shownResultTexts(effectiveSessionId, turnToolResultTokenCap);
        if (lastRow && shownResults.texts.length > 0) {
          texts.push(...shownResults.texts);
          bounds.onMemoryCaptureTaint?.("external-tool-result");
          noteOtherContent();
        }
        // Skill memory grows as skills load during the turn; it is written again only when it changed.
        const skillMemory = self.deps.skillMemory?.recallForCurrentTurn();
        if (skillMemory && baseline[SKILL_MEMORY_KEY] !== skillMemory) {
          texts.push(skillMemory);
          emitted = { ...emitted, [SKILL_MEMORY_KEY]: skillMemory };
        }
        const patch = lastRow ? hostPartsPatch(lastRow, texts, emitted) : undefined;
        if (lastRow && patch) {
          self.history.updateRowMeta(lastRow, patch);
          await shownResults.delivered();
        }
        stampSystemPrompt();
      }
      // A tool loaded, activated or dropped during the turn changes the definitions every sent block follows.
      withholdThinkingOnPrefixChange("round");
      // Assembly is pure over history so compaction can rebuild without consuming state.
      const assembleRoundRequest = () => assembleProviderRequest(continuationPrefillText);
      const projectRound = (
        messages: GenericMessage[],
        requestSystemPrompt = systemPrompt,
      ) => self.projectProviderRequestInput({
        systemPrompt: requestSystemPrompt, messages, toolSchemas,
        continuationPrefill: continuationPrefillText !== undefined,
        enableThinking: roundLlmSettings.enableThinking,
        thinkingBudgetTokens: subscriptionRuntime ? undefined : activeBlock.thinkingBudgetTokens,
      });
      // Flush completed rows before assembling the next provider request.
      const roundJournal = self.activeTurnJournal;
      if (roundJournal) await roundJournal.settled();
      while (browserHandbacks.deliveryPending) await browserHandbacks.deliveryPending;
      let requestForRound = assembleRoundRequest();
      self.lastRoundInputProjection = projectRound(requestForRound.messages);

      // Shortens the conversation before this round's request, or before its one repeat, and assembles that request again.
      const shortenRound = async (options: PreflightGuardOptions, trigger: Record<string, number> = {}): Promise<boolean> => {
        const estimated = projectRound(requestForRound.messages).totalTokens;
        const projected = requestPressure(self, estimated);
        const compacted = await self.runPreflightGuard(
          {
            systemPrompt,
            toolSchemas,
            // Both preflight measurements must include stored host text, replay, and updated summary context.
            estimateCurrent: () => projectRound(
              assembleRoundRequest().messages,
              self.buildSystemPromptForScope(scope, effectiveSessionId),
            ),
          },
          abortSignal,
          callbacks,
          options,
        );
        decide({
          kind: "compact.auto",
          branch: compacted ? "fired" : "skipped",
          data: { threshold: runtimeContextBudget.preflight, projected, ...trigger },
        });
        if (compacted) {
          systemPrompt = self.buildSystemPromptForScope(scope, effectiveSessionId);
          withholdThinkingOnPrefixChange("compaction");
          // Repair pairs again after compaction can cut between a call and its result.
          const repairedAfterCompact = self.history.repairToolPairInvariant();
          if (repairedAfterCompact.removedMessages > 0 || repairedAfterCompact.removedToolCalls > 0) {
            log.warn(
              `queryLoop: repaired invalid tool history after round-loop compaction (removedMessages=${repairedAfterCompact.removedMessages}, removedToolCalls=${repairedAfterCompact.removedToolCalls})`,
            );
          }
          // The summary can replace the rows that carried the turn context (role, catalogs, app context, memory) and
          // skill memory; write what the remaining rows no longer hold onto the newest row, before it is first sent.
          const rows = self.history.getMessages();
          const lastRow = rows[rows.length - 1];
          if (lastRow) {
            const baseline = hostContextBaseline(rows);
            const rendered = renderTurnContext(
              self.turnContextItems(turnContextView, bounds.memoryQuery, stagedOrigin),
              turnContextBaseline(baseline),
            );
            const texts = rendered.text === undefined ? [] : [rendered.text];
            let emitted = rendered.emitted;
            const skillMemory = self.deps.skillMemory?.recallForCurrentTurn();
            if (skillMemory && baseline[SKILL_MEMORY_KEY] !== skillMemory) {
              texts.push(skillMemory);
              emitted = { ...emitted, [SKILL_MEMORY_KEY]: skillMemory };
            }
            const patch = hostPartsPatch(lastRow, texts, emitted);
            if (patch) self.history.updateRowMeta(lastRow, patch);
            stampSystemPrompt();
          }
        }
        while (browserHandbacks.deliveryPending) await browserHandbacks.deliveryPending;
        requestForRound = assembleRoundRequest();
        self.lastRoundInputProjection = projectRound(requestForRound.messages);
        // Re-arm after compaction or require real growth after a no-op. The next check has the model's count, so the estimate of the
        // shortened request is taken to that measure.
        roundCompactArmedAbove = roundCompactRearmGrowth
          + (compacted ? self.lastRoundInputProjection.totalTokens * projected / Math.max(1, estimated) : projected);
        return compacted;
      };

      // Measure each outgoing request so tool-loop growth can trigger the same preflight compaction.
      if (
        assistantRoundsRun > 0 &&
        // Do not compact mid-continuation: its unpersisted prefill depends on the preceding history.
        continuationPrefillText === undefined &&
        // Guidance already evaluated this history; do not spend a second compaction in the same round.
        !preflightRanThisRound &&
        self.provider &&
        !self.deps.disableSessionPersistence &&
        runtimeContextBudget.preflight > 0
      ) {
        const estimated = self.lastRoundInputProjection.totalTokens;
        const projected = requestPressure(self, estimated);
        // Images stay for the whole turn, so their count, not only their tokens, can outgrow a request.
        const projectedImages = countRequestImages(requestForRound.messages);
        const imageBound = projectedImages >= REQUEST_IMAGE_COMPACT_THRESHOLD;
        if (projected >= runtimeContextBudget.preflight || imageBound) {
          if (!imageBound && projected < roundCompactArmedAbove) {
            decide({
              kind: "compact.auto",
              branch: "rearm-hold",
              data: { threshold: runtimeContextBudget.preflight, projected, armedAbove: roundCompactArmedAbove },
            });
          } else {
            await shortenRound(
              // Protect recent tool rounds, not the entire active user turn.
              { intraTurn: true, ...(projected < runtimeContextBudget.preflight ? { forceReason: "image-count" as const } : {}) },
              imageBound ? { images: projectedImages } : {},
            );
          }
        }
      }
      // The image bound holds on every request, whatever the settings, the reviewer, the lock or recovery state allowed
      // compaction to do above.
      const requestImages = countRequestImages(requestForRound.messages);
      if (requestImages >= REQUEST_IMAGE_COMPACT_THRESHOLD) {
        const withheld = applyRequestImageBound(self.history, requestImages - REQUEST_IMAGE_PLACEHOLDER_TARGET, { keepOpenToolRound: keepOpenToolRound() });
        decide({ kind: "image.placeholder", branch: "request-bound", data: { images: requestImages, withheld } });
        while (browserHandbacks.deliveryPending) await browserHandbacks.deliveryPending;
        requestForRound = assembleRoundRequest();
        self.lastRoundInputProjection = projectRound(requestForRound.messages);
      }
      if (subscriptionRuntime) self.lastRoundProviderInputTokens = 0;
      const toolExposure = self.buildToolExposureMetrics(
        scope,
        toolSchemas,
        self.lastRoundInputProjection,
        promotedToolNamesForTurn,
      );
      const requestDiagnostics = self.buildProviderRequestDiagnostics({
        round,
        assistantRoundIndex: roundIndex,
        inputOrigin: bounds.inputOrigin,
        runtimeIdentity: runtimeContextBudget.identity,
        model,
        preflightThresholdTokens: runtimeContextBudget.preflight,
        systemPrompt,
        messages: requestForRound.messages,
        toolSchemas,
        activePluginIds: [...scope.activePluginIds],
        projection: self.lastRoundInputProjection,
        toolExposure,
      });
      self.tracer.step("LLM_STREAM", {
        round,
        assistantRoundIndex: roundIndex,
        model,
        toolCount: toolSchemas.length,
        ...toolExposure,
        request: requestDiagnostics,
      });
      let requestModelSettings: RunModelSettings | undefined;
      if (modelSettingsBase !== undefined && apiRound !== undefined) {
        const reasoning = planReasoning({
          vendor: llmSettings.provider,
          model,
          enableThinking: apiRound.enableThinking,
          budgetTokens: apiRound.thinkingBudgetTokens ?? 10_000,
          requestedEffort: apiRound.reasoningEffort,
          baseUrl: runtimeContextBudget.baseUrl,
          catalogModel: apiRound.catalogModel,
          ...(apiRound.modelCapabilities?.reasoning !== undefined ? { reasoning: apiRound.modelCapabilities.reasoning } : {}),
          request: { hasTools: toolSchemas.length > 0 },
        });
        warnUnstatedReasoningOnce({ identity: runtimeContextBudget.identity, vendor: llmSettings.provider, model }, reasoning);
        requestModelSettings = { ...modelSettingsBase, ...(reasoning ? { reasoning } : {}) };
      }
      if (bounds.claimRound) {
        abortSignal?.throwIfAborted();
        if (!bounds.claimRound()) {
          return withServingIdentity({
            text: resolveRoundCapText(null, self.history.getMessages(), t("be_conversationLoop.toolRoundLimitExceeded")),
            toolCalls: allToolCalls,
            usage: turnUsage,
            stopReason: "round-cap",
          });
        }
      }
      const requestPrefill: string | undefined = continuationPrefillText;
      const carryTextAtStreamStart = continuationCarryText;
      const carryThoughtAtStreamStart = continuationCarryThought;
      let streamedText = "";
      let streamedThought = "";
      const renderPartial = () => ({
        content: storedText(carryTextAtStreamStart + streamedText, true),
        thought: carryThoughtAtStreamStart + streamedThought,
      });
      // A failed round's shown text stays above the notice that ends the turn. Not marked interrupted: nobody stopped it.
      const keepShownText = () => {
        const { content } = renderPartial();
        if (content.trim() === "") return;
        self.history.append({
          role: "assistant",
          content,
          // Reuse the snapshot row ID to prevent recovery from displaying both copies.
          ...(roundJournal ? { meta: { messageId: roundJournal.currentRoundRowId() } } : {}),
        });
      };
      // The rows this request carries; a row appended after assembly was not sent with it.
      const requestRows = requestForRound.messages;
      // The request as sent, kept for compaction's cached prefix once the provider reports prompt-cache use for it.
      let sentRequest: CachedChatRequest | undefined;
      let requestStarted = false;
      const rememberCompactionTurn = (budget: PreviousCompactionTurn["budget"]) => {
        if (roundFellBack) return;
        self.lastCompactionTurn = {
          llmSettings,
          route,
          modelOverride,
          budget,
          vendor: turnProvider.vendor,
        };
      };
      if (!(self.provider instanceof FallbackProvider)) {
        callbacks?.onModelAttempt?.({ provider: turnProvider, model, catalogModel: apiRound?.catalogModel });
      }
      let stream = await collectActiveRuntimeRoundStream(
        {
          provider: turnProvider,
          model,
          systemPrompt,
          messages: requestRows,
          toolSchemas,
          llmSettings: roundLlmSettings,
          abortSignal,
          continuationPrefill: continuationPrefillText !== undefined,
          promptCacheKey: effectiveSessionId,
          ...(extendedPromptCache ? { promptCacheTtl: "1h" as const } : {}),
          functionId: self.sessionKind === "subagent" ? MODEL_CALL_FUNCTION_IDS.subagent : MODEL_CALL_FUNCTION_IDS.turn,
          usageContext: {
            sessionId: effectiveSessionId,
            ...(bounds.turnMessageId === undefined ? {} : { turnId: bounds.turnMessageId }),
            round,
            ...(self.lastRoundInputProjection === null ? {} : { projection: self.lastRoundInputProjection }),
          },
          onReasoningDelta: (text: string) => {
            answered = true;
            streamedThought += text;
            roundJournal?.notePartial(renderPartial);
            callbacks?.onReasoningDelta?.(text);
          },
          onTextDelta: (text: string) => {
            answered = true;
            streamedText += text;
            roundJournal?.notePartial(renderPartial);
            callbacks?.onTextDelta?.(text);
          },
          onTextReplaced: (text: string) => {
            streamedText = text;
            roundJournal?.notePartial(renderPartial);
            callbacks?.onTextReplaced?.(carryTextAtStreamStart + text);
          },
          // A later request that ends without usage must not put the projection back.
          onRequestStarted: (request) => {
            self.lastCompactionTurn = undefined;
            requestStarted = true;
            self.history.noteRequestSent(requestRows);
            self.lastSentSystemPromptSha256 = systemPromptSha256(request.systemPrompt, request.tools);
            roundFellBack = false;
            self.lastRequestReasoning = { identity: runtimeContextBudget.identity, kind: requestModelSettings?.reasoning?.kind };
            // A prefill request ends in a partial answer; repeating it would not be a prefix of the conversation.
            if (request.continuationPrefill !== true && self.provider) {
              const { abortSignal: _signal, onRequestControls: _controls, ...params } = request;
              sentRequest = {
                chatProvider: self.provider,
                // Replayed on the primary route alone, so the finished turn's callbacks never fire again and no
                // fallback model is tried.
                provider: self.provider instanceof FallbackProvider ? self.provider.primaryRoute() : self.provider,
                params,
                identity: runtimeContextBudget.identity,
                sentAt: Date.now(),
                heldRows: self.history.snapshotHeldRows(requestRows),
                appendKeepsThinking: claudeThinkingIsAdaptive(requestModelSettings?.reasoning?.kind) === true
                  || !openTurnSendsThinking(requestRows, turnProvider.vendor),
                coveredKeys: new Set(requestRows.flatMap(({ meta }) => [
                  ...(typeof meta?.messageId === "string" ? [`id:${meta.messageId}`] : []),
                  ...(meta?.scheduleRunId !== undefined ? [`run:${meta.scheduleRunId}`] : []),
                ])),
              };
            }
            turnModelSettings = requestModelSettings !== undefined && primaryRequestPricing !== undefined
              ? { ...requestModelSettings, pricing: primaryRequestPricing }
              : requestModelSettings;
          },
          ...(apiRound === undefined ? {} : {
            onRequestControls: (controls: NonNullable<RunModelSettings["requestControls"]>) => {
              if (turnModelSettings === undefined) return;
              const reasoning = turnModelSettings.reasoning;
              turnModelSettings = {
                ...turnModelSettings,
                requestControls: { ...controls },
                ...(reasoning?.kind === "anthropic-numeric" && controls.thinkingBudgetTokens !== undefined
                  ? { reasoning: { ...reasoning, budgetTokens: controls.thinkingBudgetTokens } }
                  : {}),
              };
            },
          }),
        },
        activeRuntime,
      );
      // Consume prefill once; the continuation branch re-arms it only if the chain extends.
      continuationPrefillText = undefined;
      // Only a request the provider answered while reporting prompt-cache use proves a reusable cached prefix.
      if (stream.kind === "ok") answered = true;
      const cacheReported = stream.kind === "ok" && ((stream.usage?.cacheReadTokens ?? 0) + (stream.usage?.cacheWriteTokens ?? 0)) > 0;
      // A fallback model's cache is not the one the chat route reads, so neither the clock nor the request counts it.
      if (cacheReported && !roundFellBack && sentRequest) {
        // Judged by the lifetime the provider reports writing, not the one asked for.
        const writtenCacheTtl = writtenPromptCacheTtl(sentRequest.params.promptCacheTtl, stream.kind === "ok" ? stream.usage : undefined);
        if (writtenCacheTtl !== undefined) sentRequest = { ...sentRequest, writtenCacheTtl };
        self.promptCacheWarmUntil = Math.max(self.promptCacheWarmUntil ?? 0, sentRequest.sentAt + promptCacheLifetimeMs(writtenCacheTtl));
      }
      self.rememberCachedChatRequest(cacheReported && !roundFellBack ? sentRequest : undefined);

      // End on context drift instead of mutating active tool history in a mid-loop retry.
      if (stream.kind === "context_error") {
        // The easy model's window was not known, or smaller than stated.
        if (!answered && await bounds.leaveEasy?.("too-long")) return startOver();
        const recovery = bounds.tooLongRecovery;
        // Nothing of the round is out and no cut-off answer is being continued, so the same request can go out again, shorter.
        if (recovery && !recovery.used && !stream.began && requestPrefill === undefined && !abortSignal?.aborted
          && self.provider && !self.deps.disableSessionPersistence) {
          recovery.used = true;
          self.contextErrorPending = true;
          const shortened = await shortenRound({ turnStartMessageId: bounds.turnMessageId, intraTurn: assistantRoundsRun > 0 });
          if (shortened) {
            // The refused request gave no answer, so its repeat costs no round.
            loopRoundBound += 1;
            continue;
          }
          if (abortSignal?.aborted) {
            self.contextErrorPending = false;
            stream = { kind: "interrupted", text: "" };
          }
        }
      }
      if (stream.kind === "context_error") {
        log.warn(
          `queryLoop: EARLY-EXIT(context_error after token preflight) — round=${roundIndex} err="${(stream.errorMessage ?? "").slice(0, 100)}" (estimator drift suspected)`,
        );
        decide({
          kind: "early_exit",
          branch: "context_error",
          reason: "estimator-drift",
          data: { round: roundIndex },
        });
        // context_error is already classified as capacity overflow; TPM failures take the stream-error path.
        const userMsg =
          t("be_conversationLoop.contextErrorUserMessage");
        callbacks?.onError?.(userMsg, "context-error");
        keepShownText();
        // Host error notices need systemNotice metadata so they cannot impersonate assistant replies.
        self.history.append({
          role: "assistant",
          content: userMsg,
          meta: { systemNotice: "context-error" },
        });
        // The displayed recovery promise requires forced compaction on the next send.
        self.contextErrorPending = true;
        return withServingIdentity({ text: userMsg, toolCalls: allToolCalls, usage: turnUsage, stopReason: "context-error" });
      }

      if (stream.kind === "stream_error") {
        // A failed round the provider still billed (a decline) counts toward the turn; it says nothing about the context size.
        if (stream.usage) recordProviderUsage(stream.usage, false);
        const streamErrorMeta = {
          round,
          assistantRoundIndex: roundIndex,
          classification: stream.classification,
          providerError: stream.providerError,
          request: requestDiagnostics,
        };
        log.warn(
          {
            sessionId: self.sessionId,
            ...streamErrorMeta,
          },
          `queryLoop: EARLY-EXIT(stream-error) — round=${roundIndex} userMessage="${stream.userMessage.slice(0, 100)}"`,
        );
        self.tracer.step("LLM_STREAM_ERROR", streamErrorMeta);
        // Drop only the rejected tool still present in schemas; each retry shrinks the finite set.
        const rejectedTool = rejectedToolNameFromError(
          stream.providerError,
          toolSchemas.map((s) => s.name),
        );
        if (
          rejectedTool &&
          !droppedToolSchemaNames.has(rejectedTool) &&
          droppedToolSchemaNames.size >= MAX_TOOL_SCHEMA_DROPS_PER_TURN
        ) {
          decide({
            kind: "tool_schema.drop",
            branch: "ceiling",
            data: {
              dropped: droppedToolSchemaNames.size,
              cap: MAX_TOOL_SCHEMA_DROPS_PER_TURN,
            },
          });
        }
        if (
          rejectedTool &&
          !droppedToolSchemaNames.has(rejectedTool) &&
          droppedToolSchemaNames.size < MAX_TOOL_SCHEMA_DROPS_PER_TURN
        ) {
          droppedToolSchemaNames.add(rejectedTool);
          toolSchemas = toolSchemas.filter((s) => s.name !== rejectedTool);
          log.warn(
            {
              sessionId: self.sessionId,
              toolName: rejectedTool,
              providerCode: stream.providerError?.providerCode,
              remainingTools: toolSchemas.length,
            },
            `queryLoop: provider rejected tool inputSchema — dropping '${rejectedTool}' and retrying round (provider-as-oracle)`,
          );
          self.tracer.step("TOOL_SCHEMA_REJECTED", {
            round,
            assistantRoundIndex: roundIndex,
            toolName: rejectedTool,
            providerError: stream.providerError,
          });
          decide({
            kind: "tool_schema.drop",
            branch: "dropped",
            reason: rejectedTool,
            data: {
              dropped: droppedToolSchemaNames.size,
              remainingTools: toolSchemas.length,
            },
          });
          // Restore the accepted prefill before a retry can be stopped or emit more text.
          continuationPrefillText = requestPrefill;
          const rejectedDraftHadText = streamedText.length > 0;
          streamedText = "";
          streamedThought = "";
          roundJournal?.notePartial(renderPartial);
          if (rejectedDraftHadText) callbacks?.onTextReplaced?.(carryTextAtStreamStart);
          // Schema retry does not consume an assistant round; total iterations remain budget-bounded.
          continue;
        }

        // The easy model cannot answer and has said nothing: the hard one does. When that one cannot be used either, a model that could
        // not be reached gets its usual tries.
        const leaving = bounds.leaveEasy && !answered ? reasonToLeave(stream, { unreachable, triesUsedUp, fellBack: roundFellBack }) : undefined;
        if (leaving && (await bounds.leaveEasy?.(leaving) || unreachable)) return startOver();

        if (
          self.shouldAutoCompactForRateLimit(stream) &&
          !self.rateLimitRecoveryAttempted &&
          self.provider &&
          !self.deps.disableSessionPersistence
        ) {
          self.rateLimitRecoveryAttempted = true;
          const compacted = await self.runPreflightGuard(
            {
              systemPrompt,
              toolSchemas,
              estimateCurrent: () => projectRound(assembleRoundRequest().messages),
            },
            abortSignal,
            callbacks,
            // Mid-turn recovery must preserve tool rounds so it can reduce the active turn.
            { forceReason: "rate-limit", intraTurn: true },
          );
          if (compacted) {
            const recoveredMessage = self.rateLimitCompactMessage(stream);
            const { content: shownText } = renderPartial();
            const addedText = shownText.trim() === "" ? recoveredMessage : `\n\n${recoveredMessage}`;
            callbacks?.onTextDelta?.(addedText);
            self.history.append({
              role: "assistant",
              content: shownText + addedText,
            });
            return withServingIdentity({
              text: recoveredMessage,
              toolCalls: allToolCalls,
              usage: turnUsage,
              stopReason: "stream-error",
            });
          }
        }
        callbacks?.onError?.(stream.userMessage, "stream-error", stream.classification);
        // A declined answer stays out: later requests keep being declined while its text is in them.
        if (stream.classification !== "refusal") keepShownText();
        self.history.append({
          role: "assistant",
          content: stream.userMessage,
          meta: { systemNotice: "stream-error" },
        });
        decide({
          kind: "early_exit",
          branch: "stream-error",
          ...(stream.classification ? { reason: stream.classification } : {}),
          data: { round: roundIndex },
        });
        return withServingIdentity({ text: stream.userMessage, toolCalls: allToolCalls, usage: turnUsage, stopReason: "stream-error" });
      }

      if (stream.kind === "interrupted") {
        // A turn stopped before its request went out, as during the summary, has not run on this route.
        // The budget is the turn's own: a model switch stops the answer and may already have replaced the current one.
        if (requestStarted) rememberCompactionTurn(runtimeContextBudget);
        log.info(
          `queryLoop: EARLY-EXIT(interrupted) — round=${roundIndex} priorTextLen=${(stream.text ?? "").length}`,
        );
        decide({
          kind: "early_exit",
          branch: "interrupted",
          data: { round: roundIndex, priorTextChars: (stream.text ?? "").length },
        });
        // Prepend continuation carry so interrupted chains retain their full partial answer.
        const savedText = continuationCarryText + (stream.text ?? "");
        self.history.append({
          role: "assistant",
          // An interrupted answer may stop inside its summary block.
          content: storedText(savedText, true),
          meta: {
            interrupted: true,
            ...(isHostExitAbort(abortSignal?.reason) ? { interruptedBy: HOST_EXIT_INTERRUPTION } : {}),
            // Reuse the snapshot row ID to prevent recovery from displaying both copies.
            ...(roundJournal ? { messageId: roundJournal.currentRoundRowId() } : {}),
          },
        });
        return withServingIdentity({ text: savedText, toolCalls: allToolCalls, usage: turnUsage, stopReason: "interrupted" });
      }

      commitRequestHandbacks(requestForRound);
      firstBrowserResultId = undefined;
      // Aggregate every round; normalized input includes cache, so cumulative fresh input subtracts it.
      // Keep cache reads and writes separate for their distinct prices.
      if (stream.usage) recordProviderUsage(stream.usage, true);

      const { text: streamText, thought: thoughtContent, thinkingBlocks: roundThinkingBlocks, thoughtVendor, toolCalls: pendingToolCalls, stopReason } = stream;
      recordSubscriptionRoundTelemetry(
        self, subscriptionUsage, subscriptionRuntime, stream, stopReason === "end_turn",
      );
      // This round may have reported a tighter subscription window.
      rememberCompactionTurn(subscriptionRuntime ? contextBudgetForCurrentRuntime(self) : runtimeContextBudget);
      // Keep raw continuation carry to preserve inter-chunk whitespace and exact prefill.
      const receivedText = continuationCarryText + streamText;
      const receivedThought = continuationCarryThought + thoughtContent;
      const cutOff = stopReason === "max_tokens" && pendingToolCalls.length === 0;

      // Length truncation without tools may continue; defer commit and callbacks until one merged answer ends.
      const madeProgress = streamText.length > 0 || thoughtContent.length > 0;
      const willContinue =
        cutOff &&
        supportsLengthContinuation &&
        continuationsRun < MAX_LENGTH_CONTINUATIONS &&
        assistantRoundsRun + 1 < effectiveMaxRounds &&
        madeProgress;
      // A model that repeats itself until the limit goes on repeating when it is handed that as the beginning of its answer.
      // Without a further try everything received is kept.
      const mergedText = willContinue ? withoutRepeatedTail(receivedText) : receivedText;
      const mergedThought = willContinue ? withoutRepeatedTail(receivedThought) : receivedThought;
      const repeatedItself = mergedText !== receivedText || mergedThought !== receivedThought;

      if (cutOff) {
        decide({
          kind: "length.continuation",
          branch: willContinue ? "continue" : "stop",
          ...(willContinue
            ? {}
            : {
              reason: !supportsLengthContinuation
                ? "unsupported-runtime"
                : continuationsRun >= MAX_LENGTH_CONTINUATIONS
                  ? "cap"
                  : assistantRoundsRun + 1 >= effectiveMaxRounds
                    ? "round-budget"
                    : "no-progress",
            }),
          data: {
            continuationsRun,
            cap: MAX_LENGTH_CONTINUATIONS,
            carryTextChars: mergedText.length,
            ...(repeatedItself ? { repeatedChars: receivedText.length + receivedThought.length - mergedText.length - mergedThought.length } : {}),
          },
        });
      }

      if (willContinue) {
        // Without any answer text before the repeats the round is asked again from its start.
        const askAgain = repeatedItself && mergedText.trim().length === 0;
        continuationCarryText = askAgain ? "" : mergedText;
        continuationCarryThought = askAgain ? "" : mergedThought;
        // The screen drops the repeats too, so a stop before the next text leaves both with the same answer.
        if (continuationCarryText !== receivedText) callbacks?.onTextReplaced?.(continuationCarryText);
        // Continue answer text verbatim; reasoning-only truncation reopens its unfinished think block.
        continuationPrefillText = askAgain ? undefined
          : mergedText.length > 0 ? mergedText : `<think>\n${mergedThought}`;
        continuationsRun += 1;
        assistantRoundsRun += 1;
        self.tracer.step("LENGTH_CONTINUATION", {
          round: roundIndex,
          continuationsRun,
          carryTextLen: continuationCarryText.length,
          reopenedThink: !askAgain && mergedText.length === 0,
          askAgain,
        });
        // Continuations share roundIndex and an open UI card; firing completion here would drop later deltas.
        continue;
      }

      // Cap before persistence so every stored call receives a matching executed result.
      let pendingToolCallsCapped = pendingToolCalls;
      const wasCapped = pendingToolCalls.length > MAX_TOOL_CALLS_PER_ROUND;
      if (wasCapped) {
        log.warn(
          `conversation-loop: round ${roundIndex} emitted ${pendingToolCalls.length} tool_use blocks, capping to ${MAX_TOOL_CALLS_PER_ROUND}`,
        );
        pendingToolCallsCapped = pendingToolCalls.slice(0, MAX_TOOL_CALLS_PER_ROUND);
      }

      // Persist registry-owned tool provenance so reloaded action panels retain plugin and MCP attribution.
      const persistedToolCalls: ToolCallBlock[] = pendingToolCallsCapped.map((toolCall) => {
        const tool = self.deps.toolRegistry.findByName(toolCall.name);
        if (!tool) return toolCall;
        return {
          ...toolCall,
          source: tool.source,
          category: tool.category,
          ...(tool.pluginId ? { pluginId: tool.pluginId } : {}),
          ...(tool.mcpServerId ? { mcpServerId: tool.mcpServerId } : {}),
        };
      });

      // Pending tool chains must replay signed thinking blocks with unchanged signatures.
      // A block that came after text or calls also needs those stored as they were.
      const storedAsSent = !wasCapped && storedText(mergedText) === streamText;
      const preserveThinkingBlocks = stopReason === "tool_use" && pendingToolCallsCapped.length > 0
        && (storedAsSent || roundThinkingBlocks.every((block) => !block.textBefore && !block.callsBefore));
      const committedAssistantRow = self.history.append({
        role: "assistant",
        // A committed row supersedes its partial snapshot by sharing the same ID.
        ...(roundJournal ? { meta: { messageId: roundJournal.currentRoundRowId() } } : {}),
        content: wasCapped
          ? `${storedText(mergedText)}\n\n[capped at ${MAX_TOOL_CALLS_PER_ROUND} of ${pendingToolCalls.length} tool_use blocks]`
          : storedText(mergedText),
        ...(mergedThought && { thought: mergedThought, ...(thoughtVendor ? { thoughtVendor } : {}) }),
        ...(preserveThinkingBlocks && roundThinkingBlocks.length > 0 && { thinkingBlocks: roundThinkingBlocks }),
        // Persist only executed calls; live UI may still report the full intended count.
        ...(persistedToolCalls.length > 0 && { toolCalls: persistedToolCalls }),
      });
      continuationCarryText = "";
      continuationCarryThought = "";
      // Flush calls before tool execution so recovery can show interrupted work with unknown results.
      if (roundJournal && persistedToolCalls.length > 0) await roundJournal.settled();

      if (thoughtContent.length > 0) {
        self.tracer.step("REASONING_ACCUMULATE", { round: roundIndex, thoughtLen: thoughtContent.length });
      }
      const continuesForGuidance = (pendingToolCalls.length === 0 || stopReason === "end_turn")
        && self.guidanceQueue.length > 0 && assistantRoundsRun + 1 < effectiveMaxRounds;
      const deliveredGuidance = publishCommittedGuidance();
      try {
        callbacks?.onAssistantRound?.({
          ...(continuesForGuidance ? { continuesForGuidance: true as const } : {}),
          roundIndex,
          text: mergedText,
          thought: mergedThought,
          stopReason,
          // Reannounce the row ID so multi-round cards name the row containing their displayed answer.
          messageId: committedAssistantRow.meta.messageId,
          // Live telemetry retains the full intended fan-out even though stored calls are capped.
          hasToolCalls: pendingToolCalls.length > 0,
        });
        self.tracer.step("ROUND_COMMIT", {
          round: roundIndex,
          stopReason,
          textLen: mergedText.length,
          toolCallCount: pendingToolCalls.length,
        });
      } finally {
        // The history already owns the steer. A failed completion notification must still acknowledge it.
        if (deliveredGuidance) {
          await Promise.allSettled(deliveredGuidance.map(entry => Promise.resolve().then(() => entry.onInjected?.())));
        }
      }
      roundIndex += 1;
      // Both tool-call and terminal assistant commits count against the round budget.
      assistantRoundsRun += 1;

      attemptedToolCalls += pendingToolCalls.length;
      if (pendingToolCalls.length === 0 || stopReason === "end_turn") {
        // Queued guidance takes effect before ending the turn; the cap still reports undelivered entries.
        if (continuesForGuidance) {
          self.tracer.step("GUIDANCE_INJECTED", {
            round: roundIndex,
            note: "extending turn — guide queued at end-turn boundary",
          });
          continue;
        }
        // Re-prompt bounded reasoning-only completion; truly empty rounds still terminate normally.
        const reasoningOnlyEnd =
          stopReason === "end_turn" &&
          pendingToolCalls.length === 0 &&
          mergedText.trim().length === 0 &&
          mergedThought.trim().length > 0;
        if (reasoningOnlyEnd) {
          const willNudge =
            reasoningNudgesRun < MAX_REASONING_ONLY_NUDGES &&
            assistantRoundsRun < effectiveMaxRounds;
          decide({
            kind: "reasoning_only.continuation",
            branch: willNudge ? "continue" : "stop",
            ...(willNudge
              ? {}
              : {
                reason: reasoningNudgesRun >= MAX_REASONING_ONLY_NUDGES
                  ? "cap"
                  : "round-budget",
              }),
            data: {
              nudgesRun: reasoningNudgesRun,
              cap: MAX_REASONING_ONLY_NUDGES,
              thoughtChars: mergedThought.length,
            },
          });
          if (willNudge) {
            self.tracer.step("REASONING_ONLY_CONTINUATION", {
              round: roundIndex,
              nudgesRun: reasoningNudgesRun,
              thoughtLen: mergedThought.length,
            });
            reasoningNudgesRun += 1;
            // Store the re-prompt beside the unchanged reasoning row: every later request then repeats
            // the bytes this round sent, which signed reasoning after it is bound to.
            self.history.append({
              role: "user",
              content: t("be_conversationLoop.reasoningOnlyContinuePrompt"),
              meta: { hostInjectionId: randomUUID(), withinTurn: true, reasoningNudge: true },
            }, { principal: "host-instruction" });
            continue;
          }
        }
        // Deliberate stop-hook feedback continues as host-owned guidance, retaining its framing in later rounds.
        if (stopReason === "end_turn" && bounds.onStopHook && !abortSignal?.aborted) {
          const feedback = await bounds.onStopHook({
            toolCount: allToolCalls.length,
            stopHookActive: stopHookContinuationsRun > 0,
          });
          if (feedback !== undefined && !abortSignal?.aborted) {
            if (stopHookContinuationsRun >= MAX_STOP_HOOK_CONTINUATIONS) {
              log.warn(`queryLoop: stop hook continuation cap (${MAX_STOP_HOOK_CONTINUATIONS}) reached; ending the turn`);
              callbacks?.onError?.(t("be_conversationLoop.stopHookContinuationCap", { max: MAX_STOP_HOOK_CONTINUATIONS }));
            } else if (assistantRoundsRun < effectiveMaxRounds) {
              stopHookContinuationsRun += 1;
              self.history.append({
                role: "user",
                content: t("be_conversationLoop.stopHookFeedback", { reason: feedback }),
                meta: { hostInjectionId: randomUUID(), withinTurn: true, displayText: feedback, hostInputKind: "stop-hook-feedback" },
              });
              continue;
            }
          }
        }
        // Warn on no-tool termination without end_turn so silent truncation remains diagnosable.
        if (stopReason !== "end_turn" && pendingToolCalls.length === 0) {
          log.warn(
            `queryLoop: EARLY-EXIT(suspect-truncation) — stopReason="${stopReason}" pendingTools=0 textLen=${mergedText.length} round=${roundIndex}`,
          );
          callbacks?.onError?.(
            t("be_conversationLoop.suspectTruncationError", { reason: stopReason ?? "unknown reason", round: roundIndex }),
          );
        }
        return withServingIdentity({
          text: mergedText, toolCalls: allToolCalls, usage: turnUsage, stopReason,
          ...(assistantRoundsRun >= effectiveMaxRounds && { guidanceStepLimitReached: true as const }),
          ...(stopReason === "end_turn" && attemptedToolCalls > 0 && refusedToolCalls === attemptedToolCalls && { allToolCallsRefused: true }),
        });
      }

      // Malformed argument calls receive per-call errors without reaching execution.
      // Persisted results preserve replay pairing even though intercepted errors have no live tool card.
      for (const tc of pendingToolCallsCapped) {
        if (!tc.invalidInput) continue;
        const cutOff = stopReason === "max_tokens" && tc === pendingToolCalls.at(-1);
        const content = cutOff
          ? t("be_conversationLoop.toolCallCutOff")
          : t("be_conversationLoop.toolCallInvalidArguments", { excerpt: tc.invalidInput.raw });
        noteFirstBrowserResult(tc.name, self.history.appendToolResult({
          role: "tool_result",
          toolUseId: tc.id,
          toolName: tc.name,
          content,
          isError: true,
        }));
        allToolCalls.push({ name: tc.name, input: {}, result: content });
        refusedToolCalls += 1;
        toolErrorsRun += 1;
        decide({
          kind: "tool_call.invalid_arguments",
          branch: tc.invalidInput.reason,
          data: { round: roundIndex, rawChars: tc.invalidInput.rawChars, tool: tc.name },
        });
      }

      const advertisedToolNames = turnExtensionPolicyContext.getStore()?.unattendedStage
        ? new Set(toolSchemas.map(tool => tool.name))
        : undefined;
      const parsedToolUses: ToolUseBlock[] = pendingToolCallsCapped
        .filter((tc) => !tc.invalidInput)
        .map((tc) => ({
          id: tc.id, name: tc.name, input: tc.input,
        }));
      // Send unadvertised calls straight to the executor's refusal, including intercepted meta names.
      const unadvertisedToolUses = advertisedToolNames
        ? parsedToolUses.filter(toolUse => !advertisedToolNames.has(toolUse.name))
        : [];
      const toolUses = advertisedToolNames
        ? parsedToolUses.filter(toolUse => advertisedToolNames.has(toolUse.name))
        : parsedToolUses;

      const availableRationaleCoordinatorFactory =
        typeof self.deps.rationaleCoordinatorFactory === "function"
          ? self.deps.rationaleCoordinatorFactory
          : undefined;
      const currentRationaleProvenance = rationaleProvenanceFor(
        bounds.requestAnchor !== undefined,
        toolTrustOrigin,
      );
      const rationaleActivationRequested = isForegroundRationaleOrchestrationEnabled({
        productionEnabled: FOREGROUND_RATIONALE_PRODUCTION_ENABLED,
        nodeEnv: process.env.NODE_ENV,
        hostCoordinatorAvailable: availableRationaleCoordinatorFactory !== undefined,
        enableDormantRationaleForTesting:
          self.deps.enableDormantRationaleForTesting,
      });
      const rationaleUserRoleTexts = self.history.getUserQuoteTexts(effectiveSessionId);
      // Materialize the runtime before reordering meta tools; unavailable factories retain legacy ordering.
      const preparedRationaleRuntime = rationaleActivationRequested
        ? await prepareRationaleConversationRuntime({
            coordinatorFactory: availableRationaleCoordinatorFactory,
            requestAnchor: bounds.requestAnchor ?? null,
            rationaleProvenance: currentRationaleProvenance,
            sessionId: effectiveSessionId,
            userRoleTexts: rationaleUserRoleTexts,
            getUserRoleTexts: () => self.history.getUserQuoteTexts(effectiveSessionId),
          })
        : null;
      const rationaleOrchestrationEnabled = preparedRationaleRuntime !== null;
      const firstNonMetaIndex = rationaleOrchestrationEnabled
        ? toolUses.findIndex(
            (toolUse) =>
              toolUse.name !== REQUEST_PLUGIN_TOOL &&
              toolUse.name !== TOOL_SEARCH_TOOL,
          )
        : -1;
      const eagerMetaToolUses = firstNonMetaIndex >= 0
        ? toolUses.slice(0, firstNonMetaIndex)
        : toolUses;
      const deferredOrderedToolUses = firstNonMetaIndex >= 0
        ? toolUses.slice(firstNonMetaIndex)
        : [];

      const interceptedMetaGate = await gateCrossAgentInterceptedMetaTools(
        self,
        eagerMetaToolUses,
        activeApprovalReasonPrefix,
        toolTrustOrigin,
        effectiveSessionId,
      );
      refusedToolCalls += interceptedMetaGate.denied.length;
      for (const denied of interceptedMetaGate.denied) {
        self.history.append({
          role: "tool_result",
          toolUseId: denied.toolUseId,
          toolName: denied.toolName,
          content: denied.content,
          isError: true,
        });
        allToolCalls.push({
          name: denied.toolName,
          input: toolUses.find((toolUse) => toolUse.id === denied.toolUseId)?.input ?? {},
          result: denied.content,
        });
      }

      const sessionActivatedBefore = new Set(self.sessionActivatedPluginIds);
      const pluginExpansionsBefore = pluginExpansions;
      const requestedPluginExpansions = interceptedMetaGate.approved
        .filter((toolUse) => toolUse.name === REQUEST_PLUGIN_TOOL).length;
      const pluginOutcome = handleRequestPlugin(interceptedMetaGate.approved, {
        turnExpansions: pluginExpansions,
        sessionExpansions: self.sessionPluginExpansions,
        activePluginIds: scope.activePluginIds,
        availablePluginIds: self.filterAllowedPluginIds(
          (self.deps.pluginRuntime?.listPluginIds() ?? [])
            // Only allowlisted sessions may activate disabled plugins for themselves; main chat cannot.
            .filter((pluginId) =>
              self.deps.pluginRuntime?.isPluginEnabled(pluginId) !== false ||
              self.deps.allowedPluginIds?.has(pluginId) === true),
        ),
        sessionActivatedPluginIds: self.sessionActivatedPluginIds,
        ...(scope.turnOnlyPluginIds ? { turnOnlyPluginIds: scope.turnOnlyPluginIds } : {}),
        isPluginEnabled: (pluginId) =>
          self.deps.pluginRuntime?.isPluginEnabled(pluginId) !== false,
      });
      pluginExpansions = pluginOutcome.nextTurnExpansions;
      self.sessionPluginExpansions = pluginOutcome.nextSessionExpansions;
      if (requestedPluginExpansions > 0) {
        const activatedPlugins = pluginOutcome.activatedPluginIds.length;
        decide({
          kind: "plugin.expansion",
          branch: activatedPlugins > 0
            ? "expanded"
            : pluginExpansionsBefore >= MAX_PLUGIN_EXPANSION
              ? "ceiling"
              : "rejected",
          data: {
            requested: requestedPluginExpansions,
            activated: activatedPlugins,
            turnExpansions: pluginExpansions,
            cap: MAX_PLUGIN_EXPANSION,
          },
        });
      }

      // Audit each new session-only activation because enabled state is never persisted.
      for (const activated of self.sessionActivatedPluginIds) {
        if (!sessionActivatedBefore.has(activated)) {
          // Publish session activation before dispatching remaining tools so delegate checks see it.
          // Use the same effective session ID as async context; never persist enabled state.
          self.deps.pluginRuntime?.setSessionActivated?.(effectiveSessionId, activated);
          logPermissionEvent("session_disabled_plugin_used", { sessionId: permissionLogId(effectiveSessionId, "session") });
        }
      }

      const rebuiltAfterPlugin = pluginOutcome.activatedPluginIds.length > 0;
      if (rebuiltAfterPlugin) {
        scope.deferral = self.shouldDeferToolSchemas(scope.activePluginIds);
        toolSchemas = rebuildTurnToolSchemas();
      }
      for (const rr of pluginOutcome.results) {
        if (rr.hostRefused) refusedToolCalls += 1;
        // Eager activation exposes the full suite immediately; only deferred mode needs search guidance.
        const finalContent = !rr.is_error && rebuiltAfterPlugin ? pluginActivationMessage(rr.content) : rr.content;
        self.history.append({
          role: "tool_result",
          toolUseId: rr.tool_use_id,
          toolName: REQUEST_PLUGIN_TOOL,
          content: finalContent,
          ...(rr.is_error && { isError: true }),
        });
      }
      for (const activated of pluginOutcome.activatedPluginIds) {
        allToolCalls.push({
          name: REQUEST_PLUGIN_TOOL,
          input: { pluginId: activated },
          result: `activated:${activated}`,
        });
      }

      // Search promotion rebuilds schemas and synthesizes paired results before remaining execution.
      let toolUsesForExecutor: ToolUseBlock[];
      const toolSearchesBefore = toolSearches;
      const sessionToolSearchesBefore = self.sessionToolSearches;
      const requestedToolSearches = pluginOutcome.remaining
        .filter((toolUse) => toolUse.name === TOOL_SEARCH_TOOL).length;
      const searchOutcome = searchTools(pluginOutcome.remaining);
      toolUsesForExecutor = [...searchOutcome.remaining, ...deferredOrderedToolUses, ...unadvertisedToolUses];
      const searchPromotedThisRound = searchOutcome.promotedToolNames.length > 0;
      if (requestedToolSearches > 0) {
        decide({
          kind: "tool_search",
          branch: searchPromotedThisRound
            ? "promoted"
            : toolSearchesBefore >= MAX_TOOL_SEARCH_PER_TURN ||
              sessionToolSearchesBefore >= MAX_TOOL_SEARCH_PER_SESSION
              ? "cap"
              : "none",
          data: {
            requested: requestedToolSearches,
            promoted: searchOutcome.promotedToolNames.length,
            addedSchemas: searchOutcome.addedSchemas,
            turnSearches: toolSearches,
            cap: MAX_TOOL_SEARCH_PER_TURN,
          },
        });
      }
      for (const rr of searchOutcome.results) {
        if (rr.hostRefused) refusedToolCalls += 1;
        self.history.append({
          role: "tool_result",
          toolUseId: rr.tool_use_id,
          toolName: TOOL_SEARCH_TOOL,
          content: rr.content,
          ...(rr.is_error && { isError: true }),
        });
      }
      for (const promoted of searchOutcome.promotedToolNames) {
        allToolCalls.push({
          name: TOOL_SEARCH_TOOL,
          input: { promoted },
          result: `loaded:${promoted}`,
        });
      }

      // Successful meta-only promotion refunds its assistant-round budget.
      if (toolUsesForExecutor.length === 0) {
        const promotedSomething =
          pluginOutcome.activatedPluginIds.length > 0 || searchPromotedThisRound;
        if (promotedSomething) round--;
        continue;
      }

      self.tracer.step("TOOL_EXECUTE", {
        round: roundIndex,
        toolNames: toolUsesForExecutor.map((tu) => tu.name),
      });
      const appendedToolResultIds = new Set<string>();
      const attachedDirectoryInstructions = liveDirectoryInstructions(self.history.getMessages());
      const appendToolResult = async (tr: ToolResult): Promise<void> => {
        if (appendedToolResultIds.has(tr.tool_use_id)) return;
        const resultMeta = toolResultMeta(
          tr,
          toolMetaByUseId.get(tr.tool_use_id),
          permissionReviewByUseId.get(tr.tool_use_id),
        );
        const toolUse = toolUsesForExecutor.find((tu) => tu.id === tr.tool_use_id);
        const directoryInstructions = await directoryInstructionsForToolResult({
          projectRoot: self.getSessionProjectContext().projectRoot,
          source: toolMetaByUseId.get(tr.tool_use_id)?.source,
          toolInput: toolUse?.input,
          isError: tr.is_error === true,
          toolResultContent: tr.content,
          stubbedOnWire: !toolResultContentReachesWire(resultMeta),
          attached: attachedDirectoryInstructions,
          gitIgnoreVerdicts: self.gitIgnoreVerdicts,
          folderOnly: isOwnComputerJob(bounds?.remoteControllerAuthority),
          toolResultTokenCap: turnToolResultTokenCap,
        });
        const pointerTo = toolUse?.name === "read_file" && tr.is_error !== true
          ? takeReadPointer(bounds?.sessionIdOverride ?? self.sessionId, tr.tool_use_id)
          : undefined;
        const withPointer = pointerTo === undefined ? resultMeta : { ...resultMeta, readPointerTo: pointerTo };
        const meta = directoryInstructions
          ? { ...withPointer, directoryInstructions: directoryInstructions.attached }
          : withPointer;
        noteFirstBrowserResult(toolUse?.name, self.history.appendToolResult({
          role: "tool_result",
          toolUseId: tr.tool_use_id,
          toolName: toolUse?.name,
          content: directoryInstructions ? `${tr.content}\n\n${directoryInstructions.text}` : tr.content,
          ...(tr.is_error && { isError: true }),
          ...("image" in tr && tr.image ? { image: tr.image } : {}),
          ...(meta ? { meta } : {}),
        }));
        appendedToolResultIds.add(tr.tool_use_id);
      };
      let pendingToolResult = Promise.resolve();
      const conversationAnswers = bounds.conversationAnswersHold?.({ trustOrigin: toolTrustOrigin, approvalReasonPrefix: activeApprovalReasonPrefix, stagedOrigin })
        ? self.conversationAnswers(bounds.onlyFileReadsAddedContent?.({ trustOrigin: isUntaintedToolTrustOrigin(toolTrustOrigin) ? "file-content" : toolTrustOrigin,
          approvalReasonPrefix: activeApprovalReasonPrefix, stagedOrigin, tookOtherContent }) === true,
          toolTrustOrigin !== "file-content" ? undefined : isFloorFromFileReads() ? "own-reads" : "other") : undefined;
      const executeOptions = {
          ...(advertisedToolNames ? { advertisedToolNames } : {}),
          onToolResult: async (result) => {
            pendingToolResult = pendingToolResult.then(() => appendToolResult(result));
            await pendingToolResult;
            await self.activeTurnJournal?.settled();
          },
          callbacks: {
            onToolStart: (name, input, meta) => {
              toolMetaByUseId.set(meta.toolUseId, meta);
              callbacks?.onToolStart?.(name, input, meta);
            },
            onPermissionReview: (event) => {
              permissionReviewByUseId.set(event.toolUseId, event);
              callbacks?.onPermissionReview?.(event);
            },
            ...(callbacks?.onToolOutput
              ? { onToolOutput: callbacks.onToolOutput }
              : {}),
            onToolEnd: (name, result, isError, meta, uiPayload, durationMs) => {
              toolMetaByUseId.set(meta.toolUseId, meta);
              callbacks?.onToolEnd?.(name, result, isError, meta, uiPayload, durationMs);
            },
          },
          // Attribute child tool audits to the effective child session, not its parent.
          sessionId: bounds?.sessionIdOverride ?? self.sessionId,
          // Staged origins bypass cached allow-always decisions and require confirmation for effects.
          overlayTriggerOrigin: stagedOrigin ?? null,
          // Carry spawn depth so execution refuses recursive agent_spawn calls.
          spawnDepth: bounds?.spawnDepth,
          stageSubAgents: bounds?.stageSubAgents,
          memoryIncludeUnscoped: self.getSessionMemoryProjectContext?.()?.includeUnscoped === true,
          // memory_write records the row that opened the turn as where a memory was learned.
          ...(bounds.turnMessageId !== undefined ? { turnMessageId: bounds.turnMessageId } : {}),
          // A caller that does not report the turn's taint gets no memory writes.
          memoryWriteTainted: bounds.isMemoryWriteTainted ? bounds.isMemoryWriteTainted() : true,
          ...(bounds.isMemoryExternalToolResult?.() === true ? { memoryExternalToolResult: true as const } : {}),
          earlierOutsideContent: () => earlierTurnsMayHoldOutsideContent(self.history.getMessages(), (name) => self.deps.toolRegistry.findByName(name)),
          supportsA2AParentDelivery: self.deps.supportsA2AParentDelivery === true,
          approvalReasonPrefix: activeApprovalReasonPrefix,
          // Pass the turn abort signal so blocking tools honor user stop.
          a2aCausalContext: activeA2ACausalContext,
          abortSignal,
          toolResultChunkReader: (toolUseId) => self.readToolResultForChunk(toolUseId),
          checkToolResult: createToolResultCheck({
            deps: self.deps,
            sessionId: bounds?.sessionIdOverride ?? self.sessionId,
            unattended: isUnattendedTurn(bounds.sessionIdOverride ?? self.sessionId),
            canShow: self.sessionKind === "main" && self.deps.headless !== true && (bounds.spawnDepth ?? 0) === 0,
            findTool: (name) => self.deps.toolRegistry.findByName(name),
            producerOf: toolResultProducerIn(self.history.getMessages()),
          }),
          toolResultTokenCap: turnToolResultTokenCap,
          toolOutputCaptureFactory: (toolUseId) => {
            const capture = self.deps.memoryManager.sessions.startToolOutputCapture(bounds?.sessionIdOverride ?? self.sessionId, toolUseId);
            ownedOutputCaptures.add(capture);
            return { ...capture, retainForShellTask: () => { ownedOutputCaptures.delete(capture); } };
          },
          executionCwd: self.getSessionExecutionCwd(),
          permissionContext: {
            // One-turn unattended authority selects routine approval policy without changing tool or egress scope.
            ...(bounds.unattendedAuthority !== undefined
              ? { headless: self.deps.headless, ownerUnattended: true }
              : { headless: self.deps.headless }),
            approvalSurface: self.deps.approvalSurface,
            allowedPluginIds: new Set(scope.activePluginIds),
            projectDirectories: self.deps.getAdditionalDirectories?.() ?? self.deps.additionalDirectories ?? [],
            additionalDirectories: self.getTurnAdditionalDirectories(),
            getAdditionalDirectories: () => self.getTurnAdditionalDirectories(),
            trustOrigin: toolTrustOrigin,
            otherPrincipal: otherPrincipalOf(toolTrustOrigin, activeApprovalReasonPrefix),
            ...(bounds.onlyFileReadsAddedContent?.({ trustOrigin: toolTrustOrigin, approvalReasonPrefix: activeApprovalReasonPrefix, stagedOrigin, tookOtherContent })
              ? { onlyFileReads: true as const } : {}),
            ...(isFloorFromFileReads() ? { floorFromFileReads: true as const } : {}),
            onOtherCommandContent,
            ...(bounds.remoteControllerAuthority
              ? { remoteControllerAuthority: bounds.remoteControllerAuthority }
              : {}),
            ...(bounds.requestAnchor
              ? {
                  requestAnchor: bounds.requestAnchor,
                  rationaleProvenance: rationaleProvenanceFor(true, toolTrustOrigin),
                }
              : {}),
            ...(bounds.permissionUserIntent ? { userIntent: bounds.permissionUserIntent } : {}),
            currentTaskStep: mergedText.trim().slice(0, 2048) ||
              `Assistant round ${roundIndex}: ${toolUsesForExecutor.map((tool) => tool.name).join(", ").slice(0, 2048)}`,
            onTurnDirectoryGrant: (path) => self.addTurnAdditionalDirectory(path),
            onSessionDirectoryGrant: (path, work) => conversationAnswers === undefined ? self.addSessionAdditionalDirectory(path, work) : conversationAnswers.allowFolder(path, work),
            ...(conversationAnswers === undefined ? {} : { conversationAnswers }),
          },
      } satisfies ConversationExecuteOptions;
      const orderedMetaToolHandler: InterceptedMetaToolHandler | undefined =
        rationaleOrchestrationEnabled
          ? async (toolUse) => {
              if (advertisedToolNames && !advertisedToolNames.has(toolUse.name)) return null;
              const gated = await gateCrossAgentInterceptedMetaTools(
                self,
                [toolUse],
                activeApprovalReasonPrefix,
                toolTrustOrigin,
                effectiveSessionId,
              );
              const denied = gated.denied[0];
              if (denied) {
                return {
                  tool_use_id: toolUse.id,
                  content: denied.content,
                  is_error: true,
                  hostRefused: true,
                  durationMs: 0,
                };
              }
              if (gated.approved.length !== 1) return null;

              if (toolUse.name === REQUEST_PLUGIN_TOOL) {
                const sessionActivatedBefore = new Set(self.sessionActivatedPluginIds);
                const outcome = handleRequestPlugin([toolUse], {
                  turnExpansions: pluginExpansions,
                  sessionExpansions: self.sessionPluginExpansions,
                  activePluginIds: scope.activePluginIds,
                  availablePluginIds: self.filterAllowedPluginIds(
                    (self.deps.pluginRuntime?.listPluginIds() ?? [])
                      .filter((pluginId) =>
                        self.deps.pluginRuntime?.isPluginEnabled(pluginId) !== false ||
                        self.deps.allowedPluginIds?.has(pluginId) === true),
                  ),
                  sessionActivatedPluginIds: self.sessionActivatedPluginIds,
                  ...(scope.turnOnlyPluginIds ? { turnOnlyPluginIds: scope.turnOnlyPluginIds } : {}),
                  isPluginEnabled: (pluginId) =>
                    self.deps.pluginRuntime?.isPluginEnabled(pluginId) !== false,
                });
                pluginExpansions = outcome.nextTurnExpansions;
                self.sessionPluginExpansions = outcome.nextSessionExpansions;

                for (const activated of self.sessionActivatedPluginIds) {
                  if (!sessionActivatedBefore.has(activated)) {
                    self.deps.pluginRuntime?.setSessionActivated?.(
                      effectiveSessionId,
                      activated,
                    );
                    logPermissionEvent("session_disabled_plugin_used", { sessionId: permissionLogId(effectiveSessionId, "session") });
                  }
                }

                const rebuilt = outcome.activatedPluginIds.length > 0;
                if (rebuilt) {
                  scope.deferral = self.shouldDeferToolSchemas(scope.activePluginIds);
                  toolSchemas = rebuildTurnToolSchemas();
                }
                const result = outcome.results[0];
                if (!result) return null;
                const content = !result.is_error && rebuilt ? pluginActivationMessage(result.content) : result.content;
                return {
                  tool_use_id: toolUse.id,
                  content,
                  is_error: result.is_error,
                  ...(result.hostRefused && { hostRefused: true }),
                  durationMs: 0,
                };
              }

              if (toolUse.name === TOOL_SEARCH_TOOL) {
                const result = searchTools([toolUse]).results[0];
                if (!result) return null;
                return {
                  tool_use_id: toolUse.id,
                  content: result.content,
                  is_error: result.is_error,
                  ...(result.hostRefused && { hostRefused: true }),
                  durationMs: 0,
                };
              }

              return null;
            }
          : undefined;
      const replayBlockedResultsById = new Map<string, ToolResult>();
      const executableToolUses = toolUsesForExecutor.filter((toolUse) => {
        if (
          bounds.requestAnchor === undefined ||
          (cancelledSiblingProposalDigests.size === 0 && !cancelledSiblingProposalGuardIncomplete)
        ) {
          return true;
        }
        try {
          const guard = createCancelledSiblingProposalGuard({
            anchorId: bounds.requestAnchor.anchorId,
            toolName: toolUse.name,
            originalInput: toolUse.input,
          });
          if (!cancelledSiblingProposalGuardIncomplete && !cancelledSiblingProposalDigests.has(guard.proposalDigest)) {
            return true;
          }
        } catch {
          // Once replay guards exist, non-canonical proposals cannot prove they differ from canceled siblings.
        }
        log.warn(
          { sessionId: effectiveSessionId, toolName: toolUse.name },
          "rationale cancelled sibling replay blocked",
        );
        replayBlockedResultsById.set(toolUse.id, {
          tool_use_id: toolUse.id,
          content: RATIONALE_SIBLING_REPLAY_BLOCKED_RESULT,
          is_error: true,
          durationMs: 0,
        });
        return false;
      });
      // Report batch shape only; actual parallel overlap belongs to executor segmentation and spans.
      if (toolUsesForExecutor.length > 0) {
        decide({
          kind: "tool_batch",
          branch: executableToolUses.length > 1 ? "batched" : "single",
          data: {
            size: toolUsesForExecutor.length,
            executable: executableToolUses.length,
            replayBlocked: replayBlockedResultsById.size,
          },
        });
      }
      const rationaleBatch = executableToolUses.length === 0
        ? {
            results: [],
            rationaleUsage: null,
            rationaleAttempted: false,
            cancelledSiblingProposalGuards: [],
            cancelledSiblingProposalGuardIncomplete: false,
          }
        : await executeRationaleAwareConversationBatch({
            executor: self.toolExecutor,
            toolUses: executableToolUses,
            executeOptions,
            provider: turnProvider,
            model,
            llmSettings: roundLlmSettings,
            activeRuntime,
            ...(abortSignal ? { abortSignal } : {}),
            requestAnchor: bounds.requestAnchor ?? null,
            rationaleProvenance: currentRationaleProvenance,
            sessionId: effectiveSessionId,
            rationaleRuntime: preparedRationaleRuntime,
            userRoleTexts: rationaleUserRoleTexts,
            getUserRoleTexts: () => self.history.getUserQuoteTexts(effectiveSessionId),
            ...(orderedMetaToolHandler
              ? { interceptedMetaToolHandler: orderedMetaToolHandler }
              : {}),
          });
      for (const guard of rationaleBatch.cancelledSiblingProposalGuards) {
        if (guard.anchorId === bounds.requestAnchor?.anchorId) {
          cancelledSiblingProposalDigests.add(guard.proposalDigest);
        }
      }
      cancelledSiblingProposalGuardIncomplete ||=
        rationaleBatch.cancelledSiblingProposalGuardIncomplete;
      const executedResultsById = new Map(
        rationaleBatch.results.map((result) => [result.tool_use_id, result] as const),
      );
      const toolResults = toolUsesForExecutor.map((toolUse): ToolResult =>
        replayBlockedResultsById.get(toolUse.id) ??
        executedResultsById.get(toolUse.id) ?? {
          tool_use_id: toolUse.id,
          content: RATIONALE_TRIGGER_FAILED_RESULT,
          is_error: true,
          durationMs: 0,
        },
      );
      if (rationaleBatch.rationaleUsage) {
        recordProviderUsage(rationaleBatch.rationaleUsage, false);
      }
      // External tool output blocks memory writes and capture for the rest of the turn (owner decision 2026-12-21). It does not change the
      // permission trust origin; it only keeps the other-principal floor that "Work after reading" would lift.
      const tookExternal = (toolUses: readonly ToolUseBlock[]): boolean => roundTookExternalContent(toolUses,
        (name) => self.deps.toolRegistry.findByName(name), toolResultProducerIn(self.history.getMessages()));
      const wasFromFileReads = isFloorFromFileReads();
      if (tookExternal(toolUsesForExecutor)) bounds.onMemoryCaptureTaint?.("external-tool-result");
      // A web or extension call the host refused before it ran mixed nothing in, so it does not count for that rule; nor does a helper's answer
      // that holds nothing but what files gave.
      tookExternalContent ||= tookExternal(toolUsesForExecutor.filter((_, index) => toolResults[index]?.refusedBeforeRun !== true && toolResults[index]?.onlyFileReads !== true));
      if (tookExternalContent
        || turnTookMemoryContent(self.history.getMessages())
        // The output of a command an earlier turn started.
        || loopsWithOtherCommandContent.has(self) && toolUsesForExecutor.some(({ name }) =>
          name === "bash_output" || self.deps.toolRegistry.findByName(name)?.rereadsToolResult === true)) noteOtherContent();
      const nextTrustOrigin = nextToolTrustOrigin(toolTrustOrigin, toolUsesForExecutor, toolResults);
      if (nextTrustOrigin !== toolTrustOrigin || wasFromFileReads) {
        toolTrustOrigin = nextTrustOrigin;
        refreshExtensionPolicy();
      }

      for (let i = 0; i < toolUsesForExecutor.length; i++) {
        allToolCalls.push({
          name: toolUsesForExecutor[i].name,
          input: toolUsesForExecutor[i].input,
          result: toolResults[i]?.content ?? "(missing)",
        });
      }

      bounds.stuckWatch?.toolResults(toolUsesForExecutor, toolResults);
      for (const [index, result] of toolResults.entries()) {
        if (!result.hostRefused) continue;
        refusedToolCalls += 1;
        callbacks?.onToolRefused?.(toolUsesForExecutor[index]?.name ?? "");
      }
      toolErrorsRun += toolResults.filter((tr) => tr.is_error === true).length;

      // Synthetic terminal results have no invocation callback; completed calls are already stored.
      await pendingToolResult;
      for (const result of toolResults) await appendToolResult(result);
      // Before the next request carries this round, hold its results to the round budget.
      self.history.enforceToolResultRoundBudget([
        ...pendingToolCallsCapped.map((tc) => tc.id),
        ...toolUsesForExecutor.map((toolUse) => toolUse.id),
      ]);
      if (abortSignal?.aborted) {
        log.info(
          `queryLoop: EARLY-EXIT(tool-abort) — round=${roundIndex} toolResults=${toolResults.length}`,
        );
        // Tool-abort rows carry empty prose and interruption metadata, never a synthetic assistant answer.
        const savedText = "";
        self.history.append({
          role: "assistant",
          content: savedText,
          meta: {
            interrupted: true,
            ...(isHostExitAbort(abortSignal?.reason) ? { interruptedBy: HOST_EXIT_INTERRUPTION } : {}),
          },
        });
        return withServingIdentity({
          text: savedText,
          toolCalls: allToolCalls,
          usage: turnUsage,
          stopReason: "interrupted",
        });
      }
      const changedSomething = toolResults.some((result, index) => result.hostRefused !== true
        && self.deps.toolRegistry.findByName(toolUsesForExecutor[index]?.name ?? "")?.category !== "read");
      if (changedSomething) clearUnansweredInTurn();
      const repeated = changedSomething ? undefined
        : toolUsesForExecutor.find((_use, index) => (toolResults[index]?.unansweredRefusals ?? 0) >= UNANSWERED_REPEAT_LIMIT);
      if (repeated && self.guidanceQueue.length === 0) {
        decide({ kind: "early_exit", branch: "repeated-refusal", data: { assistantRoundsRun, toolCalls: allToolCalls.length } });
        const text = t("be_conversationLoop.endedAfterRepeatedRefusals", { name: repeated.name, count: UNANSWERED_REPEAT_LIMIT });
        const row = self.history.append({ role: "assistant", content: text });
        callbacks?.onTextDelta?.(text);
        callbacks?.onAssistantRound?.({ roundIndex, text, thought: "", stopReason: "end_turn", messageId: row.meta.messageId, hasToolCalls: false });
        return withServingIdentity({
          text, toolCalls: allToolCalls, usage: turnUsage, stopReason: "end_turn",
          ...(refusedToolCalls === attemptedToolCalls && { allToolCallsRefused: true }),
        });
      }
      const inputRequiredControls = toolResults.flatMap((toolResult) => {
        const toolUse = toolUsesForExecutor.find((candidate) =>
          candidate.id === toolResult.tool_use_id);
        const meta = toolMetaByUseId.get(toolResult.tool_use_id);
        return !toolResult.is_error
          && toolUse?.name === "agent_send"
          && meta?.source === "builtin"
          && isA2AQuestionInputRequiredControl(toolResult.rawResult)
          ? [toolResult.rawResult]
          : [];
      });
      if (inputRequiredControls.length === 1) {
        const control = inputRequiredControls[0]!;
        return withServingIdentity({
          text: mergedText,
          toolCalls: allToolCalls,
          usage: turnUsage,
          stopReason: "input-required",
          inputRequired: { reason: "question", prompt: control.prompt },
        });
      }
      if (inputRequiredControls.length > 1) {
        log.error("queryLoop: multiple a2a-input-required controls in one round");
        return withServingIdentity({
          text: mergedText,
          toolCalls: allToolCalls,
          usage: turnUsage,
          stopReason: "stream-error",
        });
      }
    }

    // Exhausted outer iterations are resumable round-cap termination, including meta-tool refund churn.
    decide({
      kind: "early_exit",
      branch: "round-cap",
      reason: "loop-bound",
      data: {
        assistantRoundsRun,
        effectiveMaxRounds,
        toolCalls: allToolCalls.length,
      },
    });
    return withServingIdentity({ text: t("be_conversationLoop.toolRoundLimitExceeded"), toolCalls: allToolCalls, usage: turnUsage, stopReason: "round-cap" });
    } finally {
      rollbackPendingGuidance();
      const referenced = new Set(self.history.getMessages().map((message) => message.meta?.outputArtifact?.captureId));
      for (const capture of ownedOutputCaptures) {
        if (!referenced.has(capture.captureId)) capture.abandon?.();
      }
    }
  }

// Derive live and persisted guidance provenance together so reload renders the same attribution.

/** Bound batches by dropping oldest text visibly; notify every dropped producer entry. */
function truncateGuidanceBatch<T extends { text: string }>(
  queue: readonly T[],
): { kept: T[]; dropped: T[]; joined: string } {
  const kept = [...queue];
  const dropped: T[] = [];
  let joined = kept.map((entry) => entry.text).join("\n\n");
  let truncatedCount = 0;
  while (joined.length > GUIDE_JOINED_MAX_CHARS && kept.length > 1) {
    const removed = kept.shift();
    if (removed) dropped.push(removed);
    truncatedCount += 1;
    joined = kept.map((entry) => entry.text).join("\n\n");
  }
  return {
    kept,
    dropped,
    joined: truncatedCount > 0
      ? t("be_conversationLoop.guidanceTruncationMarker", { count: truncatedCount, joined })
      : joined,
  };
}

/** A guidance entry is the user's own words only when the renderer's guide path queued it and it does not carry a staged app/plugin envelope. */
function isUserTypedGuidance(entry: { text: string; principal?: "user-keyboard" }): boolean {
  return entry.principal === "user-keyboard" && parseStagedEnvelope(entry.text) === null;
}

/** Attribute to children only when every entry is a child report; mixed user guides keep user framing. */
function subAgentSourceForBatch(
  entries: readonly { source?: GuidanceInjectionSource }[],
): GuidanceInjectionSource | undefined {
  if (entries.length === 0 || entries.some((entry) => entry.source?.kind !== "sub-agent")) return undefined;
  const titles = [...new Set(entries.map((entry) => entry.source?.title))];
  return {
    kind: "sub-agent",
    // Mixed-child batches stay unnamed so no child receives credit for another report.
    ...(titles.length === 1 && titles[0] !== undefined ? { title: titles[0] } : {}),
  };
}

function subAgentHistoryMeta(
  source: GuidanceInjectionSource | undefined,
): { meta: MessageMeta } | Record<string, never> {
  if (!source) return {};
  return {
    meta: {
      subAgentReport: source.title === undefined ? {} : { title: source.title },
    },
  };
}

// Persist tool display fields and permission verdict together for transcript reconstruction.
function toolResultMeta(
  result: ToolResult,
  callMeta: ToolCallMeta | undefined,
  review: PermissionReviewEvent | undefined,
): MessageMeta | undefined {
  const toolDisplay = "durationMs" in result
    ? {
        durationMs: result.durationMs,
        ...(callMeta?.source ? { source: callMeta.source } : {}),
        ...(callMeta?.category ? { category: callMeta.category } : {}),
        ...(callMeta?.pluginId ? { pluginId: callMeta.pluginId } : {}),
        ...(callMeta?.mcpServerId ? { mcpServerId: callMeta.mcpServerId } : {}),
        ...(callMeta?.cancelled ? { cancelled: true } : {}),
        ...("uiPayload" in result && result.uiPayload ? { uiPayload: result.uiPayload } : {}),
        ...(callMeta?.safetyFilter ? { safetyFilter: callMeta.safetyFilter } : {}),
      }
    : undefined;
  const permissionReview = review
    ? {
        status: review.status,
        ...(review.verdictLevel ? { verdictLevel: review.verdictLevel } : {}),
        ...(review.reason ? { reason: review.reason } : {}),
      }
    : undefined;
  if (!toolDisplay && !permissionReview && !result.outputArtifact) return undefined;
  return {
    ...(toolDisplay ? { toolDisplay } : {}),
    ...(result.outputArtifact ? { outputArtifact: result.outputArtifact } : {}),
    ...(permissionReview ? { permissionReview } : {}),
  };
}

// Record API usage only with a verified serving identity.
function appendUsageForServingModel(
  usageByModel: TokenUsageByModel[],
  vendorProvider: LLMVendor | undefined,
  vendorModel: string | undefined,
  usage: TokenUsage,
  pricingOverrides: readonly PricingOverride[],
  route: ModelPricingRoute,
): ResolvedModelPricing | undefined {
  if (vendorProvider === undefined || vendorModel === undefined) {
    return undefined;
  }
  const pricing = resolveModelPricing(vendorProvider, vendorModel, pricingOverrides, route);
  usageByModel.push({
    vendorProvider,
    vendorModel,
    pricing,
    tokenUsage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
      ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    },
  });
  return pricing;
}

// At round exhaustion, make one output-bounded, tool-free handoff call; it cannot extend the work.

const FINALIZE_OUTPUT_TOKEN_LIMIT = 1024;

export interface RoundCapFinalizeParams {
  provider: LLMProvider;
  model: string;
  systemPrompt: string;
  messages: GenericMessage[];
  modelCapabilities?: import("../llm/types.js").StreamTurnParams["modelCapabilities"];
  /** The serving API route's limits; a subscription runtime owns its own. */
  route?: OutputRoomRoute & { readonly imageTokenRoute: ImageTokenRoute };
  abortSignal?: AbortSignal;
  onResponse?: () => void;
}

export interface RoundCapFinalizeResult {
  text: string;
  usage?: TokenUsage;
}

/** Failed, aborted, or empty finalization returns null so existing partial text remains available. */
export async function finalizeAfterRoundCap(
  params: RoundCapFinalizeParams,
): Promise<RoundCapFinalizeResult | null> {
  if (params.abortSignal?.aborted) return null;

  const messages: GenericMessage[] = [
    // This request drops the tools and asks for no thinking, so blocks bound to the tool list cannot go back.
    ...params.messages.map((row) => row.role === "assistant" && row.thinkingBlocks ? { ...row, thinkingBlocks: undefined } : row),
    { role: "user", content: t("be_conversationLoop.roundCapFinalizePrompt") },
  ];

  const outputTokenLimit = params.route === undefined
    ? FINALIZE_OUTPUT_TOKEN_LIMIT
    : backgroundOutputTokenLimitWithRoom(FINALIZE_OUTPUT_TOKEN_LIMIT, params.route, estimateRequestInputProjection({
      systemPrompt: params.systemPrompt,
      messages,
      toolSchemas: [],
      imageTokenRoute: params.route.imageTokenRoute,
    }, params.provider).totalTokens);
  let text = "";
  let usage: TokenUsage | undefined;
  let completed = false;
  let cutOff = false;
  try {
    for await (const event of params.provider.streamTurn({
      model: params.model,
      systemPrompt: params.systemPrompt,
      messages,
      ...(params.modelCapabilities !== undefined ? { modelCapabilities: params.modelCapabilities } : {}),
      // No tools: finalization reports work without extending it.
      outputTokenLimit,
      requestedOutputTokenLimit: FINALIZE_OUTPUT_TOKEN_LIMIT,
      functionId: MODEL_CALL_FUNCTION_IDS.finalize,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    })) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "text_replaced") text = event.text;
      else if (event.type === "message_complete") {
        completed = true;
        cutOff = event.stopReason === "max_tokens";
        usage = event.usage;
      }
      else if (event.type === "error") {
        log.warn({ error: event.error }, "round-cap finalize: provider error");
        return null;
      }
    }
  } catch (err) {
    log.warn(
      { err: errorMessage(err) },
      "round-cap finalize: call failed",
    );
    return null;
  }

  if (params.abortSignal?.aborted) return null;
  if (completed) params.onResponse?.();
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const answer = cutOff ? `${trimmed}\n\n${t("be_conversationLoop.roundCapTextCutOff")}` : trimmed;
  return usage ? { text: answer, usage } : { text: answer };
}

/** Prefer the final handoff, then real partial text, then a notice only when no answer exists. */
export function resolveRoundCapText(
  finalized: RoundCapFinalizeResult | null,
  messages: readonly GenericMessage[],
  roundCapNotice: string,
): string {
  if (finalized?.text) return finalized.text;
  const lastAssistant = messages
    .filter((m) => m.role === "assistant")
    .slice(-1)[0]?.content ?? "";
  return lastAssistant.length > 0 ? lastAssistant : roundCapNotice;
}

export function mergeFinalizeUsage(
  turnUsage: TokenUsage | undefined,
  finalized: RoundCapFinalizeResult | null,
): TokenUsage | undefined {
  const extra = finalized?.usage;
  if (!extra) return turnUsage;
  return {
    inputTokens: (turnUsage?.inputTokens ?? 0) + extra.inputTokens,
    outputTokens: (turnUsage?.outputTokens ?? 0) + extra.outputTokens,
    cacheReadTokens: (turnUsage?.cacheReadTokens ?? 0) + (extra.cacheReadTokens ?? 0),
    cacheWriteTokens: (turnUsage?.cacheWriteTokens ?? 0) + (extra.cacheWriteTokens ?? 0),
  };
}

const REQUEST_PLUGIN_TOOL = "request_plugin";

const MAX_PLUGIN_EXPANSION = 2;

const MAX_SESSION_PLUGIN_EXPANSION = 6;

interface PluginExpansionState {
  turnExpansions: number;

  sessionExpansions: number;

  activePluginIds: Set<string>;

  availablePluginIds: string[];
  // Record allowlisted disabled-plugin activation for this session only; never persist enabled state.
  sessionActivatedPluginIds?: Set<string>;
  // An explicit request_plugin promotes prompt-only scope to ordinary carried scope.
  turnOnlyPluginIds?: Set<string>;
  isPluginEnabled: (pluginId: string) => boolean;
}

interface PluginExpansionOutcome {
  results: Array<Pick<ToolResult, "tool_use_id" | "content" | "hostRefused"> & { is_error: boolean }>;

  remaining: ToolUseBlock[];

  activatedPluginIds: string[];

  nextTurnExpansions: number;

  nextSessionExpansions: number;
}

function handleRequestPlugin(
  toolUses: ToolUseBlock[],
  state: PluginExpansionState,
): PluginExpansionOutcome {
  const results: PluginExpansionOutcome["results"] = [];
  const remaining: ToolUseBlock[] = [];
  const activatedPluginIds: string[] = [];
  let turnExpansions = state.turnExpansions;
  let sessionExpansions = state.sessionExpansions;

  for (const tu of toolUses) {
    if (tu.name !== REQUEST_PLUGIN_TOOL) {
      remaining.push(tu);
      continue;
    }
    const pluginId = (tu.input as { pluginId?: unknown })?.pluginId;
    const availableIds = state.availablePluginIds;
    if (typeof pluginId !== "string" || pluginId.length === 0) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_pluginExpansion.missingPluginId", { available: availableIds.join(", ") || t("be_pluginExpansion.noneAvailable") }),
        is_error: true,
        hostRefused: true,
      });
    } else if (!availableIds.includes(pluginId)) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_pluginExpansion.unknownPluginId", { pluginId, available: availableIds.join(", ") || t("be_pluginExpansion.noneAvailable") }),
        is_error: true,
        hostRefused: true,
      });
    } else if (turnExpansions >= MAX_PLUGIN_EXPANSION) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_pluginExpansion.turnLimitExceeded", { max: String(MAX_PLUGIN_EXPANSION), pluginId }),
        is_error: true,
        hostRefused: true,
      });
    } else if (sessionExpansions >= MAX_SESSION_PLUGIN_EXPANSION) {
      log.warn(
        `request_plugin session cap reached (${MAX_SESSION_PLUGIN_EXPANSION}). ` +
        `Rejecting '${pluginId}'.`,
      );
      results.push({
        tool_use_id: tu.id,
        content: t("be_pluginExpansion.sessionLimitExceeded", { max: String(MAX_SESSION_PLUGIN_EXPANSION), pluginId }),
        is_error: true,
        hostRefused: true,
      });
    } else {
      state.activePluginIds.add(pluginId);
      state.turnOnlyPluginIds?.delete(pluginId);
      // Preserve activated scope for this session without changing registry enabled state.
      if (state.isPluginEnabled(pluginId) === false) {
        state.sessionActivatedPluginIds?.add(pluginId);
      }
      turnExpansions += 1;
      sessionExpansions += 1;
      activatedPluginIds.push(pluginId);
      results.push({
        tool_use_id: tu.id,
        // 호출자가 schema 재빌드 후 추가 도구 수와 activation 메시지를 보강한다.
        content: t("be_pluginExpansion.activated", { pluginId }),
        is_error: false,
      });
    }
  }

  return {
    results,
    remaining,
    activatedPluginIds,
    nextTurnExpansions: turnExpansions,
    nextSessionExpansions: sessionExpansions,
  };
}

// Promote catalog tools without execution; synthesize paired results and let the caller rebuild schemas.

export const TOOL_SEARCH_TOOL = TOOL_SEARCH_TOOL_NAME;

export { MAX_TOOL_SEARCH_PER_TURN, MAX_TOOL_SEARCH_PER_SESSION };

export const MAX_TOOL_SEARCH_PROMOTIONS_PER_SEARCH = 5;

export const MIN_CATALOG_MATCH_TOKEN_LENGTH = 2;

interface ToolSearchCatalogEntry {
  name: string;
  description: string;
}

export interface ToolSearchState {
  turnSearches: number;

  sessionSearches: number;

  activeToolNames: Set<string>;

  loadedToolNames?: Set<string>;

  loadedTools?: ToolSearchCatalogEntry[];

  catalog: ToolSearchCatalogEntry[];
}

interface ToolSearchOutcome {
  results: Array<Pick<ToolResult, "tool_use_id" | "content" | "hostRefused"> & { is_error: boolean }>;

  remaining: ToolUseBlock[];

  promotedToolNames: string[];

  nextTurnSearches: number;

  nextSessionSearches: number;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (normalized.length === 0) return [];
  return uniqueStrings([
    normalized,
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|]+/),
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|_-]+/),
  ].map((token) => token.trim()).filter((token) => token.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH));
}

function tokenizeName(name: string): string[] {
  return name.toLowerCase().split(/[_\-\s.]+/).filter((token) => token.length > 0);
}

function entrySearchText(entry: ToolSearchCatalogEntry): string {
  return `${entry.name} ${entry.description}`.toLowerCase();
}

// Damp common tokens with catalog-normalized IDF in [0.2, 1] while retaining a positive match floor.
function computeIdfWeights(
  catalog: ToolSearchCatalogEntry[],
  queryTokens: string[],
): Map<string, number> {
  const weights = new Map<string, number>();
  const total = catalog.length;
  if (total === 0) return weights;
  const texts = catalog.map(entrySearchText);
  const denom = Math.log(1 + total) || 1;
  for (const token of queryTokens) {
    if (weights.has(token)) continue;
    let documentFrequency = 0;
    for (const text of texts) {
      if (text.includes(token)) documentFrequency += 1;
    }
    const idf = documentFrequency > 0 ? Math.log(1 + total / documentFrequency) : Math.log(1 + total);
    weights.set(token, Math.min(1, Math.max(0.2, idf / denom)));
  }
  return weights;
}

function scoreCatalogEntry(
  query: string,
  tokens: string[],
  entry: ToolSearchCatalogEntry,
  idfWeights?: Map<string, number>,
): number {
  const name = entry.name.toLowerCase();
  const description = entry.description.toLowerCase();
  const nameTokens = tokenizeName(entry.name);
  // Exact name matches stay unweighted but must meet the minimum query length.
  let score = name === query && query.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH ? 1_000 : 0;

  for (const token of tokens) {
    // Reject short tokens here even if a caller bypasses tokenizer filtering.
    if (token.length < MIN_CATALOG_MATCH_TOKEN_LENGTH) continue;
    let tokenScore = 0;
    if (name === token) {
      tokenScore = 700;
    } else if (name.startsWith(token)) {
      tokenScore = 350;
    } else if (nameTokens.includes(token)) {
      tokenScore = 300;
    } else if (name.includes(token)) {
      tokenScore = 120;
    }

    if (description.includes(token)) {
      tokenScore += 30;
    }

    // Missing weights default to one; common catalog tokens contribute less.
    score += tokenScore * (idfWeights?.get(token) ?? 1);
  }

  return score;
}

/** @internal Tests may exercise scorer guards independently of tokenizer filtering. */
export { scoreCatalogEntry as _scoreCatalogEntryForTest };
/** @internal Pure IDF test seam; import only from __tests__. */
export { computeIdfWeights as _computeIdfWeightsForTest };

function matchCatalog(
  query: string,
  catalog: ToolSearchCatalogEntry[],
): ToolSearchCatalogEntry[] {
  const normalizedQuery = query.toLowerCase().trim();
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const idfWeights = computeIdfWeights(catalog, tokens);
  return catalog
    .map((entry) => ({ entry, score: scoreCatalogEntry(normalizedQuery, tokens, entry, idfWeights) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, MAX_TOOL_SEARCH_PROMOTIONS_PER_SEARCH)
    .map((candidate) => candidate.entry);
}

export function handleToolSearch(
  toolUses: ToolUseBlock[],
  state: ToolSearchState,
): ToolSearchOutcome {
  const results: ToolSearchOutcome["results"] = [];
  const remaining: ToolUseBlock[] = [];
  const promotedToolNames: string[] = [];
  let turnSearches = state.turnSearches;
  let sessionSearches = state.sessionSearches;

  for (const tu of toolUses) {
    if (tu.name !== TOOL_SEARCH_TOOL) {
      remaining.push(tu);
      continue;
    }
    const query = (tu.input as { query?: unknown })?.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_toolSearch.queryRequired"),
        is_error: true,
        hostRefused: true,
      });
    } else if (tokenizeQuery(query).length === 0) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_toolSearch.queryTokenTooShort", { minLen: String(MIN_CATALOG_MATCH_TOKEN_LENGTH) }),
        is_error: true,
        hostRefused: true,
      });
    } else if (turnSearches >= MAX_TOOL_SEARCH_PER_TURN) {
      results.push({
        tool_use_id: tu.id,
        content: t("be_toolSearch.turnLimitExceeded", { max: String(MAX_TOOL_SEARCH_PER_TURN), query }),
        is_error: true,
        hostRefused: true,
      });
    } else if (sessionSearches >= MAX_TOOL_SEARCH_PER_SESSION) {
      log.warn(
        `tool_search session cap reached (${MAX_TOOL_SEARCH_PER_SESSION}). ` +
        `Rejecting query '${query}'.`,
      );
      results.push({
        tool_use_id: tu.id,
        content: t("be_toolSearch.sessionLimitExceeded", { max: String(MAX_TOOL_SEARCH_PER_SESSION), query }),
        is_error: true,
        hostRefused: true,
      });
    } else {
      const normalizedQuery = query.trim().toLowerCase();
      const loadedCatalog = state.loadedTools ?? [...(state.loadedToolNames ?? state.activeToolNames)]
        .map((name) => ({ name, description: "" }));
      const exactLoaded = loadedCatalog.find(
        (tool) => tool.name.toLowerCase() === normalizedQuery,
      );
      if (exactLoaded) {
        results.push({
          tool_use_id: tu.id,
          content: t("be_toolSearch.alreadyLoaded", { name: exactLoaded.name }),
          is_error: false,
        });
      } else {
        const matches = matchCatalog(query, state.catalog).filter(
          (m) => !state.activeToolNames.has(m.name),
        );
        if (matches.length === 0) {
          const loadedMatches = matchCatalog(query, loadedCatalog);
          if (loadedMatches.length > 0) {
            results.push({
              tool_use_id: tu.id,
              content: t("be_toolSearch.alreadyLoadedMultiple", { names: loadedMatches.map((m) => m.name).join(", ") }),
              is_error: false,
            });
          } else {
            results.push({
              tool_use_id: tu.id,
              content: t("be_toolSearch.noMatchFound", {
                query,
                catalog: state.catalog.map((c) => c.name).join(", ") || t("be_toolSearch.catalogEmpty"),
              }),
              is_error: true,
            });
          }
        } else {
          for (const m of matches) {
            state.activeToolNames.add(m.name);
            promotedToolNames.push(m.name);
          }
          turnSearches += 1;
          sessionSearches += 1;
          results.push({
            tool_use_id: tu.id,
            content: t("be_toolSearch.toolsPromoted", { count: String(matches.length), names: matches.map((m) => m.name).join(", ") }),
            is_error: false,
          });
        }
      }
    }
  }

  return {
    results,
    remaining,
    promotedToolNames,
    nextTurnSearches: turnSearches,
    nextSessionSearches: sessionSearches,
  };
}

// Intercepted scope-mutating meta tools bypass execution and need approval for non-local-user origins.

interface InterceptedMetaGateResult {
  approved: ToolUseBlock[];
  denied: Array<{
    toolUseId: string;
    toolName: string;
    content: string;
  }>;
}

function isApprovalChoiceAllowed(choice: string): boolean {
  return choice === "allow-once" || choice === "allow-session" || choice === "allow-always";
}

export async function gateCrossAgentInterceptedMetaTools(
  self: LoopContext,
  toolUses: ToolUseBlock[],
  approvalReasonPrefix: string | undefined,
  trustOrigin: ToolTrustOrigin,
  sessionId: string,
): Promise<InterceptedMetaGateResult> {
  if (!approvalReasonPrefix) {
    return { approved: toolUses, denied: [] };
  }

  const approved: ToolUseBlock[] = [];
  const denied: InterceptedMetaGateResult["denied"] = [];
  for (const toolUse of toolUses) {
    if (toolUse.name !== REQUEST_PLUGIN_TOOL && toolUse.name !== TOOL_SEARCH_TOOL) {
      approved.push(toolUse);
      continue;
    }

    const gate = self.deps.headless !== true && self.deps.approvalSurface === "unavailable" ? undefined : self.deps.approvalGate;
    let failure: ApprovalFailureKind | undefined = "unavailable";
    let detail: string | undefined;
    if (gate) {
      try {
        const request = {
          id: randomUUID(),
          category: "tool",
          kind: "tool",
          toolName: toolUse.name,
          toolCategory: "meta",
          invocationToolUseId: toolUse.id,
          sessionId,
          args: toolUse.input,
          reason: `${approvalReasonPrefix} cross-agent message requested ${toolUse.name}`,
          source: "builtin",
          createdAt: Date.now(),
          trustOrigin,
          // Use the active turn controller so user stop cancels this pending approval too.
          ...(self.currentAbortController === null
            ? {}
            : { abortSignal: self.currentAbortController.signal }),
        } satisfies ApprovalRequestInput;
        const approvalPort: Pick<ApprovalPort, "requestAndWait"> = gate;
        const decision = await approvalPort.requestAndWait(request);
        admitApprovalAnswer(decision, { requestId: request.id, toolName: request.toolName, toolUseId: request.invocationToolUseId });
        failure = approvalFailureKind(decision);
        if (failure === undefined && !isApprovalChoiceAllowed(decision.choice)) failure = "rejected";
        detail = approvalFailureOutcome(decision, toolUse.name)?.content;
      } catch {
        failure = "rejected";
      }
    }

    if (failure === undefined) {
      approved.push(toolUse);
    } else {
      logPermissionEvent("cross_agent_approval_failed", { sessionId: permissionLogId(sessionId, "session"), tool: toolUse.name, outcome: failure }, "warn");
      denied.push({
        toolUseId: toolUse.id,
        toolName: toolUse.name,
        content: `cross-agent-approval-${failure}: ${toolUse.name}${detail !== undefined ? ` (${detail})` : failure === "unavailable" ? ` (${NO_APPROVER_MESSAGE})` : ""}`,
      });
    }
  }

  return { approved, denied };
}
