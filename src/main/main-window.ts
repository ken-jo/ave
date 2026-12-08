import { resolveAppearanceScheme } from "../ui/renderer/theme/resolve-theme.js";
import { onEvent } from "../boot/types.js";
import type { SafeThemePayload } from "../shared/host-theme-replay.js";
import { app, ipcMain, nativeTheme, screen, shell, type IpcMainEvent, type WebContents } from "electron";
import { createMainWindowHost, closeMainWindowUi, type MainWindow } from "./main-window-host.js";
import { zoomLevelToZoomFactor } from "../shared/app-zoom.js";
import { isBackgroundWindowRuntime } from "./e2e-window-presentation.js";
import { bindAppWindowZoom } from "./app-zoom.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { release } from "node:os";
import { pathToFileURL } from "node:url";
import { createLogger } from "../lib/logger.js";
import { mainDir } from "./main-paths.js";
import { validateExternalUrl } from "../shared/external-url.js";
import { attachSideBrowserWebview, isSideBrowserContents } from "./side-browser-webview.js";
import { trackBrowserGuest } from "./browser/browser-guest-tracking.js";
import { getCommonChromeOptions, getMainWindowGlassOptions, mainWindowGlassEnabled, mainWindowGlassMaterial, syncNativeThemeSource } from "./window-chrome.js";
import { registerWindowEventListeners } from "./window-event-listeners.js";
import type { InitialAppearanceResult, InitialGlassState } from "../shared/initial-appearance.js";
import { CHANNELS } from "../contract/app-contract.js";
import { presentDeferredMarketplaceLink } from "./ave-deep-link.js";
import { DEFAULT_GLASS_TINT, glassTintAlpha, normalizeAppearance } from "../shared/appearance-settings.js";
import { settingsFilePath } from "../data/settings-store.js";
import { resolveAppIconPath } from "./app-icon.js";
import { computeInitialMainWindowBounds } from "./main-window-bounds.js";
import { MAIN_WINDOW_MIN_HEIGHT, MAIN_WINDOW_MIN_WIDTH } from "../shared/shell-geometry.js";
import { isAppUpdateInstallRequested } from "./app-update-install-intent.js";
import { BOOTSTRAP_SPLASH_URL, markBootstrapSplashShown } from "./bootstrap-splash.js";
import { requestNativeChromeRefresh } from "./native-window-coordinator.js";
import { killTerminalsOwnedBy } from "./terminal/pty-manager.js";
import { preloadPreferences } from "./preload-bundles.js";
import { clearApprovalRendererUnresponsive } from "../permissions/approval-surface-registry.js";
import { MAIN_WINDOW_ROLE_QUERY_KEY } from "../shared/main-window-role.js";
import {
  getLastRendererReloadAt,
  getMainWindows,
  getPrimaryMainWindow,
  getServices,
  getTray,
  isAppQuitRequested,
  isAppShutdownCompleted,
  isAppShutdownStarted,
  isRendererReloadReady,
  markMainWindowFocused,
  nextMainWindowRole,
  registerMainWindow,
  setLastRendererReloadAt,
  setPendingRendererReload,
  unregisterMainWindow,
} from "./app-state.js";

const log = createLogger("ave");

export const rendererIndexUrl = () => pathToFileURL(resolve(mainDir, "..", "index.html")).toString();

// The app's own document, bare or carrying the window-role query a secondary window loads with. Any other path, scheme, query or fragment is refused.
function isRendererIndexUrl(url: string): boolean {
  if (url === rendererIndexUrl()) return true;
  return url === `${rendererIndexUrl()}?${MAIN_WINDOW_ROLE_QUERY_KEY}=secondary`;
}

function initialMainWindowBounds(): { x: number; y: number; width: number; height: number } {
  const { workArea } = screen.getPrimaryDisplay();
  return computeInitialMainWindowBounds(workArea);
}

/** Read the same validated appearance before services exist so preload can paint the saved scheme. */
function readCurrentAppearance() {
  const live = getServices();
  if (live) return live.settingsService.getAll().appearance;
  let stored: unknown;
  const path = settingsFilePath(app.getPath("userData"));
  if (existsSync(path)) {
    try { stored = (JSON.parse(readFileSync(path, "utf8")) as { appearance?: unknown }).appearance; }
    catch (error) { log.warn({ err: error }, "Could not read initial appearance"); }
  }
  return normalizeAppearance(stored);
}

// Initial glass availability is stable for each document. The native ground also follows live reduced-transparency changes;
// a window created opaque stays opaque until a new window is opened.
const glassStates = new WeakMap<WebContents, InitialGlassState>();

const MICA_PREVIEW_INTERVAL_MS = 16;
const micaTintUpdates = new WeakMap<MainWindow, {
  commit: (tint: number) => void;
  preview: (alpha: number | null) => void;
}>();

export function applyMainWindowGlassTint(tint = DEFAULT_GLASS_TINT): void {
  for (const win of getMainWindows()) micaTintUpdates.get(win)?.commit(tint);
}

function initialGlassState(contents: WebContents): InitialGlassState {
  const state = glassStates.get(contents);
  // Only windows createWindow made reach here (the caller checks ownership), and each records its state when it is made.
  if (state === undefined) {
    // The renderer only sees "Initial appearance unavailable"; the cause has to reach the main log.
    const error = new Error("Main window has no recorded glass state");
    log.error({ err: error, webContentsId: contents.id }, "Initial appearance requested by a main window with no recorded glass state");
    throw error;
  }
  return state;
}

let windowAppearanceRegistered = false;
function registerWindowAppearance(): void {
  if (windowAppearanceRegistered) return;
  ipcMain.on(CHANNELS.settings.initialAppearance, (event: IpcMainEvent) => {
    const frame = event.senderFrame;
    const owned = getMainWindows().some((win) => !win.isDestroyed() && win.webContents === event.sender);
    let result: InitialAppearanceResult;
    if (!owned || !frame || frame !== event.sender.mainFrame || (!isRendererIndexUrl(frame.url) && frame.url !== BOOTSTRAP_SPLASH_URL)) {
      result = { ok: false, error: "unauthorized-frame" };
    } else {
      // Outside the try: a main window without a recorded glass state is an internal contract violation, not an unreadable appearance.
      const glass = initialGlassState(event.sender);
      try { result = { ok: true, appearance: readCurrentAppearance(), glass }; }
      catch (error) {
        log.warn({ err: error }, "Could not read current appearance");
        result = { ok: false, error: "appearance-unavailable" };
      }
    }
    event.returnValue = result;
  });
  ipcMain.on(CHANNELS.settings.previewGlassTint, (event: IpcMainEvent, alpha: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isRendererIndexUrl(frame.url)) return;
    if (alpha !== null && (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha < 0 || alpha > 1)) return;
    const win = getMainWindows().find((candidate) => !candidate.isDestroyed() && candidate.webContents === event.sender);
    if (win) micaTintUpdates.get(win)?.preview(alpha);
  });
  windowAppearanceRegistered = true;
}

// Open one main app window. Several may be open at once; the first live one owns the primary conversation (see `app-state.ts`). Returns the window, or
// `null` for a headless run.
export function createWindow(
  options: { showBootstrapSplash?: boolean; headless?: boolean } = {},
): MainWindow | null {
  // One-shot runs have no desktop surface and must not allocate a renderer.
  if (options.headless) return null;
  registerWindowAppearance();
  const showBootstrapSplash = options.showBootstrapSplash ?? true;
  const hostPreload = preloadPreferences("preload");
  if (!existsSync(hostPreload.preload)) {
    throw new Error(`[ave] preload.cjs not found at ${hostPreload.preload} — run 'npm run build:preload' first`);
  }

  // The native appearance follows the app's light/dark choice before the material is first drawn.
  const appearance = readCurrentAppearance();
  syncNativeThemeSource(appearance.mode);
  // The material this OS can draw, whatever the switch says.
  const glassMaterial = mainWindowGlassMaterial(process.platform, release());
  const glass = mainWindowGlassEnabled(glassMaterial, nativeTheme.prefersReducedTransparency);
  const win = createMainWindowHost({
    ...initialMainWindowBounds(),
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    show: !isBackgroundWindowRuntime(),
    focusable: !isBackgroundWindowRuntime(),
    icon: resolveAppIconPath(),
    title: app.name,
    autoHideMenuBar: false,
    // Cross-platform titlebar — see `src/main/window-chrome.ts` for the full rationale. The helper unifies main / settings / link / auth.
    ...getCommonChromeOptions(),
    // macOS / Windows 11 22H2+: the system material under the renderer's tint. See `window-chrome.ts` for why `transparent` stays off.
    ...getMainWindowGlassOptions(glass ? glassMaterial : null),
    ...(!glass ? { backgroundColor: resolveAppearanceScheme(appearance, nativeTheme.shouldUseDarkColors).terminal.background } : {}),
  }, {
    zoomFactor: zoomLevelToZoomFactor(appearance.zoomLevel ?? 0),
  });
  glassStates.set(win.webContents, glass ? "on" : glassMaterial === null ? "unsupported" : "reduced");
  registerMainWindow(win, nextMainWindowRole());
  bindAppWindowZoom(win);
  // The native ground matches the app document: the UI view is transparent, so it shows before first paint and while a
  // live resize outruns the document.
  let ground = resolveAppearanceScheme(appearance, nativeTheme.shouldUseDarkColors).terminal.background;
  let reduced = false;
  const unsubscribeTheme = onEvent("host.theme.changed", (payload) => {
    const background = (payload as SafeThemePayload).tokens?.["--ave-bg"];
    if (!background || win.isDestroyed()) return;
    ground = background;
    if (!glass || reduced) win.setBackgroundColor(ground);
  });
  const syncTransparency = (): void => {
    if (win.isDestroyed() || reduced === nativeTheme.prefersReducedTransparency) return;
    reduced = nativeTheme.prefersReducedTransparency;
    // With the native material disabled, the ground under the transparent UI view is the document's opaque ground.
    win.setVibrancy(reduced ? null : "under-window");
    win.setBackgroundColor(reduced ? ground : "#00000000");
  };
  if (glass && glassMaterial === "vibrancy") nativeTheme.on("updated", syncTransparency);
  win.once("closed", () => {
    unsubscribeTheme();
    if (glass && glassMaterial === "vibrancy") nativeTheme.removeListener("updated", syncTransparency);
  });
  if (glass && glassMaterial === "mica") {
    let tint = appearance.glassTint ?? DEFAULT_GLASS_TINT;
    let previewAlpha: number | null = null;
    let pendingPreviewAlpha: number | null = null;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    const syncMicaWash = (): void => {
      if (win.isDestroyed()) return;
      const alpha = nativeTheme.shouldUseDarkColors && !nativeTheme.prefersReducedTransparency && !nativeTheme.inForcedColorsMode
        ? previewAlpha ?? glassTintAlpha(tint)
        : 0;
      const alphaHex = Math.round(255 * alpha).toString(16).padStart(2, "0");
      win.contentView.setBackgroundColor(`#${alphaHex}000000`);
    };
    const paintPreview = (alpha: number | null): void => {
      if (previewAlpha === alpha) return;
      previewAlpha = alpha;
      syncMicaWash();
    };
    const clearPreviewTimer = (): void => {
      clearTimeout(previewTimer);
      previewTimer = undefined;
    };
    const resetPreview = (): void => {
      clearPreviewTimer();
      paintPreview(null);
    };
    micaTintUpdates.set(win, {
      commit: (value) => {
        clearPreviewTimer();
        previewAlpha = null;
        tint = value;
        syncMicaWash();
      },
      preview: (alpha) => {
        // Clears share the preview cadence so alternating values and clears stay bounded.
        pendingPreviewAlpha = alpha;
        if (alpha === previewAlpha) return;
        previewTimer ??= setTimeout(() => {
          previewTimer = undefined;
          paintPreview(pendingPreviewAlpha);
        }, MICA_PREVIEW_INTERVAL_MS);
      },
    });
    win.webContents.on("did-navigate", resetPreview);
    win.webContents.on("render-process-gone", resetPreview);
    syncMicaWash();
    nativeTheme.on("updated", syncMicaWash);
    win.once("closed", () => {
      clearPreviewTimer();
      micaTintUpdates.delete(win);
      nativeTheme.removeListener("updated", syncMicaWash);
    });
  }
  // Read now: a closed window's id is what its terminals are recorded under.
  const windowId = win.id;
  // Point-to-point sends (menu actions, dialogs) follow the window in use.
  const presentMarketplaceOnFocus = (): void => {
    if (getServices() && isRendererIndexUrl(win.webContents.getURL()) && !win.webContents.isLoading()) {
      presentDeferredMarketplaceLink(win);
    }
  };
  win.on("focus", () => {
    markMainWindowFocused(win);
    presentMarketplaceOnFocus();
  });
  win.webContents.on("did-stop-loading", () => {
    if (win.isFocused()) presentMarketplaceOnFocus();
  });

  // Register native state listeners on every new window instance; IPC’s live window lookup does not restore lost instance bindings.
  registerWindowEventListeners(win);

  // Development debugging is provided by the renderer-side eruda console (AVE_DEV_CONSOLE=1). Do not auto-open native Chromium DevTools: it changes the
  // runtime viewport and makes UI regressions look different from the real app window.

  win.webContents.once("did-finish-load", () => {
    log.info("window document ready");
    showMainWindow(win);
  });
  win.on("close", (event) => {
    if (win.isDestroyed()) return;
    if (isAppUpdateInstallRequested()) return;
    const closeDocument = (): void => { event.preventDefault(); closeMainWindowUi(win); };
    // Final quit must continue synchronously; closed disposes the explicit UI document.
    if (isAppShutdownCompleted() || isAppQuitRequested() && !getServices()) return;
    if (isAppShutdownStarted()) { event.preventDefault(); return; }
    if (!getTray()) { closeDocument(); return; }
    // With another main window still open, closing this one closes it for real: only the last remaining window follows the close-button preference (hide to
    // tray / quit), so extra windows never pile up as hidden zombies and closing one window never quits the others.
    if (getMainWindows().some((other) => other !== win)) { closeDocument(); return; }
    // hide-to-tray keeps background work alive; it is also the early-boot and missing-system-settings default.
    const behavior = getServices()?.settingsService.getAll().system?.closeBehavior ?? "hide-to-tray";
    if (behavior === "quit") {
      // Prevent default close and let before-quit own destruction after bounded asynchronous cleanup.
      event.preventDefault();
      app.quit();
      return;
    }
    event.preventDefault();
    win.hide();
    requestNativeChromeRefresh();
  });
  win.on("closed", () => {
    unregisterMainWindow(win);
    // Its shells go with it. On macOS the app outlives its last window, and a window opened later restores the layout under the same terminal ids, in new
    // shells (`pty-manager.ts` waits for these to exit first).
    killTerminalsOwnedBy(windowId);
    requestNativeChromeRefresh();
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    log.error({ code, desc, url }, "window failed to load");
  });
  // Recovery: if the renderer crashes (e.g. GPU-lost after GPU utility failure), reload index.html. IPC handlers are registered on the main-process side
  // and survive a renderer restart — the reloaded renderer reconnects automatically.
  win.webContents.on("render-process-gone", (_e, details) => {
    clearApprovalRendererUnresponsive(win.webContents);
    log.error({ details }, "main window renderer process gone");
    if (!isRendererReloadReady()) {
      setPendingRendererReload(true);
      log.warn("renderer reload deferred until bootstrap + IPC registration complete");
      return;
    }
    const now = Date.now();
    if (!win.isDestroyed() && now - getLastRendererReloadAt() > 3000) {
      setLastRendererReloadAt(now);
      void loadMainInterface(win, "render-process-gone");
    } else if (!win.isDestroyed()) {
      log.warn("render-process-gone reload suppressed to avoid crash loop");
    }
  });

  // Track only guests admitted by a partition guard, then bind by webContents ID; URLs cannot identify duplicate tabs.
  win.webContents.on("did-attach-webview", (_event, contents) => {
    if (!isSideBrowserContents(contents)) return;
    attachSideBrowserWebview(contents, win);
    trackBrowserGuest(contents, win.id);
    log.debug({ webContentsId: contents.id }, "browser webview attached");
  });

  // 외부 URL → 시스템 브라우저로 리다이렉트 (앱 내 탐색 방지) window.open() 차단
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsedUrl = new URL(url);
      const allowedProtocols = new Set(["http:", "https:"]);

      if (allowedProtocols.has(parsedUrl.protocol)) {
        void shell.openExternal(parsedUrl.toString()).catch((err) => {
          log.error({ url: parsedUrl.toString(), err }, "failed to open external URL");
        });
      } else {
        log.warn({
          url,
          protocol: parsedUrl.protocol,
        }, "blocked external URL with disallowed protocol");
      }
    } catch (err) {
      log.warn({ url, err }, "blocked invalid external URL");
    }
    return { action: "deny" };
  });
  // <a href> 클릭 또는 location.href 변경으로 인한 탐색 차단. Electron 24+ exposes the URL on `details.url`; the legacy positional `url` arg is deprecated and arrives
  // empty on Electron 41.x, so we read the canonical event payload only.
  win.webContents.on("will-navigate", (details) => {
    const url = details.url;
    // Pin navigation to the app’s own document; any other file document would inherit the full host preload and pass file-origin sender checks.
    if (isRendererIndexUrl(url)) return;
    details.preventDefault();
    // The fallback used to hand the raw URL to `shell.openExternal`, which launches any registered handler — `ms-msdt:`, `smb://` (NTLM leak), `search-ms:`.
    // The sibling `setWindowOpenHandler` above already enforces http/https; route through the shared validator so both agree.
    const validated = validateExternalUrl(url);
    if (!validated.ok) {
      log.warn({ url, error: validated.error }, "blocked navigation to disallowed URL");
      return;
    }
    void shell.openExternal(validated.url).catch((err) => {
      log.error({ url: validated.url, err }, "failed to open external URL");
    });
  });

  if (showBootstrapSplash) {
    // §M-race: bootstrap 동안 splash만 표시. 실 index.html 로드는 main()이 IPC 핸들러 등록 후 수행.
    markBootstrapSplashShown();
    void win
      .loadURL(BOOTSTRAP_SPLASH_URL)
      .then(() => showMainWindow(win))
      .catch((err) => log.error({ err }, "splash load failed"));
  }
  return win;
}

export async function loadMainInterface(win: MainWindow, reason: string) {
  if (win.isDestroyed()) return;
  try {
    // A secondary window's renderer is told so through the document URL (the primary loads the bare index, exactly as before multi-window). Crash recovery
    // reloads through here too, so the role is re-derived each time.
    const isPrimary = getPrimaryMainWindow() === win;
    await win.loadFile(
      resolve(mainDir, "..", "index.html"),
      isPrimary ? undefined : { query: { [MAIN_WINDOW_ROLE_QUERY_KEY]: "secondary" } },
    );
    setPendingRendererReload(false);
    showMainWindow(win);
    log.info({ reason }, "main interface loaded");
  } catch (err) {
    log.error({ reason, err }, "failed to load index.html");
  }
}

export function showMainWindow(win: MainWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (isBackgroundWindowRuntime()) {
    win.showInactive();
    return;
  }
  win.show();
  win.focus();
  win.webContents.focus();
  win.moveTop();
}

// Raise hidden or unfocused windows; hide only a visible focused window so the first shortcut press always brings the app forward.
export function toggleMainWindowVisibility(win: MainWindow): "shown" | "hidden" {
  if (win.isDestroyed()) return "shown";
  const visibleAndFocused = win.isVisible() && !win.isMinimized() && win.isFocused();
  if (visibleAndFocused) {
    win.hide();
    return "hidden";
  }
  showMainWindow(win);
  return "shown";
}

// Every open main window — the broadcast target set (see `app-state.ts`).
export function getAppWindows(): MainWindow[] {
  return getMainWindows();
}
