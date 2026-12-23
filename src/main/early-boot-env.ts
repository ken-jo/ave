// Run before app.whenReady(): protocol privileges and command-line switches must precede network-service startup.
import { existsSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { app, protocol, shell } from "electron";
import { DEFAULT_LOCALE, translate } from "../i18n/index.js";
import { EXEC_FAILURE_EXIT_CODE } from "./exec-mode.js";
import { createLogger } from "../lib/logger.js";
import { ensureWorkspaceCwd } from "./ensure-workspace-cwd.js";
import { MCP_APP_CUSTOM_SCHEME } from "./mcp-app-protocol.js";
import { CONTENT_ASSET_CUSTOM_SCHEME } from "./content-asset-protocol.js";
import { scrubPackagedProcessEnv } from "./packaged-env-scrub.js";
import { configureE2eWindowPolicy } from "./e2e-window-policy.js";
import { isBackgroundWindowRuntime } from "./e2e-window-presentation.js";
import { applyAppUserAgentFallback } from "./browser-user-agent.js";
import { resolveAppIconPath } from "./app-icon.js";
import {
  readPersistedHardwareAccelerationSync,
  resolveHardwareAcceleration,
} from "./persisted-hardware-acceleration.js";
import { isIsolatedPackagedStart } from "./isolated-start.js";
import { isWindowsNotificationCleanupInProgress } from "./windows-notification-cleanup-lock.js";

const log = createLogger("ave");
const APP_USER_MODEL_ID = "ai.agent-connector.ave";
const WINDOWS_TOAST_ACTIVATOR_CLSID =
  "{62FD3EFB-B3D2-4235-9402-6979F52C0286}";
// An unpackaged run registers its bare electron.exe as the toast activator; under the product CLSID that hijacks clicks on the installed app's
// notifications into Electron's default app.
const DEV_APP_USER_MODEL_ID = "ai.agent-connector.ave.dev";
const DEV_WINDOWS_TOAST_ACTIVATOR_CLSID =
  "{3A31E029-A551-4866-84E0-3F814EE74B69}";

/**
 * Electron's notification setup reuses the CLSID stored in `Programs\<exe product name>.lnk` over setToastActivatorCLSID; for an
 * unpackaged run that is `Electron.lnk`. A dev run from before the separate dev identity left that shortcut carrying the product
 * CLSID, and keeping it would re-point the installed app's activator at electron.exe on every dev launch. Remove only that stale
 * shortcut; a shortcut that cannot be read or removed stops the dev boot rather than adopting the product CLSID.
 */
function removeStaleDevToastShortcut(): void {
  const shortcut = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Electron.lnk");
  if (!existsSync(shortcut)) return;
  let clsid: string | undefined;
  try {
    clsid = shell.readShortcutLink(shortcut).toastActivatorClsid;
  } catch (cause) {
    throw new Error(`Cannot read ${shortcut} to check its toast activator; remove it, then start Ave again`, { cause });
  }
  if (clsid?.replace(/[{}]/g, "").toUpperCase() !== WINDOWS_TOAST_ACTIVATOR_CLSID.replace(/[{}]/g, "")) return;
  try {
    unlinkSync(shortcut);
  } catch (cause) {
    throw new Error(`Cannot remove ${shortcut}, which carries the installed app's toast activator; remove it, then start Ave again`, { cause });
  }
  log.warn({ shortcut }, "notifications: removed a stale shortcut that carried the installed app's toast activator");
}

export function applyRuntimeAppIcon() {
  if (isBackgroundWindowRuntime()) return;
  const iconPath = resolveAppIconPath();
  if (iconPath && process.platform === "darwin" && app.dock) {
    app.dock.setIcon(iconPath);
  }
}

export function runEarlyBootEnv(allowNoticeWindow = true): void {
  configureE2eWindowPolicy();
  const workspaceCwd = ensureWorkspaceCwd(true);
  if (workspaceCwd === undefined && !allowNoticeWindow) {
    try {
      writeSync(2, `${translate(DEFAULT_LOCALE, "shellExecution.homePrivacyHelperUnavailable")}\n`);
    } finally {
      process.exit(EXEC_FAILURE_EXIT_CODE);
    }
  }
  if (workspaceCwd !== undefined) log.info({ workspaceCwd }, "main: cwd anchored to ~/.ave/workspace");

  // Electron takes the privileged schemes in a single call before `app.ready`. The MCP-app sandbox-proxy document needs `standard: true` for a real
  // origin; installed fonts load from `ave-content:`.
  protocol.registerSchemesAsPrivileged([MCP_APP_CUSTOM_SCHEME, CONTENT_ASSET_CUSTOM_SCHEME]);

  if (process.platform === "linux" && process.env.WSL_DISTRO_NAME) {
    app.commandLine.appendSwitch("enable-features", "UseOzonePlatform");
    if (process.env.WAYLAND_DISPLAY) {
      app.commandLine.appendSwitch("ozone-platform-hint", "wayland");
    } else if (process.env.DISPLAY) {
      app.commandLine.appendSwitch("ozone-platform-hint", "x11");
    }
  }
  // Set the app name before any userData read, including GPU preferences, so settings resolve to the correct profile.
  app.setName("Ave");
  // Before any session or net.request exists, so the default session never carries the Electron token.
  applyAppUserAgentFallback();

  // Apply acceleration before readiness; software rendering still has a compositor child and requires packaged graphics libraries.
  if (
    !resolveHardwareAcceleration({
      setting: readPersistedHardwareAccelerationSync(app.getPath("userData")),
      env: process.env,
      platform: process.platform,
    })
  ) {
    app.disableHardwareAcceleration();
  }

  // Windows notifications require an AppUserModelId to appear under the app identity; other platforms treat this as a no-op.
  app.setAppUserModelId(app.isPackaged ? APP_USER_MODEL_ID : DEV_APP_USER_MODEL_ID);
  // Electron 43 otherwise creates a fresh random toast activator CLSID when the current-user notification shortcut is absent. Pin a product-owned ID
  // before any Notification presenter can initialize so reinstall/repair does not accumulate orphaned HKCU CLSID registrations.
  if (process.platform === "win32") {
    if (!app.isPackaged) removeStaleDevToastShortcut();
    else {
      let cleanupInProgress = false;
      try {
        cleanupInProgress = isWindowsNotificationCleanupInProgress(app.getPath("appData"));
      } catch {
        // Startup proceeds when roaming application data cannot be resolved.
      }
      if (cleanupInProgress) {
        log.error("notifications: uninstall cleanup is in progress for this user; exiting");
        app.exit(1);
        throw new Error("Ave is being uninstalled for this user");
      }
    }
    app.setToastActivatorCLSID(app.isPackaged ? WINDOWS_TOAST_ACTIVATOR_CLSID : DEV_WINDOWS_TOAST_ACTIVATOR_CLSID);
  }

  // Scrub development and test flags before packaged children inherit them so diagnostic signals reflect shipped behavior.
  if (app.isPackaged) {
    scrubPackagedProcessEnv(process.env);
    // Force production mode in packaged builds; the runtime does not set it and inherited development values enable dev affordances.
    process.env.NODE_ENV = "production";
    // Pages can create the OS presenter too, which would point the installed app's notification entry at this copy
    // (see desktop-host-runtime.ts).
    if (process.platform === "win32" && isIsolatedPackagedStart()) app.commandLine.appendSwitch("disable-notifications");
  }
}
