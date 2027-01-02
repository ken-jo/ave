import { startChatDeletionRecovery } from "./boot/chat-deletion-recovery.js";
import { deliverNotice, postNotice } from "./boot/desktop-loopback.js";
import { observeStorageNotices, storageNoticeBody, storageNoticeFile } from "./main/storage/feature-namespace.js";
import { MCP_OAUTH_INDEX_KEY } from "./data/secret-document-store.js";
import { logPermissionEvent, permissionLogId, permissionLogReasonCode } from "./lib/permission-log.js";
import type { MainWindow } from "./main/main-window-host.js";
import { readPluginRegistry, vouchedInstalledPluginIds } from "./plugins/registry.js";
import type { BootHost } from "./boot/host-runtime.js";
import { approvalSurfaceResolver } from "./boot/approval-surface.js";
import { configureHostExecutable, configureHostResources, getConfiguredHostResources } from "./main/host-resources.js";
/**
 * Boot Sequence — §4.2 (thin orchestrator).
 *
 * `bootstrap()` builds a {@link BootContext} accumulator and threads it through
 * the ordered boot steps under `src/boot/steps/*`, then hands the fully-
 * populated context to {@link assembleAppServices} to build the returned
 * {@link AppServices}. Each step reads prior services from the context and
 * writes its own outputs back onto it; the construction ORDER of the steps is
 * the contract (approvalGate / permissionManager / routinesStore / whitelist
 * before initPluginRuntime; plugin runtime before the ConversationLoop; loop
 * before the late-bound SubAgentRunner — locked by the C3 integration test).
 *
 * The remaining inline glue here is the earliest bring-up (core services,
 * approval gate, permission manager, routines store, plugin runtime) plus the
 * tail lifecycle hooks (watcher telemetry, shutdown-hook diff-cache cleanup,
 * starred store, release prep). Everything with real weight lives in
 * a focused step module:
 *
 *   steps/network-fetch-setup     Electron fetch surface (net + private + plugin
 *                                 egress chooser + SSRF-guarded LLM fetch).
 *   steps/notifications            NotificationService +
 *                                 plugin auth-partition tracker seeding.
 *   steps/terminal-scrollback-setup  the run's one sweep of closed terminal
 *                                 tabs' kept output, then the store.
 *   steps/plugin-runtime          PluginRuntime + per-plugin HostApi factory.
 *   steps/work-board-setup        Work Board persistence + due-soon scanner.
 *   steps/workflow-stores         workflow stores + builtin tool registration.
 *   steps/marketplace-setup       plugin store + live-refresh closures.
 *   steps/reviewer-permission-wiring  reviewer agent + PermissionManager
 *                                 broadcasts + manifest-integrity bridge.
 *   steps/plugin-tool-executor    plugin-surface ToolExecutor + invoke delegate.
 *   steps/conversation-wiring     routine engine + ConversationLoop + late
 *                                 bindings + SubAgentRunner + work-board engine.
 *   steps/remote-a2a-setup        remote A2A runtime + action controller;
 *                                 a start failure disables the feature only.
 *   steps/routines-wiring         RoutinesScheduler v2 branch wiring.
 *   steps/sandbox-init            OS tool sandbox gate + the sandbox runtime init (before
 *                                 any MCP server or plugin process spawns).
 *   steps/mcp-setup               MCP servers + signed-artifact stores.
 *   steps/post-boot               release prep + plugin update-check timer.
 *
 * No plugin-specific code lives here — all plugins register themselves via the
 * HostApi manufactured in `steps/plugin-runtime.ts`.
 */

import { CHANNELS } from "./contract/app-contract.js";
import { basename, join, resolve } from "node:path";
import { sweepOrphanUninstallDirs } from "./plugins/orphan-uninstall-sweeper.js";
import { sweepLeftoverStageDirs } from "./plugins/leftover-stage-sweeper.js";
import { isHostInstanceLockHeld } from "./main/host-instance-lock.js";
import { sweepAgentPluginData } from "./marketplace/content/agent-plugin-data-retirement.js";
import { migratePluginHostStorage, sweepPluginSocketDiscardDirs } from "./plugins/plugin-storage-layout.js";
import { preparePluginRegistryForBoot } from "./plugins/plugin-boot-recovery.js";
import { purgeStaleSessionDiffDirs, clearSessionDiffCache,
} from "./tools/write-diff-cache.js";
import { resolvePluginPaths } from "./plugins/plugin-paths.js";
import { StarredStore } from "./data/starred-store.js";
import { forgetTrackedPluginAuthPartitions, getTrackedPluginAuthPartitions } from "./main/plugin-auth-partition-tracker.js";
import { createPluginRetirementPort } from "./plugins/retired-config.js";
import { recoverPendingPluginUninstallCleanups } from "./plugins/uninstall-lifecycle.js";
import { drainPluginInstallLockOperations } from "./plugins/install-lifecycle.js";
import { registerBootMcpDisconnect, registerBootRationaleHostStop, registerShutdownHook, configureAppShutdownHost } from "./main/app-shutdown.js";

import { type AppServices, emitEvent as emitHostEvent, onEvent } from "./boot/types.js";
import { startWatcherTelemetryCollector } from "./boot/steps/watcher-telemetry-collector.js";
import { bootstrapCoreServices, selectBootSessionRepositoryFactory, verifySessionSearchIndex } from "./boot/services.js";
import { RoutinesStore } from "./main/routines-store.js";
import { RoutinesScheduler } from "./main/routines-scheduler.js";
import {
  createSystemPromptBuilder,
  createPermissionManager,
  createApprovalGate,
} from "./boot/conversation.js";
import { McpAppModelContextStore } from "./mcp/mcp-app-model-context.js";
import { initPluginRuntime } from "./boot/steps/plugin-runtime.js";
import { feedRevocationsFromSnapshots } from "./boot/steps/revocation-bootstrap.js";
import { createServiceClient } from "./boot/steps/service-endpoint.js";
import { wireModelCatalogRefresh } from "./boot/steps/model-catalog-refresh.js";
import { wireAnnouncementCheck, wireReleasePrep,
} from "./boot/steps/post-boot.js";
import { reconcileWorkspaceRoots } from "./permissions/workspace-root-reconciler.js";
import { createLogger } from "./lib/logger.js";
import { markPreBoot } from "./main/pre-boot-timing.js";
import { writeExitDiagnostic } from "./shared/exit-diagnostic.js";
import { configureTracing, parseTelemetrySpec } from "./engine/telemetry/tracing.js";
import { getAveAppVersion } from "./shared/app-version.js";
import { ensureAveHomePrivateAtBoot, aveHome, getAveHomePrivacyFailure, setAveHomePrivacyAtBoot, setAveHomeWriteCheckFailureReporter, setAveHomeConfigurationRefusedAtBoot } from "./shared/ave-home.js";
import { migrateAveHomeConfigurationAtBoot } from "./shared/ave-home-configuration.js";
import { evaluateAveHomeTrustAtBootAsync, finishAveHomeInheritanceScan } from "./shared/ave-home-trust.js";
import { isAveHomeConfigurationOwner } from "./shared/ave-home-configuration-access.js";
import { ensureAveScratchDir, removeAveScratchDirIfEmpty } from "./shared/ave-scratch.js";
import {
  listAveHomeDocUpgradeMarkers,
  seedAveHomeDocs,
  type AveHomeDocUpgradeMarker,
} from "./main/seed-ave-home-docs.js";

import { assertBootContextReady, createBootContext } from "./boot/context.js";
import { assembleAppServices } from "./boot/assemble-services.js";
import { setupNetworkFetch } from "./boot/steps/network-fetch-setup.js";
import { retryUnreadSettings } from "./boot/open-settings.js";
import { whenSettingsRead } from "./data/settings-read-state.js";
import { setupNotifications } from "./boot/steps/notifications.js";
import { t } from "./i18n/index.js";
import { notifyHomeBoundaryRepairs, notifyHomeConfigurationPreserved, notifyHomeTrustPending, notifySettingsRead } from "./boot/steps/home-privacy-notice.js";
import { createBootStepMarks } from "./boot/boot-step-marks.js";
import { setupTerminalScrollback } from "./boot/steps/terminal-scrollback-setup.js";
import { setupWorkBoard } from "./boot/steps/work-board-setup.js";
import { setupAlerts } from "./boot/steps/alerts-setup.js";
import { setupWorkflowStores } from "./boot/steps/workflow-stores.js";
import { setupMarketplace } from "./boot/steps/marketplace-setup.js";
import { wireReviewerAndPermissions } from "./boot/steps/reviewer-permission-wiring.js";
import { setupPluginToolExecutor } from "./boot/steps/plugin-tool-executor.js";
import { wireRationaleHost } from "./boot/steps/rationale-host-wiring.js";
import {
  createIsolatedConversationMemoryManagers,
  createSubscriptionChatLoopBindings,
  wireConversation,
} from "./boot/steps/conversation-wiring.js";
import { detachWorkspaceRootSessions } from "./memory/workspace-root-session-lifecycle.js";
import { wireWorkApprovalsChanged } from "./boot/steps/work-approvals-wiring.js";
import { wireRoutinesScheduler } from "./boot/steps/routines-wiring.js";
import { deferredRemoteA2AFactories, setupRemoteA2A } from "./boot/steps/remote-a2a-setup.js";
import { setupMcp } from "./boot/steps/mcp-setup.js";
import { initSandboxGate, recoverBackgroundShellTranscripts, startMacIsolationProofsAtBoot } from "./boot/steps/sandbox-init.js";
import { markSandboxGatePendingAtBoot } from "./permissions/sandbox-capability.js";
import { snapshotA2ARemoteGates } from "./main/a2a-remote-gates.js";
import { buildSingleFlightAgentActionApprover } from "./permissions/agent-action-approver.js";
import { PluginBundleLifecycle } from "./plugins/plugin-bundle-lifecycle.js";
import { configureChatGptPlanRuntime } from "./main/chatgpt-plan/runtime.js";
import { configureSubscriptionProxy } from "./main/subscription-proxy.js";
import { configureClaudeCodeReleaseFetch } from "./main/claude-code-authenticity.js";
const log = createLogger("ave");
// Passing boots finish the approval-gate window in about 50 ms.
const APPROVAL_GATE_WATCHDOG_MS = 10_000;

export type { AppServices } from "./boot/types.js";

/**
 * How this process was launched, and therefore whether anything is watching it.
 *
 * `"headless"` is the one-shot `--exec` / `--set-secret` run: it performs a
 * single request and quits. Such a run opens no DISCRETIONARY service
 * connection — no marketplace catalog sync, no release check, no polling, no
 * telemetry — because nothing in the process can act on
 * what any of them returns, and a run asked for one turn should not reach
 * anything the turn did not ask for.
 *
 * The plugin trust chain needs no connection: host-secret grants and
 * revocations are read from the marketplace snapshots already on disk
 * (design §10.3, §10.4), so a headless run keeps both without fetching
 * anything.
 *
 * An `"interactive"` launch keeps every one of them.
 */
export type BootLaunch = "interactive" | "headless";

/** A headless run starts its first turn right after boot. The turn imports these on demand; loading them while boot waits
 * for the isolation proofs takes them out of that turn. A failed load is reported there, by the same import. */
function loadTurnModules(): void {
  void Promise.allSettled([
    import("./ipc/handlers/chat-stream.js"),
    import("./engine/turn/query-loop.js"),
    import("./engine/orchestrator.js"),
    import("./engine/llm/vercel/adapter.js"),
  ]);
}

/**
 * @param getMainWindow Live MainWindow getter — must read the current
 *   `main.ts` binding because Electron close+reopen replaces the window.
 *   Bootstrap-time consumers (e.g. plugin event bridge) take the resolved
 *   `mainWindow`; runtime consumers (e.g. routinesScheduler) take this getter.
 * @param launch Whether this is an interactive launch or a headless one-shot
 *   run — see {@link BootLaunch}. The single fact every service-connection
 *   decision below is derived from.
 */
export async function bootstrap(
  projectRoot: string,
  mainWindow: MainWindow | null,
  getMainWindow: () => MainWindow | null,
  launch: BootLaunch,
  host: BootHost,
  startupSignal?: AbortSignal,
  onSandboxCheckStarted?: () => void,
): Promise<AppServices> {
  startupSignal?.throwIfAborted();
  const resources = getConfiguredHostResources();
  if (resources === undefined) {
    configureHostResources(host);
  } else if (resources.resourcePath !== host.resourcePath || resources.isPackaged !== host.isPackaged) {
    throw new Error("host-resources-mismatch");
  }
  configureHostExecutable(host.execPath);
  configureAppShutdownHost(host);
  markPreBoot("boot-starting");
  log.info("boot: starting...");
  const bootStarted = performance.now();
  let phaseStarted = bootStarted;
  const recordBootPhase = (phase: string): void => {
    startupSignal?.throwIfAborted();
    const now = performance.now();
    log.info({ phase, durationMs: Math.round(now - phaseStarted), elapsedMs: Math.round(now - bootStarted) }, "boot: phase completed");
    phaseStarted = now;
  };
  // From here until initSandboxGate records its outcome, stdio MCP server spawns are refused (fail closed).
  markSandboxGatePendingAtBoot();
  const headless = launch === "headless";
  if (!headless && !mainWindow) throw new Error("Interactive boot requires a main window");
  if (headless) {
    log.info(
      "boot: headless launch — no catalog sync, model catalog refresh, release check, polling or telemetry",
    );
  }
  const ctx = createBootContext({ projectRoot, mainWindow, getMainWindow, host });
  // Native identity registration must not wait for home repair or services.
  if (host.desktop) {
    const supported = await host.desktop.initializeNotificationPresenter();
    log.info("boot: OS notification presenter initialised (supported=%s)", supported);
  }

  // Before any provider exists, so the AI SDK integration is registered by the
  // time the first model is constructed. An unreadable spec leaves tracing off
  // and is reported: a malformed environment variable must not stop the app.
  const telemetrySpec = parseTelemetrySpec(process.env.AVE_TELEMETRY);
  if ("error" in telemetrySpec) log.error(`boot: ${telemetrySpec.error}`);
  ctx.tracing = await configureTracing(telemetrySpec, getAveAppVersion());

  recordBootPhase("notification-and-tracing");
  await setupNetworkFetch(ctx);
  recordBootPhase("network-fetch");

  // Create protected storage boundaries before any feature writes.
  // Under the host-instance lock: the full protection (subdirectory repair, runtime-root claim, the narrow root repair) and the
  // sealed result. The pre-lock phase (createAveHomeIfAbsent, in ensureWorkspaceCwd) only ever creates a missing home.
  let homePrivacy = await ensureAveHomePrivateAtBoot((step, durationMs) => {
    log.info({ phase: `home-protection-${step}`, durationMs: Math.round(durationMs) }, "boot: phase completed");
  });
  startupSignal?.throwIfAborted();
  setAveHomePrivacyAtBoot(homePrivacy);
  setAveHomeWriteCheckFailureReporter((failure) => log.warn(failure, "ave_home_write_check_failed"));
  if (homePrivacy.enforcement === "win32-dacl" && homePrivacy.removedRootAces !== undefined) {
    log.info({ phase: "home-protection", outcome: "repaired", removedAceCount: homePrivacy.removedRootAces }, "ave_home_root_dacl_reapplied");
  }
  recordBootPhase("home-protection");
  if (homePrivacy.enforcement !== "posix-mode") {
    for (const diagnostic of homePrivacy.diagnostics ?? []) log.warn(`boot: ${diagnostic}`);
  }
  if (homePrivacy.enforcement === "none") {
    log.error(
      `boot: ${homePrivacy.failedPath ?? homePrivacy.home} could not be restricted to this account (${homePrivacy.category}: ${homePrivacy.reason}) — extension confinement is refused because private directory protection is unverified`,
    );
  }

  // An unverified root has no protected config boundary to migrate into; legacy root files stay in place.
  if (homePrivacy.enforcement === "none") log.warn("boot: legacy root configuration is not migrated while home protection is unverified");
  const configurationDiagnostics = isAveHomeConfigurationOwner()
    ? await migrateAveHomeConfigurationAtBoot(homePrivacy) : [];
  homePrivacy = getAveHomePrivacyFailure() ?? homePrivacy;
  recordBootPhase("configuration-migration");
  if (homePrivacy.enforcement === "none") setAveHomeConfigurationRefusedAtBoot(homePrivacy.home);
  for (const diagnostic of configurationDiagnostics) log.warn(`boot: ${diagnostic}`);
  // Before any loader or boot-time writer: which home inputs Ave can vouch for this run. A pending verdict forces confinement.
  const homeTrust = await evaluateAveHomeTrustAtBootAsync(homePrivacy.home, homePrivacy.enforcement === "win32-dacl" ? homePrivacy.staleScan : undefined);
  recordBootPhase("home-trust");

  // The application-owned scratch directory the agent may stage work in
  // without an approval. It is offered to the model and to the Layer 1
  // defaults only while it verifies as a `0o700` directory this account owns;
  // a failure here means the agent simply has no default scratch space, which
  // is reported rather than replaced by the shared temp root.
  const scratch = ensureAveScratchDir();
  if (!scratch.ok) {
    log.error(`boot: scratch directory ${scratch.path} is not usable (${scratch.reason}) — no default scratch space will be offered`);
  } else {
    // A fresh application home creates its own scratch directory; one left empty is removed at exit so temp does not collect them.
    process.once("exit", () => {
      const removal = removeAveScratchDirIfEmpty(scratch.path);
      // The file log sink is closed by now.
      if (removal.status === "failed") writeExitDiagnostic(`scratch directory ${basename(scratch.path)} was not removed on exit (${removal.code})`);
    });
  }

  recordBootPhase("scratch-directory");

  // Refresh home documents after trust evaluation and before any consumer loads them.
  let aveHomeDocUpgradeMarkers: AveHomeDocUpgradeMarker[] = [];
  try {
    const seeded = await seedAveHomeDocs();
    if (seeded.seeded.length > 0) {
      log.info(`boot: seeded ave-home docs: ${seeded.seeded.join(", ")}`);
    }
    if (seeded.upgraded.length > 0) {
      log.info(
        `boot: ave-home docs upgrade available: ${seeded.upgraded.join(", ")}`,
      );
    }
    aveHomeDocUpgradeMarkers = listAveHomeDocUpgradeMarkers();
    if (aveHomeDocUpgradeMarkers.length > 0) {
      log.info(
        `boot: pending ave-home docs upgrade markers: ${aveHomeDocUpgradeMarkers.map((m) => m.markerPath).join(", ")}`,
      );
    }
  } catch (err) {
    log.warn(`boot: seedAveHomeDocs failed (non-fatal): ${String(err)}`);
  }
  ctx.aveHomeDocUpgradeMarkers = aveHomeDocUpgradeMarkers;
  recordBootPhase("home-documents");

  // §4.2 Step 0-1 + 4-5: Core services.
  const core = await bootstrapCoreServices(mainWindow, host);
  recordBootPhase("core-services");
  const {
    pythonPath,
    pythonRuntime,
    bashAstValidator,
    settingsService,
    memoryManager,
    memoryUsageLog,
    backgroundUsageLog,
    memoryCaptureService,
    memorySaveNotices,
    toolRegistry,
  } = core;
  ctx.pythonPath = pythonPath;
  ctx.pythonRuntime = pythonRuntime;
  ctx.bashAstValidator = bashAstValidator;
  ctx.settingsService = settingsService;
  ctx.memoryManager = memoryManager;
  ctx.memoryCaptureService = memoryCaptureService;
  ctx.memorySaveNotices = memorySaveNotices;
  ctx.toolRegistry = toolRegistry;

  // Everything the macOS isolation proofs read exists from here on: the home's protection and trust verdict, and the settings.
  // They run beside the steps below; the gate further down still decides with their results, and a boot that ends early stops them.
  const proofStop = new AbortController();
  const macIsolationProofs = await startMacIsolationProofsAtBoot(
    settingsService, startupSignal === undefined ? proofStop.signal : AbortSignal.any([startupSignal, proofStop.signal]),
  );
  if (macIsolationProofs) registerShutdownHook("mac-isolation-proofs", () => proofStop.abort());

  // Notification service and plugin authentication partitions.
  await setupNotifications(ctx);
  if (host.desktop) {
    registerShutdownHook("storage-notices", observeStorageNotices((notice, file) => {
      void postNotice(ctx.notificationService, {
        kind: "system",
        title: t(`storageRecovery.${notice}Title`, { file: storageNoticeFile(notice) }),
        body: t(`storageRecovery.${storageNoticeBody(notice)}`),
        ...(file !== undefined ? { file } : {}),
      });
    }));
  }
  registerShutdownHook("settings-retry", retryUnreadSettings(settingsService, (notice, path) => {
    void notifySettingsRead(notice, path, ctx);
  }));
  recordBootPhase("notifications");
  // Issue #1075: a Windows boot stalled in this window; the last sub-step mark names the step that never returned.
  const approvalGateSteps = createBootStepMarks(log, "approval-gate", APPROVAL_GATE_WATCHDOG_MS);
  let approvalGate: Awaited<ReturnType<typeof createApprovalGate>>;
  try {
    await notifyHomeBoundaryRepairs(homePrivacy, ctx);
    approvalGateSteps.mark("notify-repairs");
    await notifyHomeConfigurationPreserved(configurationDiagnostics, ctx);
    approvalGateSteps.mark("notify-preserved");
    await notifyHomeTrustPending(homeTrust, ctx);
    approvalGateSteps.mark("notify-trust");
    // With the layout as settings loaded it, before any window can save another.
    setupTerminalScrollback(ctx);
    approvalGateSteps.mark("terminal-scrollback");

    // Construct the approval gate before services bind effect permissions.
    approvalGate = await createApprovalGate(
      // Resolve the current conversation owner on delivery, listing and response.
      mainWindow === null ? null : approvalSurfaceResolver(undefined, () => host.desktop?.getAppWindows() ?? []),
      ctx.notificationService,
      (step, durationMs) => approvalGateSteps.record(step, durationMs),
    );
  } finally {
    approvalGateSteps.done();
  }
  ctx.approvalGate = approvalGate;
  recordBootPhase("approval-gate");
  const remoteA2AAgentActionApprover = buildSingleFlightAgentActionApprover(
    approvalGate,
    {
      onConcurrent: () =>
        logPermissionEvent("remote_approval_concurrent_denied", { sessionId: permissionLogId("a2a-remote") }, "warn"),
      onError: () =>
        logPermissionEvent("remote_approval_error_denied", { sessionId: permissionLogId("a2a-remote") }, "warn"),
    },
    { allowOnceOnly: true },
  );
  if (!remoteA2AAgentActionApprover)
    throw new Error("a2a-remote-approval-unavailable");
  const auditRemoteA2A = (code: string) =>
    logPermissionEvent("remote_agent_runtime_warning", { reasonCode: permissionLogReasonCode(code) }, "warn");
  // Read once, and handed to the runtime rather than re-read by it, so what
  // the status channel later compares against is exactly what this run used.
  const remoteA2ABootGates = snapshotA2ARemoteGates(settingsService);
  const remoteA2A = await setupRemoteA2A({
    ...deferredRemoteA2AFactories({
      gates: remoteA2ABootGates,
      runtime: {
        encryption: host.encryption,
        settings: settingsService,
        agentActionApprover: remoteA2AAgentActionApprover,
        projectRoot,
        audit: auditRemoteA2A,
      },
      controller: () => ({ config: settingsService.get("a2aRemote"), projectRoot }),
    }),
    audit: auditRemoteA2A,
    logError: (err, message) => log.error({ err }, message),
  });
  ctx.a2aRemoteRuntime = remoteA2A.runtime;
  ctx.remoteA2AActionController = remoteA2A.controller;
  ctx.remoteA2AStartFailureReason = remoteA2A.startFailureReason;
  ctx.remoteA2ABootGates = remoteA2ABootGates;
  recordBootPhase("remote-services");

  // §4.2 Step 3 + 5: PluginRuntime + per-plugin HostApi factory.
  // Sweep orphan uninstall tombstones from prior session FIRST (before
  // initPluginRuntime touches pluginsRoot for discovery). The Windows
  // uninstall path leaves tombstones under `<pluginsRoot>/+tombstones+/`
  // when SQLite WAL/SHM handles weren't released in time; this is the only
  // moment where the previous worker process is guaranteed gone.
  //
  // pluginsRoot resolution MUST go through `resolvePluginPaths()` (which
  // honors the `AVE_HOME` env override via `aveHome()`) — `homedir()`
  // alone would silently sweep `~/.ave/plugins` even in e2e fixtures
  // pointing at a per-test temp dir, masking real bugs.
  // Fire-and-forget — sweep failure must not block boot.
  const sweeperPluginPaths = resolvePluginPaths();
  // Recover crash-interrupted replacement rows before runtime discovery. A
  // pending row is visible to bundle planners but hidden from runtime loading;
  // recovery clears it only after exact prior bytes + receipt are proven or
  // restored from its durable backup metadata.
  await preparePluginRegistryForBoot(sweeperPluginPaths)
    .then(({ recovered, unresolved, removals, pendingRecoverySkipped }) => {
      if (
        removals.restored.length > 0 ||
        removals.cleaned.length > 0 ||
        removals.unresolved.length > 0
      ) {
        log.info(
          "boot: plugin-removal-recovery restored=%d cleaned=%d unresolved=%d",
          removals.restored.length,
          removals.cleaned.length,
          removals.unresolved.length,
        );
        logPermissionEvent("plugin_removal_recovery", { sessionId: permissionLogId("boot") });
      }
      if (pendingRecoverySkipped) {
        log.warn(
          "boot: pending plugin recovery skipped because removal recovery is unresolved",
        );
      }
      if (recovered.length > 0 || unresolved.length > 0) {
        log.info(
          "boot: plugin-update-recovery recovered=%d unresolved=%d",
          recovered.length,
          unresolved.length,
        );
      }
      if (unresolved.length > 0) {
        logPermissionEvent("plugin_update_recovery_unresolved", { sessionId: permissionLogId("boot") }, "warn");
      }
    })
    .catch((err) => {
      log.warn(
        "boot: plugin migration/recovery failed (pending rows remain hidden): %s",
        (err as Error).message,
      );
      logPermissionEvent("plugin_migration_recovery_failed", { sessionId: permissionLogId("boot") }, "warn");
    });
  // Agent plugins' data directories are tombstoned the same way at runtime.
  await sweepAgentPluginData(join(aveHome(), "packages", "ledger.json"), () => settingsService.getSavedMarketplaceContentSelection())
    .catch((err) => log.warn("boot: agent-plugin data tombstone sweep failed (non-fatal): %s", (err as Error).message));
  // Before the tombstone sweep, which deletes the stages this one may only rename.
  // MCP server packages hold only `server/`, so their stages are never renamed and need no tombstone sweep.
  const stageRemovals: (() => Promise<void>)[] = [];
  for (const installRoot of [sweeperPluginPaths.pluginsRoot, join(aveHome(), "mcp")]) {
    await sweepLeftoverStageDirs(installRoot, isHostInstanceLockHeld)
      .then((startRemoval) => stageRemovals.push(startRemoval))
      .catch((err) => log.warn("boot: leftover install stage sweep failed (non-fatal): %s", (err as Error).message));
  }
  // Awaited, not fired and forgotten: tombstones are deleted only before any
  // confined process can run, and plugin start (below) begins that phase
  // (lib/confined-process-phase.ts).
  await sweepOrphanUninstallDirs(sweeperPluginPaths.pluginsRoot, {
    auditFailures: (_failures) => {
      // Surface persistent rm failures (typically antivirus / corp endpoint
      // protection holding handles past process death) into the audit log
      // so operators see them beyond the info-level summary line.
      logPermissionEvent("plugin_tombstone_sweep_failed", { sessionId: permissionLogId("boot") }, "warn");
    },
  })
    .then(({ swept, failed }) => {
      if (swept.length > 0 || failed.length > 0) {
        log.info(
          "boot: orphan-uninstall-sweeper swept=%d failed=%d",
          swept.length,
          failed.length,
        );
      }
    })
    .catch((err) => {
      log.warn(
        "boot: orphan-uninstall-sweeper crashed (non-fatal): %s",
        (err as Error).message,
      );
    });
  // Entries a runtime socket carry discarded wait in each live root's
  // host-only discard directory for this sweep, for the same reason.
  await sweepPluginSocketDiscardDirs(sweeperPluginPaths.pluginsRoot)
    .then((emptied) => {
      if (emptied.length > 0) log.info("boot: plugin socket discard sweep emptied=%d", emptied.length);
    })
    .catch((err) => {
      log.warn("boot: plugin socket discard sweep failed (non-fatal): %s", (err as Error).message);
    });
  // Plugins' HostApi storage moved out of `data/` into the host-only
  // `storage/` beside it. A root whose state predates that gets its storage
  // view copied over once, here, before any confined process can run.
  await migratePluginHostStorage(sweeperPluginPaths.pluginsRoot)
    .then(({ migrated, skipped, failed }) => {
      if (migrated.length > 0 || skipped.length > 0) {
        log.info("boot: plugin host storage migration migrated=%d skipped=%d", migrated.length, skipped.length);
      }
      if (failed.length > 0 || skipped.length > 0) {
        logPermissionEvent("plugin_host_storage_cleanup", { sessionId: permissionLogId("boot") });
      }
    })
    .catch((err) => {
      log.warn("boot: plugin host storage migration failed (retried next boot): %s", (err as Error).message);
    });

  // Issue #749 — boot-time purge of stale write-file diff sidecar dirs.
  // Dirs older than 7 days are deleted fire-and-forget. Mirrors the
  // orphan-uninstall-sweeper pattern: failures surface to audit log only.
  const DIFF_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  void purgeStaleSessionDiffDirs(DIFF_CACHE_MAX_AGE_MS)
    .then(({ swept, failed }) => {
      if (swept.length > 0 || failed.length > 0) {
        log.info(
          "boot: diff-cache-sweeper swept=%d failed=%d",
          swept.length,
          failed.length,
        );
      }
      if (failed.length > 0) {
        logPermissionEvent("diff_cache_sweep_failed", { sessionId: permissionLogId("boot") }, "warn");
      }
    })
    .catch((err) => {
      log.warn(
        "boot: diff-cache-sweeper crashed (non-fatal): %s",
        (err as Error).message,
      );
    });

  // Feed revocations from the marketplace snapshots on disk BEFORE
  // initPluginRuntime: the LOAD-boundary gate (`markRevoked`) runs inside
  // `pluginRuntime.startAll()`, and the installed-content reload the renderer
  // triggers after boot reads the same registry. Local files only; the
  // marketplace feeds it again after each sync.
  await feedRevocationsFromSnapshots({
    appVersion: getAveAppVersion(),
    home: aveHome(),
    pluginRegistryPath: resolvePluginPaths().registryPath,
    contentAuthority: settingsService,
    contentSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    hasRetainedContentOAuth: () => settingsService.hasStoredSecret(MCP_OAUTH_INDEX_KEY),
  });

  // PermissionManager is built BEFORE initPluginRuntime
  // so its per-plugin revoke signal can be wired into the resolveApiKey host
  // factory at plugin construction time. The reviewer + broadcast hookups
  // below still happen after pluginRuntime exists (they depend on the
  // mainWindow getter and the registered plugins).
  const permissionManager = await createPermissionManager();
  ctx.permissionManager = permissionManager;
  // Routines SOT must exist before project reconciliation so durable routine
  // scope pruning can succeed before the permission registry is narrowed.
  const hasTranscript = (sessionId: string) => memoryManager.sessions.hasSessionTranscript(sessionId);
  const routinesStore = new RoutinesStore(undefined, (sessionId) => memoryManager.sessions.wasSessionDeleted(sessionId), hasTranscript);
  await routinesStore.load().catch((err) => {
    log.warn(
      "boot: routines load failed (non-fatal): %s",
      (err as Error).message,
    );
  });
  ctx.routinesStore = routinesStore;
  memoryManager.sessions.setSessionDeletingHandler(async (sessionId, removeArtifacts, confirmedScheduleIds) => {
    try {
      await routinesStore.deleteChat(sessionId, removeArtifacts, () => hasTranscript(sessionId), confirmedScheduleIds);
    } finally {
      await routinesStore.pruneChatDeletionMarkers((referenced) => memoryManager.sessions.pruneSessionDeletionMarkers(referenced, sessionId));
    }
  }, (sessionId) => routinesStore.isChatDeletionPending(sessionId));
  await memoryManager.sessions.recoverArchiveTransfers();
  const deletionRecovery = startChatDeletionRecovery(routinesStore, memoryManager.sessions, host.desktop ? {
    reportFailure: async () => {
      await deliverNotice(ctx.notificationService, {
        kind: "system",
        title: t("schedulePanel.chatDeletionFailedTitle"),
        body: t("schedulePanel.chatDeletionFailed"),
        bypassFocusGate: true,
      });
    },
  } : undefined);
  void deletionRecovery.settled.catch((error) => log.warn("boot: deletion recovery failed: %s", String(error)));
  await deletionRecovery.ready;
  // Open every durable conversation namespace before reconciliation. The same
  // instances are wired into the live loops below, preserving root tombstones
  // against late writes in this process.
  const createSessionRepository = selectBootSessionRepositoryFactory(settingsService);
  const isolatedConversationMemoryManagers = createSessionRepository === undefined
    ? createIsolatedConversationMemoryManagers()
    : createIsolatedConversationMemoryManagers(createSessionRepository);
  ctx.backgroundUsage = {
    sideChat: isolatedConversationMemoryManagers.sideChatMemoryManager.sessions,
    subagent: isolatedConversationMemoryManagers.subAgentMemoryManager.sessions,
    calls: backgroundUsageLog,
  };
  registerShutdownHook("isolated-session-indexes", () => {
    isolatedConversationMemoryManagers.sideChatMemoryManager.sessions.closeSearchIndex();
    isolatedConversationMemoryManagers.subAgentMemoryManager.sessions.closeSearchIndex();
  });
  const workspaceSessionStores = [
    memoryManager,
    isolatedConversationMemoryManagers.sideChatMemoryManager,
    isolatedConversationMemoryManagers.subAgentMemoryManager,
  ];
  const workspaceSessions = workspaceSessionStores.map((manager) => manager.sessions);
  try {
    await isolatedConversationMemoryManagers.subAgentMemoryManager.sessions.recoverIsolatedChildren();
  } catch {
    log.warn("Restored helper metadata remains isolated until project cleanup succeeds");
  }
  if (process.platform === "darwin" || process.platform === "linux") {
    await recoverBackgroundShellTranscripts(workspaceSessions);
  }
  // Project roots are persisted permissions, so reconcile them before any
  // plugin receives a HostApi. Confirmed missing/non-directory roots are
  // removed and their path grants pruned; transient filesystem failures retain
  // the user's setting. Conversation JSONL is preserved while stale project
  // metadata is detached before the interactive loop is created.
  const rootReconciliation = await reconcileWorkspaceRoots({
    source: "boot",
    permissionManager,
    onInactive: async (intent) => {
      const { forgetRemovedWorkspaceReceipts } = await import("./marketplace/content/local-content.js");
      await forgetRemovedWorkspaceReceipts(intent);
    },
    beforeRemove: async (runtimeRoot, context) => {
      const pruneOptions = { preserveRoots: context.preserveRoots };
      const errors: unknown[] = [];
      let prunedGrants = 0;
      try {
        await routinesStore.revokeWorkspaceRoot(runtimeRoot, pruneOptions);
      } catch (error: unknown) {
        errors.push(error);
      }
      try {
        const pruned = await permissionManager.prunePathGrantsUnderRoot(
          runtimeRoot,
          pruneOptions,
        );
        prunedGrants = pruned.length;
      } catch (error: unknown) {
        errors.push(error);
      }
      if (errors.length > 0) {
        throw Object.assign(
          new AggregateError(
            errors,
            "workspace-root-durable-scope-cleanup-failed",
          ),
          { code: "WORKSPACE_ROOT_DURABLE_SCOPE_CLEANUP_FAILED" },
        );
      }
      return prunedGrants;
    },
    beforeComplete: async (runtimeRoot) => {
      await detachWorkspaceRootSessions(runtimeRoot, workspaceSessionStores.map((manager) => manager.sessions));
    },
  });

  recordBootPhase("plugin-state-and-permissions");
  const {
    pluginRuntime,
    deploymentGuard,
    lateBinding,
    pluginPaths,
    backgroundEffectApprovals,
    loopbackManager,
    setBundleLifecycleHandler,
    startPlugins,
  } = await initPluginRuntime({
    host,
    projectRoot,
    settingsService,
    memoryManager,
    toolRegistry,
    pythonPath,
    pythonRuntime,
    mainWindow,
    networkFetch: ctx.singleHopNetworkFetch,
    getMainWindow,
    approvalGate,
    // Wire PermissionManager so the per-plugin
    // resolveApiKey host implementation can abort outstanding bearers when
    // permission rules change.
    permissionManager,
    // Idempotency SOT for `hostApi.hasRoutineBySource` (constructed above).
    routinesStore,
    // Alerts channel for `hostApi.raiseAlert`, read lazily for the same reason:
    // setupAlerts() runs below this call, before plugins start.
    getAlertsService: () => ctx.alertsService,
    deferStart: true,
    // Lazily reads ctx: setupMarketplace() installs the closure AFTER this
    // call, but startPluginsOnce only fires at startPlugins() further below.
    refreshSandboxUnionDomains: () => ctx.refreshSandboxNetworkConfig(),
  });
  recordBootPhase("plugin-runtime");
  ctx.pluginRuntime = pluginRuntime;
  ctx.deploymentGuard = deploymentGuard;
  ctx.lateBinding = lateBinding;
  ctx.pluginPaths = pluginPaths;
  ctx.pluginLoopbackManager = loopbackManager;

  // Workflow system tools — services constructed up-front so the
  // tool registry can register them in one pass below. Late bindings
  // (subAgentRunner, askUserQuestionGate) hop through closures so the
  // ConversationLoop / MainWindow are available before the tool fires.
  // (routinesStore is constructed above — it must exist before initPluginRuntime.)
  const routinesScheduler = new RoutinesScheduler(routinesStore, async () => {
    const registry = await readPluginRegistry(pluginPaths.registryPath);
    return registry.plugins.map((entry) => pluginRuntime.resolvePluginId(entry.id));
  }, ctx.host.desktop?.powerMonitor);
  ctx.routinesScheduler = routinesScheduler;

  await setupWorkBoard(ctx);
  // In the background, and after the last boot step that lists the plugins folder: the board copy above.
  for (const startRemoval of stageRemovals) void startRemoval();
  await setupWorkflowStores(ctx, workspaceSessionStores);
  await setupMarketplace(ctx);
  // Before cleanup replay and plugin startup: uninstall events must reach the
  // alerts service, and declared kinds must register before their first raise.
  await setupAlerts(ctx);
  recordBootPhase("workspace-stores");
  // ONE cleanup service set for every boot entry point into
  // plugins/uninstall-lifecycle. It used to be hand-spelled per call site, and
  // `emitHostEvent` — optional on the dep interface, so its absence type-checks
  // — was passed by only one of them. Without it a completed cleanup emits no
  // `plugin.uninstalled`, and that event is what drops the stale registry-entry
  // cache (boot/steps/plugin-runtime.ts, "so a re-install does not inherit the
  // previous Tier-3 bypass or manifest SHA decision"). The subscriber is
  // registered by initPluginRuntime above, so it is live for the use below.
  const pluginStateCleanupDeps = {
    pluginRuntime,
    settingsService,
    pluginPaths,
    pluginWindows: host.desktop?.pluginWindows,
    listPluginAuthPartitionsService: getTrackedPluginAuthPartitions,
    forgetPluginAuthPartitionsService: forgetTrackedPluginAuthPartitions,
    drainPluginInstallLockOperationsService: drainPluginInstallLockOperations,
    emitHostEvent,
    log,
  };
  const unresolvedUninstallCleanups =
    await recoverPendingPluginUninstallCleanups({
      pluginMarketplace: ctx.pluginMarketplace,
      ...pluginStateCleanupDeps,
      retirement: createPluginRetirementPort({
        settings: settingsService,
        marketplace: ctx.pluginMarketplace,
        wildcard: () => pluginRuntime.getWildcardConfigOverride(),
        appVersion: getAveAppVersion,
      }),
    });
  if (unresolvedUninstallCleanups.length > 0) {
    logPermissionEvent("plugin_uninstall_cleanup_unresolved", { sessionId: permissionLogId("boot") }, "warn");
  }

  // §4.5.9: SystemPromptBuilder.
  // Skills use progressive disclosure: lightweight index every turn; a body
  // enters the context only as an explicit skill_load tool_result.
  // MCP-app `ui/update-model-context` slots. Constructed HERE because it has exactly two
  // consumers and they must share one instance: the builder below READS it at turn build,
  // and the gated `mcp.uiModelContext` IPC (via AppServices) WRITES it. There is no third
  // path — in particular none into the conversation loop, which is why an app's context
  // update can never start a turn.
  const mcpAppModelContext = new McpAppModelContextStore();
  ctx.mcpAppModelContext = mcpAppModelContext;

  const systemPromptBuilder = createSystemPromptBuilder({
    memoryManager,
    memoryUsageLog,
    toolRegistry,
    pluginRuntime,
    getAvailableSkills: (workspace) => ctx.skillStore.listCatalogSync(workspace),
    getAppModelContext: (sessionId) =>
      mcpAppModelContext.buildSection(sessionId),
    mcpServerGuidanceProvider: () =>
      ctx.mcpManager
        .listServers()
        .flatMap((server) =>
          server.status === "connected" &&
          typeof server.instructions === "string" &&
          server.instructions.trim().length > 0
            ? [{ serverId: server.id, instructions: server.instructions }]
            : [],
        ),
  });
  ctx.systemPromptBuilder = systemPromptBuilder;

  // Subscription-authenticated reviewers run before conversation wiring, so
  // construct the one main-owned provider factory here and share it with both
  // the reviewer and all conversation-loop variants below.
  // Claude Code publisher verification on Linux fetches Anthropic's signed release metadata through the host network stack (OS proxy and trust store)
  // behind its own request allowlist. Configured before the subscription service is first created.
  configureClaudeCodeReleaseFetch(host.networkFetch);
  // Every subscription runtime starts on the route the host resolves for its provider.
  configureSubscriptionProxy(host.resolveProviderRoutes);
  // ChatGPT plan usage keeps its account record in the encrypted secret store and sends every request through the
  // host network stack behind its own egress allowlist. Configured before the subscription service is first created.
  configureChatGptPlanRuntime({
    secrets: settingsService,
    networkFetch: host.networkFetch,
    onEvent: (_event) => {
      try {
        logPermissionEvent("subscription_runtime", { sessionId: permissionLogId("subscription-runtime"), provider: permissionLogId("chatgpt-plan") });
      } catch {
        // Auditing never changes a session outcome.
      }
    },
  });
  const subscriptionBindings = createSubscriptionChatLoopBindings();
  ctx.subscriptionProviderFactory = subscriptionBindings.subscriptionProviderFactory;
  ctx.isSubscriptionConnected = subscriptionBindings.isSubscriptionConnected;

  // Permission policy P4 — reviewer agent + PermissionManager broadcast wiring.
  await wireReviewerAndPermissions(ctx);

  // Permission policy P4 — Layer 6 plugin tool execution surface + delegate.
  await setupPluginToolExecutor(ctx);

  // Execution-state recovery publishes rationale authority when ready. Conversation
  // wiring and boot readiness continue while secure storage is still pending.
  ctx.rationaleHostWiring = wireRationaleHost(ctx);
  registerBootRationaleHostStop(() => ctx.rationaleHostWiring.stop());

  // §4.5 + §7: routine engine, ConversationLoop, late bindings, SubAgentRunner,
  // WorkBoardEngine/reporter, and manifest-driven plugin IPC bridges.
  await wireConversation(
    ctx,
    [
      ...new Set([
        ...rootReconciliation.removed.map((removed) => removed.runtimePath),
        ...(rootReconciliation.inactiveRoots ?? []),
      ]),
    ],
    isolatedConversationMemoryManagers,
    headless ? "unavailable" : "interactive",
  );

  // §7: RoutinesScheduler v2 execution-branch wiring.
  await wireRoutinesScheduler(ctx);
  // Work approvals re-list when any source store writes.
  wireWorkApprovalsChanged(ctx);

  // §691: OS-level tool sandbox — decided exactly once here at boot, BEFORE
  // setupMcp() and startPlugins(). setupMcp() connects the configured stdio
  // MCP servers, and an out-of-process plugin's factory spawns its confined
  // child inside startAll(); both decide whether to wrap from the gate's
  // boot-frozen request and active runtime, which read as "not requested"
  // until this step runs, so a spawn before it would run unconfined. The
  // StdioTransport refuses to spawn while this boot's gate is undecided.
  // wrapWorkerCommand also refuses to build a spawn plan while the sandbox runtime is not
  // yet active. Every input (settings, AVE_HOME privacy and trust, approval
  // gate, permission manager, the marketplace allowlist builder) exists above.
  // The network union computed at init predates pluginRuntime.load(), so
  // startPluginsOnce refreshes it (same builder, safe global live-swap) after
  // load() and before startAll().
  recordBootPhase("conversation-wiring");
  await initSandboxGate(ctx, startupSignal, onSandboxCheckStarted, launch === "headless" ? loadTurnModules : undefined, macIsolationProofs);
  recordBootPhase("sandbox-gate");
  if (process.platform === "win32") {
    // Started together so the stores share one evidence refresh. Boot does not wait for the native answer: searches queue behind it.
    void Promise.all(workspaceSessionStores.map((manager) => verifySessionSearchIndex(manager)));
  }

  // §9.5: MCP servers + signed marketplace artifact stores.
  await setupMcp(ctx, registerBootMcpDisconnect);
  recordBootPhase("mcp");

  // Skills, Hook runtime, and external MCP manager now all exist. Bind the
  // lifecycle callback and replay boot-loaded plugins because initial startAll
  // intentionally does not emit onEnable.
  const pluginBundleLifecycle = new PluginBundleLifecycle({
    pluginRuntime,
    receiptCacheRoot: pluginPaths.cacheRoot,
    skillStore: ctx.skillStore,
    skillOverlay: ctx.skillOverlay,
    personaPromptStore: ctx.personaPromptStore,
    onContributionsUpdated: () => {
      for (const win of host.desktop?.getAppWindows() ?? [getMainWindow()]) {
        if (win && !win.isDestroyed()) win.webContents.send(CHANNELS.prompts.updated);
      }
    },
    hookManager: ctx.scriptHookManager,
    mcpManager: ctx.mcpManager,
    loopbackManager: ctx.pluginLoopbackManager,
    revokeOperationGeneration: ctx.revokePluginOperationGeneration,
  });
  ctx.pluginBundleLifecycle = pluginBundleLifecycle;
  ctx.pluginBackgroundEffects = backgroundEffectApprovals;
  pluginRuntime.setGenerationAccess(pluginBundleLifecycle);
  ctx.mcpManager.setPluginGenerationAccess(pluginBundleLifecycle);
  // App-plugin OAuth servers authenticate and reconnect through their generation; the
  // registry names every installed plugin, enabled or not. A missing, unreadable or
  // mid-replacement registry cannot vouch for that, so no stored sign-in is pruned then.
  ctx.mcpManager.registerBundledCredentialSource("plugin", pluginBundleLifecycle.bundledMcpCredentialSource(
    () => vouchedInstalledPluginIds(pluginPaths.registryPath),
  ));
  ctx.scriptHookManager.setPluginGenerationAccess(pluginBundleLifecycle);
  setBundleLifecycleHandler?.(pluginBundleLifecycle);
  await pluginBundleLifecycle.recoverRetirements();

  startupSignal?.throwIfAborted();
  await startPlugins();
  recordBootPhase("plugin-start");

  log.info(
    "boot: ready (%d tools, %d plugins, %d mcp)",
    toolRegistry.size,
    pluginRuntime.listPluginIds().length,
    ctx.mcpManager.listServers().filter((s) => s.status === "connected").length,
  );
  // A stale-inheritance scan stopped at its boot time limit finishes once boot is done, off its path, and feeds the content review.
  void finishAveHomeInheritanceScan().catch((error: unknown) => log.warn(`boot: the Ave folder inheritance scan failed: ${String(error)}`));

  // Watcher telemetry consumer — plugin-emitted watcher poll events are
  // appended to ~/.ave/logs/watcher-poll.jsonl. This is the pre-metrics
  // pipeline raw source for cold-seed latency / payload distribution tuning.
  const watcherTelemetryLogPath = resolve(
    aveHome(),
    "logs",
    "watcher-poll.jsonl",
  );
  const watcherTelemetryCollector = startWatcherTelemetryCollector({
    filePath: watcherTelemetryLogPath,
    subscribe: (type, handler) => onEvent(type, handler),
    log: (msg, meta) => log.warn({ meta }, msg),
  });
  registerShutdownHook("watcher-telemetry", () => watcherTelemetryCollector.stop());

  // Issue #749 — clean up CURRENT session's diff-cache dir on quit.
  // NOTE: only clears the CURRENT session's diff-cache dir. Diff caches from
  // sessions touched earlier in this process lifetime persist on disk until
  // the 7-day boot-time purge. Acceptable trade-off because:
  //   (a) cache content is owner-only (0o600),
  //   (b) boot purge backstop exists,
  //   (c) tracking all touched-session-ids would add lifecycle complexity.
  // Fire-and-forget: quit must not block on I/O.
  registerShutdownHook("diff-cache", () => {
    const sid = ctx.conversationLoop.getSessionId();
    if (sid)
      void clearSessionDiffCache(sid).catch((err: unknown) => {
        log.warn(
          "before-quit: diff-cache clear failed: %s",
          (err as Error).message,
        );
      });
  });

  // Starred store.
  const starredStore = new StarredStore();

  ctx.starredStore = starredStore;

  // §4.2 Step 8: Post-boot — release prep (telemetry/crash/updater) + plugin update-check.
  const serviceClient = createServiceClient(ctx.singleHopNetworkFetch);
  const { telemetry, pluginTelemetry, autoUpdaterStop } = wireReleasePrep({
    mainWindow,
    settingsService,
    networkFetch: ctx.singleHopNetworkFetch,
    tracing: ctx.tracing,
    serviceClient,
    discretionaryEgress: !headless,
  }, host);
  // The announcement poller exists to push a banner at a renderer. A headless
  // run has neither the renderer nor the lifetime, so it does not schedule it.
  // The marketplace's sync and update notices start with the window (main.ts).
  if (!headless) {
    whenSettingsRead(() => wireAnnouncementCheck({
      getMainWindow,
      settingsService,
      listAnnouncements: () => serviceClient.announcements(),
    }));
    // Daily at most, on by default (design model-capability-catalog.md §7);
    // it writes the cache only, and the next launch reads it. A headless run
    // resolves against the cache or its AVE_MODEL_CATALOG pin and fetches nothing.
    whenSettingsRead(() => wireModelCatalogRefresh({ settingsService, fetchImpl: ctx.singleHopNetworkFetch }));
  }
  ctx.telemetry = telemetry;
  ctx.pluginTelemetry = pluginTelemetry;
  ctx.autoUpdaterStop = autoUpdaterStop;

  assertBootContextReady(ctx);
  startupSignal?.throwIfAborted();
  return assembleAppServices(ctx, () => recoverBackgroundShellTranscripts(workspaceSessions, undefined, { onlyVerifiedExits: true }));
}
