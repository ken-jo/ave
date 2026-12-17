import { BrowserWindow, ipcMain } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { PluginDirectoryReadGrantError } from "../../permissions/plugin-directory-read-grant-types.js";
import type { PluginDirectoryReadSettingsResult } from "../../shared/plugin-directory-read-settings.js";
import { UUID_PATTERN } from "../../shared/uuid.js";
import { validateAppWindowMainFrameSender } from "../app-window-sender.js";
import { auditUnauthorized } from "../gated.js";
import type { IpcDeps } from "../types.js";

export function registerPluginDirectoryReadGrants(deps: Pick<IpcDeps, "pluginRuntime" | "getMainWindow" | "getAppWindows">): void {
  const runtime = deps.pluginRuntime;
  const inFlight = new Set<string>();
  ipcMain.handle(CHANNELS.plugins.directoryReadGrants, async (event, input: unknown): Promise<PluginDirectoryReadSettingsResult> => {
    if (!validateAppWindowMainFrameSender(event, deps)) {
      auditUnauthorized(CHANNELS.plugins.directoryReadGrants);
      return { ok: false, error: "unauthorized-frame" };
    }
    if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "plugin-read-root-unverified" };
    const { pluginId, action, grantId } = input as Record<string, unknown>;
    if (typeof pluginId !== "string" || !/^[a-z][a-z0-9-]*$/u.test(pluginId)
      || (action !== "list" && action !== "approve" && action !== "revoke")
      || (action === "revoke" && (typeof grantId !== "string" || !UUID_PATTERN.test(grantId)))
      || Object.keys(input).some(key => key !== "action" && key !== "pluginId" && !(action === "revoke" && key === "grantId"))) {
      return { ok: false, error: "plugin-read-root-unverified" };
    }
    let ownsRequest = false;
    let stopWatchingNavigation: (() => void) | undefined;
    try {
      if (action !== "list") {
        if (inFlight.has(pluginId)) return { ok: false, error: "plugin-read-root-unverified" };
        inFlight.add(pluginId);
        ownsRequest = true;
      }
      const parent = action === "approve" ? BrowserWindow.fromWebContents(event.sender) : null;
      if (action === "approve" && (!parent || parent.isDestroyed())) return { ok: false, error: "unauthorized-frame" };
      const frame = event.senderFrame;
      const frameUrl = frame?.url;
      let navigated = false;
      const handleNavigation = ({ isMainFrame, isSameDocument }: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (isMainFrame && !isSameDocument) navigated = true;
      };
      const sender = event.sender;
      sender.on("did-start-navigation", handleNavigation);
      stopWatchingNavigation = () => sender.removeListener("did-start-navigation", handleNavigation);
      const frameCurrent = () => !navigated && validateAppWindowMainFrameSender(event, deps)
        && event.senderFrame === frame && frame?.url === frameUrl;
      const { handlePluginDirectoryReadGrants } = await import("./plugin-directory-read-grants.js");
      if (!frameCurrent()) return { ok: false, error: "unauthorized-frame" };
      if (parent) return await handlePluginDirectoryReadGrants(runtime, pluginId, { action: "approve", parent, frameCurrent });
      return await handlePluginDirectoryReadGrants(runtime, pluginId,
        action === "revoke" && typeof grantId === "string" ? { action, grantId } : { action: "list" });
    } catch (error) {
      return { ok: false, error: error instanceof PluginDirectoryReadGrantError ? error.code : "plugin-read-root-unverified" };
    } finally {
      stopWatchingNavigation?.();
      if (ownsRequest) inFlight.delete(pluginId);
    }
  });
}
