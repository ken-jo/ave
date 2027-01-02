import { TEST_OWNER } from "../../main/__tests__/routines-fixture.js";
import { createBootHostFixture, createDesktopHostFixture, unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { SettingsService } from "../../data/settings-store.js";
import * as tracing from "../../engine/telemetry/tracing.js";
/** Boot integration checks service shape and construction order with heavy dependencies mocked.
 * It does not verify the behavior of closures wired to those mocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { basename, join, resolve } from "node:path";
import type { BootHost } from "../host-runtime.js";

// Use a hoisted recorder so mock factories can record construction order.
const h = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "ave-boot-"));
  const order: string[] = [];
  const captured: Record<string, unknown> = { shutdownHooks: [] as string[] };
  const rec = (label: string) => {
    order.push(label);
  };
  const disposer = () => () => {};
  return { order, captured, rec, disposer, root };
});

// Use a real event emitter so listener-ceiling assertions observe actual runtime warnings.
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const BrowserWindow = Object.assign(function BrowserWindow() {}, {
    getAllWindows: vi.fn(() => [] as unknown[]),
    getFocusedWindow: vi.fn(() => null),
  });
  const appEvents = new EventEmitter();
  h.captured["appEvents"] = appEvents;
  return {
    app: {
      getPath: vi.fn(() => h.root),
      isPackaged: false,
      on: vi.fn((event: string, listener: (...a: unknown[]) => void) =>
        appEvents.on(event, listener),
      ),
      prependOnceListener: vi.fn((event: string, listener: (...a: unknown[]) => void) =>
        appEvents.prependOnceListener(event, listener),
      ),
      once: vi.fn((event: string, listener: (...a: unknown[]) => void) =>
        appEvents.once(event, listener),
      ),
    },
    net: { fetch: vi.fn() },
    session: {
      fromPartition: vi.fn(() => ({
        setProxy: vi.fn(async () => {}),
        fetch: vi.fn(),
      })),
    },
    shell: { openExternal: vi.fn() },
    safeStorage: { isAsyncEncryptionAvailable: vi.fn(async () => false) },
    BrowserWindow,
  };
});

// Mock shutdown implementation but assert registered hook names without importing the teardown graph.
vi.mock("../../main/app-shutdown.js", () => ({
  configureAppShutdownHost: vi.fn(),
  registerBootPluginShutdown: vi.fn(),
  registerBootMcpDisconnect: vi.fn(),
  registerBootRationaleHostStop: vi.fn(),
  registerShutdownHook: vi.fn((name: string) => {
    (h.captured["shutdownHooks"] as string[]).push(name);
  }),
  runShutdownHooks: vi.fn(),
  runAppShutdownCleanup: vi.fn(async () => "completed"),
}));

vi.mock("../services.js", () => ({
  bootstrapCoreServices: vi.fn(async () => {
    h.rec("core");
    const settingsService = new SettingsService({
      userDataPath: join(h.root, "settings"),
      encryption: unavailableSecretEncryption,
    });
    await settingsService.set("features", {
      ...settingsService.get("features"),
      osToolSandbox: false,
      idlePreferenceRefresh: true,
    });
    return {
      pythonPath: "/usr/bin/python3",
      pythonRuntime: { kind: "python-runtime-stub" },
      bashAstValidator: {},
      settingsService,
      memoryManager: { sessions: {
        setSessionDeletingHandler: vi.fn(),
        recoverArchiveTransfers: async () => {
          await Promise.resolve();
          h.rec("archiveRecovered");
        },
      } },
      // The capture gateway reviewer is late-bound after the active loop exists.
      memoryCaptureService: { setMemoryReviewer: vi.fn() },
      memorySaveNotices: {},
      toolRegistry: { setDenyRules: vi.fn(), size: 0 },
    };
  }),
  selectBootSessionRepositoryFactory: vi.fn(() => undefined),
  verifySessionSearchIndex: vi.fn(async () => {}),
}));

vi.mock("../conversation.js", () => ({
  createSystemPromptBuilder: vi.fn(() => ({})),
  createPermissionManager: vi.fn(async () => {
    h.rec("permissionManager");
    return {
      getRulesLoadError: () => undefined,
      getVisibilityDenyRules: vi.fn(() => []),
      setUnattendedToolEffectResolver: vi.fn(),
      setBroadcastUserApprovalHit: vi.fn(),
      setBroadcastConfigChanged: vi.fn(),
      setOnPolicyChanged: vi.fn(),
      // Every reviewer rewire must apply the settings read fence.
      setBlockReadsOutsideWorkingDirectories: vi.fn(),
      beginReviewerReconfiguration: vi.fn(() => Object.freeze({})),
      completeReviewerReconfiguration: vi.fn(),
      getJudgeBreaker: vi.fn(() => ({})),
      setJudge: vi.fn(),
    };
  }),
  createPostTurnHookChain: vi.fn(() => {
    h.rec("postTurnHookChain");
    return { postTurnHookChain: {} };
  }),
  createApprovalGate: vi.fn(async () => {
    h.rec("approvalGate");
    return { setConversationTitleResolver: vi.fn(), setOwnerAwayAutoSkipMinutes: vi.fn() };
  }),
  createHookRunner: vi.fn(() => ({})),
  createConversationLoop: vi.fn((deps) => {
    h.rec("conversationLoop");
    const calls = (h.captured["conversationDepsCalls"] ?? []) as unknown[];
    calls.push(deps);
    h.captured["conversationDepsCalls"] = calls;
    h.captured["mainConversationDeps"] = deps;
    return {
      getSessionId: vi.fn(() => "8e0967c0-7ae6-46b1-bac3-c6197562a52f"),
      abortCurrentTurn: vi.fn(),
      getTurnAdditionalDirectories: vi.fn(() => []),
      onTurnSettled: vi.fn(() => () => {}),
    };
  }),
  createRoutineConversationLoop: vi.fn((deps) => {
    h.captured["routineLoopDeps"] = deps;
    return {};
  }),
  createSideChatConversationLoop: vi.fn((deps) => {
    h.captured["sideConversationDeps"] = deps;
    return {
      getSessionId: vi.fn(() => "side-1"),
      getTurnAdditionalDirectories: vi.fn(() => []),
    };
  }),
  createCallLlm: vi.fn(() => vi.fn()),
  createCallLlmForPlugin: vi.fn(() => vi.fn()),
}));

vi.mock("../routine.js", () => ({
  createRoutineEngine: vi.fn((options) => {
    h.rec("routineEngine");
    h.captured["routineEngineOptions"] = options;
    return { runRoutine: vi.fn() };
  }),
}));

vi.mock("../steps/rationale-host-wiring.js", () => ({
  wireRationaleHost: vi.fn((ctx) => {
    ctx.rationaleHostService = undefined;
    const wiring = {
      settled: new Promise<void>(() => {}),
      stop: vi.fn(),
    };
    h.captured.rationaleHostWiring = wiring;
    return wiring;
  }),
}));

vi.mock("../tools.js", () => ({
  registerBuiltinTools: vi.fn(),
  registerRequestPluginMetaTool: vi.fn(),
  registerToolSearchMetaTool: vi.fn(),
  wireIdleScheduler: vi.fn(async () => ({ stop: vi.fn() })),
}));

// Capture real boot closure arguments while mocking lifecycle implementations.
vi.mock("../../plugins/uninstall-lifecycle.js", () => ({
  recoverPendingPluginUninstallCleanups: vi.fn(async (deps: unknown) => {
    h.captured["recoverCleanupDeps"] = deps;
    h.rec("uninstallCleanupReplay");
    return [] as string[];
  }),
}));

vi.mock("../steps/plugin-runtime.js", () => ({
  initPluginRuntime: vi.fn(async () => {
    h.rec("initPluginRuntime");
    return {
      pluginRuntime: {
        listPluginIds: vi.fn(() => [] as string[]),
        resolvePluginId: vi.fn((pluginId: string) => pluginId),
        getPluginManifest: vi.fn(() => null),
        setWildcardConfigOverride: vi.fn(),
        clearWildcardConfigOverride: vi.fn(),
        restartPlugin: vi.fn(async () => {}),
        setToolInvocationDelegate: vi.fn(),
        beginDirectoryReadRevocationScan: vi.fn(() => h.rec("directoryReadScan")),
        setGenerationAccess: vi.fn(),
      },
      deploymentGuard: {},
      lateBinding: {
        pluginToolInvokerRef: { fn: undefined },
        conversationLoopRef: { fn: undefined },
        llmCallerRef: { fn: undefined },
        pluginCallLlmRef: { fn: undefined },
      },
      pluginPaths: {
        registryPath: `${h.root}/plugins/registry.json`,
        pluginsRoot: `${h.root}/plugins`,
        cacheRoot: `${h.root}/plugins/.cache`,
      },
      loopbackManager: {
        prepareGeneration: vi.fn(),
        prepareRemoval: vi.fn(),
        publishGeneration: vi.fn(),
        postPublishGeneration: vi.fn(),
        discardGeneration: vi.fn(async () => {}),
        retireGeneration: vi.fn(async () => {}),
      },
      setBundleLifecycleHandler: vi.fn(() => h.rec("lifecycleBound")),
      startPlugins: vi.fn(async () => h.rec("startPlugins")),
      admitPreStartOperation: vi.fn(async (operation) => operation()),
    };
  }),
}));

vi.mock("../../plugins/plugin-bundle-lifecycle.js", () => ({
  PluginBundleLifecycle: class {
    recoverRetirements = vi.fn(async () => h.rec("retirementsRecovered"));
    bundledMcpCredentialSource = vi.fn(() => ({}));
  },
}));

vi.mock("../steps/revocation-bootstrap.js", () => ({
  feedRevocationsFromSnapshots: vi.fn(async (input: { home: string; pluginRegistryPath: string }) => {
    h.captured["revocationFeed"] = { home: input.home, pluginRegistryPath: input.pluginRegistryPath };
    h.rec("revocation");
  }),
}));


vi.mock("../steps/post-boot.js", () => ({
  wireReleasePrep: vi.fn((input: { discretionaryEgress: boolean }) => {
    h.captured["discretionaryEgress"] = input.discretionaryEgress;
    return {
      telemetry: { stop: vi.fn() },
      pluginTelemetry: { stop: vi.fn() },
      autoUpdaterStop: vi.fn(),
    };
  }),
  wireAnnouncementCheck: vi.fn(),
}));

vi.mock("../steps/model-catalog-refresh.js", () => ({
  wireModelCatalogRefresh: vi.fn(async () => {}),
}));

vi.mock("../steps/reviewer-wiring.js", () => ({
  wireReviewerAgent: vi.fn(() => ({
    classifier: { classify: vi.fn(async () => ({ level: "low", reason: "fixture classification" })) },
    recentlyDenied: { setReplayResolver: vi.fn() },
    rationaleScopeReviewer: { reevaluate: vi.fn() },
  })),
}));

vi.mock("../steps/hook-system-wiring.js", () => ({
  wireHookSystem: vi.fn(async () => ({
    manager: { setPluginGenerationAccess: vi.fn(), setHttpHookRuntime: vi.fn() },
    policy: { allowedHttpHookUrls: [], httpHookAllowedEnvVars: [] },
  })),
}));

vi.mock("../steps/refresh-active-llm-wildcard.js", () => ({
  createRefreshActiveLlmWildcard: vi.fn(() => ({ refresh: vi.fn() })),
}));

vi.mock("../steps/watcher-telemetry-collector.js", () => ({
  startWatcherTelemetryCollector: vi.fn(() => ({ stop: vi.fn() })),
}));

vi.mock("../steps/alerts-setup.js", () => ({
  setupAlerts: vi.fn(async (ctx: { alertsService: unknown }) => {
    h.rec("alertsSetup");
    ctx.alertsService = { start: vi.fn(), stop: vi.fn() };
    return () => {};
  }),
}));

vi.mock("../steps/terminal-scrollback-setup.js", () => ({
  setupTerminalScrollback: vi.fn((ctx: { settingsService: unknown; notificationService: unknown }) => {
    h.rec("terminalScrollback");
    // What the step reads its layout from and tells the user through, as it stands when the step runs.
    h.captured.terminalScrollbackInputs = { settingsService: ctx.settingsService, notificationService: ctx.notificationService };
  }),
}));

vi.mock("../steps/work-board-migration.js", () => ({
  migrateLegacyPluginBoardToWorkBoard: vi.fn(async () => {
    h.rec("legacyBoardCopied");
    return false;
  }),
}));

vi.mock("../plugin-surface-permissions.js", () => ({
  createPluginSurfacePermissionScope: vi.fn(() => ({ createPermissionContext: vi.fn(),
    revokeWorkspaceRoot: vi.fn(() => ({ sessionDirectoriesRemoved: 0, turnDirectoriesRemoved: 0 })),
  })),
  setActivePluginSurfacePermissionScope: vi.fn(),
}));

vi.mock("../../data/starred-store.js", () => ({ StarredStore: class {} }));

vi.mock("../../mcp/mcp-governance.js", () => ({
  McpGovernance: class {
    startPolicyRefresh = vi.fn();
    stopPolicyRefresh = vi.fn();
  },
}));
vi.mock("../../mcp/mcp-manager.js", () => ({
  McpManager: class {
    connectAll = vi.fn(async () => {
      h.rec("mcpConnectAll");
    });
    disconnectAll = vi.fn(async () => {});
    killSwitch = vi.fn(async () => {});
    listServers = vi.fn(() => [] as unknown[]);
    setPluginGenerationAccess = vi.fn();
    registerBundledCredentialSource = vi.fn();
  },
}));
vi.mock("../../mcp/mcp-elicitation-resolver.js", () => ({
  createElicitationResolverFactory: vi.fn(() => vi.fn()),
}));

vi.mock("../../main/plugin-auth-partition-tracker.js", () => ({
  openAuthWindow: vi.fn(),
  clearAuthPartition: vi.fn(),
  forgetTrackedPluginAuthPartitions: vi.fn(),
  getTrackedPluginAuthPartitions: vi.fn(() => []),
  wirePluginAuthPartitionPersistence: vi.fn(),
  seedPluginAuthPartitions: vi.fn(),
}));
vi.mock("../../main/plugin-auth-partition-store.js", () => ({
  readPersistedPluginAuthPartitions: vi.fn(async () => null),
  writePersistedPluginAuthPartitions: vi.fn(async () => {}),
  deletePersistedPluginAuthPartitions: vi.fn(async () => {}),
  cleanupStaleTmpFiles: vi.fn(async () => {}),
}));
vi.mock("../../main/link-window-service.js", () => ({ openLinkWindow: vi.fn(),
}));
vi.mock("../../main/auth-partition-viewer-service.js", () => ({ openAuthPartitionViewer: vi.fn(),
}));
vi.mock("../../main/routines-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/routines-store.js")>();
  return {
    ...actual,
    RoutinesStore: class extends actual.RoutinesStore {
      constructor() {
        super(`${h.root}/routines.json`);
        h.rec("routinesStore");
      }
      override recoverChatDeletions(...args: Parameters<InstanceType<typeof actual.RoutinesStore>["recoverChatDeletions"]>) {
        h.rec("deletionRecovery");
        return super.recoverChatDeletions(...args);
      }
    },
  };
});
vi.mock("../../main/routines-scheduler.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/routines-scheduler.js")>();
  return {
    ...actual,
    RoutinesScheduler: class extends actual.RoutinesScheduler {
      constructor(...args: ConstructorParameters<typeof actual.RoutinesScheduler>) {
        super(...args);
        h.captured["routineInstalledPluginIds"] = args[1];
      }
    },
  };
});
vi.mock("../../plugins/registry.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../plugins/registry.js")>(),
  readPluginRegistry: vi.fn(async () => ({ plugins: [
    { id: "updating-plugin", pendingUpdate: { transactionId: "update" } },
    { id: "disabled-plugin", enabled: false },
  ] })),
}));
vi.mock("../../main/work-board-store.js", () => ({
  WorkBoardStore: class {
    load = vi.fn(async () => {});
    reconcileInterruptedRuns = vi.fn(async () => {});
    // A real store always carries its run store; the boot wiring sets its removal hook.
    runs = { onRunsRemoved: undefined as unknown };
    proposalsChanged = { subscribe: vi.fn(() => () => {}) };
    boardChanged = { subscribe: vi.fn(() => () => {}) };
  },
}));
vi.mock("../../main/session-tasks-store.js", () => ({ SessionTasksStore: class {},
}));
vi.mock("../../main/ask-user-question-gate.js", () => ({
  AskUserQuestionGate: class {
    disposeAll = vi.fn();
  },
}));
vi.mock("../../main/notification-service.js", () => ({
  NotificationService: class {
    deliver = vi.fn(() => ({ accepted: true }));
    fire = vi.fn();
  },
}));
vi.mock("../../main/skill-store.js", () => ({
  SkillStore: class {
    listCatalogSync = vi.fn(() => []);
  },
}));
vi.mock("../../main/skill-overlay.js", () => ({
  SkillOverlay: class {
    buildSection = vi.fn(() => "");
  },
}));
vi.mock("../../main/skill-approvals-store.js", () => ({
  SkillApprovalsStore: class {
    load = vi.fn(async () => {});
  },
}));
vi.mock("../../main/agent-profile-store.js", () => ({
  AgentProfileStore: class {
    load = vi.fn(async () => null);
  },
}));
vi.mock("../../main/persona-prompt-store.js", () => ({ PersonaPromptStore: class {},
}));
vi.mock("../../main/storage/feature-namespace.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../main/storage/feature-namespace.js")>(),
  openFeatureNamespace: vi.fn(() => ({ dir: `${h.root}/work-board`,
  })),
}));
vi.mock("../../main/seed-ave-home-docs.js", () => ({
  seedAveHomeDocs: vi.fn(async () => ({ seeded: [], upgraded: [], agentsRefreshStatus: null })),
  getAgentsRefreshStatus: vi.fn(() => null),
  listAveHomeDocUpgradeMarkers: vi.fn(() => []),
}));

vi.mock("../../memory/preference-refresh-service.js", () => ({
  PreferenceRefreshService: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

vi.mock("../../memory/memory-consolidation-service.js", () => ({
  MemoryConsolidationService: class {},
  MemoryMaintenanceCoordinator: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));
vi.mock("../../engine/subagent-runner.js", () => ({
  SubAgentRunner: class {
    constructor(options: unknown) {
      h.rec("subAgentRunner");
      h.captured["subAgentOptions"] = options;
    }
    // The boot sweep of stage sessions whose work-board task is gone.
    sweepDeletedWorkBoardStages = vi.fn(async () => {
      h.captured.workBoardStageSweep = true;
      return [];
    });
  },
}));
vi.mock("../../engine/llm/provider-factory.js", () => ({
  createProvider: vi.fn(() => ({})),
  secretKeyFor: vi.fn((v: string) => `llm.apiKey.${v}`),
}));

vi.mock("../../tools/executor.js", () => ({ ToolExecutor: class { setSkillAdmissionCheck = vi.fn(); } }));
vi.mock("../../tools/write-diff-cache.js", () => ({
  purgeStaleSessionDiffDirs: vi.fn(async () => ({ swept: [], failed: [] })),
  clearSessionDiffCache: vi.fn(async () => {}),
}));

vi.mock("../../core/work-board-engine.js", () => ({
  createWorkBoardEngine: vi.fn(() => ({ adoptParkedTemplateRuns: vi.fn(async () => {}) })),
}));
vi.mock("../../work-board/sample-data.js", () => ({
  seedSampleWorkBoard: vi.fn(async () => {}),
}));
vi.mock("../../work-board/due-soon.js", () => ({
  scanAndRaiseDueSoon: vi.fn(async () => {}),
}));
vi.mock("../../work-board/storage.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../work-board/storage.js")>(),
  createDirStorage: vi.fn(() => ({})),
}));
vi.mock("../../work-board/work-report.js", () => ({
  createWorkBoardReporter: vi.fn(() => ({})),
}));
vi.mock("../../work-board/work-memory.js", () => ({
  appendMemory: vi.fn(async () => {}),
}));

vi.mock("../../plugins/marketplace.js", () => ({
  PluginMarketplaceService: class {
    constructor() {
      h.rec("extensionStoreCreated");
    }
  },
}));
vi.mock("../../plugins/plugin-artifact-store.js", () => ({
  PluginArtifactStore: class {},
}));
vi.mock("../../plugins/orphan-uninstall-sweeper.js", () => ({
  sweepOrphanUninstallDirs: vi.fn(async () => {
    h.rec("tombstonesSwept");
    return { swept: [], failed: [] };
  }),
}));
vi.mock("../../plugins/leftover-stage-sweeper.js", () => ({
  sweepLeftoverStageDirs: vi.fn(async (installRoot: string) => {
    h.rec(`leftoverStagesSwept:${basename(installRoot)}`);
    if (basename(installRoot) === "mcp") throw new Error("folder cannot be listed");
    return async () => h.rec("leftoverStageRemovalStarted");
  }),
}));
vi.mock("../../plugins/plugin-storage-layout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../plugins/plugin-storage-layout.js")>(),
  sweepPluginSocketDiscardDirs: vi.fn(async () => {
    h.rec("socketDiscardSwept");
    return [] as string[];
  }),
  migratePluginHostStorage: vi.fn(async () => {
    h.rec("hostStorageMigrated");
    return { migrated: [], skipped: [], failed: [] };
  }),
}));
vi.mock("../../plugins/plugin-paths.js", () => ({
  resolvePluginPaths: vi.fn(() => ({
    pluginsRoot: `${h.root}/plugins`,
    registryPath: `${h.root}/registry.json`,
    cacheRoot: `${h.root}/cache`,
  })),
}));

vi.mock("../../permissions/mxc-runtime-root.js", async (importOriginal) => {
  const unavailable = () => { throw new Error("Sandbox HOME root is unavailable in this fixture"); };
  return {
    ...await importOriginal<typeof import("../../permissions/mxc-runtime-root.js")>(),
    initializeWindowsSandboxHomes: unavailable,
    mxcSandboxHomesParent: unavailable,
  };
});
vi.mock("../../permissions/sandbox-process-home.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/sandbox-process-home.js")>(),
  warmSandboxHomeOwner: vi.fn(),
}));
vi.mock("../../permissions/sandbox-capability.js", async original => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  detectSandboxCapability: vi.fn(() => ({
    kind: "none",
    confidence: "verified",
    platform: process.platform,
    reason: "sandbox disabled by bootstrap integration fixture",
    confines: { filesystem: false, process: false, network: false },
  })),
  isActiveSandboxFilesystemContained: vi.fn(() => false),
  isActiveSandboxFilesystemContainedForPluginEffects: vi.fn(() => false),
  setActiveSandboxCapability: vi.fn(),
  setShellSandboxRequestedAtBoot: vi.fn(),
  setPluginWorkerConfinementRequestedAtBoot: vi.fn(),
  setSandboxBootOutcome: vi.fn(() => h.rec("sandboxGateDecided")),
  markSandboxGatePendingAtBoot: vi.fn(() => h.rec("sandboxGatePending")),
  markSandboxHomesUnavailable: vi.fn(),
  onSandboxStatusChanged: vi.fn<typeof import("../../permissions/sandbox-capability.js").onSandboxStatusChanged>(h.disposer),
  setWindowsSandboxSubstrate: vi.fn(),
  getWindowsSandboxSubstrate: vi.fn(() => null),
}));
vi.mock("../../permissions/os-sandbox.js", async () => {
  // Boot sweeps private roots; use an owned temporary home, never the real application home.
  const { join } = await import("node:path");
  const { mkdirSync } = await import("node:fs");
  const roots = join(h.root, "sandbox");
  return {
    subscribeSandboxViolations: vi.fn(async () => () => {}),
    appOwnedSandboxTempRoot: vi.fn(() => join(roots, "tmp")),
    appOwnedSandboxHomeRoot: vi.fn(() => join(roots, "home")),
    sandboxTempPrincipalDirsInUse: () => new Set<string>(),
    ensureSandboxPrivateRoot: (root: string) => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      return root;
    },
    initializeOsSandbox: vi.fn(async () => ({ isCurrent: () => true })),
    useAppOwnedSandboxTempRoot: vi.fn(() => `${h.root}/sandbox-tmp`),
    checkSandboxDependencies: vi.fn(async () => ({ errors: [], warnings: [] })),
    isLinuxSandboxRuntimeProbeError: vi.fn(() => false),
    isMacSandboxRuntimeProbeError: vi.fn(() => false),
    closeAllEgressConnections: vi.fn(() => 0),
    isOsSandboxActive: vi.fn(() => false),
    normalizeEgressUnion: vi.fn(() => []),
    computeDynamicEndpointHosts: vi.fn(() => []),
  };
});
vi.mock("../../permissions/permission-settings-store.js", async () => {
  // No persisted judge block means judge off.
  const { normalizeJudgeSettings } = await import("../../permissions/judge/judge-settings.js");
  return {
    inspectPermissionSettings: vi.fn(async () => ({ permissions: { additionalDirectories: [] } })),
    readPermissionSettings: vi.fn(() => {
      h.rec("readPermissionSettings");
      return { permissions: { additionalDirectories: [] } };
    }),
    inspectReviewerSettings: vi.fn(async () => ({ ...normalizeJudgeSettings(undefined), blockReads: false })),
  };
});
vi.mock("../../permissions/user-approval-store.js", () => ({
  setApprovalConversationRootResolver: vi.fn(),
}));
vi.mock("../../permissions/manifest-integrity.js", () => ({
  bindManifestIntegrityLogging: vi.fn(),
  manifestIntegrityState: { onViolation: vi.fn() },
}));

// Mock the broadcaster to keep unrelated IPC implementations out of the boot graph.
vi.mock("../../ipc/domains/permissions.js", () => ({
  broadcastPermissionConfigChanged: vi.fn(),
}));

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { bootstrap, type AppServices } from "../../boot.js";
import { configureHostResources, getHostResources } from "../../main/host-resources.js";
import { createAveHomeIfAbsent } from "../../shared/ave-home.js";
import { aveScratchDir, removeAveScratchDirIfEmpty } from "../../shared/ave-scratch.js";
import { onSandboxStatusChanged } from "../../permissions/sandbox-capability.js";
import { reproveUnattendedStages } from "../../permissions/unattended-lane-registry.js";
import { wireAnnouncementCheck } from "../steps/post-boot.js";
import { wireModelCatalogRefresh } from "../steps/model-catalog-refresh.js";

// Both boots need a scratch AVE_HOME because marketplace setup removes retired caches.
const savedAveHome = process.env["AVE_HOME"];
process.env["AVE_HOME"] = `${h.root}/ave-home`;
beforeAll(() => {
  configureHostResources(createIntegrationHost());
  createAveHomeIfAbsent();
});
const legacyAuditDir = `${h.root}/ave-home/audit`;
const legacyAuditPath = `${legacyAuditDir}/2026-11-24.permission-audit.jsonl`;
const legacySealPath = `${legacyAuditDir}/2026-11-24.permission-audit.seal.json`;
afterAll(async () => {
  try {
    // Each full boot creates the scratch directory for this home; boot removes it on process exit, which a test worker never emits.
    const scratch = aveScratchDir();
    if (existsSync(scratch)) expect(removeAveScratchDirIfEmpty(scratch)).toEqual({ status: "removed" });
    expect(existsSync(scratch), `${scratch} was left behind`).toBe(false);
  } finally {
    if (savedAveHome === undefined) delete process.env["AVE_HOME"];
    else process.env["AVE_HOME"] = savedAveHome;
    const { rm } = await import("node:fs/promises");
    await rm(h.root, { recursive: true, force: true });
  }
});

/** Observe process warnings before boot and keep the real implementation so leak checks cannot silence their evidence. */
const emitWarningSpy = vi.spyOn(process, "emitWarning");

function emittedWarningNames(): string[] {
  return emitWarningSpy.mock.calls.map(([warning]) =>
    typeof warning === "string" ? warning : String((warning as Error)?.name ?? warning),
  );
}

function fakeWindow() {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn(), isDestroyed: () => false },
  } as unknown as import("electron").BrowserWindow;
}

function assertBefore(a: string, b: string) {
  const ia = h.order.indexOf(a);
  const ib = h.order.indexOf(b);
  expect(ia, `${a} was not recorded`).toBeGreaterThanOrEqual(0);
  expect(ib, `${b} was not recorded`).toBeGreaterThanOrEqual(0);
  expect(
    ia,
    `expected ${a} before ${b} (order: ${h.order.join(" -> ")})`,
  ).toBeLessThan(ib);
}

function createIntegrationHost(overrides: Partial<BootHost> = {}): BootHost {
  // Real settings reads use the native configuration helper from the checkout's resources.
  return createBootHostFixture({ resourcePath: resolve("resources"), ...overrides });
}

function bootWithWindow(
  window: Parameters<typeof bootstrap>[1],
  mode: Parameters<typeof bootstrap>[3],
) {
  return bootstrap(`${h.root}/project`, window, () => window, mode, createIntegrationHost());
}

describe("bootstrap desktop identity registration", () => {
  it.each(["resourcePath", "isPackaged"] as const)("refuses a conflicting host resource %s", async (field) => {
    const registered = createIntegrationHost();
    configureHostResources(registered);
    const resources = getHostResources();
    const conflicting = createIntegrationHost(field === "resourcePath"
      ? { resourcePath: `${h.root}/other-resources` }
      : { isPackaged: !resources.isPackaged });
    try {
      await expect(bootstrap(`${h.root}/project`, null, () => null, "interactive", conflicting))
        .rejects.toThrow("host-resources-mismatch");
      expect(getHostResources()).toBe(resources);
    } finally {
      configureHostResources(registered);
    }
  });

  it("does not start another resource phase after cancellation during initialization", async () => {
    const controller = new AbortController();
    const inactiveTracing = await tracing.configureTracing({ kind: "off" }, "test");
    const { promise, resolve } = deferred<Awaited<ReturnType<typeof tracing.configureTracing>>>();
    const configure = vi.spyOn(tracing, "configureTracing").mockReturnValueOnce(promise);
    const order = h.order.length;
    const window = fakeWindow();
    const boot = bootstrap(`${h.root}/project`, window, () => window, "interactive", createIntegrationHost(), controller.signal);
    const stopped = expect(boot).rejects.toMatchObject({ name: "AbortError" });
    try {
      controller.abort();
      resolve(inactiveTracing);
      await stopped;
      expect(h.order.slice(order)).not.toContain("core");
      expect(h.order.slice(order)).not.toContain("startPlugins");
    } finally {
      configure.mockRestore();
    }
  });

  it.each([true, false])("initializes the presenter before tracing when support is %s", async (supported) => {
    const failure = new Error("Startup is held before core services");
    let release!: (error: Error) => void;
    const held = new Promise<Awaited<ReturnType<typeof tracing.configureTracing>>>((_resolve, reject) => { release = reject; });
    const configure = vi.spyOn(tracing, "configureTracing").mockReturnValueOnce(held);
    const registered = deferred<boolean>();
    const initializeNotificationPresenter = vi.fn(() => registered.promise);
    const window = fakeWindow();
    const boot = bootstrap(`${h.root}/project`, window, () => window, "interactive", createIntegrationHost({
      desktop: createDesktopHostFixture({ initializeNotificationPresenter }),
    }));
    try {
      expect(initializeNotificationPresenter).toHaveBeenCalledOnce();
      expect(configure).not.toHaveBeenCalled();
      registered.resolve(supported);
      await Promise.resolve();
      const tracingOrder = configure.mock.invocationCallOrder[0];
      if (tracingOrder === undefined) throw new Error("Tracing entry was not observed");
      expect(initializeNotificationPresenter.mock.invocationCallOrder[0]).toBeLessThan(tracingOrder);
    } finally {
      release(failure);
      await expect(boot).rejects.toBe(failure);
      configure.mockRestore();
    }
  });
});

describe("bootstrap() integration lock", () => {
  let services: AppServices;
  let savedSandboxEnv: string | undefined;

  // Allow for transforming the whole service graph on Windows; the extra hook budget covers import cost.
  beforeAll(async () => {
    // Keep OS isolation off for a deterministic boot path without native runtime initialization.
    savedSandboxEnv = process.env["AVE_SANDBOX_ENABLED"];
    delete process.env["AVE_SANDBOX_ENABLED"];
    mkdirSync(legacyAuditDir, { recursive: true });
    writeFileSync(legacyAuditPath, "broken audit record");
    mkdirSync(legacySealPath, { recursive: true });
    const win = fakeWindow();
    vi.mocked(onSandboxStatusChanged).mockClear();
    services = await bootstrap(`${h.root}/project`, win, () => win, "interactive", createIntegrationHost(),
      undefined, () => h.rec("desktopImports"));
  }, 180_000);

  afterAll(() => {
    if (savedSandboxEnv === undefined)
      delete process.env["AVE_SANDBOX_ENABLED"];
    else process.env["AVE_SANDBOX_ENABLED"] = savedSandboxEnv;
  });

  it("skips the routine revocation settings read when no workspace roots were removed", () => {
    assertBefore("routineEngine", "postTurnHookChain");
    expect(h.order.slice(h.order.indexOf("routineEngine"), h.order.indexOf("postTurnHookChain")))
      .not.toContain("readPermissionSettings");
  });

  it("boots with corrupt and unopenable retired audit artifacts in its home", () => {
    expect(services.notificationService).toBeDefined();
    expect(readFileSync(legacyAuditPath, "utf8")).toBe("broken audit record");
    expect(existsSync(legacySealPath)).toBe(true);
  });

  it("reads installed routine plugins from the live registry including pending updates and disabled entries", async () => {
    const getIds = h.captured["routineInstalledPluginIds"] as () => Promise<readonly string[]>;
    expect(await getIds()).toEqual(["updating-plugin", "disabled-plugin"]);
    const { readPluginRegistry } = await import("../../plugins/registry.js");
    expect(readPluginRegistry).toHaveBeenLastCalledWith(`${h.root}/plugins/registry.json`);
    vi.mocked(readPluginRegistry).mockResolvedValueOnce({ version: 1, plugins: [] });
    expect(await getIds()).toEqual([]);
  });

  it("registers the app-plugin MCP credential source over a registry that must exist to vouch", async () => {
    const lifecycle = services.pluginBundleLifecycle as unknown as { bundledMcpCredentialSource: ReturnType<typeof vi.fn> };
    const mcp = services.mcpManager as unknown as { registerBundledCredentialSource: ReturnType<typeof vi.fn> };
    const [installedPackages] = lifecycle.bundledMcpCredentialSource.mock.calls[0] as [() => Promise<ReadonlySet<string> | undefined>];
    expect(mcp.registerBundledCredentialSource).toHaveBeenCalledWith("plugin", lifecycle.bundledMcpCredentialSource.mock.results[0]!.value);
    // An existing empty registry would retire every sign-in; use a nonexistent path.
    await expect(installedPackages()).resolves.toBeUndefined();
  });

  it("dispatches a routine whose canonical plugin ID differs from its registry install ID", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { RoutinesStore } = await vi.importActual<typeof import("../../main/routines-store.js")>("../../main/routines-store.js");
    const { RoutinesScheduler } = await vi.importActual<typeof import("../../main/routines-scheduler.js")>("../../main/routines-scheduler.js");
    const { readPluginRegistry } = await import("../../plugins/registry.js");
    const dir = await mkdtemp(join(tmpdir(), "ave-routine-alias-"));
    try {
      const store = new RoutinesStore(join(dir, "routines.json"));
      const routine = await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        prePrompt: "Use the installed plugin",
        schedule: { at: new Date(Date.now() - 1000).toISOString() },
        scope: {
          pluginIds: { mode: "allow", ids: ["manifest-fresh"] },
          forcedPluginIds: [],
          directories: [],
        },
      });
      vi.mocked(readPluginRegistry).mockResolvedValueOnce({
        version: 1,
        plugins: [{ id: "catalog-fresh", manifestPath: join(dir, "plugin.json") }],
      });
      vi.mocked(services.pluginRuntime.resolvePluginId).mockImplementationOnce((id) => {
        expect(id).toBe("catalog-fresh");
        return "manifest-fresh";
      });
      const getIds = h.captured["routineInstalledPluginIds"] as () => Promise<readonly string[]>;
      const scheduler = new RoutinesScheduler(store, getIds);
      const fired = vi.fn();
      scheduler.onLlmSession(fired);
      await scheduler.checkAndFire();
      expect(fired).toHaveBeenCalledOnce();
      const persisted = new RoutinesStore(join(dir, "routines.json"));
      await persisted.load();
      const record = persisted.list().find((entry) => entry.id === routine.id);
      expect(record).toMatchObject({ id: routine.id, lastFiredAt: expect.any(String) });
      expect(record?.lastSkippedReason).toBeUndefined();
      expect(record?.needsAttention).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("assembles the exact AppServices key set (C18 must not drop/rename a service)", () => {
    expect(Object.keys(services).sort()).toMatchInlineSnapshot(`
      [
        "a2aRemoteRuntime",
        "agentProfileStore",
        "alertsService",
        "approvalGate",
        "askUserQuestionGate",
        "autoUpdaterStop",
        "backgroundUsage",
        "bashAstValidator",
        "chatGroupLifecycle",
        "conversationLoop",
        "finalizeBackgroundShellsForExit",
        "findChatGroupLoop",
        "findLoopBySessionId",
        "flushTracing",
        "forgetPluginAuthPartitionsService",
        "getApprovalSentenceSelector",
        "getPluginToolInvoker",
        "getSubAgentRunner",
        "idleScheduler",
        "isSubscriptionConnected",
        "listChatGroupLoops",
        "listPluginAuthPartitionsService",
        "mcpAppModelContext",
        "mcpManager",
        "memoryCaptureService",
        "memoryConsolidationService",
        "memoryMaintenanceCoordinator",
        "memoryManager",
        "memorySaveNotices",
        "notificationService",
        "paneChatLoops",
        "personaPromptStore",
        "pluginBackgroundEffects",
        "pluginBundleLifecycle",
        "pluginLoopbackManager",
        "pluginMarketplace",
        "pluginPaths",
        "pluginRuntime",
        "pluginTelemetry",
        "pluginWindows",
        "postTurnHookChain",
        "preferenceRefreshService",
        "providerFetch",
        "pythonPath",
        "pythonRuntime",
        "refreshActiveLlmWildcard",
        "refreshSandboxNetworkConfig",
        "relaunchApp",
        "remoteA2AActionController",
        "remoteA2ABootGates",
        "remoteA2AStartFailureReason",
        "requestPluginOperationGrant",
        "revokePluginOperationSession",
        "rewireReviewerAgent",
        "routineEngine",
        "routinesScheduler",
        "routinesStore",
        "scriptHookManager",
        "sessionGoalStore",
        "sessionTasksStore",
        "settingsService",
        "shutdown",
        "sideChatConversationLoop",
        "sideChatMemoryManager",
        "singleHopNetworkFetch",
        "skillStore",
        "starredStore",
        "startAlerts",
        "startRoutinesScheduler",
        "startWorkBoardDueSoon",
        "systemPromptBuilder",
        "tailnetWorkDecisions",
        "telemetry",
        "toolRegistry",
        "workBoardEngine",
        "workBoardReport",
        "workBoardStore",
        "workflowTemplateStore",
      ]
    `);
  });

  it("enforces the documented construction-order invariants", () => {
    assertBefore("core", "approvalGate");
    // Build approval, permission, and routine services before plugin construction consumes their HostApi dependencies.
    assertBefore("approvalGate", "initPluginRuntime");
    assertBefore("permissionManager", "initPluginRuntime");
    assertBefore("routinesStore", "archiveRecovered");
    assertBefore("archiveRecovered", "deletionRecovery");
    assertBefore("routinesStore", "initPluginRuntime");
    // Revocations must reach the load gate before any plugin loads.
    assertBefore("revocation", "initPluginRuntime");
    // Create plugin runtime before the conversation loop captures it.
    assertBefore("initPluginRuntime", "conversationLoop");
    // Create the loop before the late-bound sub-agent runner reuses its dependencies.
    assertBefore("conversationLoop", "subAgentRunner");
    assertBefore("lifecycleBound", "retirementsRecovered");
    assertBefore("retirementsRecovered", "startPlugins");
    // Finish boot sweeps before any confined process can write into trees scheduled for deletion.
    assertBefore("tombstonesSwept", "startPlugins");
    // A failed sweep does not stop boot; the tombstone sweep deletes what it renamed.
    assertBefore("leftoverStagesSwept:plugins", "tombstonesSwept");
    // No install or update can begin before the store exists; a later sweep could take its stage for a leftover.
    assertBefore("leftoverStagesSwept:plugins", "extensionStoreCreated");
    assertBefore("leftoverStagesSwept:mcp", "extensionStoreCreated");
    // These steps list the plugins folder; a stage that goes away under them would read as a fault.
    assertBefore("socketDiscardSwept", "leftoverStageRemovalStarted");
    assertBefore("hostStorageMigrated", "leftoverStageRemovalStarted");
    assertBefore("legacyBoardCopied", "leftoverStageRemovalStarted");
    assertBefore("leftoverStageRemovalStarted", "extensionStoreCreated");
    assertBefore("socketDiscardSwept", "startPlugins");
    // Copy state from data/ to storage/ before confined processes start; plugin loading refuses unmigrated roots.
    assertBefore("hostStorageMigrated", "initPluginRuntime");
    assertBefore("hostStorageMigrated", "startPlugins");
    // Start alert listeners before uninstall replay encounters plugin alert kinds.
    assertBefore("alertsSetup", "uninstallCleanupReplay");
    assertBefore("alertsSetup", "startPlugins");
    // The sandbox gate decides confinement before any configured stdio MCP server spawns; a spawn before it runs unconfined.
    assertBefore("sandboxGateDecided", "mcpConnectAll");
    assertBefore("sandboxGateDecided", "startPlugins");
    if (process.platform === "win32") assertBefore("directoryReadScan", "startPlugins");
    // Spawns are refused from the start of boot until that decision.
    assertBefore("sandboxGatePending", "sandboxGateDecided");
    assertBefore("conversationLoop", "desktopImports");
    assertBefore("desktopImports", "sandboxGateDecided");
    // Kept terminal output is swept once, inside boot, against the layout settings loaded: IPC, and with it any window's layout save, comes after
    // boot returns. The step tells the user of a failed sweep through the notification service, which exists by then.
    assertBefore("core", "terminalScrollback");
    expect(h.order.filter((label) => label === "terminalScrollback")).toHaveLength(1);
    const inputs = h.captured.terminalScrollbackInputs as { settingsService: unknown; notificationService: unknown };
    expect(inputs.settingsService).toBe(services.settingsService);
    expect(inputs.notificationService).toBe(services.notificationService);
    expect(inputs.notificationService).toBeDefined();
  });

  // Drive the actual boot closures and require emitHostEvent on every uninstall path; an omitted optional callback silently loses uninstall events.
  describe("plugin-state cleanup dep bag", () => {
    function bagFor(key: string): Record<string, unknown> {
      const bag = h.captured[key];
      expect(bag, `${key} was never captured`).toBeDefined();
      return bag as Record<string, unknown>;
    }

    it("gives boot-time cleanup recovery the host event emitter", () => {
      expect(typeof bagFor("recoverCleanupDeps")["emitHostEvent"]).toBe("function");
    });
  });

  it("exposes the deferred lifecycle handles main.ts drives after boot", () => {
    expect(typeof services.shutdown).toBe("function");
    expect(typeof services.startRoutinesScheduler).toBe("function");
    expect(typeof services.startWorkBoardDueSoon).toBe("function");
  });

  it("wires the core, conversation, and plugin-runtime seams into the graph", () => {
    expect(services.conversationLoop).toBeDefined();
    expect(services.approvalGate).toBeDefined();
    expect(services.pluginRuntime).toBeDefined();
    expect(services.toolRegistry).toBeDefined();
    expect(services.settingsService).toBeDefined();
    expect(onSandboxStatusChanged).toHaveBeenCalledExactlyOnceWith(reproveUnattendedStages);
  });

  it("reaches ready assembly while rationale execution state remains pending", () => {
    const wiring = h.captured.rationaleHostWiring as {
      settled: Promise<void>;
      stop: ReturnType<typeof vi.fn>;
    };
    expect(wiring.settled).toBeInstanceOf(Promise);
    expect(wiring.stop).not.toHaveBeenCalled();
    expect(services.conversationLoop).toBeDefined();
  });

  it("keeps rationale dynamically available while wiring the subscription runtime across execution loops", () => {
    const mainDeps = h.captured["mainConversationDeps"] as {
      rationaleCoordinatorFactory?: unknown;
      closeRationaleSession?: unknown;
      pluginOperationGrants?: unknown;
      pluginOperationIdentityProvider?: unknown;
      subscriptionProviderFactory?: unknown;
    };
    const sideDeps = h.captured["sideConversationDeps"] as {
      rationaleCoordinatorFactory?: unknown;
      closeRationaleSession?: unknown;
      subscriptionProviderFactory?: unknown;
    };

    expect(typeof mainDeps.rationaleCoordinatorFactory).toBe("function");
    expect(typeof sideDeps.rationaleCoordinatorFactory).toBe("function");
    expect(mainDeps.rationaleCoordinatorFactory).not.toBe(
      sideDeps.rationaleCoordinatorFactory,
    );
    expect(typeof mainDeps.closeRationaleSession).toBe("function");
    expect(typeof sideDeps.closeRationaleSession).toBe("function");
    expect(typeof mainDeps.subscriptionProviderFactory).toBe("function");
    expect(typeof sideDeps.subscriptionProviderFactory).toBe("function");

    const routineEngineOptions = h.captured["routineEngineOptions"] as {
      createConversationLoop: (input: { scope: unknown }) => unknown;
    };
    routineEngineOptions.createConversationLoop({ scope: {} });
    const routineDeps = h.captured["routineLoopDeps"] as Record<
      string,
      unknown
    >;
    expect(routineDeps["rationaleCoordinatorFactory"]).toBeUndefined();
    expect(routineDeps["closeRationaleSession"]).toBeUndefined();
    expect(typeof routineDeps["subscriptionProviderFactory"]).toBe("function");

    const subAgentOptions = h.captured["subAgentOptions"] as {
      parentDeps: Record<string, unknown>;
    };
    expect(
      subAgentOptions.parentDeps["rationaleCoordinatorFactory"],
    ).toBeUndefined();
    expect(subAgentOptions.parentDeps["closeRationaleSession"]).toBeUndefined();
    expect(typeof subAgentOptions.parentDeps["subscriptionProviderFactory"]).toBe("function");
    expect(subAgentOptions.parentDeps["pluginOperationGrants"]).toBe(
      mainDeps["pluginOperationGrants"],
    );
    expect(subAgentOptions.parentDeps["pluginOperationIdentityProvider"]).toBe(
      mainDeps["pluginOperationIdentityProvider"],
    );
    // Stage cleanup reads the board, and boot sweeps the stages of removed tasks.
    expect(typeof (subAgentOptions as unknown as { workBoardItemIds?: unknown }).workBoardItemIds).toBe("function");
    expect(h.captured.workBoardStageSweep).toBe(true);
  });

  it("stops its own timers and watchers through the shutdown coordinator, not its own listeners", () => {
    // Interactive boot must wire both teardown paths without adding application listeners.
    expect(h.captured["shutdownHooks"]).toEqual(["settings-retry", "isolated-session-indexes", "permission-settings-retry", "watcher-telemetry", "diff-cache"]);
    expect(h.captured["appEvents"]).toBeUndefined();
  });

  it("opens the host's own service connections (interactive launch is unchanged)", () => {
    expect(h.captured["discretionaryEgress"]).toBe(true);
    expect(vi.mocked(wireAnnouncementCheck)).toHaveBeenCalled();
    expect(vi.mocked(wireModelCatalogRefresh)).toHaveBeenCalledTimes(1);
    expect(
      (h.captured["mainConversationDeps"] as Record<string, unknown>)["approvalSurface"],
    ).toBe("interactive");
  });
});

/** Headless boot suppresses discretionary network refreshes while retaining local revocations and plugin loading. */
describe("bootstrap() headless launch opens no discretionary service connection", () => {
  let headlessServices: AppServices;
  let savedSandboxEnv: string | undefined;

  beforeAll(async () => {
    savedSandboxEnv = process.env["AVE_SANDBOX_ENABLED"];
    delete process.env["AVE_SANDBOX_ENABLED"];
    // Assertions here isolate the headless boot from the interactive control's recorded calls.
    vi.mocked(wireAnnouncementCheck).mockClear();
    vi.mocked(wireModelCatalogRefresh).mockClear();
    h.order.length = 0;
    (h.captured["shutdownHooks"] as string[]).length = 0;
    headlessServices = await bootWithWindow(null, "headless");
  }, 180_000);

  afterAll(() => {
    if (savedSandboxEnv === undefined)
      delete process.env["AVE_SANDBOX_ENABLED"];
    else process.env["AVE_SANDBOX_ENABLED"] = savedSandboxEnv;
  });

  it("still feeds the plugin trust chain", () => {
    // Revocations and secret grants read local snapshots only.
    expect(h.order).toContain("revocation");
    expect(h.captured["revocationFeed"]).toEqual({ home: expect.any(String), pluginRegistryPath: expect.stringMatching(/registry\.json$/u) });
  });

  it("starts neither the release check nor the telemetry uploaders", () => {
    expect(h.captured["discretionaryEgress"]).toBe(false);
  });

  it("does not schedule the announcement poll", () => {
    expect(vi.mocked(wireAnnouncementCheck)).not.toHaveBeenCalled();
  });

  it("does not refresh the model catalog", () => {
    expect(vi.mocked(wireModelCatalogRefresh)).not.toHaveBeenCalled();
  });

  it("still loads the plugins already on disk", () => {
    // Suppress network refresh without dropping the registry snapshot.
    expect(h.order).toContain("initPluginRuntime");
    expect(h.order).toContain("startPlugins");
    expect(headlessServices.pluginRuntime.listPluginIds()).toEqual([]);
  });

  it("marks every windowless conversation lane as lacking a local approval surface", async () => {
    const routineEngineOptions = h.captured["routineEngineOptions"] as {
      createConversationLoop: (input: { scope: unknown }) => unknown;
    };
    routineEngineOptions.createConversationLoop({ scope: {} });
    const mainDeps = h.captured["mainConversationDeps"] as Record<string, unknown>;
    expect(mainDeps["approvalSurface"]).toBe("unavailable");
    // One-shot execution keeps main-chat tool and egress scope; unattended authority is host-issued per turn and must not be inferred from headless flags.
    expect(mainDeps["headless"]).toBeUndefined();
    expect(mainDeps["allowedPluginIds"]).toBeUndefined();
    expect(mainDeps["toolRegistry"]).toBe(headlessServices.toolRegistry);
    expect(mainDeps["pluginRuntime"]).toBe(headlessServices.pluginRuntime);
    expect(
      (h.captured["sideConversationDeps"] as Record<string, unknown>)["approvalSurface"],
    ).toBe("unavailable");
    expect(
      (h.captured["routineLoopDeps"] as Record<string, unknown>)["approvalSurface"],
    ).toBe("unavailable");
    expect(
      (h.captured["subAgentOptions"] as { parentDeps: Record<string, unknown> })
        .parentDeps["approvalSurface"],
    ).toBe("unavailable");
    const lifecycle = headlessServices.chatGroupLifecycle;
    if (!lifecycle) throw new Error("Chat group lifecycle missing");
    const document = new AbortController().signal;
    const group = lifecycle.reserve(document, "authorization-group", "authorization-group");
    const loop = group.loop;
    expect(loop).toBeDefined();
    expect(headlessServices.listChatGroupLoops?.()).toContain(headlessServices.conversationLoop);
    expect(headlessServices.listChatGroupLoops?.()).toContain(loop);
    await lifecycle.retire(group, "test complete");
    expect(headlessServices.listChatGroupLoops?.()).not.toContain(loop);
    const conversationDepsCalls = h.captured["conversationDepsCalls"] as Record<
      string,
      unknown
    >[];
    expect(conversationDepsCalls.at(-1)?.["approvalSurface"]).toBe("unavailable");
  });

  it("rechecks allocation when a closed tile releases the last available slot", async () => {
    const lifecycle = headlessServices.chatGroupLifecycle;
    if (!lifecycle) throw new Error("Chat group lifecycle missing");
    const document = new AbortController();
    const reserve = (id: string) => lifecycle.reserve(document.signal, id, id);
    const retiring = reserve("retiring-group");
    reserve("open-group");
    reserve("working-group");
    let rejectCleanup: (error: Error) => void = () => undefined;
    const cleanup = new Promise<void>((_resolve, reject) => { rejectCleanup = reject; });
    const retry = deferred<void>();
    retiring.cleanup = vi.fn()
      .mockRejectedValueOnce(new Error("Unknown cleanup failure"))
      .mockReturnValueOnce(cleanup)
      .mockReturnValueOnce(retry.promise);
    try {
      await expect(lifecycle.retire(retiring, "tile closed")).rejects.toThrow("Unknown cleanup failure");
      const demands = [lifecycle.reconcileCapacity(document.signal), lifecycle.reconcileCapacity(document.signal)];
      expect(() => reserve("new-group")).toThrow("chat-group-limit-reached");
      rejectCleanup(new Error("Still unknown"));
      await Promise.all(demands);
      expect(retiring.cleanup).toHaveBeenCalledTimes(2);
      expect(() => reserve("new-group")).toThrow("chat-group-limit-reached");
      const admission = lifecycle.reconcileCapacity(document.signal);
      retry.resolve();
      await admission;
      expect(reserve("new-group").loop).toBeDefined();
    } finally {
      document.abort();
      rejectCleanup(new Error("Test complete"));
      retry.resolve();
      for (const record of lifecycle.held()) await lifecycle.retire(record, "test complete");
    }
  });

  it("adds no `before-quit` listener of its own, and Node never reports a leak", () => {
    // One-shot stderr exposes listener leaks; unordered teardown hooks must share the main process listener.
    expect((h.captured["shutdownHooks"] as string[])).toEqual([
      "settings-retry",
      "isolated-session-indexes",
      "permission-settings-retry",
      "watcher-telemetry",
      "diff-cache",
    ]);
    expect(h.captured["appEvents"]).toBeUndefined();
    expect(emittedWarningNames()).not.toContain("MaxListenersExceededWarning");
  });
});
