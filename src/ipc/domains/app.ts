import { logPermissionEvent } from "../../lib/permission-log.js";
// Use the shared app version; the runtime's version API reports the binary version in unpackaged runs.
// The host-renderer guard is the disclosure boundary for this unprojected response.
import { ipcMain, type WebContents } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import type { IpcDeps } from "../types.js";
import { hasUserKeyboardIntent } from "../../shared/chat-origin.js";
import { endedInCrash, readLogRuns, reportLogLines } from "../../lib/error-report-log.js";
import { resolveEnvBackedBoolean } from "../../shared/env-backed-settings.js";
import { aveHome } from "../../shared/ave-home.js";
import type { ErrorReportContextResult } from "../../shared/error-report.js";
import { join, resolve } from "node:path";
import type { AppRelaunchError, AppRelaunchResult } from "../../shared/app-relaunch.js";
import { hasMarketplaceInstallInFlight } from "../../marketplace/app/install-lifecycle.js";
import { isAppUpdateInstallRequested } from "../../main/app-update-install-intent.js";
import { isAppRelaunchRequested, setAppRelaunchRequested } from "../../main/app-relaunch-state.js";

export function registerAppHandlers(deps: IpcDeps): void {
  const systemAtBoot = deps.settingsService.get("system");
  const startupSettings: import("../../shared/restart-settings.js").BootSystemSettings = {
    hardwareAcceleration: systemAtBoot.hardwareAcceleration,
    corpCaEnabled: systemAtBoot.corpCaEnabled,
    corpCaCommonName: systemAtBoot.corpCaCommonName,
    corpCaDebugLog: systemAtBoot.corpCaDebugLog,
  };
  const bootSettings: import("../../shared/restart-settings.js").BootSettingsSnapshot = {
    startupSettings,
    bootCrashReportEndpoint: deps.settingsService.get("telemetry").crashReportEndpoint,
    bootLocalApi: resolveEnvBackedBoolean("system.localApiServer", systemAtBoot.localApiServer === true, process.env, false)
      || resolveEnvBackedBoolean("features.a2aLoopbackServer", deps.settingsService.get("features")?.a2aLoopbackServer === true, process.env, false),
  };
  ipcMain.handle(CHANNELS.app.relaunch, (event, payload: unknown): AppRelaunchResult => {
    const refuse = (error: AppRelaunchError): AppRelaunchResult => {
      logPermissionEvent("app_relaunch_refused", { channel: CHANNELS.app.relaunch, reasonCode: error }, "warn");
      return { ok: false, error };
    };
    const window = deps.getMainWindow();
    const mainFrame = event.senderFrame !== null && event.senderFrame === event.sender?.mainFrame;
    if (!validateHostRendererSender(event) || !mainFrame || !window || window.isDestroyed() || window.webContents !== event.sender) {
      auditUnauthorized(CHANNELS.app.relaunch);
      return { ok: false, error: "unauthorized-frame" };
    }
    const intent = payload && typeof payload === "object" && "intent" in payload ? payload.intent : undefined;
    if (!hasUserKeyboardIntent(intent)) return refuse("user-keyboard-required");
    if (isAppRelaunchRequested()) return refuse("relaunch-in-progress");
    if (hasMarketplaceInstallInFlight()) return refuse("plugin-install-in-progress");
    if (isAppUpdateInstallRequested()) return refuse("update-install-in-progress");
    if (!deps.relaunchApp) return refuse("relaunch-unsupported");
    setAppRelaunchRequested(true);
    try {
      deps.relaunchApp();
      return { ok: true };
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code !== "relaunch-in-progress") setAppRelaunchRequested(false);
      return refuse(code === "relaunch-unsupported" || code === "relaunch-in-progress" ? code : "relaunch-failed");
    }
  });
  ipcMain.handle(CHANNELS.app.info, async (e) => {
    if (!admitHostRendererSender(e, CHANNELS.app.info)) return UNAUTHORIZED_FRAME;
    const { app } = await import("electron");
    return {
      version: getAveAppVersion(),
      electronVersion: process.versions.electron ?? "",
      nodeVersion: process.versions.node ?? "",
      chromeVersion: process.versions.chrome ?? "",
      v8Version: process.versions.v8 ?? "",
      platform: process.platform,
      arch: process.arch,
      userDataPath: app.getPath("userData"),
      ...bootSettings,
    };
  });
  // Every window asks when it opens. One window at a time shows the entry, also after a reload, until the person opens or clears it.
  let crashNoticeWindow: WebContents | null = null;
  let crashNoticeSettled = false;
  ipcMain.handle(CHANNELS.app.errorReportContext, async (e, raw: unknown): Promise<ErrorReportContextResult | typeof UNAUTHORIZED_FRAME> => {
    if (!admitHostRendererSender(e, CHANNELS.app.errorReportContext)) return UNAUTHORIZED_FRAME;
    const request = raw && typeof raw === "object" ? raw as { scope?: unknown; at?: unknown } : {};
    const previous = request.scope === "previous" || request.scope === "crash-notice";
    if (request.scope === "crash-notice-settled") {
      crashNoticeSettled = true;
      return { ok: true, context: null };
    }
    if (request.scope === "crash-notice") {
      const shownElsewhere = crashNoticeWindow !== null && crashNoticeWindow !== e.sender && !crashNoticeWindow.isDestroyed();
      if (crashNoticeSettled || shownElsewhere) return { ok: true, context: null };
      crashNoticeWindow = e.sender;
    }
    const { app } = await import("electron");
    const runs = readLogRuns(join(aveHome(), "logs"), process.pid);
    if (previous && !endedInCrash(runs.previous, resolve(app.getPath("userData"), "crash-dumps"))) return { ok: true, context: null };
    const at = typeof request.at === "number" && Number.isFinite(request.at) ? request.at : Date.now();
    return {
      ok: true,
      context: {
        version: getAveAppVersion(),
        platform: process.platform,
        osVersion: process.getSystemVersion(),
        arch: process.arch,
        lines: previous ? reportLogLines(runs.previous) : reportLogLines(runs.current, at),
      },
    };
  });
}
