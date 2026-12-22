import { CHANNELS } from "../contract/app-contract.js";
import type { ExtensionChangedParams } from "../core-protocol/messages.js";
import { loopbackNotice } from "../core-protocol/loopback-method.js";
import type { SafeSendLogger } from "./safe-send.js";
import type { IpcDeps } from "./types.js";
import { broadcastToAppWindows } from "./window-fanout.js";

type Windows = Pick<IpcDeps, "getMainWindow" | "getAppWindows">;

const CHANNEL_OF = {
  enabled: CHANNELS.plugins.enabledChanged,
  uninstalled: CHANNELS.plugins.uninstallResult,
  runtime: CHANNELS.plugins.runtimeUpdated,
  content: CHANNELS.marketplaceContent.changed,
} as const satisfies Record<ExtensionChangedParams["change"], string>;

/** The core says what changed; main tells every app window. */
export function announceExtensionChange(windows: Windows, change: ExtensionChangedParams, logger?: SafeSendLogger): void {
  loopbackNotice("core", "extension/changed", notice => {
    broadcastToAppWindows(windows, CHANNEL_OF[notice.change], "payload" in notice ? notice.payload : undefined, { logger });
  })(change);
}
