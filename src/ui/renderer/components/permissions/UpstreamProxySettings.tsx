/** The part of the proxy setting that matters for sandboxed commands only; the proxy itself is on its own page. */
import type { ReactElement } from "react";
import { Button } from "../../../../components/ui/button.js";
import { Checkbox } from "../../../../components/ui/checkbox.js";
import { useTranslation } from "../../../../i18n/react.js";
import { DEFAULT_UPSTREAM_PROXY } from "../../../../shared/upstream-proxy.js";
import { useSettingsControls } from "../../context/SettingsEditorContext.js";
import { useProxySetting, type ProxySettingAccess } from "../../hooks/use-proxy-setting.js";
import { requestSettingsSection } from "../../utils/app-shell-requests.js";

export function UpstreamProxySettings(access: ProxySettingAccess): ReactElement {
  const { t: translate } = useTranslation();
  const { view, error, busy, write, resetDisabledReason } = useProxySetting(access);
  useSettingsControls([
    { id: "upstreamProxy.resolvesNames", section: "permissions-os-sandbox", label: translate("upstreamProxySettings.resolvesNamesLabel"), modified: view !== null && view.settings.resolvesNames !== DEFAULT_UPSTREAM_PROXY.resolvesNames,
      disabledReason: resetDisabledReason, reset: async () => { if (!await write({ resolvesNames: DEFAULT_UPSTREAM_PROXY.resolvesNames })) throw new Error("Proxy trust reset failed"); } },
  ]);
  return (
    <div className="mt-3 space-y-3 border-t pt-3" data-testid="upstream-proxy-settings">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_14rem] space-y-0.5">
          <p className="text-body-sm font-medium">{translate("upstreamProxySettings.title")}</p>
          <p className="text-dense text-muted-foreground">{translate("upstreamProxySettings.description")}</p>
        </div>
        <Button type="button" size="sm" variant="outline" className="h-7 px-3 text-body-sm" data-testid="upstream-proxy-open-page"
          onClick={() => requestSettingsSection({ tab: "proxy", section: "proxy-connection" })}>
          {translate("upstreamProxySettings.openPage")}
        </Button>
      </div>
      <div className="flex items-start gap-3" data-setting-row="upstreamProxy.resolvesNames">
        <Checkbox
          checked={view?.settings.resolvesNames ?? false}
          data-setting-id="upstreamProxy.resolvesNames"
          data-testid="upstream-proxy-resolves-names"
          aria-label={translate("upstreamProxySettings.resolvesNamesLabel")}
          disabled={busy || view === null}
          className="mt-0.5 size-5"
          onCheckedChange={(checked) => void write({ resolvesNames: checked === true })}
        />
        <div className="min-w-0 space-y-0.5">
          <p className="text-body-sm">{translate("upstreamProxySettings.resolvesNamesLabel")}</p>
          <p className="text-dense text-muted-foreground">{translate("upstreamProxySettings.resolvesNamesHint")}</p>
        </div>
      </div>
      {error !== null ? <p role="alert" className="text-dense ave-mark-destructive" data-testid="upstream-proxy-error">{error}</p> : null}
    </div>
  );
}
