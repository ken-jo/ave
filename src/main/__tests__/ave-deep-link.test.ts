import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAveProtocolUri } from "../ave-protocol.js";
import { releaseDeferredGitMarketplaceLink, setPendingGitMarketplaceLink, takePendingGitMarketplaceLink } from "../app-state.js";
import { holdMainWindowForExplicitShow, showMainWindowAfterLoad, showMainWindow as showWindow } from "../main-window-presentation.js";
import type { MainWindow } from "../main-window-host.js";

const electronApp = vi.hoisted(() => ({ isPackaged: false }));
vi.mock("electron", () => ({ app: electronApp }));
const warn = vi.fn();
vi.mock("../../lib/logger.js", () => ({
  createLogger: () => ({ info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn(), debug: vi.fn() }),
}));
const sendToWindow = vi.fn();
vi.mock("../../ipc/safe-send.js", () => ({ sendToWindow: (...a: unknown[]) => sendToWindow(...a) }));
const emitEvent = vi.fn();
vi.mock("../../boot/types.js", () => ({ emitEvent: (...a: unknown[]) => emitEvent(...a) }));
const activateInlineSettings = vi.fn();
const activateInlineSettingsInWindow = vi.fn();
vi.mock("../app-menu.js", () => ({
  activateInlineSettings: (...a: unknown[]) => activateInlineSettings(...a),
  activateInlineSettingsInWindow: (...a: unknown[]) => activateInlineSettingsInWindow(...a),
}));
const getMainWindow = vi.fn();
const getServices = vi.fn();
const setPendingAveUri = vi.fn();
let lifetime = new AbortController();
vi.mock("../app-state.js", async (original) => {
  const state = await original<typeof import("../app-state.js")>();
  return {
    ...state,
    getMarketplaceLifetime: () => lifetime,
    getMainWindow: (...a: unknown[]) => getMainWindow(...a),
    getServices: (...a: unknown[]) => getServices(...a),
    setPendingAveUri: (...a: unknown[]) => setPendingAveUri(...a),
    setPendingGitMarketplaceLink: vi.fn(state.setPendingGitMarketplaceLink),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  electronApp.isPackaged = false;
  lifetime = new AbortController();
  releaseDeferredGitMarketplaceLink();
  takePendingGitMarketplaceLink();
});

describe("second-instance deep links", () => {
  const source = readFileSync("src/main.ts", "utf8");
  const start = source.indexOf('app.on("second-instance"');
  const registration = source.slice(start, source.indexOf("\n  });", start) + "\n  });".length);
  const code = "abcdefghijklmnop1234";
  const authUri = `ave://plugin-auth/calendar?code=${code}`;
  const marketplaceUrl = "https://example.com/catalog.git";
  const marketplaceUri = `ave://marketplace/add?url=${encodeURIComponent(marketplaceUrl)}`;
  const marketplaceLink = { action: "add", url: marketplaceUrl };

  async function relaunch(argv: string[], additionalData: unknown, packaged = false) {
    const { handleAveUri, aveDevLog } = await import("../ave-deep-link.js");
    const on = vi.fn<(event: string, handler: (...args: unknown[]) => void) => void>();
    const win = {
      isDestroyed: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      moveTop: vi.fn(),
      webContents: { focus: vi.fn() },
    };
    const mainWindow = win as unknown as MainWindow;
    holdMainWindowForExplicitShow(mainWindow);
    const showMainWindow = vi.fn(showWindow);
    const showOrCreatePrimaryMainWindow = vi.fn(() => showWindow(mainWindow));
    electronApp.isPackaged = packaged;
    getServices.mockReturnValue({});
    getMainWindow.mockReturnValue(win);
    // Run the actual registration with the real parser and dispatcher without booting the entry point.
    const register = new Function("app", "bootLaunch", "aveDevLog", "findAveProtocolUri", "handleAveUri",
      "getMainWindow", "showMainWindow", "showOrCreatePrimaryMainWindow", "HIDDEN_LAUNCH_ARG", registration);
    register({ ...electronApp, on }, "interactive", aveDevLog, findAveProtocolUri, handleAveUri,
      getMainWindow, showMainWindow, showOrCreatePrimaryMainWindow, "--hidden");
    const callback = on.mock.calls[0]?.[1];
    if (!callback) throw new Error("Second-instance listener was not registered");
    callback({}, argv, "", additionalData);
    return { win, finishLoad: () => showMainWindowAfterLoad(mainWindow), showMainWindow, showOrCreatePrimaryMainWindow };
  }

  it.each([undefined, authUri, marketplaceUri])("dispatches a flagged source relaunch without presenting a window (%s)", async (uri) => {
    const { win, showMainWindow, showOrCreatePrimaryMainWindow } = await relaunch(uri ? ["ave", uri] : ["ave"], { backgroundWindows: true });
    expect(emitEvent.mock.calls).toEqual(uri === authUri ? [["plugin.auth.code.received", { pluginId: "calendar", code }]] : []);
    expect(vi.mocked(setPendingGitMarketplaceLink).mock.calls).toEqual(uri === marketplaceUri
      ? [[marketplaceLink, { deferredUntilFocus: true }]] : []);
    expect(takePendingGitMarketplaceLink()).toBeNull();
    expect(activateInlineSettings).not.toHaveBeenCalled();
    expect(activateInlineSettingsInWindow).not.toHaveBeenCalled();
    expect(sendToWindow).not.toHaveBeenCalled();
    expect(showMainWindow).not.toHaveBeenCalled();
    expect(showOrCreatePrimaryMainWindow).not.toHaveBeenCalled();
    expect(getMainWindow).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.moveTop).not.toHaveBeenCalled();

    if (uri === marketplaceUri) {
      const { presentDeferredMarketplaceLink } = await import("../ave-deep-link.js");
      presentDeferredMarketplaceLink(win as never);
      presentDeferredMarketplaceLink(win as never);
      expect(activateInlineSettingsInWindow).toHaveBeenCalledExactlyOnceWith(win, "marketplace");
      expect(sendToWindow).toHaveBeenCalledExactlyOnceWith(win, "marketplace:deep-link", null, expect.anything());
      expect(takePendingGitMarketplaceLink()).toEqual(marketplaceLink);
      expect(takePendingGitMarketplaceLink()).toBeNull();
    }
  });

  it.each([
    [true, { backgroundWindows: true }],
    [false, { backgroundWindows: false }],
    [false, {}],
  ])("uses ordinary presentation when the primary is packaged or intent is absent (%s, %j)", async (packaged, data) => {
    const { win, showMainWindow, showOrCreatePrimaryMainWindow } = await relaunch(["ave", marketplaceUri], data, packaged);
    expect(takePendingGitMarketplaceLink()).toEqual(marketplaceLink);
    expect(activateInlineSettings).toHaveBeenCalledExactlyOnceWith("marketplace");
    expect(showMainWindow).toHaveBeenCalledExactlyOnceWith(win);
    expect(win.focus).toHaveBeenCalledOnce();
    expect(showOrCreatePrimaryMainWindow).not.toHaveBeenCalled();
  });

  it("brings a packaged primary forward for a flagged relaunch with no URI", async () => {
    const { showOrCreatePrimaryMainWindow } = await relaunch(["ave.exe"], { backgroundWindows: true }, true);
    expect(showOrCreatePrimaryMainWindow).toHaveBeenCalledExactlyOnceWith("second-instance");
  });

  it("keeps a hidden login invocation from presenting or releasing a held window", async () => {
    const { win, finishLoad } = await relaunch(["ave.exe", "--hidden"], {}, true);
    finishLoad();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it("shows and focuses a held window on a plain second invocation", async () => {
    const { win } = await relaunch(["ave.exe"], {}, true);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it("presents a marketplace deep link even when the invocation carries the hidden login flag", async () => {
    const { win } = await relaunch(["ave.exe", "--hidden", marketplaceUri], {}, true);
    expect(takePendingGitMarketplaceLink()).toEqual(marketplaceLink);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });
});

describe("handleAveUri", () => {
  const link = "ave://install/plugin/calendar@ave";

  it("refuses a git marketplace link once the marketplace's lifetime has ended: nothing is held, opened or sent", async () => {
    getMainWindow.mockReturnValue({ isDestroyed: () => false });
    getServices.mockReturnValue({});
    lifetime.abort();

    const { handleAveUri } = await import("../ave-deep-link.js");
    await handleAveUri(link);

    expect(setPendingGitMarketplaceLink).not.toHaveBeenCalled();
    expect(setPendingAveUri).not.toHaveBeenCalled();
    expect(activateInlineSettings).not.toHaveBeenCalled();
    expect(sendToWindow).not.toHaveBeenCalled();
  });

  it("holds a git marketplace link for the tab, opens it, and tells an open tab to take it", async () => {
    const win = { isDestroyed: () => false };
    getMainWindow.mockReturnValue(win);
    getServices.mockReturnValue({});

    const { handleAveUri } = await import("../ave-deep-link.js");
    await handleAveUri(link);

    expect(setPendingGitMarketplaceLink).toHaveBeenCalledWith({
      action: "install",
      key: { sourceId: "ave", kind: "plugin", name: "calendar" },
    });
    expect(activateInlineSettings).toHaveBeenCalledWith("marketplace");
    expect(sendToWindow).toHaveBeenCalledWith(win, "marketplace:deep-link", null, expect.anything());
    expect(setPendingAveUri).not.toHaveBeenCalled();
  });

  it("keeps the whole link for replay while the services are still starting", async () => {
    getServices.mockReturnValue(null);

    const { handleAveUri } = await import("../ave-deep-link.js");
    await handleAveUri(link);

    expect(setPendingAveUri).toHaveBeenCalledWith(link);
    expect(setPendingGitMarketplaceLink).not.toHaveBeenCalled();
    expect(activateInlineSettings).not.toHaveBeenCalled();
  });

  it("refuses the server-era slug and mcp-login links, even before the services start", async () => {
    getServices.mockReturnValue(null);

    const { handleAveUri } = await import("../ave-deep-link.js");
    for (const url of ["ave://install/calendar", "ave://uninstall/plugin/calendar", "ave://mcp-login/context7-mcp"]) {
      await handleAveUri(url);
    }

    expect(setPendingAveUri).not.toHaveBeenCalled();
    expect(setPendingGitMarketplaceLink).not.toHaveBeenCalled();
    expect(activateInlineSettings).not.toHaveBeenCalled();
  });

  it("logs a refused link in a packaged build too, without its query", async () => {
    electronApp.isPackaged = true;

    const { handleAveUri } = await import("../ave-deep-link.js");
    await handleAveUri("ave://install/calendar?token=secret#frag");

    expect(warn).toHaveBeenCalledWith({ link: "ave://install/calendar" }, expect.stringContaining("unrecognized"));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("re-emits a plugin OAuth callback as a host event", async () => {
    const code = "abcdefghijklmnop1234";
    const { handleAveUri } = await import("../ave-deep-link.js");
    await handleAveUri(`ave://plugin-auth/calendar?code=${code}`);
    expect(emitEvent).toHaveBeenCalledWith("plugin.auth.code.received", { pluginId: "calendar", code });
  });
});
