import type { MainWindow } from "../main/main-window-host.js";
import { configureMarketplaceProxyResolver } from "../marketplace/net/host-network-gate.js";
import type { BootHost } from "./host-runtime.js";
import { SessionRepository } from "../memory/session-repository.js";
import { sessionCore } from "../main/session-runtime.js";
import { isAveHomeConfigurationOwner, sessionTurnOwner } from "../shared/ave-home-configuration-access.js";
/** Create core services before loading plugins. */

import type { SettingsService } from "../data/settings-store.js";
import { unreadSettingsPath } from "../data/settings-read-state.js";
import { openSettings } from "./open-settings.js";
import { initPiiRedactionPolicy } from "../audit/dlp-filter.js";
import { getIsPackaged } from "./dev-flags.js";
import { installBootModelCatalog } from "../core/model-catalog/bundled.js";
import { DEFAULT_LOCALE, normalizeLocale, setLocale, tryLoadLocaleMessages,
} from "../i18n/index.js";
import { WindowsSessionRepository } from "../memory/session-repository-win32.js";
import { MemoryManager, type MemoryManagerOptions } from "../memory/memory-manager.js";
import { configureEnclosingRepository } from "../permissions/enclosing-repository-discovery.js";
import { configureSeatbeltLocalPorts } from "../permissions/seatbelt-local-ports.js";
import { sessionSearchIndexPolicySource } from "../permissions/windows-background-features.js";
import { registerShutdownHook } from "../main/app-shutdown.js";
import { MemoryCaptureService } from "../memory/memory-capture-service.js";
import { ManagedMemoryWriter } from "../memory/managed-memory-writer.js";
import { execTurnRequested } from "../main/exec-mode.js";
import { ToolRegistry } from "../tools/registry.js";
import { createFileTools } from "../tools/file-tools.js";
import { createStageReportFailureTool } from "../tools/stage-report-failure.js";
import { createReadToolResultChunkTool } from "../tools/tool-result-chunk.js";
import { createMemoryWriteTool } from "../tools/memory-write.js";
import { createMemoryRecallTools } from "../tools/memory-recall.js";
import { MemoryUsageLog } from "../memory/memory-usage-log.js";
import { MemorySaveNotices } from "../memory/memory-save-notices.js";
import { CHANNELS } from "../contract/app-contract.js";
import { getMainWindows } from "../main/app-state.js";
import {
  BashTool,
  PowerShellTool,
  createBashOutputTool,
  createBashKillTool,
} from "../tools/shell-tools.js";
import { BashAstValidator } from "../main/bash-ast-validator.js";
import { PythonRuntimeBootstrapper } from "../main/python-runtime.js";
import { createCompactLogger, createLogger, initFileLogSink } from "../lib/logger.js";
import { finishPreBootTiming } from "../main/pre-boot-timing.js";
import { setBackgroundUsageRecorder } from "../engine/background-usage.js";
import { BackgroundUsageLog } from "../engine/background-usage-log.js";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import { LOG_RETENTION_DAYS, LOG_MAX_BYTES, reprunePersistedRetention,
} from "../lib/log-file-sink.js";
import { aveHome } from "../shared/ave-home.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { join } from "node:path";
const log = createLogger("ave");

/** Packaged runs keep a file sink regardless of development flags; AVE_LOG_FILE=1 enables local diagnosis. */
function shouldEnableFileLogSink(): boolean {
  return process.env.AVE_LOG_FILE === "1" || process.env.NODE_ENV === "production" || getIsPackaged();
}

export interface CoreServices {
  pythonPath: string | undefined;
  pythonRuntime: PythonRuntimeBootstrapper;
  bashAstValidator: BashAstValidator;
  settingsService: SettingsService;
  memoryManager: MemoryManager;
  /** Id-only record of injected/searched/read memories for the main store. */
  memoryUsageLog: MemoryUsageLog;
  /** Token counts of the model calls Ave makes outside conversation turns. */
  backgroundUsageLog: BackgroundUsageLog;
  memoryCaptureService: MemoryCaptureService;
  /** Live save notices and the in-process undo records behind them. */
  memorySaveNotices: MemorySaveNotices;
  toolRegistry: ToolRegistry;
}

/** Install the live PII-policy reader during service boot so headless runs redact before IPC exists. */
export function applyBootPiiRedactionPolicy(
  settingsService: Pick<SettingsService, "get">,
): void {
  initPiiRedactionPolicy(
    () => settingsService.get("privacy")?.piiRedactEnabled === true,
  );
}

export async function applyBootLocale(
  settingsService: Pick<SettingsService, "get">,
): Promise<void> {
  // Headless prompts use the default catalog so the request determines response language.
  if (execTurnRequested(process.argv)) {
    setLocale(DEFAULT_LOCALE);
    return;
  }
  const bootLocale = normalizeLocale(settingsService.get("appearance").language,
  );
  const loaded = await tryLoadLocaleMessages(bootLocale);
  setLocale(loaded ? bootLocale : DEFAULT_LOCALE);
}

export async function bootstrapCoreServices(mainWindow: MainWindow | null, host: BootHost,
): Promise<CoreServices> {
  // Attach the sink before core boot logs; close it last so shutdown logs are captured.
  if (shouldEnableFileLogSink()) {
    const sink = initFileLogSink({
      retentionDays: LOG_RETENTION_DAYS,
      maxBytes: LOG_MAX_BYTES,
    });
    if (sink) {
      log.info({ file: sink.currentFile }, "boot: production log file sink attached",
      );
    }
  }

  // The measurements end at boot entry. Flush here so file diagnostics also retain them.
  for (const timing of finishPreBootTiming()) {
    createCompactLogger("ave").info(timing, "boot: pre-boot timing");
  }

  // Install the catalog before model resolution; synchronous readers throw if boot order is wrong.
  await installBootModelCatalog();

  // Plugin runtime dependencies download through the marketplace gate on the same proxy route as host requests.
  configureMarketplaceProxyResolver(host.resolveProxy);
  // Runtime assets and plugin dependencies are prepared lazily by plugins.
  const pythonRuntime = new PythonRuntimeBootstrapper({
    // The unsandboxed runtime downloader needs the same configured proxy route as host requests.
    ...(host.resolveProxy ? { resolveOsProxy: host.resolveProxy } : {}),
  });
  let pythonPath: string | undefined;
  void mainWindow;

  const bashAstValidator = new BashAstValidator({ mode: "deny" });


  // Seed fresh installs from supported OS language preferences; query only after app readiness.
  const settingsService = await openSettings({
    userDataPath: host.userDataPath,
    sealLegacyMarketplace: true,
    systemLocale: host.systemLocale,
    secretPolicy: host.isPackaged ? "packaged" : "development",
    encryption: host.encryption,
    appVersion: getAveAppVersion(),
  });
  if (isAveHomeConfigurationOwner()) {
    await settingsService.migrateSecrets();

    await settingsService.deleteRetiredLlmVendorApiKeys();
  }
  // Before the first request this host makes for the person.
  await host.followProxySetting(settingsService);
  applyBootPiiRedactionPolicy(settingsService);

  // Apply persisted UI locale before native surfaces are created.
  await applyBootLocale(settingsService);

  // Reapply retention after settings load; initial sink attachment uses the default window.
  try {
    reprunePersistedRetention(
      join(aveHome(), "logs"),
      settingsService.get("diagnostics").logRetentionDays,
    );
  } catch {
    /* non-fatal */
  }

  const createSessionRepository = selectBootSessionRepositoryFactory(settingsService);
  const memoryManager = createSessionRepository === undefined
    ? new MemoryManager()
    : new MemoryManager({ createSessionRepository });
  memoryManager.load();
  memoryManager.startPersistentContextWatcher();
  registerShutdownHook("memory-manager", () => {
    memoryManager.stopPersistentContextWatcher();
    memoryManager.sessions.closeSearchIndex();
  });
  log.info("boot: memory loaded from %s", memoryManager.getDir());
  // Windows verifies all stores together after the sandbox gate in boot.ts.
  if (process.platform !== "win32") await verifySessionSearchIndex(memoryManager);
  // Same aveDir as the main store: usage rows sit beside the memories they name.
  const memoryUsageLog = new MemoryUsageLog({ aveDir: memoryManager.getDir() });
  const backgroundUsageLog = new BackgroundUsageLog({
    dir: openFeatureNamespace("usage", undefined, { role: "ordinary" }).dir,
    settings: settingsService,
  });
  setBackgroundUsageRecorder((call) => backgroundUsageLog.record(call));
  const memorySaveNotices = new MemorySaveNotices(memoryManager);
  // Notices carry memory titles, so they go to host main windows only; each window's strip keeps its own conversation's.
  memorySaveNotices.setSink((event) => {
    for (const win of getMainWindows()) {
      if (!win.isDestroyed()) win.webContents.send(CHANNELS.memory.saveResult, event);
    }
  });
  // Every new memory (memory_write, capture, /remember, pre-compaction harvest) passes the memory manager's decision step.
  const memoryWriter = new ManagedMemoryWriter({ store: memoryManager });
  const memoryCaptureService = new MemoryCaptureService({
    memoryManager,
    memoryWriter,
    notices: memorySaveNotices,
    // Only main-store loops (primary and chat groups) receive this service; side chat and sub-agents do not.
    sessionStore: "main",
  });

  configureSeatbeltLocalPorts(() => settingsService.get("features")?.isolatedCommandLocalPorts === true);
  configureEnclosingRepository(() => unreadSettingsPath() === undefined && settingsService.get("features")?.includeEnclosingRepository !== false);
  const toolRegistry = new ToolRegistry();
  // Register shell tools with canonical permission metadata so approval and AST validation apply.
  toolRegistry.register(new BashTool());
  toolRegistry.register(new PowerShellTool());
  toolRegistry.register(createReadToolResultChunkTool());
  // Hidden and refusing here; an unattended stage gets its own bound, visible copy (see SubAgentRunner.buildChildDeps).
  toolRegistry.register(createStageReportFailureTool());
  for (const tool of createFileTools()) {
    toolRegistry.register(tool);
  }
  // Local memory saves retain explicit-deny, strict-mode, and staged-origin gates.
  toolRegistry.register(createMemoryWriteTool({ memoryManager, notices: memorySaveNotices, memoryWriter }));
  // memory_delete removes a visible memory by id, refuses on a tainted turn, and is not auto-approved.
  for (const tool of createMemoryRecallTools({ memoryManager, memoryUsageLog, notices: memorySaveNotices })) {
    toolRegistry.register(tool);
  }
  // Background-shell lookups must stay scoped to the caller’s session.
  toolRegistry.register(createBashOutputTool());
  toolRegistry.register(createBashKillTool());

  return {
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
  };
}

export function selectBootSessionRepositoryFactory(settingsService: Pick<SettingsService, "get">): MemoryManagerOptions["createSessionRepository"] {
  if (process.platform === "win32") {
    return aveDir => new WindowsSessionRepository({
      aveDir,
      ...sessionSearchIndexPolicySource(() => settingsService.get("features")?.sessionIndexingWithoutContainment),
    });
  }
  return sessionCore() ? aveDir => new SessionRepository({ aveDir, turnOwner: sessionTurnOwner }) : undefined;
}

export async function verifySessionSearchIndex(memoryManager: MemoryManager): Promise<void> {
  try {
    await memoryManager.sessions.verifyOrRebuildSearchIndex();
  } catch (error) {
    log.warn("boot: search index verify/rebuild failed: %s", (error as Error).message);
  }
}
