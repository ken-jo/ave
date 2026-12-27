import { Loader, useLoadingReveal } from "../../../components/ui/loader.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ResumeProgress } from "../../../shared/compact-status.js";

export function ResumeProgressNotice({ opening, progress }: {
  opening: boolean | undefined;
  progress: ResumeProgress | undefined;
}) {
  const { t } = useTranslation();
  const reveal = useLoadingReveal(Boolean(opening));
  if (!progress && (!opening || reveal !== "shown")) return null;

  function label() {
    if (!progress) return t("chatView.openingSession");
    switch (progress.stage) {
      case "reading": return t("chatView.resumeReading");
      case "planning": return t("chatView.resumePlanning");
      case "summarizing": {
        const { current, total } = progress;
        return current !== undefined && total !== undefined && Number.isSafeInteger(current)
          && Number.isSafeInteger(total) && current > 0 && current <= total
          ? t("chatView.resumeBlock", { current, total })
          : t("chatView.resumeSummarizing");
      }
      case "merging": return t("chatView.resumeMerging");
      case "archiving": return t("chatView.resumeArchiving");
      case "ready": return t("chatView.resumeReady");
    }
  }

  return (
    <div role="status" aria-atomic="true" data-testid="chat-resume-progress"
      data-stage={progress?.stage ?? "opening"}
      className="flex min-w-0 max-w-full items-center gap-2 px-1 py-2 text-micro text-muted-foreground">
      <Loader size={14} />
      <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{label()}</span>
    </div>
  );
}
