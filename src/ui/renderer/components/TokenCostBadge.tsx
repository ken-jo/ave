import { memo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import {
  computeCost,
  normalizeAiSdkUsageForCost,
  type TokenRates,
} from "../../../shared/pricing-data.js";
import { LEGACY_ROUTE_UNRECORDED, parseResolvedModelPricing, type ModelUsageSegment, type UnknownModelPricingReason } from "../../../shared/model-pricing.js";
import type { LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import type { SubscriptionUsageTelemetry } from "../../../shared/subscription-runtime.js";
import { formatCost, formatTokens, formatTokensExact } from "../../../lib/cost-format.js";
import { PRICING_REASON_LABELS } from "../utils/usage-cost.js";
import { TEST_IDS } from "../../../shared/test-ids.js";

/** The turn's rates, resolved by the caller through `resolveModelPricing`. */
export type TokenCostBadgePricing = TokenRates;

export interface TokenCostBadgeProps {
  /** Turn-end projected context input. Tooltip-only here. */
  tokensIn: number;
  /** Turn-aggregate fresh input — billing weight, drives headline + cost. */
  freshInputTokens: number;
  tokensOut: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  pricing?: TokenCostBadgePricing;
  /** Cache accounting is provider-dependent: additive-cache routes use separate costs, while inclusive prompt counts
   * reconstruct raw input from fresh plus cached tokens. */
  vendor?: LLMVendor;
  /** Per provider request usage segments. When present, cost is summed per segment so prompt-size tier pricing such as
   * OpenAI's long-context tier is not accidentally applied to an Ave turn aggregate. */
  usageByModel?: ModelUsageSegment<LLMVendor>[];
  /** Non-billable subscription usage. When present this takes precedence over API-key pricing inputs and is rendered as a
   * token-only provenance badge. */
  subscriptionUsage?: readonly SubscriptionUsageTelemetry[];
}

function sumSubscriptionTokens(
  segments: readonly SubscriptionUsageTelemetry[],
  field: "totalTokens",
): number {
  return segments.reduce(
    (total, segment) => Math.min(Number.MAX_SAFE_INTEGER, total + segment[field]),
    0,
  );
}

function TokenCostBadgeImpl({
  tokensIn,
  freshInputTokens,
  tokensOut,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  pricing,
  vendor,
  usageByModel,
  subscriptionUsage,
}: TokenCostBadgeProps) {
  // Default = tokens. 사용자 요청: 청구액보다 토큰 수치가 더 직관적. 클릭으로 cost 토글 가능 (pricing 이 있을 때만).
  const { t } = useTranslation();
  const [mode, setMode] = useState<"tokens" | "cost">("tokens");
  const hasSubscriptionUsage = (subscriptionUsage?.length ?? 0) > 0;

  // Subscription telemetry has no per-call price. Keep it entirely out of the API-key pricing branch: even a caller
  // accidentally providing a vendor or pricing table cannot make it look like a zero-dollar API request.
  if (hasSubscriptionUsage && subscriptionUsage) {
    const totalTokens = sumSubscriptionTokens(subscriptionUsage, "totalTokens");
    if (totalTokens === 0) return null;
    const hasReportedUsage = subscriptionUsage.some(
      (usage) => usage.source === "provider-reported",
    );
    const hasEstimatedUsage = subscriptionUsage.some(
      (usage) => usage.source === "local-estimate",
    );
    const sourceBadgeLabels = [
      ...(hasReportedUsage ? [t("tokenCostBadge.subscriptionReportedBadge")] : []),
      ...(hasEstimatedUsage ? [t("tokenCostBadge.subscriptionEstimatedBadge")] : []),
    ];
    const sourceDetailLabels = [
      ...(hasReportedUsage ? [t("tokenCostBadge.subscriptionReportedLabel")] : []),
      ...(hasEstimatedUsage ? [t("tokenCostBadge.subscriptionEstimatedLabel")] : []),
    ];

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-testid={TEST_IDS.tokenCostBadge}
            data-usage-kind="subscription"
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border/(--opacity-medium) bg-muted/(--opacity-muted) px-1.5 py-0.5 text-tiny tabular-nums"
            aria-label={t("tokenCostBadge.ariaLabelSubscriptionUsage")}
          >
            <span>🪙 {t("tokenCostBadge.tokenCount", { count: formatTokens(totalTokens) })}</span>
            <span className="text-muted-foreground">{sourceBadgeLabels.join(" · ")}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-micro tabular-nums">
          <div className="text-tiny uppercase tracking-wider opacity-60 mb-1">
            {t("tokenCostBadge.breakdownTitle")}
          </div>
          <div className="flex justify-between gap-3">
            <span>{sourceDetailLabels.join(" · ")}</span>
            <span>{formatTokensExact(totalTokens)}</span>
          </div>
          <div className="mt-1 border-t border-border/(--opacity-medium) pt-1 font-semibold text-muted-foreground">
            {t("tokenCostBadge.subscriptionPricingUnavailableLabel")}
          </div>
        </TooltipContent>
      </Tooltip>
    );
  }

  const headlineTokens = freshInputTokens + tokensOut;
  if (headlineTokens === 0 && tokensIn === 0) return null;

  // Single source of truth for cost math — shared `computeCost` (browser-safe via `shared/pricing-data.ts`) is the same
  // function the engine billing pipeline calls. Keeps the badge from drifting when vendor branches evolve.
  const effectiveVendor = vendor ?? "claude";
  const costInputTokens = effectiveVendor === "claude"
    ? freshInputTokens
    : freshInputTokens + cacheReadTokens + cacheWriteTokens;
  // Each provider request is priced on its own: a price tier is chosen by one request's prompt, and a turn's rounds summed
  // are not one prompt.
  const unknownReasons = new Set<UnknownModelPricingReason>();
  let segmentCost: number | null | undefined;
  if (usageByModel?.length) {
    segmentCost = 0;
    for (const segment of usageByModel) {
      const segmentPricing = parseResolvedModelPricing(segment.pricing)
        ?? LEGACY_ROUTE_UNRECORDED;
      if (segmentPricing.source === "unknown") {
        segmentCost = null;
        if (segmentPricing.reason) unknownReasons.add(segmentPricing.reason);
      } else if (segmentCost !== null) {
        segmentCost += computeCost(
          normalizeAiSdkUsageForCost(segment.tokenUsage, segment.vendorProvider),
          segmentPricing.rates,
          segment.vendorProvider,
        );
      }
    }
  }
  const computedCost = segmentCost !== undefined
    ? segmentCost
    : pricing
    ? computeCost(
        {
          inputTokens: costInputTokens,
          outputTokens: tokensOut,
          cacheReadTokens,
          cacheWriteTokens,
        },
        pricing,
        effectiveVendor,
      )
    : null;

  if (segmentCost === undefined && !pricing) unknownReasons.add(LEGACY_ROUTE_UNRECORDED.reason);
  const cost = computedCost !== null && Number.isFinite(computedCost) ? computedCost : null;
  const showCostMode = mode === "cost" && cost !== null;
  const unknownPricingDescription = Array.from(unknownReasons, (reason) => t(PRICING_REASON_LABELS[reason])).join(" · ") || undefined;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid={TEST_IDS.tokenCostBadge}
          onClick={(e) => {
            e.stopPropagation();
            if (cost !== null) setMode((m) => (m === "tokens" ? "cost" : "tokens"));
          }}
          className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border/(--opacity-medium) bg-muted/(--opacity-muted) px-1.5 py-0.5 text-tiny tabular-nums ${cost !== null ? "cursor-pointer hover:bg-muted/(--opacity-strong)" : "cursor-default"}`}
          aria-disabled={cost === null}
          aria-description={unknownPricingDescription}
          aria-label={
            cost === null
              ? t("tokenCostBadge.ariaLabelNoPricing")
              : showCostMode
                ? t("tokenCostBadge.ariaLabelCostMode")
                : t("tokenCostBadge.ariaLabelTokenMode")
          }
        >
          {showCostMode ? (
            <span className="ave-mark-success">≈ {formatCost(cost!)}</span>
          ) : (
            <>
              <span>🪙 {t("tokenCostBadge.tokenCount", { count: formatTokens(headlineTokens) })}</span>
              {cost === null && <span className="text-muted-foreground">{t("tokenCostBadge.pricingUnknownLabel")}</span>}
            </>
          )}
          {cost !== null && <span className="text-tiny opacity-50">⇅</span>}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-micro tabular-nums">
        <div className="text-tiny uppercase tracking-wider opacity-60 mb-1">{t("tokenCostBadge.breakdownTitle")}</div>
        <div className="space-y-0.5">
          <div className="flex justify-between gap-3">
            <span>{t("tokenCostBadge.freshInputLabel")}</span>
            <span>{formatTokensExact(freshInputTokens)}</span>
          </div>
          {cacheReadTokens > 0 && (
            <div className="flex justify-between gap-3 ave-mark-success">
              <span>{t("tokenCostBadge.cacheReadLabel")}</span>
              <span>{formatTokensExact(cacheReadTokens)}</span>
            </div>
          )}
          {cacheWriteTokens > 0 && (
            <div className="flex justify-between gap-3 ave-mark-warning">
              <span>{t("tokenCostBadge.cacheWriteLabel")}</span>
              <span>{formatTokensExact(cacheWriteTokens)}</span>
            </div>
          )}
          <div className="flex justify-between gap-3">
            <span>{t("tokenCostBadge.outputLabel")}</span>
            <span>{formatTokensExact(tokensOut)}</span>
          </div>
        </div>
        <div className="mt-1 border-t border-border/(--opacity-medium) pt-1 space-y-0.5">
          <div className="flex justify-between gap-3 font-semibold">
            <span>{t("tokenCostBadge.freshPlusOutputLabel")}</span>
            <span>{formatTokensExact(headlineTokens)}</span>
          </div>
          <div className="flex justify-between gap-3 opacity-70">
            <span>{t("tokenCostBadge.projectedNextInputLabel")}</span>
            <span>{formatTokensExact(tokensIn)}</span>
          </div>
          {cost !== null && (
            <div className="flex justify-between gap-3 font-semibold ave-mark-success pt-0.5 border-t border-border/(--opacity-medium)">
              <span>{t("tokenCostBadge.estimatedCostLabel")}</span>
              <span>{formatCost(cost)}</span>
            </div>
          )}
          {cost === null && (
            <div className="flex justify-between gap-3 font-semibold text-muted-foreground pt-0.5 border-t border-border/(--opacity-medium)">
              <span>{t("tokenCostBadge.costLabel")}</span>
              <span>{t("tokenCostBadge.pricingUnknownLabel")}</span>
            </div>
          )}
          {unknownPricingDescription && <div>{unknownPricingDescription}</div>}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

export const TokenCostBadge = memo(TokenCostBadgeImpl);
