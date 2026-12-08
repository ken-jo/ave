import { t } from "../../../i18n/runtime.js";
import { isDarwin } from "../api-client.js";
import type { SuggestedRepliesSnapshot } from "../hooks/use-suggested-replies.js";
import { shortcutHint } from "../hooks/use-shortcuts.js";

/** Alt+Enter sends with the mode Enter does not use while a turn runs. */
export function busyEnterOtherShortcutLabel(): string {
  return isDarwin() ? "⌥Enter" : "Alt+Enter";
}

export function hasActiveSuggestedReplies(suggestedReplies: SuggestedRepliesSnapshot): boolean {
  return !suggestedReplies.isDismissed && suggestedReplies.text !== null;
}

export function computeComposerPlaceholder(opts: {
  hasApiKey: boolean | null | undefined;
  streaming: boolean;
  /** An approval card covers the composer: new messages wait for its answer. */
  awaitingApproval?: boolean;
  /** Absent on a surface that has no suggested-replies feed (the side chat). */
  suggestedReplies?: SuggestedRepliesSnapshot;
  subscriptionPending?: boolean;
  subscriptionUnavailable?: boolean;
  /** Set where Alt+Enter sends with the other mode (main chat). */
  busyEnterMode?: "steer" | "queue";
}): string {
  if (opts.subscriptionPending) return t("subscriptionProvidersSection.statusChecking");
  if (opts.subscriptionUnavailable) return t("formatIpcError.subscriptionChatUnavailable");
  if (opts.hasApiKey === false) return t("composerPlaceholder.apiKeyMissing");
  if (opts.suggestedReplies && hasActiveSuggestedReplies(opts.suggestedReplies)) {
    return "";
  }
  if (opts.awaitingApproval) return t("composerPlaceholder.approvalHeldHint");
  if (opts.streaming && opts.busyEnterMode) {
    return t(opts.busyEnterMode === "steer" ? "composerPlaceholder.streamingSteerHint" : "composerPlaceholder.streamingQueueHint", {
      otherShortcut: busyEnterOtherShortcutLabel(),
      shortcut: shortcutHint("composer.sendNow") ?? "",
    });
  }
  if (opts.streaming) return t("composerPlaceholder.streamingHint", { shortcut: shortcutHint("composer.sendNow") ?? "" });
  // Choose the paste modifier by platform, not locale; substitute it into one translatable sentence.
  return t("composerPlaceholder.defaultHint", {
    pasteModifier: isDarwin() ? "⌘" : "Ctrl",
  });
}
