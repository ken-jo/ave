import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { mainWindowForContents, getMainWindows } from "../../main/app-state.js";
import type { BrowserWorkspaceService } from "../../main/browser/browser-workspace.js";
import { BROWSER_WORKSPACE_ERRORS, parseBrowserWorkspaceRequest, type BrowserWorkspaceError, type BrowserWorkspaceRequests, type BrowserWorkspaceResult } from "../../shared/browser-workspace.js";
import { createCoreCommands } from "../core-command.js";
import { admitHostRendererSender } from "../gated.js";
import { sendToWindow } from "../safe-send.js";
import type { IpcDeps } from "../types.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger("browser-workspace-ipc");
const ERRORS: ReadonlySet<string> = new Set(BROWSER_WORKSPACE_ERRORS);

export function registerBrowserWorkspaceHandlers(deps: IpcDeps, service: BrowserWorkspaceService): void {
  service.onChanged((windowId, state) => {
    sendToWindow(getMainWindows().find((window) => window.id === windowId), CHANNELS.browserWorkspace.changed, state, log);
  });
  service.onPageShortcut((windowId, shortcut) => {
    sendToWindow(getMainWindows().find((window) => window.id === windowId), CHANNELS.browserWorkspace.pageShortcut, shortcut, log);
  });
  service.onFindResult((windowId, result) => {
    sendToWindow(getMainWindows().find((window) => window.id === windowId), CHANNELS.browserWorkspace.findResult, result, log);
  });
  service.onOpenTab((windowId, request) => {
    sendToWindow(getMainWindows().find((window) => window.id === windowId), CHANNELS.browserWorkspace.openTab, request, log);
  });
  function register<K extends keyof BrowserWorkspaceRequests>(operation: K, execute: (windowId: number, request: BrowserWorkspaceRequests[K]) => unknown | Promise<unknown>): void {
    const channel = CHANNELS.browserWorkspace[operation];
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, payload: unknown): Promise<BrowserWorkspaceResult<unknown>> => {
      if (!admitHostRendererSender(event, channel)) return { ok: false, error: "unauthorized-frame" };
      const window = mainWindowForContents(event.sender);
      if (!window || window.isDestroyed()) return { ok: false, error: "unauthorized-frame" };
      const request = parseBrowserWorkspaceRequest(operation, payload);
      if (request === null) return { ok: false, error: "bad-request" };
      try { return { ok: true, value: await execute(window.id, request) }; }
      catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (ERRORS.has(code)) return { ok: false, error: code as BrowserWorkspaceError };
        log.warn({ error, operation }, "browser workspace operation failed");
        throw error;
      }
    });
  }
  register("getState", (windowId) => service.getState(windowId));
  register("setBookmark", (windowId, request) => service.setBookmark(windowId, request));
  register("clearHistory", (windowId) => service.clearHistory(windowId));
  register("setSitePermission", (windowId, request) => service.setSitePermission(windowId, request));
  register("find", (windowId, request) => service.find(windowId, request));
  register("stopFind", (windowId, request) => service.stopFind(windowId, request));
  register("zoom", (windowId, request) => service.zoom(windowId, request));
  register("preview", (windowId, request) => service.preview(windowId, request));
  register("capture", (windowId, request) => service.capture(windowId, request));
  register("retryLoad", (windowId, request) => service.retryLoad(windowId, request));
  register("load", (windowId, request) => service.load(windowId, request));
  register("userNavigation", (windowId, request) => service.userNavigation(windowId, request));
  register("answerPrompt", (windowId, request) => service.answerPrompt(windowId, request));
  register("setPageShortcuts", (windowId, request) => service.setPageShortcuts(windowId, request));
  register("deleteHistory", (windowId, request) => service.deleteHistory(windowId, request));
  // The agent's site access lives in the permission manager's session memory. These two only read it and take it back for
  // the site a tab shows; granting stays with the approval card.
  // Main finds the conversation of the tab; the core answers for its grant.
  const { command } = createCoreCommands();
  type SiteOf = { session: string; origin: string };
  const granted = command(CHANNELS.browserWorkspace.agentSiteGrant, ({ session, origin }: SiteOf) =>
    // Without a permission manager nothing was ever granted.
    deps.conversationLoop.permissionManager?.browserSites.granted(session, origin) ?? null);
  const revoke = command(CHANNELS.browserWorkspace.revokeAgentSiteGrant, ({ session, origin }: SiteOf) => {
    deps.conversationLoop.permissionManager?.browserSites.revoke(session, origin);
    return null;
  });
  register("agentSiteGrant", async (windowId, request) => {
    const session = service.agentSessionForSite(windowId, request);
    return { grant: session === null ? null : await granted({ session, origin: request.origin }) };
  });
  register("revokeAgentSiteGrant", (windowId, request) => {
    const session = service.agentSessionForSite(windowId, request);
    return session === null ? null : revoke({ session, origin: request.origin });
  });
  register("clearData", (windowId, request) => service.clearData(windowId, request));
  register("clearSiteData", (windowId, request) => service.clearSiteData(windowId, request));
  register("showDownload", (windowId, request) => service.showDownload(windowId, request));
  register("cancelDownload", (windowId, request) => service.cancelDownload(windowId, request));
  register("stopLoad", (windowId, request) => service.stopLoad(windowId, request));
}
