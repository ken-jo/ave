import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
// Release services must have no side effects until the user opts in.
import { afterEach, beforeEach, describe, it, expect, vi, onTestFinished } from "vitest";
import { setAppRelaunchRequested } from "../app-relaunch-state.js";
import { createRequire } from "node:module";
import { relaunchDesktopHost } from "../../boot/desktop-relaunch.js";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

import { createAutoUpdater, type AutoUpdaterDeps, type UpdaterLike } from "../auto-updater.js";
import { startCrashReporter } from "../crash-reporter.js";
import { TelemetryService } from "../telemetry.js";
import {
  clearAppUpdateInstallRequested,
  isAppUpdateInstallRequested,
} from "../app-update-install-intent.js";
import {
  hasPluginInstallInFlight,
  withPluginInstallLock,
} from "../../plugins/install-lifecycle.js";
import { foreignFrameEvent, useTempDirs } from "../../__tests__/test-helpers.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

const signing = vi.hoisted(() => vi.fn<(file: string, args: string[], options: import("node:child_process").ExecFileOptions,
  done: (error: Error | null, stdout: string, stderr: string) => void) => void>());
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), execFile: signing }));
vi.mock("electron", async (original) => ({ ...await original<typeof import("electron")>(), app: { getPath: () => process.execPath } }));

function fakeWindow() {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  return {
    sent,
    win: {
      isDestroyed: () => false,
      webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) }
    } as unknown as import("electron").BrowserWindow
  };
}

function fakeUpdater() {
  const listeners: Record<string, Array<(...p: unknown[]) => void>> = {};
  const u = {
    checks: 0,
    downloads: 0,
    installs: 0,
    autoDownload: undefined as boolean | undefined,
    autoInstallOnAppQuit: true,
    on(event: string, cb: (...p: unknown[]) => void) {
      (listeners[event] ??= []).push(cb);
    },
    async checkForUpdates() {
      u.checks += 1;
    },
    async downloadUpdate() {
      u.downloads += 1;
    },
    quitAndInstall() {
      u.installs += 1;
    },
    emit(e: string, ...p: unknown[]) {
      (listeners[e] ?? []).forEach((cb) => cb(...p));
    }
  };
  return u as unknown as UpdaterLike & {
    emit: (e: string, p: unknown) => void;
    checks: number;
    downloads: number;
    installs: number;
    autoDownload?: boolean;
    autoInstallOnAppQuit: boolean;
  };
}

function createTestAutoUpdater(
  mainWindow: BrowserWindow,
  updater: UpdaterLike,
  deps: Partial<Omit<AutoUpdaterDeps, "getWindows" | "getDialogParent" | "updaterFactory">> = {},
) {
  return createAutoUpdater({
    getWindows: () => [mainWindow],
    getDialogParent: () => mainWindow,
    isEnabled: () => true,
    updaterFactory: () => updater,
    // Stub signing and guide opening so unsigned runners can exercise self-install; fallback tests override these seams.
    client: { platform: "linux", arch: "x64" },
    canSelfInstall: () => true,
    openExternal: () => {},
    ...deps,
  });
}

function downloadedQuitHandler(updater: UpdaterLike) {
  const { BaseUpdater } = createRequire(import.meta.url)("electron-updater/out/BaseUpdater.js") as {
    BaseUpdater: { prototype: { addQuitHandler: (this: unknown) => void } };
  };
  let quit!: (exitCode: number) => void;
  const install = vi.fn();
  Object.assign(updater, { app: { onQuit: (handler: typeof quit) => { quit = handler; } },
    _logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, install, quitHandlerAdded: false, quitAndInstallCalled: false });
  BaseUpdater.prototype.addQuitHandler.call(updater);
  return { install, quit: () => quit(0) };
}

const HOST_RENDERER_URL = "file:///Applications/Ave.app/Contents/Resources/app.asar/dist/src/index.html";
const PLUGIN_SHELL_URL = "ave-mcp-app://s-66697874757265/proxy.html?t=fixture";

describe("macOS update architecture", () => {
  const armZip = { url: "Ave-2.0.0-arm64-mac.zip" };
  const intelZip = { url: "Ave-2.0.0-x64-mac.zip" };

  it.each([
    ["x64", armZip, "arm64"],
    ["arm64", intelZip, "x64"],
    ["arm64", { url: "https://updates.example/arm64-migration/Ave-2.0.0-x64-mac.zip" }, "x64"],
    ["x64", { url: "x64-migration/Ave-2.0.0-mac-arm64.zip" }, "arm64"],
  ] as const)("does not offer %s clients a ZIP for %s", async (arch, file, otherArch) => {
    const window = fakeWindow();
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(window.win, updater, {
      client: { platform: "darwin", arch }, getRunningVersion: () => "1.0.0",
    });
    await service.triggerCheck();
    updater.emit("update-available", {
      version: "2.0.0", files: [file, { url: `Ave-2.0.0-${arch}.dmg` }],
    });
    expect(window.sent).toEqual([]);
    expect(service._testOnly.getState()).toEqual({ kind: "idle" });
    await expect(service._testOnly.downloadNow()).resolves.toMatchObject({ ok: false });
    expect(updater.downloads, otherArch).toBe(0);
    service.stop();
  });

  const directoryArmZip = { url: "x64-migration/Ave-2.0.0-mac-arm64.zip" };
  const directoryIntelZip = { url: "https://updates.example/arm64-migration/Ave-2.0.0-mac-x64.zip" };

  it.each([
    ["arm64", armZip, intelZip],
    ["x64", intelZip, armZip],
    ["arm64", directoryArmZip, directoryIntelZip],
    ["x64", directoryIntelZip, directoryArmZip],
  ] as const)(
    "offers and selects only the client ZIP from a mixed feed on %s",
    async (arch, expected, other) => {
      const updater = fakeUpdater();
      const info = { version: "2.0.0", files: [other, expected] };
      const { MacUpdater } = createRequire(import.meta.url)("electron-updater/out/MacUpdater.js") as {
        MacUpdater: { filterFilesForArch<T>(files: T[], isArm64Mac: boolean): T[] };
      };
      const download = vi.spyOn(updater, "downloadUpdate").mockImplementation(async () => {
        // The download reads the same feed record the offer event delivered.
        expect(info.files).toEqual([expected]);
        const resolved = info.files.map(info => ({ info, url: new URL(info.url, "https://updates.example") }));
        expect(MacUpdater.filterFilesForArch(resolved, arch === "arm64")).toEqual(resolved);
      });
      const service = createTestAutoUpdater(fakeWindow().win, updater, {
        client: { platform: "darwin", arch }, getRunningVersion: () => "1.0.0",
      });
      await service.triggerCheck();
      updater.emit("update-available", info);
      expect(service._testOnly.getState()).toEqual({ kind: "available", version: "2.0.0" });
      await expect(service._testOnly.downloadNow()).resolves.toEqual({ ok: true });
      expect(download).toHaveBeenCalledOnce();
      service.stop();
    },
  );

  it("refuses a download when a later incompatible feed leaves an older offer visible", async () => {
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(fakeWindow().win, updater, {
      client: { platform: "darwin", arch: "arm64" }, getRunningVersion: () => "1.0.0",
    });
    await service.triggerCheck();
    updater.emit("update-available", { version: "2.0.0", files: [armZip] });
    updater.emit("update-available", { version: "2.0.1", files: [intelZip] });
    expect(service._testOnly.getState()).toEqual({ kind: "available", version: "2.0.0" });
    await expect(service._testOnly.downloadNow()).resolves.toMatchObject({ ok: false });
    expect(updater.downloads).toBe(0);
    service.stop();
  });

  it.each(["win32", "linux"] as const)("keeps the existing offer and download on %s", async (platform) => {
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(fakeWindow().win, updater, {
      client: { platform, arch: "x64" }, getRunningVersion: () => "1.0.0",
    });
    await service.triggerCheck();
    updater.emit("update-available", { version: "2.0.0" });
    expect(service._testOnly.getState()).toEqual({ kind: "available", version: "2.0.0" });
    await expect(service._testOnly.downloadNow()).resolves.toEqual({ ok: true });
    expect(updater.downloads).toBe(1);
    service.stop();
  });
});

describe("auto-updater", () => {
  afterEach(() => { setAppRelaunchRequested(false); });

  it("suppresses the dependency quit installer for a downloaded update during reserved relaunch", async () => {
    const { win } = fakeWindow();
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(win, updater);
    await service.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    const downloaded = downloadedQuitHandler(updater);
    try {
      setAppRelaunchRequested(true);
      relaunchDesktopHost({ relaunch: vi.fn(), quit: () => { service.stop(); downloaded.quit(); } } as never, false);
      expect(downloaded.install).not.toHaveBeenCalled();
      expect(updater.autoInstallOnAppQuit).toBe(false);
      expect(updater.installs).toBe(0);
    } finally {
      service.stop();
    }
  });

  it("keeps the dependency automatic installer active for an ordinary quit", async () => {
    const { win } = fakeWindow();
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(win, updater);
    try {
      await service.triggerCheck();
      updater.emit("update-downloaded", { version: "3.0.0" });
      const downloaded = downloadedQuitHandler(updater);
      downloaded.quit();
      expect(downloaded.install).toHaveBeenCalledExactlyOnceWith(true, false);
    } finally {
      service.stop();
    }
  });

  it("restores automatic installation when relaunch scheduling fails", async () => {
    const { win } = fakeWindow();
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(win, updater);
    await service.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    try {
      setAppRelaunchRequested(true);
      expect(updater.autoInstallOnAppQuit).toBe(false);
      setAppRelaunchRequested(false);
      expect(updater.autoInstallOnAppQuit).toBe(true);
    } finally {
      service.stop();
    }
  });

  it("refuses a downloaded update while relaunch is reserved", async () => {
    const { win } = fakeWindow();
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(win, updater);
    await service.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    setAppRelaunchRequested(true);
    await expect(service._testOnly.installNow()).resolves.toEqual({ ok: false, reason: "relaunch-in-progress" });
    expect(updater.installs).toBe(0);
    expect(isAppUpdateInstallRequested()).toBe(false);
  });

  beforeEach(() => {
    clearAppUpdateInstallRequested();
  });

  it("does not check when disabled", async () => {
    const { win } = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(win, u, { isEnabled: () => false });
    await svc.triggerCheck();
    expect(u.checks).toBe(0);
  });

  it("checks and broadcasts available state without downloading", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    expect(u.checks).toBe(1);
    // User-gated download contract: detection must NOT auto-download.
    expect(u.autoDownload).toBe(false);
    expect(u.downloads).toBe(0);
    u.emit("update-available", { version: "1.2.3" });
    expect(fw.sent[0]).toMatchObject({
      channel: "ave:update:state",
      payload: { kind: "available", version: "1.2.3" }
    });
    // Still no implicit download after the available event.
    expect(u.downloads).toBe(0);
  });

  it("broadcasts update state to every open main window, read live, skipping closed ones", async () => {
    const first = fakeWindow();
    const second = fakeWindow();
    let firstClosed = false;
    const firstWin = { ...first.win, isDestroyed: () => firstClosed } as unknown as BrowserWindow;
    let windows: BrowserWindow[] = [firstWin, second.win];
    const u = fakeUpdater();
    const svc = createAutoUpdater({
      client: { platform: "linux", arch: "x64" },
      getWindows: () => windows,
      getDialogParent: () => windows.at(-1) ?? null,
      isEnabled: () => true,
      updaterFactory: () => u,
      canSelfInstall: () => true,
      openExternal: () => {},
    });
    await svc.triggerCheck();
    u.emit("update-available", { version: "1.2.3" });
    expect(first.sent).toHaveLength(1);
    expect(second.sent).toHaveLength(1);

    // The window open at boot closes; the other keeps receiving state.
    firstClosed = true;
    u.emit("update-available", { version: "1.2.4" });
    expect(first.sent).toHaveLength(1);
    expect(second.sent.at(-1)).toMatchObject({ payload: { kind: "available", version: "1.2.4" } });
    windows = [second.win];
    u.emit("update-available", { version: "1.2.5" });
    expect(second.sent.at(-1)).toMatchObject({ payload: { version: "1.2.5" } });
  });

  it("swallows network errors silently", async () => {
    const fw = fakeWindow();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const u = fakeUpdater();
    u.checkForUpdates = async () => {
      throw new Error("ENOTFOUND");
    };
    const svc = createTestAutoUpdater(fw.win, u);
    await expect(svc.triggerCheck()).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it("start() is idempotent and does not stack timers", () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { isEnabled: () => false }); // disabled so initial triggerCheck is a no-op
    svc.start();
    svc.start();
    svc.start();
    svc.stop();
    // If start() stacked timers, stop() would leave dangling intervals — but we primarily assert no throw and no extra checks are made when disabled.
    expect(u.checks).toBe(0);
  });

  it("emits downloaded state on update-downloaded with version", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "9.9.9" });
    const last = fw.sent[fw.sent.length - 1]!;
    expect(last).toMatchObject({
      channel: "ave:update:state",
      payload: { kind: "downloaded", version: "9.9.9" }
    });
  });

  it("translates download-progress events into downloading state with percent", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-available", { version: "2.0.0" });
    u.emit("download-progress", { percent: 42.7, transferred: 100, total: 1000 });
    const progress = fw.sent[fw.sent.length - 1]!;
    expect(progress).toMatchObject({
      channel: "ave:update:state",
      payload: { kind: "downloading", version: "2.0.0", percent: 43 }
    });
  });

  it("downloadNow rejects when current state is not 'available'", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    // No update-available emitted yet — state is still { kind: "idle" }.
    const result = await svc._testOnly.downloadNow();
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("not-available");
    expect(u.downloads).toBe(0);
  });

  it("installNow rejects when current state is not 'downloaded'", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-available", { version: "3.0.0" });
    // Still in "available" — install must reject (download not finished).
    const result = await svc._testOnly.installNow();
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("not-downloaded");
    expect(u.installs).toBe(0);
  });

  it("installNow reports not-downloaded before plugin install interlock state", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-available", { version: "3.0.0" });

    let releasePluginInstall!: () => void;
    const pluginInstall = withPluginInstallLock(
      "meeting",
      async () =>
        new Promise<void>((resolve) => {
          releasePluginInstall = resolve;
        }),
    );

    await vi.waitFor(() => expect(releasePluginInstall).toBeTypeOf("function"));
    expect(hasPluginInstallInFlight()).toBe(true);

    const result = await svc._testOnly.installNow();

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("not-downloaded");
    expect(u.installs).toBe(0);
    expect(isAppUpdateInstallRequested()).toBe(false);

    releasePluginInstall();
    await pluginInstall;
    expect(hasPluginInstallInFlight()).toBe(false);
  });

  it("installNow invokes quitAndInstall when update is downloaded", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });
    const result = await svc._testOnly.installNow();
    expect(result.ok).toBe(true);
    expect(u.installs).toBe(1);
    expect(isAppUpdateInstallRequested()).toBe(true);
  });

  it("installNow rejects duplicate install attempts while updater handoff is in progress", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });

    const first = await svc._testOnly.installNow();
    const second = await svc._testOnly.installNow();

    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: false, reason: "install-in-progress" });
    expect(u.installs).toBe(1);
    expect(isAppUpdateInstallRequested()).toBe(true);
  });

  it("installNow rejects while a plugin install lifecycle is in progress", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });

    let releasePluginInstall!: () => void;
    const pluginInstall = withPluginInstallLock(
      "meeting",
      async () =>
        new Promise<void>((resolve) => {
          releasePluginInstall = resolve;
        }),
    );

    await vi.waitFor(() => expect(releasePluginInstall).toBeTypeOf("function"));
    expect(hasPluginInstallInFlight()).toBe(true);
    const result = await svc._testOnly.installNow();

    expect(result).toEqual({ ok: false, reason: "plugin-install-in-progress" });
    expect(u.installs).toBe(0);
    expect(isAppUpdateInstallRequested()).toBe(false);

    releasePluginInstall();
    await pluginInstall;
    expect(hasPluginInstallInFlight()).toBe(false);
  });

  it("bounds and caches the signing probe and refuses partial output on timeout", async () => {
    const updater = fakeUpdater();
    signing.mockClear();
    const openExternal = vi.fn();
    const svc = createTestAutoUpdater(fakeWindow().win, updater, {
      client: { platform: "darwin", arch: "arm64" }, canSelfInstall: undefined, openExternal,
    });
    await svc.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    const pending = svc._testOnly.installNow();
    expect(signing).toHaveBeenCalledWith("/usr/bin/codesign", ["-dv", "--verbose=2", process.execPath],
      expect.objectContaining({ timeout: TOOL_TIMEOUT_POLICY.globalCeilingMs }), expect.any(Function));
    expect(openExternal).not.toHaveBeenCalled();
    await expect(svc._testOnly.installNow()).resolves.toEqual({ ok: false, reason: "install-in-progress" });
    signing.mock.calls[0][3](new Error("timed out"), "", "Authority=Developer ID Application");
    await expect(pending).resolves.toEqual({ ok: false, reason: "manual-install-required" });
    await expect(svc._testOnly.installNow()).resolves.toEqual({ ok: false, reason: "manual-install-required" });
    expect(signing).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(updater.installs).toBe(0);
  });

  it("hands off once when the downloaded version stays eligible during signing", async () => {
    const updater = fakeUpdater();
    // The production probe caches its result for the lifetime of the module.
    vi.resetModules();
    signing.mockClear();
    const { createAutoUpdater: createFreshUpdater } = await import("../auto-updater.js");
    const svc = createFreshUpdater({
      getWindows: () => [], getDialogParent: () => null, isEnabled: () => true, updaterFactory: () => updater,
      client: { platform: "darwin", arch: "arm64" },
    });
    await svc.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    const pending = svc._testOnly.installNow();
    expect(updater.installs).toBe(0);
    expect(signing).toHaveBeenCalledOnce();
    signing.mock.calls[0][3](null, "", "Executable=/app\nAuthority=Developer ID Application: Example\n");
    await expect(pending).resolves.toEqual({ ok: true });
    expect(updater.installs).toBe(1);
  });

  it.each([
    { changes: ["relaunch"], reason: "relaunch-in-progress" },
    { changes: ["replacement"], reason: "update-check-failed" },
    { changes: ["same-version replacement"], reason: "update-check-failed" },
    { changes: ["skip"], reason: "not-downloaded (state=idle)" },
    { changes: ["plugin"], reason: "plugin-install-in-progress" },
    { changes: ["stop"], reason: "update-check-failed" },
    { changes: ["error"], reason: "update-check-failed" },
    { changes: ["persisted skip"], reason: "update-skipped" },
    { changes: ["stop", "relaunch"], reason: "update-check-failed" },
    { changes: ["relaunch", "skip"], reason: "relaunch-in-progress" },
    { changes: ["skip", "plugin"], reason: "not-downloaded (state=idle)" },
    { changes: ["running version", "plugin"], reason: "update-check-failed" },
    { changes: ["plugin", "persisted skip"], reason: "plugin-install-in-progress" },
    { changes: ["replacement", "plugin"], reason: "plugin-install-in-progress" },
  ])("rechecks $changes before using a pending signature", async ({ changes, reason }) => {
    const updater = fakeUpdater();
    const signature = deferred<boolean>();
    const openExternal = vi.fn();
    let skipped: string | undefined;
    let running = "2.0.0";
    const svc = createTestAutoUpdater(fakeWindow().win, updater, {
      canSelfInstall: () => signature.promise, openExternal,
      getSkippedVersion: () => skipped, getRunningVersion: () => running,
    });
    await svc.triggerCheck();
    updater.emit("update-downloaded", { version: "3.0.0" });
    const pending = svc._testOnly.installNow();
    const finish = deferred<void>();
    let plugin: Promise<unknown> | undefined;
    try {
      if (changes.includes("persisted skip")) skipped = "3.0.0";
      if (changes.includes("running version")) running = "3.0.0";
      if (changes.includes("relaunch")) setAppRelaunchRequested(true);
      if (changes.includes("replacement")) updater.emit("update-downloaded", { version: "3.1.0" });
      if (changes.includes("same-version replacement")) updater.emit("update-downloaded", { version: "3.0.0" });
      if (changes.includes("skip")) await svc._testOnly.skipVersion();
      if (changes.includes("stop")) svc.stop();
      if (changes.includes("error")) updater.emit("error", new Error("update failed"));
      if (changes.includes("plugin")) {
        expect(isAppUpdateInstallRequested()).toBe(false);
        plugin = withPluginInstallLock("signing-test", () => finish.promise);
        await vi.waitFor(() => expect(hasPluginInstallInFlight()).toBe(true));
      }
      signature.resolve(true);
      await expect(pending).resolves.toEqual({ ok: false, reason });
      expect(updater.installs).toBe(0);
      expect(isAppUpdateInstallRequested()).toBe(false);
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await plugin;
    }
  });

  it("installNow opens the update guide + returns manual-install-required when quitAndInstall throws", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    u.quitAndInstall = () => {
      throw new Error("quit failed");
    };
    const opened: string[] = [];
    const svc = createTestAutoUpdater(fw.win, u, { openExternal: (url) => opened.push(url) });
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });
    const result = await svc._testOnly.installNow();
    // Reactive safety net: a throwing quitAndInstall must not leave a dead button — it opens the homepage guide and signals manual install.
    expect(result).toEqual({ ok: false, reason: "manual-install-required" });
    expect(opened).toEqual(["https://ave.agent-connector.ai"]);
    expect(isAppUpdateInstallRequested()).toBe(false);
  });

  it("installNow opens the update guide instead of quitAndInstall on an unsigned build", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const opened: string[] = [];
    const svc = createTestAutoUpdater(fw.win, u, { canSelfInstall: () => false, openExternal: (url) => opened.push(url) });
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });
    const result = await svc._testOnly.installNow();
    // Proactive: an unsigned macOS build can't self-install, so quitAndInstall is never attempted — open the guide and tell the renderer.
    expect(result).toEqual({ ok: false, reason: "manual-install-required" });
    expect(u.installs).toBe(0);
    expect(opened).toEqual(["https://ave.agent-connector.ai"]);
    expect(isAppUpdateInstallRequested()).toBe(false);
  });

  it("skipVersion persists the current app update and hides only that exact version", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    let skippedVersion: string | undefined;
    const svc = createTestAutoUpdater(fw.win, u, {
      getSkippedVersion: () => skippedVersion,
      setSkippedVersion: async (version) => {
        skippedVersion = version;
      },
    });
    await svc.triggerCheck();

    u.emit("update-available", { version: "3.0.0" });
    expect(svc._testOnly.getState()).toEqual({ kind: "available", version: "3.0.0" });

    const result = await svc._testOnly.skipVersion();

    expect(result).toEqual({ ok: true });
    expect(skippedVersion).toBe("3.0.0");
    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });

    u.emit("update-available", { version: "3.0.0" });
    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
    expect(fw.sent[fw.sent.length - 1]?.payload).toEqual({ kind: "idle" });

    u.emit("update-available", { version: "3.0.1" });
    expect(svc._testOnly.getState()).toEqual({ kind: "available", version: "3.0.1" });
  });

  it("refuses a feed version that is older than the running build", async () => {
    // Measured on a v0.9.0 install: the feed reported 0.8.0 as its latest and the badge offered it. `allowDowngrade = false` did not prevent that, so the
    // host compares against its own version instead of trusting the feed.
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "0.9.0" });
    await svc.triggerCheck();

    u.emit("update-available", { version: "0.8.0" });

    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
    expect(fw.sent[fw.sent.length - 1]?.payload).toEqual({ kind: "idle" });
  });

  it("refuses a feed version equal to the running build", async () => {
    // "Not strictly newer" is the rule, not "not older": re-offering the build already installed is the same dead-end for the user.
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "0.9.0" });
    await svc.triggerCheck();

    u.emit("update-available", { version: "0.9.0" });

    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
  });

  it("pins the stable channel and refuses a dev version with a newer core", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "0.15.0" });
    await svc.triggerCheck();
    expect(u.channel).toBe("latest");
    expect(u.allowPrerelease).toBe(false);

    const version = "0.16.0-dev.20261218.g0123456789";
    u.emit("update-available", { version });
    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
    u.emit("update-downloaded", { version });
    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });

    u.emit("update-available", { version: "0.16.0" });
    expect(svc._testOnly.getState()).toEqual({ kind: "available", version: "0.16.0" });
  });

  it.each([
    ["2.0.0+build.7", { kind: "available", version: "2.0.0+build.7" }],
    ["2.0.0+build-7", { kind: "available", version: "2.0.0+build-7" }],
    ["1.0.0+build.7", { kind: "idle" }],
    ["9.0.0-dev.x", { kind: "idle" }],
  ])("checks stable eligibility and precedence for %s", async (version, state) => {
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(fakeWindow().win, updater, { getRunningVersion: () => "1.0.0" });
    onTestFinished(service.stop);
    await service.triggerCheck();
    updater.emit("update-available", { version });
    expect(service._testOnly.getState()).toEqual(state);
  });

  it("answers a proxy question, so a check cannot wait for ever", async () => {
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(fakeWindow().win, updater);
    onTestFinished(service.stop);
    await service.triggerCheck();
    const answer = vi.fn();
    const { emit } = updater as unknown as { emit: (event: string, auth: unknown, respond: () => void) => void };
    emit("login", {}, answer);
    expect(answer).toHaveBeenCalledExactlyOnceWith();
  });

  it("signs its own session in to the proxy before a check and before a download, and asks nothing when that fails", async () => {
    const calls: string[] = [];
    const netSession = {} as Electron.Session;
    const updater = Object.assign(fakeUpdater(), { netSession,
      checkForUpdates: async () => { calls.push("check"); updater.emit("update-available", { version: "9.0.0", files: [] }); },
      downloadUpdate: async () => { calls.push("download"); } });
    const signInToProxy = vi.fn(async (session: Electron.Session) => { expect(session).toBe(netSession); calls.push("sign in"); });
    const service = createTestAutoUpdater(fakeWindow().win, updater, { signInToProxy });
    onTestFinished(service.stop);
    await service.triggerCheck();
    await service._testOnly.downloadNow();
    expect(calls).toEqual(["sign in", "check", "sign in", "download"]);
    signInToProxy.mockRejectedValue(new Error("refused"));
    expect(await service._testOnly.downloadNow()).toMatchObject({ ok: false });
    await service.triggerCheck();
    expect(calls).toHaveLength(4);
  });

  it("retries only the stable candidate when its download fails after a concurrent prerelease offer", async () => {
    const { NsisUpdater } = createRequire(import.meta.url)("electron-updater/out/NsisUpdater.js") as {
      NsisUpdater: new (options: null, app: { version: string }) => UpdaterLike & {
        doCheckForUpdates: () => Promise<{ isUpdateAvailable: boolean }>;
        dispatchUpdateDownloaded: (info: { version: string }) => void;
      };
    };
    const updater = new NsisUpdater(null, { version: "1.0.0" });
    const stable = { version: "2.0.0", files: [{ url: "stable.exe" }] };
    const prerelease = { version: "9.0.0-dev.20261218.g0123456789", files: [{ url: "dev.exe" }] };
    const offers = vi.fn().mockResolvedValueOnce(stable).mockResolvedValueOnce(prerelease);
    const downloadedVersions: string[] = [];
    const failedDownload = deferred<Error>();
    Object.assign(updater, {
      checkForUpdates: () => updater.doCheckForUpdates(),
      getUpdateInfoAndProvider: async () => ({ info: await offers(), provider: {} }),
      computeRequestHeaders: () => ({}),
      isUserWithinRollout: () => true,
      doDownloadUpdate: async ({ updateInfoAndProvider }: { updateInfoAndProvider: { info: typeof stable } }) => {
        const { info } = updateInfoAndProvider;
        downloadedVersions.push(info.version);
        if (info === stable) throw await failedDownload.promise;
        updater.dispatchUpdateDownloaded(info);
        return { updateFile: "dev.exe" };
      },
    });
    const service = createTestAutoUpdater(fakeWindow().win, updater, {
      client: { platform: "win32", arch: "x64" }, getRunningVersion: () => "1.0.0",
    });
    onTestFinished(service.stop);
    const quitHandler = downloadedQuitHandler(updater);
    const acceptedOffer = vi.fn();
    updater.on("update-available", acceptedOffer);
    await service.triggerCheck();
    const download = service._testOnly.downloadNow();
    expect(downloadedVersions).toEqual([stable.version]);
    await service.triggerCheck();
    failedDownload.resolve(new Error("stable download failed"));
    await expect(download).resolves.toMatchObject({ ok: false });
    await expect(service._testOnly.downloadNow()).resolves.toMatchObject({ ok: false });
    expect(acceptedOffer).toHaveBeenCalledExactlyOnceWith(stable);
    expect(service._testOnly.getState()).toEqual({ kind: "available", version: stable.version });
    expect(downloadedVersions).toEqual([stable.version, stable.version]);
    quitHandler.quit();
    expect(quitHandler.install).not.toHaveBeenCalled();
  });

  it("keeps a replacement offer when the previous download fails", async () => {
    const updater = fakeUpdater();
    const service = createTestAutoUpdater(fakeWindow().win, updater, { getRunningVersion: () => "1.0.0" });
    onTestFinished(service.stop);
    const failedDownload = deferred<Error>();
    updater.downloadUpdate = async () => { throw await failedDownload.promise; };
    await service.triggerCheck();
    updater.emit("update-available", { version: "2.0.0" });
    const download = service._testOnly.downloadNow();
    updater.emit("update-available", { version: "3.0.0" });
    failedDownload.resolve(new Error("stable download failed"));
    await expect(download).resolves.toMatchObject({ ok: false });
    expect(service._testOnly.getState()).toEqual({ kind: "available", version: "3.0.0" });
  });

  it("refuses an older version that arrives already downloaded", async () => {
    // Both offers reach the user through the same broadcast, so the comparison lives there rather than on the available event alone.
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "0.9.0" });
    await svc.triggerCheck();

    u.emit("update-downloaded", { version: "0.8.0" });

    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
  });

  it("refuses every offer when the running version cannot be compared", async () => {
    // `getAveAppVersion()` resolves to the "unknown" sentinel when the app's own package.json cannot be read. An update that cannot be SHOWN to be newer is
    // not one to put in front of the user.
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "unknown" });
    await svc.triggerCheck();

    u.emit("update-available", { version: "9.9.9" });

    expect(svc._testOnly.getState()).toEqual({ kind: "idle" });
  });

  it("still offers a version that is genuinely newer than the running build", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { getRunningVersion: () => "0.9.0" });
    await svc.triggerCheck();

    u.emit("update-available", { version: "0.9.1" });

    expect(svc._testOnly.getState()).toEqual({ kind: "available", version: "0.9.1" });
  });

  it("install IPC rejects plugin shell senders and audits the attempt", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const fw = fakeWindow();
    const u = fakeUpdater();

    const svc = createTestAutoUpdater(fw.win, u, { confirmInstallForTest: async () => true });
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });

    const result = await svc._testOnly.ipcInstallNow(foreignFrameEvent(PLUGIN_SHELL_URL));

    expect(result).toEqual({ ok: false, reason: "unauthorized-frame" });
    expect(u.installs).toBe(0);
    expect(capture.events).toContainEqual({ event: "ipc_sender_refused", channel: "ave:update:install-now" });
  });

  it("download IPC rejects missing sender frames before mutating updater state", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const fw = fakeWindow();
    const u = fakeUpdater();

    const svc = createTestAutoUpdater(fw.win, u, {  });
    await svc.triggerCheck();
    u.emit("update-available", { version: "3.0.0" });

    const result = await svc._testOnly.ipcDownloadNow({} as IpcMainInvokeEvent);

    expect(result).toEqual({ ok: false, reason: "unauthorized-frame" });
    expect(u.downloads).toBe(0);
    expect(capture.events).toContainEqual({ event: "ipc_sender_refused", channel: "ave:update:download-now" });
  });

  it("install IPC owns native confirmation and does not install when canceled", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { confirmInstallForTest: async () => false });
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });

    const result = await svc._testOnly.ipcInstallNow(foreignFrameEvent(HOST_RENDERER_URL));

    expect(result).toEqual({ ok: false, reason: "not-confirmed" });
    expect(u.installs).toBe(0);
    expect(isAppUpdateInstallRequested()).toBe(false);
  });

  it("install IPC applies the update only after trusted sender and main confirmation", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u, { confirmInstallForTest: async () => true });
    await svc.triggerCheck();
    u.emit("update-downloaded", { version: "3.0.0" });

    const result = await svc._testOnly.ipcInstallNow(foreignFrameEvent(HOST_RENDERER_URL));

    expect(result).toEqual({ ok: true });
    expect(u.installs).toBe(1);
    expect(isAppUpdateInstallRequested()).toBe(true);
  });

  it("reverts to 'available' when downloadUpdate rejects (user can retry)", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    u.downloadUpdate = async () => {
      throw new Error("ENETUNREACH");
    };
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    u.emit("update-available", { version: "4.0.0" });
    const result = await svc._testOnly.downloadNow();
    expect(result.ok).toBe(false);
    // Final state should be back to "available" so the badge invites a retry, not stuck spinning on a "downloading" pill with no progress events.
    const last = fw.sent[fw.sent.length - 1]!;
    expect(last.payload).toMatchObject({ kind: "available", version: "4.0.0" });
  });

  it("drops download-progress events when state is neither 'downloading' nor 'available'", async () => {
    const fw = fakeWindow();
    const u = fakeUpdater();
    const svc = createTestAutoUpdater(fw.win, u);
    await svc.triggerCheck();
    // State is still idle — a stray progress event (delta probe, blockmap fetch) MUST NOT promote the badge to "downloading" with version="" because the
    // tooltip would render "v 다운로드 중 — N%" (broken).
    const before = fw.sent.length;
    u.emit("download-progress", { percent: 10, transferred: 1, total: 10 });
    expect(fw.sent.length).toBe(before);
  });
});

describe("crash-reporter", () => {
  const createUserDataRoot = useTempDirs("ave-crash-");

  it("creates local dump dir and does not upload by default", () => {
    const userData = createUserDataRoot();
    const started: Array<{ uploadToServer?: boolean }> = [];
    const pathsSet: string[] = [];
    const handle = startCrashReporter({
      userDataPath: userData,
      telemetry: { enabled: false, crashReportingEnabled: false },
      remoteReporting: true,
      allowlistEnv: "dumps.example.com",
      crashReporter: { start: (opts) => started.push(opts), setUploadToServer: vi.fn() },
      setCrashDumpsPath: (p) => pathsSet.push(p),
    });
    expect(handle.started).toBe(true);
    expect(started[0]?.uploadToServer).toBe(false);
    expect(handle.dumpDir).toMatch(/crash-dumps$/);
    // dumpDir derives from userDataPath (not homedir) for predictable sandboxing.
    expect(handle.dumpDir.startsWith(userData)).toBe(true);
    // And Electron's crashDumps path is overridden BEFORE reporter.start().
    expect(pathsSet).toEqual([handle.dumpDir]);
  });

  it("enables upload when user opts in", () => {
    const userData = createUserDataRoot();
    const started: Array<{ uploadToServer?: boolean; submitURL?: string }> = [];
    startCrashReporter({
      userDataPath: userData,
      telemetry: {
        enabled: false,
        crashReportingEnabled: true,
        crashReportEndpoint: "https://dumps.example.com/submit"
      },
      remoteReporting: true,
      allowlistEnv: "dumps.example.com",
      crashReporter: { start: (opts) => started.push(opts), setUploadToServer: vi.fn() },
    });
    expect(started[0]?.uploadToServer).toBe(true);
    expect(started[0]?.submitURL).toBe("https://dumps.example.com/submit");
  });

  it("withdraws crash upload consent immediately without restarting", () => {
    const setUploadToServer = vi.fn();
    const telemetry = { enabled: true, level: "all" as const, crashReportingEnabled: true, crashReportEndpoint: "https://dumps.example.com/submit" };
    const handle = startCrashReporter({ userDataPath: createUserDataRoot(), telemetry, remoteReporting: true, allowlistEnv: "dumps.example.com", crashReporter: { start: vi.fn(), setUploadToServer } });
    handle.updateSettings({ ...telemetry, level: "off", enabled: false, crashReportingEnabled: false });
    expect(setUploadToServer).toHaveBeenCalledWith(false);
  });

  it("refuses unauthorized native crash destinations even when consent is enabled", () => {
    const start = vi.fn();
    startCrashReporter({ userDataPath: createUserDataRoot(), telemetry: { enabled: true, level: "all", crashReportingEnabled: true, crashReportEndpoint: "http://dumps.example.com/submit" }, remoteReporting: true, allowlistEnv: "dumps.example.com", crashReporter: { start, setUploadToServer: vi.fn() } });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ uploadToServer: false, submitURL: undefined }));
  });

  it("does not widen legacy crash consent after migration", () => {
    const start = vi.fn();
    startCrashReporter({ userDataPath: createUserDataRoot(), telemetry: { enabled: true, level: "all", crashReportingEnabled: false, crashReportEndpoint: "https://dumps.example.com/submit" }, remoteReporting: true, allowlistEnv: "dumps.example.com", crashReporter: { start, setUploadToServer: vi.fn() } });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ uploadToServer: false }));
  });

  it("keeps local dumps but sends nothing when the launch has no remote reporting", () => {
    // A headless one-shot run. Both remote paths are opted IN through settings here, so the only thing that can be closing them is the launch itself.
    const userData = createUserDataRoot();
    const started: Array<{ uploadToServer?: boolean; submitURL?: string }> = [];
    const pathsSet: string[] = [];
    const handle = startCrashReporter({
      userDataPath: userData,
      telemetry: {
        enabled: true,
        crashReportingEnabled: true,
        crashReportEndpoint: "https://dumps.example.com/submit",
      },
      remoteReporting: false,
      crashReporter: { start: (opts) => started.push(opts), setUploadToServer: vi.fn() },
      setCrashDumpsPath: (p) => pathsSet.push(p),
    });
    expect(handle.started).toBe(true);
    expect(pathsSet).toEqual([handle.dumpDir]);
    expect(started[0]?.uploadToServer).toBe(false);
    expect(started[0]?.submitURL).toBeUndefined();
  });
});

describe("telemetry", () => {
  it("is inactive by default and track() is a no-op", async () => {
    const svc = new TelemetryService({
      settings: () => ({ enabled: false }),
      fetchImpl: unusedNetworkFetch,
    });
    expect(svc.isActive()).toBe(false);
    svc.track("app_start");
    await svc.flush();
  });

  it("buffers events and posts v:1 shape when enabled", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: JSON.parse(init?.body ?? "{}") });
      return { ok: true } as Response;
    }) as unknown as typeof fetch;

    const svc = new TelemetryService({
      settings: () => ({ enabled: true, endpoint: "https://t.example/ingest" }),
      appVersion: "9.9.9",
      fetchImpl,
      allowlistEnv: "t.example"
    });
    svc.track("app_start");
    svc.track("chat_turn", { durMs: 1234 });
    await svc.flush();

    expect(calls).toHaveLength(1);
    const body = calls[0].body as {
      events: Array<{ v: number; name: string; sid: string; appVersion: string }>;
    };
    expect(body.events).toHaveLength(2);
    expect(body.events[0].v).toBe(1);
    expect(body.events[0].name).toBe("app_start");
    // sid must be a 16-hex hash — no UUID / PII leakage.
    expect(body.events[0].sid).toMatch(/^[a-f0-9]{16}$/);
    expect(body.events[1].name).toBe("chat_turn");
  });

  it("does not flush when endpoint is empty", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return { ok: true } as Response;
    }) as unknown as typeof fetch;
    const svc = new TelemetryService({
      settings: () => ({ enabled: true, endpoint: "" }),
      fetchImpl
    });
    svc.track("app_start");
    await svc.flush();
    expect(calls).toEqual([]);
  });

  it("re-queues batch on non-ok HTTP instead of losing events", async () => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      return { ok: false, status: 500 } as Response;
    }) as unknown as typeof fetch;
    const svc = new TelemetryService({
      settings: () => ({ enabled: true, endpoint: "https://t.example/ingest" }),
      fetchImpl,
      allowlistEnv: "t.example"
    });
    svc.track("app_start");
    await svc.flush();
    // Queue preserved — next flush retries the same event.
    await svc.flush();
    expect(attempts).toBe(2);
  });

  it("honors live settings accessor (opt-out mid-session)", () => {
    let enabled = true;
    const svc = new TelemetryService({
      settings: () => ({ enabled, endpoint: "https://t.example/ingest" }),
      fetchImpl: unusedNetworkFetch,
      allowlistEnv: "t.example"
    });
    expect(svc.isActive()).toBe(true);
    enabled = false;
    expect(svc.isActive()).toBe(false);
  });
});
