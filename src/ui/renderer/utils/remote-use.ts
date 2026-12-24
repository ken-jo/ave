import type { useTranslation } from "../../../i18n/react.js";
import type { RemoteUse } from "../../../shared/own-computers.js";

/** What another computer has open here, in a few words. */
export function describeRemoteUse(t: ReturnType<typeof useTranslation>["t"], { connected, conversations, terminals }: RemoteUse): string {
  return [
    connected && t("connections.inUse"),
    conversations && t(connected ? "connections.conversationOpen" : "connections.conversationRunning"),
    terminals > 0 && t("connections.terminalsOpen", { count: terminals }),
  ].filter(Boolean).join(" · ");
}
