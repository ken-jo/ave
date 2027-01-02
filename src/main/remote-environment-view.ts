/** Shows an opened computer here, in a window with nothing of this Ave in it: no preload, a store of its own, no browser tab an agent could read.
 * Only the pages a conversation made run in guests, as at the desk: in this Ave's closed session for them.
 * The strip that names the computer is this Ave's: it stays whatever the page below it does, and that page cannot change it. */
import { BrowserWindow, nativeTheme, session, WebContentsView } from "electron";
import { desktopProxy } from "../boot/desktop-proxy-sessions.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { escapeHtml } from "../shared/escape-html.js";
import { BAND_EDGE_PAD, BAND_LEAD_PAD_DARWIN, CHROME_BAND_HEIGHT, MAIN_WINDOW_MIN_WIDTH, TRAFFIC_LIGHT_POSITION } from "../shared/shell-geometry.js";
import { REMOTE_PRESS_HEADER, REMOTE_PRESS_PATH } from "../shared/remote-environment-wire.js";
import { securitySettingsGestures } from "../ipc/security-settings-gesture.js";
import type { OwnComputerOpened } from "../shared/own-computers.js";
import type { OwnComputerSender } from "./own-computer-sender.js";
import { isBackgroundWindowRuntime } from "./e2e-window-presentation.js";
import { configureRemoteWindowWebviewAttach } from "./webview-attach.js";

const log = createLogger("remote-environment-view");

/** Blue, which no bar of a window of this computer is. */
const STRIP = { light: { background: "#d3e2f5", text: "#10233b" }, dark: { background: "#17304f", text: "#e4edf8" } } as const;
/** Windows and Linux draw their window buttons over the end of the strip. */
const NATIVE_BUTTONS_WIDTH = 140;

function stripPage(name: string): string {
  const theme = ({ background, text }: { readonly background: string; readonly text: string }) => `body { background: ${background}; color: ${text}; }`;
  const [lead, trail] = process.platform === "darwin" ? [BAND_LEAD_PAD_DARWIN, BAND_EDGE_PAD] : [BAND_EDGE_PAD, NATIVE_BUTTONS_WIDTH];
  const html = `<!doctype html><meta charset="utf-8"><title>${escapeHtml(name)}</title><style>
${theme(STRIP.light)}
@media (prefers-color-scheme: dark) { ${theme(STRIP.dark)} }
body { margin: 0; height: ${CHROME_BAND_HEIGHT}px; box-sizing: border-box; padding: 0 ${trail}px 0 ${lead}px; display: flex; align-items: center; gap: 10px;
  overflow: hidden; white-space: nowrap; font: 12px system-ui; user-select: none; -webkit-app-region: drag; }
strong { font-size: 13px; font-weight: 600; flex: 0 1 auto; max-width: 60%; overflow: hidden; text-overflow: ellipsis; }
span { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
</style><strong>${escapeHtml(name)}</strong><span>${escapeHtml(t("remoteEnvironment.whereItHappens"))}</span>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function openViewWindow(name: string, own: Electron.Session): { readonly window: BrowserWindow; readonly page: WebContentsView } {
  const background = isBackgroundWindowRuntime();
  const mac = process.platform === "darwin";
  const overlay = () => {
    const { background: color, text: symbolColor } = STRIP[nativeTheme.shouldUseDarkColors ? "dark" : "light"];
    return { height: CHROME_BAND_HEIGHT, color, symbolColor };
  };
  const window = new BrowserWindow({
    width: 1280, height: 860, minWidth: MAIN_WINDOW_MIN_WIDTH, minHeight: 480, title: name, show: !background, focusable: !background, autoHideMenuBar: true,
    titleBarStyle: mac ? "hiddenInset" : "hidden",
    ...(mac ? { trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION } } : { titleBarOverlay: overlay() }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  // Not throttled, as Ave's own window is not: a hidden page would take terminal output so slowly that the shell there has to wait for it.
  const page = new WebContentsView({
    webPreferences: { session: own, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false },
  });
  page.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    configureRemoteWindowWebviewAttach({ event, webPreferences: webPreferences as Record<string, unknown>, params });
  });
  // The screen of the other computer can call these on its page's guest, and read the field then: this computer's clipboard, without a press.
  // The person's own paste goes through none of them.
  page.webContents.on("did-attach-webview", (_event, guest) => {
    const nothing = () => undefined;
    Object.assign(guest, { paste: nothing, pasteAndMatchStyle: nothing, sendInputEvent: nothing });
  });
  window.contentView.addChildView(page);
  const resize = () => {
    const { width, height } = window.getContentBounds();
    page.setBounds({ x: 0, y: CHROME_BAND_HEIGHT, width, height: Math.max(0, height - CHROME_BAND_HEIGHT) });
  };
  resize();
  window.on("resize", resize);
  window.on("focus", () => page.webContents.focus());
  window.on("page-title-updated", (event) => event.preventDefault());
  const recolor = () => { if (!mac) window.setTitleBarOverlay(overlay()); };
  nativeTheme.on("updated", recolor);
  // Held here: a view whose page is gone no longer has its webContents.
  const contents = page.webContents;
  contents.once("destroyed", () => { if (!window.isDestroyed()) window.destroy(); });
  window.on("closed", () => {
    nativeTheme.off("updated", recolor);
    if (!contents.isDestroyed()) contents.close();
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  void window.loadURL(stripPage(name)).catch((err: unknown) => log.warn({ err }, "the strip of an opened computer did not load"));
  return { window, page };
}

export interface RemoteEnvironmentViews {
  open(pairingId: string): Promise<OwnComputerOpened>;
  /** Closes the views of computers that are no longer paired. */
  keep(pairingIds: readonly string[]): void;
}

export function createRemoteEnvironmentViews(sender: Pick<OwnComputerSender, "open">): RemoteEnvironmentViews {
  const views = new Map<string, ReturnType<typeof openViewWindow>>();
  const wanted = new Set<string>();
  return {
    async open(pairingId) {
      wanted.add(pairingId);
      const opened = await sender.open(pairingId);
      if (!opened.ok) return opened;
      const { origin } = new URL(opened.url);
      // Not "persist:": the session cookie goes with the window.
      const own = session.fromPartition(`remote-environment:${pairingId}`);
      // The tailnet reaches the computer; a proxy of this one, set by hand, by the system or by a PAC file, does not. Nothing else is loaded here.
      await desktopProxy().setOwnProxy(own, { mode: "direct" });
      if (!wanted.has(pairingId)) return { ok: false, error: "not-paired" };
      const pressed = `${origin}/environment/${REMOTE_PRESS_PATH}`;
      own.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, ({ url, webContentsId }, answer) => {
        const to = new URL(url);
        const contents = views.get(pairingId)?.page.webContents;
        if (to.origin + to.pathname !== pressed || webContentsId !== contents?.id) return answer({ cancel: to.origin !== origin });
        // The page only names a call. Whether the person pressed anything here is for this process to say, once for each press.
        if (!contents || !securitySettingsGestures.spend(contents)) return answer({ cancel: true });
        void own.fetch(pressed, { method: "POST", headers: { [REMOTE_PRESS_HEADER]: "1" }, body: to.searchParams.get("call") ?? "" })
          .catch((err: unknown) => log.warn({ err }, "a press did not reach the opened computer"))
          .finally(() => answer({ cancel: true }));
      });
      // Its copy buttons write to this computer's clipboard. Reading it, and everything else, stays refused.
      const mayWrite = (permission: string, from: string | undefined, isMainFrame: boolean) =>
        permission === "clipboard-sanitized-write" && isMainFrame && from !== undefined && URL.canParse(from) && new URL(from).origin === origin;
      own.setPermissionRequestHandler((_contents, permission, answer, details) => answer(mayWrite(permission, details.requestingUrl, details.isMainFrame)));
      own.setPermissionCheckHandler((_contents, permission, from, details) => mayWrite(permission, from, details.isMainFrame));
      const existing = views.get(pairingId);
      const view = existing ?? openViewWindow(opened.name, own);
      const { window, page } = view;
      if (!existing) {
        views.set(pairingId, view);
        window.on("closed", () => {
          views.delete(pairingId);
          void own.clearStorageData().catch((err: unknown) => log.warn({ err }, "the store of a closed view was not cleared"));
        });
        page.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        const stay = (event: { preventDefault: () => void }, url: string) => {
          const target = URL.canParse(url) ? new URL(url) : null;
          if (target?.origin !== origin || !target.pathname.startsWith("/environment/")) event.preventDefault();
        };
        page.webContents.on("will-navigate", stay);
        page.webContents.on("will-redirect", stay);
      }
      try {
        await page.webContents.loadURL(opened.url);
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.name : "unknown" }, "an opened computer did not show its screen");
        if (!window.isDestroyed()) window.destroy();
        return { ok: false, error: "no-answer" };
      }
      if (existing && !isBackgroundWindowRuntime()) window.show();
      return { ok: true };
    },
    keep(pairingIds) {
      for (const id of wanted) if (!pairingIds.includes(id)) wanted.delete(id);
      for (const [id, { window }] of [...views]) if (!pairingIds.includes(id) && !window.isDestroyed()) window.destroy();
    },
  };
}
