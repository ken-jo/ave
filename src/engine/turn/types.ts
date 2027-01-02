import type { ProviderFetch } from "../llm/marketplace-provider-fetch.js";
import type { LLMVendorSettings } from "../../shared/llm-vendor-defaults.js";
import type {
  GenericMessage,
  LLMProvider,
  TokenUsage,

  TokenUsageByModel,
  ToolSchema,
  TurnSummary,
  UserContentPart,
} from "../llm/types.js";
import type { ActiveRolePrompt } from "../../data/role-presets.js";
import type { A2AAgentCausalContext } from "../a2a-agent-message-envelope.js";
import type {
  SubscriptionChatRuntimeSelection,
  SubscriptionUsageTelemetry,
} from "../../shared/subscription-runtime.js";
import type { RequestInputProjection } from "../request-input-projection.js";
import type { CompressionStatus } from "../../shared/compact-status.js";
import type { FallbackStatus } from "../llm/vercel/fallback-chain.js";
import type { ToolCallMeta } from "../../tools/executor.js";
import type { ConversationAnswers, ToolOutputOptions } from "../../tools/executor-contract.js";
import type { ChatInputOrigin, GuidanceDropReason, RemoteControllerAuthority } from "../../shared/chat-origin.js";
import type { PermissionReviewEvent } from "../../shared/permission-review-status.js";
import type { ToolSource } from "../../tools/types.js";
import type { SettingsService } from "../../data/settings-store.js";
import type { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { MemoryManager } from "../../memory/memory-manager.js";
import type { MemoryCaptureService } from "../../memory/memory-capture-service.js";
import type { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import type { RoutineEngine } from "../../routines/routine-engine.js";
import type { IdleSchedulerService } from "../../main/idle-scheduler.js";
import type { PostTurnHookChain } from "../../hooks/post-turn-hook-chain.js";
import type { HookRunner } from "../../hooks/hook-runner.js";
import type { HookTrustCommandOptions } from "../../hooks/hook-trust-commands.js";
import type { RationaleCoordinatorFactory } from "./rationale-conversation-orchestration.js";
import type { ExecutionMode } from "../../shared/permission-mode.js";
import type {
  ApprovalSurface,
  UnattendedTurnAuthority,
} from "../../shared/authorization-required.js";

export interface WorkspaceRootRevocationOptions {
  // The removed root belonged to the pre-persist global scope snapshot.
  globalScopeWasAuthorized?: boolean;
  // Independently registered descendants retain their own authorization.
  preserveRoots?: readonly string[];
}

export interface GuidanceInjectionSource {
  kind: "sub-agent";
  // Omit a child title when multiple children share the batch.
  title?: string;
}

interface GuidanceInjectionRow {
  // Match live injected bubbles and reloaded row actions through one durable user-row ID.
  messageId: string;
  // Child-report framing applies only when every entry is child-authored.
  source?: GuidanceInjectionSource;
  steering?: true;
  /** This delivery belongs before the open assistant round that consumed it. */
  roundBoundary?: true;
}

// Decisions classify loop branches, not individual provider calls.
export type TurnDecisionKind =
  | "tool_batch"
  | "tool_schema.drop"
  // Malformed argument calls receive an error result instead of execution.
  | "tool_call.invalid_arguments"
  // A call_tool that names no offered tool, or whose arguments do not fit the one it names.
  | "tool_call.not_passed_on"
  | "length.continuation"
  | "reasoning_only.continuation"
  | "tool_search"
  | "plugin.expansion"
  | "progress.nudge"
  // At a turn boundary, images from earlier turns become a text placeholder.
  | "image.placeholder"
  // At a turn boundary, older large tool results become a stub that names them, in one batch.
  | "tool_result.clear"
  // At a turn boundary, the system prompt differs from the one the last request carried (a resident change).
  | "system_prompt.changed"
  // In-turn preflight invokes summary compaction.
  | "compact.auto"
  | "early_exit";

export interface TurnDecisionEvent {
  kind: TurnDecisionKind;
  branch: string;
  reason?: string;
  // Export only branch counts and bounds, never prompts or tool input/output.
  data?: Record<string, string | number | boolean>;
}

export interface TurnCallbacks {
  /** The initial save has settled, or a command or prompt refusal will answer directly. */
  onInputAdmitted?: () => void;
  onResumeProgress?: (progress: import("../../shared/compact-status.js").ResumeProgress) => void;
  onReasoningDelta?: (text: string) => void;
  onTextDelta?: (text: string) => void;
  onTextReplaced?: (text: string) => void;
  onModelAttempt?: (route: import("../suggested-replies.js").SuggestionModelRoute) => void;
  onToolStart?: (name: string, input: Record<string, unknown>, meta: ToolCallMeta,
  ) => void;
  onToolOutput?: (name: string, text: string, meta: ToolCallMeta, options?: ToolOutputOptions) => void;
  onPermissionReview?: (event: PermissionReviewEvent) => void;
  onToolEnd?: (
    name: string,
    result: string,
    isError: boolean,
    meta: ToolCallMeta,
    uiPayload: import("../../mcp/types.js").McpUiPayload | undefined,
    durationMs: number,
  ) => void;
  /** The host refused this call: a rule, a declined or unanswered question. */
  onToolRefused?: (name: string) => void;
  onAssistantRound?: (round: {
    roundIndex: number;
    text: string;
    thought: string;
    stopReason: "end_turn" | "tool_use" | "max_tokens";
    hasToolCalls: boolean;
    continuesForGuidance?: true;
    messageId: string;
  }) => void;
  onTurnComplete?: (fullText: string) => void;
  onPermissionModeChanged?: (mode: ExecutionMode,
  ) => void;
  onError?: (error: string, systemNotice?: "context-error" | "stream-error",
    // Pass classification only; shared failure summaries must never receive raw error text.
    classifierCategory?: string,
    /** A failed maintenance operation does not terminate the chat turn. */
    operation?: "compaction",
  ) => void;
  onCompactOccurred?: (result: {
    removedMessages: number;
    freedTokens: number;
    // Renderer fullness uses the post-compact estimate, not freed tokens alone.
    estimatedAfter: number;
    trigger?: "auto-compact" | "manual";



    summary?: string;
    compactNum?: number;



    compactStatus?: CompressionStatus;
    summaryCounts?: import("../../shared/compact-status.js").CompactSummaryCounts;



    truncatedDir?: string;
  }) => void;

  onCompactStarted?: (info: {
    triggerSource: CompactTriggerSource;
    estimatedBefore: number;
    preflight: number;
  }) => void;
  // Recovery exhaustion requires a persistent renderer notice that manual intervention is needed.
  onRecoveryExhausted?: () => void;
  /** The model changed in a running conversation: unreachable without a `cause`, else moved up by the orchestrator. */
  onFallback?: (from: string, to: string) => void;
  onLlmStatus?: (status: FallbackStatus) => void;

  onGuidanceInjected?: (text: string, row: GuidanceInjectionRow) => void;
  // Report undelivered guidance at turn end so users know their adjustment was not applied.
  onGuidanceDropped?: (text: string, reason: GuidanceDropReason) => void;
  // Decision observation cannot change behavior; tracing, event projection, and summaries share this signal.
  onDecision?: (event: TurnDecisionEvent) => void;
  // Emit completed-turn aggregate usage and duration once; omit per-tool breakdown when no tools ran.
  onTurnSummary?: (summary: TurnSummary) => void;
}

export type CommandReplay = NonNullable<RunTurnOptions["replay"]> & { signal: AbortSignal };

/** A task as the parent of a sub-agent wrote it. */
export interface DelegatedTask {
  text: string;
  /** The parent had read outside content, or could have, when it wrote this. */
  fromOutside: boolean;
}

export interface RunTurnOptions {
  /** Shorter builtin help for a new command session only. */
  compactTools?: true;
  /** The host-resolved allow-list for a scheduled wake of an open conversation. */
  routineScope?: import("../../shared/routines-types.js").RoutineScope;
  /** Set by the host only: a window showed the chat when the schedule woke it, so its task counts like the person's own message (rule "A schedule in an open chat"). */
  watchedSchedule?: true;
  /** Request-local reasoning controls; never mutate persisted provider settings for a retry. */
  thinkingOverride?: Readonly<Pick<LLMVendorSettings, "enableThinking" | "thinkingBudgetTokens">>;
  // Omitted attachment parts leave plain-string user input.
  attachments?: UserContentPart[];
  originSource?: string | null;
  // Round budgets stop cleanly between rounds and remain distinct from user cancellation.
  maxRounds?: number;
  /** Reserve one round from a host-owned allowance before making its request. */
  claimRound?: () => boolean;
  // Child overrides attribute tool audits to the child session rather than the parent.
  sessionIdOverride?: string;
  // Spawn depth must reach execution so nested agent_spawn calls are refused.
  spawnDepth?: number;
  /** What a parent wrote for this sub-agent, which picks its model by it. Absent where the model is not to be picked. */
  delegatedTask?: DelegatedTask;
  stageSubAgents?: true;
  approvalReasonPrefix?: string;
  // Remote-controller authority is host-owned and never parsed from input.
  remoteControllerAuthority?: RemoteControllerAuthority;
  // Unattended authority is host-issued for one turn, never parsed from chat input.
  unattendedAuthority?: UnattendedTurnAuthority;
  // Join DLP-masked child messages only after the prompt gate.
  initialGuidance?: string;
  initialGuidanceDisplayText?: string;
  /** Bound to entries from the two host mailboxes, never supplied by the model. */
  resumeGuidanceReceipts?: readonly string[];
  // Stamp the row actually holding child reports so reload cannot misattribute them to the user.
  subAgentReport?: { title?: string };
  /** The host knows that every child report in this turn's input comes from helpers of this conversation that took in nothing but files. */
  reportsOnlyFileReads?: true;
  /** Caller-chosen id for the turn's host-injected input row (initial guidance or an agent message), so the caller can
   * ask afterwards whether the row stayed: committed, or kept by a failed turn that sent it. */
  hostInjectionId?: string;
  /** The host goes on with the goal of the chat. For the transcript only: the row is not shown or summarized as typed. */
  continuesGoal?: true;
  a2aCausalContext?: A2AAgentCausalContext;
  inputOrigin: ChatInputOrigin;
  /** Required with `inputOrigin: "user-keyboard"` and spent by the turn; nothing else makes a turn the user's own. */
  userKeyboardIntent?: import("../../shared/keyboard-intent.js").VerifiedUserKeyboardIntent;
  requestAnchorRawIntent?: string;
  rolePrompt?: ActiveRolePrompt;
  // Host-resolved plugin of the user-selected plugin prompt; honored only for plugin-prompt-emitted turns.
  turnScopedPluginIds?: ReadonlySet<string>;
  // Preserve user display text when replay folds server attachment bodies into durable input.
  displayText?: string;
  /** The original prefix stays live until the replacement commits. Session switches retire their own history. */
  replay?: { from: number; accept: () => void };
  /** The parts of this input a person is known to have typed or pasted, where the keyboard proof does not tell. It widens no permission. */
  typedText?: readonly string[];
  /** The addresses of this computer in the input that were typed in the composer (`host port`). */
  typedAddresses?: readonly string[];
  // Host-exit continuation is a host instruction; retain the original user request as the title source.
  resumesInterruptedTurn?: true;
  // Use the caller-announced ID for the same appended user row.
  userMessageId?: string;
  // Clean child ends dispatch continuable SubagentStop; report dispatch to prevent runner duplication.
  subagentStop?: { agentId?: string; agentType?: string; onDispatched: () => void };
}

// Adding a stop reason requires auditing summary and notification gates against this shared union.
export type TurnStopReason =
  | "end_turn"
  | "tool_use"
  // Preserve residual output truncation after continuation exhaustion so UI can report it.
  | "max_tokens"
  | "interrupted"
  | "context-error"
  | "stream-error"
  // Round-cap is resumable partial success with usage, distinct from interruption and output limits.
  | "round-cap"
  // Input-required ends the loop; continuation rehydrates persisted state rather than parking a coroutine.
  | "input-required"
  // Authorization-required is terminal without a local approval surface; retries cannot repair authority.
  // Blocking hook refusal occurs before the model receives the prompt.
  | "blocked";

export interface TurnInputRequired {
  reason: "question";
  prompt: string;
}

export interface TurnToolCall {
  name: string;
  input: Record<string, unknown>;
  result: string;
}

export interface TurnResult {
  /** The child received a retryable 503 before any answer or tool work. */
  initialProviderUnavailable?: true;
  /** The child's model service failed in passing. What it did so far is in its history. */
  providerFailurePasses?: true;
  text: string;
  toolCalls: TurnToolCall[];
  allToolCallsRefused?: true;
  route: string;
  usage?: TokenUsage;
  usageByModel?: TokenUsageByModel[];
  subscriptionUsage?: SubscriptionUsageTelemetry[];
  stopReason?: TurnStopReason;
  interruptedBy?: import("../../shared/host-exit-abort.js").InterruptionSource;
  /** The session's project work was revoked; queued input must be discarded. */
  projectWorkRevoked?: true;
  inputRequired?: TurnInputRequired;
  /** The tool trust origin when the turn ended. Set only by a turn that ran to its end; absent means unknown, never clean. */
  endTrustOrigin?: import("../../tools/types.js").ToolTrustOrigin;
  /** The turn worked for a person's conversation and took in nothing of others but what its file reads returned. */
  onlyFileReads?: true;
}

export interface ConversationLoopDeps {
  settingsService: SettingsService;
  // Subscription factories accept only normalized runtime selection and retain ordinary loop gates.
  subscriptionProviderFactory?: (
    selection: SubscriptionChatRuntimeSelection,
    fallbackSelection?: SubscriptionChatRuntimeSelection,
  ) => LLMProvider | null;
  systemPromptBuilder: SystemPromptBuilder;
  toolRegistry: ToolRegistry;
  // Enable rationale orchestration only with a concrete host runtime; otherwise preserve legacy approval flow.
  rationaleCoordinatorFactory?: RationaleCoordinatorFactory;
  closeRationaleSession?: (sessionId: string) => void;
  // One loop may own a session file; simultaneous owners would overwrite each other on save.
  sessionHeldElsewhere?: (sessionId: string, includeSelf?: boolean) => boolean;
  // Ignore this override outside exact test NODE_ENV.
  enableDormantRationaleForTesting?: boolean;
  // Background parent delivery requires explicit host capability.
  supportsA2AParentDelivery?: boolean;
  memoryManager: MemoryManager;
  // Explicit memory writes require the host-owned review gate.
  /** `enqueueHarvest` reads memory candidates out of rows a compaction is about to drop. */
  memoryCaptureService?: Pick<MemoryCaptureService, "captureExplicit"> & Partial<Pick<MemoryCaptureService, "enqueueHarvest">>;
  // Recap generation shares the no-tool reviewer lane.
  memoryReviewer?: Pick<MemoryReviewerService, "review">;
  // Executor-side directory grants must notify permission views in every renderer window.
  broadcastPermissionConfigChanged?: () => void;
  permissionManager?: import("../../permissions/permission-manager.js").PermissionManager;
  routineEngine?: RoutineEngine;
  // Register goals only on loops with a revival driver; other loops must report unavailability.
  sessionGoalStore?: import("../../main/session-goal-store.js").SessionGoalStore;

  idleScheduler?: IdleSchedulerService;
  postTurnHookChain?: PostTurnHookChain;

  bashAstValidator?: import("../../main/bash-ast-validator.js").BashAstValidator;

  approvalGate?: import("../../permissions/approval-gate.js").ApprovalGate;
  // In-process hooks serve focused tests; production policy uses the trusted script manager.
  hookRunner?: HookRunner;

  pluginRuntime?: {
    listPluginIds(): string[];
    getGenerationAccess?():
      | import("../../plugins/plugin-host-generation.js").PluginRuntimeGenerationAccess | undefined;
    isPluginEnabled(pluginId: string): boolean;
    // Session-only activation must not persist enabled state or affect other sessions.
    setSessionActivated?(sessionId: string, pluginId: string): void;
    // Clear only the named session on reset or discarded routine completion.
    clearSessionActivated?(sessionId: string): void;
  };
  pluginOperationGrants?: import("../../permissions/plugin-operation-grant.js").PluginOperationGrantCoordinator;
  pluginOperationIdentityProvider?: import("../../tools/invocation-services.js").PluginOperationIdentityProvider;
  forcedActivePluginIds?: ReadonlySet<string>;
  forcedActiveToolNames?: ReadonlySet<string>;
  // Session and profile overrides replace API model selection; verify subscription candidates against the live catalog.
  // Runtimes without model selection retain their persisted defaults.
  modelOverride?: string;
  /** A person's own chat, whose model may follow its task (see orchestrator.ts). Never a routine, a sub-agent or a side chat. */
  picksModelByTask?: boolean;
  isSubscriptionConnected?: import("./active-chat-model.js").SubscriptionConnectionReader;
  // Intersect forced scope and plugin activations with this hard allowlist.
  allowedPluginIds?: ReadonlySet<string>;
  // Background writes must ask and cannot rely on automatic or cached allows.
  headless?: boolean;
  // A stage's registry contains only MCP tools admitted by its envelope.
  unattendedMcpEnabled?: true;
  // Routine loops: the answer's closing <summary> block is for the result card only, so history stores the answer without it.
  stripRoutineSummary?: boolean;
  // Approval UI capability is independent of routine tool scope.
  approvalSurface: ApprovalSurface;
  /** A helper the person's turn started: what was allowed in that conversation. */
  helpedConversation?: ConversationAnswers;
  additionalDirectories?: readonly string[];
  getAdditionalDirectories?: () => readonly string[];
  isDefaultProjectRoot?: (projectRoot: string) => boolean;
  getDefaultProject?: () => { projectRoot?: string; projectName?: string; isDefault?: boolean;
  };
  // Reauthorize and canonicalize roots from persisted state or renderer input.
  authorizeProject?: (
    projectRoot: string,
    projectName?: string,
  ) => { projectRoot: string; projectName?: string; isDefault?: boolean;
  } | null;
  // Boot owns hook discovery and trust; execution invokes only the trusted contract.
  scriptHookManager?: import("../../hooks/script-hook-manager.js").ScriptHookManager;
  hookTrustCommandOptions?: Omit<HookTrustCommandOptions, "manager">;
  // Isolated children must not write normal main-session persistence.
  disableSessionPersistence?: boolean;
  /** Only the interactive desktop opts its newly created main conversations in. */
  compactNewMainSessions?: boolean;
  // Skill registry authorizes reads but holds no bodies; clear it only when replacing the conversation.
  skillOverlay?: {
    list?(sessionId: string): readonly { name: string; filePath: string }[];
    clear(sessionId: string): void;
    checkAdmission?(sessionId: string | undefined, toolName: string, input: Record<string, unknown>, visibleSkillResults?: readonly string[]): string | undefined;
  };
  skillMemory?: import("../../memory/skill-memory-service.js").SkillMemoryService;
  // Indexed non-builtin slash names run as model skill requests rather than unknown commands.
  isSkillName?: (name: string) => boolean;
  // Omit notifications for background loops to avoid turn-end spam.
  notificationService?: { fire(cue: import("../../main/notification-service.js").FireOptions): void | Promise<void> };
  // Tool audits append to the shared authenticated chain.
  rewireReviewerAgent?: () => Promise<void>;
  providerFetch: ProviderFetch;
  // Require host outbound transport so guarded calls honor machine proxy and trust-store configuration.
  networkFetch: typeof fetch;
  // Missing tracer means no provider registration or span allocation.
  tracer?: import("@opentelemetry/api").Tracer;
}

export interface RequestProjectionContext {
  systemPrompt: string;
  toolSchemas: ToolSchema[];
  estimateCurrent: (history?: GenericMessage[]) => RequestInputProjection;
}

export type ToolSourceCounts = Record<ToolSource, number>;

export type CompactTriggerSource =
  | "estimate" | "context-tokens" | "manual" | "force-recover" | "rate-limit" | "image-count";

export interface PreflightGuardOptions {
  turnStartMessageId?: string;
  // `image-count`: the request holds too many images for a provider limit, whatever its token estimate.
  forceReason?: "rate-limit" | "image-count";
  // Mid-turn preservation counts assistant tool rounds; user-turn floors would prevent active-turn reduction.
  intraTurn?: boolean;
}

/** The scope, role preset and session a turn's context is rendered for: the same ones the turn sends with. */
export interface TurnContextRequest {
  scope: ToolScope;
  rolePrompt: ActiveRolePrompt | undefined;
  sessionId: string;
  /** Who sent the turn from afar: what it is told of its isolation is what its commands get. */
  remoteControllerAuthority?: import("../../shared/chat-origin.js").RemoteControllerAuthority;
}

export interface ToolScope {
  compactTools?: true;
  /** The session's pinned read_file schema accepts stored result references. */
  resultRead?: true;
  /** The session offers reference tools through the on-demand catalog. */
  referenceCatalog?: true;
  /** The session presents file operations through the grouped file tools. */
  fileBatches?: true;
  workspace?: string;
  /** The conversation the turn's requests are for. */
  sessionId?: string;
  activePluginIds: Set<string>;

  /** Named by a fixed list: always in the tool list. */
  loadedToolNames?: ReadonlySet<string>;
  includeBuiltins: boolean;
  // Arbitrary model-chosen egress is off for unattended lanes.
  includeEgress: boolean;
  includeMcp: boolean;
  // At either the count or token limit extension and MCP tools stay out of the tool list; see call_tool.
  deferral: boolean;
  // Builtins with `onDemand` stay out of the tool list too; decided by the kind of run.
  holdBuiltins: boolean;
  // Plugins scoped by a user-selected plugin prompt for this turn only; excluded from carried scope.
  turnOnlyPluginIds?: Set<string>;
}

export interface ToolExposureMetrics {
  loadedToolCount: number;
  loadedToolSourceCounts: ToolSourceCounts;
  deferredCatalogCount: number;
  deferredCatalogSourceCounts: Pick<ToolSourceCounts, "plugin" | "mcp">;
  lookedUpToolNames: string[];
  loadedPluginIds: string[];
  loadedMcpServerIds: string[];
  deferredPluginIds: string[];
  deferredMcpServerIds: string[];
  toolSchemaTokens: number;
  projectedRequestInputTokens: number | null;
  // Ratio counts only plugin/MCP tools: deferred / (deferred + loaded eligible).
  // Return null for an empty universe; builtins would dilute the metric.
  deferralEligibleLoadedCount: number;
  deferredLoadedRatio: number | null;
}

export interface ProviderRequestDiagnostics {
  sessionId: string;
  round: number;
  assistantRoundIndex: number;
  inputOrigin: ChatInputOrigin;
  runtimeIdentity: string;
  model: string;
  preflightThresholdTokens: number;
  promptChars: number;
  messageCount: number;
  messageRoleCounts: Record<GenericMessage["role"], number>;
  projection: RequestInputProjection;
  toolResultCount: number;
  toolResultChars: number;
  toolResultTokens: number;
  compactedToolResultCount: number;
  truncatedToolResultCount: number;
  serializedStubToolResultCount: number;
  assistantToolCallCount: number;
  loadedToolNames: string[];
  loadedToolNamesTruncated: number;
  activePluginIds: string[];
  toolExposure: ToolExposureMetrics;
}

/**
 * The last chat request that completed with the provider reporting prompt-cache use, kept so compaction can repeat it as
 * a cached prefix (see compactionCachedPrefix). `params` is the request exactly as handed to the provider, without its
 * abort signal and control observer.
 */
export interface CachedChatRequest {
  /** The loop's chat provider when the request was sent; a rebuilt provider means a changed route. */
  chatProvider: import("../llm/types.js").LLMProvider;
  /** The route that answered, called directly: no turn callbacks, retries or fallback chain. */
  provider: import("../llm/types.js").LLMProvider;
  params: Omit<import("../llm/types.js").StreamTurnParams, "abortSignal" | "onRequestControls">;
  /** The route identity the request was sent on (contextBudgetForCurrentRuntime().identity). */
  identity: string;
  sentAt: number;
  /** The cache lifetime the provider confirmed for this request (writtenPromptCacheTtl); unset means five minutes. */
  writtenCacheTtl?: import("../llm/types.js").PromptCacheTtl;
  /** The held history rows the request carried, to prove later that none of them changed. */
  heldRows: import("../conversation-history.js").HeldRowsSnapshot;
  /** Summary-input keys of the rows the request carried: `id:<messageId>` and `run:<scheduleRunId>`. */
  coveredKeys: ReadonlySet<string>;
  /**
   * Appending a user message keeps the thinking this request sent in context, so the prefix still matches the cache. A
   * Claude model that keeps only the turn in progress strips every earlier thinking block once a user message that is not
   * a tool result follows, so when the request's open turn sent signed thinking the prefix would miss from that block on.
   * Adaptive thinking runs only on models that keep all prior turns; any other Claude route with thinking in the open
   * turn counts as not keeping it.
   */
  appendKeepsThinking: boolean;
}
