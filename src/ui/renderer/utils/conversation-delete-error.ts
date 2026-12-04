import type { TranslateFn } from "../../../i18n/translate.js";

export function conversationDeleteError(error: string | undefined, t: TranslateFn): string {
  switch (error) {
    case "streaming-active":
      return t("sidebar.deleteConversationBusy");
    case "terminal-cleanup-unproven":
      return t("sidebar.deleteTerminalCleanupUnproven");
    case "shell-cleanup-unproven":
      return t("sidebar.deleteShellCleanupUnproven");
    default:
      return t("sidebar.deleteConversationFailed");
  }
}
