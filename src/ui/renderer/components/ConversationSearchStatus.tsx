import { useTranslation } from "../../../i18n/react.js";
import type { SessionSearchGap } from "../../../shared/session-search.js";

const GAP_TEXT = {
  busy: "conversationSearch.busy",
  unavailable: "conversationSearch.unavailable",
  off: "sessionIndexing.disabled",
} as const satisfies Record<SessionSearchGap, string>;

/** Stays mounted while empty: a live region that appears together with its text is not always read out. */
export function ConversationSearchStatus({ loading, gap, found }: {
  loading: boolean;
  gap: SessionSearchGap | undefined;
  found: number | undefined;
}) {
  const { t } = useTranslation();
  if (gap) return <p role="status" className="px-3 py-2 text-micro text-muted-foreground">{t(GAP_TEXT[gap])}</p>;
  return (
    <p role="status" className="sr-only">
      {loading ? t("conversationSearch.searching") : found !== undefined && t("conversationSearch.found", { count: String(found) })}
    </p>
  );
}
