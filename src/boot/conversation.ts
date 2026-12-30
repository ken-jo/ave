import type { SubscriptionConnectionReader } from "../engine/turn/active-chat-model.js";
import type { ProviderFetch } from "../engine/llm/marketplace-provider-fetch.js";
import { postNotice } from "./desktop-loopback.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "../engine/telemetry/model-call-ids.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import type { SettingsService } from "../data/settings-store.js";
import type { MemoryManager, PromptMemorySource } from "../memory/memory-manager.js";
import type { MemoryUsageRecorder } from "../memory/memory-usage-log.js";
import type {
  AutomaticMemoryCaptureSubmitter,
  MemoryCaptureService,
} from "../memory/memory-capture-service.js";
import type { MemoryReviewerService } from "../memory/memory-reviewer-service.js";
import type { SkillCatalogEntry } from "../main/skill-store.js";
import { routinePluginToolScope } from "../engine/turn/tool-scope.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { RoutineEngine } from "../routines/routine-engine.js";
import type { IdleSchedulerService } from "../main/idle-scheduler.js";
import type { BashAstValidator } from "../main/bash-ast-validator.js";
import type { PluginRuntime } from "../plugins/runtime.js";
import { SystemPromptBuilder } from "../prompts/system-prompt-builder.js";
import { browserTabRegistry } from "../main/browser/browser-tab-registry.js";
import { hostTerminalControlState, hostTerminalSession, hostTerminalShellName } from "../main/terminal/pty-manager.js";
import { t } from "../i18n/index.js";
import { browserCodeHolderUnavailableReason } from "../main/browser/browser-code-holder-admission.js";
import { getAveHomePrivacyFailure } from "../shared/ave-home.js";
import { PermissionManager } from "../permissions/permission-manager.js";
import { readPermissionSettings } from "../permissions/permission-settings-store.js";
import { recoverInterruptedPermissionModeChange } from "../permissions/permission-mode-apply.js";
import {
  ApprovalGate,
  type ApprovalSurfaceResolver,
} from "../permissions/approval-gate.js";
import { loadPolicy, type PolicyLoadStep } from "../permissions/policy-store.js";
import { registerStandardCategories } from "../permissions/category-registry.js";
import { ConversationLoop } from "../engine/conversation-loop.js";
import type { RationaleCoordinatorFactory } from "../engine/turn/rationale-conversation-orchestration.js";
import { PostTurnHookChain } from "../hooks/post-turn-hook-chain.js";
import { HookRunner } from "../hooks/hook-runner.js";
import type { NotificationService } from "../main/notification-service.js";
import type { LLMProvider } from "../engine/llm/types.js";
import type { SubscriptionChatRuntimeSelection } from "../shared/subscription-runtime.js";
import type { ApprovalSurface } from "../shared/authorization-required.js";
import { isDefaultWorkspaceRoot } from "../main/default-workspace-root.js";
import {
  defaultWorkspaceProject,
  resolveAuthorizedWorkspaceProject,
} from "../main/project-root-authorization.js";

function authorizeWorkspaceProjectRoot(projectRoot: string, projectName?: string,
) {
  const resolved = resolveAuthorizedWorkspaceProject(projectRoot, projectName);
  return resolved.authorized ? resolved.project : null;
}

export function createSystemPromptBuilder(opts: {
  // Use the builder’s dependency contract rather than requiring the whole store.
  memoryManager: PromptMemorySource;
  toolRegistry: ToolRegistry;
  pluginRuntime: PluginRuntime;
  getAvailableSkills?: (workspace?: string) => SkillCatalogEntry[];
  /** Routine allow-lists make disabled plugins requestable without enabling them globally. */
  getActivatablePluginIds?: () => ReadonlySet<string>;
  /** Main-chat card context only; omitted by routine and side-chat builders. */
  getAppModelContext?: (sessionId: string) => string;
  getBrowserPaneGuidance?: (sessionId: string) => string;
  getTerminalPaneGuidance?: (sessionId: string) => string;
  /** Discovery instructions are inert, untrusted context; only main chat wires them. */
  mcpServerGuidanceProvider?: () => Array<{ serverId: string; instructions: string }>;
  /** Only builders on the user's memory store (main, routine) record injected memories; side chat has its own store. */
  memoryUsageLog?: MemoryUsageRecorder;
}): SystemPromptBuilder {
  const { memoryManager, toolRegistry, pluginRuntime, getAvailableSkills, getActivatablePluginIds, getAppModelContext, getBrowserPaneGuidance, mcpServerGuidanceProvider,
    memoryUsageLog,
  } = opts;
  return new SystemPromptBuilder({
    memoryManager,
    toolRegistry,
    ...(memoryUsageLog ? { memoryUsageLog } : {}),

    // Use the builder’s scoped registry so child prompts advertise only callable tools.
    getPluginCards: (registry) => pluginRuntime.listPluginCards(registry),
    getActivatablePluginIds,
    getAvailableSkills,
    getAppModelContext,
    getBrowserPaneGuidance,
    getTerminalPaneGuidance: opts.getTerminalPaneGuidance,
    mcpServerGuidanceProvider,
  });
}

/** Host state, not per conversation: whether browser_execute scripts run without OS confinement on this device. */
export function browserCodeIsolationGuidance(): string {
  return browserCodeHolderUnavailableReason() === undefined ? "" : t("be_browserTools.executeUnconfinedGuidance");
}

export async function createPermissionManager(): Promise<PermissionManager> {
  // Register category descriptors before any permission check; registration is idempotent.
  registerStandardCategories();
  // The mode file is read below and the reviewer settings right after; a mode change cut short must be finished first.
  await recoverInterruptedPermissionModeChange();
  const permissionManager = new PermissionManager(undefined, () => {
    if (getAveHomePrivacyFailure()?.category === "helper-unavailable") return t("shellExecution.homePrivacyHelperUnavailable");
    const fault = readPermissionSettings().fault;
    return fault === null || fault.kind === "reviewer-mode-invalid" ? undefined : `Permission settings are unreadable (${fault.kind}: ${fault.filePath}).`;
  }, () => readPermissionSettings().fault?.kind === "reviewer-mode-invalid"
    ? "Permission reviewer settings are invalid; choose llm or disabled in Permissions settings." : undefined);

  // Standing allows belong only to host-registry reads without private-data access or network egress.
  permissionManager.setRules([
    { pattern: "skill_list", action: "allow" },
    { pattern: "agent_list", action: "allow" },
  ]);

  await permissionManager.loadRulesFromFile();
  return permissionManager;
}

export function createPostTurnHookChain(opts: {
  memoryManager: MemoryManager;
  idleScheduler?: IdleSchedulerService;
  settingsService: SettingsService;
  memoryCaptureService?: AutomaticMemoryCaptureSubmitter;
}): { postTurnHookChain: PostTurnHookChain; } {

  const postTurnHookChain = new PostTurnHookChain({
    memoryManager: opts.memoryManager,
    idleScheduler: opts.idleScheduler,
    settingsService: opts.settingsService,
    memoryCaptureService: opts.memoryCaptureService,
  });
  return { postTurnHookChain };
}

export async function createApprovalGate(
  /** Where each card is drawn, resolved per request; null for a headless run. */
  surface: ApprovalSurfaceResolver | null,
  notificationService?: NotificationService,
  onPolicyStep?: PolicyLoadStep,
): Promise<ApprovalGate> {

  const bootPolicy = await loadPolicy(undefined, undefined, onPolicyStep);
  return new ApprovalGate(
    surface,
    bootPolicy,
    5 * 60 * 1000,
    notificationService,
    surface === null ? {
      onDenied: (requestId, toolName) => {
        process.stderr.write(`exec: auto-denied approval ${requestId} tool=${toolName}\n`);
      },
    } : undefined,
  );
}

export function createHookRunner(): HookRunner {
  // External hooks share TOFU quarantine; only accepted, unchanged configs may contribute commands.
  return new HookRunner();
}

export interface ConversationDeps {
  settingsService: SettingsService;
  systemPromptBuilder: SystemPromptBuilder;
  toolRegistry: ToolRegistry;
  /** Query-loop activates the guarded rationale path only when its factory is ready. */
  rationaleCoordinatorFactory?: RationaleCoordinatorFactory;
  closeRationaleSession?: (sessionId: string) => void;
  /** See ConversationLoopDeps.sessionHeldElsewhere — supplied by the host that owns every loop. */
  sessionHeldElsewhere?: (sessionId: string, includeSelf?: boolean) => boolean;
  /** Factories copy dependencies by name; callers’ spread keys can otherwise disappear silently. */
  tracer?: import("@opentelemetry/api").Tracer;
  /** Host-owned capability; defaults false when omitted. */
  supportsA2AParentDelivery?: boolean;
  approvalSurface?: ApprovalSurface;
  compactNewMainSessions?: boolean;
  memoryManager: MemoryManager;
  /** Main-chat explicit saves use the host's common memory-review path. */
  memoryCaptureService?: MemoryCaptureService;
  /** Main, routine, and side-chat recap share this host-owned reviewer lane. */
  memoryReviewer?: Pick<MemoryReviewerService, "review">;
  permissionManager: PermissionManager;
  routineEngine: RoutineEngine;
  /** Present only on loops that own a revival driver — see ConversationLoopDeps. */
  sessionGoalStore?: import("../main/session-goal-store.js").SessionGoalStore;
  idleScheduler?: IdleSchedulerService;
  postTurnHookChain: PostTurnHookChain;
  bashAstValidator: BashAstValidator;
  approvalGate: ApprovalGate;
  hookRunner: HookRunner;
  scriptHookManager?: import("../hooks/script-hook-manager.js").ScriptHookManager;
  pluginRuntime: PluginRuntime;
  pluginOperationGrants: import("../permissions/plugin-operation-grant.js").PluginOperationGrantCoordinator;
  pluginOperationIdentityProvider: import("../tools/invocation-services.js").PluginOperationIdentityProvider;
  additionalDirectories?: readonly string[];
  getAdditionalDirectories?: () => readonly string[];
  isDefaultProjectRoot?: (projectRoot: string) => boolean;
  getDefaultProject?: () => { projectRoot?: string; projectName?: string; isDefault?: boolean;
  };
  authorizeProject?: (
    projectRoot: string,
    projectName?: string,
  ) => { projectRoot: string; projectName?: string; isDefault?: boolean;
  } | null;
  /** Broadcast session-directory grants to all permission views, including grants made outside slash dispatch. */
  broadcastPermissionConfigChanged?: () => void;
  /** Per-conversation read-skill registry, cleared on newConversation(). */
  skillOverlay?: { clear(sessionId: string): void; list?(sessionId: string): readonly { name: string; filePath: string }[] };
  skillMemory?: import("../memory/skill-memory-service.js").SkillMemoryService;
  /** Whether `/<name>` names an indexed skill (routes a typed skill slash to the model). */
  isSkillName?: (name: string) => boolean;
  notificationService?: NotificationService;
  rewireReviewerAgent?: () => Promise<void>;
  providerFetch: ProviderFetch;
  networkFetch: typeof fetch;
  subscriptionProviderFactory?: (
    selection: SubscriptionChatRuntimeSelection,
    fallbackSelection?: SubscriptionChatRuntimeSelection,
  ) => LLMProvider | null;
  isSubscriptionConnected?: SubscriptionConnectionReader;
}

export type CommonConversationServices = Pick<ConversationDeps,
  | "settingsService"
  | "toolRegistry"
  | "memoryReviewer"
  | "permissionManager"
  | "approvalGate"
  | "hookRunner"
  | "scriptHookManager"
  | "bashAstValidator"
  | "pluginRuntime"
  | "pluginOperationGrants"
  | "pluginOperationIdentityProvider"
  | "providerFetch"
  | "networkFetch"
  | "subscriptionProviderFactory"
  | "broadcastPermissionConfigChanged"
  | "approvalSurface"
  | "tracer"
>;

function projectCommonConversationServices(deps: CommonConversationServices): CommonConversationServices {
  return {
    settingsService: deps.settingsService,
    toolRegistry: deps.toolRegistry,
    memoryReviewer: deps.memoryReviewer,
    permissionManager: deps.permissionManager,
    approvalGate: deps.approvalGate,
    hookRunner: deps.hookRunner,
    scriptHookManager: deps.scriptHookManager,
    bashAstValidator: deps.bashAstValidator,
    pluginRuntime: deps.pluginRuntime,
    pluginOperationGrants: deps.pluginOperationGrants,
    pluginOperationIdentityProvider: deps.pluginOperationIdentityProvider,
    providerFetch: deps.providerFetch,
    networkFetch: deps.networkFetch,
    subscriptionProviderFactory: deps.subscriptionProviderFactory,
    broadcastPermissionConfigChanged: deps.broadcastPermissionConfigChanged,
    approvalSurface: deps.approvalSurface,
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
  };
}

/** Each routine owns history and prompt state while sharing normal approval and pre-tool gates. */
export type RoutineConversationLoopDeps = CommonConversationServices & Pick<
  ConversationDeps,
  | "systemPromptBuilder"
  | "memoryManager"
  | "skillMemory"
  | "isDefaultProjectRoot"
  | "getDefaultProject"
  | "authorizeProject"
  | "sessionHeldElsewhere"
>;

export function createRoutineConversationLoop(
  deps: RoutineConversationLoopDeps,
  opts: { scope?: import("../shared/routines-types.js").RoutineScope } = {},
): ConversationLoop {
  // Normalize scope before building the prompt so requestable plugins match the session allow-list.
  const scope = opts.scope;
  const pluginScope = routinePluginToolScope(scope, deps.toolRegistry);
  // Separate prompt builders keep routine summary mode from leaking into concurrent chat turns.
  const routineSystemPromptBuilder = createSystemPromptBuilder({
    memoryManager: deps.memoryManager,
    toolRegistry: deps.toolRegistry,
    pluginRuntime: deps.pluginRuntime,
    // Routines read the same user memory store as the main builder, so they share its use log.
    memoryUsageLog: deps.systemPromptBuilder.memoryUsageRecorder,
    // Routine activation is session-local; persisted plugin enablement stays unchanged.
    getActivatablePluginIds: () => pluginScope.allowedPluginIds,
    // Skill overlay is interactive-only — routine sessions are headless.
  });
  routineSystemPromptBuilder.setRoutineMode(true);
  return new ConversationLoop({
    ...projectCommonConversationServices(deps),
    systemPromptBuilder: routineSystemPromptBuilder,
    memoryManager: deps.memoryManager,
    isDefaultProjectRoot: deps.isDefaultProjectRoot ?? isDefaultWorkspaceRoot,
    getDefaultProject: deps.getDefaultProject ?? defaultWorkspaceProject,
    authorizeProject: deps.authorizeProject ?? authorizeWorkspaceProjectRoot,
    ...pluginScope,
    additionalDirectories: scope?.directories ?? [],
    // Routine mode asks for a closing <summary> block: the result card reads it from the turn's return, history stores the answer without it.
    stripRoutineSummary: true,
    // A connected schedule loads its chat; that load is refused while another loop holds the chat.
    ...(deps.sessionHeldElsewhere ? { sessionHeldElsewhere: deps.sessionHeldElsewhere } : {}),
    headless: true,
    // Routine loops omit interactive hooks; normal session persistence still applies.
    skillMemory: deps.skillMemory,
  });
}

/** Side chat owns history, storage, and prompt state while sharing the main chat’s model and permission policy. */
export type SideChatConversationLoopDeps = CommonConversationServices & Pick<
  ConversationDeps,
  | "rationaleCoordinatorFactory"
  | "closeRationaleSession"
  | "sessionHeldElsewhere"
> & {
  /** Isolated MemoryManager rooted at `~/.ave/side-chat/`. */
  sideChatMemoryManager: MemoryManager;
  paneWindowId?: number;
  /** Shared settings service — reads `additionalDirectories` at each turn. */
  getAdditionalDirectories?: () => readonly string[];
  isDefaultProjectRoot?: (projectRoot: string) => boolean;
  getDefaultProject?: () => { projectRoot?: string; projectName?: string; isDefault?: boolean;
  };
  authorizeProject?: (
    projectRoot: string,
    projectName?: string,
  ) => { projectRoot: string; projectName?: string; isDefault?: boolean;
  } | null;
};

export function createSideChatConversationLoop(
  deps: SideChatConversationLoopDeps,
): ConversationLoop {
  const { paneWindowId } = deps;
  // Bind side-chat prompt memory to its own namespace and keep routine mode disabled.
  const sideChatSystemPromptBuilder = createSystemPromptBuilder({
    memoryManager: deps.sideChatMemoryManager,
    toolRegistry: deps.toolRegistry,
    pluginRuntime: deps.pluginRuntime,
    ...(paneWindowId === undefined ? {} : {
      getBrowserPaneGuidance: (sessionId) => browserPaneGuidance(paneWindowId, sessionId),
      getTerminalPaneGuidance: (sessionId) => terminalPaneGuidance(paneWindowId, sessionId),
    }),
  });
  // Persist side-chat turns separately; side chat does not drive idle refresh.
  const { postTurnHookChain } = createPostTurnHookChain({
    memoryManager: deps.sideChatMemoryManager,
    settingsService: deps.settingsService,
  });
  return new ConversationLoop({
    ...projectCommonConversationServices(deps),
    systemPromptBuilder: sideChatSystemPromptBuilder,
    memoryManager: deps.sideChatMemoryManager,
    postTurnHookChain,
    ...(deps.rationaleCoordinatorFactory
      ? { rationaleCoordinatorFactory: deps.rationaleCoordinatorFactory }
      : {}),
    ...(deps.closeRationaleSession
      ? { closeRationaleSession: deps.closeRationaleSession }
      : {}),
    isDefaultProjectRoot: deps.isDefaultProjectRoot ?? isDefaultWorkspaceRoot,
    getDefaultProject: deps.getDefaultProject ?? defaultWorkspaceProject,
    authorizeProject: deps.authorizeProject ?? authorizeWorkspaceProjectRoot,
    ...(deps.getAdditionalDirectories
      ? { getAdditionalDirectories: deps.getAdditionalDirectories }
      : {}),
    // Rail and pane chats share storage but cannot load sessions held by another view.
    ...(deps.sessionHeldElsewhere ? { sessionHeldElsewhere: deps.sessionHeldElsewhere } : {}),
  });
}

function terminalPaneGuidance(windowId: number, sessionId: string): string {
  if (process.platform !== "win32") return "";
  const surface = browserTabRegistry.conversationSurface(windowId, sessionId);
  if (surface?.kind !== "terminal" || browserTabRegistry.surfacePlacement(windowId, surface.tabId) !== "workspace") return "";
  const session = hostTerminalSession(surface.tabId, windowId);
  if (!session || hostTerminalShellName(session, windowId) !== "pwsh" || hostTerminalControlState(session, windowId)?.agentInput !== "supported") return "";
  return t("be_terminalRun.pwshPane");
}

function browserPaneGuidance(windowId: number, sessionId: string): string {
  const target = browserTabRegistry.browserPaneTarget(windowId, sessionId);
  if (!target) return "";
  if (target.kind === "empty") return t("be_browserTools.paneEmptyGuidance");
  if (target.kind === "blocked") return t("be_browserTools.paneBlockedGuidance");
  if (target.kind === "paused") return t("be_browserTools.panePausedGuidance");
  if (target.kind !== "live") return t("be_browserTools.paneUnavailableGuidance");

  return t("be_browserTools.paneBoundGuidance", { handle: target.handle });
}

export function createConversationLoop(deps: ConversationDeps,
): ConversationLoop {
  const { notificationService } = deps;
  const loop = new ConversationLoop({
    picksModelByTask: true,
    compactNewMainSessions: deps.compactNewMainSessions,
    isSubscriptionConnected: deps.isSubscriptionConnected,
    settingsService: deps.settingsService,
    systemPromptBuilder: deps.systemPromptBuilder,
    toolRegistry: deps.toolRegistry,
    supportsA2AParentDelivery: deps.supportsA2AParentDelivery === true,
    approvalSurface: deps.approvalSurface,
    ...(deps.rationaleCoordinatorFactory
      ? { rationaleCoordinatorFactory: deps.rationaleCoordinatorFactory }
      : {}),
    ...(deps.closeRationaleSession
      ? { closeRationaleSession: deps.closeRationaleSession }
      : {}),
    memoryManager: deps.memoryManager,
    memoryCaptureService: deps.memoryCaptureService,
    memoryReviewer: deps.memoryReviewer,
    permissionManager: deps.permissionManager,
    broadcastPermissionConfigChanged: deps.broadcastPermissionConfigChanged,
    routineEngine: deps.routineEngine,
    sessionGoalStore: deps.sessionGoalStore,
    idleScheduler: deps.idleScheduler,
    postTurnHookChain: deps.postTurnHookChain,
    bashAstValidator: deps.bashAstValidator,
    approvalGate: deps.approvalGate,
    hookRunner: deps.hookRunner,
    scriptHookManager: deps.scriptHookManager,
    additionalDirectories: deps.additionalDirectories,
    getAdditionalDirectories: deps.getAdditionalDirectories,
    isDefaultProjectRoot: deps.isDefaultProjectRoot ?? isDefaultWorkspaceRoot,
    getDefaultProject: deps.getDefaultProject ?? defaultWorkspaceProject,
    authorizeProject: deps.authorizeProject ?? authorizeWorkspaceProjectRoot,

    pluginRuntime: deps.pluginRuntime,
    pluginOperationGrants: deps.pluginOperationGrants,
    pluginOperationIdentityProvider: deps.pluginOperationIdentityProvider,
    skillOverlay: deps.skillOverlay,
    skillMemory: deps.skillMemory,
    isSkillName: deps.isSkillName,
    notificationService: notificationService && { fire: cue => postNotice(notificationService, cue) },
    rewireReviewerAgent: deps.rewireReviewerAgent,
    providerFetch: deps.providerFetch,
    networkFetch: deps.networkFetch,
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
    subscriptionProviderFactory: deps.subscriptionProviderFactory,
    sessionHeldElsewhere: deps.sessionHeldElsewhere,
  });
  loop.initializeConversation("main");
  return loop;
}

/** Rate limits apply per plugin; rejected attempts still enter the audit log. */
export interface CallLlmRateLimitOptions {
  /** Per-plugin max calls inside the window. Default 20. */
  maxCalls?: number;
  /** Window size in ms. Default 10 minutes. */
  windowMs?: number;
}

type CallLlmOptions = {
  maxTokens?: number;
  systemPrompt?: string;
  signal?: AbortSignal;
  /** See `GenerateTextOptions.rejectCutOff`. */
  rejectCutOff?: boolean;
  /** Host-side call class; the wiring of each consumer sets it, never a plugin. */
  functionId?: ModelCallFunctionId;
};

/** Translate the public maxTokens field into the host-owned background output ceiling. */
function callLlmWithOptionalOutputLimit(
  conversationLoop: ConversationLoop,
  prompt: string,
  opts?: CallLlmOptions,
): Promise<string> {
  return conversationLoop.generateText(prompt, opts?.systemPrompt, opts?.signal, {
    ...(opts?.maxTokens === undefined ? {} : { outputTokenLimit: opts.maxTokens }),
    ...(opts?.functionId === undefined ? {} : { functionId: opts.functionId }),
    ...(opts?.rejectCutOff ? { rejectCutOff: true } : {}),
  });
}


export function createCallLlmForPlugin(
  conversationLoop: ConversationLoop,
  options: CallLlmRateLimitOptions = {},
): (pluginId: string, prompt: string, opts?: { maxTokens?: number; systemPrompt?: string; signal?: AbortSignal },
) => Promise<string> {
  const maxCalls = options.maxCalls ?? 20;
  const windowMs = options.windowMs ?? 10 * 60 * 1000;
  const buckets = new Map<string, number[]>();

  return async (pluginId, prompt, opts) => {
    const now = Date.now();
    const arr = buckets.get(pluginId) ?? [];
    const fresh = arr.filter((t) => now - t < windowMs);
    if (fresh.length >= maxCalls) {
      logPermissionEvent("plugin_llm_rate_limited", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) }, "warn");
      throw new Error(
        `[plugin:${pluginId}] callLlm rate-limit exceeded — ${maxCalls} calls per ${windowMs}ms`,
      );
    }
    fresh.push(now);
    buckets.set(pluginId, fresh);

    logPermissionEvent("plugin_llm_called", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(pluginId) });

    return callLlmWithOptionalOutputLimit(conversationLoop, prompt, { ...opts, functionId: MODEL_CALL_FUNCTION_IDS.plugin });
  };
}

/** Non-plugin callers have no pluginId and are not rate-limited. */
export function createCallLlm(
  conversationLoop: ConversationLoop,
): (
  prompt: string,
  opts?: CallLlmOptions,
) => Promise<string> {
  return (prompt, opts) => {
    return callLlmWithOptionalOutputLimit(conversationLoop, prompt, opts);
  };
}
