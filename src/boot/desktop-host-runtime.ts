import { gateSiteNotifications } from "../main/side-browser-webview.js";
import { configureProxyDoor, dropProxyDoorConnections } from "../main/proxy-door.js";
import { approvalPresentationDenial, installApprovalCardPresenters } from "../permissions/approval-presentation.js";
import { desktopApprovalCardPresenters, pickNativeFiles } from "../main/desktop-approval-presentation.js";
import { closeMainWindowDocuments } from "../main/main-window-host.js";
import tls from "node:tls";
import { app, BaseWindow, nativeImage, Notification, powerMonitor, session, shell } from "electron";
import { createDeviceCodePresentation } from "../main/device-code-dialog.js";
import { desktopSecretEncryption } from "../main/desktop-secret-encryption.js";
import { browserCapturePixelRatio } from "../main/browser/browser-capture-desktop.js";
import { browserGuestOwnerWindow } from "../main/browser/browser-guest-owner.js";
import { browserTabRegistry } from "../main/browser/browser-tab-registry.js";
import { browserOrigin } from "../shared/browser-tools.js";
import { desktopBrowserActions } from "./desktop-browser-actions.js";
import { createDesktopNetworkFetch } from "./steps/desktop-network-fetch.js";
import { createProviderTransport } from "../main/provider-transport.js";
import { prepareDesktopRelease } from "./steps/desktop-release.js";
import { createDesktopPower, desktopCalls, desktopCardPresenters, desktopFloatingDock, desktopEncryption, desktopPresenter, desktopProxy } from "./desktop-loopback.js";
import { createMcpServerDisconnectedSink } from "../mcp/mcp-server-disconnect-sink.js";
import { getAppWindows } from "../main/main-window.js";
import { isIsolatedCopyStart } from "../main/isolated-start.js";
import { isAppShutdownStarted, findSessionSurface, getMainWindow, getMainWindows, getPrimaryMainWindow, resolveQuestionSurface } from "../main/app-state.js";
import { isAppUpdateInstallRequested } from "../main/app-update-install-intent.js";
import { unregisterAllGlobalShortcuts } from "../main/global-shortcuts.js";
import { openAuthWindow, clearAuthPartition, openOAuthInAuthWindow } from "../main/auth-window-service.js";
import { installOAuthLoginOpener, type OpenOAuthLogin } from "../main/oauth-login.js";
import { openLinkWindow } from "../main/link-window-service.js";
import { openAuthPartitionViewer } from "../main/auth-partition-viewer-service.js";
import { AudioCaptureService } from "../main/audio-capture.js";
import { desktopAudioCapture } from "./desktop-audio-capture.js";
import { ElectronAudioCaptureSurface } from "../main/audio-capture-surface.js";
import { ElectronFloatingDockSurface, hostDockThemeSource } from "../main/floating-dock-surface.js";
import { pickFoldersForPlugin } from "../main/host-api/pick-folders.js";
import { getBrowserWorkspaceService } from "../main/browser/browser-workspace-desktop.js";
import { desktopDeviceCode, desktopOAuthLogin } from "./desktop-device-code.js";
import { desktopPluginWindows } from "./desktop-plugin-windows.js";
import type { BootHost } from "./host-runtime.js";
import type { DesktopProxy } from "./desktop-proxy.js";
import { desktopResourcePath } from "../main/desktop-resource-path.js";
import { queryWindowsDocumentsDirectory } from "../main/windows-paths/path-kind-launcher.js";
import { relaunchDesktopHost } from "./desktop-relaunch.js";
import { secretsFilePath } from "../data/settings-file-path.js";
import { logStartStep } from "../main/start-step-log.js";
import { protectRuntimeSettingsPath } from "../permissions/sensitive-paths.js";

export function createDesktopBootHost(projectRoot: string, proxy: DesktopProxy): BootHost {
  const openLogin: OpenOAuthLogin = desktopOAuthLogin((url, options) => {
    const parent = getPrimaryMainWindow();
    if (!parent || parent.isDestroyed()) throw new Error("OAuth login requires a main window");
    return openOAuthInAuthWindow(parent, url, options);
  });
  const pluginWindows = desktopPluginWindows({
    mainWindow: getMainWindow,
    focusedWindow: () => BaseWindow.getFocusedWindow(),
    auth: openAuthWindow,
    link: openLinkWindow,
    viewer: (_parent, options) => openAuthPartitionViewer(options),
    clear: clearAuthPartition,
    partition: partition => session.fromPartition(partition),
    external: url => shell.openExternal(url),
    pick: (pluginId, parentWindow, check) => pickFoldersForPlugin(pluginId, { parentWindow, check }),
  });
  let capture: AudioCaptureService | undefined;
  // On Windows, Electron's presenter points the user's `Ave` Start menu shortcut and the activator id stored in it at the running
  // executable, whatever id the app sets. An isolated start of another copy therefore never creates it and keeps notifications in the app.
  const osNotifications = () => !isIsolatedCopyStart();
  const dock = desktopFloatingDock(() => new ElectronFloatingDockSurface(hostDockThemeSource));
  const resolveProxy = desktopProxy(url => session.defaultSession.resolveProxy(url));
  const providers = createProviderTransport({ proxySetting: () => proxy.setting(), resolveProxy, configuredEndpointCa: () => tls.getCACertificates("system") });
  logStartStep("system language");
  const host: BootHost = {
    execPath: process.execPath,
    userDataPath: app.getPath("userData"),
    ...(process.platform === "win32" ? { queryWindowsDocumentsPath: queryWindowsDocumentsDirectory } : {}),
    resourcePath: desktopResourcePath(projectRoot),
    systemLocale: app.getPreferredSystemLanguages()[0] ?? "en",
    isPackaged: app.isPackaged,
    encryption: desktopEncryption(desktopSecretEncryption),
    ...createDesktopNetworkFetch(proxy),
    providerFetch: providers.providerFetch,
    resolveProviderRoutes: providers.resolveProviderRoutes,
    followProxySetting: (source) => {
      configureProxyDoor({ inUse: () => source.get("upstreamProxy").mode === "manual", routes: providers.resolveProviderRoutes });
      return proxy.follow(source, providers.invalidateRoutes, dropProxyDoorConnections);
    },
    resolveProxy,
    exit: (code) => app.exit(code),
    relaunch: () => relaunchDesktopHost(app),
    close: providers.close,
    desktop: {
      hasSingleInstanceLock: () => app.hasSingleInstanceLock(),
      getAppWindows,
      openOAuthLogin: openLogin,
      deviceCodePresentation: desktopDeviceCode(createDeviceCodePresentation(getPrimaryMainWindow)),
      findSessionSurface,
      pluginWindows,
      shellOpenExternal: pluginWindows.external,
      onBootShutdown: (run, needed) => {
        app.once("before-quit", (event) => {
          if (isAppUpdateInstallRequested() || isAppShutdownStarted() || !needed()) return;
          event.preventDefault();
          void run().finally(() => app.quit());
        });
      },
      // Notification support detection creates the OS presenter; see initializeNotificationPresenter.
      initializeNotificationPresenter: desktopPresenter(() => osNotifications() && Notification.isSupported()),
      gateSiteNotifications,
      notificationOptions: {
        isReady: () => app.isReady(),
        isAnyWindowFocused: () => BaseWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isFocused()),
        notificationFactory: (options) => {
          if (!osNotifications()) throw new Error("OS notifications are off in an isolated start");
          const notification = new Notification(options);
          return { show: () => notification.show(), on: (event, handler) => notification.on(event, handler) };
        },
        notificationActivationRegistration: process.platform === "win32"
          ? (handler) => { if (osNotifications()) Notification.handleActivation(handler); } : null,
      },
      powerMonitor: createDesktopPower(powerMonitor),
      serverDisconnected: createMcpServerDisconnectedSink({
        getAllWindows: getAppWindows, fromPartition: name => session.fromPartition(name),
      }),
      audioCapture: desktopAudioCapture(() => capture ??= new AudioCaptureService(new ElectronAudioCaptureSurface())),
      resolveQuestionSurface,
      dock: dock.port,
      loadBrowserActions: async () => {
        const { createBrowserPageActions } = await import("../main/browser/browser-actions.js");
        const actions = createBrowserPageActions(browserTabRegistry, browserOrigin, (guest) => {
          const window = browserGuestOwnerWindow(guest);
          if (!window || window.isDestroyed()) return null;
          const bounds = window.getContentBounds();
          return { x: bounds.x, y: bounds.y, windowId: window.id };
        }, {
          decodePng: (png) => nativeImage.createFromBuffer(Buffer.from(png, "base64")),
          record: (windowId, preview) => getBrowserWorkspaceService().recordAgentCapture(windowId, preview),
        }, browserCapturePixelRatio);
        return desktopBrowserActions(browserTabRegistry, actions, async (request) => {
          const unattended = approvalPresentationDenial();
          if (unattended) throw new Error(unattended);
          const owner = getMainWindows().find((window) => window.id === request.windowId && !window.isDestroyed());
          if (!owner || request.signal.aborted) return null;
          const selection = await pickNativeFiles(owner, { title: request.origin, properties: ["openFile", "multiSelections"] });
          return owner.isDestroyed() || request.signal.aborted || selection.canceled ? null : selection.filePaths;
        });
      },
      prepareRelease: prepareDesktopRelease,
      beforeShutdown: () => {
        unregisterAllGlobalShortcuts();
        dock.shutdown();
      },
      closeDocuments: (signal) => closeMainWindowDocuments(getAppWindows(), signal),
    },
  };
  logStartStep("first drive query");
  const releaseSettingsPath = protectRuntimeSettingsPath(secretsFilePath(host.userDataPath), host.resourcePath);
  const releaseOAuthOpener = installOAuthLoginOpener(openLogin);
  const releaseApprovalCardPresenters = installApprovalCardPresenters(desktopCardPresenters(desktopApprovalCardPresenters));
  host.close = async () => { desktopCalls.close("main"); host.desktop?.powerMonitor.removeAllListeners(); releaseApprovalCardPresenters(); releaseOAuthOpener(); releaseSettingsPath(); };
  return host;
}
