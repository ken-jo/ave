import type { ActiveChatModel } from "../../../shared/active-chat-model.js";
import { requestInstalledPackages } from "../tabs/git-marketplace/update-review-request.js";

export type ChatSetup = "provider-withheld" | "model" | "key";

/** What the composer says is missing. Main ranks the reasons (`resolveMainActiveChatModel`); the key is what remains. */
export function chatSetup(active: ActiveChatModel | null | undefined, hasApiKey: boolean | null | undefined): ChatSetup | null {
  if (active?.kind === "none" && active.reason === "provider-withheld") return "provider-withheld";
  if (active?.kind === "none" && active.reason === "no-model-selected") return "model";
  return hasApiKey === false ? "key" : null;
}

/** Whether Enter leads there too. A missing key is left to the chip and the send itself. */
export const enterOpensSetup = (setup: ChatSetup | null): boolean => setup === "provider-withheld" || setup === "model";

/** Leads to where the missing thing is set right; the chip and a refused send share it. */
export function openChatSetup(
  setup: ChatSetup | null,
  { onChooseModel, onOpenSettings }: { onChooseModel?: () => void; onOpenSettings: (tab?: string) => void },
): void {
  if (setup === "provider-withheld") {
    requestInstalledPackages("provider");
    onOpenSettings("marketplace");
  } else if (setup === "model" && onChooseModel) onChooseModel();
  else onOpenSettings("llm");
}
