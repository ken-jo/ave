import { Fragment, useEffect, useState, useCallback, useRef } from "react";
import { Button } from "../../../components/ui/button.js";
import { LoadingStatus, useLoadingReveal } from "../../../components/ui/loader.js";
import { Card, CardContent, CardHeader, CardTitle } from "../../../components/ui/card.js";
import { Input } from "../../../components/ui/input.js";
import { formatCost, formatTokens } from "../../../lib/cost-format.js";
import type { AveApi, UsageSummaryShape, UsageTrendPt } from "../types.js";
import { Sparkline } from "./Sparkline.js";
import { SettingsPageHeader } from "./PageShell.js";
import { WorkspaceStatsSection } from "./WorkspaceStatsSection.js";
import { useTranslation } from "../../../i18n/react.js";
import { t } from "../../../i18n/runtime.js";
import type { SettingsTab } from "../../../shared/settings-tabs.js";
import { localDateKey, shiftLocalDateKey } from "../../../shared/local-date.js";
import { shortSessionId } from "../../../shared/session-lookup.js";
import { averageDailyCost } from "../../../shared/pricing-data.js";
import { formatUsageCost } from "../utils/usage-cost.js";

type Preset = "7d" | "30d" | "90d" | "all" | "custom";

function todayKey(now = new Date()): string {
  return localDateKey(now);
}

function daysAgoKey(n: number, now = new Date()): string {
  return shiftLocalDateKey(localDateKey(now), -n);
}

export function presetToDates(preset: Preset, now = new Date()): { dateFrom: string; dateTo: string } {
  const to = todayKey(now);
  if (preset === "7d") return { dateFrom: daysAgoKey(6, now), dateTo: to };
  if (preset === "30d") return { dateFrom: daysAgoKey(29, now), dateTo: to };
  if (preset === "90d") return { dateFrom: daysAgoKey(89, now), dateTo: to };
  return { dateFrom: daysAgoKey(365 * 5, now), dateTo: to };
}

function formatCacheBreakdown(v: { cacheReadTokens?: number; cacheWriteTokens?: number }): string {
  return t("usageDashboard.cacheBreakdown", {
    read: formatTokens(v.cacheReadTokens ?? 0),
    write: formatTokens(v.cacheWriteTokens ?? 0),
  });
}

type SubscriptionDashboardSummary = NonNullable<UsageSummaryShape["subscription"]>;

function hasSubscriptionUsage(
  subscription: UsageSummaryShape["subscription"],
): subscription is SubscriptionDashboardSummary {
  return subscription !== undefined && (subscription.thisMonth.segments > 0 || subscription.thisWeek.segments > 0
    || subscription.perRuntime.some((row) => row.segments > 0));
}

function formatSubscriptionSource(source: { totalTokens: number; segments: number }): string {
  return `${formatTokens(source.totalTokens)} · ${t("usageDashboard.subscriptionSegments", {
    count: String(source.segments),
  })}`;
}

function buildCsvRows(summary: UsageSummaryShape): Array<Record<string, string | number>> {
  const row = (usage: UsageTrendPt | UsageSummaryShape["perModel"][number], date: string, vendor: string, model: string) => ({
    date,
    vendor,
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    totalTokens: usage.totalTokens,
    cost: Number.isFinite(usage.cost) && (usage.hasPricedCost || !usage.unknownCostTurns || usage.cost > 0) ? usage.cost : "",
    ...(summary.auditIncomplete ? { auditIncomplete: 1 } : {}),
    unknownCostTurns: usage.unknownCostTurns ?? 0,
    endpointPriceUnavailableTurns: usage.endpointPriceUnavailableTurns ?? 0,
    legacyRouteUnrecordedTurns: usage.legacyRouteUnrecordedTurns ?? 0,
  });
  return [
    ...summary.trend.map((pt) => row(pt, pt.date, "all", "all")),
    ...summary.perModel.map((m) => row(m, "range-total", m.vendor, m.model)),
  ];
}

export function UsageDashboard({
  api,
  onNavigate,
}: {
  api: AveApi;
  onNavigate: (tab: SettingsTab) => void;
}) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<UsageSummaryShape | null>(null);
  const [loading, setLoading] = useState(true);
  const loadingPhase = useLoadingReveal(loading);
  const [preset, setPreset] = useState<Preset>("30d");
  const [customFrom, setCustomFrom] = useState<string>(daysAgoKey(29));
  const [customTo, setCustomTo] = useState<string>(todayKey());
  const [exporting, setExporting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(() => {
    const id = ++requestId.current;
    setSummary(null);
    setLoadError(null);
    setExportError(null);
    const range = preset === "custom"
      ? { dateFrom: customFrom, dateTo: customTo }
      : presetToDates(preset);
    if (!range.dateFrom || !range.dateTo || range.dateFrom > range.dateTo) {
      setLoading(false);
      setLoadError(t("usageDashboard.invalidDateRange"));
      return;
    }
    setLoading(true);
    void api.getUsageRange({ ...range, calendarTotals: true })
      .then((next) => { if (id === requestId.current) setSummary(next); })
      .catch(() => { if (id === requestId.current) setLoadError(t("usageDashboard.loadError")); })
      .finally(() => { if (id === requestId.current) setLoading(false); });
  }, [api, preset, customFrom, customTo, t]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let scheduledFor = 0;
    const refresh = () => {
      // The next local midnight changes on a new day or a time zone switch.
      // A normal focus event on the same day should not reread every session.
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      if (scheduledFor === next) return;
      scheduledFor = next;
      clearTimeout(timer);
      timer = setTimeout(() => {
        scheduledFor = 0;
        refresh();
      }, next - now.getTime());
      load();
    };
    const resume = () => { if (!document.hidden) refresh(); };
    refresh();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      requestId.current++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [load]);

  const handleExportCsv = useCallback(async () => {
    if (!summary) return;
    setExporting(true);
    setExportError(null);
    try {
      const result = await api.exportUsageCsv(buildCsvRows(summary));
      if (!result.ok && !result.canceled) setExportError(t("usageDashboard.exportError"));
    } catch {
      setExportError(t("usageDashboard.exportError"));
    } finally {
      setExporting(false);
    }
  }, [api, summary, t]);

  const header = (
    <SettingsPageHeader
      title={t("usageDashboard.title")}
      description={t("usageDashboard.description")}
    />
  );

  // Workspace statistics (relocated from the former General tab) sit at the top of the Usage surface and stay visible
  // regardless of the usage-summary fetch state, since they own their own loading via useWorkspaceStats.
  const workspaceStats = <WorkspaceStatsSection api={api} onNavigate={onNavigate} />;

  const periodPicker = (
    <>
      {/* The period picker heads the usage report, so it is where a link to
          the report lands. */}
      <Card data-settings-section="usage-summary" tabIndex={-1}>
        <CardHeader className="pb-1 pt-3 px-3 flex-row items-center justify-between">
          <CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.periodSelect")}</CardTitle>
          <div className="flex gap-1 flex-wrap">
            {(["7d", "30d", "90d", "all", "custom"] as Preset[]).map((p) => (
              <Button data-settings-transient="true" key={p} size="sm" variant={preset === p ? "default" : "outline"} onClick={() => setPreset(p)} className="h-6 px-2 text-dense">
                {p === "all" ? t("usageDashboard.presetAll") : p === "custom" ? t("usageDashboard.presetCustom") : t("usageDashboard.presetDays", { count: Number.parseInt(p, 10) })}
              </Button>
            ))}
          </div>
        </CardHeader>
        {preset === "custom" && (
          <CardContent className="px-3 pb-3 flex gap-2 items-center">
            <Input data-settings-transient="true" type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="h-7 w-auto px-2 py-1 text-micro" aria-label={t("usageDashboard.dateFrom")} />
            <span className="text-micro text-muted-foreground">~</span>
            <Input data-settings-transient="true" type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="h-7 w-auto px-2 py-1 text-micro" aria-label={t("usageDashboard.dateTo")} />
          </CardContent>
        )}
      </Card>
    </>
  );

  if (loadingPhase !== "settled") {
    return (
      <div className="space-y-5">
        {header}
        {workspaceStats}
        {periodPicker}
        <LoadingStatus phase={loadingPhase} label={t("usageDashboard.loading")} className="justify-center py-6" />
      </div>
    );
  }
  if (!summary) {
    return (
      <div className="space-y-5">
        {header}
        {workspaceStats}
        {periodPicker}
        <div role="alert" className="py-6 text-center text-body-sm ave-mark-destructive">{loadError ?? t("usageDashboard.loadError")}</div>
        <Button data-settings-transient="true" variant="outline" onClick={load}>{t("usageDashboard.retry")}</Button>
      </div>
    );
  }

  const subscription = summary.subscription;
  const sparkPoints = summary.trend.map((p) => p.totalTokens);
  const projectionEndpointPriceUnavailable = summary.trend.some((point) => point.endpointPriceUnavailableTurns);
  const projectionLegacyRouteUnrecorded = summary.trend.some((point) => point.legacyRouteUnrecordedTurns);
  const background = summary.background ?? [];
  // The ranking lists conversations only, so requests in the background are not missing from it.
  const unpricedRequests = summary.trend.reduce((total, point) => total + (point.unknownCostTurns ?? 0), 0)
    - background.reduce((total, { usage }) => total + (usage.unknownCostTurns ?? 0), 0);
  const dailyCost = summary.auditIncomplete ? undefined : averageDailyCost(summary.trend);
  const displayCost = (usage: Parameters<typeof formatUsageCost>[0]) =>
    formatUsageCost(usage, t);

  return (
    <div className="space-y-5" data-testid="usage-dashboard">
      {header}
      {workspaceStats}
      {periodPicker}
      {summary.auditIncomplete && <p className="text-micro text-muted-foreground">{t("usageDashboard.savedSessionsCoverage")}</p>}
      {exportError && <p role="alert" className="text-body-sm ave-mark-destructive">{exportError}</p>}

      <div className="grid grid-cols-3 gap-2">
        {([
          { label: t("usageDashboard.today"), v: summary.today },
          { label: t("usageDashboard.thisWeek"), v: summary.thisWeek },
          { label: t("usageDashboard.thisMonth"), v: summary.thisMonth },
        ] as const).map(({ label, v }) => (
          <Card key={label}>
            <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{label}</CardTitle></CardHeader>
            <CardContent className="space-y-0.5 px-3 pb-3">
              <div className="text-lg font-semibold">{formatTokens(v.totalTokens)}</div>
              <div className="text-micro text-muted-foreground">
                {t("usageDashboard.tokenInOut", {
                  input: formatTokens(v.inputTokens),
                  output: formatTokens(v.outputTokens),
                })}
              </div>
              <div className="text-micro text-muted-foreground">{formatCacheBreakdown(v)}</div>
              <div className="text-micro font-medium">{displayCost(v)}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.tokenTrend")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3"><Sparkline points={sparkPoints} /></CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.monthlyProjection")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3">
          <div className="text-body-sm">{t("usageDashboard.projectionRate")} <span className="font-semibold">
            {dailyCost === undefined ? t("be_costEstimator.costUnknown") : formatCost(dailyCost * 30)}
          </span></div>
          <div className="text-micro text-muted-foreground mt-0.5">
            {t("usageDashboard.dailyAverage", { cost: dailyCost === undefined ? t("be_costEstimator.costUnknown") : formatCost(dailyCost) })}
            {projectionEndpointPriceUnavailable && <div>{t("pricing.endpointPriceUnavailable")}</div>}
            {projectionLegacyRouteUnrecorded && <div>{t("pricing.legacyRouteUnrecorded")}</div>}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.perVendor")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3">
          {summary.perVendor.length === 0 ? <div className="text-micro text-muted-foreground">{t("usageDashboard.noData")}</div> : (
            <table className="w-full text-micro">
              <thead><tr className="text-left text-muted-foreground"><th className="py-1">{t("usageDashboard.colVendor")}</th><th>{t("usageDashboard.colTokens")}</th><th>{t("usageDashboard.colCache")}</th><th>{t("usageDashboard.colCost")}</th></tr></thead>
              <tbody>
                {summary.perVendor.map((v) => (
                  <tr key={v.vendor} className="border-t">
                    <td className="py-1 font-mono">{v.vendor}</td>
                    <td>{formatTokens(v.totalTokens)}</td>
                    <td className="text-muted-foreground">{formatCacheBreakdown(v)}</td>
                    <td>{displayCost(v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.perModel")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3">
          {summary.perModel.length === 0 ? <div className="text-micro text-muted-foreground">{t("usageDashboard.noData")}</div> : (
            <table className="w-full text-micro">
              <thead><tr className="text-left text-muted-foreground"><th className="py-1">{t("usageDashboard.colModel")}</th><th>{t("usageDashboard.colTokens")}</th><th>{t("usageDashboard.colCache")}</th><th>{t("usageDashboard.colCost")}</th></tr></thead>
              <tbody>
                {summary.perModel.map((m) => (
                  <tr key={`${m.vendor}:${m.model}`} className="border-t">
                    <td className="py-1 font-mono break-all">
                      <span className="text-muted-foreground">{m.vendor}/</span>{m.model}
                    </td>
                    <td>{formatTokens(m.totalTokens)}</td>
                    <td className="text-muted-foreground">{formatCacheBreakdown(m)}</td>
                    <td>{displayCost(m)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Card data-testid="background-usage">
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.background")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3">
          <p className="mb-2 text-micro text-muted-foreground">{t("usageDashboard.backgroundNote")}</p>
          {background.length === 0 ? <div className="text-micro text-muted-foreground">{t("usageDashboard.noData")}</div> : (
            <table className="w-full text-micro">
              <thead><tr className="text-left text-muted-foreground"><th className="py-1">{t("usageDashboard.colKind")}</th><th>{t("usageDashboard.colTokens")}</th><th>{t("usageDashboard.colCache")}</th><th>{t("usageDashboard.colCost")}</th></tr></thead>
              <tbody>
                {background.map(({ kind, usage, subscription: plan }) => {
                  const label = t(`usageDashboard.backgroundKind.${kind}`);
                  return (
                    <Fragment key={kind}>
                      {(usage.hasPricedCost || usage.unknownCostTurns) && (
                        <tr className="border-t">
                          <td className="py-1">{label}</td>
                          <td>{formatTokens(usage.totalTokens)}</td>
                          <td className="text-muted-foreground">{formatCacheBreakdown(usage)}</td>
                          <td>{displayCost(usage)}</td>
                        </tr>
                      )}
                      {plan.segments > 0 && (
                        <tr className="border-t">
                          <td className="py-1">{label}</td>
                          <td>{formatTokens(plan.totalTokens)}</td>
                          <td className="text-muted-foreground">{formatCacheBreakdown(plan)}</td>
                          <td>{t("usageDashboard.includedInPlan")}</td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-1 pt-3 px-3"><CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.topConversations")}</CardTitle></CardHeader>
        <CardContent className="px-3 pb-3">
          {unpricedRequests > 0 && (
            <p className="mb-2 text-micro text-muted-foreground">
              {t("usageDashboard.unpricedRequestsExcluded", { count: unpricedRequests })}
            </p>
          )}
          {summary.topConversations.length === 0 ? <div className="text-micro text-muted-foreground">{t("usageDashboard.noData")}</div> : (
            <table className="w-full text-micro">
              <thead><tr className="text-left text-muted-foreground"><th className="py-1">{t("usageDashboard.colSession")}</th><th>{t("usageDashboard.colTurns")}</th><th>{t("usageDashboard.colTokens")}</th><th>{t("usageDashboard.colCache")}</th><th>{t("usageDashboard.colCost")}</th></tr></thead>
              <tbody>
                {summary.topConversations.map((c) => (
                  <tr key={c.sessionId} className="border-t">
                    <td className="py-1 max-w-[120px] truncate font-mono" title={c.firstInput ?? c.sessionId}>{shortSessionId(c.sessionId)}</td>
                    <td>{c.turns}</td>
                    <td>{formatTokens(c.totalTokens)}</td>
                    <td className="text-muted-foreground">{formatCacheBreakdown(c)}</td>
                    <td>{displayCost(c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {hasSubscriptionUsage(subscription) && (
        <Card data-testid="subscription-usage-dashboard">
          <CardHeader className="pb-1 pt-3 px-3">
            <CardTitle className="text-micro text-muted-foreground">{t("usageDashboard.subscriptionUsageTitle")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 px-3 pb-3">
            <div className="text-micro text-muted-foreground">
              {t("usageDashboard.subscriptionUsageNotice")}
            </div>

            <div className="grid grid-cols-3 gap-2">
              {([
                { label: t("usageDashboard.today"), v: subscription.today },
                { label: t("usageDashboard.thisWeek"), v: subscription.thisWeek },
                { label: t("usageDashboard.thisMonth"), v: subscription.thisMonth },
              ] as const).map(({ label, v }) => (
                <div key={label} className="rounded border p-2">
                  <div className="text-micro text-muted-foreground">{label}</div>
                  <div className="text-body-sm font-semibold">{formatTokens(v.totalTokens)}</div>
                  <div className="text-micro text-muted-foreground">
                    {t("usageDashboard.tokenInOut", {
                      input: formatTokens(v.inputTokens),
                      output: formatTokens(v.outputTokens),
                    })}
                  </div>
                  <div className="text-micro text-muted-foreground">{formatCacheBreakdown(v)}</div>
                  <div className="text-micro text-muted-foreground">
                    {t("usageDashboard.subscriptionSegments", { count: String(v.segments) })}
                  </div>
                </div>
              ))}
            </div>

            <div className="grid gap-1 text-micro sm:grid-cols-2">
              <div>
                <span className="font-medium">{t("usageDashboard.subscriptionReported")}</span>: {formatSubscriptionSource(subscription.sources["provider-reported"])}
              </div>
              <div>
                <span className="font-medium">{t("usageDashboard.subscriptionLocalEstimate")}</span>: {formatSubscriptionSource(subscription.sources["local-estimate"])}
              </div>
            </div>

            <div>
              <div className="mb-1 text-micro text-muted-foreground">{t("usageDashboard.subscriptionTrend")}</div>
              <Sparkline points={subscription.trend.map((point) => point.totalTokens)} />
            </div>

            <div>
              <div className="mb-1 text-micro text-muted-foreground">{t("usageDashboard.subscriptionByRuntime")}</div>
              <table className="w-full text-micro">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="py-1">{t("usageDashboard.subscriptionRuntime")}</th>
                    <th>{t("usageDashboard.colTokens")}</th>
                    <th>{t("usageDashboard.colCache")}</th>
                    <th>{t("usageDashboard.subscriptionSegmentsHeader")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subscription.perRuntime.map((runtime) => (
                    <tr key={runtime.provider} className="border-t">
                      <td className="py-1 font-mono">{runtime.provider}</td>
                      <td>{formatTokens(runtime.totalTokens)}</td>
                      <td className="text-muted-foreground">{formatCacheBreakdown(runtime)}</td>
                      <td>{runtime.segments}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <div className="mb-1 text-micro text-muted-foreground">{t("usageDashboard.subscriptionByModel")}</div>
              <table className="w-full text-micro">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="py-1">{t("usageDashboard.colVendor")}</th>
                    <th>{t("usageDashboard.colModel")}</th>
                    <th>{t("usageDashboard.colTokens")}</th>
                    <th>{t("usageDashboard.colCache")}</th>
                    <th>{t("usageDashboard.subscriptionSegmentsHeader")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subscription.perModel.map((model) => (
                    <tr key={`${model.provider}:${model.model}`} className="border-t">
                      <td className="py-1 font-mono">{model.provider}</td>
                      <td className="font-mono break-all">{model.model}</td>
                      <td>{formatTokens(model.totalTokens)}</td>
                      <td className="text-muted-foreground">{formatCacheBreakdown(model)}</td>
                      <td>{model.segments}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="flex justify-end">
        <Button size="sm" variant="outline" data-settings-transient="true" onClick={handleExportCsv} disabled={exporting || summary.trend.length === 0} className="h-7 px-3 text-dense">
          {exporting ? t("usageDashboard.exporting") : t("usageDashboard.exportCsv")}
        </Button>
      </div>
    </div>
  );
}
