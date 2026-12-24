// Share an artifact by link. Only the app window's own top frame may call, and opening an address or ending another feature's
// connection spends a fresh native input, here or at a paired computer that opened this one; nothing else outside the app can reach these channels.
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { registerShutdownHook } from "../../main/app-shutdown.js";
import { checkShareStart } from "../../main/artifact-share/share-input.js";
import { createArtifactShareService, type ArtifactShareService } from "../../main/artifact-share/share-service.js";
import { takePressFromAfar } from "../../main/remote-press.js";
import { isNgrokInstalled, startNgrokTunnel, stopNgrokTunnel } from "../../main/ngrok-tunnel.js";
import { hasUserKeyboardIntent, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { auditUnauthorized, UNAUTHORIZED_FRAME, validateHostRendererSender } from "../gated.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";
import type { IpcDeps } from "../types.js";
import { broadcastToAppWindows } from "../window-fanout.js";

const channels = CHANNELS.artifactShare;

function admitTopFrame(event: IpcMainInvokeEvent, channel: string): boolean {
  if (validateHostRendererSender(event) && event.senderFrame === event.sender.mainFrame) return true;
  auditUnauthorized(channel);
  return false;
}

function fieldsOf(payload: unknown): Record<string, unknown> {
  return typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : {};
}

export function registerArtifactShareHandlers(
  deps: Pick<IpcDeps, "getAppWindows" | "getMainWindow">,
  createService: (onChanged: () => void) => ArtifactShareService =
    (onChanged) => createArtifactShareService({ start: startNgrokTunnel, stop: stopNgrokTunnel }, onChanged),
): void {
  const service = createService(() => { broadcastToAppWindows(deps, channels.changed); });
  // The child drain of the quit waits for an ngrok that is still opening or ending.
  registerShutdownHook("artifact-share", () => { void service.stop(); });

  const read = (channel: string, run: () => unknown) => {
    ipcMain.handle(channel, async (event) => admitTopFrame(event, channel) ? run() : UNAUTHORIZED_FRAME);
  };
  const onClick = (channel: string, run: (fields: Record<string, unknown>) => unknown) => {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!admitTopFrame(event, channel)) return UNAUTHORIZED_FRAME;
      const fields = fieldsOf(payload);
      const pressed = () => securitySettingsGestures.consume(event.sender, { channel, payload: null }) !== null || takePressFromAfar(event.sender, channel);
      if (!hasUserKeyboardIntent(fields.intent) || !pressed()) {
        return USER_KEYBOARD_REQUIRED;
      }
      return run(fields);
    });
  };

  read(channels.snapshot, () => service.snapshot());
  read(channels.stop, () => service.stop());
  read(channels.ngrokInstalled, () => isNgrokInstalled());
  onClick(channels.start, ({ share }) => {
    const checked = checkShareStart(share);
    return checked ? service.start(checked) : { ok: false, error: "input-invalid" };
  });
  onClick(channels.stopOther, () => stopNgrokTunnel("worker-link"));
}
