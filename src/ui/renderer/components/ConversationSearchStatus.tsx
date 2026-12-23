import { useRef } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SessionSearchGap } from "../../../shared/session-search.js";

const GAP_TEXT = {
  busy: "conversationSearch.busy",
  unavailable: "conversationSearch.unavailable",
  off: "sessionIndexing.disabled",
} as const satisfies Record<SessionSearchGap, string>;

/** Stays mounted while empty: a live region that appears together with its text is not always read out. */
export function ConversationSearchStatus({ loading, gap, found, onRetry }: {
  loading: boolean;
  gap: SessionSearchGap | undefined;
  found: number | undefined;
  /** Present once the search no longer repeats itself. */
  onRetry: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const line = useRef<HTMLDivElement>(null);
  const text = gap ? t(onRetry ? "conversationSearch.stopped" : GAP_TEXT[gap])
    : loading ? t("conversationSearch.searching")
      : found !== undefined && t("conversationSearch.found", { count: String(found) });
  return (
    <div ref={line} tabIndex={-1} className={gap ? "flex items-center gap-2 px-3 py-2 text-micro text-muted-foreground" : "sr-only"}>
      <p role="status">{text}</p>
      {onRetry && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            // The button goes away with this click; keep the keyboard where it was.
            line.current?.focus();
            onRetry();
          }}
        >
          {t("common.retry")}
        </Button>
      )}
    </div>
  );
}
