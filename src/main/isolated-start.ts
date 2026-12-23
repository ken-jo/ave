import { app } from "electron";
import { defaultAveHome } from "../shared/ave-home.js";
import { getPackagedWindowsProtocolMarkerState, isolatedStartReason } from "./ave-protocol-registration.js";

/**
 * Whether this is a packaged Windows copy, not the installed one, started beside the user's real profile (another AVE_HOME, or
 * --user-data-dir). It must not take over the installed app's notification entry and login item. The installer's marker beside
 * the executable identifies the installed copy. Call it after the packaged-env scrub.
 */
export function isIsolatedCopyStart(): boolean {
  return process.platform === "win32" && app.isPackaged && isolatedStartReason({
    env: process.env,
    defaultAveHome: defaultAveHome(),
    platform: process.platform,
    hasUserDataDirSwitch: app.commandLine.hasSwitch("user-data-dir"),
  }) !== null && getPackagedWindowsProtocolMarkerState(process.execPath) !== "present";
}
