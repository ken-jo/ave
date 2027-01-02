import { t } from "../../../i18n/runtime.js";
import { shortcutHint } from "../hooks/use-shortcuts.js";
import { settingsNotRead, type ChatSetup } from "./chat-setup.js";
import type { SuggestedRepliesSnapshot } from "../hooks/use-suggested-replies.js";

export function hasActiveSuggestedReplies(suggestedReplies: SuggestedRepliesSnapshot): boolean {
  return !suggestedReplies.isDismissed && suggestedReplies.text !== null;
}

export function computeComposerPlaceholder(opts: {
  setup: ChatSetup | null;
  streaming: boolean;
  /** Absent on a surface that has no suggested-replies feed (the side chat). */
  suggestedReplies?: SuggestedRepliesSnapshot;
  subscriptionPending?: boolean;
  subscriptionUnavailable?: boolean;
}): string {
  if (settingsNotRead(opts.setup)) return t("homePrivacy.settingsNotReadTitle");
  if (opts.subscriptionPending) return t("subscriptionProvidersSection.statusChecking");
  if (opts.subscriptionUnavailable) return t("formatIpcError.subscriptionChatUnavailable");
  if (opts.setup === "provider-withheld") return t("chatView.providerWithheldTitle");
  if (opts.setup === "model") return t("composerPlaceholder.modelMissing");
  if (opts.setup === "key") return t("composerPlaceholder.apiKeyMissing");
  if (opts.suggestedReplies && hasActiveSuggestedReplies(opts.suggestedReplies)) {
    return "";
  }
  if (opts.streaming) return t("composerPlaceholder.responding");
  // The paste key comes from the shortcut registry and its platform formatter ("⌘V" on macOS, "Ctrl+V" elsewhere), the
  // same text the shortcut guide shows, substituted into one translatable sentence.
  const pasteShortcut = shortcutHint("edit.paste");
  if (pasteShortcut === null) throw new Error("edit.paste has no key on this platform");
  return t("composerPlaceholder.defaultHint", { pasteShortcut });
}
