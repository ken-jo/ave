import { useEffect, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { DisplayPage, PageBinding, PageRequests, TranscriptPages } from "../../../shared/transcript-pages.js";
import { TranscriptStore } from "../state/transcript-store.js";

type Selection = Omit<PageRequests["open"], "requestId">;
type View = { state: "building"; bytes: number } | { state: "ready"; store: TranscriptStore; page: DisplayPage; watermark: number; pendingEvents: NonNullable<PageBinding["pendingEvents"]> }
  | { state: "unavailable" };

/** Consumers opt in with a stable selection before entry. Invalidations discard the entire joined revision. */
export function useTranscriptPages(api: TranscriptPages, selection?: Selection) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ api: TranscriptPages; selection: Selection; view: View }>();
  useEffect(() => {
    if (!selection) {
      setResult(undefined);
      return;
    }
    let live = true;
    const publish = (view: View) => { if (live) setResult({ api, selection, view }); };
    const failed = () => publish({ state: "unavailable" });
    const store = new TranscriptStore(api, document, failed, bytes => publish({ state: "building", bytes }));
    publish({ state: "building", bytes: 0 });
    void store.open(selection).then(async opened => {
      if (!live) return;
      if ("error" in opened) return failed();
      const page = await store.read({ direction: "latest" });
      if ("error" in page) {
        store.close();
        failed();
      } else publish({ state: "ready", store, page, watermark: opened.watermark, pendingEvents: opened.pendingEvents ?? [] });
    });
    return () => { live = false; store.close(); };
  }, [api, selection]);
  if (!selection || result?.selection !== selection || result.api !== api) return;
  return result.view.state === "unavailable"
    ? { ...result.view, message: t("app.sessionLoadFailed", { requested: selection.sessionId }) } : result.view;
}
