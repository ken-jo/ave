import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Separator } from "../../../components/ui/separator.js";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { announceBackgroundWorkAllowed } from "../components/BackgroundWorkNotices.js";
import { BackgroundWorkList } from "../components/BackgroundWorkList.js";
import { formatIpcError } from "../format-ipc-error.js";
import type { AveApi } from "../types.js";

type Review = Extract<Awaited<ReturnType<AveApi["getPluginBackgroundEffects"]>>, { ok: true }>;

/** What the running extension does by itself, whether that is allowed, and the one button that allows it. `revision` re-reads it. */
export function PluginBackgroundWorkSection({ pluginId, revision }: { pluginId: string; revision: unknown }) {
  const { t } = useTranslation();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const reads = useRef(0);

  const read = useCallback(async () => {
    const mine = ++reads.current;
    // The host refuses unallowed work, so a failed read only hides the section.
    const result = await Promise.resolve().then(() => getApi().getPluginBackgroundEffects(pluginId)).catch(() => null);
    if (mine === reads.current) setReview(result?.ok && result.declared ? result : null);
  }, [pluginId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed plugin list reads the review again.
  useEffect(() => {
    void read();
    return () => { reads.current += 1; };
  }, [read, revision]);

  const allow = async (reviewSha256: string) => {
    setSaving(true);
    setError(null);
    try {
      const result = await getApi().approvePluginBackgroundEffects({ pluginId, reviewSha256 });
      if (!result.ok) setError(formatIpcError(result.error, undefined));
      else announceBackgroundWorkAllowed();
      await read();
    } catch {
      setError(t("backgroundWork.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  if (!review) return null;
  const { approved, reviewSha256, work, allowedWork } = review;
  return (
    <>
      <Separator />
      <div className="space-y-2" data-testid={`plugin-config:background-work:${pluginId}`}>
        <p className="text-tiny font-medium uppercase tracking-wide text-muted-foreground">{t("backgroundWork.title")}</p>
        <div className="text-dense"><BackgroundWorkList work={work} installed={allowedWork} /></div>
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-dense text-muted-foreground">
            {t(approved ? "backgroundWork.stateAllowed" : reviewSha256 === null ? "backgroundWork.stateUnpinned" : allowedWork ? "backgroundWork.statePendingNew" : "backgroundWork.statePending")}
          </p>
          {!approved && reviewSha256 !== null && (
            <Button size="sm" className="h-7 shrink-0 px-2 text-micro" disabled={saving} onClick={() => void allow(reviewSha256)}>
              {t("backgroundWork.allow")}
            </Button>
          )}
        </div>
        {error && <p role="alert" className="text-dense ave-mark-destructive">{error}</p>}
      </div>
    </>
  );
}
