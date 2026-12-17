import { BrowserWindow, ipcMain } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { confirmPluginDirectoryRead } from "../../main/host-api/plugin-directory-read-approval.js";
import { approvePluginDirectoryReadGrant, readPluginDirectoryReadGrants } from "../../permissions/permission-settings-store.js";
import {
  declaredPluginDirectoryReadWorker, holdVerifiedPluginDirectoryReadRoot, samePluginDirectoryReadPrincipal,
} from "../../permissions/plugin-directory-read-grants.js";
import { PluginDirectoryReadGrantError } from "../../permissions/plugin-directory-read-grant-types.js";
import { withPluginInstallLock } from "../../plugins/install-lifecycle.js";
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
    const list = (): PluginDirectoryReadSettingsResult => {
      if (process.platform !== "win32") return { ok: true, workerId: null, rows: [] };
      const workerId = declaredPluginDirectoryReadWorker(runtime.getPluginManifest(pluginId)?.capabilities) ?? null;
      return {
        ok: true,
        workerId,
        rows: readPluginDirectoryReadGrants().filter(grant => grant.pluginId === pluginId).map(record => ({
          grantId: record.grantId, canonicalPath: record.canonicalPath, workerId: record.workerId,
          revocationPending: record.revocationPending === true,
        })),
      };
    };
    let ownsRequest = false;
    try {
      if (action === "list") return list();
      if (inFlight.has(pluginId)) return { ok: false, error: "plugin-read-root-unverified" };
      inFlight.add(pluginId);
      ownsRequest = true;
      if (action === "revoke" && typeof grantId === "string") {
        await runtime.revokeDirectoryReadGrant(pluginId, grantId);
        return list();
      }
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent || parent.isDestroyed()) return { ok: false, error: "unauthorized-frame" };
      const frame = event.senderFrame;
      const frameUrl = frame?.url;
      const frameCurrent = () => event.senderFrame === frame && frame?.url === frameUrl && validateAppWindowMainFrameSender(event, deps);
      const shown = await runtime.directoryReadApprovalSubject(pluginId);
      const directory = await confirmPluginDirectoryRead(parent, pluginId, shown.principal.workerId, path => {
        if (!frameCurrent()) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
        shown.assertCurrent(path);
      });
      if (!directory) return list();
      await withPluginInstallLock(pluginId, async () => {
        const hold = holdVerifiedPluginDirectoryReadRoot(directory);
        try {
          const current = await runtime.directoryReadApprovalSubject(pluginId);
          if (!samePluginDirectoryReadPrincipal(shown.principal, current.principal)) {
            throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
          }
          const isCurrent = () => {
            if (!frameCurrent()) return false;
            shown.assertCurrent(directory.canonicalPath);
            current.assertCurrent(directory.canonicalPath);
            hold.assertCurrent();
            return true;
          };
          await approvePluginDirectoryReadGrant(current.principal, directory, { isCurrent, refresh: async () => isCurrent() });
        } finally {
          hold.release();
        }
      });
      if (await runtime.restartPlugin(pluginId) !== "started") {
        return { ok: false, error: "plugin-read-root-unverified" };
      }
      return list();
    } catch (error) {
      return { ok: false, error: error instanceof PluginDirectoryReadGrantError ? error.code : "plugin-read-root-unverified" };
    } finally {
      if (ownsRequest) inFlight.delete(pluginId);
    }
  });
}
