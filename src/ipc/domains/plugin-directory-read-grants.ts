import type { BrowserWindow } from "electron";
import { confirmPluginDirectoryRead } from "../../main/host-api/plugin-directory-read-approval.js";
import { approvePluginDirectoryReadGrant, readPluginDirectoryReadGrants } from "../../permissions/plugin-directory-read-grant-store.js";
import {
  declaredPluginDirectoryReadWorker, loadVerifiedPluginDirectoryReadRoot, samePluginDirectoryReadPrincipal,
} from "../../permissions/plugin-directory-read-grants.js";
import { PluginDirectoryReadGrantError } from "../../permissions/plugin-directory-read-grant-types.js";
import { getExtensionBackendPlan } from "../../permissions/sandbox-capability.js";
import { withPluginInstallLock } from "../../plugins/install-lifecycle.js";
import type { PluginDirectoryReadSettingsResult } from "../../shared/plugin-directory-read-settings.js";
import type { IpcDeps } from "../types.js";

export async function handlePluginDirectoryReadGrants(
  runtime: IpcDeps["pluginRuntime"],
  pluginId: string,
  request: { action: "list" } | { action: "revoke"; grantId: string }
    | { action: "approve"; parent: BrowserWindow; frameCurrent: () => boolean },
): Promise<PluginDirectoryReadSettingsResult> {
  const list = async (restart?: "deferred" | "failed"): Promise<PluginDirectoryReadSettingsResult> => {
    if (process.platform !== "win32") return { ok: true, workerId: null, rows: [], ...(restart ? { restart } : {}) };
    const records = readPluginDirectoryReadGrants().filter(grant => grant.pluginId === pluginId);
    const declaredWorker = declaredPluginDirectoryReadWorker(runtime.getPluginManifest(pluginId)?.capabilities);
    let workerId: string | null = null;
    let approvalUnavailable: PluginDirectoryReadGrantError["code"] | undefined;
    if (records.some(record => record.revocationPending)) {
      approvalUnavailable = "plugin-read-root-revocation-pending";
    } else if (getExtensionBackendPlan()?.readiness !== "off" && (declaredWorker !== undefined || records.length > 0)) {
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
  if (request.action === "list") return await list();
  if (request.action === "revoke") {
    await runtime.revokeDirectoryReadGrant(pluginId, request.grantId);
    return await list();
  }
  const { parent, frameCurrent } = request;
  const shown = await runtime.directoryReadApprovalSubject(pluginId);
  if (!frameCurrent()) return { ok: false, error: "unauthorized-frame" };
  const directory = await confirmPluginDirectoryRead(parent, pluginId, shown.principal.workerId, path => {
    if (!frameCurrent()) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    shown.assertCurrent(path);
  });
  if (!directory) return await list();
  await withPluginInstallLock(pluginId, async () => {
    const holdVerifiedPluginDirectoryReadRoot = await loadVerifiedPluginDirectoryReadRoot();
    const hold = holdVerifiedPluginDirectoryReadRoot(directory);
    try {
      const current = await runtime.directoryReadApprovalSubject(pluginId);
      if (!samePluginDirectoryReadPrincipal(shown.principal, current.principal)) {
        throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
      }
      await hold.holdEligibleChild();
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
}
