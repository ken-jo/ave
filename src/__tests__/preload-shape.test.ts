import { requiredValue } from "./support/required-value.js";
import { DEFAULT_APPEARANCE } from "../shared/appearance-settings.js";
/**
 * Preload contextBridge shape lock.
 *
 * Mocks electron's `contextBridge.exposeInMainWorld` to record every exposed
 * world `(worldName, apiObject)`, imports `src/preload.ts`, and snapshots a
 * DEEP shape of each world: the sorted top-level keys plus, for each nested
 * object value, one level of sorted keys. This locks the `window.*` world
 * names and their exposed API members, including canonical namespace ownership.
 *
 * Values are intentionally NOT captured (only `typeof` / nested key lists) so
 * env-dependent values (e.g. `__aveDevMode`, platform flags) stay
 * deterministic across machines.
 *
 * Mock scaffolding mirrors `src/__tests__/preload.test.ts` (which already
 * imports preload successfully).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { WORK_BOARD, ALERTS } from "../shared/ipc-channels.js";
import { CHANNELS } from "../contract/app-contract.js";
import type { AveApi } from "../ui/renderer/types.js";
import { ensureInstalledContent, resetInstalledContentForTests } from "../ui/renderer/installed-content.js";

const exposed = new Map<string, unknown>();
const mockInvoke = vi.fn();
const mockOn = vi.fn();
const mockRemoveListener = vi.fn();
const mockUserActivation = { isActive: false };
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("file:///Applications/Ave.app/dist/index.html") });

vi.mock("../preload/browser-native-input.js", () => ({ installBrowserNativeInput: vi.fn() }));

// Named exports only — mirrors the named-import shape in preload.ts.
vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((key: string, value: unknown) => {
      exposed.set(key, value);
    }),
  },
  ipcRenderer: {
    sendSync: vi.fn(() => ({ ok: true, appearance: DEFAULT_APPEARANCE, glass: "unsupported" })),
    invoke: mockInvoke,
    on: mockOn,
    removeListener: mockRemoveListener,
  },
}));

// Some node/bun runtimes leave `globalThis.navigator` undefined; preload reads
// `navigator.userActivation` inside its bridge functions, so stub it first.
if (typeof globalThis.navigator !== "object" || globalThis.navigator === null) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
}
Object.defineProperty(globalThis.navigator, "userActivation", {
  configurable: true,
  value: mockUserActivation,
});

/**
 * Deep shape: primitives → their `typeof` (or `"null"`); objects → an object
 * mapping each sorted key to either its nested one-level sorted key list
 * (nested plain objects), `"array"`, or the leaf `typeof`.
 */
function deepShape(value: unknown): unknown {
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  if (Array.isArray(value)) return "array";
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v === null) {
      out[key] = "null";
    } else if (Array.isArray(v)) {
      out[key] = "array";
    } else if (typeof v === "object") {
      out[key] = Object.keys(v as Record<string, unknown>).sort();
    } else {
      out[key] = typeof v;
    }
  }
  return out;
}

beforeAll(async () => {
  await import("../preload.js");
});

describe("preload contextBridge world shape lock", () => {
  it("refreshes an already subscribed renderer on a settings recovery change", async () => {
    const api = exposed.get("aveApi") as AveApi;
    const { marketplaceContent } = CHANNELS;
    mockInvoke.mockResolvedValue({ ok: true, content: { fonts: [], routineTemplates: [], broken: [] } });
    try {
      await ensureInstalledContent(api);
      const listener = mockOn.mock.calls.find(([channel]) => channel === marketplaceContent.changed)?.[1];
      expect(listener).toBeTypeOf("function");
      mockInvoke.mockClear();
      listener();
      expect(mockInvoke).toHaveBeenCalledExactlyOnceWith(marketplaceContent.installed);
      resetInstalledContentForTests();
      expect(mockRemoveListener).toHaveBeenCalledWith(marketplaceContent.changed, listener);
    } finally {
      resetInstalledContentForTests();
      mockInvoke.mockReset();
    }
  });
  it("forwards lesson deletion on the existing owner decision channel", async () => {
    const api = exposed.get("aveApi") as AveApi;
    const decision = { scopeId: "scope", action: "delete", lessonId: "lesson", digest: "version" } as const;
    mockInvoke.mockResolvedValueOnce({ ok: true });
    await expect(api.skillMemory.decide(decision)).resolves.toEqual({ ok: true });
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.skillMemory.decide, decision);
  });

  it("bridges retained run reads, progress snapshots and gesture-bound decisions", async () => {
    const api = exposed.get("aveApi") as AveApi;
    const runId = "run-a";
    const hash = "e".repeat(64);
    const stage = { runId, stageId: "report", attempt: 2, resultHash: hash, decision: "approve" } as const;
    const join = { runId, joinId: "step-1", conflictHash: hash, generation: 1, decision: "retry_merge" } as const;
    await api.getWorkBoardItem(8, runId);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.get, 8, runId);
    mockUserActivation.isActive = true;
    await api.decideWorkStage(8, stage);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.decideStage, 8, stage);
    mockUserActivation.isActive = false;
    await api.decideWorkJoin(8, join);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.decideJoin, 8, join);
    const receive = vi.fn();
    const unsubscribe = api.onWorkBoardRunProgress(receive);
    const [, listener] = mockOn.mock.calls.at(-1) ?? [];
    const progress = { itemId: 8, phase: "executing", workflowRun: { runId } };
    listener({}, progress);
    expect(receive).toHaveBeenCalledWith(progress);
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenLastCalledWith(WORK_BOARD.runProgress, listener);
  });

  it("bridges template requests and change unsubscribe without activation assertions", async () => {
    const api = exposed.get("aveApi") as AveApi;
    await api.listWorkflowTemplates(); expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateList);
    await api.getWorkflowTemplate("t"); expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateGet, "t");
    await api.getWorkflowTemplateProposal("p"); expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateProposalGet, "p");
    const input = { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" };
    mockUserActivation.isActive = true; await api.confirmWorkflowTemplate("t", input);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateConfirm, "t", input);
    mockUserActivation.isActive = false; await api.confirmWorkflowTemplate("t", input);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateConfirm, "t", input);
    const attachment = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: { kind: "all" as const } };
    mockUserActivation.isActive = true; await api.attachWorkflowTemplateSchedule(attachment);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateAttachSchedule, attachment);
    mockUserActivation.isActive = false; await api.attachWorkflowTemplateSchedule(attachment);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateAttachSchedule, attachment);
    const { scheduleId: _, ...pin } = attachment;
    const newSchedule = { ...pin, schedule: { at: "2030-01-01T12:00:00Z" } };
    await api.attachWorkflowTemplateSchedule(newSchedule);
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateAttachSchedule, newSchedule);
    mockUserActivation.isActive = true; await api.detachWorkflowTemplateSchedule("attachment");
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateDetachSchedule, "attachment");
    mockUserActivation.isActive = false; await api.detachWorkflowTemplateSchedule("attachment");
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateDetachSchedule, "attachment");
    const handler = vi.fn(); const unsubscribe = api.onWorkflowTemplatesChanged(handler);
    const listener = requiredValue(mockOn.mock.calls.at(-1))[1]; listener(); expect(handler).toHaveBeenCalledOnce();
    unsubscribe(); expect(mockRemoveListener).toHaveBeenLastCalledWith(WORK_BOARD.templatesChanged, listener);
  });
  it("attaches fresh click intent to an internal relaunch request", async () => {
    const api = exposed.get("aveApi") as AveApi;
    mockUserActivation.isActive = true;
    mockInvoke.mockResolvedValueOnce({ ok: true });
    await expect(api.relaunchApp()).resolves.toEqual({ ok: true });
    expect(mockInvoke).toHaveBeenLastCalledWith("ave:app:relaunch", { intent: { inputOrigin: "user-keyboard", userActivation: true } });
    mockUserActivation.isActive = false;
    await api.relaunchApp();
    expect(mockInvoke).toHaveBeenLastCalledWith("ave:app:relaunch", { intent: { inputOrigin: "user-keyboard", userActivation: false } });
  });
  it("exposes alert Settings and tears down kind-change listeners without forwarding the event object", async () => {
    const alerts = (exposed.get("aveApi") as AveApi).alerts!;
    await alerts.listKinds();
    await alerts.removePredecessor("fixturemail:reply");
    expect(mockInvoke).toHaveBeenCalledWith(ALERTS.removePredecessor, "fixturemail:reply");
    await alerts.setKind("@host:due-soon", { enabled: true });
    await alerts.setOsNotificationsEnabled(false);
    await alerts.listOpen();
    expect(mockInvoke).toHaveBeenCalledWith(ALERTS.listKinds);
    expect(mockInvoke).toHaveBeenCalledWith(ALERTS.setKind, "@host:due-soon", { enabled: true });
    expect(mockInvoke).toHaveBeenCalledWith(ALERTS.setOsNotificationsEnabled, false);
    expect(mockInvoke).toHaveBeenCalledWith(ALERTS.listOpen);
    const handler = vi.fn();
    const dispose = alerts.onKindsChanged(handler);
    const listener = mockOn.mock.calls.findLast(([channel]) => channel === ALERTS.kindsChanged)![1];
    listener({ sender: "not forwarded" });
    expect(handler).toHaveBeenCalledWith();
    dispose();
    expect(mockRemoveListener).toHaveBeenCalledWith(ALERTS.kindsChanged, listener);
  });
  it("exposes the expected set of worlds", () => {
    expect([...exposed.keys()].sort()).toMatchInlineSnapshot(`
      [
        "__aveDevMode",
        "__aveInitialAppearance",
        "ave",
        "aveApi",
        "aveDrop",
        "aveHost",
        "avePlatform",
        "aveWindow",
      ]
    `);
  });

  it.each(["permission", "approval", "userApproval", "policy", "mcp"])("exposes %s only in the canonical world", (namespace) => {
    expect(exposed.get("aveApi")).not.toHaveProperty(namespace);
    expect(exposed.get("ave")).toHaveProperty(namespace, expect.any(Object));
  });

  it("locks each exposed world's deep shape", () => {
    const worlds: Record<string, unknown> = {};
    for (const name of [...exposed.keys()].sort()) {
      worlds[name] = deepShape(exposed.get(name));
    }
    const map = (exposed.get('aveApi') as AveApi).memoryMap;
    expect(typeof map.buildView).toBe(process.platform === 'win32' ? 'function' : 'undefined');
    const internal = worlds.aveApi as { memoryMap: string[] };
    internal.memoryMap = internal.memoryMap.filter(name => name !== 'buildView');
    expect(worlds).toMatchInlineSnapshot(`
      {
        "__aveDevMode": "boolean",
        "__aveInitialAppearance": {
          "darkScheme": "string",
          "language": "string",
          "lightScheme": "string",
          "mode": "string",
          "schemaVersion": "number",
          "terminal": [
            "copyOnSelect",
            "cursorStyle",
            "optionAsMeta",
            "scrollback",
            "shell",
          ],
          "terminalFont": [
            "family",
            "lineHeight",
            "size",
          ],
          "zoomLevel": "number",
        },
        "ave": {
          "approval": [
            "listPending",
            "onRequest",
            "onSettled",
            "respond",
            "selectSentence",
          ],
          "attach": [
            "openExternal",
            "openFile",
            "readImage",
            "redeemDrop",
            "release",
            "saveClipboardImage",
          ],
          "documentEngine": [
            "cancel",
            "install",
            "status",
            "uninstall",
          ],
          "env": [
            "debugStream",
            "enableDevConsole",
            "isDev",
            "isE2E",
            "transcriptWindow",
          ],
          "mcp": [
            "addConfig",
            "attachResource",
            "attachResourceTemplate",
            "authenticate",
            "callTool",
            "clearApiKey",
            "disposeUiSession",
            "downloadFile",
            "getConfigPath",
            "getConfigs",
            "getManagementState",
            "getPrompt",
            "kill",
            "listResourceTemplates",
            "listResources",
            "onServerDisconnected",
            "postUiMessage",
            "postUiModelContext",
            "readUiResource",
            "removeConfig",
            "servers",
            "setApiKey",
            "startServer",
            "undoRemove",
          ],
          "permission": [
            "addRule",
            "dirDispatch",
            "egressGrantRevoke",
            "egressGrantsList",
            "getConversationShellRoute",
            "getMode",
            "homeTrustApprove",
            "homeTrustRemove",
            "homeTrustRepairAccess",
            "homeTrustReview",
            "hookTrustList",
            "hookTrustReview",
            "judgeGet",
            "judgeSet",
            "listRules",
            "listScopedRules",
            "onConfigChanged",
            "onConversationShellRouteChanged",
            "onHomeTrustReviewChanged",
            "onManifestViolation",
            "onModeChanged",
            "onRecentlyDeniedChanged",
            "onReviewSuggestion",
            "onSandboxCapabilityChanged",
            "onUserApprovalHit",
            "recentlyDeniedList",
            "recentlyDeniedRerun",
            "removeRule",
            "removeScopedRule",
            "reviewerDispatch",
            "sandboxCapability",
            "setConversationShellRoute",
            "setMode",
            "updateSecuritySettings",
            "upstreamProxyGet",
            "upstreamProxySet",
            "watchedQuarantineList",
            "watchedQuarantineRestore",
            "windowsExtensionTrustRevoke",
          ],
          "pluginConfig": [
            "get",
            "getSchema",
            "listSecretKeys",
            "set",
            "setSecret",
          ],
          "policy": [
            "get",
            "set",
          ],
          "preview": [
            "acknowledgeDocumentOpen",
            "acknowledgeObservation",
            "onAgentObservation",
            "onDocumentOpen",
            "onObservationPreview",
            "readDocument",
            "readFile",
            "requestObservationPreview",
          ],
          "ui": [
            "onDynamicMenuAction",
            "onNativeContextMenuAction",
            "showDynamicMenu",
            "showNativeContextMenu",
          ],
          "userApproval": [
            "list",
            "listSession",
            "record",
            "revokeByKey",
          ],
          "workspace": [
            "dropPrepare",
            "listDir",
            "listRoots",
            "openInEditor",
            "openPath",
            "pickRoot",
            "previewRemoveRoot",
            "readForEdit",
            "removeRoot",
            "reveal",
            "saveEdit",
            "searchFiles",
          ],
        },
        "aveApi": {
          "acceptWorkProposal": "function",
          "acknowledgeRoutineFailure": "function",
          "acknowledgeRoutineResult": "function",
          "addRoutine": "function",
          "addWorkBoardItem": "function",
          "agentSetupExport": "function",
          "agentSetupImport": "function",
          "alerts": [
            "cardClosed",
            "listKinds",
            "listOpen",
            "onKindsChanged",
            "removePredecessor",
            "setKind",
            "setOsNotificationsEnabled",
          ],
          "applyClaudeDesktopMcpImport": "function",
          "approvePluginBackgroundEffects": "function",
          "archiveWorkflowTemplate": "function",
          "artifactShare": [
            "ngrokInstalled",
            "onChanged",
            "snapshot",
            "start",
            "stop",
            "stopOther",
          ],
          "attachWorkflowTemplateSchedule": "function",
          "browserTabs": [
            "bindTab",
            "completeFocus",
            "getSessionBindings",
            "getState",
            "nativeSurface",
            "onControl",
            "onNativeSurfaceChanged",
            "onSessionBindingsChanged",
            "onTabOp",
            "pause",
            "refuseTabOp",
            "resume",
            "stop",
          ],
          "browserWorkspace": [
            "agentSiteGrant",
            "answerPrompt",
            "cancelDownload",
            "capture",
            "clearData",
            "clearHistory",
            "clearSiteData",
            "deleteHistory",
            "find",
            "getState",
            "load",
            "onAttachBlocked",
            "onChanged",
            "onFindResult",
            "onOpenTab",
            "onPageShortcut",
            "preview",
            "retryLoad",
            "revokeAgentSiteGrant",
            "setBookmark",
            "setPageShortcuts",
            "setSitePermission",
            "showDownload",
            "stopFind",
            "stopLoad",
            "userNavigation",
            "zoom",
          ],
          "callPluginMethod": "function",
          "cancelWorkBoardRun": "function",
          "captureUserKeyboardIntent": "function",
          "chatAbort": "function",
          "chatBranchFromCheckpoint": "function",
          "chatCompact": "function",
          "chatContinueLastUser": "function",
          "chatControlShellTask": "function",
          "chatConversationModel": "function",
          "chatConversationModelSet": "function",
          "chatDecideTurnReview": "function",
          "chatEditResend": "function",
          "chatEnterCheckpointView": "function",
          "chatExitCheckpointView": "function",
          "chatExport": "function",
          "chatFork": "function",
          "chatGetHistory": "function",
          "chatGetSubAgentTranscript": "function",
          "chatGetTurnReview": "function",
          "chatGetVerbatimToolResult": "function",
          "chatGetWriteDiff": "function",
          "chatGroup": "function",
          "chatGroupRelease": "function",
          "chatGuide": "function",
          "chatImport": "function",
          "chatListCustomCommands": "function",
          "chatListShellTasks": "function",
          "chatMainActiveState": "function",
          "chatNew": "function",
          "chatQueueInput": "function",
          "chatRetryEffort": "function",
          "chatRewindTo": "function",
          "chatRoute": "function",
          "chatSend": "function",
          "chatSessionDelete": "function",
          "chatSessionDeleteMany": "function",
          "chatSessionHistory": "function",
          "chatSessionResume": "function",
          "chatSessionUpdate": "function",
          "chatSessions": "function",
          "checkForAppUpdates": "function",
          "clearSessionGoal": "function",
          "clearSessionTasks": "function",
          "clearWorkBoardRun": "function",
          "cliCommand": [
            "install",
            "remove",
            "status",
          ],
          "completeWorkBoardItem": "function",
          "confirmWorkflowTemplate": "function",
          "decideWorkJoin": "function",
          "decideWorkPlan": "function",
          "decideWorkStage": "function",
          "decisionModelAdd": "function",
          "decisionModelCheck": "function",
          "decisionModelRemove": "function",
          "decisionModels": "function",
          "deleteApiKey": "function",
          "deletePersonaPrompt": "function",
          "deleteWebApiKey": "function",
          "detachWorkflowTemplateSchedule": "function",
          "dev": [
            "getPreflightStatus",
            "setPreflightOverride",
          ],
          "diagnostics": [
            "crashList",
            "export",
          ],
          "dismissWorkProposal": "function",
          "documentEngine": [
            "cancel",
            "install",
            "status",
            "uninstall",
          ],
          "downloadAppUpdate": "function",
          "draftWorkflowTemplate": "function",
          "e2ePluginBundleSnapshot": "function",
          "envForcedSettings": "function",
          "exportUsageCsv": "function",
          "generateWorkBoardReport": "function",
          "getAppInfo": "function",
          "getAppUpdateState": "function",
          "getBootstrapStatus": "function",
          "getErrorReportContext": "function",
          "getModelCatalog": "function",
          "getPluginBackgroundEffects": "function",
          "getPluginRegistryState": "function",
          "getPricingOverrides": "function",
          "getRuntimeCounts": "function",
          "getSessionGoal": "function",
          "getSettings": "function",
          "getSettingsDefaults": "function",
          "getUsageDailySummary": "function",
          "getUsageRange": "function",
          "getWorkBoardItem": "function",
          "getWorkBoardRunTranscript": "function",
          "getWorkflowTemplate": "function",
          "getWorkflowTemplateProposal": "function",
          "gitMarketplace": [
            "acceptRewrite",
            "acknowledgeSource",
            "addSource",
            "applyUpdatesNow",
            "approveComponents",
            "bootInstallNotice",
            "cancelSourcePreview",
            "checkUpdates",
            "deleteToken",
            "dismissBootInstallNotice",
            "executeInstall",
            "listCatalog",
            "listSources",
            "onBootInstallsApplied",
            "onCatalogChanged",
            "onDeepLink",
            "onInstallProgress",
            "onSyncProgress",
            "onUpdateStatus",
            "packageDetail",
            "pickFolder",
            "planInstall",
            "planUpdate",
            "previewDirectMcp",
            "previewSource",
            "refreshSources",
            "removeSource",
            "repairSource",
            "revealSource",
            "setSourceEnabled",
            "setToken",
            "takeDeepLink",
            "uninstall",
            "updateStatus",
          ],
          "gitRuntime": [
            "status",
          ],
          "hasApiKey": "function",
          "hasWebApiKey": "function",
          "heldResult": "function",
          "heldResultAnswer": "function",
          "homeDocsStatus": "function",
          "installAppUpdate": "function",
          "installedContent": [
            "installed",
            "onChanged",
          ],
          "listAgentProfiles": "function",
          "listLlmModels": "function",
          "listPendingAskUserQuestions": "function",
          "listPendingRoutineResults": "function",
          "listPersonaPromptSummaries": "function",
          "listPersonaPrompts": "function",
          "listPluginCards": "function",
          "listPluginContributionTrust": "function",
          "listPluginUiExtensions": "function",
          "listRoutineOccurrences": "function",
          "listRoutines": "function",
          "listScheduleRunRecords": "function",
          "listSessionTasks": "function",
          "listSkills": "function",
          "listWorkApprovals": "function",
          "listWorkBoard": "function",
          "listWorkflowTemplates": "function",
          "localModels": [
            "cancel",
            "download",
            "offers",
            "remove",
            "status",
          ],
          "logs": [
            "tail",
          ],
          "memoryDeleteEntry": "function",
          "memoryGetAgentsMd": "function",
          "memoryGetDetail": "function",
          "memoryGetIndex": "function",
          "memoryGetSummaries": "function",
          "memoryGetUserPrefs": "function",
          "memoryListSessions": "function",
          "memoryMap": [
            "build",
            "cancel",
            "facets",
            "get",
            "modelCancel",
            "modelDownload",
            "modelStatus",
            "modelUseExisting",
            "onModelProgress",
            "onProgress",
            "retrieve",
            "settingsGet",
            "settingsSet",
          ],
          "memoryRefreshLongTerm": "function",
          "memoryRefreshUserPrefs": "function",
          "memoryRestoreRetired": "function",
          "memorySearchEntries": "function",
          "memorySearchSessions": "function",
          "memoryUndo": "function",
          "memoryUpdateAgentsMd": "function",
          "memoryUpdateIndexIfUnchanged": "function",
          "memoryUpdateIndexSections": "function",
          "memoryUpdateUserPrefs": "function",
          "notifyClick": "function",
          "notifyPluginTheme": "function",
          "onAgentSpawnEvent": "function",
          "onAppUpdateState": "function",
          "onAskUserQuestion": "function",
          "onAskUserQuestionTimeout": "function",
          "onBootstrapStatus": "function",
          "onChatConversationModelChanged": "function",
          "onChatFallback": "function",
          "onChatGroupMoved": "function",
          "onChatQueueUpdated": "function",
          "onChatSessionsChanged": "function",
          "onChatSessionsDeleted": "function",
          "onChatStream": "function",
          "onChatWaitsAtComputer": "function",
          "onMarketplaceAnnouncements": "function",
          "onMarketplaceUpdatesAvailable": "function",
          "onMemorySaveResult": "function",
          "onNotificationClicked": "function",
          "onNotificationToast": "function",
          "onOverlayDismiss": "function",
          "onOverlayShow": "function",
          "onPersonaPromptsUpdated": "function",
          "onPluginEnabledChanged": "function",
          "onPluginInstallResult": "function",
          "onPluginRuntimeUpdated": "function",
          "onPluginUninstallResult": "function",
          "onRoutineFailed": "function",
          "onRoutineFired": "function",
          "onRoutineRunningFinished": "function",
          "onRoutineRunningStarted": "function",
          "onRoutinesChanged": "function",
          "onSessionGoalChanged": "function",
          "onSessionTasksChanged": "function",
          "onSettingsUpdated": "function",
          "onSkillLoaded": "function",
          "onSubscriptionRuntimeStatusUpdated": "function",
          "onViewActivate": "function",
          "onWorkApprovalsChanged": "function",
          "onWorkBoardItemChanged": "function",
          "onWorkBoardRunFailed": "function",
          "onWorkBoardRunFinished": "function",
          "onWorkBoardRunProgress": "function",
          "onWorkBoardRunStarted": "function",
          "onWorkflowTemplatesChanged": "function",
          "onWorkspaceRootRemoved": "function",
          "onboarding": [
            "answer",
            "listPending",
          ],
          "openExternalUrl": "function",
          "openSettingsFile": "function",
          "openWorkBoardJoin": "function",
          "orchestrator": "function",
          "orchestratorSet": "function",
          "ownComputers": [
            "allow",
            "allowEnvironment",
            "allowWork",
            "ask",
            "askNow",
            "cancel",
            "closeGivenJob",
            "closeNgrok",
            "connectNgrok",
            "cut",
            "decline",
            "declineEnvironment",
            "dropNgrokKey",
            "endWork",
            "giveWork",
            "givenJobs",
            "leaveWork",
            "newNgrokKey",
            "noticedNgrok",
            "onChanged",
            "open",
            "openNgrok",
            "snapshot",
            "stopGivenJob",
            "stopJob",
            "undoJob",
          ],
          "pauseRoutine": "function",
          "pauseSessionGoal": "function",
          "pickSettingsDirectory": "function",
          "pluginDirectoryReadGrants": "function",
          "pluginStudio": [
            "approveLocalExecution",
            "availableParts",
            "confirmConnectorCopy",
            "connectorCopyPreview",
            "exportDraft",
            "exportInstalled",
            "exportToCheckout",
            "importPackage",
            "installFromFile",
            "linkLocalFolder",
            "listDrafts",
            "listLocalContent",
            "openLocalAuthoringDirectory",
            "previewInstallFromFile",
            "readDraft",
            "reloadLocalContent",
            "reviewDraft",
            "runLocalDraft",
            "trustLocalProject",
            "unlinkLocalFolder",
            "validateDraft",
            "writeDraft",
          ],
          "plugins": [
            "getPerfStats",
          ],
          "previewClaudeDesktopMcpImport": "function",
          "relaunchApp": "function",
          "remoteA2a": [
            "action",
            "send",
            "status",
            "targets",
            "task",
            "tasks",
          ],
          "removeRoutine": "function",
          "removeWorkBoardItem": "function",
          "reopenWorkBoardItem": "function",
          "respondAskUserQuestion": "function",
          "resumeRoutine": "function",
          "resumeSessionGoal": "function",
          "retryBootstrap": "function",
          "retryPluginStart": "function",
          "retryWorkStage": "function",
          "retryWorkStageOutput": "function",
          "revealDamagedSettings": "function",
          "runWorkBoardBriefing": "function",
          "runWorkBoardItem": "function",
          "safetyFilter": "function",
          "safetyFilterSet": "function",
          "savePersonaPrompt": "function",
          "sendRoutineRequest": "function",
          "setActiveSurface": "function",
          "setApiKey": "function",
          "setPluginContributionTrust": "function",
          "setPluginEnabled": "function",
          "setWebApiKey": "function",
          "setWorkBoardProjectScope": "function",
          "shellTasks": [
            "list",
            "stop",
          ],
          "sideChat": [
            "abort",
            "controlShellTask",
            "endPaneChat",
            "getSubAgentTranscript",
            "listShellTasks",
            "load",
            "new",
            "onFallback",
            "onQueueUpdated",
            "onStream",
            "paneHistory",
            "queueInput",
            "send",
          ],
          "skillMemory": [
            "decide",
            "list",
          ],
          "skipAppUpdate": "function",
          "starredAdd": "function",
          "starredList": "function",
          "starredRemove": "function",
          "steerWorkBoardRun": "function",
          "subscriptionAcknowledgeNotice": "function",
          "subscriptionCancelLogin": "function",
          "subscriptionChooseRuntime": "function",
          "subscriptionForgetRuntime": "function",
          "subscriptionListModels": "function",
          "subscriptionLogout": "function",
          "subscriptionOpenLoginBrowser": "function",
          "subscriptionRuntimeStatus": "function",
          "subscriptionStartLogin": "function",
          "subscriptionUseApiForChat": "function",
          "subscriptionUseForChat": "function",
          "subscriptionVerifyRuntime": "function",
          "tailnetObserver": [
            "apply",
            "configureServe",
            "guidedSetup",
            "setOwnDeviceAdmission",
            "snapshot",
          ],
          "tailnetSharing": [
            "activatePairing",
            "createCurrentConversationShare",
            "createInvitation",
            "onChanged",
            "revokePairing",
            "revokeShare",
            "snapshot",
          ],
          "takeDamagedSettingsNotice": "function",
          "telegramConnection": [
            "approveCurrentConversation",
            "connect",
            "createPairingCode",
            "disconnect",
            "onChanged",
            "pause",
            "resume",
            "revokeApproval",
            "revokePairing",
            "setOwnerUserId",
            "snapshot",
          ],
          "telemetryAllowedHosts": "function",
          "terminal": [
            "control",
            "getBlock",
            "input",
            "keep",
            "kill",
            "listBlocks",
            "listFileReviews",
            "onControl",
            "onData",
            "onExit",
            "preview",
            "resize",
            "spawn",
          ],
          "tour": [
            "ackShown",
            "claimAutoTip",
            "completeMilestone",
            "dismiss",
            "getState",
            "markComplete",
            "markSeen",
            "onAutoTipAvailable",
            "onReleaseSeen",
            "onStart",
            "onTipsEnabledChanged",
            "release",
            "setGuideHidden",
            "setTipsEnabled",
            "start",
          ],
          "transcriptPages": [
            "ack",
            "cancel",
            "close",
            "locate",
            "onChanged",
            "open",
            "read",
          ],
          "transcriptTransfer": "function",
          "transitionWorkBoardItem": "function",
          "triggerRoutineNow": "function",
          "updateRoutine": "function",
          "updateSettings": "function",
          "updateWorkBoardItem": "function",
        },
        "aveDrop": {
          "prepareFileDrop": "function",
          "resolveDroppedPaths": "function",
        },
        "aveHost": {
          "takePluginMarketplaceApi": "function",
        },
        "avePlatform": {
          "isDarwin": "boolean",
          "platform": "string",
          "windowControls": "string",
        },
        "aveWindow": {
          "close": "function",
          "minimize": "function",
          "onFullscreenChanged": "function",
          "onMaximizedChanged": "function",
          "toggleMaximize": "function",
        },
      }
    `);
  });
});

describe("floating dock preload world shape lock", () => {
  // The dock's own preload, not the host one: a persistent always-on-top window
  // gets only these, and its theme arrives from main (no plugin `getTheme`, whose
  // guard refuses a non-plugin frame).
  it("exposes only aveDock with the dock's API, and forwards each theme without the event object", async () => {
    const before = new Set(exposed.keys());
    await import("../floating-dock-preload.js");
    const added = [...exposed.keys()].filter((key) => !before.has(key));
    expect(added).toEqual(["aveDock"]);
    const dock = exposed.get("aveDock") as import("../floating-dock-preload.js").AveDockBridge;
    exposed.delete("aveDock");
    // Dock chrome observes mounted-panel auth to remount views without making auth tools app-callable.
    expect(deepShape(dock)).toMatchInlineSnapshot(`
      {
        "onMount": "function",
        "onResize": "function",
        "onRetitle": "function",
        "onTheme": "function",
        "onUnmount": "function",
        "readAuthStatus": "function",
        "reportSlotGone": "function",
        "requestClose": "function",
      }
    `);


    // The dock consumes appearance from main and exposes no settings reads or writes.
    expect(deepShape(exposed.get("aveApi"))).toEqual({
      openExternalUrl: "function",
    });

    const handler = vi.fn();
    const dispose = dock.onTheme(handler);
    const listener = mockOn.mock.calls.findLast(([channel]) => channel === "ave:dock:theme")![1];
    const theme = { bundleId: "github-light", shell: "light", tokens: { "--ave-bg": "#ffffff" } };
    const appearance = { theme, terminalFontFamily: "Dock Mono" };
    listener({ sender: "not forwarded" }, appearance);
    expect(handler).toHaveBeenCalledExactlyOnceWith(appearance);
    dispose();
    expect(mockRemoveListener).toHaveBeenCalledWith("ave:dock:theme", listener);

  });
});
