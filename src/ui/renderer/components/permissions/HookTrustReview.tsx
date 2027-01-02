import { useState } from "react";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import type { HookTrustRow } from "../../types.js";
import type { HookTrustReviewRequest, HookTrustReviewResult } from "../../../../shared/hook-trust-review.js";
import { HookReviewRow } from "./HookReviewRow.js";

interface HookTrustReviewProps {
  rows: readonly HookTrustRow[];
  refresh: () => Promise<void>;
  review?: (request: HookTrustReviewRequest) => Promise<HookTrustReviewResult>;
}

export function HookTrustReview({ rows, refresh, review = (request) => window.ave.permission.hookTrustReview(request) }: HookTrustReviewProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleReview = async (row: HookTrustRow, action: HookTrustReviewRequest["action"]) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // The content the person looked at goes with the answer, so an answer to other content is refused. It is Ave's check, not shown.
      const result = await review({ sourceId: row.sourceId ?? "user", fileName: row.fileName,
        expectedSha256: row.sha256, action });
      if (!result.ok) setError(result.error === "hook-review-stale"
        ? t("permissionsTab.hookReviewStale") : result.error === "managed-hook-policy"
          ? t("permissionsTab.hookReviewManaged") : t("permissionsTab.hookReviewFailed"));
      await refresh();
    } catch {
      setError(t("permissionsTab.hookReviewFailed"));
    } finally {
      setBusy(false);
    }
  };

  // A list that cannot be read cannot take an acceptance; it is set aside first.
  const listUnreadable = rows.some((row) => row.aside === "list");

  return (
    <section data-testid="hook-trust-review" className="space-y-3 rounded-lg border p-3 text-body-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{t("permissionsTab.hookReviewTitle")}</h3>
          <p className="mt-1 text-muted-foreground">{t("permissionsTab.hookReviewDescription")}</p>
        </div>
        <Button variant="outline" disabled={busy} onClick={() => void refresh()}>
          {t("permissionsTab.refreshButton")}
        </Button>
      </div>
      {rows.length === 0 && <p className="text-muted-foreground">{t("permissionsTab.hookReviewEmpty")}</p>}
      <ul className="space-y-3">
        {rows.map((row) => (
          <HookReviewRow key={`${row.sourceId ?? row.hookSource ?? "user"}:${row.fileName}`} row={row} busy={busy} listUnreadable={listUnreadable}
            onReview={(reviewed, action) => void handleReview(reviewed, action)} />
        ))}
      </ul>
      {error !== null && <p role="alert" className="ave-mark-destructive">{error}</p>}
    </section>
  );
}
