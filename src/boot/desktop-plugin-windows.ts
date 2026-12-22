import type { BaseWindow, Session } from "electron";
import type { MainWindow } from "../main/main-window-host.js";
import type { OpenAuthPartitionViewerOptions } from "../main/auth-partition-viewer-service.js";
import { partitionCookieHeaderForUrl, partitionCookiesForUrl } from "../main/auth-partition-cookie-jar.js";
import type { OpenLinkWindowOptions } from "../main/link-window-service.js";
import type { AuthWindowCookie, OpenAuthWindowBaseOptions, OpenAuthWindowFinalUrlResult } from "../plugins/types.js";
import type { JsonValue } from "../core-protocol/json.js";
import { ALERTS, OVERLAY_V1 } from "../shared/ipc-channels.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

type AuthOptions = OpenAuthWindowBaseOptions & { returnFinalUrl?: boolean };
type AuthResult = AuthWindowCookie[] | OpenAuthWindowFinalUrlResult;
type ViewerOptions = Omit<OpenAuthPartitionViewerOptions, "parent" | "audit">;

interface NativePluginWindows {
  mainWindow(): MainWindow | null;
  focusedWindow(): BaseWindow | null;
  auth(parent: BaseWindow, options: AuthOptions, signal: AbortSignal): Promise<AuthResult>;
  link(parent: BaseWindow, options: OpenLinkWindowOptions): Promise<void>;
  viewer(parent: BaseWindow, options: OpenAuthPartitionViewerOptions): Promise<void>;
  clear(partition: string, signal: AbortSignal, check: () => Promise<void>): Promise<void>;
  partition(partition: string): Session;
  external(url: string): Promise<void>;
  pick(pluginId: string, parent: () => BaseWindow | null, check: () => Promise<void>): Promise<{ canceled: boolean; folders: readonly string[] }>;
}

export type DesktopPluginWindows = ReturnType<typeof desktopPluginWindows>;

export function desktopPluginWindows(native: NativePluginWindows) {
  const mainWindow = () => {
    const win = native.mainWindow();
    if (!win || win.isDestroyed()) throw new Error("Host UI requires an active main window");
    return win;
  };
  const parent = () => native.focusedWindow() ?? mainWindow();
  const bind = desktopCalls.request;
  const openAuth = bind("core", "ui/authWindow.open", async ({ options }, signal) => {
    return await native.auth(parent(), options as unknown as AuthOptions, signal) as unknown as JsonValue;
  });
  const openLink = bind("core", "ui/linkWindow.open", async ({ options }) => {
    await native.link(mainWindow(), options as unknown as OpenLinkWindowOptions);
    return null;
  });
  const viewer = bind("core", "ui/partitionViewer.open", async ({ options }) => {
    const requested = options as unknown as ViewerOptions;
    const window = parent();
    await native.viewer(window, {
      ...requested, parent: window,
      audit: () => {
        try { logPermissionEvent("plugin_auth_viewer_outcome", { sessionId: permissionLogId("plugin"), pluginId: permissionLogId(requested.pluginId) }); }
        catch { /* Audit failure does not change window behavior. */ }
      },
    });
    return null;
  });
  const clear = bind("core", "ui/partition.clear", async ({ partition }, signal, check) => {
    await native.clear(partition, signal, check);
    return null;
  });
  const cookies = bind("core", "ui/partition.cookies", async ({ partition, url, format }) => {
    const session = native.partition(partition);
    const target = new URL(url);
    return format === "header" ? partitionCookieHeaderForUrl(session, target)
      : await partitionCookiesForUrl(session, target) as unknown as JsonValue;
  });
  const openExternal = bind("core", "ui/openExternal", async ({ url }) => {
    await native.external(url);
    return null;
  });
  const pickFolders = bind("core", "dialog/pickFolders", async ({ pluginId }, _signal, check) => {
    if (!pluginId) throw new Error("Folder picker requires a plugin");
    const result = await native.pick(pluginId, () => native.focusedWindow() ?? native.mainWindow(), check);
    return { canceled: result.canceled, paths: [...result.folders] };
  });
  const overlay = bind("core", "ui/overlay.deliver", ({ options }) => {
    mainWindow().webContents.send(OVERLAY_V1.show, options);
    return null;
  });
  const alert = bind("core", "ui/alert.render", ({ options }) => {
    const window = native.mainWindow();
    if (window && !window.isDestroyed()) {
      if (typeof options.dismiss === "string") window.webContents.send(OVERLAY_V1.dismiss, options.dismiss);
      else if (options.kindsChanged === true) window.webContents.send(ALERTS.kindsChanged);
      else window.webContents.send(OVERLAY_V1.show, options.card);
    }
    return null;
  });
  const deadlineMs = Number.MAX_SAFE_INTEGER;
  return {
    auth: async (options: AuthOptions, signal: AbortSignal) =>
      await openAuth({ deadlineMs: options.timeoutMs ?? deadlineMs, options: wireObject(options) }, signal) as unknown as AuthResult,
    link: (options: OpenLinkWindowOptions, signal: AbortSignal) => openLink({ deadlineMs, options: wireObject(options) }, signal),
    viewer: (options: ViewerOptions, signal: AbortSignal) => viewer({ deadlineMs, options: wireObject(options) }, signal),
    async clear(partition: string, signal: AbortSignal | undefined, admit: () => void | Promise<void>) {
      await clear({ deadlineMs, partition }, signal, admit);
    },
    cookieHeader: (partition: string, url: URL, signal: AbortSignal) =>
      cookies({ deadlineMs, partition, url: url.href, format: "header" }, signal) as Promise<string>,
    cookies: (partition: string, url: URL, signal: AbortSignal) =>
      cookies({ deadlineMs, partition, url: url.href, format: "cookies" }, signal) as unknown as ReturnType<typeof partitionCookiesForUrl>,
    external: (url: string, signal?: AbortSignal) => openExternal({ deadlineMs, url }, signal).then(() => {}),
    async pick(pluginId: string, signal: AbortSignal, admit: () => Promise<void>) {
      const { canceled, paths } = await pickFolders({ deadlineMs, pluginId }, signal, admit);
      return { canceled, folders: paths };
    },
    alert: (options: { card: object } | { dismiss: string } | { kindsChanged: true }) => alert({ deadlineMs, options: wireObject(options) }),
    overlay: (item: object, signal: AbortSignal) => overlay({ deadlineMs, options: wireObject(item) }, signal),
  };
}
