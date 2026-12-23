import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { UpstreamProxySettings } from "../../../shared/upstream-proxy.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import { requestSettingsSection } from "../utils/app-shell-requests.js";

export const PROXY_NOTICE_ID = "proxy-widened";

/** Tells a person who had a sandbox-only proxy that it covers everything now. It returns at each start until it is opened or cleared. */
export function ProxyWidenedNotice() {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const [from, setFrom] = useState<UpstreamProxySettings["widenedFrom"]>(null);
  useEffect(() => {
    let live = true;
    void window.ave?.permission?.upstreamProxyGet?.().then((view) => { if (live && view && "settings" in view) setFrom(view.settings.widenedFrom); }, () => undefined);
    return () => { live = false; };
  }, []);
  const seen = useCallback(() => {
    setFrom(null);
    void window.ave?.permission?.upstreamProxySet({ acknowledgeWidened: true }).catch(() => undefined);
  }, []);
  const notice = useMemo<NoticeInput | null>(() => from && {
    severity: "info",
    message: from === "off" ? `${t("proxyTab.widened")} ${t("proxyTab.widenedOff")}` : t("proxyTab.widened"),
    // The page itself marks the notice as seen, so it can still show the line.
    actions: [{ key: "open", label: t("proxyTab.openPage"), run: () => requestSettingsSection({ tab: "proxy", section: "proxy-connection" }) }],
    onClear: seen,
  }, [from, seen, t]);
  useBannerNotice(PROXY_NOTICE_ID, notice);
  useEffect(() => { if (!notice) history?.clear(PROXY_NOTICE_ID); }, [history, notice]);
  return null;
}
