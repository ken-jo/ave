import "./main/bare-program-lookup.js";
import { activateWindowsDesktopPathFacts, retireWindowsDesktopPathFacts } from "./shared/windows-boot-path-facts.js";
import { installSecuritySettingsGestureTracking } from "./main/security-settings-gesture.js";
import { app, net, powerMonitor } from "electron";
import { applyAppZoomLevel, configureAppZoom } from "./main/app-zoom.js";
import { desktopSecretEncryption } from "./main/desktop-secret-encryption.js";
import { writeSync } from "node:fs";
import { join } from "node:path";
import { onLocaleChange, t } from "./i18n/index.js";
import { installHtmlPreviewPartitionBlock, lockRenderHtmlGuest } from "./main/html-preview-partition.js";
import { isAuthOwned } from "./main/auth-window-registry.js";
import { syncNativeThemeSource } from "./main/window-chrome.js";
import { isLinkOwned } from "./main/link-window-registry.js";
import { shouldBlockGlobalWebviewNavigation } from "./main/webview-navigation-policy.js";
import { installSideBrowserPartitionPolicy, SideBrowserPolicyInstallError } from "./main/side-browser-webview.js";
import { desktopResourcePath } from "./main/desktop-resource-path.js";
import { queryDosDevice } from "./main/windows-paths/path-kind-launcher.js";
import { configureWindowsQueryCore, windowsQueryCore } from "./main/windows-paths/query-core.js";
import { configureHostResources } from "./main/host-resources.js";
import { findAveProtocolUri } from "./main/ave-protocol.js";
import {
  decideAveProtocolClientRegistration,
  getPackagedWindowsProtocolMarkerState,
} from "./main/ave-protocol-registration.js";
import { readDevelopmentEnvVar, setIsPackaged } from "./boot/dev-flags.js";
import { browserTabRegistry } from "./main/browser/browser-tab-registry.js";
import { exposeBrowserE2eHooks } from "./main/browser/browser-e2e-hooks.js";
import { createLogger } from "./lib/logger.js";
import { installTurnEventLoopTrace } from "./lib/event-loop-trace.js";
import { bootstrapErrorForLog } from "./main/bootstrap-error-log.js";
import { projectRoot } from "./main/main-paths.js";
import { desktopProxy } from "./boot/desktop-proxy-sessions.js";
import { applyRuntimeAppIcon, runEarlyBootEnv } from "./main/early-boot-env.js";
import { isBackgroundWindowRuntime } from "./main/e2e-window-presentation.js";
import { aveHome, defaultAveHome, getAveHomePrivacyFailure } from "./shared/ave-home.js";
import { ensureCorporateCaInjected } from "./main/corp-ca-runtime.js";
import { readPersistedCorpCaConfigSync } from "./main/persisted-corp-ca.js";
import { windowsNativeCallsError } from "../scripts/lib/windows-locked-executable.mjs";
import { DesktopImportError, DesktopIpcLoadError, loadMainStartupDependencies, observeStartupImport } from "./main/startup-dependencies.js";
import { markPreBoot } from "./main/pre-boot-timing.js";
import { logStartStep } from "./main/start-step-log.js";
import { showConfigurationBootError } from "./main/configuration-boot-error.js";
import { showNativeError } from "./main/desktop-approval-presentation.js";
import { updateSplashStatus, waitForMinimumBootstrapSplash } from "./main/bootstrap-splash.js";
import { SPLASH_HANDOFF_STATUS_KEY } from "./main/bootstrap-splash-markup.js";
import { createAppBeforeQuitHandler, registerShutdownHook } from "./main/app-quit.js";
import type { AppServices } from "./boot/types.js";
import {
  createWindow,
  getAppWindows,
  loadInitialMainInterface,
  showMainWindow,
  showStartupSplash,
} from "./main/main-window.js";
import { refreshApplicationMenu } from "./main/app-menu.js";
import { ensureTray, openNewMainWindow, refreshTrayMenu, showOrCreateMainWindow, showOrCreatePrimaryMainWindow } from "./main/app-tray.js";
import { configureNativeWindowCoordinator } from "./main/native-window-coordinator.js";
import { completeCharacterSet, completeProgramSearchPath } from "./main/program-search-path.js";
import { readStartupLaunchState } from "./main/startup-launch.js";
import { HIDDEN_LAUNCH_ARG } from "./shared/startup-launch-args.js";
import { reconcileOsIntegrationOnBoot } from "./main/reconcile-os-integration.js";
import { installNativeEditContextMenu } from "./main/native-edit-context-menu.js";
import { handleAveUri, aveDevLog } from "./main/ave-deep-link.js";
import {
  EXEC_FAILURE_EXIT_CODE,
  GUI_BOOT_FAILURE_EXIT_CODE,
  EXEC_LOCKED_EXIT_CODE,
  EXEC_USAGE_EXIT_CODE,
  execModeRequested,
  parseExecFlags,
} from "./main/exec-mode.js";
import {
  initializeWorkloadBroker,
  isActiveWorkloadBrokerCwd,
} from "./workload/runtime.js";
import {
  getMainWindow,
  getPendingAveUri,
  isAppShutdownCompleted,
  isAppShutdownStarted,
  isAppQuitRequested,
  isPendingRendererReload,
  setPendingAveUri,
  setRendererReloadReady,
  setServices,
} from "./main/app-state.js";

configureHostResources({ resourcePath: desktopResourcePath(projectRoot), isPackaged: app.isPackaged });

const log = createLogger("ave");

// Early boot environment — workspace cwd, plugin-asset protocol scheme, WSL/GPU
// switches, app name/AppUserModelId, and packaged-env scrub.
// MUST run before app.whenReady(); called here at module load.
// The directory the process was started from. `runEarlyBootEnv()` re-anchors
// the process to `~/.ave/workspace` a line later, and a headless `--exec`
// without `--exec-cwd` must work on the caller's directory, not the anchor.
// Read only for a headless launch: a desktop launch from an unlinked directory
// must not fail here, before the anchor gives the process a directory again.
const launchCwd = execModeRequested(process.argv) ? process.cwd() : null;
runEarlyBootEnv(launchCwd === null);
// Watches for sessions from here on. Some exist before the settings are read and get the proxy setting then; until that point
// the boot only shows the splash page and serves its own files, so nothing of Ave's goes out on the other route.
desktopProxy();
const preLockHomeUnavailable = getAveHomePrivacyFailure()?.category === "helper-unavailable";

/**
 * `--plugin-smoke=<id1>,<id2>,...` CLI flag.
 *
 * Verifies that the named plugins mount + init correctly during boot, then
 * exits 0 (success) or 1 (any plugin missing / failed to initialize). Used
 * by per-plugin smoke tests in CI and by the boot verification gate.
 *
 * Returns null if the flag is not present.
 */
function parsePluginSmokeFlag(argv: readonly string[]): string[] | null {
  for (const arg of argv) {
    if (arg.startsWith("--plugin-smoke=")) {
      const raw = arg.slice("--plugin-smoke=".length);
      const ids = raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return ids;
    }
  }
  return null;
}

const pluginSmokeIds = parsePluginSmokeFlag(process.argv);

// `--exec` / `--set-secret`. Parsed at module load beside the smoke flag so a
// malformed command line is already known when the branch below is reached.
const execRequest = parseExecFlags(process.argv, launchCwd);
// The single fact that separates a run with a viewer from a one-shot run
// without one. `bootstrap()` names it `BootLaunch`; the window needs the same
// answer, so it is derived once here rather than re-tested at each site.
const bootLaunch = execRequest === null ? "interactive" : "headless";
let guiBootstrapFailed = false;
let resourceStartupPromise: Promise<void> | null = null;
const resourceStartupController = new AbortController();

async function main() {
  try {
    logStartStep("browser download policy");
    await installSideBrowserPartitionPolicy(desktopResourcePath(projectRoot));
  } catch (error) {
    if (!(error instanceof SideBrowserPolicyInstallError)) throw error;
    log.error({ err: bootstrapErrorForLog(error.cause) }, "browser download staging could not be set up; downloads are refused");
  }
  if (isAppQuitRequested()) return;
  // A malformed `--exec` / `--set-secret` command line is answered before a
  // window, a splash, or a service exists: there is nothing to boot for.
  if (execRequest !== null && "error" in execRequest) {
    process.stderr.write(`${execRequest.error}\n`);
    process.exitCode = EXEC_USAGE_EXIT_CODE;
    app.quit();
    return;
  }
  if (execRequest?.workloadBroker) {
    resourceStartupPromise = initializeWorkloadBroker(execRequest.workloadBroker, resourceStartupController.signal).then(() => undefined);
    await resourceStartupPromise;
    if (isAppQuitRequested()) return;
    if (!execRequest.turn || !isActiveWorkloadBrokerCwd(execRequest.turn.cwd)) {
      throw new Error("workload-broker:cwd-binding-mismatch");
    }
  }
  let finishResourceStartup: (() => void) | undefined;
  const startDesktop = async () => {
    if (isAppQuitRequested()) return null;
    resourceStartupPromise = new Promise<void>((resolve) => { finishResourceStartup = resolve; });
    configureNativeWindowCoordinator({
      showOrCreateMainWindow,
      openNewMainWindow,
      refreshNativeChrome: () => {
        refreshApplicationMenu();
        refreshTrayMenu();
      },
    });
    // Native menus are built once from `t()` and plugin labels resolved at that
    // moment; a language switch must rebuild them or they keep the old one.
    onLocaleChange(() => {
      refreshApplicationMenu();
      refreshTrayMenu();
    });
    const headless = bootLaunch === "headless";
    const launchHidden = !headless && !preLockHomeUnavailable && readStartupLaunchState().wasOpenedAsHidden;
    logStartStep("main window");
    const win = createWindow({ headless, launchHidden });
    if (win) logStartStep("splash page");
    if (win) await showStartupSplash(win);
    // A missing protected home cannot hold the host lock or store service state. Keep the window available for the restart notice.
    if (preLockHomeUnavailable) {
      const cause = windowsNativeCallsError();
      if (cause) throw new DesktopIpcLoadError("Could not load the native calls the home check needs", { cause });
      updateSplashStatus("shellExecution.homePrivacyHelperUnavailable");
      return null;
    }
    if (isAppQuitRequested()) return null;
    updateSplashStatus("be_main.splashCheckingCerts");
    logStartStep("native modules");
    return loadMainStartupDependencies(
      () => {
        return import("./desktop-boot.js").catch((cause: unknown) => {
          // The import can fail before quit but be consumed after certificate setup.
          if (!isAppQuitRequested()) throw cause;
          throw new DesktopImportError("Could not load desktop boot module", { cause });
        });
      },
      // The settings file is read synchronously here because injection has to
      // happen before the first outbound request, which is well before
      // `bootstrap()` constructs SettingsService.
      () => ensureCorporateCaInjected(readPersistedCorpCaConfigSync(app.getPath("userData"))),
      () => updateSplashStatus("be_main.splashLoadingSettings"),
    );
  };
  configureWindowsQueryCore(() => aveHome());
  registerShutdownHook("windows-desktop-path-facts", retireWindowsDesktopPathFacts);
  const preloadDesktop = () => ({
    connections: observeStartupImport(import("./main/desktop-connections.js")),
    ipc: observeStartupImport(import("./ipc-bridge.js")),
  });
  let desktop: ReturnType<typeof preloadDesktop> | undefined;
  let initializedServices: AppServices | undefined;
  try {
    const operatorAttestationPath = execRequest?.operatorAttestationPath;
    const desktopBoot = operatorAttestationPath !== undefined
      ? await (await import("./main/operator-attestation-boot.js"))
        .startAfterOperatorAttestation(operatorAttestationPath, startDesktop)
      : await startDesktop();
    if (!desktopBoot || isAppQuitRequested()) return;
    // Keep the resource barrier through service publication, independently of later host work.
    // Load code during the native checks. Registration still needs the published services.
    const initialized = await desktopBoot.bootstrap(projectRoot, getMainWindow(), () => getMainWindow(), bootLaunch, resourceStartupController.signal, pluginSmokeIds === null,
      () => {
        if (execRequest === null && pluginSmokeIds === null && !isAppQuitRequested()) desktop = preloadDesktop();
      },
    );
    if (!initialized) return;
    resourceStartupController.signal.throwIfAborted();
    initializedServices = initialized;
    setServices(initialized);
  } finally {
    finishResourceStartup?.();
  }
  if (!initializedServices || isAppQuitRequested()) return;
  const services = initializedServices;
  configureAppZoom(async () => {
    const { broadcastSettingsSnapshot } = await import("./ipc/domains/settings.js");
    if (isAppQuitRequested()) return;
    await broadcastSettingsSnapshot({ settingsService: services.settingsService, getAppWindows, getMainWindow });
  });
  // Electron's native theme (window frames and material, native menus, `prefers-color-scheme` in every web contents) follows
  // the app's appearance mode; `createWindow` set it
  // from the saved mode, this keeps it with every later change. The app-lifetime subscription is never undone.
  services.settingsService.onChanged("appearance", () => {
    const appearance = services.settingsService.get("appearance");
    syncNativeThemeSource(appearance.mode);
    applyAppZoomLevel(appearance.zoomLevel);
  });
  // Menu accelerators follow the user's shortcut bindings, so a rebind rebuilds the application and tray menus.
  services.settingsService.onChanged("shortcuts", () => {
    refreshApplicationMenu();
    refreshTrayMenu();
  });

  // The last status before index.html loads; its static splash continues this line until React mounts.
  updateSplashStatus(SPLASH_HANDOFF_STATUS_KEY);

  // `--plugin-smoke=<id,...>` exits early after verifying that the
  // named plugins mounted + initialized. Boot already awaited
  // pluginRuntime.startAll(); here we just confirm the named ids are loaded.
  if (pluginSmokeIds !== null) {
    const loadedIds = new Set(services.pluginRuntime.listPluginIds());
    const missing = pluginSmokeIds.filter((id) => !loadedIds.has(id));
    if (missing.length > 0) {
      log.error(
        "plugin-smoke: %d/%d plugins missing: %s",
        missing.length,
        pluginSmokeIds.length,
        missing.join(","),
      );
      app.exit(1);
      return;
    }
    log.info(`all ${pluginSmokeIds.length} plugins initialized`);
    app.exit(0);
    return;
  }

  // The headless request runs against the freshly booted service graph. An
  // explicitly retained session waits for release inside runCoreExec; every
  // completed request then takes the ordinary shutdown path below.
  //
  // `app.quit()` rather than `app.exit()` — unlike the smoke flag above, this
  // run has WRITTEN things. The `before-quit` handler's runAppShutdownCleanup
  // is what flushes the session transcript and the audit log, and a hard exit
  // would drop exactly the record a benchmark run came to produce.
  if (execRequest !== null) {
    const { runCoreExec } = await import("./main/run-core-exec.js");
    if (isAppQuitRequested()) return;
    process.exitCode = await runCoreExec(services, execRequest);
    if (isAppQuitRequested()) return;
    app.quit();
    return;
  }

  if (!desktop) throw new Error("Desktop dependencies were not requested");
  const {
    localMemoryEmbeddings, applySettingsPatchFromMain, broadcastSettingsFromMain, broadcastSettingsSnapshot,
    deleteConversations, isConversationHeldByTurn, setPluginEnabledState, uninstallPluginAndBroadcast,
    previewWorkspaceRootRemoval, removeWorkspaceRoot, startCore,
    maybeStartRemoteA2AReceiverServer, stopRemoteA2AReceiverServer, loadTailnetObserverConfig, createTailnetObserverConfigService,
    createOwnComputers, createRemoteEnvironments, createRemoteEnvironmentViews, ngrokComputerHost, createTailnetPairedSharingRuntime, watchPairingEnds, createTailnetSharingOwnerService, nudgeTelegramBridgeServer,
    stopTelegramBridgeServer, createTelegramConnectionStore, createNetworkOnlineSource, createTelegramConnectionService,
    reconcileTelegramActorKey, startTelegramConnectionActivation, telegramConversationDigest, telegramConversationDigestFor,
  } = await desktop.connections().catch((cause: unknown) => {
    throw new DesktopIpcLoadError("Could not load desktop IPC", { cause });
  });
  if (isAppQuitRequested()) return;
  // One host-owned event source and command entrypoint for every main-conversation surface. They outlive the
  // opt-in listeners, so Electron remains the canonical producer.
  const core = startCore(
    services,
    { encryption: desktopSecretEncryption, getMainWindow: () => getMainWindow(), getAppWindows },
    { stopTelegramBridgeServer, stopRemoteA2AReceiverServer },
  );
  const { conversationSurfaceRuntime, conversationCommandPort } = core;
  // Developer flag only (design §7.1 M1): with AVE_PERF_TRACE unset no histogram exists.
  installTurnEventLoopTrace({
    enabled: readDevelopmentEnvVar("AVE_PERF_TRACE") === "1",
    process: "main",
    outputFile: join(app.getPath("userData"), "perf-trace", "event-loop-main.jsonl"),
    activity: conversationSurfaceRuntime.activity,
    onWriteError: (error) => log.warn({ err: error }, "perf trace: event-loop dump failed"),
  });

  // Pairing/share state is created once at boot and injected into both local
  // owner controls and the Tailnet listener. A failed OS-encrypted setup never
  // falls back to a second runtime or a plaintext identity secret.
  const getCurrentConversationId = () => services.conversationLoop.getSessionId();
  let tailnetPairedSharingRuntime:
    | Awaited<ReturnType<typeof createTailnetPairedSharingRuntime>>
    | undefined;
  let ownComputers: Awaited<ReturnType<typeof createOwnComputers>> | undefined;
  // Before the hooks that createOwnComputers registers: a job that a closing way ends must not make room for one that waits.
  registerShutdownHook("own-computer-jobs", () => ownComputers?.close());
  let tailnetPairedSharingBootstrapUnavailable = false;
  let tailnetSharingOwnerService:
    | ReturnType<typeof createTailnetSharingOwnerService>
    | undefined;
  try {
    const { config: tailnetConfig } = await loadTailnetObserverConfig();
    if (isAppQuitRequested()) return;
    if (tailnetConfig?.pairedSharingEnabled) {
      tailnetPairedSharingRuntime = await createTailnetPairedSharingRuntime({
        encryption: desktopSecretEncryption,
        getCurrentConversationId,
      });
      if (isAppQuitRequested()) return;
      watchPairingEnds(tailnetPairedSharingRuntime.store, () => services.conversationLoop.permissionManager?.announceEndedConnections());
      tailnetSharingOwnerService = createTailnetSharingOwnerService({
        runtime: tailnetPairedSharingRuntime,
        getCurrentConversationId,
      });
    }
  } catch (err) {
    tailnetPairedSharingBootstrapUnavailable = true;
    log.error(
      { err },
      "tailnet paired sharing failed to initialize; owner controls and listener stay unavailable",
    );
  }
  if (isAppQuitRequested()) return;

  // Without Tailscale it offers the way through the tunnel only. Its own failure takes nothing else down.
  ownComputers = await createOwnComputers({ authorizer: tailnetPairedSharingRuntime?.authorizer, encryption: desktopSecretEncryption, jobRunner: () => services.getSubAgentRunner?.(), tunnelHost: ngrokComputerHost,
    async keepConversation(id, title) {
      const { sessions } = services.memoryManager;
      if (sessions.hasSessionTranscript(id)) return;
      await sessions.saveSession(id, []);
      const loop = services.findLoopBySessionId(id);
      const project = loop?.getSessionProjectContext();
      const toolHelp = loop?.sessionToolHelp;
      await sessions.updateSessionMetadata(id, (current) => current ? undefined : {
        sessionKind: "main", title, ...project,
        ...(toolHelp ? { toolHelp } : {}),
      }, { projectRoot: project?.projectRoot });
    },
    environments: createRemoteEnvironments({ appearance: () => services.settingsService.getAll().appearance }),
    createViews: createRemoteEnvironmentViews,
  })
    .catch((err: unknown) => {
      log.error({ err }, "pairing own computers is unavailable");
      return undefined;
    });
  if (isAppQuitRequested()) return;

  let telegramConnectionService:
    | ReturnType<typeof createTelegramConnectionService>
    | undefined;
  try {
    const telegramStore = createTelegramConnectionStore({
      conversationDigestFor: telegramConversationDigest,
    });
    await telegramStore.open();
    if (isAppQuitRequested()) return;
    telegramConnectionService = createTelegramConnectionService({
      store: telegramStore,
      settingsService: services.settingsService,
      // Chromium's stack, not Node's: it is the one that resolves the machine's
      // proxy configuration and reads its trust store, so the Bot API is
      // reached over the route the machine is configured for.
      networkFetch: services.singleHopNetworkFetch,
      bridgeControl: {
        start: (hooks) => startTelegramConnectionActivation({
          encryption: desktopSecretEncryption,
          store: telegramStore,
          settingsService: services.settingsService,
          conversationSurfaceRuntime,
          conversationCommandPort,
          getCurrentConversationId,
          networkFetch: services.singleHopNetworkFetch,
          // A fatal poll outcome tears the activation down through the same
          // owner-initiated path a manual disconnect uses.
          stopBridge: () => stopTelegramBridgeServer("user"),
          // Read at activation time, not boot order: the gate is created with
          // the main window, after this service but before any owner-driven
          // activation can run. Absent keeps approvals desk-only.
          ...(services.approvalGate ? { approvalGate: services.approvalGate } : {}),
          onPollHealth: hooks.onPollHealth,
          log: (message: string) => log.info(message),
        }),
        stop: (reason: "shutdown" | "user") => stopTelegramBridgeServer(reason),
        nudge: () => {
          nudgeTelegramBridgeServer();
        },
      },
      // Reconnect on wake and when the network returns, as the reference remote
      // surfaces do, instead of waiting out a backoff sized for an outage.
      onSystemResume: (listener) => {
        powerMonitor.on("resume", listener);
        return () => powerMonitor.removeListener("resume", listener);
      },
      onNetworkOnline: createNetworkOnlineSource(() => net.isOnline()),
      // Sequenced by the service ahead of its own credential read: one keychain
      // reset takes the bot token and the actor key together, and only the
      // service can put the reconcile before the read that would abandon it.
      reconcileActorKey: () => reconcileTelegramActorKey({ store: telegramStore, encryption: desktopSecretEncryption }),
      getCurrentConversationId,
      conversationDigestFor: (conversationId: string) => {
        const digest = telegramConversationDigestFor(telegramStore, conversationId);
        // The service treats a throw here as "no digest available", which is
        // the correct answer before a bot has been verified.
        if (digest === null) throw new Error("telegram-conversation-digest-unavailable");
        return digest;
      },
      // The same source the conversation list is built from, so the owner is
      // never told a share points at something they cannot see.
      conversationExists: (conversationId: string) =>
        services.memoryManager.sessions.hasSessionTranscript(conversationId),
    });
    const disposeTelegramConnection = telegramConnectionService.dispose;
    registerShutdownHook("telegram-connection-reconnect", () => disposeTelegramConnection());
  } catch (err) {
    log.error({ err }, "telegram connection service failed to initialize (continuing boot)");
  }
  if (isAppQuitRequested()) return;

  const { registerIpcHandlers } = await desktop.ipc().catch((cause: unknown) => {
    throw new DesktopIpcLoadError("Could not load desktop IPC", { cause });
  });
  if (isAppQuitRequested()) return;
  installSecuritySettingsGestureTracking();
  const ipcRegistration = registerIpcHandlers(
    services,
    () => getMainWindow(),
    getAppWindows,
    conversationSurfaceRuntime,
    conversationCommandPort,
    tailnetSharingOwnerService,
    telegramConnectionService,
    createTailnetObserverConfigService({
      pairedSharingBootstrapFailed: () => tailnetPairedSharingBootstrapUnavailable,
    }),
    ownComputers,
  );
  // Host model-list probes also write settings directly, without passing through settings IPC.
  const settingsService = services.settingsService;
  // Optional semantic memory recall over the memory map's local model, default off; turning it on backfills note vectors in the background.
  services.memoryManager.setMemoryEmbeddings(localMemoryEmbeddings(settingsService, ipcRegistration.memoryRetrievalEmbedder));
  void services.memoryManager.startMemoryEmbeddingBackfill();
  const stopMemoryRetrievalSettingWatch = settingsService.onChanged("features", () => {
    if (settingsService.get("features")?.memoryRetrievalEmbeddings === true) void services.memoryManager.startMemoryEmbeddingBackfill();
    else services.memoryManager.stopMemoryEmbeddings();
  });
  registerShutdownHook("memory-retrieval-embeddings", () => {
    stopMemoryRetrievalSettingWatch();
    services.memoryManager.stopMemoryEmbeddings();
  });
  const modelListsReadAt = () => JSON.stringify(Object.entries(settingsService.get("llm").modelListCache ?? {}).map(([route, list]) => [route, list?.fetchedAt]));
  let publishedRetirement = JSON.stringify(settingsService.get("llm").retiredProvider);
  let publishedModelLists = modelListsReadAt();
  registerShutdownHook("model-retirement-settings", settingsService.onChanged("llm", () => {
    const retirement = JSON.stringify(settingsService.get("llm").retiredProvider);
    const modelLists = modelListsReadAt();
    const retirementChanged = retirement !== publishedRetirement;
    // Open windows decide on images and effort levels from the same list the engine reads.
    if (!retirementChanged && modelLists === publishedModelLists) return;
    publishedRetirement = retirement;
    publishedModelLists = modelLists;
    if (retirementChanged) {
      services.refreshActiveLlmWildcard?.();
      void services.rewireReviewerAgent?.().catch((error: unknown) => {
        log.warn({ error }, "could not refresh reviewer after model retirement changed");
      });
    }
    void broadcastSettingsSnapshot({ settingsService, getAppWindows, getMainWindow }).catch((error: unknown) => {
      log.warn({ error }, "could not publish model settings");
    });
  }));

  // #1436: start the OPT-IN loopback local API server (OFF by default; enabled
  // via Settings → system.localApiServer OR env AVE_LOCAL_API=1). Wrapped in
  // try/catch so this aux transport can NEVER brick app boot — when the gate is
  // off startLocalApi returns null immediately (no code path throws).
  try {
    const localApi = await core.startLocalApi({
      settings: { applyPatch: applySettingsPatchFromMain, broadcast: broadcastSettingsFromMain },
      mutations: (ipc) => ({
        deleteConversations,
        isConversationHeldByTurn,
        previewRemoveRoot: previewWorkspaceRootRemoval,
        removeWorkspaceRoot,
        setPluginEnabled: (pluginId, enabled) => setPluginEnabledState(ipc, pluginId, enabled),
        uninstallPlugin: (pluginId) => uninstallPluginAndBroadcast(ipc, pluginId),
      }),
      log: (m) => log.info(m),
    });
    if (localApi) log.info(`local API server listening on 127.0.0.1:${localApi.port}`);
  } catch (err) {
    log.error({ err }, "local API server failed to start (continuing boot)");
  }
  if (isAppQuitRequested()) return;

  // Tailnet is a separate, default-OFF ingress. Its observer is always
  // read-only unless the boot environment explicitly enables the narrow
  // controller capability; it never exposes Local API/A2A or configures Serve.
  try {
    const observer = await core.startTailnetSurface({
      tailnetPairedSharingRuntime: tailnetPairedSharingBootstrapUnavailable
        ? null : tailnetPairedSharingRuntime,
      ownComputers: ownComputers?.receiver,
      ownComputerJobs: ownComputers?.answerJobs,
      remoteEnvironment: ownComputers?.remoteEnvironment,
      // An own-device pairing the owner never clicked to approve is still a
      // grant, so it lands in the same audit log every other one does.
      log: (message) => log.info(message),
    });
    if (observer) {
      log.info("tailnet observer listening on 127.0.0.1:" + observer.port);
    }
  } catch (err) {
    log.error({ err }, "tailnet observer failed to start (continuing boot)");
  }
  if (isAppQuitRequested()) return;

  // The remote A2A receiver ingress has an independent immutable gate and
  // listener; it never widens or reuses the local API route family. The app
  // binds only loopback; a separately trusted HTTPS tunnel/terminator owns
  // public ingress.
  try {
    const receiver = await maybeStartRemoteA2AReceiverServer({
      services,
      log: (message) => log.info(message),
    });
    if (receiver) {
      log.info(`remote A2A receiver listening on 127.0.0.1:${receiver.port}`);
    }
  } catch (err) {
    log.error({ err }, "remote A2A receiver failed to start (continuing boot)");
  }
  if (isAppQuitRequested()) return;

  // Start the routines scheduler AFTER IPC handlers are wired so a
  // routine past-due at boot fires into a renderer that already has a
  // `ave:routines:fired` listener attached. The scheduler is otherwise
  // safe to start at any time — `start()` is idempotent.
  services.startRoutinesScheduler?.();

  // Start deadline alerts after IPC is wired so the renderer can receive cards.
  services.startWorkBoardDueSoon?.();
  // And the alerts expiry sweep, so a card whose lifetime ends is withdrawn
  // from a renderer that is listening.
  services.startAlerts?.();

  refreshApplicationMenu();
  ensureTray();
  setRendererReloadReady(true);

  // Reconcile OS-level global shortcuts + login item from persisted
  // settings once the tray + services exist. Registration failures are surfaced
  // via NotificationService (No-Fallback): a global-shortcut conflict inside
  // reconcileGlobalShortcuts, and a login-item apply failure via
  // notifyStartupLaunchFailureIfNeeded. Wiring extracted to
  // reconcileOsIntegrationOnBoot so the conflict-notification path is unit-
  // testable without a full main() startup.
  const initialSettings = services.settingsService.getAll();
  reconcileOsIntegrationOnBoot(initialSettings);

  // 실 UI 로드 — 이 시점부터 렌더러의 IPC 호출이 항상 handler와 매칭됨
  const mainWindow = getMainWindow();
  if (mainWindow) {
    if (!isPendingRendererReload()) await waitForMinimumBootstrapSplash(mainWindow);
    if (isAppQuitRequested()) return;
    if (!mainWindow.isDestroyed()) activateWindowsDesktopPathFacts();
    await loadInitialMainInterface(mainWindow, isPendingRendererReload() ? "bootstrap-recovery" : "bootstrap-complete");
    if (isAppQuitRequested()) return;
  }

  // Process any ave:// URI that arrived before services were ready.
  // Deferred until after loadFile so IPC handlers are registered and the
  // renderer's deep-link listener is active.
  const pendingAveUri = getPendingAveUri();
  if (pendingAveUri) {
    void handleAveUri(pendingAveUri);
    setPendingAveUri(null);
  }

  // The marketplace's boot sync and installs, then the periodic sync (design
  // §7.3, §10.2). After the load so the renderer hears what they publish.
  void ipcRegistration.gitMarketplace.startBackground();

  // A stored connection may need a network round trip. Hand off the desktop
  // first. The service rechecks the owner's desired state on its serial queue.
  if (telegramConnectionService && !isAppQuitRequested()) {
    try {
      await telegramConnectionService.resumeStoredConnection();
    } catch (err) {
      log.error({ err }, "telegram bridge failed to start (continuing boot)");
    }
  }
}

// ave:// custom URI scheme.
// `app.setAsDefaultProtocolClient` rewrites a user-wide OS default (HKCU on
// Windows, the LaunchServices default on macOS, the xdg default on Linux), so
// only a packaged production app on its real profile claims it. Unpackaged,
// E2E, relocated-AVE_HOME and explicit --user-data-dir launches skip, so a dev,
// test or CDP run cannot take the installed app's deep links. The per-machine
// Windows installer owns the packaged association in HKLM; its adjacent marker
// keeps Electron's setter from shadowing it with HKCU. The decision is the pure
// `decideAveProtocolClientRegistration`; it must stay synchronous and before
// the single-instance lock.
setIsPackaged(app.isPackaged);
exposeBrowserE2eHooks(browserTabRegistry, app.isPackaged);
declare const __AVE_WINDOWS_QUERY_CORE__: unknown;
if (typeof __AVE_WINDOWS_QUERY_CORE__ !== "undefined" && __AVE_WINDOWS_QUERY_CORE__ &&
  !app.isPackaged && (readDevelopmentEnvVar("AVE_E2E") === "1" || process.env.AVE_CI_REQUIRE_EMPTY_JOB === "1")) {
  Object.defineProperty(globalThis, Symbol.for("ave.e2e.windowsQuery"), {
    value: (requireOwner = false) => {
      if (requireOwner && !windowsQueryCore()) throw new Error("Windows query service not selected");
      return queryDosDevice("C:");
    },
  });
}
const aveProtocolClientRegistration = decideAveProtocolClientRegistration({
  isPackaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  defaultAveHome: defaultAveHome(),
  hasUserDataDirSwitch: app.commandLine.hasSwitch("user-data-dir"),
  probeWindowsMarker: () => getPackagedWindowsProtocolMarkerState(process.execPath),
});
if (aveProtocolClientRegistration.register) {
  if (!app.setAsDefaultProtocolClient("ave")) {
    log.warn(
      "setAsDefaultProtocolClient('ave') failed — deep links may not work in this environment",
    );
  }
} else if (aveProtocolClientRegistration.reason === "nsis-marker-unknown") {
  log.warn(
    "Unable to verify the packaged Windows protocol marker; skipped self-registration",
  );
} else {
  log.info(
    `Skipped ave:// protocol client self-registration (${aveProtocolClientRegistration.reason})`,
  );
}

// macOS: URI delivered via open-url event (register before whenReady to avoid missing cold-start)
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (bootLaunch === "headless") return;
  void handleAveUri(url);
});

// Windows/Linux: URI delivered as argv of second instance
const gotSingleInstanceLock = app.requestSingleInstanceLock({ backgroundWindows: isBackgroundWindowRuntime() });
if (!gotSingleInstanceLock) {
  // A headless run must never look like an empty successful turn: say why
  // nothing happened and exit with a code a runner can retry on.
  if (execRequest !== null) {
    // Synchronous: `process.stderr` is asynchronous on a macOS pipe, and the
    // hard exit below would drop the line a runner needs to explain the code.
    writeSync(
      2,
      "exec: another Ave process holds the single-instance lock; quit it before running --exec\n",
    );
    // Before `whenReady` there is no `will-quit` to carry the code (see the
    // handler below), and nothing has been booted that a hard exit could lose.
    // The process ends here; the `app.quit()` below is the desktop
    // second-instance path.
    app.exit(EXEC_LOCKED_EXIT_CODE);
  }
  // We are NOT the primary instance — quit immediately and let the existing
  // primary handle the protocol URL via its `second-instance` listener.
  // Do NOT run bootstrap on this doomed process: pino-pretty's thread-stream
  // worker exits with the process, and the first `log.info(...)` afterwards
  // would throw "the worker has exited" — Electron surfaces that as an
  // uncaught-exception dialog the user sees during marketplace plugin
  // install. Quitting before `whenReady` keeps the second-instance exit
  // silent. Regression guard: `src/__tests__/main-single-instance-gate.test.ts`.
  app.quit();
} else {
  const coldStartUri = findAveProtocolUri(process.argv);
  if (coldStartUri) {
    setPendingAveUri(coldStartUri);
  }
  app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
    if (bootLaunch === "headless") return;
    const backgroundWindows = !app.isPackaged && typeof additionalData === "object" && additionalData !== null
      && "backgroundWindows" in additionalData && additionalData.backgroundWindows === true;
    const url = findAveProtocolUri(argv);
    aveDevLog("[ave] second-instance event received", { hasUri: url !== null, backgroundWindows });
    if (backgroundWindows) {
      if (url) void handleAveUri(url, { deferMarketplacePresentation: true });
      return;
    }
    if (url) {
      // A deep link is addressed to the running app: handle it and surface
      // the window in use, as before.
      void handleAveUri(url);
      const mainWindow = getMainWindow();
      if (mainWindow) {
        showMainWindow(mainWindow);
      }
      return;
    }
    if (argv.includes(HIDDEN_LAUNCH_ARG)) return;
    // Launching the app again (dock/taskbar/launcher) brings the primary
    // window back; only an explicit "New Window" action opens another.
    showOrCreatePrimaryMainWindow("second-instance");
  });

  // Not for a headless request: its caller chose the environment, and no language there can mean plain bytes.
  if (execRequest === null) {
    completeCharacterSet();
    completeProgramSearchPath();
  }

  // whenReady is scoped to the primary-instance branch — second-instance
  // processes must NOT run main(). See the comment on `app.quit()` above.
  app.whenReady().then(() => {
    markPreBoot("when-ready-resolved");
    applyRuntimeAppIcon();
    void installHtmlPreviewPartitionBlock(desktopProxy());
    void main().catch(async (error) => {
      retireWindowsDesktopPathFacts();
      // Without its native calls Ave can verify neither home nor configuration, so neither is at fault.
      const ipcLoadFailed = error instanceof DesktopIpcLoadError || windowsNativeCallsError() !== undefined;
      if (isAppQuitRequested()) {
        // Deferred imports can outlive resource startup and its cancellation signal.
        const { signal } = resourceStartupController;
        if (error instanceof DesktopImportError || (signal.aborted && error === signal.reason)) return;
      }
      log.error({ err: bootstrapErrorForLog(error) }, "bootstrap failed");
      if (!isAppQuitRequested() && bootLaunch !== "headless" && execRequest === null) {
        try {
          if (ipcLoadFailed) {
            await showNativeError(t("be_main.ipcLoadErrorTitle"), t("be_main.ipcLoadErrorDetail"));
          } else {
            const systemLocale = app.getLocale();
            await showConfigurationBootError(error, systemLocale);
            const { showProviderSettingsStartupError } = await import("./main/provider-settings-startup-error.js");
            await showProviderSettingsStartupError(error, app.getPath("userData"), systemLocale);
          }
        } catch (displayError) {
          log.error({ err: bootstrapErrorForLog(displayError) }, "startup error display failed");
        }
      }
      // Preserve any failure code already chosen by the run. A failed interactive
      // launch also needs a code that survives app.quit().
      if (execRequest === null) guiBootstrapFailed = true;
      if (process.exitCode === undefined || (ipcLoadFailed && process.exitCode === 0)) {
        process.exitCode = execRequest === null
          ? GUI_BOOT_FAILURE_EXIT_CODE
          : EXEC_FAILURE_EXIT_CODE;
      }
      app.quit();
    });
  });
}

// Every guest is held from its creation: a rendered page never leaves its document, and any
// other guest is denied new windows and non-inline navigation unless its owner allows more.
app.on("web-contents-created", (_event, contents) => {
  if (contents.getType() !== "webview") {
    installNativeEditContextMenu(contents);
    return;
  }
  if (lockRenderHtmlGuest(contents)) return;

  contents.on("will-navigate", (navEvent) => {
    // Guest navigation stays within its host-owned proxy or inline document.
    const url = navEvent.url;
    const currentUrl = contents.getURL();
    // Auth and external-link viewer webviews load remote http(s) pages under
    // scoped per-window policies. Keep the global guard deny-by-default for
    // every unregistered webview.
    if (shouldBlockGlobalWebviewNavigation({
      url,
      currentUrl,
      authOwned: isAuthOwned(contents),
      linkOwned: isLinkOwned(contents),
    })) {
      navEvent.preventDefault();
    }
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
});

app.on("child-process-gone", (_event, details) => {
  const fields = {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: details.serviceName ?? "",
    name: details.name ?? "",
  };
  // A child process going away during shutdown is the shutdown working, not a
  // fault. Logging it at error taught readers that errors here are routine,
  // which is how a real one gets skipped — every quit produced a handful, so
  // the level stopped carrying information.
  //
  // Outside shutdown the same event is a genuine crash and stays at error.
  if (isAppShutdownStarted() || isAppShutdownCompleted()) {
    log.info(fields, "child process gone during shutdown");
    return;
  }
  log.error(fields, "child process gone");
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// macOS: re-create window on Dock icon click when all windows are closed.
// Re-register the plugin event bridge for the new window (Issue 5).
app.on("activate", () => {
  if (bootLaunch === "headless") return;
  showOrCreateMainWindow("activate");
});

// Electron's `quit()` ends the process with 0 whatever `process.exitCode`
// says (verified on the packaged Linux build and the macOS dev build), so a
// chosen failure code reaches its caller only through `app.exit()`. `will-quit`
// is the one event every `quit()` path crosses AFTER the `before-quit` cleanup
// has flushed the transcript, the audit log and the trace, which is why the
// exec branch keeps `app.quit()` and the code is applied here rather than there.
app.on("will-quit", (event) => {
  // After a cleanup the file log is closed, so this usually reaches the console log only.
  log.info("app will quit");
  if (execRequest === null && !guiBootstrapFailed) return;
  if (typeof process.exitCode !== "number") return;
  event.preventDefault();
  app.exit(process.exitCode);
});

// The one `before-quit` listener the host installs. Every subsystem that only
// needs to stop a timer, a watcher or a batch exporter registers a shutdown
// hook instead of a listener of its own, so this count does not grow with the
// service graph and Electron's `App` never crosses Node's listener ceiling.
app.on("before-quit", createAppBeforeQuitHandler({
  getResourceStartup: () => resourceStartupPromise,
  cancelResourceStartup: () => resourceStartupController.abort(),
  quit: (outcome) => {
    if (outcome === "failed" || outcome === "timed-out") {
      guiBootstrapFailed = true;
      if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = GUI_BOOT_FAILURE_EXIT_CODE;
    }
    app.quit();
  },
}));

markPreBoot("main-module-evaluated");
