import { interruptionDetail } from "../shared/host-exit-abort.js";
import { approvalSurfaceNow } from "./turn/approval-surface-now.js";
import { MODEL_CALL_FUNCTION_IDS } from "./telemetry/model-call-ids.js";
import type { GuidanceDropReason } from "../shared/chat-origin.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { projectScheduleRunHistory } from "./turn/schedule-run-context.js";
import { normalizeToolOutputArtifactInfo } from "../shared/tool-output-artifact.js";

import { hostContextBaseline, projectHostParts, turnContextBaseline } from "./turn/host-parts.js";
import { projectWithheldImages } from "./auto-compact.js";
import { promptCacheLifetimeMs } from "./llm/vercel/prompt-cache.js";
import { renderTurnContext, type TurnContextItem } from "../prompts/turn-context.js";
import { ConversationHistory } from "./conversation-history.js";
import { ToolExecutor } from "../tools/executor.js";
import type { Tool } from "../tools/base.js";
import type { ConversationAnswers, SessionFolderGrant } from "../tools/executor-contract.js";
import { endShellSession } from "../tools/shell-tools.js";
import { disposeSessionFileReads } from "../tools/file-read-state.js";
import { isActiveSandboxFilesystemContainedForPluginEffects } from "../permissions/sandbox-capability.js";
import { baseAllowedDirectories } from "../permissions/base-allowed-directories.js";
import { registerWorkspaceDirectorySource } from "../permissions/workspace-authorized-roots.js";
import { getWorkspaceRootLifecycle } from "../permissions/workspace-root-lifecycle.js";
import { updateApprovalSurface } from "../permissions/approval-surface-registry.js";
import { HookRunner } from "../hooks/hook-runner.js";
import type { LifecycleHookEvent } from "../hooks/script-hook-types.js";
import {
  estimateRequestInputProjection,
  type RequestInputProjection,
  type RequestInputProjectionInput,
} from "./request-input-projection.js";

import type {
  GenericMessage,
  LLMProvider,
  ToolSchema,
  TokenUsage,
} from "./llm/types.js";
import { toolResultRowsWithId } from "./llm/types.js";
import type { ReadableToolResult } from "../tools/tool-result-chunk.js";
import type { SessionMetadata, SessionToolHelp } from "../memory/session-repository.js";
import type { SessionKind } from "../shared/session-lookup.js";
import type { ActiveRolePrompt } from "../data/role-presets.js";
import type { TurnMemoryUse } from "../prompts/system-prompt-builder.js";
import type { MemoryTurnQuery } from "../memory/memory-manager.js";
import type { ChatInputOrigin } from "../shared/chat-origin.js";

import {
  resolveTurnExtensionPolicy,
  turnExtensionPolicyContext,
} from "../shared/turn-extension-policy.js";
import { execTurnRequested } from "../main/exec-mode.js";
import { turnStartOf } from "./turn/trust-origin.js";
import { offersFileResultRead } from "./turn/file-batch-offer.js";
import { prepareMarkedToolResultsForWire } from "./wire-serialize.js";
import { isToolResultStubContent } from "../shared/tool-result-stub.js";
import { createDlpSafeUuid } from "../shared/dlp-safe-id.js";
import { createStepTracer, type ConversationTracer } from "./telemetry/tracing.js";
import { t } from "../i18n/index.js";
import { resolveContextWindowForRoute } from "../shared/context-budget.js";
import type { SubscriptionChatRuntimeSelection } from "../shared/subscription-runtime.js";
import { compactionModelSelection } from "../shared/compaction-model.js";
import { conversationLlmSettings, conversationModelOverride, llmSettingsForRoute } from "./conversation-route.js";
import type { ModelPick } from "../shared/orchestrator.js";
import type { ChatRouteRef } from "../shared/chat-route.js";
import { generateSuggestedReplies, type SuggestionModelRoute } from "./suggested-replies.js";
import { redactForLLM } from "../audit/dlp-filter.js";
import { resolveSystemSubagentRoute } from "./system-subagent-route.js";
import { buildProvider, generateText, generateTextForRoute, generateTextOnCachedPrefix, providerMatchesActiveChatRuntime, resolveVendorName } from "./turn/provider.js";
import type { GenerateTextOptions } from "./turn/provider.js";
import { fireLifecycleEvent, fireUserPromptSubmit } from "./turn/lifecycle-hooks.js";
import {
  resolveToolScope,
  routinePluginToolScope,
  rebuildToolSchemas,
  shouldDeferToolSchemas,
  filterAllowedPluginIds,
} from "./turn/tool-scope.js";
import { buildToolExposureMetrics, buildProviderRequestDiagnostics } from "./turn/tool-exposure.js";
import { handleCommand, handlePermissionCommand } from "./turn/commands.js";
import {
  newConversation,
  initializeConversation,
  loadSession,
  resetAndResume,
  branchFromCheckpoint,
  saveConversationRoute,
  startRoutineConversation,
  revokeWorkspaceRoot,
  planWorkspaceRootRevocation,
  workspaceRootRemovalAffectsTurn,
  type WorkspaceRootRevocationResult,
  type SessionProjectContext,
} from "./turn/session.js";
import { manualCompact, runPreflightGuard, clearAgedToolResultsAtTurnStart, applyBoundaryToSession, contextBudgetForCurrentRuntime, currentRouteRefusesImageInput, type ManualCompactOptions } from "./turn/compaction.js";
import { withholdToolResultImages } from "./llm/vendor-capabilities.js";
import { GUIDE_MAX_ENTRIES, GUIDE_MAX_CHARS } from "./turn/guidance-limits.js";
import { runTurn } from "./turn/run-turn.js";
import { createLogger } from "../lib/logger.js";
import type { A2AAgentCausalContext } from "./a2a-agent-message-envelope.js";
import type {
  CachedChatRequest,
  CommandReplay,
  TurnCallbacks,
  RunTurnOptions,

  TurnResult,
  ConversationLoopDeps,
  RequestProjectionContext,
  PreflightGuardOptions,
  ToolScope,
  TurnContextRequest,
  ToolExposureMetrics,
  ProviderRequestDiagnostics,
  WorkspaceRootRevocationOptions,
} from "./turn/types.js";
import { knownMetadata, metadataIfReadable } from "../memory/session-metadata-read.js";

const log = createLogger("ave");
export type { TurnCallbacks, TurnResult, ConversationLoopDeps, RunTurnOptions } from "./turn/types.js";

export type { GuidanceDropReason } from "../shared/chat-origin.js";

type GuidanceDropDisposition = "restored" | { readonly displayText: string | undefined };

export interface GuidanceQueueEntry {
  text: string;
  /** Called only after the guidance was appended to the receiver's history. */
  onInjected?: () => void | Promise<void>;
  /** Acknowledge a full restore or supply the display text for the unrestored part of a batch. */
  onDropped?: (reason: GuidanceDropReason) => void | GuidanceDropDisposition | Promise<void>;
  /** DLP-masked sender provenance applied to receiver ApprovalGate reasons after injection. */
  approvalReasonPrefix?: string;
  /** Host-owned hop context for a message-triggered receiver turn. */
  a2aCausalContext?: A2AAgentCausalContext;
  /** The host knows that this child report comes from a helper of this conversation that took in nothing but files. */
  onlyFileReads?: true;
  // Host-owned display provenance is independent of permission provenance and report titles.
  source?: import("./turn/types.js").GuidanceInjectionSource;
  displayText?: string;
  /** Parts a person is known to have typed; kept word for word, no permission reads it. */
  typedText?: readonly string[];
  /** The addresses of this computer in the text that were typed in the composer. */
  typedAddresses?: readonly string[];
  steering?: true;
  /** Set only by queueUserGuidance (the renderer's guide path). Absent means another principal: a plugin, an app, an agent or a child. */
  principal?: "user-keyboard";
}

export interface SessionTransitionLease {
  readonly sessionId: string;
  readonly sessionEpoch: number;
  readonly reason: string;
}
type GuidanceDisposition = Pick<
  GuidanceQueueEntry,
  "onInjected" | "onDropped" | "approvalReasonPrefix" | "a2aCausalContext" | "onlyFileReads" | "source" | "displayText" | "typedText" | "typedAddresses" | "steering"
>;

function providerBuildErrorKind(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? `${error.name}:${code}` : error.name;
}

export class BrokerOwnedSessionCleanupError extends Error {
  constructor(readonly report: NonNullable<Awaited<ReturnType<typeof endShellSession>>>) {
    super("workload-broker:session-cleanup-unproven");
  }
}

export class ConversationLoop {
  private readonly baseDeps: ConversationLoopDeps;
  private readonly turnDeps = new AsyncLocalStorage<ConversationLoopDeps>();

  get deps(): ConversationLoopDeps {
    return this.turnDeps.getStore() ?? this.baseDeps;
  }
  // Cache first-touch ignore verdicts per session to avoid repeated subprocesses.
  readonly gitIgnoreVerdicts = new Map<string, boolean>();
  #conversationRoute: ChatRouteRef | undefined;
  // Chosen while a turn ran; that turn finishes on the route it started with.
  #nextRoute: { route: ChatRouteRef | undefined } | null = null;
  /** This conversation's own model route; undefined follows Settings. Read it through conversationLlmSettings. */
  get conversationRoute(): ChatRouteRef | undefined { return this.#conversationRoute; }
  /** The route the next turn starts on. */
  get nextConversationRoute(): ChatRouteRef | undefined { return this.#nextRoute ? this.#nextRoute.route : this.#conversationRoute; }
  #modelPick: ModelPick | undefined;
  /** Why the conversation runs on its model, when the orchestrator or the person picked it. */
  get modelPick(): ModelPick | undefined { return this.#modelPick; }
  private readonly modelPickListeners = new Set<() => void>();
  readonly history: ConversationHistory;
  readonly toolExecutor: ToolExecutor;

  #provider: LLMProvider | null = null;
  // Bumped by every assignment, so a slower rebuild never overwrites a newer provider.
  #providerGeneration = 0;
  // Null once the latest build settled or an assignment superseded it.
  #providerReady: Promise<void> | null = null;
  private readonly providerReadinessListeners = new Set<() => void>();
  private readonly turnActivationListeners = new Set<() => void>();
  // The latest failed build's error kind (name and code only; a message may carry credential detail).
  #providerBuildError: string | null = null;
  get provider(): LLMProvider | null { return this.#provider; }
  set provider(value: LLMProvider | null) {
    this.#providerGeneration += 1;
    this.#provider = value;
    this.#providerReady = null;
    this.#providerBuildError = null;
  }
  get providerBuildError(): string | null { return this.#providerBuildError; }
  private approvalSessionId = createDlpSafeUuid();
  private sessionEpochValue = 0;
  private suggestedRepliesController: AbortController | undefined;
  /** Read-only: the session identity changes only through `replaceSessionIdentity`. */
  get sessionId(): string {
    return this.approvalSessionId;
  }
  /** Monotonic host generation; increments on every active-session replacement, and only there. */
  get sessionEpoch(): number {
    return this.sessionEpochValue;
  }
  /**
   * The one place a loop's session identity changes, for a main loop or a sub-agent child alike. It moves the approval surface and
   * advances the epoch together, so nothing that is bound to the epoch (a session lease, a branch's auto-continue grant, a pending
   * file-mention read) can outlive a swap.
   */
  replaceSessionIdentity(sessionId: string): void {
    this.cancelSuggestedReplies();
    if (this.manualCompactionAbortController) this.abortCurrentTurn(new Error("session changed"));
    updateApprovalSurface({ kind: "move", previousSessionId: this.approvalSessionId, sessionId });
    this.clearSessionPromptCache();
    this.sessionToolHelp = undefined;
    this.compactToolsSessionId = undefined;
    this.approvalSessionId = sessionId;
    this.deletedSessionId = null;
    this.sessionEpochValue += 1;
    this.#nextRoute = null;
    this.projectWorkRevoked = false;
  }
  sessionKind: SessionKind = "main";
  sessionRoutineId: string | null = null;
  sessionRoutineTitle: string | null = null;
  sessionProjectRoot: string | null = null;
  sessionProjectName: string | null = null;
  sessionProjectIsDefault = false;
  // Fire SessionStart once per session; switching sessions resets the marker.
  sessionStartFiredFor: string | null = null;
  // The session this loop is loading, from the held check until the load ends; other loops count it as held (sessionHeldElsewhere).
  sessionLoadTarget: string | null = null;
  private deletedSessionId: string | null = null;
  sessionSource: "startup" | "resume" | "clear" = "startup";

  tracer: ConversationTracer;
  cumulativeUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  lastRoundProviderInputTokens = 0;
  /** Latest context window a subscription runtime stated, used only for the runtime and model it names. */
  lastReportedSubscriptionContextWindow: {
    readonly provider: SubscriptionChatRuntimeSelection["provider"];
    readonly model: string;
    readonly contextWindow: number;
  } | null = null;
  // Exact latest request projection, including prompt, wire messages, and tool schemas.
  lastRoundInputProjection: RequestInputProjection | null = null;
  // Context fill uses final projected input; in-flight provider input is only a calibration anchor.
  lastContextInputTokens = 0;
  /** Local full-request projection corresponding to `lastContextInputTokens`; 0 when another model may have counted. */
  lastContextInputProjectionTokens = 0;
  currentAbortController: AbortController | null = null;
  manualCompactionAbortController: AbortController | null = null;
  private projectWorkRevoked = false;
  activeTurnJournal: import("./turn/turn-journal.js").TurnJournal | null = null;

  lastTurnScope: Set<string> | null = null;
  /** This conversation holds the tools of extensions and servers back; see shouldDeferToolSchemas. */
  extensionToolsHeldBack = false;
  // A retained command keeps its own descriptions. A different session never inherits the option.
  compactToolsSessionId?: string;
  sessionToolHelp?: SessionToolHelp;

  sessionPluginExpansions = 0;
  // Session-only activations may expose allowlisted disabled plugins without persisting enabled state.
  // Clear them on reset; main chat cannot activate disabled plugins.
  sessionActivatedPluginIds = new Set<string>();
  sessionAdditionalDirectories: string[] = [];
  /** For which work a card granted those folders. */
  private sessionFolderGrants: SessionFolderGrant[] = [];

  turnAdditionalDirectories: string[] = [];

  isCompacting: boolean = false;

  compactNum: number = 0;
  /** The request size the next turn-boundary tool-result clear waits for (see clearAgedToolResults). */
  toolResultClearArmedAbove = 0;
  /** After an automatic summary that was cut off with nothing to keep, or lacked its sections: the summarizer, and the request size to try it again at. */
  unusableSummary: { summarizer: string; armedAbove: number } | undefined;
  /** After an automatic shortening: the route, and the estimate the next one waits for. */
  compactionHold: { identity: string; armedAbove: number } | undefined;
  /** The last chat request the provider reported serving or writing from its prompt cache (see CachedChatRequest). Set
   * through rememberCachedChatRequest, which lets it go once the cache it proves has lapsed. */
  lastCachedChatRequest: CachedChatRequest | undefined;
  lastCompactionTurn: import("./turn/compaction.js").PreviousCompactionTurn | undefined;
  private cachedChatRequestExpiry: ReturnType<typeof setTimeout> | undefined;
  private promptCacheRetired = false;
  /** Until when a cached conversation prefix is known to stay readable: the latest send time plus older-message-breakpoint
   * lifetime among the requests the provider reported prompt-cache use for. Kept as the latest such end, so a request
   * sent without the one-hour lifetime cannot shorten what an earlier one wrote. */
  promptCacheWarmUntil: number | undefined;
  /** SHA-256 of the system prompt and tool definitions the last chat request of this conversation was sent with; read back from history
   * (MessageMeta.systemPromptSha256) on resume. One that differs (AGENTS.md, locale, tool
   * scope, a tool loaded by a search) changes the prefix every replayed thinking block is bound to. */
  lastSentSystemPromptSha256: string | undefined;
  /** The route and reasoning control the last chat request was sent with (see claudeThinkingIsAdaptive). */
  lastRequestReasoning: { identity: string; kind: import("./llm/reasoning-plan.js").ReasoningPlan["kind"] | undefined } | undefined;
  /** Prompt-cache use the provider reported for the last cached-prefix summary request. */
  lastCompactionPrefixUsage: { cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number } | undefined;

  contextErrorPending: boolean = false;

  contextErrorRecoveryCount: number = 0;

  recoveryExhausted: boolean = false;
  // Try TPM recovery once per error series; re-arm only after a clean turn.
  rateLimitRecoveryAttempted: boolean = false;
  // Drain bounded guidance at round boundaries without aborting the active model or tool call.
  guidanceQueue: GuidanceQueueEntry[] = [];
  /** Set only for a terminal pane. The provider must not finish a turn with a pending command-bound correction. */
  terminalInputBarrier?: (turnId: string, signal?: AbortSignal) => Promise<void> | undefined;

  // Turn settlement is the mailbox wake seam after unreachable guidance has been dropped.
  private readonly turnSettledListeners = new Set<(sessionId: string) => void>();
  private activeSessionTransition: SessionTransitionLease | null = null;
  private readonly sessionTransitionSettledListeners = new Set<() => void>();

  constructor(deps: ConversationLoopDeps) {
    this.tracer = createStepTracer(this.sessionId, deps.tracer);
    this.baseDeps = deps;
    this.history = new ConversationHistory();
    this.toolExecutor = new ToolExecutor(
      deps.toolRegistry,
      deps.hookRunner ?? new HookRunner(),
      deps.permissionManager,
      deps.bashAstValidator,
      deps.approvalGate,
      deps.scriptHookManager,
      isActiveSandboxFilesystemContainedForPluginEffects,
      // Resolve the shared workspace authority lazily so all loop instances see current directory grants.
      getWorkspaceRootLifecycle,
      deps.pluginOperationGrants,
      () => deps.pluginRuntime?.getGenerationAccess?.(),
      deps.pluginOperationIdentityProvider,
    );
    this.toolExecutor.setSkillAdmissionCheck((sessionId, toolName, input) =>
      deps.skillOverlay?.checkAdmission?.(sessionId, toolName, input, this.history.getMessages().flatMap((message) =>
        message.role === "tool_result" && message.toolName === "skill_load" && !message.isError ? [message.content] : [])));
    // Credentials decrypt asynchronously; `whenProviderReady` settles this first build.
    void this.refreshProvider().catch(() => undefined);
    registerWorkspaceDirectorySource(this);
    // Hosts bind a trusted surface before starting an interactive run. A run
    // created without one has no surface for manual approval.
    updateApprovalSurface({ kind: "attach", sessionId: this.sessionId, surface: null });
  }

  get permissionManager(): import("../permissions/permission-manager.js").PermissionManager | undefined {
    return this.deps.permissionManager;
  }

  onPluginDisabled(pluginId: string): void {
    this.lastTurnScope?.delete(pluginId);
  }

  abortCurrentTurn(reason: Error = new Error("user cancelled turn")): void {
    this.cancelSuggestedReplies();
    this.currentAbortController?.abort(reason);
    this.manualCompactionAbortController?.abort(reason);
  }

  cancelSuggestedReplies(): void {
    this.suggestedRepliesController?.abort();
    this.suggestedRepliesController = undefined;
  }

  requestSuggestedReplies(
    servingRoute: SuggestionModelRoute,
    userMessage: string,
    answer: string,
    publish: (reply: string) => void,
    options: { turnSignal?: AbortSignal; afterCompletion?: (callback: () => void) => void },
  ): void {
    const settings = this.deps.settingsService;
    const { turnSignal, afterCompletion } = options;
    const isEnabled = () => settings.get("features")?.suggestedRepliesEnabled !== false
      && settings.getSaved("features")?.suggestedRepliesEnabled !== false;
    if (this.sessionKind !== "main" || this.activeSessionTransition || turnSignal?.aborted
      || !isEnabled()) return;
    this.cancelSuggestedReplies();
    const controller = new AbortController();
    this.suggestedRepliesController = controller;
    const signal = turnSignal ? AbortSignal.any([controller.signal, turnSignal]) : controller.signal;
    const unsubscribe = settings.onChanged("features", () => {
      if (settings.getSaved("features")?.suggestedRepliesEnabled === false) controller.abort();
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
    const request = () => {
      void this.publishSuggestedReply(servingRoute, userMessage, answer, publish, controller, signal, isEnabled)
        .finally(() => {
          signal.removeEventListener("abort", unsubscribe);
          unsubscribe();
        });
    };
    if (afterCompletion) afterCompletion(request);
    else request();
  }

  private async publishSuggestedReply(
    servingRoute: SuggestionModelRoute,
    userMessage: string,
    answer: string,
    publish: (reply: string) => void,
    controller: AbortController,
    signal: AbortSignal,
    isEnabled: () => boolean,
  ): Promise<void> {
    const settings = this.deps.settingsService;
    try {
      if (signal.aborted || !isEnabled()) return;
      let route = servingRoute;
      const llm = settings.get("llm");
      const presets = settings.get("marketplace")?.installedProviderPresets;
      const selection = compactionModelSelection(llm, presets);
      if (selection.unavailableLabel) return;
      if (selection.model) {
        const resolved = await resolveSystemSubagentRoute(this.deps, selection.model);
        const { catalogModel } = resolveContextWindowForRoute(resolved.llmSettings, presets, resolved.model);
        route = { provider: resolved.provider, model: resolved.model, catalogModel, llm: resolved.llmSettings };
      }
      if (signal.aborted || !isEnabled()) return;
      const redact = settings.get("privacy")?.piiRedactEnabled === true;
      const suggestions = await generateSuggestedReplies(
        route, llm.pricingOverrides,
        redact ? redactForLLM(userMessage).redacted : userMessage,
        redact ? redactForLLM(answer).redacted : answer,
        signal, isEnabled,
      );
      const reply = suggestions[0];
      if (reply !== undefined && !signal.aborted && isEnabled()) publish(reply);
    } catch {
      // Route resolution or publication cannot affect the settled answer.
    } finally {
      if (this.suggestedRepliesController === controller) this.suggestedRepliesController = undefined;
    }
  }

  /** Cancel admitted and running work, and fence later submissions until an explicit session transition. */
  revokeProjectWork(): void {
    this.projectWorkRevoked = true;
    this.abortCurrentTurn(new Error("workspace-removal"));
  }

  /** Queue non-interrupting guidance only while a turn is active; reject overflow atomically.
   * Callers must surface rejection so the renderer retains unsent text. Its rows count as another principal's (an app or plugin message). */
  queueGuidance(text: string): "queued" | "no-active-turn" | "queue-full" | "too-long" | "empty" | "session-transition" {
    return this.enqueueGuidance(text);
  }

  /** Queue guidance the user typed in the composer while the turn runs; the only producer whose rows count as the user's own words. */
  queueUserGuidance(text: string, disposition: GuidanceDisposition = {}): "queued" | "no-active-turn" | "queue-full" | "too-long" | "empty" | "session-transition" {
    return this.enqueueGuidance(text, disposition, "user-keyboard");
  }

  /** Acknowledge durable guidance only after injection, never after enqueue alone. */
  queueGuidanceWithDisposition(
    text: string,
    disposition: GuidanceDisposition,
  ): "queued" | "no-active-turn" | "queue-full" | "too-long" | "empty" | "session-transition" {
    return this.enqueueGuidance(text, disposition);
  }

  private enqueueGuidance(
    text: string,
    disposition: GuidanceDisposition = {},
    principal?: "user-keyboard",
  ): "queued" | "no-active-turn" | "queue-full" | "too-long" | "empty" | "session-transition" {
    if (this.activeSessionTransition !== null) return "session-transition";
    const trimmed = text.trim();
    if (trimmed.length === 0) return "empty";
    if (trimmed.length > GUIDE_MAX_CHARS) return "too-long";
    if (this.currentAbortController === null) return "no-active-turn";
    if (this.guidanceQueue.length >= GUIDE_MAX_ENTRIES) return "queue-full";
    this.guidanceQueue.push({ text: trimmed, ...disposition, ...(principal ? { principal } : {}) });
    return "queued";
  }

  /** Detach the queue before callbacks so overlapping cleanup cannot deliver duplicate dispositions. */
  async dropPendingGuidance(
    reason: GuidanceDropReason,
    callbacks?: Pick<TurnCallbacks, "onGuidanceDropped">,
  ): Promise<void> {
    if (this.guidanceQueue.length === 0) return;

    const dropped = this.guidanceQueue;
    this.guidanceQueue = [];
    await this.reportGuidanceDrops(dropped, reason, callbacks);
  }

  async reportGuidanceDrops(
    dropped: readonly GuidanceQueueEntry[],
    reason: GuidanceDropReason,
    callbacks?: Pick<TurnCallbacks, "onGuidanceDropped">,
  ): Promise<void> {
    const dispositions = await Promise.allSettled(
      dropped.map((entry) => Promise.resolve().then(() => entry.onDropped?.(reason))),
    );
    const text = dropped.flatMap((entry, index) => {
      const disposition = dispositions[index];
      const outcome = disposition?.status === "fulfilled" ? disposition.value : undefined;
      if (outcome === "restored") return [];
      if (outcome && typeof outcome === "object" && "displayText" in outcome) {
        return outcome.displayText ? [outcome.displayText] : [];
      }
      return [entry.displayText ?? entry.text];
    }).join("\n\n");
    if (!text) return;
    try {
      callbacks?.onGuidanceDropped?.(text, reason);
    } catch {
      // Renderer notification failure must never mask the turn's real result.
    }
  }

  /** Whether history holds the host-injected row with this id: committed, or kept by a failed turn that sent it. */
  holdsHostInjection(hostInjectionId: string): boolean {
    return this.history.getMessages().some((message) => message.meta?.hostInjectionId === hostInjectionId);
  }

  hasActiveTurn(): boolean {
    return this.currentAbortController !== null;
  }

  onTurnSettled(listener: (sessionId: string) => void): () => void {
    this.turnSettledListeners.add(listener);
    return () => {
      this.turnSettledListeners.delete(listener);
    };
  }

  /** Notify after controller release and guidance dispositions; isolate listener failures. */
  emitTurnSettled(sessionId: string): void {
    // The next turn awaits this rebuild and reports a failure.
    if (this.#nextRoute && !this.hasActiveTurn()) void this.#applyConversationRoute(this.#nextRoute.route).catch(() => undefined);
    for (const listener of this.turnSettledListeners) {
      try {
        listener(sessionId);
      } catch {
      }
    }
  }

  refreshProvider(): Promise<void> {
    this.lastReportedSubscriptionContextWindow = null;
    this.lastContextInputProjectionTokens = 0;
    // A turn already running keeps the current provider until the build settles; turns starting now wait for it.
    const generation = ++this.#providerGeneration;
    const ready = buildProvider(this.deps, { route: this.#conversationRoute }).then((provider) => {
      if (generation !== this.#providerGeneration) return;
      this.#provider = provider;
      this.#providerBuildError = null;
    }, (error: unknown) => {
      // Clear on failure so a failed subscription activation cannot leave the previous transport usable.
      if (generation === this.#providerGeneration) {
        this.#provider = null;
        this.#providerBuildError = providerBuildErrorKind(error);
      }
      throw error;
    }).finally(() => {
      if (generation === this.#providerGeneration) {
        this.#providerReady = null;
        this.notifyProviderReadiness();
      }
    });
    this.#providerReady = ready.catch(() => undefined);
    this.notifyProviderReadiness();
    return ready;
  }

  onTurnActivated(listener: () => void): () => void {
    this.turnActivationListeners.add(listener);
    return () => { this.turnActivationListeners.delete(listener); };
  }

  notifyTurnActivated(): void {
    for (const listener of [...this.turnActivationListeners]) {
      try { listener(); } catch { /* Turn activation is independent of queue observers. */ }
    }
  }

  onProviderReadinessChanged(listener: () => void): () => void {
    this.providerReadinessListeners.add(listener);
    return () => { this.providerReadinessListeners.delete(listener); };
  }

  private notifyProviderReadiness(): void {
    for (const listener of [...this.providerReadinessListeners]) {
      try { listener(); } catch { /* Provider state is independent of queue observers. */ }
    }
  }

  /** True while a provider build is in flight; callers skip the await otherwise so turn timing stays synchronous. */
  get providerPending(): boolean {
    return this.#providerReady !== null;
  }

  /** Settles once the latest provider rebuild has finished (successfully or not), including rebuilds started while waiting. */
  async whenProviderReady(): Promise<void> {
    while (this.#providerReady) await this.#providerReady;
  }

  hasProvider(): boolean {
    return this.provider !== null;
  }

  /** Move this conversation to its own model route and keep it with the session; undefined follows Settings again. It takes
   * effect at the next turn boundary, on the history as it stands. This is the person's choice: nothing moves the
   * conversation on its own afterwards. */
  setConversationRoute(route: ChatRouteRef | undefined): Promise<void> {
    return this.applyModelPick({ ...this.#modelPick, pinned: true }, { route });
  }

  /** The person gives the choice back: an empty chat is judged with its first message, any other returns to what was decided for it.
   * Nothing is judged again. */
  resumeModelPick(): Promise<void> {
    const { pinned: _pinned, ...decided } = this.#modelPick ?? {};
    const onEasy = decided.first?.reason === "easy" && (!decided.raised || decided.raised.held !== undefined);
    const route = onEasy ? this.deps.settingsService.get("orchestrator")?.easy : undefined;
    return this.applyModelPick(decided.first ? decided : undefined, { route });
  }

  /** Record a pick and, with `move`, change the route in the same write. A `provider` built for that route takes effect at once,
   * which only a turn that has not read its model yet may ask for; without one the next turn boundary applies it. */
  async applyModelPick(pick: ModelPick | undefined, move?: { route: ChatRouteRef | undefined; provider?: LLMProvider }): Promise<void> {
    const { sessionId } = this;
    const previous = this.#modelPick;
    // Taken before the write, so an answer still under way sees that it was overtaken.
    this.#modelPick = pick;
    try {
      await saveConversationRoute(this, move ? move.route : this.nextConversationRoute, pick);
    } catch (error) {
      if (this.#modelPick === pick) this.#modelPick = previous;
      throw error;
    }
    if (this.sessionId !== sessionId || this.#modelPick !== pick) return;
    if (move?.provider) {
      this.#nextRoute = null;
      this.#conversationRoute = move.route;
      this.lastReportedSubscriptionContextWindow = null;
      this.lastContextInputProjectionTokens = 0;
      this.provider = move.provider;
      this.notifyProviderReadiness();
    } else if (move && this.hasActiveTurn()) this.#nextRoute = { route: move.route };
    this.#notifyModelPick();
    if (move && !move.provider && !this.hasActiveTurn()) await this.#applyConversationRoute(move.route);
  }

  /** The provider of a route, or null when a turn could not run on it now. Changes nothing. */
  async usableProvider(route: ChatRouteRef | undefined): Promise<LLMProvider | null> {
    const llm = llmSettingsForRoute(this.deps.settingsService, route);
    if (llm.activeChatRuntime?.kind === "subscription"
      && await this.deps.isSubscriptionConnected?.(llm.activeChatRuntime.provider) === false) return null;
    const provider = await buildProvider(this.deps, { route }).catch(() => null);
    return providerMatchesActiveChatRuntime(provider, llm) ? provider : null;
  }

  get subAgentsOnHard(): boolean {
    const metadata = metadataIfReadable(this.deps.memoryManager.sessions.readSessionMetadataStrict(this.sessionId));
    return metadata?.subAgentsOnHard === true;
  }

  /** Whether the next sub-agents of this conversation get their model by their task. Those that run keep theirs. */
  async pickSubAgentModels(byTask: boolean): Promise<void> {
    const { sessions } = this.deps.memoryManager;
    const { sessionId, sessionKind, sessionToolHelp } = this;
    await sessions.updateSessionMetadata(sessionId, (current) => ({
      ...(current ?? { sessionKind }),
      ...(!current?.toolHelp && sessionToolHelp ? { toolHelp: sessionToolHelp } : {}),
      subAgentsOnHard: byTask ? undefined : true,
    }));
    this.#notifyModelPick();
  }

  onModelPickChanged(listener: () => void): () => void {
    this.modelPickListeners.add(listener);
    return () => { this.modelPickListeners.delete(listener); };
  }

  #notifyModelPick(): void {
    for (const listener of [...this.modelPickListeners]) {
      try { listener(); } catch { /* A window that cannot be told does not change the conversation. */ }
    }
  }

  /** Take over the route of the session this loop moves to, and why it was picked. */
  restoreConversationRoute(route: ChatRouteRef | undefined, pick?: ModelPick): Promise<void> {
    this.#modelPick = pick;
    return isDeepStrictEqual(route, this.#conversationRoute) ? Promise.resolve() : this.#applyConversationRoute(route);
  }

  #applyConversationRoute(route: ChatRouteRef | undefined): Promise<void> {
    this.#nextRoute = null;
    this.#conversationRoute = route;
    return this.refreshProvider();
  }

  async generateText(
    prompt: string,
    systemPrompt = t("be_conversationLoop.generateTextSystemPrompt"),
    abortSignal?: AbortSignal,
    options?: GenerateTextOptions,
  ): Promise<string> {
    if (this.providerPending) await this.whenProviderReady();
    // Work outside the conversation (extensions, summaries, memory) follows Settings, never the conversation's own route.
    const provider = this.#conversationRoute ? await buildProvider(this.deps) : this.provider;
    return generateText(provider, this.deps.settingsService, prompt, systemPrompt, abortSignal, options);
  }

  /** Resolve a hidden one-shot system instance without registering a conversation or agent. */
  async generateCompactionText(
    prompt: string,
    systemPrompt?: string,
    abortSignal?: AbortSignal,
    outputTokenLimit?: number,
    rejectCutOff?: boolean,
    singleTry?: true,
  ): Promise<string> {
    const llm = conversationLlmSettings(this);
    const { installedProviderPresets } = this.deps.settingsService.get("marketplace");
    const selection = compactionModelSelection(llm, installedProviderPresets);
    const options = {
      strictLength: true,
      ...(singleTry ? { singleTry } : {}),
      installedProviderPresets,
      functionId: MODEL_CALL_FUNCTION_IDS.compaction,
      ...(outputTokenLimit === undefined ? {} : { outputTokenLimit }),
      ...(rejectCutOff ? { rejectCutOff } : {}),
    };
    if (selection.unavailableLabel) {
      throw new Error(`Compaction model unavailable: ${selection.unavailableLabel}`);
    }
    if (!selection.model) {
      const modelOverride = conversationModelOverride(this);
      const provider = await buildProvider({ ...this.deps, modelOverride }, {
        route: this.#conversationRoute, ...(singleTry ? { fallbackEnabled: false } : {}),
      });
      return generateTextForRoute(provider, llm, prompt, systemPrompt, abortSignal, {
        ...options, modelOverride,
      });
    }
    const route = await resolveSystemSubagentRoute(this.deps, selection.model);
    return generateTextForRoute(route.provider, route.llmSettings, prompt, systemPrompt, abortSignal, options);
  }

  private clearSessionPromptCache(): void {
    this.rememberCachedChatRequest(undefined);
    this.lastCompactionTurn = undefined;
    this.promptCacheWarmUntil = undefined;
  }

  /** Only for a discarded loop. A provider response can still arrive after a pane aborts its turn. */
  retirePromptCache(): void {
    this.promptCacheRetired = true;
    this.clearSessionPromptCache();
  }

  /** Keep the request for compaction's cached prefix only while the cache it proves can still be read: it holds the
   * whole wire request, images included, so it is dropped when the cache lifetime ends or the request stops counting. */
  rememberCachedChatRequest(request: CachedChatRequest | undefined): void {
    if (request && (this.promptCacheRetired || this.holdsDeletedSession())) return;
    if (this.cachedChatRequestExpiry !== undefined) clearTimeout(this.cachedChatRequestExpiry);
    this.cachedChatRequestExpiry = undefined;
    this.lastCachedChatRequest = request;
    if (request === undefined) return;
    const expiry = setTimeout(() => {
      if (this.lastCachedChatRequest === request) this.lastCachedChatRequest = undefined;
      this.cachedChatRequestExpiry = undefined;
    }, promptCacheLifetimeMs(request.writtenCacheTtl));
    expiry.unref?.();
    this.cachedChatRequestExpiry = expiry;
  }

  /** Compaction's summary request sent after the last chat request as its cached prefix (see compactionCachedPrefix). The
   * reviewer's own instructions open the appended message, since the system prompt is the cached chat one. */
  async generateCompactionTextOnCachedPrefix(
    request: CachedChatRequest,
    prompt: string,
    systemPrompt?: string,
    abortSignal?: AbortSignal,
    outputTokenLimit?: number,
    rejectCutOff?: boolean,
  ): Promise<string> {
    const userText = systemPrompt === undefined || systemPrompt.trim() === "" ? prompt : `${systemPrompt}\n\n${prompt}`;
    return generateTextOnCachedPrefix(
      request.provider, conversationLlmSettings(this), compactionPrefixParams(request.params),
      userText, abortSignal, outputTokenLimit,
      (usage) => {
        // A replay that reads nothing from the cache paid for the whole prefix: make that visible.
        const cacheReadTokens = usage?.cacheReadTokens ?? 0;
        const cacheWriteTokens = usage?.cacheWriteTokens ?? 0;
        this.lastCompactionPrefixUsage = { cacheReadTokens, cacheWriteTokens, inputTokens: usage?.inputTokens ?? 0 };
        this.tracer.step("COMPACTION_CACHED_PREFIX", { ...this.lastCompactionPrefixUsage, cold: cacheReadTokens === 0 });
        if (cacheReadTokens === 0) log.warn(`compaction: cached-prefix summary read nothing from the prompt cache (write=${cacheWriteTokens})`);
      },
      rejectCutOff,
    );
  }

  getVendor(): string {
    return resolveVendorName(this.provider);
  }

  /** The system prompt for a turn. Every section is resident for the conversation (apart from the tool scope, which the tools
   * array follows too), so two turns build the same bytes; what changes between turns goes in turnContextItems. */
  buildSystemPromptForScope(
    scope: ToolScope,
    appContextSessionId = this.sessionId,
  ): string {
    this.deps.systemPromptBuilder.setToolScope?.(scope);
    this.deps.systemPromptBuilder.setActiveSessionId?.(appContextSessionId);
    try {
      return this.deps.systemPromptBuilder.build();
    } finally {
      this.deps.systemPromptBuilder.setActiveSessionId?.(null);
    }
  }

  projectProviderRequestInput(input: Omit<RequestInputProjectionInput, "imageTokenRoute">): RequestInputProjection {
    // Host parts are part of what is sent; projection is idempotent, so already-projected rows pass unchanged.
    const projected = projectHostParts(input.messages);
    // Count tool-result images as the marker the transport sends on a route that cannot take them.
    const visible = currentRouteRefusesImageInput(this) ? withholdToolResultImages(projected) : projected;
    // The journal counts one receipt per operation. Preflight counts the model's single envelope.
    const grouped = visible.some(row => row.role === "assistant" && row.toolCalls?.some(call => call.fileBatch));
    const batchRead = grouped && offersFileResultRead(input.toolSchemas);
    const messages = grouped ? prepareMarkedToolResultsForWire(visible, batchRead, batchRead) : visible;
    // Images count on the tier of the model this runtime sends to.
    const { imageTokenRoute } = contextBudgetForCurrentRuntime(this);
    return estimateRequestInputProjection({ ...input, messages, imageTokenRoute }, this.provider ?? undefined);
  }

  /** Async preparation for this turn's memory selection (the query vector when embeddings are on), once per turn. */
  async prepareMemoryQuery(memoryQuery: MemoryTurnQuery, signal: AbortSignal): Promise<void> {
    await this.deps.systemPromptBuilder.prepareMemoryQuery?.(memoryQuery, signal);
  }

  /** The turn-context items for this conversation, rendered for the scope, role preset and session the turn sends with;
   * the turn writes the ones that changed into history (see host-parts). */
  turnContextItems(view: TurnContextRequest, memoryQuery: MemoryTurnQuery | undefined, originSource: string | null, memoryUse?: TurnMemoryUse): TurnContextItem[] {
    const items = this.deps.systemPromptBuilder.turnContextItems?.({
      toolScope: view.scope,
      sessionId: view.sessionId,
      rolePrompt: view.rolePrompt ?? null,
    }, memoryQuery, originSource, memoryUse) ?? [];
    if (this.permissionManager?.conversationShellRoute(this.sessionId, view.remoteControllerAuthority) !== "host") return items;
    return [...items, { key: "hostShell", origin: "host", text: t("shellExecution.conversationHostContext") }];
  }

  /** The turn-context block this turn would write, measured against the copies still in history. */
  pendingTurnContext(view: TurnContextRequest, memoryQuery: MemoryTurnQuery | undefined, originSource: string | null): string | undefined {
    return renderTurnContext(this.turnContextItems(view, memoryQuery, originSource), turnContextBaseline(hostContextBaseline(this.history.getMessages()))).text;
  }

  /** The rows a request carries. `hostParts: false` leaves out host text, for the compaction summary's input. */
  buildProviderMessages(
    history: GenericMessage[],
    sessionId = this.sessionId,
    { hostParts = true, turnContext }: { hostParts?: boolean; turnContext?: string } = {},
  ): GenericMessage[] {
    // A continuation can append a prefill, so both paths must own the request array.
    const rows = projectWithheldImages(hostParts ? projectHostParts(history, turnContext) : [...history]);
    if (this.deps.disableSessionPersistence || sessionId !== this.sessionId) return rows;
    const records = this.deps.memoryManager.sessions.listScheduleRunRecords?.(sessionId) ?? [];
    return records.length === 0 ? rows : projectScheduleRunHistory(rows, records);
  }

  estimateCurrentRequestProjection(params: {
    systemPrompt: string;
    toolSchemas: ToolSchema[];
    turnContext?: string;
    history?: GenericMessage[];
  }): RequestInputProjection {
    const history = params.history ?? this.history.getMessages();
    return this.projectProviderRequestInput({
      systemPrompt: params.systemPrompt,
      messages: this.buildProviderMessages(history, this.sessionId, { turnContext: params.turnContext }),
      toolSchemas: params.toolSchemas,
    });
  }

  createRequestProjectionContext(
    scope: ToolScope,
    originSource: string | null,
    rolePrompt: ActiveRolePrompt | undefined,
    toolSchemas: ToolSchema[],
    appContextSessionId = this.sessionId,
    memoryQuery?: MemoryTurnQuery,
  ): RequestProjectionContext {
    const buildSystemPrompt = () => this.buildSystemPromptForScope(scope, appContextSessionId);
    const turnContext = this.pendingTurnContext({ scope, rolePrompt, sessionId: appContextSessionId }, memoryQuery, originSource);
    return {
      systemPrompt: buildSystemPrompt(),
      toolSchemas,
      estimateCurrent: (history) => this.estimateCurrentRequestProjection({
        history,
        systemPrompt: buildSystemPrompt(),
        toolSchemas,
        ...(turnContext ? { turnContext } : {}),
      }),
    };
  }

  shouldAutoCompactForRateLimit(stream: {
    classification: string;
    providerError: {
      providerType?: string;
      providerCode?: string;
      rateLimit?: { kind: "tokens-per-minute" | "requests-per-minute" | "unknown" };
    };
  }): boolean {
    const providerCode = stream.providerError.providerCode;
    const providerType = stream.providerError.providerType;
    const rateLimitKind = stream.providerError.rateLimit?.kind;
    return (
      stream.classification === "rate-limit" &&
      providerCode === "rate_limit_exceeded" &&
      (providerType === "tokens" || rateLimitKind === "tokens-per-minute")
    );
  }

  rateLimitCompactMessage(stream: {
    providerError: {
      rateLimit?: { retryAfterSeconds?: number };
    };
  }): string {
    const retryAfter = stream.providerError.rateLimit?.retryAfterSeconds;
    const waitText = retryAfter !== undefined && Number.isFinite(retryAfter)
      ? t("be_conversationLoop.rateLimitWaitKnown", { seconds: Math.ceil(retryAfter) })
      : t("be_conversationLoop.rateLimitWaitUnknown");
    return t("be_conversationLoop.rateLimitCompactMessage", { waitText });
  }

  beginSessionTransition(reason: string): SessionTransitionLease {
    if (this.activeSessionTransition !== null) {
      throw new Error("conversation-loop:session-transition-in-progress");
    }
    this.cancelSuggestedReplies();
    if (this.manualCompactionAbortController) this.abortCurrentTurn(new Error("session transition started"));
    const lease = Object.freeze({
      sessionId: this.sessionId,
      sessionEpoch: this.sessionEpoch,
      reason,
    });
    this.activeSessionTransition = lease;
    return lease;
  }

  assertSessionTransitionLease(lease: SessionTransitionLease): void {
    if (this.activeSessionTransition !== lease) {
      throw new Error("conversation-loop:invalid-session-transition-lease");
    }
    if (this.sessionId !== lease.sessionId || this.sessionEpoch !== lease.sessionEpoch) {
      throw new Error("conversation-loop:session-generation-changed");
    }
  }

  async runSessionTransition<T>(
    reason: string,
    operation: (lease: SessionTransitionLease) => Promise<T> | T,
  ): Promise<T> {
    const lease = this.beginSessionTransition(reason);
    try {
      return await operation(lease);
    } finally {
      if (this.activeSessionTransition === lease) this.activeSessionTransition = null;
      for (const listener of [...this.sessionTransitionSettledListeners]) listener();
    }
  }

  isSessionTransitioning(): boolean {
    return this.activeSessionTransition !== null;
  }

  onSessionTransitionSettled(listener: () => void): () => void {
    this.sessionTransitionSettledListeners.add(listener);
    return () => this.sessionTransitionSettledListeners.delete(listener);
  }

  newConversation(
    kind: SessionKind = "main",
    project?: SessionProjectContext,
    lease?: SessionTransitionLease,
  ): Promise<void> {
    const targetProject = project ?? (kind === "main" ? this.deps.getDefaultProject?.() : undefined);
    if (lease !== undefined) return newConversation(this, kind, targetProject, lease);
    return this.runSessionTransition(
      "new-conversation",
      (ownedLease) => newConversation(this, kind, targetProject, ownedLease),
    );
  }

  initializeConversation(kind: SessionKind = "main", project?: SessionProjectContext): void {
    initializeConversation(this, kind, project ?? (kind === "main" ? this.deps.getDefaultProject?.() : undefined));
  }

  revokeWorkspaceRoot(
    root: string,
    options?: WorkspaceRootRevocationOptions,
  ): WorkspaceRootRevocationResult {
    return revokeWorkspaceRoot(this, root, options);
  }

  /** Judge a revocation now and return the change, applied by calling it. */
  planWorkspaceRootRevocation(
    root: string,
    options?: WorkspaceRootRevocationOptions,
  ): () => WorkspaceRootRevocationResult {
    return planWorkspaceRootRevocation(this, root, options);
  }

  /** Whether removing `root` now would stop a running turn here: the removal preview's count, by the removal's own test. */
  wouldWorkspaceRootRemovalAbortTurn(root: string, _options?: WorkspaceRootRevocationOptions): boolean {
    return workspaceRootRemovalAffectsTurn(this, root);
  }

  /** The removal preview's question to every live-scope owner: this loop's running turn, if removal would stop it. */
  countTurnsAbortedByWorkspaceRootRemoval(root: string, options?: WorkspaceRootRevocationOptions): number {
    return this.wouldWorkspaceRootRemovalAbortTurn(root, options) ? 1 : 0;
  }

  /** A folder that left the session list takes its grants with it. */
  getSessionFolderGrants(): readonly SessionFolderGrant[] {
    return this.sessionFolderGrants.filter(({ directory }) => this.sessionAdditionalDirectories.includes(directory));
  }

  /** The answers given in the conversation open now, with those of the conversation this helper works for. */
  conversationAnswers(): ConversationAnswers {
    const { sessionId } = this;
    const { helpedConversation } = this.deps;
    const whileOpen = <T>(read: () => readonly T[]): readonly T[] => this.sessionId === sessionId ? read() : [];
    return {
      sessionIds: () => whileOpen(() => [sessionId, ...(helpedConversation?.sessionIds() ?? [])]),
      folders: () => whileOpen(() => [...this.getSessionFolderGrants(), ...(helpedConversation?.folders() ?? [])]),
      directories: () => whileOpen(() => [...this.sessionAdditionalDirectories, ...(helpedConversation?.directories() ?? [])]),
      allowFolder: (directory, work) => helpedConversation?.sessionIds().length
        ? helpedConversation.allowFolder(directory, work) : this.addSessionAdditionalDirectory(directory, work),
    };
  }

  addSessionAdditionalDirectory(path: string, work?: string): void {
    this.sessionFolderGrants = [...this.getSessionFolderGrants(), ...(work === undefined ? [] : [{ directory: path, work }])];
    if (!this.sessionAdditionalDirectories.includes(path)) {
      this.sessionAdditionalDirectories.push(path);
      // Every session-list mutation must notify permission views in other windows.
      this.deps.broadcastPermissionConfigChanged?.();
    }
  }

  addTurnAdditionalDirectory(path: string): void {
    if (!this.turnAdditionalDirectories.includes(path)) {
      this.turnAdditionalDirectories.push(path);
    }
  }

  getTurnAdditionalDirectories(): readonly string[] {
    return [
      // Grants surviving new chats belong in baseAllowedDirectories, not reassigned session directories.
      ...baseAllowedDirectories(),
      ...(this.deps.getAdditionalDirectories?.() ?? this.deps.additionalDirectories ?? []),
      ...this.sessionAdditionalDirectories,
      ...(this.deps.helpedConversation?.directories() ?? []),
      ...this.turnAdditionalDirectories,
    ];
  }

  getHistory(): ConversationHistory {
    return this.history;
  }

  /** The held conversation was deleted: drop its transcript so leaving it writes nothing back, and refuse turns until it leaves. */
  discardDeletedSession(sessionId: string): void {
    if (this.sessionId !== sessionId) return;
    this.clearSessionPromptCache();
    this.history.clearSessionHistory();
    this.deletedSessionId = sessionId;
  }

  /** True while the loop is still on a conversation that was deleted; a turn now would write it back. */
  holdsDeletedSession(): boolean {
    return typeof this.deletedSessionId === "string" && this.deletedSessionId === this.sessionId;
  }

  /** Clear runtime session activations when discarding a loop without a session reset. */
  cleanupSession(lease?: SessionTransitionLease): Promise<void> {
    const cleanup = async (ownedLease: SessionTransitionLease): Promise<void> => {
      this.assertSessionTransitionLease(ownedLease);
      this.retirePromptCache();
      disposeSessionFileReads(ownedLease.sessionId);
      let report: Awaited<ReturnType<typeof endShellSession>>;
      try {
        report = await endShellSession(ownedLease.sessionId);
      } finally {
        this.assertSessionTransitionLease(ownedLease);
        this.deps.closeRationaleSession?.(ownedLease.sessionId);
        this.deps.permissionManager?.clearUserOwnedSurfaceChoices?.(ownedLease.sessionId);
        this.deps.pluginRuntime?.clearSessionActivated?.(ownedLease.sessionId);
        updateApprovalSurface({ kind: "release", sessionId: ownedLease.sessionId });
      }
      if (report?.state === "cleanup-unproven") throw new BrokerOwnedSessionCleanupError(report);
    };
    if (lease !== undefined) return cleanup(lease);
    return this.runSessionTransition("session-cleanup", cleanup);
  }

  readToolResultForChunk(toolUseId: string): ReadableToolResult | null {
    // The same lookup the memory taint reads, so both resolve the same rows by construction.
    const match = toolResultRowsWithId(this.history.getMessages(), toolUseId)[0];
    if (!match) return null;
    if (match.meta?.outputArtifactUnavailable) return { ...match, content: "", artifactReadUnavailable: true };
    if (match.meta?.outputArtifact !== undefined) {
      const outputArtifact = normalizeToolOutputArtifactInfo(match.meta.outputArtifact);
      const content = outputArtifact
        ? this.deps.memoryManager.sessions.loadToolOutputArtifact(this.sessionId, toolUseId, outputArtifact)
        : null;
      return { ...match, content: content ?? "", ...(outputArtifact ? { outputArtifact } : {}), artifactReadUnavailable: content === null };
    }
    if (isToolResultStubContent(match.content)) {
      const artifact = match.meta?.artifactUnavailable
        ? null
        : this.deps.memoryManager.sessions.loadToolResultArtifact(this.sessionId, toolUseId);
      if (!artifact) return match;
      const { serializedStub: _serializedStub, ...restMeta } = match.meta ?? {};
      return {
        toolUseId: artifact.toolUseId,
        toolName: artifact.toolName ?? match.toolName,
        content: artifact.content,
        isError: match.isError,
        meta: { ...restMeta, truncated: artifact.truncated },
      };
    }
    return {
      toolUseId: match.toolUseId,
      toolName: match.toolName,
      content: match.content,
      isError: match.isError,
      meta: match.meta,
    };
  }

  getSessionId(): string {
    return this.sessionId;
  }

  /** The session a load in progress is bringing in, or null. */
  getSessionLoadTarget(): string | null {
    return this.sessionLoadTarget;
  }

  /** Changes even when a user leaves and later returns to the same session id. */
  getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  getSessionKind(): SessionKind {
    return this.sessionKind;
  }

  getSessionProjectRoot(): string | null {
    return this.sessionProjectRoot;
  }

  getSessionExecutionCwd(): string {
    return this.sessionProjectRoot
      ?? this.deps.getDefaultProject?.().projectRoot
      ?? process.cwd();
  }

  getSessionProjectName(): string | null {
    return this.sessionProjectName;
  }

  /** Ambient project bindings omit persisted project metadata but retain execution directory access. */
  getSessionProjectIsDefault(): boolean {
    return this.sessionProjectIsDefault;
  }

  getSessionProjectContext(): SessionProjectContext {
    return {
      ...(this.sessionProjectRoot ? { projectRoot: this.sessionProjectRoot } : {}),
      ...(this.sessionProjectName ? { projectName: this.sessionProjectName } : {}),
    };
  }

  getSessionMemoryProjectContext(): SessionProjectContext & { includeUnscoped?: boolean } {
    return {
      ...this.getSessionProjectContext(),
      ...(this.sessionProjectIsDefault ? { includeUnscoped: true } : {}),
    };
  }

  /** Rebind standalone step spans after direct sessionId changes. */
  rebindTracer(): void {
    this.tracer = createStepTracer(this.sessionId, this.deps.tracer);
  }

  getSessionRoutineTitle(): string | null {
    return this.sessionRoutineTitle;
  }

  public enterViewMode(compactNum: number): { messageIndexAtCreation: number } | null {
    const metadata = knownMetadata(this.deps.memoryManager.sessions.readSessionMetadataStrict(this.sessionId));
    const target = metadata?.checkpoints?.find((c) => c.compactNum === compactNum);
    if (!target) return null;
    return { messageIndexAtCreation: target.messageCountAtTrigger };
  }

  public exitViewMode(): void {
  }

  public async branchFromCheckpoint(compactNum: number): Promise<{
    newSessionId: string;
    lastMessageRole: GenericMessage["role"] | null;
    shouldAutoContinue: boolean;
  }> {
    return branchFromCheckpoint(this, compactNum);
  }

  getSessionRoutineId(): string | null {
    return this.sessionRoutineId;
  }

  setTracer(tracer: ConversationTracer): void {
    this.tracer = tracer;
  }

  getCumulativeUsage(): TokenUsage {
    return { ...this.cumulativeUsage };
  }

  isAutoCompactEnabled(): boolean {
    return this.deps.settingsService.get("chat").autoCompact ?? true;
  }

  /** Lifecycle notifications are observe-only: ignore denials and unexpected errors.
   * Pass session and trust origin without widening the hook environment. */
  async fireLifecycleEvent(
    event: LifecycleHookEvent,
    payload: import("../hooks/script-hook-types.js").LifecycleEventPayload = {},
    sessionIdOverride?: string,
  ): Promise<void> {
    return fireLifecycleEvent(this.deps, this.sessionId, event, payload, sessionIdOverride, this.getSessionExecutionCwd());
  }

  /** UserPromptSubmit is blocking and fails closed on denial or unexpected throws.
   * Missing managers or matching hooks allow; the manager DLP-redacts input before dispatch. */
  async fireUserPromptSubmit(
    payload: import("../hooks/script-hook-types.js").UserPromptSubmitPayload,
    sessionIdOverride?: string,
  ): Promise<{ decision: "allow" | "deny"; reason: string }> {
    return fireUserPromptSubmit(this.deps, this.sessionId, payload, sessionIdOverride, this.getSessionExecutionCwd());
  }

  /** Non-secret session metadata for the SessionStart lifecycle payload. */
  sessionMetaForLifecycle(): Record<string, unknown> {
    return {
      sessionKind: this.sessionKind,
      ...(this.sessionRoutineId ? { routineId: this.sessionRoutineId } : {}),
      ...(this.sessionRoutineTitle ? { routineTitle: this.sessionRoutineTitle } : {}),
      ...(this.sessionProjectRoot ? { projectRoot: this.sessionProjectRoot } : {}),
      ...(this.sessionProjectName ? { projectName: this.sessionProjectName } : {}),
    };
  }

  listSessions(limit?: number): Array<{ id: string; modifiedAt: Date; title: string }> {
    return this.deps.memoryManager.sessions.listSessions(limit).map((session) => ({
      id: session.id,
      modifiedAt: session.modifiedAt,
      title: session.title,
    }));
  }

  loadSession(sessionId: string, lease?: SessionTransitionLease, childMetadata?: SessionMetadata): Promise<boolean> {
    if (lease !== undefined) return loadSession(this, sessionId, lease, childMetadata);
    return this.runSessionTransition(
      "load-session",
      (ownedLease) => loadSession(this, sessionId, ownedLease, childMetadata),
    );
  }

  async startRoutineConversation(routineId: string, routineTitle: string, routineFiredAt?: string): Promise<string> {
    return this.runSessionTransition(
      "start-routine-conversation",
      (lease) => startRoutineConversation(this, routineId, routineTitle, routineFiredAt, lease),
    );
  }

  resetAndResume(sessionId: string, lease?: SessionTransitionLease): Promise<{
    ok: boolean;
    compacted: boolean;
    compactedAt: string | null;
    removedMessageCount: number;
  }> {
    if (lease !== undefined) return resetAndResume(this, sessionId, lease);
    return this.runSessionTransition(
      "reset-and-resume",
      (ownedLease) => resetAndResume(this, sessionId, ownedLease),
    );
  }

  async manualCompact(callbacks?: ManualCompactOptions): Promise<{
    compacted: boolean;
    compactedAt: string | null;
    summary: string;
    removedMessageCount: number;
  }> {
    return manualCompact(this, callbacks);
  }

  async runTurn(
    input: string,
    callbacks?: TurnCallbacks,
    abortSignal?: AbortSignal,
    options?: RunTurnOptions,
  ): Promise<TurnResult> {
    if (this.activeSessionTransition !== null) {
      throw new Error("conversation-loop:session-transition-in-progress");
    }
    this.cancelSuggestedReplies();
    // Every turn starter lands here: a turn on a deleted conversation would write it back.
    if (this.holdsDeletedSession()) throw new Error("session-changed");
    if (this.projectWorkRevoked) {
      return { text: "", toolCalls: [], route: "general", stopReason: "interrupted", projectWorkRevoked: true };
    }
    // Bind before policy admission. A replacement can accept the next turn,
    // but cannot inherit this turn's approval, tool calls or provider stream.
    const profile = this.deps.memoryManager.sessions?.turnOwnerSignal;
    // A child can finish setup after the parent has lost its generation.
    const parent = this.sessionKind === "subagent" ? turnExtensionPolicyContext.getStore()?.ownerSignal : undefined;
    const owner = parent && profile ? AbortSignal.any([parent, profile]) : parent ?? profile;
    if (owner?.aborted) return { text: "", toolCalls: [], route: "general", stopReason: "interrupted", ...interruptionDetail(owner.reason) };
    if (owner) abortSignal = abortSignal ? AbortSignal.any([abortSignal, owner]) : owner;
    const sessionEpoch = this.sessionEpoch;
    const turnSessionId = options?.sessionIdOverride ?? this.sessionId;
    const approvalSurface = () => approvalSurfaceNow(this.deps, turnSessionId, options?.remoteControllerAuthority);
    const runWithPolicy = () => turnExtensionPolicyContext.run(
      resolveTurnExtensionPolicy(options?.remoteControllerAuthority, this.deps.headless === true, {
        // A helper inherits the owner's absence, never the single-use authority that opened the parent turn.
        start: turnStartOf({ sessionId: turnSessionId, subagent: this.sessionKind === "subagent", host: { headless: this.deps.headless, approvalSurface: approvalSurface() }, options }),
        get approvalSurface() { return approvalSurface(); },
        overlayTriggerOrigin: options?.originSource,
        ...(options?.approvalReasonPrefix ? { floor: {
          code: "other-principal", reason: options.approvalReasonPrefix,
        } } : {}),
        abortSignal,
        ...(owner && { ownerSignal: owner }),
      }),
      () => runTurn(this, input, callbacks, abortSignal, options),
    );
    const result = options?.routineScope
      ? await this.turnDeps.run({
        ...this.baseDeps,
        ...routinePluginToolScope(options.routineScope, this.baseDeps.toolRegistry),
      }, runWithPolicy)
      : await runWithPolicy();
    return this.projectWorkRevoked && this.sessionEpoch === sessionEpoch
      ? { ...result, projectWorkRevoked: true }
      : result;
  }

  // Keep provenance off the serialized definition and only while the request still owns it.
  private readonly schemaTools = new WeakMap<ToolSchema, Tool>();

  rebuildToolSchemas(scope: ToolScope): ToolSchema[] {
    // Filter image-only tools before grouping them with file reads.
    const schemas = rebuildToolSchemas(this.deps.toolRegistry, scope, currentRouteRefusesImageInput(this));
    for (const schema of schemas) {
      const tool = this.deps.toolRegistry.findByName(schema.name);
      if (tool) this.schemaTools.set(schema, tool);
    }
    return schemas;
  }

  buildToolExposureMetrics(
    scope: ToolScope,
    toolSchemas: ToolSchema[],
    projection: RequestInputProjection | null,
    lookedUpToolNames: readonly string[] = [],
  ): ToolExposureMetrics {
    return buildToolExposureMetrics(this.deps.toolRegistry, scope, toolSchemas, projection, lookedUpToolNames, this.schemaTools);
  }

  buildProviderRequestDiagnostics(
    params: Parameters<typeof buildProviderRequestDiagnostics>[1],
  ): ProviderRequestDiagnostics {
    return buildProviderRequestDiagnostics(this.sessionId, params);
  }

  async applyBoundaryToSession(
    result: import("./structured-compact.js").CompactWithBoundaryResult,
    trigger: "auto-compact" | "manual",
    estimatedBefore: number,
    callbacks: TurnCallbacks | undefined,

    prevMessageCount: number,
    // Preserve verbatim pre-compact messages for checkpoint branching.
    messagesBefore: import("./llm/types.js").GenericMessage[],
    projectionContext: RequestProjectionContext,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    return applyBoundaryToSession(this, result, trigger, estimatedBefore, callbacks, prevMessageCount, messagesBefore, projectionContext, abortSignal);
  }

  /** The turn-start tool-result clear (see turn/compaction.ts); a method so the turn entry does not load compaction. */
  clearAgedToolResultsAtTurnStart(projectionContext: RequestProjectionContext, callbacks?: TurnCallbacks): void {
    clearAgedToolResultsAtTurnStart(this, projectionContext, callbacks);
  }

  async runPreflightGuard(
    projectionContext: RequestProjectionContext,
    abortSignal?: AbortSignal,
    callbacks?: TurnCallbacks,
    options?: PreflightGuardOptions,
  ): Promise<boolean> {
    return runPreflightGuard(this, projectionContext, abortSignal, callbacks, options);
  }

  resolveToolScope(input: string, turnScopedPluginIds?: ReadonlySet<string>, sessionId: string = this.sessionId): ToolScope {
    const scope = resolveToolScope(input, this.deps, this, turnScopedPluginIds, this.getSessionProjectRoot() ?? undefined, sessionId);
    if (sessionId === this.sessionId) {
      if (this.sessionToolHelp === "compact-file-batches") {
        const policy = turnExtensionPolicyContext.getStore();
        if (this.sessionKind === "main" && scope.loadedToolNames === undefined && !this.deps.headless
          && !policy?.headless && !policy?.unattendedStage
          && !execTurnRequested(process.argv)) scope.fileBatches = true;
      }
      if (this.sessionToolHelp === "compact-file-batches" || this.sessionToolHelp === "compact-reference-catalog") scope.referenceCatalog = true;
      if (scope.referenceCatalog || this.sessionToolHelp === "compact-result-read") scope.resultRead = true;
      if (scope.resultRead || this.sessionToolHelp === "compact" || sessionId === this.compactToolsSessionId) {
        scope.compactTools = true;
      }
    }
    this.extensionToolsHeldBack ||= scope.deferral;
    return scope;
  }

  shouldDeferToolSchemas(activePluginIds: Set<string>): boolean {
    const held = shouldDeferToolSchemas(this.deps, activePluginIds, this.getSessionProjectRoot() ?? undefined, this.extensionToolsHeldBack);
    this.extensionToolsHeldBack ||= held;
    return held;
  }

  filterAllowedPluginIds(pluginIds: string[]): string[] {
    return filterAllowedPluginIds(this.deps, pluginIds);
  }

  async handleCommand(
    command: string,
    args: string,
    inputOrigin: ChatInputOrigin,
    callbacks?: TurnCallbacks,
    userMessageId?: string,
    replay?: CommandReplay,
  ): Promise<TurnResult> {
    return handleCommand(this, command, args, inputOrigin, callbacks, userMessageId, replay);
  }

  async handlePermissionCommand(
    args: string,
    inputOrigin: ChatInputOrigin,
    callbacks?: TurnCallbacks,
  ): Promise<string> {
    return handlePermissionCommand(this, args, inputOrigin, callbacks);
  }

  // Compaction stays in-session; forks require explicit user action.
}

/**
 * The cached chat request as the compaction summary sends it: the wire request unchanged, recorded under compaction's
 * call class (telemetry only). The chat request's turn, round and input projection describe that request, not this one,
 * so only its session is kept.
 */
function compactionPrefixParams(params: CachedChatRequest["params"]): CachedChatRequest["params"] {
  const { usageContext, ...wire } = params;
  return {
    ...wire,
    functionId: MODEL_CALL_FUNCTION_IDS.compaction,
    ...(usageContext?.sessionId === undefined ? {} : { usageContext: { sessionId: usageContext.sessionId } }),
  };
}
