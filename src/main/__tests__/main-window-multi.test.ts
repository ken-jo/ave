import { testSurface } from "../../__tests__/support/approval-surface.js";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "../../shared/appearance-settings.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { resolve } from "node:path";
import { setIsPackaged, _resetForTest } from "../../boot/dev-flags.js";
import { ko } from "../../i18n/messages/ko.js";
import { SettingsService } from "../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { endDocumentEngineStandby, keepDocumentEngineStandby } from "../document-engine-standby.js";
import { seedableSettingsFile } from "../../__tests__/support/settings-file.js";

type Listener = (...args: unknown[]) => void;

const electronMock = vi.hoisted(() => {
  let nextId = 1;
  class FakeBrowserWindow {
    private readonly windowId = nextId++;
    get id() {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
      return this.windowId;
    }
    readonly listeners = new Map<string, Listener[]>();
    readonly contentsListeners = new Map<string, Listener[]>();
    destroyed = false;
    visible: boolean;
    readonly hide = vi.fn(() => { this.visible = false; });
    readonly show = vi.fn(() => { this.visible = true; });
    readonly showInactive = vi.fn(() => { this.visible = true; });
    readonly focus = vi.fn();
    readonly setBackgroundColor = vi.fn();
    readonly setVibrancy = vi.fn();
    readonly moveTop = vi.fn();
    readonly restore = vi.fn();
    readonly loadFile = vi.fn(async () => undefined);
    readonly loadURL = vi.fn(async (_url: string) => undefined);
    private readonly contents = {
      id: this.id * 100,
      isDestroyed: () => this.destroyed,
      getURL: vi.fn(() => ""),
      isLoading: vi.fn(() => false),
      setWindowOpenHandler: vi.fn(),
      focus: vi.fn(),
      setZoomLevel: vi.fn(),
      setVisualZoomLevelLimits: vi.fn(async () => undefined),
      on: (name: string, fn: Listener) => this.pushContents(name, fn),
      once: (name: string, fn: Listener) => this.pushContents(name, fn),
      removeListener: (name: string, fn: Listener) => {
        this.contentsListeners.set(name, this.contentsListeners.get(name)?.filter(listener => listener !== fn) ?? []);
      },
      send: vi.fn(),
    };
    get webContents() {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
      return this.contents;
    }
    constructor(readonly options: { show?: boolean; webPreferences?: unknown }) { this.visible = options.show ?? true; }
    private pushContents(name: string, fn: Listener) {
      this.contentsListeners.set(name, [...(this.contentsListeners.get(name) ?? []), fn]);
    }
    on(name: string, fn: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
      return this;
    }
    once(name: string, fn: Listener) {
      return this.on(name, fn);
    }
    emit(name: string, ...args: unknown[]) {
      for (const fn of this.listeners.get(name) ?? []) fn(...args);
    }
    isDestroyed() { return this.destroyed; }
    minimized = false;
    isMinimized() { return this.minimized; }
    isVisible() { return this.visible; }
    readonly isFocused = vi.fn(() => {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
      return false;
    });
    isAlwaysOnTop() { return false; }
    lastClosePrevented = false;
    // What Electron does when nothing prevented `close`.
    close() {
      let prevented = false;
      this.emit("close", { preventDefault: () => { prevented = true; } });
      this.lastClosePrevented = prevented;
      if (prevented) return this.destroyed;
      this.destroyed = true;
      this.emit("closed");
      return true;
    }
  }
  const themeListeners = new Set<() => void>();
  const nativeTheme = {
    prefersReducedTransparency: false, shouldUseDarkColors: false, themeSource: "system",
    on: vi.fn((_event: string, listener: () => void) => { themeListeners.add(listener); }),
    removeListener: vi.fn((_event: string, listener: () => void) => { themeListeners.delete(listener); }),
  };
  return {
    browserSession: {},
    themeListeners, ipcListeners: new Map<string, Listener>(), savedAppearance: undefined as unknown, FakeBrowserWindow, nativeTheme,
    app: { name: "Ave", isPackaged: false, getPath: vi.fn(() => "/tmp/ave-test"), getPreferredSystemLanguages: vi.fn(() => ["en-US"]), quit: vi.fn() },
  };
});

vi.mock("electron", () => ({
  app: electronMock.app,
  ipcMain: { on: (channel: string, listener: Listener) => electronMock.ipcListeners.set(channel, listener) },
  BrowserWindow: electronMock.FakeBrowserWindow,
  nativeTheme: electronMock.nativeTheme,
  session: { fromPartition: () => electronMock.browserSession },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  shell: { openExternal: vi.fn(async () => undefined) },
  Menu: { buildFromTemplate: vi.fn(() => ({})), setApplicationMenu: vi.fn() },
  nativeImage: {},
  Tray: class {},
}));
vi.mock("../main-window-host.js", () => ({
  createMainWindowHost: (options: Record<string, unknown>, webPreferences: unknown) => new electronMock.FakeBrowserWindow({ ...options, webPreferences: { contextIsolation: true, nodeIntegration: false, ...(webPreferences as object) } }),
  closeMainWindowUi: (window: InstanceType<typeof electronMock.FakeBrowserWindow>) => { window.destroyed = true; window.emit("closed"); },
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: () => true,
    lstatSync: (path: Parameters<typeof original.lstatSync>[0], options: Parameters<typeof original.lstatSync>[1]) =>
      String(path).endsWith("ave-settings.json") ? { isFile: () => true } : original.lstatSync(path, options),
    readFileSync: (path: Parameters<typeof original.readFileSync>[0], options: Parameters<typeof original.readFileSync>[1]) =>
      String(path).endsWith("ave-settings.json")
        ? JSON.stringify({ appearance: electronMock.savedAppearance })
        : original.readFileSync(path, options),
  };
});
const osRelease = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, release: () => osRelease.value ?? original.release() };
});
vi.mock("../native-window-coordinator.js", () => ({ requestNativeChromeRefresh: vi.fn() }));
const killTerminalsOwnedBy = vi.fn((_ownerWindowId: number) => 0);
vi.mock("../terminal/pty-manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../terminal/pty-manager.js")>()),
  killTerminalsOwnedBy: (ownerWindowId: number) => killTerminalsOwnedBy(ownerWindowId),
}));

const { retireDesktopFacts } = vi.hoisted(() => ({ retireDesktopFacts: vi.fn() }));
vi.mock("../../shared/windows-boot-path-facts.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../shared/windows-boot-path-facts.js")>(),
  retireWindowsDesktopPathFacts: retireDesktopFacts,
}));

await import("../app-shutdown.js");
const appState = await import("../app-state.js");
const approvalSurfaces = await import("../../permissions/approval-surface-registry.js");
const { createWindow, getAppWindows, loadInitialMainInterface, loadMainInterface, rendererIndexUrl, showMainWindow, showStartupSplash } = await import("../main-window.js");
const { APP_SHELL_DRAWN_SCRIPT } = await import("../interface-drawn.js");
const { openNewMainWindow, showOrCreatePrimaryMainWindow } = await import("../app-tray.js");
const { applyAppZoomLevel } = await import("../app-zoom.js");
const browserWorkspace = await import("../browser/browser-workspace-desktop.js");
const browserGuestTracking = await import("../browser/browser-guest-tracking.js");
type FakeWindow = InstanceType<typeof electronMock.FakeBrowserWindow>;

class WebviewGuest extends EventEmitter {
  readonly id = 1;
  readonly setWindowOpenHandler = vi.fn();
  readonly readSession = vi.fn(() => {
    if (this.isDestroyed()) throw new TypeError("Object has been destroyed");
    return electronMock.browserSession;
  });

  constructor(private readonly destroyed = false) { super(); }
  isDestroyed() { return this.destroyed; }
  get session() { return this.readSession(); }
}

function open(launchHidden = false): FakeWindow {
  const options = { headless: false, launchHidden };
  return createWindow(options) as unknown as FakeWindow;
}

function readAppearance(win: FakeWindow, frameUrl = rendererIndexUrl(), subframe = false): unknown {
  const sender = win.webContents as unknown as { mainFrame: { url: string } };
  sender.mainFrame = { url: frameUrl };
  const event = { sender, senderFrame: subframe ? { url: frameUrl } : sender.mainFrame, returnValue: undefined as unknown };
  const listener = electronMock.ipcListeners.get("ave:settings:initial-appearance");
  if (!listener) throw new Error("Missing appearance listener");
  listener(event);
  return event.returnValue;
}

describe("main windows", () => {
  it("shows the test renderer without raising or activating its window", () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    const win = open();
    try {
      expect(win.options).toMatchObject({ show: false, focusable: false });
      showMainWindow(win as never);
      expect(win.showInactive).toHaveBeenCalledOnce();
      expect(win.focus).not.toHaveBeenCalled();
      expect(win.show).not.toHaveBeenCalled();
      expect(win.moveTop).not.toHaveBeenCalled();
      expect(win.restore).not.toHaveBeenCalled();
      win.minimized = true;
      showMainWindow(win as never);
      expect(win.restore).toHaveBeenCalledOnce();
      expect(win.showInactive).toHaveBeenCalledTimes(2);
      expect(win.focus).not.toHaveBeenCalled();
      expect(win.show).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); _resetForTest(); }
  });
  it.each([{ packaged: false, flag: "" }, { packaged: true, flag: "1" }])("preserves initial visibility outside the unpackaged test runtime (%s)", ({ packaged, flag }) => {
    electronMock.app.isPackaged = packaged;
    setIsPackaged(packaged);
    vi.stubEnv("AVE_E2E", flag);
    vi.stubEnv("NODE_ENV", "test");
    try { expect(open().options).toMatchObject({ show: true }); }
    finally { electronMock.app.isPackaged = false; vi.unstubAllEnvs(); _resetForTest(); }
  });
  beforeEach(() => {
    appState.resetMainWindowsForTests();
    appState.setAppQuitRequested(false);
    appState.setTray({ setContextMenu: vi.fn() } as never);
    appState.setServices(null);
    appState.releaseDeferredGitMarketplaceLink();
    appState.takePendingGitMarketplaceLink();
    electronMock.savedAppearance = undefined;
    electronMock.themeListeners.clear();
    electronMock.app.quit.mockClear();
  });

  it("releases boot imports when the splash commits before its load finishes", async () => {
    const win = open();
    const listeners = [...win.contentsListeners.get("did-navigate") ?? []];
    const navigation = deferred<undefined>();
    win.loadURL.mockImplementationOnce(() => navigation.promise);
    const startBoot = vi.fn();
    const splash = showStartupSplash(win as never).then(startBoot);
    try {
      await afterQueuedCallbacks();
      const url = win.loadURL.mock.calls[0]?.[0];
      assert(url);
      const ready = () => {
        for (const listener of win.contentsListeners.get("did-navigate") ?? []) listener();
      };
      win.webContents.getURL.mockReturnValue("about:blank");
      ready();
      await afterQueuedCallbacks();
      expect(startBoot).not.toHaveBeenCalled();
      win.webContents.getURL.mockReturnValue(url);
      ready();
      await afterQueuedCallbacks();
      expect(startBoot).toHaveBeenCalledOnce();
      expect(win.contentsListeners.get("did-navigate")).toEqual(listeners);
      expect(win.loadFile).not.toHaveBeenCalled();
    } finally {
      navigation.resolve(undefined);
      await splash;
    }
  });

  it("releases the splash listener if navigation fails before commit", async () => {
    const win = open();
    const listeners = [...win.contentsListeners.get("did-navigate") ?? []];
    win.loadURL.mockRejectedValueOnce(new Error("Splash navigation failed"));
    await showStartupSplash(win as never);
    expect(win.contentsListeners.get("did-navigate")).toEqual(listeners);
  });

  it.each(["bootstrap-complete", "bootstrap-recovery"])("keeps a hidden launch out of the foreground through %s", async (reason) => {
    setIsPackaged(true);
    try {
      const win = open(true);
      await showStartupSplash(win as never);
      for (const listener of win.contentsListeners.get("did-finish-load") ?? []) listener();
      await loadMainInterface(win as never, reason);

      expect(win.loadURL).toHaveBeenCalledOnce();
      expect(win.loadFile).toHaveBeenCalledOnce();
      expect(win.show).not.toHaveBeenCalled();
      expect(win.showInactive).not.toHaveBeenCalled();
      expect(win.focus).not.toHaveBeenCalled();
      expect(win.webContents.focus).not.toHaveBeenCalled();
      expect(win.moveTop).not.toHaveBeenCalled();
      expect(win.hide).not.toHaveBeenCalled();
      expect(win.options).toMatchObject({ show: false, focusable: true });
      expect(win.isVisible()).toBe(false);
    } finally { _resetForTest(); }
  });

  it("retires the desktop facts lease before returning from a failed initial renderer load", async () => {
    retireDesktopFacts.mockClear();
    const win = open();
    win.loadFile.mockRejectedValueOnce(new Error("Fixture renderer load failure"));
    await loadInitialMainInterface(win as never, "bootstrap-complete");
    expect(win.loadFile).toHaveBeenCalledOnce();
    expect(retireDesktopFacts).toHaveBeenCalledOnce();
  });

  it("shows and focuses a hidden launch on relaunch and presents subsequent renderer recovery", async () => {
    setIsPackaged(true);
    appState.setRendererReloadReady(true);
    appState.setLastRendererReloadAt(0);
    try {
      const win = open(true);
      await loadMainInterface(win as never, "bootstrap-complete");
      showOrCreatePrimaryMainWindow("second-instance");

      expect(win.show).toHaveBeenCalledOnce();
      expect(win.focus).toHaveBeenCalledOnce();
      expect(win.webContents.focus).toHaveBeenCalledOnce();
      expect(win.moveTop).toHaveBeenCalledOnce();
      expect(win.isVisible()).toBe(true);

      for (const listener of win.contentsListeners.get("render-process-gone") ?? []) listener({}, { reason: "crashed" });
      await vi.waitFor(() => expect(win.show).toHaveBeenCalledTimes(2));
      expect(win.loadFile).toHaveBeenCalledTimes(2);
      expect(win.focus).toHaveBeenCalledTimes(2);
    } finally {
      appState.setRendererReloadReady(false);
      appState.setLastRendererReloadAt(0);
      _resetForTest();
    }
  });

  it("shows and focuses a normal window while a hidden launch still waits to be opened", async () => {
    setIsPackaged(true);
    try {
      const hidden = open(true);
      const normal = open();
      for (const listener of normal.contentsListeners.get("did-finish-load") ?? []) listener();
      await loadMainInterface(normal as never, "bootstrap-complete");

      expect(normal.options).toMatchObject({ show: true, focusable: true });
      expect(normal.show).toHaveBeenCalledTimes(2);
      expect(normal.focus).toHaveBeenCalledTimes(2);
      expect(normal.webContents.focus).toHaveBeenCalledTimes(2);
      expect(normal.moveTop).toHaveBeenCalledTimes(2);
      expect(hidden.isVisible()).toBe(false);
    } finally { _resetForTest(); }
  });

  it("sets the saved startup factor for primary and secondary shell windows", () => {
    electronMock.savedAppearance = { schemaVersion: 3, zoomLevel: -3 };
    const shells = [open(), open()];
    const guest = new electronMock.FakeBrowserWindow({});
    for (const win of shells) {
      expect(win.options).toMatchObject({ webPreferences: { zoomFactor: 1.2 ** -3 } });
      expect(win.webContents.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);
      expect(win.contentsListeners.has("zoom-changed")).toBe(true);
    }
    applyAppZoomLevel(2);
    for (const win of shells) expect(win.webContents.setZoomLevel).toHaveBeenCalledWith(2);
    expect(guest.webContents.setZoomLevel).not.toHaveBeenCalled();
  });

  it("does not cancel the final native close after application cleanup", () => {
    const window = open();
    appState.setAppShutdownStarted(true);
    appState.setAppShutdownCompleted(true);
    try { expect(window.close()).toBe(true); }
    finally { appState.setAppShutdownStarted(false); appState.setAppShutdownCompleted(false); }
  });

  it("allows an application quit before services and the tray exist to reach native will-quit", () => {
    const window = open();
    appState.setServices(null);
    appState.setTray(null);
    appState.setAppQuitRequested(true);
    try {
      expect(window.close()).toBe(true);
      expect(window.lastClosePrevented).toBe(false);
    } finally { appState.setAppQuitRequested(false); }
  });

  it("ignores a queued load event after quit closes the startup window", () => {
    const window = open();
    const stopLoading = window.contentsListeners.get("did-stop-loading")?.[0];
    assert(stopLoading);
    appState.setAppQuitRequested(true);
    appState.setAppShutdownStarted(true);
    appState.setAppShutdownCompleted(true);
    try {
      expect(window.close()).toBe(true);
      expect(stopLoading).not.toThrow();
      expect(window.isFocused).not.toHaveBeenCalled();
    } finally {
      appState.setAppQuitRequested(false);
      appState.setAppShutdownStarted(false);
      appState.setAppShutdownCompleted(false);
    }
  });

  it.each(["owner", "guest"])("ignores a queued webview attachment after the %s is destroyed", (destroyed) => {
    const window = open();
    const attach = window.contentsListeners.get("did-attach-webview")?.[0];
    assert(attach);
    const guest = new WebviewGuest(destroyed === "guest");
    if (destroyed === "owner") {
      appState.setAppQuitRequested(true);
      try { expect(window.close()).toBe(true); }
      finally { appState.setAppQuitRequested(false); }
    }

    try {
      expect(() => attach({}, guest)).not.toThrow();
      expect(guest.readSession).not.toHaveBeenCalled();
    } finally { guest.emit("destroyed"); }
  });

  it("registers a live webview guest with its owner window", () => {
    const window = open();
    const attach = window.contentsListeners.get("did-attach-webview")?.[0];
    assert(attach);
    const guest = new WebviewGuest();
    const observeGuest = vi.spyOn(browserWorkspace, "observeBrowserWorkspaceGuest").mockImplementation(() => {});
    const trackGuest = vi.spyOn(browserGuestTracking, "trackBrowserGuest").mockImplementation(() => {});
    try {
      attach({}, guest);

      expect(observeGuest).toHaveBeenCalledExactlyOnceWith(guest, window);
      expect(trackGuest).toHaveBeenCalledExactlyOnceWith(guest, window.id);
    } finally {
      guest.emit("destroyed");
      observeGuest.mockRestore();
      trackGuest.mockRestore();
    }
  });

  it("still asks the document to unload when the user closes a window during bootstrap", () => {
    const window = open();
    appState.setServices(null);
    appState.setTray(null);
    expect(window.close()).toBe(true);
    expect(window.lastClosePrevented).toBe(true);
  });

  it("holds the native close while application cleanup is still running", () => {
    const window = open();
    appState.setAppShutdownStarted(true);
    try {
      expect(window.close()).toBe(false);
      expect(window.destroyed).toBe(false);
      expect(window.hide).not.toHaveBeenCalled();
    } finally { appState.setAppShutdownStarted(false); }
  });

  it("ends the document engine that waits for a conversation of the closed window, not of another one", () => {
    const [shown, other] = [open(), open()];
    const contents = shown.webContents as never;
    const close = (window: typeof shown) => { window.destroyed = true; window.emit("closed"); };
    appState.setSessionContentsLookup(() => contents);
    const stop = vi.fn();
    try {
      keepDocumentEngineStandby("shown", stop);
      close(other);
      expect(stop).not.toHaveBeenCalled();
      close(shown);
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      appState.setSessionContentsLookup(null);
      endDocumentEngineStandby(() => true);
    }
  });

  it("updates the native ground from host theme changes and releases its subscription", async () => {
    electronMock.nativeTheme.prefersReducedTransparency = true;
    const window = open();
    electronMock.nativeTheme.prefersReducedTransparency = false;
    const { emitEvent } = await import("../../boot/types.js");
    emitEvent("host.theme.changed", { shell: "dark", tokens: { "--ave-bg": "hsl(220, 20%, 10%)" } });
    expect(window.setBackgroundColor).toHaveBeenCalledWith("hsl(220, 20%, 10%)");
    window.emit("closed");
    window.setBackgroundColor.mockClear();
    emitEvent("host.theme.changed", { shell: "light", tokens: { "--ave-bg": "#ffffff" } });
    expect(window.setBackgroundColor).not.toHaveBeenCalled();
  });

  it("paints the native ground under the transparent UI during reduced transparency and restores its material", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    const { emitEvent } = await import("../../boot/types.js");
    try {
      const window = open();
      emitEvent("host.theme.changed", { shell: "light", tokens: { "--ave-bg": "#fafafa" } });
      expect(window.setBackgroundColor).not.toHaveBeenCalled();
      electronMock.nativeTheme.prefersReducedTransparency = true;
      for (const listener of electronMock.themeListeners) listener();
      expect(window.setVibrancy).toHaveBeenLastCalledWith(null);
      expect(window.setBackgroundColor).toHaveBeenLastCalledWith("#fafafa");
      emitEvent("host.theme.changed", { shell: "dark", tokens: { "--ave-bg": "#161616" } });
      expect(window.setBackgroundColor).toHaveBeenLastCalledWith("#161616");
      electronMock.nativeTheme.prefersReducedTransparency = false;
      for (const listener of electronMock.themeListeners) listener();
      expect(window.setVibrancy).toHaveBeenLastCalledWith("under-window");
      expect(window.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
      window.emit("closed");
      expect(electronMock.themeListeners.size).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      electronMock.nativeTheme.prefersReducedTransparency = false;
    }
  });

  it("opens a centered responsive window without stale appearance arguments", () => {
    const win = open();
    expect(win.options).toMatchObject({
      x: 339, y: 156, width: 1243, height: 768, minWidth: 360,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    expect((win.options as { webPreferences: object }).webPreferences).not.toHaveProperty("additionalArguments");
  });

  it("primes a saved scheme before services exist without a plugin theme cache", () => {
    electronMock.savedAppearance = { schemaVersion: 3, mode: "dark", darkScheme: "nord", lightScheme: "one-light", terminalFont: { family: "Menlo", size: 15, lineHeight: 1.4 } };
    const win = open();
    expect(readAppearance(win)).toMatchObject({ ok: true, appearance: electronMock.savedAppearance });
  });

  it("localizes the splash before services exist and authorizes only its exact URL on its own main frame", async () => {
    electronMock.app.getPreferredSystemLanguages.mockReturnValue(["ko-KR"]);
    const appearance = { schemaVersion: 3, mode: "dark", darkScheme: "nord", lightScheme: "one-light", terminalFont: { family: "Menlo", size: 15, lineHeight: 1.4 } };
    electronMock.savedAppearance = appearance;
    const win = open();
    // The appearance request can arrive before loadURL resolves.
    let primedAppearance: unknown;
    win.loadURL.mockImplementationOnce(async (url) => {
      primedAppearance = readAppearance(win, url);
    });
    await showStartupSplash(win as never);
    electronMock.app.getPreferredSystemLanguages.mockReturnValue(["en-US"]);
    expect(primedAppearance).toMatchObject({ ok: true, appearance: { ...appearance, language: "ko" } });
    expect(win.loadURL).toHaveBeenCalledOnce();
    const url = win.loadURL.mock.calls[0]?.[0];
    assert(url);
    const prefix = "data:text/html;charset=utf-8,";
    expect(url.startsWith(prefix)).toBe(true);
    const html = decodeURIComponent(url.slice(prefix.length));
    expect(html).toContain('<html lang="ko">');
    expect(html).toContain(`id="status" class="ave-splash-status">${ko["be_main.bootstrapStatusPreparingRuntime"]}</p>`);
    expect(html).toContain(`aria-label="${ko["be_main.splashVersionLabel"]}"`);

    const other = open();
    const denied = { ok: false, error: "unauthorized-frame" };
    expect(readAppearance(win, url + "#unexpected")).toEqual(denied);
    expect(readAppearance(win, url, true)).toEqual(denied);
    expect(readAppearance(other, url)).toEqual(denied);
    await showStartupSplash(other as never);
    const englishUrl = other.loadURL.mock.calls[0]?.[0];
    assert(englishUrl);
    expect(decodeURIComponent(englishUrl.slice(prefix.length))).toContain('<html lang="en">');
    expect(readAppearance(other, englishUrl)).toMatchObject({ ok: true });
    expect(readAppearance(win, englishUrl)).toEqual(denied);
  });

  it.each(["[]", "42", "null", "{", "{}"])("uses the system language for the start picture and the app with saved settings %s", async (saved) => {
    const userDataPath = mkdtempSync(resolve(tmpdir(), "ave-splash-settings-"));
    const systemLocale = "ko-KR";
    electronMock.app.getPath.mockReturnValue(userDataPath);
    electronMock.app.getPreferredSystemLanguages.mockReturnValue([systemLocale]);
    vi.stubEnv("AVE_HOME", userDataPath);
    try {
      writeFileSync(seedableSettingsFile(), saved);
      const win = open();
      await showStartupSplash(win as never);
      const url = win.loadURL.mock.calls[0]?.[0];
      assert(url);

      const settings = new SettingsService({
        userDataPath, systemLocale, sealLegacyMarketplace: true, encryption: unavailableSecretEncryption,
      });
      const bootLocale = settings.get("appearance").language;
      expect(bootLocale).toBe("ko");
      expect(decodeURIComponent(url)).toContain(`<html lang="${bootLocale}">`);
    } finally {
      electronMock.app.getPath.mockReset();
      electronMock.app.getPreferredSystemLanguages.mockReset();
      vi.unstubAllEnvs();
      await cleanupTmpDir(userDataPath);
    }
  });

  it("reads current in-memory appearance after a scheme change and reload", () => {
    const win = open();
    let appearance = { schemaVersion: 3, mode: "dark", darkScheme: "nord", lightScheme: "github-light", terminalFont: { family: "Menlo", size: 12, lineHeight: 1.2 } };
    appState.setServices({ settingsService: { getAll: () => ({ appearance }) } } as never);
    expect(readAppearance(win)).toMatchObject({ ok: true, appearance: { darkScheme: "nord" } });
    appearance = { ...appearance, darkScheme: "tokyo-night" };
    expect(readAppearance(win)).toMatchObject({ ok: true, appearance: { darkScheme: "tokyo-night" } });
  });

  it("creates the window over the system material only where the OS has one and transparency is allowed, and tells its renderer", async () => {
    const { mainWindowGlassMaterial } = await import("../window-chrome.js");
    const material = mainWindowGlassMaterial(process.platform, release());
    const win = open();
    const options = win.options as { vibrancy?: string; backgroundMaterial?: string; backgroundColor?: string; transparent?: boolean };
    expect(options.transparent).toBeUndefined();
    expect(options.vibrancy).toBe(material === "vibrancy" ? "under-window" : undefined);
    expect(options.backgroundMaterial).toBe(material === "mica" ? "mica" : undefined);
    expect(readAppearance(win)).toMatchObject({ ok: true, glass: material === null ? "unsupported" : "on" });
    electronMock.nativeTheme.prefersReducedTransparency = true;
    try {
      const opaque = open();
      const opaqueOptions = opaque.options as { vibrancy?: string; backgroundMaterial?: string };
      expect(opaqueOptions.vibrancy).toBeUndefined();
      expect(opaqueOptions.backgroundMaterial).toBeUndefined();
      expect(readAppearance(opaque)).toMatchObject({ ok: true, glass: material === null ? "unsupported" : "reduced" });
    } finally {
      electronMock.nativeTheme.prefersReducedTransparency = false;
    }
  });

  describe("on Windows", () => {
    const realPlatform = process.platform;
    function asWindows(release: string): void {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      osRelease.value = release;
    }
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      osRelease.value = null;
      electronMock.nativeTheme.prefersReducedTransparency = false;
    });

    it("draws Mica from Windows 11 22H2 (build 22621) and tells the renderer", () => {
      asWindows("10.0.22621");
      const win = open();
      expect(win.options).toMatchObject({ backgroundMaterial: "mica", backgroundColor: "#00000000", frame: false });
      expect(win.options).not.toHaveProperty("vibrancy");
      expect(win.options).not.toHaveProperty("transparent");
      expect(readAppearance(win)).toMatchObject({ ok: true, glass: "on" });
    });

    it("stays opaque but offers the tint control when reduce transparency is on at creation", () => {
      asWindows("10.0.22621");
      electronMock.nativeTheme.prefersReducedTransparency = true;
      const win = open();
      expect(win.options).not.toHaveProperty("backgroundMaterial");
      expect(readAppearance(win)).toMatchObject({ ok: true, glass: "reduced" });
    });

    it("stays opaque with no tint control before 22H2", () => {
      asWindows("10.0.19045");
      const win = open();
      expect(win.options).not.toHaveProperty("backgroundMaterial");
      expect(readAppearance(win)).toMatchObject({ ok: true, glass: "unsupported" });
    });
  });

  it("refuses appearance reads from subframes and navigated documents", () => {
    const win = open();
    expect(readAppearance(win, rendererIndexUrl(), true)).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(readAppearance(win, "https://example.test/")).toEqual({ ok: false, error: "unauthorized-frame" });
  });

  it("refuses appearance reads from windows outside the app renderer registry", () => {
    open();
    const foreignWindow = new electronMock.FakeBrowserWindow({});
    expect(readAppearance(foreignWindow)).toEqual({ ok: false, error: "unauthorized-frame" });
  });

  it("gives the first window the primary role and every later one the secondary role", () => {
    const first = open();
    const second = open();
    expect(appState.getPrimaryMainWindow()).toBe(first);
    expect(appState.isSecondaryMainWindowContents(second.webContents)).toBe(true);
    expect(appState.isSecondaryMainWindowContents(first.webContents)).toBe(false);
    // Broadcasts reach both; point-to-point sends follow focus.
    expect(getAppWindows()).toEqual([first, second]);
    expect(appState.getMainWindow()).toBe(second);
    first.emit("focus");
    expect(appState.getMainWindow()).toBe(first);
  });

  it.each([false, true])("delivers a deferred marketplace request when the focused document is ready (loading=%s)", (loading) => {
    const win = open();
    const link = { action: "add", url: "https://example.com/catalog.git" } as const;
    appState.setServices({} as never);
    appState.setPendingGitMarketplaceLink(link, { deferredUntilFocus: true });
    win.webContents.getURL.mockReturnValue(rendererIndexUrl());
    win.webContents.isLoading.mockReturnValue(loading);
    win.isFocused.mockReturnValue(true);
    expect(appState.takePendingGitMarketplaceLink()).toBeNull();
    win.emit("focus");
    if (loading) {
      expect(win.webContents.send).not.toHaveBeenCalled();
      expect(appState.takePendingGitMarketplaceLink()).toBeNull();
      win.webContents.isLoading.mockReturnValue(false);
      for (const ready of win.contentsListeners.get("did-stop-loading") ?? []) ready();
    }
    expect(win.webContents.send.mock.calls).toEqual([
      ["ave:view:activate", { viewKey: "settings", settingsTab: "marketplace" }],
      ["marketplace:deep-link", null],
    ]);
    expect(appState.takePendingGitMarketplaceLink()).toEqual(link);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.moveTop).not.toHaveBeenCalled();
  });

  it("closes a window for real while another is open, and hides only the last one to the tray", () => {
    const first = open();
    const second = open();

    expect(first.close()).toBe(true);
    expect(first.hide).not.toHaveBeenCalled();
    expect(getAppWindows()).toEqual([second]);
    // The primary role is free; the window still open keeps its own role.
    expect(appState.getPrimaryMainWindow()).toBeNull();
    expect(appState.isSecondaryMainWindowContents(second.webContents)).toBe(true);

    expect(second.close()).toBe(false);
    expect(second.hide).toHaveBeenCalledOnce();
    expect(getAppWindows()).toEqual([second]);

    const third = open();
    expect(appState.getPrimaryMainWindow()).toBe(third);
  });

  it("closes the terminals of a window that closes for real, and only that window's", () => {
    killTerminalsOwnedBy.mockClear();
    const first = open();
    const firstId = first.id;
    const second = open();
    expect(first.close()).toBe(true);
    expect(killTerminalsOwnedBy.mock.calls).toEqual([[firstId]]);
    // The last window hides to the tray: it is not gone, nor are its shells.
    expect(second.close()).toBe(false);
    expect(killTerminalsOwnedBy.mock.calls).toEqual([[firstId]]);
  });

  it("releases the captured owner and restores focus when destroyed windows emit closed", () => {
    appState.setTray(null);
    const first = open();
    const second = open();
    const third = open();
    const secondId = second.id;
    const firstSurface = first.webContents;
    const secondSurface = second.webContents;
    const closingSurface = testSurface(secondSurface);
    const update = vi.spyOn(approvalSurfaces, "updateApprovalSurface");
    try {
      approvalSurfaces.updateApprovalSurface({ kind: "attach", sessionId: "closing-owner", surface: testSurface(secondSurface) });
      approvalSurfaces.updateApprovalSurface({ kind: "attach", sessionId: "remaining-owner", surface: testSurface(firstSurface) });
      first.emit("focus");
      second.emit("focus");
      second.destroyed = true;
      expect(() => second.webContents).toThrow(TypeError);
      expect(() => second.id).toThrow(TypeError);
      expect(() => second.emit("closed")).not.toThrow();
      expect(update).toHaveBeenCalledWith({ kind: "surface/detached", surface: closingSurface });
      expect(killTerminalsOwnedBy).toHaveBeenCalledWith(secondId);
      expect(getAppWindows()).toEqual([first, third]);
      expect(appState.getMainWindow()).toBe(first);
      expect(appState.getPrimaryMainWindow()).toBe(first);
      // Prove revocation independently of the surface's destroyed check.
      second.destroyed = false;
      expect(approvalSurfaces.approvalSurfaceRegistry.resolve("closing-owner")).toBeNull();
      expect(approvalSurfaces.approvalSurfaceRegistry.resolve("remaining-owner")).toBe(testSurface(firstSurface));
      second.destroyed = true;
      second.emit("focus");
      expect(appState.getMainWindow()).toBe(first);
      expect(first.close()).toBe(true);
      expect(appState.getPrimaryMainWindow()).toBeNull();
      expect(appState.getMainWindow()).toBe(third);
      expect(third.close()).toBe(true);
      expect(appState.getMainWindow()).toBeNull();
      expect(open()).toBe(appState.getPrimaryMainWindow());
    } finally {
      update.mockRestore();
      approvalSurfaces.updateApprovalSurface({ kind: "release", sessionId: "closing-owner" });
      approvalSurfaces.updateApprovalSurface({ kind: "release", sessionId: "remaining-owner" });
    }
  });

  it("never reloads or re-roles the other windows when the primary closes", async () => {
    appState.setRendererReloadReady(true);
    try {
      const first = open();
      const second = open();
      const third = open();
      second.emit("focus");
      for (const win of [second, third]) { win.loadFile.mockClear(); win.loadURL.mockClear(); }

      expect(first.close()).toBe(true);
      await Promise.resolve();
      for (const win of [second, third]) {
        expect(win.loadFile).not.toHaveBeenCalled();
        expect(win.loadURL).not.toHaveBeenCalled();
        expect(appState.isSecondaryMainWindowContents(win.webContents)).toBe(true);
      }
      // Focus falls back to the window the user was in before.
      expect(appState.getMainWindow()).toBe(second);
    } finally {
      appState.setRendererReloadReady(false);
    }
  });

  it("with every main window closed, the next window opened claims the primary role", () => {
    appState.setTray(null);
    const first = open();
    expect(first.close()).toBe(true);
    expect(appState.getPrimaryMainWindow()).toBeNull();
    const next = open();
    expect(appState.getPrimaryMainWindow()).toBe(next);
  });


  it("still delivers approvals after the first window closes while a second stays open", async () => {
    const { ApprovalGate } = await import("../../permissions/approval-gate.js");
    const first = open();
    const second = open();
    // Bound to nothing at construction: the first window closing must not strand it.
    const gate = new ApprovalGate(appState.resolveQuestionSurface);
    const firstSurface = first.webContents;

    expect(first.close()).toBe(true);
    const request = {
      id: "req-after-close",
      category: "tool" as const,
      toolName: "agent_spawn",
      args: { title: "t", instructions: "x" },
      reason: "state change",
      source: "builtin" as const,
      sessionId: "session-a",
      createdAt: Date.now(),
    };
    const decision = gate.requestAndWait(request as never);
    expect(second.webContents.send).toHaveBeenCalledWith(
      "ave:approval:request",
      expect.objectContaining({ id: "req-after-close" }),
    );
    expect(firstSurface.send).not.toHaveBeenCalledWith("ave:approval:request", expect.anything());
    gate.disposeAll();
    await decision.catch(() => undefined);
  });

  it.each(["focus", "close"])("hands a background question to an already open window on %s", async (change) => {
    const { AskUserQuestionGate } = await import("../ask-user-question-gate.js");
    const next = open();
    const current = open();
    const gate = new AskUserQuestionGate(appState.resolveQuestionSurface, 60_000);
    appState.setServices({ askUserQuestionGate: gate, settingsService: { getAll: () => ({}) } } as never);
    const a = testSurface(current.webContents);
    const b = testSurface(next.webContents);
    const pending = gate.ask({ questions: [{ question: "which?", choices: ["a", "b"] }], sessionId: "routine" });
    try {
      const [card] = gate.listPending(a);
      expect(gate.listPending(b)).toEqual([]);
      current.webContents.send.mockClear();
      next.webContents.send.mockClear();
      if (change === "close") expect(current.close()).toBe(true);
      else next.emit("focus");
      next.emit("focus");
      const answer = { requestId: card.id, answers: [{ choice: "b" }] };
      expect(gate.resolve(answer, a)).toBe(false);
      expect(next.webContents.send).toHaveBeenCalledWith("ave:ask-user-question:request", card);
      expect(next.webContents.send.mock.calls.filter(([channel]) => channel === "ave:ask-user-question:request")).toHaveLength(1);
      if (change === "focus") {
        expect(current.webContents.send).toHaveBeenCalledWith("ave:ask-user-question:timeout", { requestId: card.id });
        expect(current.webContents.send).toHaveBeenCalledBefore(next.webContents.send);
      }
      expect(gate.resolve(answer, b)).toBe(true);
      await expect(pending).resolves.toEqual(answer);
    } finally {
      gate.disposeAll();
    }
  });

  it("sends an ask-user question to the window showing the session, not the focused one", async () => {
    const { AskUserQuestionGate } = await import("../ask-user-question-gate.js");
    const first = open();
    const second = open();
    first.emit("focus");
    appState.setSessionContentsLookup((sessionId) =>
      sessionId === "session-b" ? (second.webContents as never) : null);
    const gate = new AskUserQuestionGate(appState.resolveQuestionSurface, 60_000);

    void gate.ask({ questions: [{ question: "which?", choices: ["a", "b"] }] as never, sessionId: "session-b" });
    expect(second.webContents.send).toHaveBeenCalledWith(
      "ave:ask-user-question:request",
      expect.objectContaining({ sessionId: "session-b" }),
    );
    expect(first.webContents.send).not.toHaveBeenCalled();

    // A session no window shows goes to the window in use.
    second.webContents.send.mockClear();
    void gate.ask({ questions: [{ question: "other?", choices: ["a", "b"] }] as never, sessionId: "session-z" });
    expect(first.webContents.send).toHaveBeenCalledWith(
      "ave:ask-user-question:request",
      expect.objectContaining({ sessionId: "session-z" }),
    );
    expect(second.webContents.send).not.toHaveBeenCalled();

    const a = testSurface(first.webContents);
    const b = testSurface(second.webContents);
    expect(gate.listPending(a).map((req) => req.sessionId)).toEqual(["session-z"]);
    expect(gate.listPending(b).map((req) => req.sessionId)).toEqual(["session-b"]);
    gate.disposeAll();
    expect(gate.listPending(b)).toEqual([]);
  });

  it("quits from the last window only when the close preference says quit", () => {
    appState.setServices({
      settingsService: { getAll: () => ({ system: { closeBehavior: "quit" }, appearance: { ...DEFAULT_APPEARANCE, mode: "system" } }) },
    } as never);
    const first = open();
    const second = open();
    expect(second.close()).toBe(true);
    expect(electronMock.app.quit).not.toHaveBeenCalled();
    expect(first.close()).toBe(false);
    expect(electronMock.app.quit).toHaveBeenCalledOnce();
  });

  it("an explicit New Window opens another window beside a visible one but brings back a hidden-only app", () => {
    appState.setRendererReloadReady(true);
    try {
      const first = open();
      openNewMainWindow("tray-new-window");
      expect(getAppWindows()).toHaveLength(2);

      // Close the second (destroyed) and the first to the tray (hidden).
      expect((getAppWindows()[1] as unknown as FakeWindow).close()).toBe(true);
      expect(first.close()).toBe(false);
      expect(first.isVisible()).toBe(false);

      openNewMainWindow("tray-new-window");
      expect(getAppWindows()).toEqual([first]);
      expect(first.isVisible()).toBe(true);
    } finally {
      appState.setRendererReloadReady(false);
    }
  });

  it("a relaunch brings the primary window back instead of opening another", () => {
    appState.setRendererReloadReady(true);
    try {
      const first = open();
      const second = open();
      // The secondary window is the one in use; a relaunch still surfaces the primary.
      expect(appState.getMainWindow()).toBe(second);
      for (const win of [first, second]) { win.show.mockClear(); win.focus.mockClear(); }
      for (let i = 0; i < 5; i += 1) showOrCreatePrimaryMainWindow("second-instance");
      expect(getAppWindows()).toEqual([first, second]);
      expect(first.show).toHaveBeenCalled();
      expect(first.focus).toHaveBeenCalled();
      expect(second.focus).not.toHaveBeenCalled();

      // Hidden to the tray, the primary is restored rather than replaced.
      expect(second.close()).toBe(true);
      expect(first.close()).toBe(false);
      showOrCreatePrimaryMainWindow("second-instance");
      expect(getAppWindows()).toEqual([first]);
      expect(first.isVisible()).toBe(true);
    } finally {
      appState.setRendererReloadReady(false);
    }
  });

  it("a relaunch after the primary closed opens one fresh primary beside the secondary, once", () => {
    appState.setRendererReloadReady(true);
    try {
      const first = open();
      const second = open();
      expect(first.close()).toBe(true);
      for (let i = 0; i < 3; i += 1) showOrCreatePrimaryMainWindow("second-instance");
      const windows = getAppWindows();
      expect(windows).toHaveLength(2);
      expect(windows[0]).toBe(second);
      expect(appState.getPrimaryMainWindow()).toBe(windows[1]);
      // The fresh primary loads the bare document: it resumes the primary conversation.
      expect((windows[1] as unknown as FakeWindow).loadFile).toHaveBeenCalled();
      expect(((windows[1] as unknown as FakeWindow).loadFile.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toBeUndefined();
    } finally {
      appState.setRendererReloadReady(false);
    }
  });

  it("loads a secondary window's document with the role query and the primary's bare", async () => {
    const first = open();
    const second = open();
    await loadMainInterface(first as never, "test");
    await loadMainInterface(second as never, "test");
    expect(first.loadFile).toHaveBeenCalledWith(expect.stringMatching(/index\.html$/), undefined);
    expect(second.loadFile).toHaveBeenCalledWith(
      expect.stringMatching(/index\.html$/),
      { query: { aveWindow: "secondary" } },
    );
  });

  it("asks the loaded page whether the app shell was drawn", async () => {
    const win = open();
    const executeJavaScript = vi.fn(async () => undefined);
    Object.assign(win.webContents, { executeJavaScript });
    await loadMainInterface(win as never, "test");
    expect(executeJavaScript).toHaveBeenCalledExactlyOnceWith(APP_SHELL_DRAWN_SCRIPT);
    expect(executeJavaScript).toHaveBeenCalledAfter(win.loadFile);
  });

  it("lets a main window navigate only to the app document", () => {
    const win = open();
    const willNavigate = win.contentsListeners.get("will-navigate")![0]!;
    const navigate = (url: string) => {
      const event = { url, preventDefault: vi.fn() };
      willNavigate(event);
      return event.preventDefault.mock.calls.length === 0;
    };
    expect(navigate(rendererIndexUrl())).toBe(true);
    expect(navigate(`${rendererIndexUrl()}?aveWindow=secondary`)).toBe(true);
    expect(navigate(`${rendererIndexUrl()}?aveWindow=primary`)).toBe(false);
    expect(navigate(`${rendererIndexUrl()}?aveWindow=secondary#x`)).toBe(false);
    expect(navigate("file:///tmp/evil.html")).toBe(false);
    expect(navigate("https://example.com/")).toBe(false);
  });
});
