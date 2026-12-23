import { useTranslation } from "../../../i18n/react.js";
import type { SessionSearchGap } from "../../../shared/session-search.js";

const GAP_TEXT = {
  busy: "conversationSearch.busy",
  unavailable: "conversationSearch.unavailable",
  off: "sessionIndexing.disabled",
} as const satisfies Record<SessionSearchGap, string>;

/** Stays mounted while empty: a live region that appears together with its text is not always read out. */
export function ConversationSearchStatus({ gap }: { gap: SessionSearchGap | undefined }) {
  const { t } = useTranslation();
  return <p role="status" className={gap ? "px-3 py-2 text-micro text-muted-foreground" : "sr-only"}>{gap && t(GAP_TEXT[gap])}</p>;
}
