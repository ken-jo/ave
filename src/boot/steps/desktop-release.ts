/** Release initialization is best-effort and must not prevent boot. */
import { whenSettingsRead } from "../../data/settings-read-state.js";
import { desktopProxy } from "../desktop-proxy-sessions.js";
import { signInToProxy } from "./desktop-network-fetch.js";
import { resolve } from "node:path";
import { app } from "electron";
import { createAutoUpdater } from "../../main/auto-updater.js";
import { getMainWindow, getMainWindows } from "../../main/app-state.js";
import { startCrashReporter } from "../../main/crash-reporter.js";
import { TelemetryService } from "../../main/telemetry.js";
import { PluginTelemetryClient } from "../../telemetry/client.js";
import { consentedTelemetryEndpoint } from "./service-endpoint.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { registerShutdownHook } from "../../main/app-shutdown.js";
import { onEvent } from "../types.js";
import { createLogger } from "../../lib/logger.js";
const log = createLogger("ave");

import type { ReleasePrepInput, ReleasePrepOutput } from "./post-boot.js";
// Where the updater looks first; the sign-in is to the proxy, not to this server.
const UPDATE_ORIGIN = "https://downloads.agent-connector.ai/";

export function prepareDesktopRelease(input: ReleasePrepInput): ReleasePrepOutput {
  const { mainWindow, settingsService, networkFetch } = input;
  let telemetry: TelemetryService | undefined;
  let pluginTelemetry: PluginTelemetryClient | undefined;
  let autoUpdaterStop: (() => void) | undefined;

  try {
    // Collect minidumps locally; remoteReporting alone controls whether they leave the machine.
    const crashReporter = startCrashReporter({
      userDataPath: app.getPath("userData"),
      telemetry: settingsService.get("telemetry"),
      remoteReporting: input.discretionaryEgress,
      isPackaged: app.isPackaged,
    });
    const unsubscribeTelemetry = settingsService.onChanged("telemetry", () => {
      crashReporter.updateSettings(settingsService.get("telemetry"));
      telemetry?.settingsChanged();
      pluginTelemetry?.settingsChanged();
    });
    registerShutdownHook("telemetry-settings-listener", unsubscribeTelemetry);
    if (!input.discretionaryEgress) {
      log.info("boot: release prep wired (local crash dumps only)");
      return { telemetry, pluginTelemetry, autoUpdaterStop };
    }
    if (!mainWindow) throw new Error("Interactive release services require a main window");
    telemetry = new TelemetryService({
      settings: () => settingsService.get("telemetry"),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      fetchImpl: networkFetch,
    });
    telemetry.start();
    telemetry.track("app_start");

    // Store device identity in the telemetry feature namespace.
    const deviceUuidPath = resolve(openFeatureNamespace("telemetry", undefined, { role: "ordinary" }).dir, "device-uuid");

    // Resolve the telemetry endpoint only for opted-in users; announcements have separate consent.
    const ptClient = new PluginTelemetryClient({
      settings: () => settingsService.get("telemetry"),
      endpoint: consentedTelemetryEndpoint(() => settingsService.get("telemetry"), input.serviceClient),
      deviceUuidPath,
      fetchImpl: networkFetch,
    });
    pluginTelemetry = ptClient;
    ptClient.start();

    const unsubscribePluginInstalled = onEvent("plugin.installed", (data) => {
      const d = data as { pluginId?: string; version?: string } | undefined;
      ptClient.track("plugin_install", {
        slug: d?.pluginId ?? "unknown",
        version: d?.version ?? "unknown",
      });
    });
    const unsubscribePluginUninstalled = onEvent("plugin.uninstalled", (data) => {
      const d = data as { pluginId?: string; version?: string } | undefined;
      ptClient.track("plugin_uninstall", {
        slug: d?.pluginId ?? "unknown",
        version: d?.version ?? "unknown",
      });
    });

    registerShutdownHook("plugin-telemetry-lifecycle-listeners", () => { unsubscribePluginInstalled(); unsubscribePluginUninstalled(); });
    const unsubscribePluginFailure = onEvent("plugin.lifecycle.failed", (data) => {
      if (!data || typeof data !== "object") return;
      const failure = data as { pluginId?: unknown; version?: unknown; errorClass?: unknown };
      if (typeof failure.pluginId !== "string" || typeof failure.version !== "string" || typeof failure.errorClass !== "string") return;
      ptClient.track("plugin_error", { slug: failure.pluginId, version: failure.version, errorClass: failure.errorClass });
    });
    registerShutdownHook("plugin-telemetry-errors-listener", unsubscribePluginFailure);

    registerShutdownHook("plugin-telemetry-flush", () => {
      try {
        ptClient.stop();
        void ptClient.flush();
      } catch (err) {
        log.warn("shutdown: plugin telemetry final flush failed: %s", (err as Error).message);
      }
    });

    const updater = createAutoUpdater({
      // Live, not the boot window: that one may be closed while others stay open.
      getWindows: getMainWindows,
      getDialogParent: getMainWindow,
      isEnabled: () => settingsService.get("updates")?.autoCheckEnabled ?? true,
      signInToProxy: async (session) => {
        const proxy = desktopProxy();
        if (await proxy.credentials()) await signInToProxy(UPDATE_ORIGIN, proxy, session);
      },
      getSkippedVersion: () => settingsService.get("updates")?.skippedVersion,
      setSkippedVersion: async (version) => {
        await settingsService.patch({
          updates: {
            ...settingsService.get("updates"),
            skippedVersion: version,
          },
        });
      },
    });
    whenSettingsRead(() => updater.start());
    autoUpdaterStop = updater.stop;
    const retainedTelemetry = telemetry;
    registerShutdownHook("auto-updater-and-telemetry-flush", () => {
      try { autoUpdaterStop?.(); } catch { /* noop */ }
      try {
        retainedTelemetry.stop();
        void retainedTelemetry.flush();
      } catch (err) {
        log.warn("shutdown: telemetry final flush failed: %s", (err as Error).message);
      }
    });
    log.info("boot: release prep wired (updater/crash/telemetry)");
  } catch (err) {
    log.warn("boot: release prep init failed (non-fatal): %s", (err as Error).message);
  }

  return { telemetry, pluginTelemetry, autoUpdaterStop };
}
