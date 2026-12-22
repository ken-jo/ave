import { notifyBootstrapStatus } from "../boot/bootstrap-status.js";
import { desktopNotice } from "../boot/desktop-loopback.js";
import { CHANNELS } from "../contract/app-contract.js";
import type { ExtensionChangedParams } from "../core-protocol/messages.js";
import { getBootInstallNotice, setBootInstallNotice } from "../main/app-state.js";
import type { AppBootstrapStatus } from "../shared/bootstrap-status.js";
import { mergeBootInstallNotices, type BootInstallNoticeView } from "../shared/git-marketplace.js";
import type { SafeSendLogger } from "./safe-send.js";
import type { IpcDeps } from "./types.js";
import { broadcastToAppWindows } from "./window-fanout.js";

type Windows = Pick<IpcDeps, "getMainWindow" | "getAppWindows">;

const CHANNEL_OF = {
  enabled: CHANNELS.plugins.enabledChanged,
  uninstalled: CHANNELS.plugins.uninstallResult,
  runtime: CHANNELS.plugins.runtimeUpdated,
  content: CHANNELS.marketplaceContent.changed,
  catalog: CHANNELS.gitMarketplace.catalogChanged,
  syncProgress: CHANNELS.gitMarketplace.syncProgress,
  installProgress: CHANNELS.gitMarketplace.installProgress,
  updates: CHANNELS.marketplace.updatesAvailable,
  updateStatus: CHANNELS.gitMarketplace.updateStatusChanged,
} as const satisfies Record<Exclude<ExtensionChangedParams["change"], "bootInstalls" | "bootstrap">, string>;

/** The core says what changed; main tells every app window. */
export function announceExtensionChange(windows: Windows, change: ExtensionChangedParams, logger?: SafeSendLogger): void {
  desktopNotice("core", "extension/changed", notice => {
    if (notice.change === "bootstrap") {
      notifyBootstrapStatus(windows.getMainWindow(), notice.payload as unknown as AppBootstrapStatus);
      return;
    }
    if (notice.change === "bootInstalls") {
      setBootInstallNotice(mergeBootInstallNotices(getBootInstallNotice(), notice.payload as unknown as BootInstallNoticeView));
      broadcastToAppWindows(windows, CHANNELS.gitMarketplace.bootInstallsApplied, undefined, { logger });
      return;
    }
    broadcastToAppWindows(windows, CHANNEL_OF[notice.change], "payload" in notice ? notice.payload : undefined, { logger });
  })(change);
}
