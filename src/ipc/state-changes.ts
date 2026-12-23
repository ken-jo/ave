import { desktopNotice } from "../boot/desktop-loopback.js";
import { CHANNELS } from "../contract/app-contract.js";
import type { StateChangedParams } from "../core-protocol/messages.js";
import type { IpcDeps } from "./types.js";
import { broadcastToAppWindows } from "./window-fanout.js";

const CHANNEL_OF = {
  telegram: CHANNELS.telegramConnection.changed,
  tailnetSharing: CHANNELS.tailnetSharing.changed,
} as const satisfies Record<StateChangedParams["change"], string>;

/** The core says what changed; main tells every app window. */
export function announceStateChange(windows: Pick<IpcDeps, "getMainWindow" | "getAppWindows">, change: StateChangedParams): void {
  desktopNotice("core", "state/changed", notice => {
    broadcastToAppWindows(windows, CHANNEL_OF[notice.change], {});
  })(change);
}
