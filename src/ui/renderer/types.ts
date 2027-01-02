import type { SaveClipboardImageResult } from "../../shared/attachment-contract.js";
import type { TourApi } from "../../shared/tour-contract.js";
import type { ConversationShellRoute, ConversationShellRouteResult, ConversationShellRouteStatus } from "../../shared/conversation-shell-route.js";
import type { OpenJoinIpcResult } from "../../shared/work-board-types.js";
import type { MemoryMapApi } from '../../shared/memory-map.js';
import type { SkillMemoryApi } from "../../shared/skill-memory-types.js";
import type { ScheduleAttachment, ScheduleAttachmentRequest, WorkflowTemplateIpcResult, WorkflowTemplate, WorkflowTemplateRecord, WorkflowTemplateProposal, WorkflowTemplateDraftInput, WorkflowTemplateConfirmInput, WorkflowTemplateConfirmResult } from "../../shared/workflow-template-types.js";
import type { NotificationToastPayload, NotificationClickPayload } from "../../shared/notification-types.js";
export type { NotificationToastPayload, NotificationClickPayload } from "../../shared/notification-types.js";
import type { WindowControlsPlacement } from "../../shared/shell-geometry.js";
import type { MemoryDetailResult, MemorySummariesResult } from "../../shared/memory-detail.js";
import type { HOME_FOLDER_REFUSED } from "../../shared/permissions-events.js";
import type { RewindMode, RewindResult } from "../../shared/code-rewind.js";
import type { DocumentEngineApi } from "../../shared/document-engine-api.js";
import type { MemorySaveResultEvent, MemoryUndoResult } from "../../shared/memory-save-result.js";
import type { TurnReviewResult } from "../../shared/turn-change-review.js";
import type { ShellTask, ShellTaskAction, ShellTaskActionResult } from "../../shared/shell-tasks.js";
import type { SideChatOperationFailure } from "../../shared/side-chat-operation.js";
import type { SessionSearchUnanswered } from "../../shared/session-search.js";
import type { AdminPolicyDiagnostic } from "../../shared/policy-editability.js";
// Types extracted from src/renderer.tsx.
// Pure type declarations — no React runtime, no hook state, no side effects.

import type { ProxyCheckResult, UpstreamProxyPatch, UpstreamProxyView } from "../../shared/upstream-proxy.js";
import type { PluginUiExtensionView } from "../../shared/plugin-ui-view.js";
import type { PluginInstallResultPayload } from "../../contract/app-contract.js";
import type { ChatStreamEvent, ChatEntry } from "../../lib/chat-stream-state.js";
import type { AgentSpawnEvent } from "../../shared/subagent-events.js";
import type {
  ActiveWorkspaceSurface,
  PaneChatSurface,
} from "../../shared/browser-surface.js";
import type { AppBootstrapStatus } from "../../shared/bootstrap-status.js";
import type { ChatSessionBulkDeleteResult, ChatSessionDeleteResult, SessionListQuery, SessionListResult } from "../../shared/session-lookup.js";
import type { McpAuthErrorCode, McpAuthenticationResult, McpConfigMutationResult, McpResourceSummary, McpResourceTemplateSummary, McpServerConfig, McpServerConfigDto, McpServerState, McpUiResourceBundle, McpUiToolCallOutcome } from "../../mcp/types.js";
import type { McpUiMessageOutcome } from "../../mcp/mcp-ui-message.js";
import type { McpUiDownloadOutcome } from "../../mcp/mcp-app-download.js";
import type { McpUiModelContextOutcome } from "../../mcp/mcp-app-model-context.js";
import type { SerializedHistoryMessage } from "../../shared/chat-history.js";
import type { LiveChatHistoryReply, SavedChatHistory } from "../../shared/chat-history-types.js";
import type { AttachFileRejectReason } from "../../shared/attachment-rejection.js";
import type { SubAgentTranscriptRequest, SubAgentTranscriptResult } from "../../shared/subagent-transcript.js";
import type { InvalidPluginConfigOption, PluginConfigRecord, PluginConfigSourceToken } from "../../shared/plugin-config.js";
import type {
  SubscriptionLoginMethod,
  SubscriptionRuntimeActionResult,
  SubscriptionRuntimeErrorCode,
  SubscriptionRuntimeId,
  SubscriptionRuntimeModelsResult,
  SubscriptionRuntimeStatusResult,
  SubscriptionUsageSource,
  SubscriptionRuntimeStatusUpdatedEvent,
} from "../../shared/subscription-runtime.js";
import type { ChatSendInputOrigin, ChatSendOptions } from "../../shared/chat-origin.js";
import type { OwnComputersApi } from "../../shared/own-computers.js";
import type { TailnetSharingOwnerApi } from "../../shared/tailnet-sharing.js";
import type { TailnetObserverConfigApi } from "../../shared/tailnet-observer-config.js";
import type { GitMarketplaceApi, PackageUpdateView } from "../../shared/git-marketplace.js";
import type { PluginAttemptRefusal, PluginConfinementReport, PluginLoadArm } from "../../plugins/runtime/types.js";
import type { PluginStudioApi } from "../../shared/plugin-studio.js";
import type { GitRuntimeApi } from "../../shared/git-runtime.js";
import type { InstalledContentApi } from "../../shared/installed-content.js";
import type { TelegramConnectionOwnerApi } from "../../shared/telegram-connection.js";
import type { CliCommandApi } from "../../shared/cli-command.js";
import type { ArtifactShareApi } from "../../shared/artifact-share.js";
import type { RolePreset } from "../../data/role-presets.js";
import type {
  AssistantAgentSummary,
  AssistantSkillSummary,
} from "../../shared/assistant-context.js";
import type {
  NativeContextMenuAction,
  NativeContextMenuPayload,
  DynamicNativeMenuAction,
  DynamicNativeMenuPayload,
} from "../../shared/native-context-menu.js";
import type { ModelCatalogIpcResult } from "../../shared/model-catalog/types.js";
import type {
} from "../../shared/render-html-preview.js";
import type { SessionTaskItem } from "../../shared/session-tasks.js";
import type { SessionGoal } from "../../shared/session-goal.js";
import type { MarketplaceAnnouncementPayload } from "../../shared/marketplace-announcements.js";
import type { PluginInstallFailureKind } from "../../shared/plugin-install-failure.js";
import type { PluginOnboardingSpec } from "../../plugins/types.js";
import type {
  LlmModelListRequest,
  LlmModelListResult,
} from "../../shared/llm-model-list.js";
import type {
  SandboxCapabilityInfo,
} from "../../shared/sandbox-capability-info.js";
import type { ListedEgressGrant, RevocableEgressGrant } from "../../shared/egress-grant-scopes.js";

// Re-export MCP types for renderer-side consumers (type-only, no main-process runtime)
export type { McpAuthErrorCode, McpServerConfig, McpServerConfigDto, McpServerState };
export type { PermissionEvaluationContext } from "../../permissions/evaluation-context.js";
export type { ExecutionMode } from "../../shared/permission-mode.js";

// Re-export checkpoint types for renderer-side consumers (type-only, no main-process runtime).
export type { CheckpointTrigger } from "../../memory/memory-manager.js";
export type { Checkpoint } from "../../memory/session-repository.js";
// Remote A2A action status is the controller's own status record.
import type { RemoteA2AActionStatus } from "../../main/remote-a2a-action-controller.js";
export type { RemoteA2AActionStatus };
// Onboarding proposals are selected and stored in main; the renderer only
// renders what it is handed and reports the answer back.
import type {
  OnboardingProposalDisposition,
  PendingOnboardingProposal,
} from "../../main/onboarding-proposal-store.js";

// Plugin / hook trust rows and perf stats are the host row types.
import type { PluginPerfStats } from "../../plugins/runtime/index.js";
import type { PluginContributionTrustRow } from "../../plugins/plugin-bundle-lifecycle.js";
import type { PluginBackgroundWork } from "../../shared/plugin-background-work.js";
import type { HookTrustRow } from "../../hooks/hook-trust-commands.js";
import type { HookTrustListResult, HookTrustReviewRequest, HookTrustReviewResult } from "../../shared/hook-trust-review.js";
export type { PluginPerfStats, PluginContributionTrustRow, HookTrustRow };

// Usage aggregates come from the engine/IPC owners; only the renderer-side
// derived shapes (UsagePerX, UsageTrendPt, UsageConv) are declared here.
import type { UsageRangeOptions, UsageSummary, UsageTotals } from "../../engine/usage-stats.js";
import type { UsageDailySummaryInput, UsageDailySummaryResult } from "../../ipc/handlers/usage.js";
import type { WorkspacePreviewRemoveRootResult } from "../../ipc/domains/workspace.js";

// Settings: the renderer sees the host AppSettings minus the main-only
// `a2aRemote` block, expressed once by the IPC projection type.
import type { RendererSettingsSnapshot as AppSettings } from "../../ipc/domains/settings.js";
import type { HomeDocsStatus } from "../../ipc/domains/home-docs.js";
import type { WorkspaceListDirResult, WorkspaceOpenInEditorResult, WorkspaceOpenPathResult, WorkspaceReadForEditResult, WorkspaceSaveEditResult } from "../../ipc/domains/workspace.js";
export type { AppSettings };

// Approval / permission contracts are the host types themselves (the full
// ApprovalRequest crosses the IPC boundary — see approval-gate.ts IPC_APPROVAL_REQUEST).
import type { ApprovalChoice, ApprovalDecision, ApprovalRequest } from "../../permissions/approval-gate.js";
import type { PermissionRule } from "../../permissions/permission-manager.js";
import type { ApprovalRuleSaveResult } from "../../permissions/approval-rule-save.js";
import type { PermissionSettingsFault, ReviewerSettingsBlock, ReviewerMode } from "../../permissions/permission-settings-store.js";
import type { PreviewReadDocumentResult } from "../../shared/preview-document.js";
export type { ApprovalChoice, ApprovalDecision, ApprovalRequest, PermissionRule };

export type PluginUiExtension = PluginUiExtensionView;
export type PluginManifestUiExtensionSummary = PluginUiExtensionView["extension"];

export type PluginConfigSchemaPropertySummary = {
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  default?: unknown;
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: "secret" | "uri" | "email" | "date-time";
  items?: { type: "string" | "number" | "integer" | "boolean"; enum?: Array<string | number | boolean> };
  /** Per-language `title` / `description` overrides (normalized BCP-47 tag → text). */
  locales?: Record<string, { title?: string; description?: string }>;
};

export type PluginConfigSchemaSummary = {
  $schema?: string;
  properties: Record<string, PluginConfigSchemaPropertySummary>;
  required?: string[];
  customPanel?: { entry: string; exportName: string };
};

export type PluginCardSummary = {
  id: string;
  name: string;
  description: string;
  sampleTools: string[];
  capabilities: string[];
  tools: string[];
  toolDescriptions?: Record<string, string>;
  loadStatus?: "loaded" | "preparing" | "failed" | "disabled";
  /** Retirement is in progress; a failed attempt clears this flag. */
  stopping?: boolean;
  /** Present while the process of a switched-off plugin has not ended; true when a switch-on is kept until it has. */
  enableKept?: boolean;
  /** Whether the plugin's tools are currently exposed to the model. */
  active?: boolean;
  /** Whether an active immutable plugin generation is currently instantiated. */
  runtimeLoaded?: boolean;
  preparationStatus?: {
    phase: string;
    message: string;
    progressPct?: number;
    updatedAt: string;
  };
  /** Optional Lucide icon name declared in the plugin manifest. */
  icon?: string;
  /** Optional short text rendered in place of a Lucide icon. */
  iconText?: string;
  /** Manifest-declared sidebar UI metadata, even before the plugin is loaded. */
  uiExtensions?: PluginManifestUiExtensionSummary[];
  version?: string;
  /** Declarative settings schema, when the manifest declares one. */
  configSchema?: PluginConfigSchemaSummary;
  /** Optional declarative auth contract for the host UI surface. */
  auth?: PluginAuthSummary;
  /** Declarative egress disclosure copied from the plugin manifest. */
  networkAccess?: {
    allowedDomains: string[];
    reasoning?: string;
    allowPrivateNetworks?: boolean;
  };
  /** Declarative first-run guidance copied unchanged from the manifest. */
  onboarding?: PluginOnboardingSpec;
  /** Structured marketplace install failure classification for Doctor UI. */
  installFailureKind?: PluginInstallFailureKind;
  /** User-visible install/load failure detail preserved for Doctor diagnostics. */
  installFailureMessage?: string;
  /** The arm the plugin's factory came from (Doctor; §9.8 A1). */
  arm?: PluginLoadArm;
  /** The wrap the plugin's child was spawned under, or `not-spawned`. */
  confinement?: PluginConfinementReport;
  /** The last refused update or restart of this running plugin. */
  lastAttemptRefusal?: PluginAttemptRefusal;
  /** Quarantined until host restart; cannot restart. `grantsRetained`: a quarantined sandbox grant incarnation still
   * holds its folder access, even for folders removed since. */
  lifecycleQuarantined?: { grantsRetained: boolean };
  /** The previous process did not stop within its limit and was ended. A failed card needs switching off and on. */
  endedAtStopLimit?: boolean;
  retryStartAvailable?: boolean;
  restarting?: boolean;
  /** Marketplace request slugs that should collapse onto this installed plugin. */
  installAliases?: string[];
};

/**
 * Mirror of host-side `PluginAuthSpec` for renderer consumption — kept as a
 * separate name to make the renderer/host boundary explicit. Field shape
 * matches the host contract.
 */
export type PluginAuthSummary = {
  label?: string;
  /** Per-language `label` overrides (normalized BCP-47 tag → text). */
  locales?: Record<string, { label: string }>;
  statusTool: string;
  loginTool: string;
  logoutTool?: string;
};

/** Recommended return shape of `auth.statusTool`. Host parses defensively. */
export type PluginAuthStatusResult = {
  authenticated: boolean;
  account?: string;
};

export type IpcErrorResult = { ok: false; error: string; message?: string };
export type SettingsUpdateResult = AppSettings | IpcErrorResult;

export function isIpcErrorResult(value: unknown): value is IpcErrorResult {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { error?: unknown }).error === "string"
  );
}

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

export type UsagePerX = UsageTotals & { vendor: string; model: string };
export type UsageTrendPt = UsageTotals & { date: string };
export type UsageConv = UsageTotals & { sessionId: string; turns: number; firstInput?: string };

/** Token-only telemetry for authenticated subscription runtimes. */
type SubscriptionUsageTotals = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  segments: number;
};
type SubscriptionUsagePerX = SubscriptionUsageTotals & {
  provider: SubscriptionRuntimeId;
  model: string;
};
type SubscriptionUsageTrendPt = SubscriptionUsageTotals & { date: string };
type SubscriptionUsageSummaryShape = {
  today: SubscriptionUsageTotals;
  thisWeek: SubscriptionUsageTotals;
  thisMonth: SubscriptionUsageTotals;
  perRuntime: SubscriptionUsagePerX[];
  perModel: SubscriptionUsagePerX[];
  trend: SubscriptionUsageTrendPt[];
  sources: Record<SubscriptionUsageSource, SubscriptionUsageTotals>;
};

export type UsageSummaryShape = Pick<UsageSummary, "auditIncomplete" | "topConversationsByTokens"> & Partial<Pick<UsageSummary, "background">> & {
  today: UsageTotals;
  thisWeek: UsageTotals;
  thisMonth: UsageTotals;
  perVendor: UsagePerX[];
  perModel: UsagePerX[];
  trend: UsageTrendPt[];
  topConversations: UsageConv[];
  /** Kept separate from API-key usage and all cost calculations. */
  subscription?: SubscriptionUsageSummaryShape;
  generatedAt: string;
};

/**
 * `reason` accompanies only `a2a-remote-start-failed`: the clamped `a2a-remote-*`
 * code naming why a switched-on gate did not start this run.
 */
type RemoteA2AFailure = { ok: false; error: string; reason?: string };

/**
 * The status channel also says whether the saved remote A2A switches differ
 * from the ones this run booted with (a change waiting for a restart). Absent
 * on the other channels, and when main could not read the saved switches.
 */
type RemoteA2ARuntimeFields = {
  restartPending?: boolean;
  /** The inbound receiver's loopback port this launch; null while it is not running. */
  receiverPort?: number | null;
};

type RemoteA2AStatusResult =
  | ({ ok: true; status: RemoteA2AActionStatus } & RemoteA2ARuntimeFields)
  | (RemoteA2AFailure & RemoteA2ARuntimeFields);

type RemoteA2AActionCall = {
  (action: "resume", taskHandle: string, userIntent: string): Promise<RemoteA2AStatusResult>;
  (action: "cancel" | "replay", taskHandle: string): Promise<RemoteA2AStatusResult>;
};

export type ProjectQueryOptions = {
  projectRoot?: string;
  projectName?: string;
  includeUnscoped?: boolean;
};

/** Host-owned metadata attached to a managed long-term memory. */
type MemoryEntry = {
  origin?: import("../../memory/memory-manager.js").MemoryOriginV1;
  filename: string;
  title: string;
  content: string;
  updatedAt?: string;
  projectRoot?: string;
  projectName?: string;
  id?: string;
  kind?: "preference" | "constraint" | "fact" | "goal" | "reference" | "note";
  state?: "active";
  source?: "user" | "assistant" | "import" | "capture";
  createdAt?: string;
  confirmedAt?: string;
  expiresAt?: string;
  pinned?: boolean;
};

/** A delete answers with a token its toast can undo with; a legacy note without an id has none. */
type MemoryDeleteResult =
  | { ok: true; undoToken?: string }
  | { ok: false; error: string };

type MemoryUndoIpcResult = MemoryUndoResult | { ok: false; error: "invalid-input" | "write-failed" };

type MemoryRestoreRetiredResult =
  | { ok: true; title: string }
  | { ok: false; error: "invalid-input" | "project-not-allowed" | "conflict" | "write-failed" | "unauthorized-frame" };

type LongTermMemoryConsolidationScopeResult = {
  status: "updated" | "up-to-date" | "empty";
  sourceCount: number;
  consolidatedAt?: string;
};

type LongTermMemoryConsolidationResult =
  | { ok: true; global: LongTermMemoryConsolidationScopeResult; project?: LongTermMemoryConsolidationScopeResult }
  | { ok: false; error: string };

export type PluginMarketplaceActionResult =
  | { ok: true; pluginId: string; uninstalled: true }
  | { ok: false; error: string; message?: string };

/** ask_user_question — one FIFO request main pushes to the composer dock. */
export type AskUserQuestionRequest = {
  id: string;
  sessionId: string;
  questions: Array<{
    question: string;
    choices: string[];
    recommendedIndex?: number;
    altIndices?: number[];
    allowMultiple?: boolean;
    /** Draws a free-text field as the last answer row. */
    allowFreeText?: boolean;
    placeholder?: string;
    summaryHint?: string;
  }>;
  createdAt: number;
};

export type AskUserQuestionResponse = {
  requestId: string;
  answers?: Array<{
    choice?: string;
    /** Multi-select selections (only set when the question allowMultiple). */
    choices?: string[];
    /** Typed answer (only set when the question allowFreeText). */
    freeText?: string;
  }>;
  dismissed?: boolean;
};

/** Everything preload assembles; the renderer sees it split between `window.aveApi` ({@link AveApi}) and `window.ave`. */
export type AvePreloadApi = {
  listWorkflowTemplates: () => Promise<WorkflowTemplateIpcResult<WorkflowTemplate[]>>;
  getWorkflowTemplate: (id: string) => Promise<WorkflowTemplateIpcResult<WorkflowTemplateRecord>>;
  getWorkflowTemplateProposal: (id: string) => Promise<WorkflowTemplateIpcResult<WorkflowTemplateProposal>>;
  draftWorkflowTemplate: (id: string | null, input: WorkflowTemplateDraftInput) => Promise<WorkflowTemplateIpcResult<WorkflowTemplateRecord>>;
  confirmWorkflowTemplate: (id: string, input: WorkflowTemplateConfirmInput) => Promise<WorkflowTemplateIpcResult<WorkflowTemplateConfirmResult>>;
  attachWorkflowTemplateSchedule: (input: ScheduleAttachmentRequest) => Promise<WorkflowTemplateIpcResult<ScheduleAttachment>>;
  detachWorkflowTemplateSchedule: (id: string) => Promise<WorkflowTemplateIpcResult<boolean>>;
  archiveWorkflowTemplate: (id: string) => Promise<WorkflowTemplateIpcResult<null>>;
  onWorkflowTemplatesChanged: (handler: () => void) => () => void;
  relaunchApp: () => Promise<import("../../shared/app-relaunch.js").AppRelaunchResult>;

  permission: AvePermissionApi;
  approval: AveApprovalApi;
  policy: AvePolicyApi;
  mcp: AveMcpApi;
  remoteA2a: {
    targets: () => Promise<
      | { ok: true; targets: Array<{ targetAgentId: number; label: string }> }
      | RemoteA2AFailure
    >;
    status: () => Promise<RemoteA2AStatusResult>;
    send: (targetAgentId: number, userIntent: string) => Promise<RemoteA2AStatusResult>;
    task: (taskHandle: string) => Promise<RemoteA2AStatusResult>;
    tasks: () => Promise<{ ok: true; tasks: RemoteA2AActionStatus[] } | RemoteA2AFailure>;
    action: RemoteA2AActionCall;
  };
  tailnetSharing: TailnetSharingOwnerApi;
  ownComputers: OwnComputersApi;
  tailnetObserver: TailnetObserverConfigApi;
  /** Git marketplace runtime: status, managed install, install progress. */
  gitRuntime: GitRuntimeApi;
  /** Git marketplace: sources, catalog, install plans and execution (design §13). */
  gitMarketplace: GitMarketplaceApi;
  pluginStudio: PluginStudioApi;
  /** Installed fonts, routine templates and broken packages. */
  installedContent: InstalledContentApi;
  telegramConnection: TelegramConnectionOwnerApi;
  /** Settings › Local API: install or remove the `ave` command. */
  cliCommand: CliCommandApi;
  /** Share an artifact by link. */
  artifactShare: ArtifactShareApi;

  notifyPluginTheme: (payload: {
    bundleId: string;
    shell: "light" | "dark";
    tokens: Record<string, string>;
  }) => Promise<{ ok: boolean; error?: string }>;
  getSettings: () => Promise<AppSettings>;
  getSettingsDefaults: () => Promise<AppSettings>;
  openSettingsFile: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Whether and how a new conversation gets its model by task. */
  orchestrator: () => Promise<import("../../shared/orchestrator.js").OrchestratorReadResult>;
  orchestratorSet: (settings: import("../../shared/orchestrator.js").OrchestratorSettings) => Promise<import("../../shared/orchestrator.js").OrchestratorSetResult>;
  /** Which model reads outside tool results first, and what it holds back. */
  safetyFilter: () => Promise<import("../../shared/safety-filter.js").SafetyFilterRead>;
  safetyFilterSet: (settings: import("../../shared/safety-filter.js").SafetyFilterSettings) => Promise<import("../../shared/safety-filter.js").SafetyFilterSet>;
  /** Saves the agent setup where the person says, without keys, addresses or consents. */
  agentSetupExport: () => Promise<import("../../shared/agent-setup-file.js").AgentSetupExport>;
  /** Reads a setup file the person picks. Nothing changes until the page writes it. */
  agentSetupImport: () => Promise<import("../../shared/agent-setup-file.js").AgentSetupImport>;
  heldResult: (result: { sessionId: string; id: string }) => Promise<import("../../shared/safety-filter.js").HeldResultRead>;
  /** Show the model a result that was held back, once, or keep it hidden. */
  heldResultAnswer: (result: { sessionId: string; id: string; answer: "shown" | "kept" }) => Promise<import("../../shared/safety-filter.js").HeldResultRead>;
  /** The route a row of the model list has now, with the address its messages go to. */
  chatRoute: (choice: import("../../shared/orchestrator.js").ConversationModelChoice) => Promise<import("../../shared/orchestrator.js").ChatRouteResult>;
  decisionModels: () => Promise<import("../../shared/decision-model.js").DecisionModelsReadResult>;
  /** Test the model with a fixed harmless question and save it when it answers. */
  decisionModelAdd: (model: import("../../shared/decision-model.js").DecisionModelDraft) => Promise<import("../../shared/decision-model.js").DecisionModelAddResult>;
  decisionModelCheck: (ref: import("../../shared/decision-model.js").DecisionModelRef) => Promise<import("../../shared/decision-model.js").DecisionModelCheckResult>;
  decisionModelRemove: (ref: import("../../shared/decision-model.js").DecisionModelRef, use: import("../../shared/decision-model.js").DecisionUse) => Promise<import("../../shared/decision-model.js").DecisionModelRemoveResult>;
  pickSettingsDirectory: () => Promise<{ ok: true; path: string | null } | { ok: false; error: string }>;
  updateSettings: (patch: DeepPartial<Omit<AppSettings, "llm"> & {
    llm: Omit<AppSettings["llm"], "modelListCache">;
  }>) => Promise<SettingsUpdateResult>;
  /** Settings paths the boot environment is forcing ON; presence only, never values. */
  envForcedSettings: () => Promise<readonly string[]>;
  /** True once in a run that reset a damaged settings file. */
  takeDamagedSettingsNotice: () => Promise<unknown>;
  revealDamagedSettings: () => Promise<unknown>;
  /** Hosts `telemetry.endpoint` may point at. Read-only: the bound, not a setting. */
  telemetryAllowedHosts: () => Promise<readonly string[]>;
  onSettingsUpdated: (handler: (settings: AppSettings) => void) => () => void;
  onSubscriptionRuntimeStatusUpdated: (
    handler: (event: SubscriptionRuntimeStatusUpdatedEvent) => void,
  ) => () => void;
  listPersonaPromptSummaries: () => Promise<{ prompts: Array<Pick<RolePreset, "id" | "name">> }>;
  listPersonaPrompts: () => Promise<{ prompts: RolePreset[]; templates: import("../../shared/agent-plugin-prompt.js").AgentPluginTemplatePrompt[] }>;
  savePersonaPrompt: (prompt: { id: string; name: string; systemPromptAdd: string }) => Promise<
    | { ok: true; prompt: RolePreset }
    | { ok: false; error: string }
  >;
  deletePersonaPrompt: (id: string) => Promise<
    | { ok: true; deleted: boolean }
    | { ok: false; error: string }
  >;
  onPersonaPromptsUpdated?: (handler: () => void) => () => void;
  setApiKey: (vendor: string, k: string) => Promise<{ ok: true }>;
  hasApiKey: (vendor?: string) => Promise<boolean>;
  deleteApiKey: (vendor: string) => Promise<{ ok: true }>;
  listLlmModels: (request: LlmModelListRequest) => Promise<LlmModelListResult>;

  /** `refresh` re-runs discovery instead of reusing main's settled status. */
  subscriptionRuntimeStatus: (provider: SubscriptionRuntimeId, options?: { refresh?: boolean }) => Promise<SubscriptionRuntimeStatusResult>;
  subscriptionChooseRuntime: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionForgetRuntime: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionVerifyRuntime: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionStartLogin: (provider: SubscriptionRuntimeId, method: SubscriptionLoginMethod) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionOpenLoginBrowser: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionCancelLogin: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  /** Dismiss the card's sign-in notice (ChatGPT plan usage). */
  subscriptionAcknowledgeNotice: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionLogout: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeActionResult>;
  subscriptionListModels: (provider: SubscriptionRuntimeId) => Promise<SubscriptionRuntimeModelsResult>;
  subscriptionUseForChat: (provider: SubscriptionRuntimeId, model?: string) => Promise<SubscriptionRuntimeStatusResult>;
  subscriptionUseApiForChat: () => Promise<
    | { ok: true }
    | { ok: false; error: SubscriptionRuntimeErrorCode }
  >;

  setWebApiKey: (provider: string, k: string) => Promise<{ ok: true }>;
  hasWebApiKey: (provider: string) => Promise<boolean>;
  deleteWebApiKey: (provider: string) => Promise<{ ok: true } | IpcErrorResult>;
  /**
   * Browser tabs for the agent browser tools (shared/browser-surface.ts):
   * bind a tab id to its guest <webview> after attach, revoke control on stop or user navigation,
   * and main's tab-op / agent-control events. Optional for test fixtures.
   */
  browserTabs?: import("../../shared/browser-surface.js").BrowserTabsApi;
  browserWorkspace?: import("../../shared/browser-workspace.js").BrowserWorkspaceApi;
  /** Report the browser/terminal tab the user is looking at (a hint for agent tools). */
  setActiveSurface?: (surface: ActiveWorkspaceSurface | null) => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Interactive PTY terminal (#1444, workspace rail). `spawn` is idempotent per
   * tab (a remount replays the scrollback rather than starting a fresh shell);
   * `onData` / `onExit` return unsubscribe functions (the onChatStream pattern).
   * Optional so test fixtures casting a partial object to AveApi keep compiling
   * — production preload always defines it.
   */
  terminal?: import("../../shared/terminal-session.js").TerminalApi;
  shellTasks?: import("../../shared/shell-tasks.js").DesktopShellTasksApi;
  /**
   * Side chat (workspace rail) — a second, independently-streaming chat session
   * driven by a dedicated ConversationLoop in main. `onStream` / `onFallback`
   * subscribe to the DEDICATED CHANNELS.sidechat.{stream,fallback} events (never
   * the main chat.stream), so a main-chat stream frame never reaches this
   * subscriber and vice versa. Optional so test fixtures casting a partial
   * object to AveApi keep compiling — production preload always defines it.
   */
  sideChat?: {
    onQueueUpdated: (handler: (state: import("../../shared/conversation-input-command.js").ConversationInputState) => void) => () => void;
    queueInput: (command: import("../../shared/conversation-input-command.js").ConversationInputCommand, sessionId: string, intent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<import("../../shared/conversation-input-command.js").ConversationInputReply>;
    listShellTasks: (expectedSessionId: string, outputFor?: string) => Promise<ShellTask[]>;
    controlShellTask: (expectedSessionId: string, action: ShellTaskAction, shellId?: string) => Promise<ShellTaskActionResult>;
    send: (
      input: string,
      attachments?: unknown[],
      /** The conversation this side chat belongs to — recorded at its first turn. */
      originSessionId?: string,
      /** Opaque correlation echoed in the user prelude and used for scoped cancellation. */
      sendRequestId?: string,
      /** The pane tab a pane's own chat is bound to; its tools default to that tab. */
      surface?: PaneChatSurface,
      /** The side chat the sending view shows; a turn never lands in a pane's chat by accident. */
      sessionId?: string,
      /** The turn's true origin. A user send carries its gesture's one-shot intent; absent, main treats the send as a queue drain. */
      origin?: { inputOrigin: "queue-auto" } | { inputOrigin: "user-keyboard"; userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot },
    ) => Promise<
      | { ok: true; result: unknown }
      | SideChatOperationFailure
    >;
    new: () => Promise<{ ok: true; sessionId: string } | SideChatOperationFailure>;
    load: (sessionId: string) => Promise<
      | { ok: true; sessionId: string; messages: SerializedHistoryMessage[]; savedDetailsCopy?: string }
      | (SideChatOperationFailure & { messages: SerializedHistoryMessage[] })
    >;
    /** Reads a child of the active side-chat session; optional only in partial fixtures. */
    getSubAgentTranscript?: (request: SubAgentTranscriptRequest) => Promise<SubAgentTranscriptResult>;
    abort: (sendRequestId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
    /** A pane chat's conversation and history, read without moving the side loop. */
    paneHistory: (tabId: string) => Promise<
      | { ok: true; sessionId: string | null; messages: SerializedHistoryMessage[] }
      | { ok: false; error: string }
    >;
    /** End a pane chat: `new` starts it afresh, `closed` also archives it. */
    endPaneChat: (tabId: string, reason: "new" | "closed") => Promise<
      | { ok: true; sessionId: string | null }
      | { ok: false; error: string }
    >;
    onStream: (handler: (event: ChatStreamEvent) => void) => () => void;
    onFallback: (handler: (payload: { from: string; to: string; streamId?: number }) => void) => () => void;
  };
  tour: TourApi;
  /**
   * Plugin onboarding proposals — the host asks each declared proposal once and
   * remembers the answer under `~/.ave/onboarding/proposals.json`. Both calls
   * stage the head of the remaining queue as an overlay card, so the renderer
   * never chooses which proposal comes next.
   */
  onboarding: {
    listPending: (locale: string) => Promise<
      | { ok: true; pending: PendingOnboardingProposal[] }
      | { ok: false; error: string; message: string }
    >;
    answer: (
      key: string,
      disposition: OnboardingProposalDisposition,
      locale: string,
    ) => Promise<
      | { ok: true; pending: PendingOnboardingProposal[] }
      | { ok: false; error: string; message: string }
    >;
  };
  documentEngine: DocumentEngineApi;
  localModels: import("../../shared/local-models.js").LocalModelsApi;
  /** Open an http(s) URL in the system browser. Main-side rejects any other scheme. */
  openExternalUrl: (url: string) => Promise<{
    ok: boolean;
    error?: string;
    protocol?: string;
    message?: string;
  }>;
  /** Claude Desktop config import. */
  previewClaudeDesktopMcpImport: (raw: string) => Promise<{
    entries: Array<{
      id: string;
      config: McpServerConfig;
      suspectedSecretEnvKeys: string[];
      warning?: string;
    }>;
    errors: Array<{ id: string; reason: string }>;
  }>;
  applyClaudeDesktopMcpImport: (payload: { raw: string; conflictPolicy?: "skip" | "overwrite" }) => Promise<
    | {
        ok: true;
        results: Array<
          | { id: string; action: "added" | "skipped-conflict" | "overwritten"; reason?: string; warning?: string }
          | { id: string; action: "failed"; failure: import("../../mcp/claude-desktop-import.js").ClaudeDesktopImportFailure; reason: string; warning?: string }
        >;
        parseErrors: Array<{ id: string; reason: string }>;
      }
    | { ok: false; error: string }
  >;

  /** Custom slash commands visible from this tile's session project. */
  chatListCustomCommands?: () => Promise<{ commands: import("../../shared/custom-command.js").CustomCommandEntry[] }>;
  captureUserKeyboardIntent: () => import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot;
  sendRoutineRequest: (input: string, userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<unknown>;
  chatSend: (
    input: string,
    attachments: import("../../engine/llm/types.js").UserContentPart[] | undefined,
    inputOrigin: ChatSendInputOrigin,
    userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot,
    personaPromptId?: string,
    options?: ChatSendOptions,
  ) => Promise<unknown>;
  /** `userIntent` is the composer gesture's one-shot keyboard intent; without a valid one main queues the text as another principal's. */
  chatGuide: (input: string, userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot, appSource?: string) => Promise<unknown>;
  onChatQueueUpdated: (handler: (state: import("../../shared/conversation-input-command.js").ConversationInputState) => void) => () => void;
  chatQueueInput: (command: import("../../shared/conversation-input-command.js").ConversationInputCommand, intent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<import("../../shared/conversation-input-command.js").ConversationInputReply>;
  chatNew: (project?: { projectRoot?: string; projectName?: string }, options?: import("../../shared/chat-history-types.js").ChatNewOptions) => Promise<import("../../shared/chat-history-types.js").ChatNewReply>;
  chatSessions: (opts?: SessionListQuery) => Promise<SessionListResult>;
  /** Conversation rows or pins changed outside this renderer (the app-control API); refetch the list and pins. */
  /** On the screen of a paired computer: whether this conversation waits for a card that is answered at the opened one. */
  onChatWaitsAtComputer?: (handler: (state: { waiting: boolean }) => void) => () => void;
  /** A tile of this window lost its conversation to another computer, or got one from there: what it shows has to be read again. */
  onChatGroupMoved?: (handler: (moved: import("../../shared/chat-history-types.js").ChatGroupMoved) => void) => () => void;
  onChatSessionsChanged: (handler: () => void) => () => void;
  /** Conversations deleted outside this renderer (the app-control API); close what showed them, as a sidebar delete does. */
  onChatSessionsDeleted: (handler: (event: import("../../shared/app-control-events.js").ChatSessionsDeletedEvent) => void) => () => void;
  /** A project removed outside this renderer (the app-control API); close what pointed at it, as a sidebar remove does. */
  onWorkspaceRootRemoved: (handler: (event: import("../../shared/app-control-events.js").WorkspaceRootRemovedEvent) => void) => () => void;
  onChatStream: (h: (e: ChatStreamEvent) => void) => () => void;
  /**
   * One tiled chat group's view of the per-conversation channels.
   *
   * A tile passes this where it would otherwise pass the api, so nothing below
   * it has to know about groups — its calls already name the right
   * conversation, and its stream subscription only sees that group's frames.
   * See docs/design/tiled-chat-groups.md.
   */
  /**
   * One tile's view of the per-conversation channels. It rebinds those
   * channels only — settings, plugins and the rest are window-wide — so a
   * tile layers it over the base surface (`{ ...api, ...api.chatGroup(id) }`).
   */
  chatGroup?: (chatGroupId: string) => Partial<AveApi>;
  /**
   * Let go of this group's conversation in main. Sent when its tile closes;
   * the primary group refuses it.
   */
  chatGroupRelease: () => Promise<{ ok: boolean; released?: boolean; error?: string }>;
  /** The model of this group's conversation, why it was picked, and the person's own choice for it. */
  chatConversationModel: () => Promise<import("../../shared/conversation-model.js").ConversationModelReadResult>;
  chatConversationModelSet: (request: import("../../shared/conversation-model.js").ConversationModelRequest) => Promise<import("../../shared/conversation-model.js").ConversationModelSetResult>;
  onChatConversationModelChanged: (h: () => void) => () => void;
  /** `cause`: the orchestrator moved the conversation up; without one, the model could not be reached. */
  onChatFallback: (h: (payload: { from: string; to: string; streamId?: number }) => void) => () => void;
  /** Resolves to the refusal reply, never a history, when main refuses the sender. */
  chatGetHistory: () => Promise<LiveChatHistoryReply>;
  transcriptTransfer?: import("../../shared/transcript-blocks.js").Transfer;
  chatMainActiveState: () => Promise<{ mainActiveSessionId: string | null; mainActiveMode: "resume" | "fresh"; updatedAt: string } | null>;
  chatSessionHistory: (sessionId: string, before?: string) => Promise<SavedChatHistory>;
  /**
   * Replace one user message and re-run the conversation from it. `messageId`
   * is the row's durable identity (see ChatEntry.messageId) — a position would
   * name a different row after the next compaction.
   */
  chatEditResend: (messageId: string, newText: string, userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Restore conversation, native file-tool edits, or both before this user
   * message. Omitted mode restores conversation only: the message and later
   * rows are discarded and its input is returned for the composer. Code-only
   * restore keeps the conversation intact.
   */
  chatRewindTo: (messageId: string, mode?: RewindMode) => Promise<RewindResult>;
  chatGetTurnReview: (expectedSessionId: string) => Promise<TurnReviewResult>;
  /** Keep or undo the latest turn's changes for a hunk, a file or the whole turn; resolves with the review afterwards. */
  chatDecideTurnReview: (expectedSessionId: string, decision: import("../../shared/turn-change-review.js").TurnReviewDecisionRequest) => Promise<TurnReviewResult>;
  /** Branch into a new session up to and including `messageId`; omit it to branch the whole conversation. */
  chatFork: (messageId?: string) => Promise<{ ok: boolean; sessionId: string | null; error?: string }>;
  chatContinueLastUser: (sessionId: string, authority?: import("../../shared/chat-origin.js").ContinueAuthority) => Promise<{ ok: boolean; error?: string }>;
  chatRetryEffort: (opts?: { thinkingBudgetTokens?: number; enableThinking?: boolean }, userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<{ ok: boolean; error?: string; notice?: typeof import("../../shared/chat-origin.js").RETRY_STEERING_NOT_RESENT }>;
  /** `sessionId` targets a conversation other than the loaded one. */
  chatExport: (format: "markdown" | "json", sessionId?: string) => Promise<{ ok: boolean; filePath?: string; canceled?: boolean; error?: string }>;
  /** Row-level conversation edits. Each field is optional; omitted means unchanged. */
  chatSessionUpdate: (payload: {
    sessionId: string;
    title?: string;
    archived?: boolean;
    unread?: boolean;
  }) => Promise<{ ok: true } | { ok: false; error?: string }>;
  chatSessionDelete: (sessionId: string) => Promise<ChatSessionDeleteResult>;
  chatSessionDeleteMany: (sessionIds: string[]) => Promise<ChatSessionBulkDeleteResult>;
  /** Reverse of chatExport. Always creates a brand-new session (never overwrites). */
  chatImport: () => Promise<
    { ok: true; sessionId: string; messageCount: number } | { ok: false; error?: string; canceled?: boolean }
  >;
  /** `focus` steers what the summary keeps (`/compact <focus>`). */
  chatCompact: (focus?: string) => Promise<{ compacted: boolean; compactedAt: string | null; summary: string; removedMessageCount: number }>;
  /** `take` also brings a conversation here that is open on a paired computer or in a tile this page no longer has. */
  chatSessionResume: (sessionId: string, options?: { take: boolean }) => Promise<{
    ok: boolean; compacted: boolean; compactedAt: string | null; removedMessageCount: number;
    error?: string;
    /** The chat's saved details were damaged: where the copy of them is. */
    savedDetailsCopy?: string;
    /** On `session-open-in-other-group`: the chat group whose loop holds the session. */
    holderChatGroupId?: string;
    /** On the same refusal: the paired computer that has it open. */
    heldBy?: string;
    /** The live conversation came from another tile; this tile is told to read itself again. */
    moved?: boolean;
  }>;
  // Checkpoint view and explicit branch actions.
  // Note: enter/branch return discriminated unions without `ok`; exit follows the
  // standard { ok: boolean } pattern. Callers guard with `"error" in result`.
  chatEnterCheckpointView: (sessionId: string, compactNum: number) => Promise<{ messageIndexAtCreation: number } | { error: string }>;
  chatExitCheckpointView: () => Promise<{ ok: boolean }>;
  chatBranchFromCheckpoint: (sessionId: string, compactNum: number, userIntent?: import("../../shared/chat-origin.js").UserKeyboardIntentSnapshot) => Promise<{
    newSessionId: string;
    lastMessageRole: "user" | "assistant" | "tool_result" | null;
    shouldAutoContinue: boolean;
    /** Present when the click's gesture was verified: the single-use grant the auto-continue spends. */
    branchContinuation?: string;
  } | { error: string }>;
  chatAbort: () => Promise<{ ok: boolean }>;
  chatListShellTasks: (expectedSessionId: string, outputFor?: string) => Promise<ShellTask[]>;
  chatControlShellTask: (expectedSessionId: string, action: ShellTaskAction, shellId?: string) => Promise<ShellTaskActionResult>;
  /** Lazy-load in-session verbatim content for a compacted tool_result.
   * Returns null when: session changed, toolUseId not found, verbatim
   * already flushed to disk stub, or meta.compactedAt was never set. lineCount
   * is pre-computed server-side. */
  chatGetVerbatimToolResult: (
    sessionId: string,
    toolUseId: string,
  ) => Promise<{ content: string; lineCount: number } | null>;
  /** Lazy-load the isolated child-session transcript for a sub-agent row. */
  chatGetSubAgentTranscript?: (opts: SubAgentTranscriptRequest) => Promise<SubAgentTranscriptResult>;
  /** The host-computed line diff of one write_file, edit_file or multi_edit call, for its chat card.
   * Null when none is stored (older sessions, cleaned caches) or an id is invalid. */
  chatGetWriteDiff: (
    sessionId: string,
    toolUseId: string,
  ) => Promise<import("../../shared/line-diff.js").WriteDiffRecord | null>;
  starredList: () => Promise<Array<{ id: string; sessionId: string; messageIndex: number; role: string; text: string; starredAt: string }>>;
  starredAdd: (entry: { sessionId?: string; messageIndex: number; role: string; text: string }) => Promise<{ ok: boolean; entry?: { id: string; sessionId: string; messageIndex: number; role: string; text: string; starredAt: string } }>;
  starredRemove: (opts: { id?: string; sessionId?: string; messageIndex?: number }) => Promise<{ ok: boolean }>;
  memoryMap: MemoryMapApi;
  skillMemory: SkillMemoryApi;
  memoryGetDetail: (id: string, opts?: ProjectQueryOptions, contentRevision?: string) => Promise<MemoryDetailResult>;
  memoryGetSummaries: (opts?: ProjectQueryOptions) => Promise<MemorySummariesResult>;

  memoryDeleteEntry: (f: string, opts?: ProjectQueryOptions) => Promise<MemoryDeleteResult>;
  memoryUndo: (token: string) => Promise<MemoryUndoIpcResult>;
  /** Restore a memory the memory manager retired, by the retired file the panel's summaries listed. */
  memoryRestoreRetired: (retiredFile: string, opts?: ProjectQueryOptions) => Promise<MemoryRestoreRetiredResult>;
  onMemorySaveResult: (handler: (event: MemorySaveResultEvent) => void) => () => void;
  memorySearchEntries: (q: string, opts?: ProjectQueryOptions) => Promise<Array<MemoryEntry & { excerpt: string }>>;
  memoryGetIndex: (opts?: ProjectQueryOptions) => Promise<string>;
  memoryUpdateIndexIfUnchanged: (expectedContent: string, nextContent: string) => Promise<boolean>;
  memoryUpdateIndexSections: (sections: { urgentMemory?: string; references?: string }) => Promise<unknown>;
  memoryListSessions: (opts?: ProjectQueryOptions) => Promise<Array<{ sessionId: string; title?: string; matchedMessage: string; timestamp: string }>>;
  memorySearchSessions: (q: string, opts?: ProjectQueryOptions, intent?: "join") => Promise<
    Array<{ sessionId: string; title?: string; matchedMessage: string; timestamp: string }> | SessionSearchUnanswered | { deferred: true }
  >;
  memoryGetAgentsMd: () => Promise<import("../../shared/agents-md-contract.js").AgentsMdGetResult>;
  memoryUpdateAgentsMd: (baseline: string, content: string) => Promise<import("../../shared/agents-md-contract.js").AgentsMdSaveResult>;
  memoryGetUserPrefs: () => Promise<string>;
  memoryUpdateUserPrefs: (content: string) => Promise<unknown>;
  memoryRefreshUserPrefs: () => Promise<
    | {
        ok: true;
        content: string;
        refreshedAt?: string;
        sources?: string[];
      }
    | { ok: false; error: string }
  >;
  /** `~/.ave` reference docs: pending packaged offers. */
  homeDocsStatus: () => Promise<HomeDocsStatus>;
  memoryRefreshLongTerm: () => Promise<LongTermMemoryConsolidationResult>;
  listAgentProfiles: () => Promise<{ agents: AssistantAgentSummary[] }>;
  listSkills: () => Promise<{ skills: AssistantSkillSummary[] }>;
  listPluginUiExtensions: () => Promise<PluginUiExtension[]>;
  callPluginMethod: (
    m: string,
    p?: unknown,
    options?: { userAction?: boolean; operationGrantToken?: string },
  ) => Promise<unknown>;
  /** AVE_E2E-only generation/Skill/tool/Hook projection; production fails closed. */
  e2ePluginBundleSnapshot: (
    pluginId: string,
    skillLocalId: string,
    hookProbeToolName: string,
  ) => Promise<unknown>;
  listPluginCards: () => Promise<PluginCardSummary[]>;
  /** Whether the record of installed extensions can be read; without it an empty card list does not mean that nothing is installed. */
  getPluginRegistryState: () => Promise<{ state: import("../../contract/app-contract.js").PluginRegistryState }>;
  pluginDirectoryReadGrants: (input: import("../../shared/plugin-directory-read-settings.js").PluginDirectoryReadSettingsRequest) =>
    Promise<import("../../shared/plugin-directory-read-settings.js").PluginDirectoryReadSettingsResult>;
  listPluginContributionTrust: (pluginId?: string) => Promise<
    | { ok: true; rows: PluginContributionTrustRow[] }
    | { ok: false; error: string }
  >;
  /**
   * Approve an installed bundled component or revoke an installed or local component. An approval carries the
   * reviewed row's `generationId` and `approvalDigest` (design §18.7.5); a
   * revoke carries neither. A row that changed since it was listed answers
   * `contribution-trust-review-stale`.
   */
  setPluginContributionTrust: (input: {
    pluginId: string;
    localId: string;
    kind: "hook" | "mcpServer";
    approved: boolean;
    generationId?: string;
    approvalDigest?: string | null;
  }) => Promise<
    | { ok: true; pluginId: string; localId: string; kind: "hook" | "mcpServer"; approved: boolean }
    | { ok: false; error: string; message?: string }
  >;
  /** What the running plugin does by itself; `allowedWork` is the part already allowed, and `reviewSha256` is null when nothing can allow it (nothing declared, or no pinned source). */
  getPluginBackgroundEffects: (pluginId: string) => Promise<
    | { ok: true; pluginId: string; name: string; reviewSha256: string | null; declared: boolean; approved: boolean; work: PluginBackgroundWork; allowedWork: PluginBackgroundWork | null }
    | { ok: false; error: string }
  >;
  /** Approve the reviewed background effects; a source or scope that changed since review answers `background-effects-review-stale`. */
  approvePluginBackgroundEffects: (input: { pluginId: string; reviewSha256: string }) => Promise<
    | { ok: true; pluginId: string; reviewSha256: string }
    | { ok: false; error: string }
  >;
  /**
   * Toggle a plugin active/inactive. Disable retires and unloads the active
   * generation; re-enable re-verifies the receipt and activates a fresh one.
   */
  retryPluginStart: (pluginId: string) => Promise<import("../../contract/app-contract.js").PluginRetryStartResult>;
  setPluginEnabled: (
    pluginId: string,
    enabled: boolean,
  ) => Promise<
    | { ok: true; pluginId: string; enabled: boolean }
    | { ok: false; error: string; message: string }
  >;
  // routine_schedule — persistent routine list + lifecycle
  listScheduleRunRecords: (sessionId: string) => Promise<import("../../shared/routines-types.js").ScheduleChatRecordsResult>;
  listRoutines: (filter?: { projectRoot?: string; targetSessionId?: string; includeCompletedConnected?: boolean }) => Promise<import("../../shared/routines-types.js").RoutineListResult>;

  removeRoutine: (id: string) => Promise<{ ok: boolean; error?: string }>;
  triggerRoutineNow: (id: string, expectedChatId?: string) => Promise<{ ok: boolean; error?: string }>;
  listPendingRoutineResults: () => Promise<import("../../shared/routines-types.js").RoutineFiredPayload[]>;
  acknowledgeRoutineResult: (routineId: string, firedAt: string) => Promise<{ ok: boolean; error?: string }>;
  /** Clear the failure of the fire at `failureFiredAt`; `routine-failure-stale` when a newer failure replaced it. */
  acknowledgeRoutineFailure: (routineId: string, failureFiredAt: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  addRoutine: (
    input: Omit<import("../../shared/routines-types.js").AddRoutineInput, "createdBy">,
  ) => Promise<
    | { ok: true; routine: import("../../shared/routines-types.js").RoutineRecord }
    | { ok: false; error: string }
  >;
  // Schedule panel: user edit, reversible pause, and the grids' projected occurrences plus past runs.
  updateRoutine: (
    id: string,
    patch: import("../../shared/routines-types.js").RoutineEditPatch,
  ) => Promise<{ ok: true; routine: import("../../shared/routines-types.js").RoutineRecord } | { ok: false; error: string }>;
  pauseRoutine: (id: string) => Promise<{ ok: true; routine: import("../../shared/routines-types.js").RoutineRecord } | { ok: false; error: string }>;
  resumeRoutine: (id: string) => Promise<{ ok: true; routine: import("../../shared/routines-types.js").RoutineRecord } | { ok: false; error: string }>;
  listRoutineOccurrences: (query: { projectRoot?: string; from: string; to: string }) => Promise<import("../../shared/routines-types.js").RoutineOccurrencesResult>;
  onRoutinesChanged: (handler: () => void) => () => void;
  onRoutineFired: (
    handler: (event: import("../../shared/routines-types.js").RoutineFiredPayload) => void,
  ) => () => void;
  // Routine running indicator
  // Enriched payload includes title+firedAt so renderer can push OverlayItem immediately
  onRoutineRunningStarted: (handler: (payload: { routineId: string; firedAt: string; title: string }) => void) => () => void;
  onRoutineRunningFinished: (handler: (routineId: string) => void) => () => void;
  // failed: clears running:true stuck OverlayItem when the LLM session throws
  onRoutineFailed: (handler: (event: { routineId: string; error: string }) => void) => () => void;
  // Overlay IPC bridges
  // ─── Observability + privacy surfaces ─────────────────────────────────
  diagnostics: {
    /** Build a redacted diagnostics ZIP and save via native dialog. */
    export: (opts?: { dateFrom?: string; dateTo?: string; includeCrashDumps?: boolean }) => Promise<unknown>;
    /** Crash-dump metadata (filename/time/size). */
    crashList: () => Promise<unknown>;
  };
  logs: {
    /** Recent N redacted log lines, optional level filter. */
    tail: (args?: { lines?: number; level?: string }) => Promise<unknown>;
  };
  /** The same store `window.ave.userApproval` fronts. */
  userApproval: AveUserApprovalApi;

  onOverlayShow: (handler: (item: import("./context/OverlayContext.js").OverlayItem) => void) => () => void;

  onOverlayDismiss: (handler: (id: string) => void) => () => void;
  /** Plugin alert cards: report the user's answer, and pull the cards staged before this window listened. */
  alerts?: {
    removePredecessor: (kindKey: string) => Promise<import("../../shared/alerts-types.js").RemoveAlertPredecessorResult>;
    listKinds: () => Promise<import("../../shared/alerts-types.js").AlertKindRow[]>;
    setKind: (kindKey: string, patch: import("../../shared/alerts-types.js").AlertKindPatch) => Promise<import("../../shared/alerts-types.js").SetAlertKindResult>;
    setOsNotificationsEnabled: (enabled: boolean) => Promise<import("../../shared/alerts-types.js").SetAlertOsNotificationsResult>;
    onKindsChanged: (handler: () => void) => () => void;
    cardClosed: (alertId: string, reason: import("../../shared/alerts-types.js").AlertCardClosedReason) => Promise<{ ok: boolean; error?: string }>;
    listOpen: () => Promise<import("../../shared/alerts-types.js").AlertCard[]>;
  };

  // ─── Work Board — personal board CRUD + lifecycle ───
  // Result envelopes are the store's discriminated `status` unions (or
  // `{ ok:false, error }` for unauthorized-frame / no-store). Shared types come
  // from the renderer-safe `shared/work-board-types.js` (no Node built-ins).
  setWorkBoardProjectScope: (root: string | undefined) => Promise<boolean>;
  openWorkBoardJoin: (itemId: number, input: Omit<import("../../shared/work-board-types.js").StageJoinDecideInput, "decision">) =>
    Promise<OpenJoinIpcResult | { ok: false; error: string }>;
  listWorkBoard: (
    filter?: import("../../shared/work-board-types.js").WorkItemListFilter,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemListResult
    | { ok: false; error: string }
  >;
  getWorkBoardItem: (
    id: number,
    runId?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemGetResult
    | { ok: false; error: string }
  >;
  addWorkBoardItem: (
    input: import("../../shared/work-board-types.js").WorkItemCreateInput,
    launch?: import("../../shared/work-board-types.js").TemplateRunRequest,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemCreateResult
    | { ok: false; error: string }
  >;
  updateWorkBoardItem: (
    id: number,
    patch: import("../../shared/work-board-types.js").WorkItemUpdateInput,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemUpdateResult
    | { ok: false; error: string }
  >;
  transitionWorkBoardItem: (
    id: number,
    to: import("../../shared/work-board-types.js").WorkItemStatusStored,
    expectedRevision?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemTransitionResult
    | { ok: false; error: string }
  >;
  completeWorkBoardItem: (
    id: number,
    expectedRevision?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemCompleteResult
    | { ok: false; error: string }
  >;
  reopenWorkBoardItem: (
    id: number,
    expectedRevision?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemReopenResult
    | { ok: false; error: string }
  >;
  /** `target.revision`: delete the listed row `id` only while it is as its card showed it. `target.invalidRow`, with a null id: delete the
   * one entry of the board file that does not validate that its invalid card shows. */
  removeWorkBoardItem: (
    id: number | null,
    target?: import("../../shared/work-board-types.js").WorkItemDeleteTarget,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemDeleteResult
    | import("../../shared/work-board-types.js").WorkBoardEntryDeleteResult
    | { ok: false; error: string }
  >;
  /** Clear the row `id` shown `template-run-not-found`, only while it is as its card showed it (`revision`) and names `runId`. */
  clearWorkBoardRun: (
    id: number,
    target: { revision: string; runId: string },
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemUpdateResult
    | { ok: false; error: string }
  >;
  // Board view live refresh: emitted after any successful board mutation so the
  // renderer re-lists without polling.
  onWorkBoardItemChanged: (
    handler: (payload: import("../../shared/work-board-types.js").WorkItemChangedEventPayload) => void,
  ) => () => void;
  // Agent-orchestration run: kick off plan→approve→execute for one item. The
  // promise resolves with the terminal run result; live phase + coarse marker
  // updates flow over the on* subscriptions below. `opts.agentName` selects a
  // named agent profile (drives the child model for both phases).
  runWorkBoardItem: (
    id: number,
    opts?: { agentName?: string; template?: import("../../shared/work-board-types.js").TemplateRunRequest },
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkItemRunResult
    | { ok: false; error: string }
  >;
  // Generate a daily / weekly personal work report (markdown) from the board
  // state + activity log + learned memory.
  generateWorkBoardReport?: (
    kind: "daily" | "weekly",
    input?: { date?: string; weekIso?: string; weekOffset?: number; projectRoot?: string; includeUnscoped?: boolean },
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkBoardReportResult
    | { ok: false; error: string }
  >;
  // Run the daily / weekly briefing — the reports surface in the opposite
  // direction. It surveys the user's work and files what it found onto the
  // board as proposals, resolving with the ids of the cards it wrote.
  runWorkBoardBriefing?: (
    kind: import("../../shared/work-board-types.js").WorkBoardBriefingKind,
    projectRoot?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkBoardBriefingResult
    | { ok: false; error: string }
  >;

  acceptWorkProposal?: (
    proposalId: string,
    projectRoot?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkProposalAcceptResult
    | { ok: false; error: string }
  >;
  dismissWorkProposal?: (
    proposalId: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkProposalDismissResult
    | { ok: false; error: string }
  >;

  // Work-level decisions ("확인 필요") for one project, or for every authorized project, plus the all-project badge total.
  // Tool-execution approvals are not included.
  listWorkApprovals?: (
    opts?: { projectRoot?: string } | { allProjects: true },
  ) => Promise<
    | import("../../shared/work-approvals-types.js").WorkApprovalListResult
    | { ok: false; error: string }
  >;
  // A source of work approvals changed; re-list. No payload.
  onWorkApprovalsChanged?: (handler: () => void) => () => void;
  // Read a past run's persisted transcript (plan+execute conversation) for the
  // run-history view. Resolves with the ordered events (empty when absent).
  getWorkBoardRunTranscript?: (
    itemId: number,
    runId: string,
  ) => Promise<
    | { events: import("../../shared/work-board-types.js").RunTranscriptEvent[] }
    | { ok: false; error: string }
  >;
  // Steer or stop a running execution (local user only: a consumed keyboard
  // gesture, permission-decision-tree.md S→T). The host picks the execute child;
  // the steer text reaches it as host-fenced guidance at its next round boundary.
  steerWorkBoardRun?: (
    itemId: number,
    text: string,
    stageId?: string,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkBoardSteerIpcResult
    | { ok: false; error: string }
  >;
  decideWorkPlan: (
    itemId: number,
    input: import("../../shared/work-board-types.js").WorkPlanDecideInput,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkPlanDecideIpcResult
    | { ok: false; error: string }
  >;
  decideWorkStage: (
    itemId: number,
    input: import("../../shared/work-board-types.js").StageGateDecideInput,
  ) => Promise<
    | import("../../shared/work-board-types.js").StageGateDecideIpcResult
    | { ok: false; error: string }
  >;
  decideWorkJoin: (
    itemId: number,
    input: import("../../shared/work-board-types.js").StageJoinDecideInput,
  ) => Promise<
    | import("../../shared/work-board-types.js").StageJoinDecideIpcResult
    | { ok: false; error: string }
  >;
  retryWorkStageOutput: (
    itemId: number, input: import("../../shared/work-board-types.js").StageOutputRetryInput,
  ) => Promise<import("../../shared/work-board-types.js").StageOutputRetryIpcResult | { ok: false; error: string }>;
  retryWorkStage: (
    itemId: number,
    input: import("../../shared/work-board-types.js").StageRetryInput,
  ) => Promise<
    | import("../../shared/work-board-types.js").StageRetryIpcResult
    | { ok: false; error: string }
  >;
  cancelWorkBoardRun?: (
    itemId: number,
  ) => Promise<
    | import("../../shared/work-board-types.js").WorkBoardCancelIpcResult
    | { ok: false; error: string }
  >;
  // Live per-phase progress for an in-flight run. Payload === the engine's
  // WorkBoardRunEvent (aliased RunProgressEventPayload).
  onWorkBoardRunProgress: (
    handler: (payload: import("../../shared/work-board-types.js").RunProgressEventPayload) => void,
  ) => () => void;
  // Coarse markers so the renderer can set/clear a per-item running indicator
  // without re-listing.
  onWorkBoardRunStarted: (
    /** `resumed`: a plan decision continued an existing run, so its earlier turns stay. */
    handler: (payload: { itemId: number; at: string; resumed?: true }) => void,
  ) => () => void;
  onWorkBoardRunFinished: (
    handler: (payload: {
      itemId: number;
      /** For a template run: the state it went quiet in, which may already be past a gate. Gate state comes from events. */
      status: import("../../shared/work-board-types.js").WorkItemRunResult["status"];
      at: string;
    }) => void,
  ) => () => void;
  onWorkBoardRunFailed: (
    handler: (payload: { itemId: number; reason: string; at: string }) => void,
  ) => () => void;
  /** Installed packages whose bound source offers a newer version (design §7.3). */
  onMarketplaceUpdatesAvailable: (h: (updates: PackageUpdateView[]) => void) => () => void;
  /**
   * Marketplace announcement stream — the host pushes the currently-active,
   * not-yet-dismissed announcements whenever the announcement poller runs.
   * The renderer shows them in a banner and persists dismissals via
   * `updateSettings({ marketplace: { dismissedAnnouncementIds } })`.
   */
  onMarketplaceAnnouncements: (h: (announcements: MarketplaceAnnouncementPayload) => void) => () => void;
  /**
   * App auto-update state stream — emitted by the main process whenever
   * the updater state changes (available → downloading → downloaded).
   * Renderer renders a permanent badge next to the Home button based on
   * this state. Download is user-gated (badge click) — see `downloadAppUpdate`.
   *
   * Both this method and `getAppUpdateState` reference the SoT
   * `UpdateState` union from `src/shared/update-state.ts` — never inline
   * the discriminated literals here (Field-Addition Sweep rule).
   */
  onAppUpdateState: (
    handler: (state: import("../../shared/update-state.js").UpdateState) => void,
  ) => () => void;
  /** Late-mount sync: fetch the last broadcasted state. */
  getAppUpdateState: () => Promise<import("../../shared/update-state.js").UpdateState>;
  checkForAppUpdates: () => Promise<import("../../shared/restart-settings.js").AppUpdateCheckResult>;
  /** Trigger download. Valid only when state is "available". */
  downloadAppUpdate: () => Promise<{ ok: boolean; reason?: string }>;
  /** Quit & install after main-owned native confirmation. Valid only when state is "downloaded". */
  installAppUpdate: () => Promise<{ ok: boolean; reason?: string }>;
  /** Hide the current available/downloaded app update until a newer version appears. */
  skipAppUpdate: () => Promise<{ ok: boolean; reason?: string }>;
  onBootstrapStatus: (h: (status: AppBootstrapStatus) => void) => () => void;
  /**
   * Late-mount sync for `onBootstrapStatus`: on a cold boot the whole status
   * sequence is emitted before this renderer exists, so the subscription alone
   * never sees it. `null` when the host has reported nothing yet.
   */
  getBootstrapStatus: () => Promise<AppBootstrapStatus | null>;
  retryBootstrap: () => Promise<{ ok: true } | { ok: false; error: string }>;
  onPluginInstallResult: (h: (payload: PluginInstallResultPayload) => void) => () => void;
  onPluginUninstallResult: (h: (payload: { slug: string; success: boolean; error?: string }) => void) => () => void;
  /** #1176 — plugin active/inactive toggled (this surface or another). */
  onPluginEnabledChanged?: (h: (payload: { pluginId: string; enabled: boolean }) => void) => () => void;
  /** Fires after a loaded plugin runtime is restarted/reloaded without a full app restart. */
  onPluginRuntimeUpdated?: (h: (payload: { pluginId: string }) => void) => () => void;

  /**
   * Dev-only: open a folder picker and install a local plugin directory.
   *
   * Return shape:
   *   - `null` — the user cancelled the folder picker. NOT an error.
   *   - `{ pluginId, installed: true }` — install succeeded.
   *   - throws — auth/dev-mode/IO error. Callers must catch + surface as a
   *     toast/alert; collapsing the error into `null` would hide failures.
   */
  getRuntimeCounts: () => Promise<{ tools: number; plugins: number; mcps: number }>;

  getModelCatalog: () => Promise<ModelCatalogIpcResult>;

  /** System facts and reduced log lines for a problem report the person posts themselves. */
  getErrorReportContext: (scope: import("../../shared/error-report.js").ErrorReportScope, at?: number)
    => Promise<import("../../shared/error-report.js").ErrorReportContextResult>;

  getAppInfo: () => Promise<{
    version: string;
    electronVersion: string;
    nodeVersion: string;
    chromeVersion: string;
    v8Version: string;
    platform: NodeJS.Platform;
    arch: string;
    userDataPath: string;
  } & import("../../shared/restart-settings.js").BootSettingsSnapshot>;
  onViewActivate: (h: (k: string, settingsTab?: string) => void) => () => void;

  getUsageRange: (opts: UsageRangeOptions) => Promise<UsageSummaryShape>;
  getUsageDailySummary: (input: UsageDailySummaryInput) => Promise<UsageDailySummaryResult>;
  /** The price corrections in force; untrusted until `normalizePricingOverrides` reads it. */
  getPricingOverrides: () => Promise<unknown>;
  exportUsageCsv: (rows: Array<Record<string, string | number>>) => Promise<{ ok: boolean; filePath?: string; canceled?: boolean }>;
  plugins: {
    getPerfStats: () => Promise<Record<string, PluginPerfStats>>;
  };
  // Workflow tools — routines
  onAskUserQuestion: (h: (req: AskUserQuestionRequest) => void) => () => void;
  respondAskUserQuestion: (response: AskUserQuestionResponse) => Promise<{ ok: boolean; error?: string }>;
  /** Questions still waiting that were sent before this renderer subscribed. */
  listPendingAskUserQuestions?: () => Promise<AskUserQuestionRequest[]>;
  /** Renderer is notified when the gate's 5-minute timeout fires. */
  onAskUserQuestionTimeout?: (
    h: (payload: { requestId: string }) => void,
  ) => () => void;
  listSessionTasks: (sessionId: string) => Promise<SessionTaskItem[]>;
  clearSessionTasks: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  onSessionTasksChanged: (
    h: (payload: {
      sessionId: string;
      items: SessionTaskItem[];
    }) => void,
  ) => () => void;
  getSessionGoal: (sessionId: string) => Promise<SessionGoal | null>;
  pauseSessionGoal: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  resumeSessionGoal: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  clearSessionGoal: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  onSessionGoalChanged: (
    h: (payload: { sessionId: string; goal: SessionGoal | null }) => void,
  ) => () => void;
  onAgentSpawnEvent: (
    h: (event: AgentSpawnEvent<ChatEntry>) => void,
  ) => () => void;
  onSkillLoaded: (
    h: (event: {
      name: string;
      description: string;
      sessionId: string;
    }) => void,
  ) => () => void;
  // ─── Notifications (#260) ────────────────────────
  onNotificationToast?: (h: (payload: NotificationToastPayload) => void) => () => void;
  onNotificationClicked?: (h: (payload: NotificationClickPayload) => void) => () => void;
  notifyClick?: (payload: NotificationClickPayload) => Promise<{ ok: boolean }>;
  /** `gone` when the file is no longer there; `null` for a notice that has none. */
  revealNoticeFile?: (id: string) => Promise<"shown" | "gone" | null>;

  /**
   * Dev tools bridge — only useful in non-production NODE_ENV. Renderer
   * floating panel uses these to adjust token preflight threshold at
   * runtime. production builds reject set/get with `production-disabled`.
   */
  dev: {
    setPreflightOverride: (tokens: number | null) => Promise<
      { ok: true; value: number | null } | { ok: false; error: string }
    >;
    getPreflightStatus: () => Promise<
      | { ok: true; runtimeOverride: number | null; envOverride: number | null; effective: number; provider: string; model: string }
      | { ok: false; error: string }
    >;
    /** Present only in the E2E runtime: an empty renderer -> main round trip for the IPC latency bench. */
    perfNoop?: () => Promise<{ ok: true } | { ok: false; error: string }>;
    /** Same E2E probe through main's core command transport. */
    perfCoreNoop?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  };
};

/**
 * Result of resolving a `/allow` sentence. `ok: true` carries a scope to
 * PRE-SELECT on the pending card — never a grant, and never a path. Every
 * failure is a kebab error code the renderer maps to plain localized text via
 * `COMMON_IPC_ERROR_MESSAGES`, so no outcome can read as an approval.
 */
type ApprovalSentenceSelectResult =
  | { ok: true; requestId: string; choice: ApprovalChoice }
  | { ok: false; error: string; message?: string };

  export type AveApprovalApi = {
  onRequest: (cb: (req: ApprovalRequest) => void) => () => void;
  /**
   * One request stopped being answerable, whatever settled it host-side.
   * The queue reconciles against it: a card the surface that asked can no
   * longer take down (its tile closed, a navigation let go of it) goes here.
   */
  onSettled: (cb: (payload: { requestId: string; resolvedBy?: import("../../shared/requested-output-card.js").RequestedOutputCardResolution }) => void) => () => void;
  respond: (decision: ApprovalDecision) => Promise<unknown>;
  /**
   * Requests the host is still waiting on, in the order they were asked.
   * Read once on mount: a renderer that loaded after a request went out never
   * saw it through `onRequest`.
   */
  listPending: () => Promise<ApprovalRequest[]>;
  selectSentence: (
    requestId: string,
    input: string,
  ) => Promise<ApprovalSentenceSelectResult>;
};

/** User-Approval Store API */
/**
 * Approval scope + verdict — re-uses the union literal types from the
 * shared SOT (`UserApprovalScope` / `UserApprovalVerdict`) so renderer
 * types stay in lockstep with the IPC contract. Issue #802 follow-up
 * (cross-cutting review of PRs #822-#827).
 */
import type {
  PermissionReviewSuggestionPayload,
  ScopedPermissionRule,
  ScopedPermissionRuleError,
  UserApprovalDecision,
  UserApprovalHitPayload,
  ApprovalRuleSave,
  UserApprovalScope,
  UserApprovalVerdict,
} from "../../shared/permissions-events.js";

export type { ScopedPermissionRule, ScopedPermissionRuleError } from "../../shared/permissions-events.js";

export type AveUserApprovalApi = {
  record: (entry: {
    /** ID of the in-flight ApprovalRequest. Main process reads the
     *  authoritative trustOrigin/source/approvalCacheKey from this ID via
     *  ApprovalGate.getRequestSnapshot — renderer-supplied authority fields
     *  below are ignored (kept on the wire for legacy callers + audit). */
    requestId: string;
    rule?: ApprovalRuleSave;
    readjudicate?: true;
    toolName: string;
    args: string;
    source: string;
    decision?: UserApprovalDecision;
    scope: UserApprovalScope;
    verdictAtApproval: UserApprovalVerdict;
    nlJustification: string | null;
    /** Propagate trust origin for record/lookup key symmetry. */
    trustOrigin?: string;
    /** Propagate cache key for record/lookup key symmetry. */
    approvalCacheKey?: string;
  }) => Promise<{ ok: boolean; error?: string; message?: string; warning?: Extract<ApprovalRuleSaveResult, { ok: true }>["warning"] }>;
  revokeByKey: (key: string) => Promise<{ ok: boolean; error?: string; message?: string }>;
  listSession: () => ReturnType<AveUserApprovalApi["list"]>;
  list: () => Promise<Array<{
    key: string;
    decision?: UserApprovalDecision;
    approvedAt: string;
    scope: UserApprovalScope;
    verdictAtApproval: UserApprovalVerdict;
    nlJustification: string | null;
    revokedAt: string | null;
    /** Safe display metadata. Exact input/trust/cache identity never crosses IPC. */
    toolName?: string;
    source?: string;
    projectCwd?: string;
    sessionId?: string;
  }>>;
};

export type AddRuleResult =
  | { ok: true; rule: PermissionRule; placesBeyondLimit?: number }
  | { ok: false; error: string; message?: string };

export type RemoveRuleResult =
  | { ok: true }
  | { ok: false; error: string; message?: string };

export type { RecentlyDeniedEntry } from "../../shared/recently-denied.js";

export type PermissionReviewerMode = ReviewerMode;
export type PermissionReviewerSettings = ReviewerSettingsBlock;

export type PermissionReviewerDispatchResult =
  | {
      ok: true;
      verb: "show" | "mode" | "fallback";
      settings: PermissionReviewerSettings;
      fault?: PermissionSettingsFault;
      /**
       * Runtime degrade flag — true when the persisted reviewer mode is "llm"
       * but boot wiring could not instantiate the LLM provider (no chat
       * provider/key configured) and fell back to the rule classifier. The UI
       * surfaces a banner. Undefined on legacy/main builds that do not report it.
       */
      reviewerDegradedToRule?: boolean;
      /** The choice applies for this run only: the settings store refuses writes while boot refuses the home folder. */
      notice?: typeof HOME_FOLDER_REFUSED;
    }
  | { ok: false; error: string };

export type AvePermissionApi = {
  getConversationShellRoute: (sessionId: string) => Promise<ConversationShellRouteResult>;
  setConversationShellRoute: (sessionId: string, route: ConversationShellRoute) => Promise<ConversationShellRouteResult>;
  onConversationShellRouteChanged: (cb: (status: ConversationShellRouteStatus) => void) => () => void;
  getMode: () => Promise<{ mode: string }>;
  setMode: (mode: string) => Promise<
    // `notice`: the mode applies for this session only because the home's permission store refuses writes while boot refuses the folder.
    | { ok: true; mode: string; notice?: typeof HOME_FOLDER_REFUSED }
    | { ok: false; error: string; message?: string }
  >;
  onModeChanged: (cb: (mode: string) => void) => () => void;
  /**
   * Hint event — directory config mutated. Listeners refresh state via
   * `permission.dirDispatch("list")` rather than receiving payload data
   * (slash dispatcher is the single source of truth).
   */
  onConfigChanged: (cb: () => void) => () => void;
  listRules: () => Promise<PermissionRule[]>;
  listScopedRules: () => Promise<{ rules: ScopedPermissionRule[]; errors: ScopedPermissionRuleError[] }>;
  removeScopedRule: (rule: ScopedPermissionRule) => Promise<{ ok: boolean; error?: string; message?: string }>;
  addRule: (pattern: string, action: "allow" | "deny" | "ask") => Promise<AddRuleResult>;
  removeRule: (pattern: string, action: "allow" | "deny" | "ask") => Promise<RemoveRuleResult>;
  recentlyDeniedList: () => Promise<{ ok: true; entries: import("../../shared/recently-denied.js").RecentlyDeniedEntry[] } | { ok: false; error: string }>;
  recentlyDeniedRerun: (id: string) => Promise<import("../../shared/recently-denied.js").RecentlyDeniedRerunResult | { ok: false; error: string }>;
  onRecentlyDeniedChanged: (cb: (summary: { total: number }) => void) => () => void;
  hookTrustList: () => Promise<HookTrustListResult>;
  hookTrustReview: (request: HookTrustReviewRequest) => Promise<HookTrustReviewResult>;
  /** Permission policy — `/permission dir ...` slash dispatch. */
  dirDispatch: (
    rawArgs: string,
  ) => Promise<
    | { ok: true; verb: "allow"; persisted: string[]; sessionOnly: boolean; warnings: string[] }
    | { ok: true; verb: "deny"; persisted: string[] }
    | { ok: true; verb: "list"; defaults: string[]; userAdditions: string[]; effective: string[] }
    | { ok: false; error: string }
  >;
  /** Permission policy — subscribe to manifest-integrity violation notifications. */
  onManifestViolation: (
    handler: (payload: {
      pluginId: string;
      toolName: string;
      attempted: string;
    }) => void,
  ) => () => void;
  /**
   * Permission policy — subscribe to user-approval memory-hit
   * disclosure events. Fires when a user-approval cache entry auto-resolves
   * a tool invocation that would otherwise have prompted. Renderer is
   * expected to surface a transient toast/banner so the user sees that a
   * stored approval was applied. Returns an unsubscribe function.
   */
  onUserApprovalHit: (cb: (payload: UserApprovalHitPayload) => void) => () => void;
  /** Read-only: honest OS sandbox capability for the current platform. */
  sandboxCapability: () => Promise<SandboxCapabilityInfo>;
  /** Hint event: the sandbox status snapshot changed in main (for example the Windows MXC check settled). Re-read `sandboxCapability`. */
  onSandboxCapabilityChanged: (cb: () => void) => () => void;
  /**
   * Read-only: the connections the sandbox proxy refused in the last 24 h,
   * newest first, each with the tool call, terminal tab or plugin process
   * that opened it ("unattributed" when no live invocation held its key).
   */
  /** Read-only: the shell egress grants that outlive a call (conversation, terminal tab, workspace, always). */
  egressGrantsList: () => Promise<
    | { ok: true; grants: ListedEgressGrant[] }
    | { ok: false; error: string; message: string }
    | IpcErrorResult
  >;
  /** Read-only: the upstream proxy setting (no credential values) and the effective upstream for https://example.com. */
  updateSecuritySettings: (patch: import("../../shared/security-settings.js").SecuritySettingsPatch) => Promise<AppSettings | IpcErrorResult>;
  upstreamProxyGet: () => Promise<UpstreamProxyView | IpcErrorResult>;
  /** MUTATING: change the proxy setting; resolves to the new view, or to a check's result with `checkOnly`, or a refusal. */
  upstreamProxySet: (patch: UpstreamProxyPatch) => Promise<
    /** `credentialsRemoved`: the stored credentials belonged to the previous proxy and were removed. */
    | { ok: true; view: UpstreamProxyView; credentialsRemoved?: true; check?: ProxyCheckResult }
    | { ok: false; error: string; message: string }
    | IpcErrorResult
  >;
  /** Read-only: protected paths a contained process created that Ave moved to quarantine. */
  watchedQuarantineList: () => Promise<
    | { ok: true; entries: Array<{ slot: string; index: number; original: string; quarantined: string; row: string; time: string; commandId: string; sessionId?: string; command?: string; restored?: string }> }
    | { ok: false; error: string; message: string }
    | IpcErrorResult
  >;
  /** MUTATING: move one quarantined entry back to its original path. */
  watchedQuarantineRestore: (slot: string, index: number) => Promise<{ ok: true; restored: string } | { ok: false; error: string; message: string } | IpcErrorResult>;
  /** MUTATING: revoke one shell egress grant. */
  windowsExtensionTrustRevoke: () => Promise<{ ok: boolean; error?: string } | IpcErrorResult>;
  egressGrantRevoke: (grant: RevocableEgressGrant) => Promise<{ ok: boolean; error?: string; message?: string; durabilitySyncFailed?: true } | IpcErrorResult>;
  /** The pending home content review, or null when this boot evaluated nothing. */
  homeTrustReview: () => Promise<import("../../shared/ave-home-trust.js").AveHomeTrustReviewView | null | IpcErrorResult>;
  /** Hint event: the home content review changed in main without a review action. Re-read `homeTrustReview`. */
  onHomeTrustReviewChanged: (cb: () => void) => () => void;
  homeTrustApprove: (snapshotId: string, keys?: readonly string[]) => Promise<{ ok: true; approved: number } | IpcErrorResult>;
  homeTrustRemove: (snapshotId: string, key: string) => Promise<{ ok: true } | IpcErrorResult>;
  homeTrustRepairAccess: (snapshotId: string, key: string) => Promise<{ ok: true } | IpcErrorResult>;
  /** Subscribe to default-mode repeated-approval hints for LLM permission review. */
  onReviewSuggestion: (cb: (payload: PermissionReviewSuggestionPayload) => void) => () => void;
  /** Permission policy — `/permission reviewer ...` slash dispatch. */
  reviewerDispatch: (
    rawArgs: string,
  ) => Promise<PermissionReviewerDispatchResult>;
  judgeGet: () => Promise<import("../../shared/permission-judge-settings.js").PermissionJudgeReadResult>;
  /** Only the changed fields: unchanged stored values (even rejected ones) stay as stored. */
  judgeSet: (
    patch: Partial<import("../../shared/permission-judge-settings.js").PermissionJudgeSettings>,
  ) => Promise<import("../../shared/permission-judge-settings.js").PermissionJudgeWriteResult>;
};

export type AvePolicyApi = {
  get: () => Promise<{
    version: 1;
    requireExplicitApproval: boolean;
    managed: boolean;
    updatedAt: string;
    source: "defaults" | "user" | "admin" | "merged";
    adminOverrides?: string[];
    adminPath?: string;
    /**
     * Host-derived: whether `policy.set` will be accepted. Computed by
     * `isPolicyUserEditable`, the same predicate behind `savePolicy`'s
     * blocking conditions — do NOT re-derive it in the renderer from
     * `managed`/`source`.
     */
    editable: boolean;
  } & AdminPolicyDiagnostic>;
  set: (patch: unknown) => Promise<{ ok: boolean; policy?: unknown; error?: string; message?: string }>;
};

export type AvePluginConfigApi = {
  get: (pluginId: string) => Promise<
    | { ok: true; config: PluginConfigRecord; schema: PluginConfigSchemaSummary | null; sourceToken: PluginConfigSourceToken }
    | { ok: false; error: string; message?: string }
  >;
  set: (pluginId: string, sourceToken: PluginConfigSourceToken, config: Record<string, unknown>) => Promise<
    /** `restartError`: the values are stored, but the extension did not restart with them. */
    | { ok: true; config: PluginConfigRecord; restartError?: string }
    | { ok: false; error: string; message?: string; invalidOption?: InvalidPluginConfigOption }
  >;
  /** Fetch the manifest's declarative settings schema. */
  getSchema: (pluginId: string) => Promise<
    | { ok: true; schema: PluginConfigSchemaSummary | null; sourceToken: PluginConfigSourceToken }
    | { ok: false; error: string; message?: string }
  >;
  /**
   * Persist a `format: "secret"` field. The value lands in
   * the encrypted keychain (`ave-secrets.json`) and the host strips any
   * stale cleartext mirror from `pluginConfigs`.
   */
  setSecret: (pluginId: string, sourceToken: PluginConfigSourceToken, key: string, value: string) => Promise<
    /** `restartError`: the secret is stored, but the extension did not restart. It never holds text from the extension. */
    | { ok: true; restartError?: string }
    | { ok: false; error: string; message?: string }
  >;

  listSecretKeys: (pluginId: string) => Promise<
    | { ok: true; keys: string[]; sourceToken: PluginConfigSourceToken }
    | { ok: false; error: string; message?: string }
  >;
};

/** One installed plugin view as the composer surfaces (slash picker, input bar) list it. */
export interface PluginEntry {
  viewKey: string;
  /** Plugin id owning the view — drives auth-state lookup. @optional */
  pluginId?: string;
  /** Runtime card status for surfacing host-managed dependency preparation. */
  loadStatus?: PluginCardSummary["loadStatus"];
  /** Current dependency/runtime preparation step while loadStatus is "preparing". */
  preparationStatus?: PluginCardSummary["preparationStatus"];
  label: string;
  /** Lucide icon name from the plugin manifest (PascalCase, e.g. "Mic"). */
  icon?: string;
  /**
   * Short text (1-4 chars) rendered in place of the Lucide icon — e.g.
   * `"AB"`. Takes precedence over `icon` when both are set.
   */
  iconText?: string;
  /**
   * `true` when the owning plugin declares `manifest.auth` and its current
   * statusTool result is `kind: "unauthed"`. (architecture.md §9.4a)
   */
  unauthed?: boolean;
  /** True when this cell represents a failed plugin that should route to Doctor. */
  doctorRequired?: boolean;
}

/** Plugin removal only: packages install through the git marketplace (`gitMarketplace`, design §13). */
export type AveHostMarketplaceApi = {
  uninstallMarketplacePlugin: (id: string) => Promise<PluginMarketplaceActionResult>;
};

export type AveHostApi = {
  takePluginMarketplaceApi: () => AveHostMarketplaceApi | null;
};

export type AveMcpApi = {
  servers: () => Promise<McpServerState[]>;
  kill: (id: string) => Promise<void>;
  authenticate: (id: string) => Promise<McpAuthenticationResult>;
  getConfigs: () => Promise<McpServerConfigDto[]>;
  getConfigPath: () => Promise<string>;
  getManagementState: (reviewOff?: string) => Promise<import("../../mcp/types.js").McpManagementState>;
  startServer: (id: string, approvedFingerprint?: string, change?: import("../../mcp/types.js").McpSettingsRouteChange) => Promise<McpConfigMutationResult>;
  undoRemove: (id: string) => Promise<void>;
  clearApiKey: (id: string) => Promise<void>;
  addConfig: (config: McpServerConfig) => Promise<McpConfigMutationResult>;
  setApiKey: (id: string, apiKey: string) => Promise<{ connected: boolean; warning?: string }>;
  removeConfig: (id: string) => Promise<void>;
  /**
   * MCP Apps UI resource fetch. Returns the sandbox-proxy URL to navigate the
   * <webview> to, plus the app HTML to hand the proxy over the bridge. `csp` is
   * the server's declared policy; main sanitizes it and emits it as the proxy
   * document's CSP response header.
   */
  readUiResource: (serverId: string, uri: string, generationId?: string) => Promise<McpUiResourceBundle>;
  /**
   * MCP Apps `oncalltool` — run a tool on the card's OWN server through the host's
   * risk/consent gate. `serverId` comes from the card payload the renderer holds,
   * never from the app. Denials and tool failures come back as `{ ok: false }`.
   */
  callTool: (
    serverId: string,
    name: string,
    args: Record<string, unknown>,
    generationId?: string,
  ) => Promise<McpUiToolCallOutcome>;
  /**
   * MCP Apps `onmessage` (`ui/message`). `serverId` + `sessionId` are bound by the
   * renderer from the card (never by the app). Main decides the path: notification,
   * round-boundary guidance, or a user-gated staging card. The outcome carries NO
   * conversation content back.
   */
  /**
   * MCP server prompt (`prompts/get`). Returns the server's messages ALREADY
   * wrapped in their provenance envelope; the renderer sends that verbatim
   * under the `mcp-prompt-emitted` origin and never assembles it itself.
   */
  getPrompt: (
    serverId: string,
    name: string,
    args: Record<string, string>,
  ) => Promise<
    | { ok: true; envelope: string; truncated?: boolean; omittedBlocks?: number }
    | { ok: false; error: string }
  >;
  /**
   * Reads a DECLARED resource and returns the fenced block to attach to the user's own
   * turn. The host builds the fence; the renderer attaches it verbatim.
   */
  // OPTIONAL for the same reason `listResourceTemplates` is: the picker guards each
  // channel per row KIND, and a required type makes that guard unreachable — dead code
  // by the type, while tests and reduced harness surfaces build the API partially.
  attachResource?: (
    serverId: string,
    uri: string,
  ) => Promise<
    | {
      ok: true;
      attachment: { type: "text"; text: string };
      truncated?: boolean;
      omittedBlocks?: number;
    }
    | { ok: false; error: string }
  >;
  /**
   * The catalogue the `@` mention picker offers — `listDeclaredResources()`, the same
   * projection the model-facing tools read, so the picker cannot offer a URI the read
   * path would refuse as undeclared.
   */
  listResources: () => Promise<
    | { ok: true; servers: Array<{ serverId: string; resources: McpResourceSummary[] }> }
    | { ok: false; error: string }
  >;
  /**
   * The URI TEMPLATES half of that catalogue. A template is an OFFER, not a resource:
   * the picker renders it as a row that opens a form rather than one that attaches.
   *
   * OPTIONAL because the picker treats it as optional: a surface without it degrades to
   * resources-only rather than losing the whole catalogue. Declaring it required would
   * make that guard look like dead code and force the test that pins it to cast around
   * the type it is supposed to be checking.
   */
  listResourceTemplates?: () => Promise<
    | { ok: true; servers: Array<{ serverId: string; templates: McpResourceTemplateSummary[] }> }
    | { ok: false; error: string }
  >;
  /**
   * Fill a declared template and attach what it reads. The renderer sends the TEMPLATE
   * and the user's values; main expands and reads. `uri` comes back for the chip's
   * label. Handing it back grants nothing: `attachResource` is the only channel that
   * routes a renderer-supplied URI into the CORE-capability read, and that read is gated
   * on the listed set inside the client, which a template expansion was never in. (See
   * the handler in `ipc/domains/plugins.ts` for why this is stated so narrowly.)
   */
  attachResourceTemplate?: (
    serverId: string,
    uriTemplate: string,
    values: Record<string, string>,
  ) => Promise<
    | {
      ok: true;
      attachment: { type: "text"; text: string };
      uri: string;
      truncated?: boolean;
      omittedBlocks?: number;
    }
    | { ok: false; error: string }
  >;
  postUiMessage: (
    serverId: string,
    sessionId: string,
    params: unknown,
  ) => Promise<McpUiMessageOutcome>;
  /**
   * MCP Apps `ondownloadfile` (`ui/download-file`). `serverId` is bound by the renderer
   * from the card. Main decodes the app's INLINE bytes, bounds them, and puts the user's
   * save dialog in front of the write; it never fetches an app-supplied URI (a
   * `resource_link` is rejected). A user cancel is `{ ok: true, disposition: "cancelled" }`
   * — not an error.
   */
  downloadFile: (serverId: string, params: unknown) => Promise<McpUiDownloadOutcome>;
  /**
   * MCP Apps `onupdatemodelcontext` (`ui/update-model-context`). `serverId` + `sessionId`
   * + `cardId` are all bound by the renderer from the card. Main OVERWRITES that card's
   * one slot; the content is read at the NEXT turn's prompt build and never triggers one.
   */
  postUiModelContext: (
    serverId: string,
    sessionId: string,
    cardId: string,
    params: unknown,
  ) => Promise<McpUiModelContextOutcome>;
  /** Free a card's sandbox-proxy session token on unmount (fire-and-forget). */
  disposeUiSession: (token: string) => void;
  /** #885 b3 — subscribe to the server-disconnected broadcast; returns an unsubscribe fn. */
  onServerDisconnected: (handler: (serverId: string) => void) => () => void;
};

export type RenderHtmlPayload = {
  kind: "ave.render_html";
  title?: string;
  html: string;
  warnings?: string[];
};

/**
 * Composer attachment API. Wired in `src/ipc/domains/attach.ts` (main) and
 * `src/preload.ts` (renderer bridge). Exposes file picker, image reader,
 * clipboard-image saver (writes to OS tmp), and shell-open.
 */
export interface AveAttachApi {
  openFile: () => Promise<{
    canceled: boolean;
    files: Array<{
      path: string;
      name: string;
      ext: string;
      bytes: number;
      isImage: boolean;
      mimeType?: string;
    }>;
    rejected: Array<{ name: string; reason: AttachFileRejectReason }>;
  }>;
  readImage: (filePath: string) => Promise<{
    ok: boolean;
    dataUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    bytes?: number;
    error?: string;
  }>;
  saveClipboardImage: (base64: string) => Promise<SaveClipboardImageResult>;
  /** Give back the authorization each of `paths` holds in main: one per attachment that left the composer, because it was
   * removed, sent or refused. A clipboard image this app wrote is deleted with it. Paths main does not hold are ignored. */
  release: (paths: readonly string[]) => Promise<{ ok: boolean; error?: string }>;
  openExternal: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Composer drop, step 2. Redeem the one-shot token from
   * `aveDrop.prepareFileDrop`; main authorizes exactly the files bound to it.
   * A reused, unknown, other-window or expired token is refused.
   */
  redeemDrop: (token: string) => Promise<
    | {
        ok: true;
        files: Array<{
          path: string;
          name: string;
          ext: string;
          bytes: number;
          isImage: boolean;
          mimeType?: string;
        }>;
      }
    | { ok: false; error: "unauthorized" | "drop-token-invalid" | "drop-token-expired" }
  >;
}

/** One `@file` autocomplete row: a main-verified readable path in a workspace root. */
interface WorkspaceFileMatch {
  path: string;
  /** Path relative to its root, `/`-separated — the row label. */
  relativePath: string;
  /** The workspace root the file belongs to. */
  root: string;
  /** Size at listing time, for the attachment chip. */
  bytes: number;
}

/**
 * Preview file-read surface (§6.10). Reads text or passive image data for in-panel preview,
 * gated by the SAME traversal guard as the builtin `read_file` tool — never a
 * broader read authority. `error` is a kebab-case code the renderer maps to a
 * Korean message; `message` is English dev detail.
 */
export interface AvePreviewApi {
  onDocumentOpen: (handler: (request: import("../../shared/document-open.js").DocumentOpenRequest) => void) => () => void;
  acknowledgeDocumentOpen: (ack: import("../../shared/document-open.js").DocumentOpenAck) => Promise<{ ok: true } | { ok: false; error: string }>;
  readFile: (path: string, window?: { offset?: number; limit?: number; workspaceRoot?: string; sessionId?: string }) => Promise<{
    ok: boolean;
    content?: string;
    path?: string;
    bytes?: number;
    truncated?: boolean;
    lineCount?: number;
    observation?: import("../../shared/agent-observation.js").ObservationBinding;
    document?: import("../../shared/agent-observation.js").PreviewObservedTextDocument;
    image?: { dataUrl: string; mimeType: string };
    error?:
      | "unauthorized"
      | "path-not-allowed"
      | "sensitive-path"
      | "not-a-file"
      | "binary-file"
      | "too-large"
      | "read-failed";
    message?: string;
  }>;
  /**
   * Read under `readFile` authority and parse in an isolated child. The
   * zero-based index selects a sheet or page, according to the file format.
   */
  readDocument: (path: string, sheetIndex: number, sessionId?: string) => Promise<PreviewReadDocumentResult>;
  onAgentObservation: (handler: (events: import("../../shared/agent-observation.js").AgentObservationEvent[]) => void) => () => void;
  acknowledgeObservation: (request: import("../../shared/agent-observation.js").ObservationRequest) => Promise<import("../../shared/agent-observation.js").ObservationResponse>;
  onObservationPreview: (handler: (message: import("../../shared/agent-observation.js").BrowserObservationPreviewMessage) => void) => () => void;
  requestObservationPreview: (request: import("../../shared/agent-observation.js").BrowserObservationPreviewRequest) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * Workspace file-browser surface (§6.10). Project roots are persisted to
 * `permissions.additionalDirectories` (the executor's Layer 1 allow-list SOT),
 * so a browsable folder is exactly a readable folder.
 */
export interface AveWorkspaceApi {
  listRoots: () => Promise<{
    ok: boolean;
    defaultRoot?: string;
    roots?: Array<{ path: string; isDefault: boolean }>;
    /** Part of the settings file could not be interpreted — the roots stand. */
    settingsFault?: string;
    error?: string;
  }>;
  pickRoot: (opts?: { ackToken?: string }) => Promise<{
    ok: boolean;
    canceled?: boolean;
    added?: string;
    /** Whether `added` was already listed when main persisted the pick. */
    alreadyListed?: boolean;
    roots?: Array<{ path: string; isDefault: boolean }>;
    warnings?: string[];
    /** Adjacency warnings present + not persisted — renderer must confirm. */
    requiresAcknowledgement?: boolean;
    /** Picked path awaiting acknowledgement — display only. */
    pendingPath?: string;
    /** One-time token bound to the picked path — confirm by echoing it via `ackToken`. */
    ackToken?: string;
    error?: string;
  }>;
  /** Links are listed with `outside` and never followed; entries carry their own lstat size and times. */
  listDir: (path: string) => Promise<WorkspaceListDirResult>;
  /** Remove an additional project root from the read allow-list. Never the default root. */
  removeRoot: (path: string) => Promise<{
    ok: boolean;
    removed?: string;
    roots?: Array<{ path: string; isDefault: boolean }>;
    /**
     * #1493 — count of orphaned path-scoped grants pruned because they targeted
     * a path strictly under the removed root. Non-zero counts are surfaced in
     * the removal toast so the user knows saved grants were revoked too.
     */
    prunedGrants?: number;
    /** Some revocation did not finish, e.g. a quarantined process keeps its access until Ave restarts. Informational only. */
    cleanupPending?: boolean;
    /** One-time token for 되돌리기: `pickRoot({ ackToken })` re-adds exactly the removed folder. Absent while cleanup is pending. */
    undoToken?: string;
    error?: "unauthorized" | "invalid-path" | "not-an-additional-root" | "cannot-remove-default" | "lifecycle-failed";
    message?: string;
  }>;
  /** What removing a project would end or prune (case 31), asked before `removeRoot`. Read-only. */
  previewRemoveRoot: (path: string) => Promise<WorkspacePreviewRemoveRootResult>;
  /** Reveal a scope-revalidated file/folder in the OS file manager (location only, never opens it). */
  reveal: (path: string) => Promise<{
    ok: boolean;
    error?: "unauthorized" | "path-not-allowed" | "sensitive-path" | "not-found";
    message?: string;
  }>;
  /**
   * Drag-drop add-root, step 1 (#1458). Submit a renderer-resolved dropped folder
   * path (from `window.aveDrop.resolveDroppedPaths`) for Layer-0 hard-deny +
   * is-a-directory validation. On success returns a one-time ack token bound to
   * the now-main-owned path — confirm the add via `pickRoot({ ackToken })`.
   */
  dropPrepare: (path: string) => Promise<{
    ok: boolean;
    error?: string;
    warnings?: string[];
    /** Validated main-owned path awaiting acknowledgement — display only. */
    pendingPath?: string;
    /** One-time token bound to the path — confirm by echoing it via `pickRoot`. */
    ackToken?: string;
  }>;
  /**
   * Composer `@file` autocomplete. Only the query crosses; main walks the
   * current roots, applies the Layer-0 sensitive filter and the read-scope guard. With `folder` (the folder view's
   * "find in this folder") main searches that one folder of a registered root and matches file names only. `box` names the
   * search box: its next search cancels the one still running, which then finds nothing.
   * `truncated`: more files match than are returned, or the listing was cut. `listingCut`: only the latter.
   */
  searchFiles: (query: string, options?: { folder?: string; box?: string }) => Promise<
    | { ok: true; matches: WorkspaceFileMatch[]; truncated: boolean; listingCut: boolean }
    | { ok: false; error: "unauthorized" | "invalid-query" | "settings-unreadable" | "folder-not-allowed" }
  >;
  /**
   * Open one file inside `projectRoot` with the OS default app. Call it only from a click or key handler: preload sends the
   * gesture flag and main refuses without it. Main re-checks the root, the real path, the file type and the deny list.
   */
  openPath: (projectRoot: string, path: string) => Promise<WorkspaceOpenPathResult>;
  /**
   * Open one file inside `projectRoot` in the editor command the user set (`documents.editorCommand`), at `line` when
   * given. Call it only from a click or key handler, as `openPath`. Main answers `not-configured` when no command is set.
   */
  openInEditor: (projectRoot: string, path: string, line?: number) => Promise<WorkspaceOpenInEditorResult>;
  /**
   * Read one file inside `projectRoot` for the in-app text editor: its whole text with "\n" line breaks and the hash a save
   * must name. Call it only from a click or key handler, as `openPath`.
   */
  readForEdit: (projectRoot: string, path: string) => Promise<WorkspaceReadForEditResult>;
  /**
   * Save text edited in the app over the file, if it still holds the content `baseHash` names; main restores the file's own
   * line ending and byte order mark. Call it only from a click or key handler. `changed` means nothing was written.
   */
  saveEdit: (projectRoot: string, path: string, baseHash: string, text: string) => Promise<WorkspaceSaveEditResult>;
}

/**
 * Drop-path resolution bridge (#1458). Exposed as its own preload world. Resolves
 * dropped `File` objects to filesystem paths via `webUtils.getPathForFile` — the
 * ONLY context that can, since a `File` cannot cross IPC. The returned paths are
 * renderer-NAMED candidates that grant no capability; the main-process
 * `workspace.dropPrepare` gate makes the read-scope decision.
 */
export interface AveDropApi {
  /** Both calls take an ARRAY of `File`s. A `FileList` does not survive the bridge into the preload: it arrives as an object
   * with no files in it, so nothing would be resolved. */
  resolveDroppedPaths: (files: readonly File[]) => string[];
  /**
   * Composer drop, step 1. Takes dropped `File`s (never paths): the preload
   * resolves them and registers them with main in one step, returning a
   * one-shot token to redeem via `ave.attach.redeemDrop`. `rejected` names the
   * items main refused, by stable reason code.
   */
  prepareFileDrop: (files: readonly File[]) => Promise<
    | { ok: true; token: string; rejected: Array<{ name: string; reason: AttachFileRejectReason }> }
    | { ok: false; error: string; rejected?: Array<{ name: string; reason: AttachFileRejectReason }> }
  >;
}

export interface AveUiApi {
  showNativeContextMenu: (
    payload: NativeContextMenuPayload,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  onNativeContextMenuAction: (
    cb: (action: NativeContextMenuAction) => void,
  ) => () => void;
  showDynamicMenu: (
    payload: DynamicNativeMenuPayload,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  onDynamicMenuAction: (
    cb: (action: DynamicNativeMenuAction) => void,
  ) => () => void;
}

/** The preload platform bridge (`window.avePlatform`). */
export type AvePlatformApi = {
  /** The system of the computer this Ave runs on, also in the window of an opened computer. */
  platform: NodeJS.Platform;
  isDarwin: boolean;
  /** Where the window buttons sit (`shared/shell-geometry.ts`). */
  windowControls: WindowControlsPlacement;
};

export type AveApi = Omit<AvePreloadApi, "permission" | "approval" | "userApproval" | "policy" | "mcp">;

declare global {
  interface Window {
    aveApi: AveApi;
    aveHost: AveHostApi;
    /** Absent outside Electron (jsdom, Storybook) — there is no native chrome to adapt to. */
    avePlatform?: AvePlatformApi;
    aveDrop: AveDropApi;
    ave: {
      permission: AvePermissionApi;
      approval: AveApprovalApi;
      userApproval: AveUserApprovalApi;
      policy: AvePolicyApi;
      mcp: AveMcpApi;
      pluginConfig: AvePluginConfigApi;
      ui: AveUiApi;
      attach: AveAttachApi;
      preview: AvePreviewApi;
      documentEngine: DocumentEngineApi;
      workspace: AveWorkspaceApi;
      env: {
        isDev: boolean;
        isE2E: boolean;
        enableDevConsole: boolean;
        debugStream: boolean;
      };
    };
  }
}
