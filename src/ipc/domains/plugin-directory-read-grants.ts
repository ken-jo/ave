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
    const list = async (restart?: "deferred" | "failed"): Promise<PluginDirectoryReadSettingsResult> => {
      if (process.platform !== "win32") return { ok: true, workerId: null, rows: [], ...(restart ? { restart } : {}) };
      const records = readPluginDirectoryReadGrants().filter(grant => grant.pluginId === pluginId);
      const declaredWorker = declaredPluginDirectoryReadWorker(runtime.getPluginManifest(pluginId)?.capabilities);
      let workerId: string | null = null;
      let approvalUnavailable: PluginDirectoryReadGrantError["code"] | undefined;
      if (records.some(record => record.revocationPending)) {
        approvalUnavailable = "plugin-read-root-revocation-pending";
      } else if (declaredWorker !== undefined || records.length > 0) {
        try {
          workerId = (await runtime.directoryReadApprovalSubject(pluginId)).principal.workerId;
        } catch (error) {
          approvalUnavailable = error instanceof PluginDirectoryReadGrantError ? error.code : "plugin-read-root-unverified";
        }
      }
      const active = runtime.activeDirectoryReadGrantIds(pluginId);
      return {
        ok: true,
        workerId,
        ...(approvalUnavailable ? { approvalUnavailable } : {}),
        ...(restart ? { restart } : {}),
        rows: records.map(record => ({
          grantId: record.grantId, canonicalPath: record.canonicalPath, workerId: record.workerId,
          revocationPending: record.revocationPending === true,
          active: !record.revocationPending && active.includes(record.grantId),
        })),
      };
    };
    let ownsRequest = false;
    let stopWatchingNavigation: (() => void) | undefined;
    try {
      if (action === "list") return await list();
      if (inFlight.has(pluginId)) return { ok: false, error: "plugin-read-root-unverified" };
      inFlight.add(pluginId);
      ownsRequest = true;
      if (action === "revoke" && typeof grantId === "string") {
        await runtime.revokeDirectoryReadGrant(pluginId, grantId);
        return await list();
      }
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent || parent.isDestroyed()) return { ok: false, error: "unauthorized-frame" };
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
      const shown = await runtime.directoryReadApprovalSubject(pluginId);
      if (!frameCurrent()) return { ok: false, error: "unauthorized-frame" };
      const directory = await confirmPluginDirectoryRead(parent, pluginId, shown.principal.workerId, path => {
        if (!frameCurrent()) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
        shown.assertCurrent(path);
      });
      if (!directory) return await list();
      await withPluginInstallLock(pluginId, async () => {
        const hold = holdVerifiedPluginDirectoryReadRoot(directory);
        try {
          const current = await runtime.directoryReadApprovalSubject(pluginId);
          if (!samePluginDirectoryReadPrincipal(shown.principal, current.principal)) {
            throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
          }
          hold.holdEligibleChild();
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
      let restart: Awaited<ReturnType<typeof runtime.restartPlugin>>;
      try {
        restart = await runtime.restartPlugin(pluginId);
      } catch {
        restart = "failed";
      }
      return await list(restart === "started" ? undefined : restart === "failed" ? "failed" : "deferred");
    } catch (error) {
      return { ok: false, error: error instanceof PluginDirectoryReadGrantError ? error.code : "plugin-read-root-unverified" };
    } finally {
      stopWatchingNavigation?.();
      if (ownsRequest) inFlight.delete(pluginId);
    }
  });
}
