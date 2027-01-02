import { createCardAnswerRecorder } from "../../permissions/approval-record.js";
import { unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { surfaceForContents } from "../../main/approval-surfaces.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "../../engine/telemetry/model-call-ids.js";
import { createChatGroupLifecycle } from "../chat-group-lifecycle.js";
import { logPermissionEvent, permissionLogId, permissionLogReasonCode } from "../../lib/permission-log.js";
/** Wire loop-dependent services late; retain the event-bridge disposer for refresh and shutdown. */
import { openOAuthLogin, type OpenOAuthLogin } from "../../main/oauth-login.js";
import { createRoutineEngine } from "../routine.js";
import { MAIN_CHAT_GROUP_ID } from "../../contract/app-contract.js";
import {
  createPostTurnHookChain,
  createConversationLoop,
  createRoutineConversationLoop,
  createSideChatConversationLoop,
  createCallLlm,
  createCallLlmForPlugin,
  type CommonConversationServices,
} from "../conversation.js";
import { MemoryManager, type MemoryManagerOptions } from "../../memory/memory-manager.js";
import { SIDE_CHAT_SESSION_NAMESPACE, SUBAGENT_SESSION_NAMESPACE } from "../../shared/session-store-path.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { readPermissionSettings } from "../../permissions/permission-settings-store.js";
import { updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { retainedDescendantWorkspaceRoots } from "../../permissions/workspace-root-reconciler.js";
import { broadcastPermissionConfigChangedFromHost } from "../permission-config-broadcast.js";
import { PreferenceRefreshService } from "../../memory/preference-refresh-service.js";
import { MemoryConsolidationService, MemoryMaintenanceCoordinator, sessionMemoryProject } from "../../memory/memory-consolidation-service.js";
import { SkillMemoryService } from "../../memory/skill-memory-service.js";
import { SkillMemoryStore } from "../../memory/skill-memory-store.js";
import { observeWorkflowSkillMemory } from "./skill-memory-work-board.js";
import { hasCurrentSkillMemoryRoutineEvidence } from "../../main/routines-store.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { createMemoryManagerOneShotResolver } from "../../memory/memory-manager-model-route.js";
import { MemoryLifecycleService } from "../../memory/memory-lifecycle-service.js";
import { MemoryUsageLog } from "../../memory/memory-usage-log.js";
import { resolveSystemSubagentRoute } from "../../engine/system-subagent-route.js";
import { generateTextForRoute } from "../../engine/turn/provider.js";
import { SubAgentRunner } from "../../engine/subagent-runner.js";
import { A2ASubAgentMessageBus } from "../../engine/a2a-subagent-message-bus.js";
import { A2AAgentMessageBus } from "../../engine/a2a-agent-message-bus.js";
import { A2AAgentMessageMailbox } from "../../engine/a2a-agent-message-mailbox.js";
import { ParentDirectiveMailbox } from "../../engine/parent-directive-mailbox.js";
import { SubAgentMessageMailbox } from "../../engine/subagent-message-mailbox.js";
import { createWorkBoardEngine, type WorkBoardEngine,
} from "../../core/work-board-engine.js";
import { createWorkBoardReporter, type WorkBoardReporter,
} from "../../work-board/work-report.js";
import { appendMemory } from "../../work-board/work-memory.js";
import { governedWorkflowOutput } from "./workflow-output-invocation.js";
import { workflowEngineExtensions } from "./workflow-engine-extensions.js";
import { createToolEffectResolver } from "../../permissions/tool-effect-evidence.js";
import { isAuthorizedWorkspaceProjectRoot, resolveAuthorizedWorkspaceProject } from "../../main/project-root-authorization.js";
import { WORK_APPROVALS, WORK_BOARD } from "../../shared/ipc-channels.js";
import type { WorkItemChangedEventPayload } from "../../shared/work-board-types.js";
import { errorMessage } from "../../shared/error-message.js";
import { deliverWorkBoardProgress } from "../../ipc/work-board-project-scope.js";
import { fanOutToAllWindows } from "../../ipc/window-fanout.js";
import { emitEvent } from "../types.js";
import { createLogger } from "../../lib/logger.js";
import { createSubscriptionLlmProvider } from "../../main/subscription-llm-provider.js";
import {
  getSubscriptionRuntimeService,
  SubscriptionRuntimeServiceError,
  type SubscriptionRuntimeAuditSink,
} from "../../main/subscription-runtime-service.js";
import type { SubscriptionConnectionReader } from "../../engine/turn/active-chat-model.js";
import { validateExternalUrl } from "../../shared/external-url.js";
import type { LLMProvider } from "../../engine/llm/types.js";
import { isSubscriptionRuntimeUsable, type SubscriptionChatRuntimeSelection, type SubscriptionRuntimeId } from "../../shared/subscription-runtime.js";
import type { BootContext } from "../context.js";
import type { ConversationLoop } from "../../engine/conversation-loop.js";
import { captureRationalePolicyEpoch, captureRationalePolicySnapshot } from "../../tools/pipeline/rationale-policy-epoch.js";
import { localDateKey } from "../../shared/local-date.js";
import type { RationaleCoordinatorFactory } from "../../engine/turn/rationale-conversation-orchestration.js";
import type { ApprovalSurface } from "../../shared/authorization-required.js";

const log = createLogger("ave");

/** Read loops lazily and report only sessions held by a different loop. */
export function sessionHeldByOtherLoop(
  loops: () => Iterable<ConversationLoop>,
  self: () => ConversationLoop | undefined,
): (sessionId: string, includeSelf?: boolean) => boolean {
  return (sessionId, includeSelf) => {
    const me = includeSelf ? undefined : self();
    for (const loop of loops()) {
      if (loop !== me && (loop.getSessionId() === sessionId || loop.getSessionLoadTarget?.() === sessionId)) return true;
    }
    return false;
  };
}

export interface SubscriptionChatLoopBindings {
  readonly isSubscriptionConnected: SubscriptionConnectionReader;
  readonly subscriptionProviderFactory: (
    selection: SubscriptionChatRuntimeSelection,
    fallbackSelection?: SubscriptionChatRuntimeSelection,
  ) => LLMProvider | null;
}

/** Accept normalized settings only; the shared runtime owns credentials and transport. */
export function createSubscriptionChatLoopBindings(): SubscriptionChatLoopBindings {
  const openAuthorizationUrl: OpenOAuthLogin = async (url, options) => {
    const validated = validateExternalUrl(url);
    if (!validated.ok) {
      throw new SubscriptionRuntimeServiceError("subscription-verification-url-unavailable");
    }
    await openOAuthLogin(validated.url, options);
  };
  const audit: SubscriptionRuntimeAuditSink = (event) => {
    const requestKind = typeof event.requestKind === "string" && /^[a-z-]{1,80}$/.test(event.requestKind)
      ? permissionLogId(event.requestKind)
      : undefined;
    logPermissionEvent("subscription_runtime_warning", {
      sessionId: "subscription-runtime", provider: permissionLogId(event.provider),
      outcome: permissionLogId(event.outcome), requestKind,
      reason: event.reason === undefined ? undefined : permissionLogReasonCode(event.reason),
    }, "warn");
  };
  return Object.freeze({
    isSubscriptionConnected: async (provider: SubscriptionRuntimeId) => {
      try {
        const runtime = await getSubscriptionRuntimeService(openAuthorizationUrl, { audit });
        return isSubscriptionRuntimeUsable(await runtime.getStatus(provider, { allowCached: true }));
      } catch {
        return false;
      }
    },
    subscriptionProviderFactory: (
      selection: SubscriptionChatRuntimeSelection,
      fallbackSelection?: SubscriptionChatRuntimeSelection,
    ) => createSubscriptionLlmProvider({
      selection,
      ...(fallbackSelection ? { fallbackSelection } : {}),
      openAuthorizationUrl,
      runtimeServiceOptions: { audit },
    }),
  });
}

export interface IsolatedConversationMemoryManagers {
  sideChatMemoryManager: MemoryManager;
  subAgentMemoryManager: MemoryManager;
}

export interface LoopRationaleBindings {
  readonly rationaleCoordinatorFactory?: RationaleCoordinatorFactory;
  readonly closeRationaleSession?: (sessionId: string) => void;
}

export function createLoopRationaleBindings(input: {
  readonly getService: () => BootContext["rationaleHostService"];
  readonly permissionManager: BootContext["permissionManager"];
  readonly hookRunner: BootContext["hookRunner"];
  readonly scriptHookManager: BootContext["scriptHookManager"];
  readonly getLoop: () => ConversationLoop;
}): LoopRationaleBindings {
  const getRationalePolicySources = () => ({
    permissionManager: input.permissionManager,
    hookRunner: input.hookRunner,
    scriptHookManager: input.scriptHookManager,
    additionalDirectories: input.getLoop().getTurnAdditionalDirectories(),
  });
  let boundService: BootContext["rationaleHostService"];
  let boundFactory: RationaleCoordinatorFactory | undefined;
  const currentFactory = (): RationaleCoordinatorFactory | undefined => {
    const service = input.getService();
    if (!service) return undefined;
    if (service !== boundService) {
      boundService = service;
      boundFactory = service.createCoordinatorFactory({
        getRationalePolicyEpoch: () => captureRationalePolicyEpoch(getRationalePolicySources()),
        getRationalePolicySnapshot: () => captureRationalePolicySnapshot(getRationalePolicySources()),
        isSessionCurrent: (sessionId) =>
          input.getLoop().getSessionId() === sessionId,
      });
    }
    return boundFactory;
  };

  return {
    rationaleCoordinatorFactory: (factoryInput) => currentFactory()?.(factoryInput) ?? null,
    closeRationaleSession: (sessionId) => input.getService()?.closeSession(sessionId),
  };
}

export function createIsolatedConversationMemoryManagers(createSessionRepository?: MemoryManagerOptions["createSessionRepository"]): IsolatedConversationMemoryManagers {
  const sideChatMemoryManager = new MemoryManager({
    aveDir: openFeatureNamespace(SIDE_CHAT_SESSION_NAMESPACE, undefined, { role: "ordinary" }).dir,
    ...(createSessionRepository === undefined ? {} : { createSessionRepository }),
  });
  sideChatMemoryManager.load();
  const subAgentMemoryManager = new MemoryManager({
    aveDir: openFeatureNamespace(SUBAGENT_SESSION_NAMESPACE, undefined, { role: "ordinary" }).dir,
    ...(createSessionRepository === undefined ? {} : { createSessionRepository }),
  });
  subAgentMemoryManager.load();
  return { sideChatMemoryManager, subAgentMemoryManager };
}

export async function wireConversation(
  ctx: BootContext,
  removedWorkspaceRoots: readonly string[],
  isolatedMemoryManagers: IsolatedConversationMemoryManagers,
  approvalSurface: ApprovalSurface,
): Promise<void> {
  const {
    settingsService,
    systemPromptBuilder,
    toolRegistry,
    memoryManager,
    memoryCaptureService,
    permissionManager,
    approvalGate,
    hookRunner,
    scriptHookManager,
    bashAstValidator,
    pluginRuntime,
    pluginOperationGrants,
    pluginOperationIdentityProvider,
    providerFetch,
    singleHopNetworkFetch,
    idleScheduler,
    skillOverlay,
    notificationService,
    rewireReviewerAgent,
    lateBinding,
    subAgentRunnerRef,
    workBoardStore,
    workBoardStorage,
    agentProfileStore,
    mainWindow,
    subscriptionProviderFactory,
    isSubscriptionConnected,
  } = ctx;
  // User-typed skill names route to the model for skill_load.
  const isSkillName = (name: string): boolean =>
    ctx.skillStore?.listCatalogSync().some((skill) => skill.name === name) ?? false;

  const { sideChatMemoryManager, subAgentMemoryManager } = isolatedMemoryManagers;

  // Resolve the active provider when queued memory review runs, not when it is queued.
  const memoryReviewChatOneShot = () => {
    const call = lateBinding.llmCallerRef.fn;
    return call ? withCallClass(call, MODEL_CALL_FUNCTION_IDS.memoryReview) : call;
  };
  const memoryReviewer = new MemoryReviewerService({
    resolveActiveChatOneShot: () => memoryReviewChatOneShot(),
    // The Settings-selected memory manager model, resolved per call like the compaction and permission reviewer models.
    resolveMemoryManagerOneShot: createMemoryManagerOneShotResolver({
      readLlmSettings: () => settingsService.get("llm"),
      chatOneShot: () => memoryReviewChatOneShot(),
      resolveSelected: async (model) => {
        const route = await resolveSystemSubagentRoute(
          { settingsService, providerFetch, subscriptionProviderFactory }, model);
        return (prompt, options) => generateTextForRoute(route.provider, route.llmSettings, prompt, options.systemPrompt,
          options.signal, {
            functionId: MODEL_CALL_FUNCTION_IDS.memoryReview,
            installedProviderPresets: settingsService.get("marketplace").installedProviderPresets,
            ...(options.rejectCutOff ? { rejectCutOff: true } : {}),
            ...(options.maxTokens === undefined ? {} : { outputTokenLimit: options.maxTokens }),
          });
      },
    }),
  });
  const skillMemory = new SkillMemoryService(new SkillMemoryStore(), {
    enabled: () => unreadSettingsPath() === undefined && settingsService.get("features")?.automaticSkillMemory === true,
    canReviewAttended: () => Boolean(ctx.host.desktop),
    authorizedProject: isAuthorizedWorkspaceProjectRoot,
    loadSkill: (name) => ctx.skillStore.load(name),
    isScheduledCurrent: (id, digest, root) => ctx.routinesStore.list()
      .some(routine => routine.id === id && hasCurrentSkillMemoryRoutineEvidence(routine, digest, root)),
  });
  skillMemory.setReviewer(memoryReviewer);

  const commonLoopServices: CommonConversationServices = {
    settingsService,
    ...(ctx.tracing.enabled ? { tracer: ctx.tracing.tracer } : {}),
    toolRegistry,
    memoryReviewer,
    permissionManager,
    approvalGate,
    approvalSurface,
    hookRunner,
    scriptHookManager,
    bashAstValidator,
    pluginRuntime,
    pluginOperationGrants,
    pluginOperationIdentityProvider,
    providerFetch,
    networkFetch: singleHopNetworkFetch,
    subscriptionProviderFactory,
    broadcastPermissionConfigChanged: () => broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []),
  };
  const routineEngine = createRoutineEngine({
    createConversationLoop: (input) => {
      let routineLoop!: ConversationLoop;
      routineLoop = createRoutineConversationLoop(
        {
          ...commonLoopServices,
          skillMemory,
          systemPromptBuilder,
          memoryManager,
          sessionHeldElsewhere: sessionHeldElsewhereFor(() => routineLoop),
        },
        { scope: input.scope });
      return routineLoop;
    },
    // Resolve inherited routine scope from the live active set at fire time.
    getActivePluginIds: () => pluginRuntime.listPluginIds(),
  });
  // Keep routine scope fail-closed even if durable pruning fails.
  if (removedWorkspaceRoots.length > 0) {
    const retainedWorkspaceRoots = readPermissionSettings().permissions.additionalDirectories;
    for (const root of removedWorkspaceRoots) {
      routineEngine.revokeWorkspaceRoot(root, {
        preserveRoots: retainedDescendantWorkspaceRoots(root, retainedWorkspaceRoots),
      });
    }
  }

  const { postTurnHookChain } = createPostTurnHookChain({
    memoryManager,
    idleScheduler,
    settingsService,
    memoryCaptureService,
  });

  // A paired page saves what its answer remembers as the window does, also where no window is open.
  approvalGate.setCardAnswerRecorder(createCardAnswerRecorder({
    approvalGate, conversationLoop: { permissionManager },
    configChanged: () => broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []),
  }));

  let conversationLoop!: ConversationLoop;
  // Main, group and routine loops share storage, so held-session checks must inspect every other loop. A routine loop holds a chat only
  // while a connected schedule runs in it.
  const sessionHeldElsewhereFor = (self: () => ConversationLoop) => {
    const heldByOtherLoop = sessionHeldByOtherLoop(() => [conversationLoop, ...heldGroupLoops(), ...routineEngine.liveLoops()], self);
    return (sessionId: string, includeSelf?: boolean): boolean =>
      memoryManager.sessions.isSessionDeletionActive(sessionId) || heldByOtherLoop(sessionId, includeSelf);
  };
  const rationaleBindingsFor = (getLoop: () => ConversationLoop) => createLoopRationaleBindings({
    getService: () => ctx.rationaleHostService,
    permissionManager,
    hookRunner,
    scriptHookManager,
    getLoop,
  });
  const getAdditionalDirectories = () => readPermissionSettings().permissions.additionalDirectories;
  const chatLoopDeps = {
    ...commonLoopServices,
    compactNewMainSessions: !!ctx.host.desktop && approvalSurface === "interactive",
    systemPromptBuilder,
    isSubscriptionConnected,
    supportsA2AParentDelivery: true,
    memoryManager,
    routineEngine,
    getAdditionalDirectories,
    skillOverlay,
    skillMemory,
    isSkillName,
    notificationService,
    rewireReviewerAgent,
  };
  conversationLoop = createConversationLoop({
    ...chatLoopDeps,
    memoryCaptureService,
    idleScheduler,
    postTurnHookChain,
    sessionGoalStore: ctx.sessionGoalStore,
    sessionHeldElsewhere: sessionHeldElsewhereFor(() => conversationLoop),
    ...rationaleBindingsFor(() => conversationLoop),
  });
  updateApprovalSurface({ kind: "attach", sessionId: conversationLoop.getSessionId(), surface: surfaceForContents(mainWindow?.webContents) });

  // Side chat uses its own feature namespace while sharing main-chat model and permission policy.
  let sideChatConversationLoop!: ConversationLoop;
  // Declare pane loops before the rail so both can check held sessions in their shared store.
  const paneLoops = new Map<string, { windowId: number; tabId: string; loop: ConversationLoop }>();
  const sideSessionHeldElsewhereFor = (self: () => ConversationLoop) =>
    sessionHeldByOtherLoop(() => [sideChatConversationLoop, ...[...paneLoops.values()].map((entry) => entry.loop)], self);
  const sideChatLoopDeps = { ...commonLoopServices, sideChatMemoryManager, getAdditionalDirectories };
  sideChatConversationLoop = createSideChatConversationLoop({
    ...sideChatLoopDeps,
    sessionHeldElsewhere: sideSessionHeldElsewhereFor(() => sideChatConversationLoop),
    ...rationaleBindingsFor(() => sideChatConversationLoop),
  });
  ctx.sideChatConversationLoop = sideChatConversationLoop;

  // Each pane owns a loop, rationale bindings, and post-turn chain for concurrent streaming.
  const paneKey = (windowId: number, tabId: string) => `${windowId}\u0000${tabId}`;
  ctx.paneChatLoops = {
    resolve: (windowId, tabId) => {
      const existing = paneLoops.get(paneKey(windowId, tabId));
      if (existing) return existing.loop;
      let paneLoop!: ConversationLoop;
      paneLoop = createSideChatConversationLoop({
        ...sideChatLoopDeps,
        paneWindowId: windowId,
        sessionHeldElsewhere: sideSessionHeldElsewhereFor(() => paneLoop),
        ...rationaleBindingsFor(() => paneLoop),
      });
      const owner = ctx.host.desktop?.getAppWindows().find((window) => window.id === windowId);
      updateApprovalSurface({ kind: "attach", sessionId: paneLoop.getSessionId(), surface: surfaceForContents(owner?.webContents) });
      paneLoops.set(paneKey(windowId, tabId), { windowId, tabId, loop: paneLoop });
      return paneLoop;
    },
    get: (windowId, tabId) => paneLoops.get(paneKey(windowId, tabId))?.loop,
    release: (windowId, tabId) => {
      const entry = paneLoops.get(paneKey(windowId, tabId));
      if (!entry) return undefined;
      paneLoops.delete(paneKey(windowId, tabId));
      entry.loop.retirePromptCache();
      entry.loop.abortCurrentTurn(new Error("pane chat ended"));
      updateApprovalSurface({ kind: "release", sessionId: entry.loop.getSessionId() });
      return entry.loop;
    },
    inWindow: (windowId) => [...paneLoops.values()]
      .filter((entry) => entry.windowId === windowId)
      .map(({ tabId, loop }) => ({ tabId, loop })),
    holding: (sessionId) => [...paneLoops.values()].find((entry) => entry.loop.getSessionId() === sessionId),
    all: () => [...paneLoops.values()].map((entry) => entry.loop),
  };
  ctx.sideChatMemoryManager = sideChatMemoryManager;

  // Each streaming tile needs its own loop; main-chat tiles share the main session store.
  // Only the primary loop drives window-wide idle and memory-capture services.
  const chatGroupLifecycle = createChatGroupLifecycle(() => {
    let groupLoop!: ConversationLoop;
    // Each group needs its own post-turn chain to attribute persistence to the right session.
    const { postTurnHookChain: groupPostTurnHookChain } = createPostTurnHookChain({
      memoryManager,
      settingsService,
    });
    groupLoop = createConversationLoop({
      ...chatLoopDeps,
      postTurnHookChain: groupPostTurnHookChain,
      sessionGoalStore: ctx.sessionGoalStore,
      sessionHeldElsewhere: sessionHeldElsewhereFor(() => groupLoop),
      ...rationaleBindingsFor(() => groupLoop),
    });
    return groupLoop;
  });
  const heldGroupLoops = () => chatGroupLifecycle.held().flatMap(({ loop }) => loop ? [loop] : []);
  ctx.chatGroupLifecycle = chatGroupLifecycle;
  ctx.listChatGroupLoops = () => [conversationLoop, ...heldGroupLoops()];
  ctx.findLoopBySessionId = (sessionId) => conversationLoop.getSessionId() === sessionId
    ? conversationLoop
    : chatGroupLifecycle.active().find(({ loop }) => loop?.getSessionId() === sessionId)?.loop;
  ctx.findChatGroupLoop = (id) => {
    const { place } = chatGroupLifecycle.main;
    if (id === (place === "home" ? MAIN_CHAT_GROUP_ID : place?.label)) return conversationLoop;
    return chatGroupLifecycle.active().find(({ label }) => label === id)?.loop;
  };

  lateBinding.conversationLoopRef.fn = conversationLoop;
  lateBinding.llmCallerRef.fn = createCallLlm(conversationLoop);
  const syncSkillMemorySetting = () => skillMemory.onSettingChanged(
    settingsService.getSaved("features")?.automaticSkillMemory === true,
    settingsService.getSavedSkillMemoryGeneration(),
  );
  let initialSkillMemorySetting: ReturnType<typeof syncSkillMemorySetting> | undefined;
  whenSettingsRead(() => {
    settingsService.onChanged("features", () => { void syncSkillMemorySetting(); });
    initialSkillMemorySetting = syncSkillMemorySetting();
    return initialSkillMemorySetting;
  });
  if (!ctx.host.desktop && settingsService.getSaved("features")?.automaticSkillMemory === true) {
    await initialSkillMemorySetting;
  }
  memoryCaptureService.setMemoryReviewer(memoryReviewer);
  lateBinding.pluginCallLlmRef.fn = createCallLlmForPlugin(conversationLoop,
  );
  log.info("boot: plugin callLlm ready (rate-limited)");

  // Memories go to a model unattended only after the person used Ave with the notice about it in the inbox.
  const wasToldAboutIdleMemory = () => settingsService.get("system")?.idleMemoryNoticeSeen !== undefined;
  const preferenceRefreshService = new PreferenceRefreshService({
    memoryManager,
    memoryReviewer,
    isIdleRefreshEnabled: () => settingsService.get("features")?.idlePreferenceRefresh === true && wasToldAboutIdleMemory(),
  });
  const memoryConsolidationService = new MemoryConsolidationService({
    memoryManager,
    memoryReviewer,
    isIdleConsolidationEnabled: () => settingsService.get("features")?.idleMemoryConsolidation === true && wasToldAboutIdleMemory(),
  });
  // Automatic forgetting (owner decision 2026-12-21): on by default, soft (retired area), pinned memories untouched.
  const memoryLifecycleService = new MemoryLifecycleService({
    memoryManager,
    memoryReviewer,
    // A reader on the same file as the writer the prompt builder holds; it never appends.
    readUsage: () => new MemoryUsageLog({ aveDir: memoryManager.getDir() }).readUsage(),
  });
  // One idle listener serializes preference refresh before memory consolidation.
  const memoryMaintenanceCoordinator = new MemoryMaintenanceCoordinator({
    memoryCaptureService,
    idleScheduler,
    preferenceRefreshService,
    memoryConsolidationService,
    memoryLifecycleService,
    getCurrentProject: () => sessionMemoryProject(conversationLoop),
    isWorkRunning: () => subAgentRunnerRef.fn?.hasRunningChild() === true
      || [conversationLoop, ...heldGroupLoops(), sideChatConversationLoop, ...(ctx.paneChatLoops?.all() ?? []), ...routineEngine.liveLoops()]
        .some((loop) => loop.hasActiveTurn()),
  });
  whenSettingsRead(() => memoryMaintenanceCoordinator.start());

  // Use a dedicated feature namespace so sub-agent transcripts stay out of the main session list.
  const subAgentMessagingNamespace = openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" });
  const subAgentMessageMailbox = new SubAgentMessageMailbox(
    subAgentMessagingNamespace,
  );
  const subAgentMessageBus = new A2ASubAgentMessageBus({
    parentLoop: conversationLoop,
    mailbox: subAgentMessageMailbox,
    settingsService,
    resolveChildAddress: async (parentSessionId, childSessionId, messageId) => {
      const runner = subAgentRunnerRef.fn;
      return runner
        ? await runner.resolveSubAgentAddress(parentSessionId, childSessionId, messageId,
          )
        : null;
    },
    releaseEphemeralChildAddress: (parentSessionId, childSessionId, messageId,
    ) =>
      subAgentRunnerRef.fn?.releaseEphemeralParentDelivery(
        parentSessionId,
        childSessionId,
        messageId,
      ),
  });
  // Wake pending messages after the parent releases its turn, even without a round boundary.
  conversationLoop.onTurnSettled((sessionId) => {
    subAgentMessageBus.notifyTurnSettled(sessionId);
  });
  const agentMessageMailbox = new A2AAgentMessageMailbox(
    subAgentMessagingNamespace,
  );
  // Keep one messaging domain directory and a separate store for each edge.
  const parentDirectiveMailbox = new ParentDirectiveMailbox(
    subAgentMessagingNamespace,
  );
  const agentMessageBus = new A2AAgentMessageBus({
    parentBus: subAgentMessageBus,
    mailbox: agentMessageMailbox,
    createOriginActivityResolver: () => subAgentRunnerRef.fn?.createOriginActivityResolver(),
    resolveSender: async (senderChildSessionId) => {
      const runner = subAgentRunnerRef.fn;
      return runner ? await runner.resolveSubAgentSender(senderChildSessionId) : null;
    },
    resolvePeer: async (
      senderChildSessionId,
      recipientChildSessionId) => {
      const runner = subAgentRunnerRef.fn;
      return runner
        ? await runner.resolveSubAgentPeer(
            senderChildSessionId,
            recipientChildSessionId,
          )
        : { ok: false, reason: "unknown-sender" };
    },
  });

  // Reuse parent dependencies, but construct a fresh loop for each sub-agent.
  subAgentRunnerRef.fn = new SubAgentRunner({
    parentDeps: {
      settingsService,
      systemPromptBuilder,
      toolRegistry,
      memoryManager,
      memoryReviewer,
      permissionManager,
      approvalGate,
      approvalSurface,
      bashAstValidator,
      hookRunner,
      scriptHookManager,
      pluginOperationGrants,
      pluginOperationIdentityProvider,
      getAdditionalDirectories: () => readPermissionSettings().permissions.additionalDirectories,
      ...(conversationLoop.deps?.isDefaultProjectRoot
        ? { isDefaultProjectRoot: conversationLoop.deps.isDefaultProjectRoot }
        : {}),
      ...(conversationLoop.deps?.getDefaultProject
        ? { getDefaultProject: conversationLoop.deps.getDefaultProject }
        : {}),
      ...(conversationLoop.deps?.authorizeProject
        ? { authorizeProject: conversationLoop.deps.authorizeProject }
        : {}),
      rewireReviewerAgent,
      providerFetch,
      networkFetch: singleHopNetworkFetch,
      subscriptionProviderFactory,
    },
    toolRegistry,
    subAgentMemoryManager,
    messageBus: subAgentMessageBus,
    agentMessageBus,
    parentDirectiveMailbox,
    // Stage sessions of a task the board no longer holds are deleted (item delete, run end, and the boot sweep below).
    workBoardItemIds: () => workBoardStore.heldItemIds(),
  });
  // Finish stage cleanup that a quit or a failed shell teardown cut short. In the background: boot does not wait on it.
  void subAgentRunnerRef.fn.sweepDeletedWorkBoardStages().then((deleted) => {
    if (deleted.length > 0) log.info("boot: deleted %d stage session(s) of removed work-board tasks", deleted.length);
  }, (err: unknown) => log.warn("boot: work-board stage sweep failed (non-fatal): %s", (err as Error).message));
  // Skill bodies are tool results; skill_load records authorization for later skill_read calls.

  // Create the Work Board engine after its runner dependency exists.
  const unattendedEffects = createToolEffectResolver(ctx.toolRegistry);
  permissionManager.setUnattendedToolEffectResolver(unattendedEffects);
  const observeWorkflowSkills = ctx.host.desktop ? observeWorkflowSkillMemory(workBoardStore, skillMemory) : undefined;
  const workflow = workflowEngineExtensions(workBoardStore, ctx.workflowTemplateStore, permissionManager,
    governedWorkflowOutput(toolRegistry, conversationLoop.toolExecutor, approvalGate, id => ctx.mcpManager.transportEndpoint(id)), unattendedEffects,
    () => settingsService.getSaved("features"), (id, root) => ctx.routinesStore.changesProjectFiles(id, root));
  ctx.disposeStageWorkspaces = workflow.workspace.dispose;
  const workBoardEngine: WorkBoardEngine = createWorkBoardEngine({
    store: workBoardStore,
    skillMemory,
    getRunner: () => subAgentRunnerRef.fn,
    getAgentProfile: (name) => agentProfileStore.load(name),
    emitProgress: (event, project, isOwnerCurrent) => {
      const deliver = (root: string | undefined) =>
        deliverWorkBoardProgress(ctx.host.desktop?.getAppWindows() ?? [], event, root, { logger: log });
      if (project) deliver(project.projectRoot);
      else void workBoardStore.get(event.itemId).then(result => {
        if (result.status === "found") deliver(result.item.projectRoot);
      }).catch((error: unknown) => log.warn("Work board progress scope could not be read: %s", errorMessage(error)));
      observeWorkflowSkills?.(event, project, isOwnerCurrent);
    },
    // Append bounded project learnings best-effort; memory failures must not fail a run.
    onRunComplete: ({ itemId, title, projectRoot }) =>
      appendMemory(workBoardStorage, [
        `${localDateKey(new Date())}: autonomous run completed — #${itemId} ${title}`,
        ],
        projectRoot ? { projectRoot } : undefined,
      ),
    // Persist each run’s conversations so context survives restart and accumulates across reruns.
    transcriptStorage: workBoardStorage,
    workflow: {
      ...workflow,
      resolveProjectRoot: (projectRoot) => {
        const resolved = resolveAuthorizedWorkspaceProject(projectRoot);
        return resolved.authorized && resolved.project ? resolved.project.projectRoot : null;
      },
      readBreaker: (sessionId) => permissionManager.getJudgeBreaker().snapshot(sessionId),
      templates: ctx.workflowTemplateStore,
      attachments: ctx.workflowTemplateStore,
      scopeAuthorised: (scope) => scope.kind === "all" || isAuthorizedWorkspaceProjectRoot(scope.projectRoot),
      itemChanged: (itemId) => {
        const windows = ctx.host.desktop?.getAppWindows() ?? [];
        fanOutToAllWindows(windows, WORK_BOARD.itemChanged,
          { itemId, change: "updated", changedAt: new Date().toISOString() } satisfies WorkItemChangedEventPayload, { logger: log });
        fanOutToAllWindows(windows, WORK_APPROVALS.changed, undefined, { logger: log });
      },
    },
  });
  // Template runs after a restart: rows are shown as the run file says and unsettled runs are taken over. Nothing starts here.
  void workBoardEngine.adoptParkedTemplateRuns().catch((err: unknown) =>
    log.warn("boot: template run adoption failed (non-fatal): %s", (err as Error).message));

  const workBoardReporter: WorkBoardReporter = createWorkBoardReporter({
    store: workBoardStore,
    storage: workBoardStorage,
    callLlm: lateBinding.llmCallerRef.fn && withCallClass(lateBinding.llmCallerRef.fn, MODEL_CALL_FUNCTION_IDS.workReport),
    emit: emitEvent,
  });

  ctx.routineEngine = routineEngine;
  ctx.postTurnHookChain = postTurnHookChain;
  ctx.conversationLoop = conversationLoop;
  ctx.preferenceRefreshService = preferenceRefreshService;
  ctx.memoryConsolidationService = memoryConsolidationService;
  ctx.memoryMaintenanceCoordinator = memoryMaintenanceCoordinator;
  ctx.workBoardEngine = workBoardEngine;
  ctx.workBoardReporter = workBoardReporter;
}

/** Bind one consumer's call class onto the shared late-bound one-shot caller. */
function withCallClass<O extends { functionId?: ModelCallFunctionId }>(
  call: (prompt: string, opts?: O) => Promise<string>,
  functionId: ModelCallFunctionId,
): (prompt: string, opts?: O) => Promise<string> {
  return (prompt, opts) => call(prompt, { ...opts, functionId } as O);
}
