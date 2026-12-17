import { useEffect, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { PluginDirectoryReadSettingsRequest, PluginDirectoryReadSettingsResult } from "../../../shared/plugin-directory-read-settings.js";

export function PluginDirectoryReadGrants({ pluginId, request }: {
  pluginId: string;
  request: (input: PluginDirectoryReadSettingsRequest) => Promise<PluginDirectoryReadSettingsResult>;
}) {
  const { t } = useTranslation();
  const [listing, setListing] = useState<Extract<PluginDirectoryReadSettingsResult, { ok: true }>>();
  const [error, setError] = useState<Extract<PluginDirectoryReadSettingsResult, { ok: false }>["error"]>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let revoked = false;
    void request({ action: "list", pluginId }).then(result => {
      if (!revoked && result.ok) setListing(result);
    }).catch(() => {});
    return () => { revoked = true; };
  }, [pluginId, request]);

  const change = async (input: PluginDirectoryReadSettingsRequest) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await request(input);
      if (result.ok) setListing(result);
      else {
        setError(result.error);
        const refreshed = await request({ action: "list", pluginId });
        if (refreshed.ok) setListing(refreshed);
      }
    } catch {
      setError("plugin-read-root-unverified");
    } finally {
      setBusy(false);
    }
  };

  if (!listing || (listing.workerId === null && listing.rows.length === 0 && !listing.approvalUnavailable)) return null;
  return (
    <section className="space-y-2" aria-label={t("pluginDirectoryRead.title")}>
      <h3 className="font-medium">{t("pluginDirectoryRead.title")}</h3>
      {listing.workerId !== null && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void change({ action: "approve", pluginId })}>
          {t("pluginDirectoryRead.choose")}
        </Button>
      )}
      {listing.approvalUnavailable && (
        <p className="text-dense text-muted-foreground">{t(`pluginDirectoryRead.${listing.approvalUnavailable}`)}</p>
      )}
      {listing.restart && <p role="status">{t(`pluginDirectoryRead.restart-${listing.restart}`)}</p>}
      {listing.rows.map(row => (
        <div className="flex items-center justify-between gap-3" key={row.grantId}>
          <div className="min-w-0">
            <p className="break-all">{row.canonicalPath}</p>
            <p className="text-dense text-muted-foreground">{row.workerId}</p>
            <p className="text-dense text-muted-foreground">
              {t(row.revocationPending ? "pluginDirectoryRead.revocation-pending"
                : row.active ? "pluginDirectoryRead.active" : "pluginDirectoryRead.saved")}
            </p>
          </div>
          <Button size="sm" variant="outline" disabled={busy}
            onClick={() => void change({ action: "revoke", pluginId, grantId: row.grantId })}>
            {t(row.revocationPending ? "pluginDirectoryRead.retryRevoke" : "pluginDirectoryRead.revoke")}
          </Button>
        </div>
      ))}
      {error && <p role="alert" className="text-destructive">{t(`pluginDirectoryRead.${error}`)}</p>}
    </section>
  );
}
