import { TriangleAlert } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { requestTerminalFileReview, useTerminalFileReviewState } from "../preview/terminal-file-review.js";

export function TerminalFileReviewBadge({ tabId, onOpen }: { tabId: string; onOpen?: () => void }) {
  const { t } = useTranslation();
  const review = useTerminalFileReviewState(tabId);
  if (!review || (!review.changed && !review.refreshFailed)) return null;
  const { changed, refreshFailed } = review;
  // Zero also represents a missing snapshot. Keep the last known count accessible in a narrow header.
  const failure = !refreshFailed ? undefined
    : changed > 0 ? t("terminalFileReview.staleCount", { count: changed }) : t("terminalFileReview.unknownCount");
  return <button type="button"
    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro ${refreshFailed ? "border-border text-foreground [&>svg]:text-warning-fill" : "border-warning-fill text-foreground"}`}
    data-testid="terminal-tab-file-review-badge"
    title={refreshFailed ? t("terminalFileReview.refreshFailed") : undefined}
    aria-label={failure}
    onClick={(event) => {
      event.stopPropagation();
      onOpen?.();
      requestTerminalFileReview(tabId);
    }}>
    {refreshFailed ? <>
      <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
      <span>
        {changed > 0 && <span className="@max-[226px]/terminal-title:hidden">{t("terminalFileReview.lastConfirmed", { count: changed })} · </span>}
        {t("terminalFileReview.refreshFailedShort")}
      </span>
    </> : <>
      <span className="h-2 w-2 rounded-full bg-warning-fill" aria-hidden="true" />
      {t("terminalFileReview.changed", { count: changed })}
    </>}
  </button>;
}
