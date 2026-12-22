import type { PermissionChangedParams } from "../core-protocol/messages.js";
import { loopbackNotice } from "../core-protocol/loopback-method.js";
import { PERMISSIONS } from "../shared/ipc-channels.js";
import type { IpcDeps } from "./types.js";
import { broadcastToAppWindows } from "./window-fanout.js";

type Windows = Pick<IpcDeps, "getMainWindow" | "getAppWindows">;

const CHANNEL_OF = {
  config: PERMISSIONS.configChanged,
  sandbox: PERMISSIONS.sandboxCapabilityChanged,
  "home-trust": PERMISSIONS.homeTrustReviewChanged,
  mode: PERMISSIONS.modeChanged,
  "review-suggestion": PERMISSIONS.reviewSuggestion,
} as const satisfies Record<PermissionChangedParams["change"], string>;

function showPermissionChange(windows: Windows, notice: PermissionChangedParams): void {
  const payload = notice.change === "mode" ? { mode: notice.mode } : notice.change === "review-suggestion" ? notice.suggestion : {};
  broadcastToAppWindows(windows, CHANNEL_OF[notice.change], payload);
}

/** The core says what changed; main tells every app window. */
export function announcePermissionChange(windows: Windows, change: PermissionChangedParams): void {
  loopbackNotice("core", "permission/changed", notice => showPermissionChange(windows, notice))(change);
}
