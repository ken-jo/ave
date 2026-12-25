import type { ActiveChatModel } from "../../../shared/active-chat-model.js";

export type ChatSetup = "provider-withheld" | "model" | "key";

/** What the composer says is missing. Main ranks the reasons (`resolveMainActiveChatModel`); the key is what remains. */
export function chatSetup(active: ActiveChatModel | null | undefined, hasApiKey: boolean | null | undefined): ChatSetup | null {
  if (active?.kind === "none" && active.reason === "provider-withheld") return "provider-withheld";
  if (active?.kind === "none" && active.reason === "no-model-selected") return "model";
  return hasApiKey === false ? "key" : null;
}
