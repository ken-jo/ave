import { readFileSync } from "node:fs";
import Module from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { dialog } from "electron";
import { transformSync } from "esbuild";
import * as ts from "typescript/ast";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSourceTexts } from "../../../scripts/lib/ts7-ast.mjs";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { DesktopImportError, DesktopIpcLoadError, loadMainStartupDependencies, observeStartupImport } from "../startup-dependencies.js";
import { closeNativeDialogs, showNativeError } from "../desktop-approval-presentation.js";
import { getLocale, setLocale, t, tryLoadLocaleMessages } from "../../i18n/index.js";
import { _resetForTest } from "../../boot/dev-flags.js";
import { AveHomeConfigurationUntrustedError, WindowsSessionDirectoryError } from "../../shared/ave-home.js";
import { LlmProviderSettingsError } from "../../shared/custom-provider.js";
import { SessionCore, SessionCoreStartupError } from "../session-core.js";
import { showConfigurationBootError } from "../configuration-boot-error.js";
import { showProviderSettingsStartupError } from "../provider-settings-startup-error.js";
import { bootstrapErrorForLog } from "../bootstrap-error-log.js";
import { EXEC_FAILURE_EXIT_CODE, GUI_BOOT_FAILURE_EXIT_CODE } from "../exec-mode.js";

vi.mock("electron", () => ({ dialog: { showErrorBox: vi.fn() } }));
const stderr = vi.hoisted(() => {
  vi.resetModules();
  return vi.fn();
});
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), writeSync: stderr }));
const locale = getLocale();
afterEach(() => {
  vi.mocked(dialog.showErrorBox).mockClear();
  stderr.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetForTest();
  setLocale(locale);
});

/** The record of a failed koffi load, made by the code that opens the home helper. */
async function nativeCallsBlocked(): Promise<() => unknown> {
  vi.resetModules();
  const { lockWindowsExecutable, windowsNativeCallsError } = await import("../../../scripts/lib/windows-locked-executable.mjs");
  expect(windowsNativeCallsError()).toBeUndefined();
  const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
  const load = loader._load;
  vi.spyOn(loader, "_load").mockImplementation((request, ...rest) => {
    if (request === "koffi") throw Object.assign(new Error("The specified module could not be found."), { code: "ERR_DLOPEN_FAILED" });
    return load.call(Module, request, ...rest);
  });
  // koffi is asked for before anything of Windows itself, so the platform name is all another host needs.
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  expect(() => lockWindowsExecutable("C:\\Ave\\helper.exe")).toThrow("The specified module could not be found.");
  platform.mockRestore();
  return windowsNativeCallsError;
}

function bootstrapFailureHandler(options: { headless?: boolean; quitting?: boolean; cancelled?: boolean } = {}) {
  const source = readFileSync(join(import.meta.dirname, "..", "..", "main.ts"), "utf8");
  const syntax = parseSourceTexts(new Map([["main.ts", source]])).get("main.ts") as ts.SourceFile | undefined;
  if (!syntax) throw new Error("Boot entry could not be parsed");
  const callbacks: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "catch" && ts.isCallExpression(node.expression.expression)
      && ts.isIdentifier(node.expression.expression.expression) && node.expression.expression.expression.text === "main") {
      const callback = node.arguments[0];
      if (callback && ts.isArrowFunction(callback)) callbacks.push(callback.getText());
    }
    node.forEachChild(visit);
  };
  visit(syntax);
  expect(callbacks).toHaveLength(1);
  // Execute the entry's actual callback without starting the app; only its external effects are substituted.
  const script = transformSync(`(${callbacks[0]})`, {
    loader: "ts", format: "cjs", target: "es2022", supported: { "dynamic-import": false },
  }).code;
  const controller = new AbortController();
  if (options.cancelled) controller.abort();
  const quit = vi.fn();
  const showProviderError = vi.fn<typeof showProviderSettingsStartupError>(async () => false);
  const retireWindowsDesktopPathFacts = vi.fn();
  const context = {
    isAppQuitRequested: () => options.quitting ?? false,
    resourceStartupController: controller,
    bootLaunch: options.headless ? "headless" : "interactive",
    execRequest: options.headless ? {} : null,
    guiBootstrapFailed: false,
    process: { exitCode: undefined as number | undefined },
    GUI_BOOT_FAILURE_EXIT_CODE,
    EXEC_FAILURE_EXIT_CODE,
    log: { error: vi.fn() },
    bootstrapErrorForLog: (error: unknown) => error,
    showConfigurationBootError,
    DesktopImportError,
    DesktopIpcLoadError,
    showNativeError,
    t,
    retireWindowsDesktopPathFacts,
    windowsNativeCallsError: (): unknown => undefined,
    require: (path: string) => {
      expect(path).toBe("./main/provider-settings-startup-error.js");
      return { showProviderSettingsStartupError: showProviderError };
    },
    app: { quit, getPath: () => join(import.meta.dirname, "fixture-home"), getLocale: () => "en" },
  };
  const handle = runInNewContext(script, context) as (error: unknown) => Promise<void>;
  const main = syntax.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "main");
  if (!main) throw new Error("Missing startup function");
  return { handle, quit, showProviderError, context, controller, retireWindowsDesktopPathFacts, main: main.getText() };
}

const DESKTOP_BOOT = "./desktop-boot.js";
const DESKTOP_CONNECTIONS = "./main/desktop-connections.js";
const IPC_BRIDGE = "./ipc-bridge.js";

function startDesktopStartup({ recovery = false, pendingImport = IPC_BRIDGE, splash, preLockHomeUnavailable = false, hostReady, servicesReady, windowsNativeCallsError = () => undefined }: {
  recovery?: boolean;
  pendingImport?: typeof DESKTOP_BOOT | typeof DESKTOP_CONNECTIONS | typeof IPC_BRIDGE;
  splash?: Promise<void>;
  preLockHomeUnavailable?: boolean;
  hostReady?: Promise<void>;
  servicesReady?: Promise<void>;
  windowsNativeCallsError?: () => unknown;
} = {}) {
  const boot = bootstrapFailureHandler();
  const pending = deferred<Error | undefined>();
  const win = { isDestroyed: () => false };
  const registerIpcHandlers = vi.fn(() => ({ gitMarketplace: { startBackground: vi.fn() } }));
  const loadInitialMainInterface = vi.fn();
  const setRendererReloadReady = vi.fn();
  const startRoutinesScheduler = vi.fn();
  const services = {
    settingsService: { onChanged: vi.fn(), get: () => ({}), getAll: () => ({}) },
    memoryManager: { setMemoryEmbeddings: vi.fn(), startMemoryEmbeddingBackfill: vi.fn() },
    startRoutinesScheduler,
  };
  const core = { conversationSurfaceRuntime: {}, startLocalApi: vi.fn(), startTailnetSurface: vi.fn() };
  const resumeStoredConnection = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const connections = {
    startCore: vi.fn(() => core),
    loadTailnetObserverConfig: () => ({}), telegramConversationDigest: vi.fn(),
    createTelegramConnectionStore: () => ({ open: vi.fn() }), createNetworkOnlineSource: vi.fn(),
    createTelegramConnectionService: () => ({ dispose: vi.fn(), resumeStoredConnection }),
    createTailnetObserverConfigService: vi.fn(), localMemoryEmbeddings: vi.fn(),
    applySettingsPatchFromMain: vi.fn(), broadcastSettingsFromMain: vi.fn(),
    maybeStartRemoteA2AReceiverServer: vi.fn(),
    createTailnetSharing: vi.fn(() => ({ runtime: () => null, owner: () => null, failed: () => false, start: vi.fn(async () => true), end: vi.fn(), subscribe: vi.fn() })),
    createOwnComputers: vi.fn(async () => undefined), ngrokComputerHost: {}, createRemoteEnvironments: vi.fn(), createRemoteEnvironmentViews: vi.fn(),
    stopTelegramBridgeServer: vi.fn(), stopRemoteA2AReceiverServer: vi.fn(),
  };
  const bootstrap = vi.fn(async (...args: unknown[]) => {
    await hostReady;
    const preload = args[6];
    if (typeof preload === "function") preload();
    await servicesReady;
    return services;
  });
  const waitingForImport = vi.fn();
  const loadModule = vi.fn(async (path: string) => {
    if (path === pendingImport) {
      waitingForImport(path);
      const failure = await pending.promise;
      if (failure) throw failure;
    }
    if (path === DESKTOP_BOOT) return { bootstrap };
    if (path === DESKTOP_CONNECTIONS) return connections;
    if (path === IPC_BRIDGE) return { registerIpcHandlers };
    throw new Error(`Unexpected startup dependency ${path}`);
  });
  // Run the whole startup function so an earlier renderer handoff is observable.
  const script = transformSync(`(${boot.main.replaceAll("import(", "loadModule(")})()`, {
    loader: "ts", target: "es2022",
  }).code;
  const context = Object.assign(boot.context, {
    join, loadModule, loadMainStartupDependencies, observeStartupImport, preLockHomeUnavailable, windowsNativeCallsError, pluginSmokeIds: null,
    projectRoot: import.meta.dirname, desktopResourcePath: vi.fn(), installSideBrowserPartitionPolicy: vi.fn(),
    resourceStartupPromise: null, configureNativeWindowCoordinator: vi.fn(), showOrCreateMainWindow: vi.fn(),
    openNewMainWindow: vi.fn(), onLocaleChange: vi.fn(), readStartupLaunchState: () => ({}),
    createWindow: () => win, getMainWindow: () => win, getAppWindows: () => [win], showStartupSplash: vi.fn(() => splash),
    updateSplashStatus: vi.fn(), logStartStep: vi.fn(), ensureCorporateCaInjected: vi.fn(), readPersistedCorpCaConfigSync: vi.fn(),
    configureWindowsQueryCore: vi.fn(), registerShutdownHook: vi.fn(), setServices: vi.fn(), configureAppZoom: vi.fn(), SPLASH_HANDOFF_STATUS_KEY: "",
    installTurnEventLoopTrace: vi.fn(), readDevelopmentEnvVar: vi.fn(), installSecuritySettingsGestureTracking: vi.fn(),
    desktopSecretEncryption: {}, refreshApplicationMenu: vi.fn(), ensureTray: vi.fn(),
    setRendererReloadReady, whenSettingsRead: vi.fn(), reconcileOsIntegrationOnBoot: vi.fn(), isPendingRendererReload: () => recovery,
    waitForMinimumBootstrapSplash: vi.fn(), activateWindowsDesktopPathFacts: vi.fn(), loadInitialMainInterface,
    getPendingAveUri: vi.fn(),
  });
  const startup = (runInNewContext(script, context) as Promise<void>).catch(boot.handle);
  return {
    ...boot, context, bootstrap, waitingForImport, connections, core, services, resumeStoredConnection,
    win, registerIpcHandlers, loadInitialMainInterface, startRoutinesScheduler, setRendererReloadReady,
    settle(failure?: Error) {
      pending.resolve(failure);
      return startup;
    },
  };
}

async function pendingDesktopStartup(options: Parameters<typeof startDesktopStartup>[0] = {}) {
  const boot = startDesktopStartup(options);
  const { context, registerIpcHandlers, setRendererReloadReady, startRoutinesScheduler, loadInitialMainInterface } = boot;
  await afterQueuedCallbacks();
  expect(context.log.error).not.toHaveBeenCalled();
  expect(boot.waitingForImport).toHaveBeenCalledExactlyOnceWith(options.pendingImport ?? IPC_BRIDGE);
  expect(registerIpcHandlers).not.toHaveBeenCalled();
  expect(setRendererReloadReady).not.toHaveBeenCalled();
  expect(startRoutinesScheduler).not.toHaveBeenCalled();
  expect(loadInitialMainInterface).not.toHaveBeenCalled();
  return boot;
}

describe("deferred desktop startup", () => {
  it("loads both desktop modules during bootstrap without starting connections or IPC", async () => {
    const hostReady = deferred<void>();
    const servicesReady = deferred<void>();
    const boot = startDesktopStartup({ hostReady: hostReady.promise, servicesReady: servicesReady.promise });
    await afterQueuedCallbacks();
    expect(boot.bootstrap).toHaveBeenCalledOnce();
    expect(boot.context.configureWindowsQueryCore).toHaveBeenCalledOnce();
    expect(boot.context.configureWindowsQueryCore).toHaveBeenCalledBefore(boot.bootstrap);
    expect(boot.context.loadModule.mock.calls).toEqual([[DESKTOP_BOOT]]);
    hostReady.resolve();
    await afterQueuedCallbacks();
    expect(boot.context.loadModule.mock.calls).toEqual([[DESKTOP_BOOT], [DESKTOP_CONNECTIONS], [IPC_BRIDGE]]);
    expect(boot.connections.startCore).not.toHaveBeenCalled();
    expect(boot.registerIpcHandlers).not.toHaveBeenCalled();
    const startup = boot.settle(new Error("early import failure"));
    await afterQueuedCallbacks();
    expect(boot.context.log.error).not.toHaveBeenCalled();
    servicesReady.resolve();
    await startup;
    expect(boot.context.setServices).toHaveBeenCalledBefore(boot.connections.startCore);
    expect(boot.registerIpcHandlers).not.toHaveBeenCalled();
    expect(boot.quit).toHaveBeenCalledOnce();
  });

  it("names the window, splash and module steps before each of them runs", async () => {
    const splash = deferred<void>();
    const boot = startDesktopStartup({ splash: splash.promise });
    const createWindow = vi.spyOn(boot.context, "createWindow");
    await afterQueuedCallbacks();
    expect(boot.context.logStartStep.mock.calls).toEqual([["browser download policy"], ["main window"], ["splash page"]]);
    expect(createWindow).toHaveBeenCalledOnce();
    expect(boot.context.loadModule).not.toHaveBeenCalled();
    splash.resolve();
    await afterQueuedCallbacks();
    expect(boot.context.logStartStep).toHaveBeenLastCalledWith("native modules");
    await boot.settle(new Error("end of the test"));
  });

  it.each(["quit", "unavailable home"])("stays on the splash during %s", async (reason) => {
    const splash = deferred<void>();
    const boot = startDesktopStartup({ splash: splash.promise, preLockHomeUnavailable: reason === "unavailable home" });
    await afterQueuedCallbacks();
    if (reason === "quit") {
      boot.context.isAppQuitRequested = () => true;
      boot.controller.abort();
    } else {
      expect(boot.context.loadModule).not.toHaveBeenCalled();
    }
    splash.resolve();
    await boot.settle();
    expect(boot.context.ensureCorporateCaInjected).not.toHaveBeenCalled();
    expect(boot.bootstrap).not.toHaveBeenCalled();
    expect(boot.context.log.error).not.toHaveBeenCalled();
    expect(boot.loadInitialMainInterface).not.toHaveBeenCalled();
  });

  it("names the missing component for a fresh home when koffi does not load", async () => {
    setLocale("en");
    const boot = startDesktopStartup({ preLockHomeUnavailable: true, windowsNativeCallsError: await nativeCallsBlocked() });
    boot.context.bootstrapErrorForLog = bootstrapErrorForLog;
    await boot.settle();
    expect(boot.context.log.error).toHaveBeenCalledExactlyOnceWith(
      { err: expect.objectContaining({ stack: expect.stringContaining("The specified module could not be found.") }) }, "bootstrap failed",
    );
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(t("be_main.ipcLoadErrorTitle"), t("be_main.ipcLoadErrorDetail"));
    expect(boot.context.updateSplashStatus).not.toHaveBeenCalled();
    expect(boot.context.loadModule).not.toHaveBeenCalled();
    expect(boot.quit).toHaveBeenCalledOnce();
    expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
  });

  it.each([false, true])("registers before opening the renderer (recovery: %s)", async (recovery) => {
    const boot = await pendingDesktopStartup({ recovery });
    await boot.settle();
    expect(boot.context.log.error).not.toHaveBeenCalled();
    expect(boot.registerIpcHandlers).toHaveBeenCalledOnce();
    const { stopTelegramBridgeServer, stopRemoteA2AReceiverServer } = boot.connections;
    expect(boot.connections.startCore).toHaveBeenCalledExactlyOnceWith(
      boot.services, expect.anything(), { stopTelegramBridgeServer, stopRemoteA2AReceiverServer },
    );
    expect(boot.connections.startCore).toHaveBeenCalledBefore(boot.core.startLocalApi);
    expect(boot.registerIpcHandlers).toHaveBeenCalledBefore(boot.core.startLocalApi);
    expect(boot.registerIpcHandlers).toHaveBeenCalledBefore(boot.startRoutinesScheduler);
    expect(boot.registerIpcHandlers).toHaveBeenCalledBefore(boot.setRendererReloadReady);
    expect(boot.registerIpcHandlers).toHaveBeenCalledBefore(boot.loadInitialMainInterface);
    expect(boot.loadInitialMainInterface).toHaveBeenCalledExactlyOnceWith(
      boot.win, recovery ? "bootstrap-recovery" : "bootstrap-complete",
    );
    expect(boot.quit).not.toHaveBeenCalled();
  });

  it("hands off the desktop before waiting on a stored connection", async () => {
    const boot = await pendingDesktopStartup();
    const remote = deferred<void>();
    boot.resumeStoredConnection.mockReturnValueOnce(remote.promise);
    const startup = boot.settle();
    await afterQueuedCallbacks();
    try {
      expect(boot.resumeStoredConnection).toHaveBeenCalledOnce();
      expect(boot.loadInitialMainInterface).toHaveBeenCalledBefore(boot.resumeStoredConnection);
      expect(boot.connections.maybeStartRemoteA2AReceiverServer).toHaveBeenCalledBefore(boot.resumeStoredConnection);
    } finally {
      remote.resolve();
      await startup;
    }
    expect(boot.quit).not.toHaveBeenCalled();
  });

  it("skips stored connection activation if quit arrives during renderer handoff", async () => {
    const boot = await pendingDesktopStartup();
    boot.loadInitialMainInterface.mockImplementation(() => {
      boot.context.isAppQuitRequested = () => true;
    });
    await boot.settle();
    expect(boot.resumeStoredConnection).not.toHaveBeenCalled();
  });

  it("offers own computers without Tailscale sharing, and hears of the quit before what they register", async () => {
    const { connections, context, settle } = await pendingDesktopStartup();
    await settle();
    expect(connections.createOwnComputers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authorizer: undefined, tunnelHost: connections.ngrokComputerHost }));
    const { calls, invocationCallOrder } = context.registerShutdownHook.mock;
    const hook = invocationCallOrder[calls.findIndex(([name]) => name === "own-computer-jobs")];
    expect(hook).toBeLessThan(connections.createOwnComputers.mock.invocationCallOrder[0] ?? 0);
  });

  it("stops desktop startup when quit arrives during listener startup", async () => {
    const boot = await pendingDesktopStartup();
    boot.core.startLocalApi.mockImplementation(() => {
      boot.context.isAppQuitRequested = () => true;
    });
    await boot.settle();
    expect(boot.core.startLocalApi).toHaveBeenCalledOnce();
    expect(boot.core.startTailnetSurface).not.toHaveBeenCalled();
    expect(boot.setRendererReloadReady).not.toHaveBeenCalled();
    expect(boot.loadInitialMainInterface).not.toHaveBeenCalled();
  });

  it.each([
    ["en", undefined, "Ave could not start", "Restart Ave"],
    ["ko", 0, "Ave를 시작할 수 없습니다", "Ave를 다시 시작"],
  ] as const)("shows a safe startup error in %s before quitting with a failure code", async (language, code, title, recovery) => {
    await tryLoadLocaleMessages(language);
    setLocale(language);
    const boot = await pendingDesktopStartup();
    boot.context.process.exitCode = code;
    await boot.settle(new Error("private import details"));
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(title, expect.stringContaining(recovery));
    expect(vi.mocked(dialog.showErrorBox).mock.calls.flat().join(" ")).not.toContain("private import details");
    expect(dialog.showErrorBox).toHaveBeenCalledBefore(boot.quit);
    expect(boot.showProviderError).not.toHaveBeenCalled();
    expect(boot.quit).toHaveBeenCalledOnce();
    expect(boot.context.guiBootstrapFailed).toBe(true);
    expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
    expect(boot.registerIpcHandlers).not.toHaveBeenCalled();
    expect(boot.loadInitialMainInterface).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports a boot import failure before quit (quit during certificate setup: %s)", async (quitDuringSetup) => {
    const certificates = deferred<void>();
    const boot = startDesktopStartup({ pendingImport: DESKTOP_BOOT });
    boot.context.ensureCorporateCaInjected.mockReturnValue(certificates.promise);
    await afterQueuedCallbacks();
    expect(boot.waitingForImport).toHaveBeenCalledExactlyOnceWith(DESKTOP_BOOT);
    const failure = new Error("boot module failed");
    const startup = boot.settle(failure);
    await afterQueuedCallbacks();
    expect(boot.context.log.error).not.toHaveBeenCalled();
    if (quitDuringSetup) {
      boot.context.isAppQuitRequested = () => true;
      boot.controller.abort();
    }
    certificates.resolve();
    await startup;
    expect(boot.bootstrap).not.toHaveBeenCalled();
    expect(boot.context.log.error).toHaveBeenCalledExactlyOnceWith({ err: failure }, "bootstrap failed");
    expect(boot.context.guiBootstrapFailed).toBe(true);
    expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
    expect(boot.quit).toHaveBeenCalledOnce();
  });

  describe.each([DESKTOP_BOOT, DESKTOP_CONNECTIONS, IPC_BRIDGE] as const)("quit during %s import", (pendingImport) => {
    it.each(["resolve", "reject"])("leaves shutdown in charge on late %s", async (outcome) => {
      const boot = await pendingDesktopStartup({ pendingImport });
      boot.context.isAppQuitRequested = () => true;
      await boot.settle(outcome === "reject" ? new Error("late load failure") : undefined);
      if (pendingImport === DESKTOP_BOOT) expect(boot.bootstrap).not.toHaveBeenCalled();
      expect(boot.connections.startCore).toHaveBeenCalledTimes(pendingImport === IPC_BRIDGE ? 1 : 0);
      expect(boot.core.startLocalApi).not.toHaveBeenCalled();
      expect(boot.core.startTailnetSurface).not.toHaveBeenCalled();
      expect(boot.connections.maybeStartRemoteA2AReceiverServer).not.toHaveBeenCalled();
      expect(boot.registerIpcHandlers).not.toHaveBeenCalled();
      expect(boot.setRendererReloadReady).not.toHaveBeenCalled();
      expect(boot.loadInitialMainInterface).not.toHaveBeenCalled();
      expect(boot.context.log.error).not.toHaveBeenCalled();
      expect(dialog.showErrorBox).not.toHaveBeenCalled();
      expect(boot.quit).not.toHaveBeenCalled();
      expect(boot.context.guiBootstrapFailed).toBe(false);
      expect(boot.context.process.exitCode).toBeUndefined();
    });
  });
});

describe("configuration boot refusal", () => {
  it("limits configuration migration to the shared host instance owner", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "boot.ts"), "utf8");
    expect(source).not.toContain("setAveHomeConfigurationOwner(");
    expect(source).toContain("const configurationDiagnostics = isAveHomeConfigurationOwner()");
    expect(source).toContain("? await migrateAveHomeConfigurationAtBoot(homePrivacy) : []");
    const lock = readFileSync(join(import.meta.dirname, "..", "host-instance-lock.ts"), "utf8");
    expect(lock).toContain('database.exec("BEGIN EXCLUSIVE")');
    // A surviving reader excludes another host but cannot grant write authority.
    expect(lock).toMatch(/setAveHomeConfigurationOwner\(\{\s*hasSingleInstanceLock: isHostInstanceLockHeld,/);
    expect(lock).toContain("hasProfileReader: () => runtime !== undefined && runtime === sessionCore()\n        && processLock?.open === true && processLock.inTransaction,");
    expect(lock).toContain("export function isHostInstanceLockHeld(): boolean {\n  return processLock?.open === true && processLock.inTransaction && (windowsQueryCore()?.ownsProfile ?? true);\n}");
    for (const entry of ["desktop-boot.ts", "headless-host.ts"]) {
      const caller = readFileSync(join(import.meta.dirname, "..", "..", entry), "utf8");
      expect(caller).toContain("await acquireHostInstanceLock()");
    }
  });
  it.each(["en", "ko"] as const)("reports a rejected core launch safely in %s and leaves the host unbound", async (lang) => {
    setLocale(lang === "ko" ? "en" : "ko");
    const launch = vi.fn(() => {
      throw Object.assign(new Error("ENOENT /private/owner/image --key=sample-key"), { code: "ENOENT" });
    });
    const core = new SessionCore(process.execPath, launch, 1000);
    const failed = await core.attachHostLock(() => true).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(SessionCoreStartupError);
    expect(launch).toHaveBeenCalledOnce();
    expect(core.ownsProfile).toBe(false);
    expect(String(failed)).toContain("Rebuild Ave");
    expect(JSON.stringify(bootstrapErrorForLog(failed))).not.toMatch(/ENOENT|private|sample-key/u);
    const before = getLocale();
    await showConfigurationBootError(failed, lang === "ko" ? "ko-KR" : "en-US");
    expect(getLocale()).toBe(before);
    setLocale(lang);
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(t("be_main.ipcLoadErrorTitle"),
      expect.stringContaining(lang === "ko" ? "세션 코어" : "session core"));
    await core.shutdown();
  });

  it("shows restart guidance for a private folder failure without disclosing the path", async () => {
    await showConfigurationBootError(new WindowsSessionDirectoryError("private path"), getLocale());
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(t("homePrivacy.contentPendingTitle"), t("homePrivacy.sessionFolderNotice"));
  });

  it("shows the path cause and recovery instructions in English", async () => {
    setLocale("en");
    const path = join(import.meta.dirname, "fixture-home", "config");
    await showConfigurationBootError(new AveHomeConfigurationUntrustedError(path, "Foreign child deletion rights"), getLocale());
    expect(dialog.showErrorBox).toHaveBeenCalledWith("Ave cannot trust its configuration", expect.stringContaining(path));
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("Foreign child deletion rights");
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("Remove other accounts' write and delete access");
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("restart Ave");
  });

  it("shows the path cause and recovery instructions in Korean", async () => {
    await tryLoadLocaleMessages("ko");
    setLocale("ko");
    const path = join(import.meta.dirname, "fixture-home", "config");
    await showConfigurationBootError(new AveHomeConfigurationUntrustedError(path, "Configuration marker content is invalid"), getLocale());
    expect(dialog.showErrorBox).toHaveBeenCalledWith("Ave 설정을 신뢰할 수 없습니다", expect.stringContaining(path));
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("Configuration marker content is invalid");
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("다른 계정의 쓰기 및 삭제 권한을 제거");
    expect(vi.mocked(dialog.showErrorBox).mock.calls[0]![1]).toContain("Ave를 다시 시작");
  });

  it("does not show a configuration dialog for unrelated boot failures", async () => {
    await showConfigurationBootError(new Error("Unrelated bootstrap failure"), getLocale());
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
  });

  it("surfaces the native error before the bootstrap catch quits", async () => {
    setLocale("en");
    const boot = bootstrapFailureHandler();
    const presentation = deferred<boolean>();
    boot.showProviderError.mockReturnValueOnce(presentation.promise);
    const error = new AveHomeConfigurationUntrustedError(join(import.meta.dirname, "fixture-home", "config"), "Foreign child deletion rights");
    const stopped = boot.handle(error);
    try {
      await vi.waitFor(() => expect(boot.showProviderError).toHaveBeenCalledOnce());
      expect(dialog.showErrorBox).toHaveBeenCalledOnce();
      expect(dialog.showErrorBox).toHaveBeenCalledWith("Ave cannot trust its configuration", expect.stringContaining(error.path));
      expect(boot.quit).not.toHaveBeenCalled();
      presentation.resolve(false);
      await stopped;
      expect(boot.quit).toHaveBeenCalledOnce();
      const quitOrder = boot.quit.mock.invocationCallOrder[0];
      if (quitOrder === undefined) throw new Error("Quit was not observed");
      expect(vi.mocked(dialog.showErrorBox).mock.invocationCallOrder[0]).toBeLessThan(quitOrder);
      expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
    } finally {
      presentation.resolve(false);
      await stopped;
    }
  });

  it("names the missing component for an existing home when koffi does not load", async () => {
    setLocale("en");
    const boot = bootstrapFailureHandler();
    boot.context.windowsNativeCallsError = await nativeCallsBlocked();
    const error = new AveHomeConfigurationUntrustedError(join(import.meta.dirname, "fixture-home", "config"), "Windows folder classifier could not be opened (ERR_DLOPEN_FAILED).");
    await boot.handle(error);
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(t("be_main.ipcLoadErrorTitle"), t("be_main.ipcLoadErrorDetail"));
    expect(boot.context.log.error).toHaveBeenCalledWith({ err: error }, "bootstrap failed");
    expect(boot.quit).toHaveBeenCalledOnce();
    expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
  });

  it("quits a headless configuration refusal without opening a dialog", async () => {
    const boot = bootstrapFailureHandler({ headless: true });
    await boot.handle(new AveHomeConfigurationUntrustedError(join(import.meta.dirname, "fixture-home", "config"), "Configuration marker content is invalid"));
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    expect(boot.showProviderError).not.toHaveBeenCalled();
    expect(boot.quit).toHaveBeenCalledOnce();
    expect(boot.retireWindowsDesktopPathFacts).toHaveBeenCalledOnce();
    expect(boot.context.process.exitCode).toBe(EXEC_FAILURE_EXIT_CODE);
  });

  it("writes the provider failure to stderr before quitting a background source run", async () => {
    const nativeErrorBox = dialog.showErrorBox;
    await closeNativeDialogs();
    const boot = bootstrapFailureHandler();
    boot.showProviderError.mockImplementation(showProviderSettingsStartupError);
    await boot.handle(new LlmProviderSettingsError("marketplace.installedProviderIds", "Invalid provider settings"));
    expect(nativeErrorBox).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(2, expect.stringMatching(/Unable to load provider settings[\s\S]*marketplace\.installedProviderIds/));
    expect(stderr).toHaveBeenCalledBefore(boot.quit);
    expect(boot.quit).toHaveBeenCalledOnce();
    expect(boot.context.process.exitCode).toBe(GUI_BOOT_FAILURE_EXIT_CODE);
    expect(boot.context.process.exitCode).not.toBe(0);
    dialog.showErrorBox = nativeErrorBox;
  });

  it("does not open a late failure dialog after quit was requested", async () => {
    const boot = bootstrapFailureHandler({ quitting: true });
    await boot.handle(new AveHomeConfigurationUntrustedError(join(import.meta.dirname, "fixture-home", "config"), "Configuration marker content is invalid"));
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    expect(boot.showProviderError).not.toHaveBeenCalled();
    expect(boot.quit).toHaveBeenCalledOnce();
  });

  it("leaves an intentional startup cancellation with the shutdown owner", async () => {
    const boot = bootstrapFailureHandler({ quitting: true, cancelled: true });
    await boot.handle(boot.controller.signal.reason);
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    expect(boot.showProviderError).not.toHaveBeenCalled();
    expect(boot.quit).not.toHaveBeenCalled();
    expect(boot.context.process.exitCode).toBeUndefined();
  });
});
