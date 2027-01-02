import { t } from "../../../i18n/runtime.js";
import { formatIpcError, resolveIpcErrorKey } from "../format-ipc-error.js";

export function deliveryUnconfirmed(error?: string): boolean {
  return error === "session-input-unconfirmed" || error === "command-outcome-unknown";
}

export function queueRefusalMessage(error?: string, mode?: "steer"): string {
  if (deliveryUnconfirmed(error)) return t("reasonCodes.command-outcome-unknown");
  switch (error) {
    case "queue-full":
      return t(mode === "steer" ? "messageQueuePanel.steeringFull" : "messageQueuePanel.fullNotice");
    case "too-long":
      return t(mode === "steer" ? "messageQueuePanel.steeringTooLong" : "messageQueuePanel.tooLong");
    case "attachment-while-running":
      return t("messageQueuePanel.attachmentAfterResponse");
    case "no-active-turn":
      return t("messageQueuePanel.noRunningResponse");
    case "file-reference-unsupported":
      return t("messageQueuePanel.steerFileReference");
    default:
      return resolveIpcErrorKey(error) ? formatIpcError(error, undefined) : t("messageQueuePanel.sendFailed");
  }
}
