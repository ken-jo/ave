import { app } from "electron";
import { defaultAveHome } from "../shared/ave-home.js";
import { isolatedStartReason } from "./ave-protocol-registration.js";

/**
 * Whether this packaged start runs beside the user's real profile (another AVE_HOME, or --user-data-dir). It must not take over
 * per-user OS entries that belong to the installed app: its notification activator and shortcut, and its login item.
 * Call it after the packaged-env scrub.
 */
export function isIsolatedPackagedStart(): boolean {
  return app.isPackaged && isolatedStartReason({
    env: process.env,
    defaultAveHome: defaultAveHome(),
    platform: process.platform,
    hasUserDataDirSwitch: app.commandLine.hasSwitch("user-data-dir"),
  }) !== null;
}
