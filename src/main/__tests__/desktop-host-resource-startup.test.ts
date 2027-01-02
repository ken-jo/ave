import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { helperImage } from "../../__tests__/support/windows-helper-image.js";
import type { BootHost } from "../../boot/host-runtime.js";
import type { HostResources } from "../host-resources.js";
import { DesktopProxy } from "../../boot/desktop-proxy.js";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";

const io = vi.hoisted(() => ({
  accessHelper: vi.fn(),
  helperBytes: vi.fn(),
  lockHelper: vi.fn<(path: string) => { path: string; bytes: Buffer; identity(): string; releaseParents(): void; close(): void }>(),
  spawnHelper: vi.fn(),
  queryNative: vi.fn(() => "\\Device\\HarddiskVolume1"),
  lstat: vi.fn(),
  readlink: vi.fn(),
  realpath: vi.fn(),
  acquireHostInstanceLock: vi.fn(async () => {}),
  sharedBootstrap: vi.fn(),
  appendFile: vi.fn(),
  systemLanguages: vi.fn(() => ["en"]),
}));

vi.unmock("../../shared/windows-drive-locality.js");
vi.mock("../../shared/windows-paths/drive-mapping.js", () => ({ queryWindowsDriveMapping: io.queryNative }));
vi.mock("node:path", async (importOriginal) => {
  const { simulatedDrivePath } = await import("../../__tests__/support/simulated-win32-drive.js");
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...simulatedDrivePath(actual), sep: actual.win32.sep };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    appendFileSync: io.appendFile,
    accessSync: (file: Parameters<typeof fs.accessSync>[0], mode?: number) => (
      typeof file === "string" && file.endsWith("ave-path-kind.exe") ? io.accessHelper(file) : fs.accessSync(file, mode)
    ),
    readFileSync: (file: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) => (
      typeof file === "string" && file.endsWith("ave-path-kind.exe") ? io.helperBytes(file) : Reflect.apply(fs.readFileSync, fs, [file, options])
    ),
    lstatSync: io.lstat,
    readlinkSync: io.readlink,
    realpathSync: Object.assign(vi.fn(), { native: io.realpath }),
  };
});
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", async original => ({
  ...await original<typeof import("../../../scripts/lib/windows-locked-executable.mjs")>(),
  lockWindowsExecutable: io.lockHelper,
}));
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawnSync: io.spawnHelper }));
const notification = vi.hoisted(() => ({
  created: vi.fn(),
  isSupported: vi.fn(() => true),
  handleActivation: vi.fn(),
}));
vi.mock("electron", () => ({
  Notification: class {
    static isSupported = notification.isSupported;
    static handleActivation = notification.handleActivation;
    constructor() { notification.created(); }
    show() {}
    on() {}
  },
  app: {
    isPackaged: false,
    commandLine: { hasSwitch: () => false },
    getPath: () => "C:\\profile",
    getPreferredSystemLanguages: io.systemLanguages,
    on: vi.fn(),
  },
  powerMonitor: {},
  session: { fromPartition: vi.fn(), defaultSession: { setProxy: vi.fn(async () => undefined) } },
}));
vi.mock("../host-instance-lock.js", () => ({ acquireHostInstanceLock: io.acquireHostInstanceLock }));
vi.mock("../../boot.js", () => ({ bootstrap: io.sharedBootstrap }));
vi.mock("../main-window-host.js", () => ({ closeMainWindowDocuments: vi.fn() }));
vi.mock("../device-code-dialog.js", () => ({ createDeviceCodePresentation: vi.fn() }));
vi.mock("../desktop-secret-encryption.js", () => ({ desktopSecretEncryption: {} }));
vi.mock("../browser/browser-capture-desktop.js", () => ({ browserCapturePixelRatio: vi.fn() }));
vi.mock("../browser/browser-guest-owner.js", () => ({ browserGuestOwnerWindow: vi.fn() }));
vi.mock("../../boot/steps/desktop-network-fetch.js", () => ({ createDesktopNetworkFetch: () => ({}) }));
vi.mock("../../boot/steps/desktop-release.js", () => ({ prepareDesktopRelease: vi.fn() }));
vi.mock("../main-window.js", () => ({ getAppWindows: vi.fn() }));
vi.mock("../global-shortcuts.js", () => ({ unregisterAllGlobalShortcuts: vi.fn() }));
vi.mock("../auth-window-service.js", () => ({
  openAuthWindow: vi.fn(), clearAuthPartition: vi.fn(), openOAuthInAuthWindow: vi.fn(),
}));
vi.mock("../oauth-login.js", () => ({ installOAuthLoginOpener: () => vi.fn() }));
vi.mock("../link-window-service.js", () => ({ openLinkWindow: vi.fn() }));
vi.mock("../auth-partition-viewer-service.js", () => ({ openAuthPartitionViewer: vi.fn() }));
vi.mock("../audio-capture-surface.js", () => ({ ElectronAudioCaptureSurface: vi.fn() }));
vi.mock("../floating-dock-surface.js", () => ({ ElectronFloatingDockSurface: vi.fn(), hostDockThemeSource: {} }));
vi.mock("../host-api/pick-folders.js", () => ({ pickFoldersForPlugin: vi.fn() }));
vi.mock("../browser/browser-workspace-desktop.js", () => ({ getBrowserWorkspaceService: vi.fn() }));
vi.mock("../../boot/desktop-relaunch.js", () => ({ relaunchDesktopHost: vi.fn() }));
vi.mock("../../data/node-secret-encryption.js", () => ({ createNodeSecretEncryption: () => ({}) }));
vi.mock("../corp-ca-runtime.js", () => ({ ensureCorporateCaInjected: vi.fn(async () => {}) }));
vi.mock("../persisted-corp-ca.js", () => ({ readPersistedCorpCaConfigSync: () => undefined }));
vi.mock("../../data/settings-file-path.js", () => ({
  secretsFilePath: (userDataPath: string) => win32.join(userDataPath, "host-owned.json"),
}));

const PROJECT_ROOT = "C:\\project";
const PACKAGED_RESOURCES = "C:\\bundle\\resources";
const BUILT_HELPER = helperImage("fresh build output");
const BUILT_HELPER_SHA256 = windowsPeImageDigest(BUILT_HELPER);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  // Register after the native guard so the drive query can reach the mocked I/O.
  vi.doMock("../../shared/windows-native-host.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../shared/windows-native-host.js")>(),
    runWindowsNative: (operation: () => unknown) => operation(),
  }));
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: "win32" },
    resourcesPath: { value: PACKAGED_RESOURCES },
  }));
  io.accessHelper.mockReset();
  io.helperBytes.mockReturnValue(BUILT_HELPER);
  io.lockHelper.mockImplementation(path => ({ path, bytes: io.helperBytes(path), identity: () => path, releaseParents: vi.fn(), close: vi.fn() }));
  io.lstat.mockReturnValue({ isSymbolicLink: () => false });
  io.realpath.mockImplementation((path: string) => path);
  io.sharedBootstrap.mockImplementation(async (
    _root: string, _window: unknown, _getWindow: unknown, _launch: unknown, host: BootHost,
  ) => host);
});

afterEach(() => {
  vi.doUnmock("../../shared/windows-native-host.js");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("desktop host resource startup", () => {
  it("exposes only the session registration and the browser action port to callers", async () => {
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { registerMainWindow, resetMainWindowsForTests, setSessionContentsLookup } = await import("../app-state.js");
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      const contents = { id: 27, isDestroyed: () => false, on: vi.fn(), off: vi.fn(), once: vi.fn() };
      registerMainWindow({ id: 3, isDestroyed: () => false, webContents: contents } as never, "primary");
      setSessionContentsLookup((id) => id === "held" ? contents as never : null);
      expect(host.desktop?.findSessionSurface("held")).toEqual({ surfaceId: "3", generation: expect.any(Number) });
      expect(host.desktop?.findSessionSurface("other")).toBeNull();
      const actions = await host.desktop?.loadBrowserActions();
      expect(actions?.upload).toBeTypeOf("function");
      expect(actions).not.toHaveProperty("settle");
    } finally {
      resetMainWindowsForTests();
      await host.close();
    }
  });

  it.each(["focused", "primary closed"])("routes link, suggestion and alert to the live secondary when %s", async (state) => {
    const { app } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: true });
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { registerMainWindow, unregisterMainWindow, resetMainWindowsForTests } = await import("../app-state.js");
    const { openLinkWindow } = await import("../link-window-service.js");
    const { OVERLAY_V1 } = await import("../../shared/ipc-channels.js");
    const window = (id: number) => ({
      id, isDestroyed: () => false, webContents: { id, isDestroyed: () => false, send: vi.fn(), on: vi.fn(), once: vi.fn(), off: vi.fn() },
    });
    const primary = window(1);
    const secondary = window(2);
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      registerMainWindow(primary as never, "primary");
      registerMainWindow(secondary as never, "secondary");
      if (state === "primary closed") unregisterMainWindow(primary as never);
      const windows = host.desktop?.pluginWindows;
      if (!windows) throw new Error("Missing desktop host");
      const signal = new AbortController().signal;
      const url = "https://example.test";
      const results = await Promise.allSettled([
        windows.link({ url }, signal), windows.overlay({ id: "suggestion" }, signal), windows.alert({ card: { id: "alert" } }),
      ]);
      expect({
        results: results.map(result => result.status),
        parent: vi.mocked(openLinkWindow).mock.calls[0]?.[0],
        deliveries: secondary.webContents.send.mock.calls,
      }).toEqual({
        results: ["fulfilled", "fulfilled", "fulfilled"],
        parent: secondary,
        deliveries: [[OVERLAY_V1.show, { id: "suggestion" }], [OVERLAY_V1.show, { id: "alert" }]],
      });
      expect(primary.webContents.send).not.toHaveBeenCalled();
    } finally {
      resetMainWindowsForTests();
      await host.close();
    }
  });

  it.each([
    { start: "isolated", home: "C:\\Temp\\ave-copy", used: false },
    { start: "normal", home: undefined, used: true },
  ])("creates the OS notification presenter in a packaged $start start: $used", async ({ home, used }) => {
    vi.stubEnv("AVE_HOME", home);
    const { app } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: true });
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { NotificationService } = await import("../notification-service.js");
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      const { desktop } = host;
      if (!desktop) throw new Error("Missing desktop host");
      expect(await desktop.initializeNotificationPresenter()).toBe(used);
      const service = new NotificationService({
        ...desktop.notificationOptions, getMainWindow: () => null, isReady: () => true, isTestEnv: () => false, isAnyWindowFocused: () => false,
      });
      service.fire({ kind: "system", title: "title", body: "body" });
      const calls = used ? 1 : 0;
      expect(notification.isSupported).toHaveBeenCalledTimes(calls);
      expect(notification.handleActivation).toHaveBeenCalledTimes(calls);
      expect(notification.created).toHaveBeenCalledTimes(calls);
    } finally { await host.close(); }
  });

  it("routes retirement through the shared partition owner during unattended cleanup", async () => {
    const { app, session } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: true });
    const { turnExtensionPolicyContext, unattendedApprovalDenial } = await import("../../shared/turn-extension-policy.js");
    const { getAppWindows } = await import("../main-window.js");
    const { clearAuthPartition } = await import("../auth-window-service.js");
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const order: string[] = [];
    vi.mocked(getAppWindows).mockReturnValue([{
      isDestroyed: () => false, webContents: { send: () => order.push("broadcast") },
    } as unknown as ReturnType<typeof getAppWindows>[number]]);
    vi.mocked(session.fromPartition).mockReturnValue({
      clearStorageData: async () => { order.push("clear"); },
    } as unknown as Electron.Session);
    vi.mocked(clearAuthPartition).mockImplementation(async () => { order.push("reserve"); });
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      const { desktop } = host;
      if (!desktop) throw new Error("Missing desktop host");
      desktop.serverDisconnected("server");
      await turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true }, async () => {
        expect(unattendedApprovalDenial()).toBe("unattended-approval-denied");
        await desktop.pluginWindows.clear("partition", undefined, () => {});
      });
      expect(order).toEqual(["broadcast", "clear", "reserve"]);
      vi.mocked(clearAuthPartition).mockRejectedValueOnce(new Error("busy"));
      await expect(desktop.pluginWindows.clear("busy", undefined, () => {})).rejects.toThrow("busy");
    } finally { await host.close(); }
  });

  it("refuses an independently supplied checkout helper image before starting the unpackaged host", async () => {
    const { app } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: false });
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", BUILT_HELPER_SHA256);
    io.helperBytes.mockReturnValue(helperImage("independently supplied executable"));
    io.lstat.mockClear();

    const start = vi.fn(() => createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined)));
    const boot = async () => (await start()).close();
    await expect(boot()).rejects.toThrow(/Windows folder classifier/u);
    expect(io.spawnHelper).not.toHaveBeenCalled();
    expect(io.queryNative).not.toHaveBeenCalled();
    expect(io.lstat).not.toHaveBeenCalled();
  });

  it.each([false, true])("configures resources before early boot and host construction (packaged: %s)", async (isPackaged) => {
    if (!isPackaged) vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", BUILT_HELPER_SHA256);
    const { app } = await import("electron");
    const { desktopResourcePath } = await import("../desktop-resource-path.js");
    const { configureHostResources, getConfiguredHostResources } = await import("../host-resources.js");
    expect(getConfiguredHostResources()).toBeUndefined();
    Object.defineProperty(app, "isPackaged", { value: isPackaged });
    let resourcesAtEarlyBoot: HostResources | undefined;
    const runEarlyBootEnv = vi.fn(() => { resourcesAtEarlyBoot = getConfiguredHostResources(); });

    // Execute the entry's early statements without its app-wide startup side effects.
    const source = readFileSync(new URL("../../main.ts", import.meta.url), "utf8");
    const lastImport = '} from "./main/app-state.js";';
    const earlyBoot = "runEarlyBootEnv(launchCwd === null);";
    const start = source.indexOf(lastImport);
    const end = source.indexOf(earlyBoot, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    new Function(
      "app", "desktopResourcePath", "configureHostResources", "projectRoot", "createLogger", "execModeRequested", "runEarlyBootEnv",
      source.slice(start + lastImport.length, end + earlyBoot.length),
    )(app, desktopResourcePath, configureHostResources, PROJECT_ROOT, () => ({}), () => false, runEarlyBootEnv);

    const { bootstrap } = await import("../../desktop-boot.js");
    const expectedResources = { resourcePath: isPackaged ? PACKAGED_RESOURCES : win32.join(PROJECT_ROOT, "resources"), isPackaged };
    await expect(bootstrap(PROJECT_ROOT, null, () => null, "interactive")).resolves.toMatchObject(expectedResources);
    expect(resourcesAtEarlyBoot).toEqual(expectedResources);
    expect(runEarlyBootEnv).toHaveBeenCalledBefore(io.acquireHostInstanceLock);
    const checkHelper = isPackaged ? io.accessHelper : io.lockHelper;
    expect(io.acquireHostInstanceLock).toHaveBeenCalledBefore(checkHelper);
    expect(checkHelper).toHaveBeenCalledWith(win32.join(expectedResources.resourcePath, "windows-path-kind", process.arch, "ave-path-kind.exe"));
    expect(checkHelper).toHaveBeenCalledBefore(io.queryNative);
    expect(io.queryNative).toHaveBeenCalledBefore(io.realpath);
    expect(io.spawnHelper).not.toHaveBeenCalled();
    expect(io.realpath).toHaveBeenCalledBefore(io.sharedBootstrap);
  });

  it("writes each start step to the log file before the step runs", async () => {
    vi.stubEnv("AVE_LOG_FILE", "1");
    const events: string[] = [];
    io.appendFile.mockImplementation((_path: string, line: string) => { events.push((JSON.parse(line) as { msg: string }).msg); });
    io.acquireHostInstanceLock.mockImplementationOnce(async () => { events.push("lock"); });
    io.systemLanguages.mockImplementationOnce(() => { events.push("languages"); return ["en"]; });
    io.accessHelper.mockImplementationOnce(() => { events.push("drive query"); });
    io.sharedBootstrap.mockImplementationOnce(async () => { events.push("boot"); });
    const { app } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: true });
    const { bootstrap } = await import("../../desktop-boot.js");
    await bootstrap(PROJECT_ROOT, null, () => null, "interactive");
    expect(events).toEqual([
      "start step: instance lock", "lock",
      "start step: system language", "languages",
      "start step: first drive query", "drive query",
      "start step: host boot", "boot",
    ]);
  });

  it.each([false, true])("builds the desktop host without global resources (packaged: %s)", async (isPackaged) => {
    if (!isPackaged) vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", BUILT_HELPER_SHA256);
    const { app } = await import("electron");
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { protectedControlEntryFor } = await import("../../permissions/sensitive-paths.js");
    const { getConfiguredHostResources } = await import("../host-resources.js");
    Object.defineProperty(app, "isPackaged", { value: isPackaged });
    const lexical = "C:\\profile\\host-owned.json";
    const canonical = "C:\\physical\\host-owned.json";
    io.realpath.mockImplementation((path: string) => path === lexical ? canonical : path);

    io.lstat.mockClear();
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    const match = (path: string) => protectedControlEntryFor(path, undefined, { inspectHostFiles: false });
    try {
      const root = isPackaged ? PACKAGED_RESOURCES : win32.join(PROJECT_ROOT, "resources");
      const checkHelper = isPackaged ? io.accessHelper : io.lockHelper;
      expect(checkHelper).toHaveBeenCalledExactlyOnceWith(win32.join(root, "windows-path-kind", process.arch, "ave-path-kind.exe"));
      expect(checkHelper).toHaveBeenCalledBefore(io.queryNative);
      expect(io.queryNative).toHaveBeenCalledBefore(io.lstat);
      expect(io.spawnHelper).not.toHaveBeenCalled();
      expect(getConfiguredHostResources()).toBeUndefined();
      expect(match(lexical)).toBe("runtime-settings-file");
      expect(match(canonical)).toBe("runtime-settings-file");
    } finally { await host.close(); }
    expect(match(lexical)).toBeUndefined();
    expect(match(canonical)).toBeUndefined();
  });

  it("does no target I/O if the desktop host starts without global resources and the helper is missing", async () => {
    const { app } = await import("electron");
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { protectedControlEntryFor } = await import("../../permissions/sensitive-paths.js");
    Object.defineProperty(app, "isPackaged", { value: true });
    io.accessHelper.mockImplementationOnce(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
    io.lstat.mockClear();
    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      expect(io.accessHelper).toHaveBeenCalledExactlyOnceWith(win32.join(PACKAGED_RESOURCES, "windows-path-kind", process.arch, "ave-path-kind.exe"));
      expect(io.spawnHelper).not.toHaveBeenCalled();
      expect(io.queryNative).not.toHaveBeenCalled();
      expect(io.realpath).not.toHaveBeenCalled();
      expect(io.lstat).not.toHaveBeenCalled();

      expect(protectedControlEntryFor("C:\\physical\\host-owned.json")).toBe("runtime-settings-file");
      expect(io.lstat).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  });

  it.each(["incomplete", "transient", "share"] as const)("denies native writes when the settings route was refused at startup (%s)", async (refusal) => {
    const { app } = await import("electron");
    const { createDesktopBootHost } = await import("../../boot/desktop-host-runtime.js");
    const { canonicalizePathForMatch, isSensitivePath, protectedControlEntryFor } = await import("../../permissions/sensitive-paths.js");
    const { configureHostResources } = await import("../host-resources.js");
    Object.defineProperty(app, "isPackaged", { value: true });
    const junction = "C:\\profile";
    const lexical = win32.join(junction, "host-owned.json");
    const physical = "C:\\physical\\host-owned.json";
    const unrelated = "C:\\other\\note.txt";
    let recovered = false;
    let startupWalks = 0;
    io.lstat.mockImplementation((path: string) => {
      if (path === junction && !recovered) {
        startupWalks++;
        if (refusal === "incomplete" || (refusal === "transient" && startupWalks > 1)) {
          throw Object.assign(new Error("access denied"), { code: "EACCES" });
        }
      }
      return { isSymbolicLink: () => path === junction };
    });
    io.readlink.mockImplementation(() => !recovered && refusal === "share" ? "\\\\server\\share\\profile" : win32.dirname(physical));
    io.realpath.mockImplementation((path: string) => {
      // Admission can see the junction, but resolving its physical directory fails during startup.
      if (!recovered && refusal === "transient" && path === win32.dirname(physical)) {
        throw Object.assign(new Error("access denied"), { code: "EACCES" });
      }
      if (path === junction) return win32.dirname(physical);
      return path === lexical ? physical : path;
    });
    io.lstat.mockClear();
    io.readlink.mockClear();

    const host = createDesktopBootHost(PROJECT_ROOT, new DesktopProxy(() => { throw new Error("no session here"); }, () => undefined));
    try {
      expect(io.lstat).toHaveBeenCalledWith(junction, { throwIfNoEntry: false });
      if (refusal === "incomplete") expect(io.readlink).not.toHaveBeenCalled();
      recovered = true;
      configureHostResources({ resourcePath: PACKAGED_RESOURCES, isPackaged: true });
      expect(canonicalizePathForMatch(lexical)).toBe("c:/physical/host-owned.json");
      expect(isSensitivePath(unrelated, "write")).toBe("runtime-settings-file");
      expect(isSensitivePath(physical, "write")).toBe("runtime-settings-file");
      expect(protectedControlEntryFor(physical)).toBe("runtime-settings-file");
      expect(startupWalks).toBe(1);
    } finally {
      await host.close();
    }
    expect(isSensitivePath(physical, "write")).toBeNull();
    expect(protectedControlEntryFor(physical)).toBeUndefined();
    expect(isSensitivePath(unrelated, "write")).toBeNull();
  });

  it("uses separate Node host locality decisions without global resources", async () => {
    const { createNodeBootHost } = await import("../../boot/node-host-runtime.js");
    const { getRuntimeSensitiveKeyPaths } = await import("../../permissions/sensitive-paths.js");
    const { getConfiguredHostResources } = await import("../host-resources.js");
    const key = "C:\\example\\private.key";
    const physical = "C:\\physical\\private.key";
    const binary = win32.join(PACKAGED_RESOURCES, "windows-path-kind", process.arch, "ave-path-kind.exe");
    vi.stubEnv("AVE_SECRET_KEY_FILE", key);
    io.realpath.mockImplementation((path: string) => path === key ? physical : path);

    // Loading the module pins the WindowsApps folder; only checks made by the host start count here.
    io.lstat.mockClear();
    const host = await createNodeBootHost({ userDataPath: "C:\\profile", resourcePath: PACKAGED_RESOURCES, isPackaged: true, keyFilePath: key });
    try {
      expect(io.accessHelper.mock.calls).toEqual([[binary], [binary]]);
      expect(io.accessHelper).toHaveBeenCalledBefore(io.queryNative);
      expect(io.queryNative).toHaveBeenCalledBefore(io.lstat);
      expect(io.spawnHelper).not.toHaveBeenCalled();
      expect(getRuntimeSensitiveKeyPaths()).toEqual([key, physical]);
      expect(getConfiguredHostResources()).toBeUndefined();
    } finally { await host.close(); }
  });

  it("refuses path admission before lookup when the configured helper is unavailable", async () => {
    const { configureHostResources } = await import("../host-resources.js");
    const { isWindowsPathKindHelperUnavailable } = await import("../windows-paths/path-kind-launcher.js");
    const { admitLocalRoute } = await import("../../shared/local-path-io.js");
    configureHostResources({ resourcePath: PACKAGED_RESOURCES, isPackaged: true });
    io.accessHelper.mockImplementationOnce(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });

    const admit = () => admitLocalRoute("C:\\profile");
    expect(admit).toThrow(expect.objectContaining({
      code: "ENETWORKSHAREPATH",
      cause: expect.toSatisfy(isWindowsPathKindHelperUnavailable),
    }));
    expect(io.accessHelper).toHaveBeenCalledOnce();
    expect(io.spawnHelper).not.toHaveBeenCalled();
    expect(io.queryNative).not.toHaveBeenCalled();
    expect(io.realpath).not.toHaveBeenCalled();
    expect(io.lstat).not.toHaveBeenCalled();
  });
});
