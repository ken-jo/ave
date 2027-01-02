import { useContext, useEffect, useRef } from "react";
import { PanelRight } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { PageOpenerContext } from "../preview/open-page.js";
import type { RenderHtmlPayload } from "../types.js";

/** The card of a page the conversation made; the page itself is shown in the side panel. */
export function HtmlPreview({ payload, toolUseId, sessionId, justFinished }: {
  payload: RenderHtmlPayload;
  toolUseId: string;
  sessionId?: string;
  justFinished: boolean;
}) {
  const { t } = useTranslation();
  const opener = useContext(PageOpenerContext);
  const openedByItself = useRef<string | null>(null);

  useEffect(() => {
    if (!justFinished || openedByItself.current === toolUseId) return;
    openedByItself.current = toolUseId;
    opener?.openFinished?.(toolUseId, payload, sessionId);
  }, [justFinished, opener, payload, sessionId, toolUseId]);

  return (
    <div className="mt-2 overflow-hidden rounded border bg-background" data-testid="html-preview-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
        <span className="min-w-0 flex-[1_1_8rem] truncate text-body-sm font-semibold text-foreground">{payload.title ?? t("htmlPreview.previewTitle")}</span>
        <Button type="button" size="sm" variant="outline" disabled={!opener} onClick={() => opener?.open(toolUseId, payload)} data-testid="html-preview-open">
          <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("htmlPreview.openButton")}</span>
        </Button>
      </div>
      {payload.warnings && payload.warnings.length > 0 && (
        <div className="border-t px-2 py-1 text-tiny ave-mark-warning">
          {t("htmlPreview.sanitizedPrefix")}{payload.warnings.join(", ")}
        </div>
      )}
    </div>
  );
}
