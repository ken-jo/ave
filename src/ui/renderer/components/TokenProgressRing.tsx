import { useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatCostBadge, formatCostRange, type EstimateBreakdown } from "../../../lib/cost-estimator.js";
import { formatTokensExact } from "../../../lib/cost-format.js";
import { PRICING_REASON_LABELS } from "../utils/usage-cost.js";

/** Who set the output limit the estimate assumes, as the tooltip names it. */
const OUTPUT_LIMIT_SOURCE_KEYS = {
  user: "chatView.costOutputLimitSourceUser",
  "host-default": "chatView.costOutputLimitSourceHostDefault",
  "provider-reported": "chatView.costOutputLimitSourceProviderReported",
  "model-catalog": "chatView.costOutputLimitSourceModelCatalog",
} as const satisfies Record<NonNullable<EstimateBreakdown["outputLimitSource"]>, string>;

/** Who stated the rates the estimate uses, as the tooltip names it. */
const PRICE_SOURCE_KEYS = {
  user: "chatView.costPriceSourceUser",
  "endpoint-report": "chatView.costPriceSourceEndpointReport",
  "model-catalog": "chatView.costPriceSourceModelCatalog",
} as const satisfies Record<NonNullable<EstimateBreakdown["pricingSource"]>, string>;

interface TokenProgressRingProps {
  used: number;
  budget: number;
  contextBudget?: number;
  tpmLimit?: number;
  /** Keep next-request cost in the ring's detail popover so the action row has one usage surface. */
  costEstimate?: EstimateBreakdown;
  costClass?: string;
}

/** Hover shows usage percent; click reveals the full usage/cost breakdown in one popover. */
export function TokenProgressRing({
  used,
  budget,
  contextBudget,
  tpmLimit,
  costEstimate,
  costClass,
}: TokenProgressRingProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const pct = Math.min(100, Math.round((used / Math.max(1, budget)) * 100));
  const displayBudget = Math.max(0, budget);
  const remaining = Math.max(0, displayBudget - used);
  const contextPct =
    typeof contextBudget === "number" && contextBudget > 0
      ? Math.min(100, Math.round((used / contextBudget) * 100))
      : pct;
  const tpmPct =
    typeof tpmLimit === "number" && tpmLimit > 0
      ? Math.min(100, Math.round((used / tpmLimit) * 100))
      : undefined;
  const isTpmBound = typeof tpmLimit === "number" && tpmLimit > 0 && tpmLimit < (contextBudget ?? Number.POSITIVE_INFINITY);

  // In the 26-unit view box drawn at icon size (h-3.5): about the stroke weight of the lucide icons beside it.
  const radius = 10;
  const strokeWidth = 2.5;
  const size = 26;
  const cx = size / 2;
  const circumference = 2 * Math.PI * radius;
  const fillOffset = circumference * (1 - pct / 100);

  const strokeColor =
    pct < 50
      ? "hsl(var(--success))"
      : pct < 80
        ? "hsl(var(--warning))"
        : "hsl(var(--destructive))";

  const ring = (
    // A peer of the command and attach buttons beside it: the same outline plate and box, the ring drawn at icon size.
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      data-testid="token-progress-ring"
      title={t("tokenProgressRing.projectedInputTitle")}
      aria-label={t("tokenProgressRing.projectedInputAriaLabel", { pct: String(pct) })}
      role="img"
      tabIndex={0}
    >
      <svg
        className="h-3.5 w-3.5"
        viewBox={`0 0 ${size} ${size}`}
        style={{ transform: "rotate(-90deg)" }}
        aria-hidden
      >
        {/* Background track */}
        <circle
          cx={cx}
          cy={cx}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-muted-foreground/(--opacity-muted)"
        />
        {/* Foreground fill */}
        <circle
          cx={cx}
          cy={cx}
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={fillOffset}
          strokeLinecap="round"
          style={{ transition: "stroke-dashoffset var(--motion-slow) var(--motion-ease-standard)" }}
        />
      </svg>
    </Button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{ring}</PopoverTrigger>
        </TooltipTrigger>
        {/* HOVER: percent only. */}
        <TooltipContent side="top" className="tabular-nums" data-testid="token-progress-ring-hint">
          {pct}%
        </TooltipContent>
      </Tooltip>

      {/* CLICK: full breakdown + cost, one flat surface. */}
      <PopoverContent
        side="top"
        align="start"
        className="min-w-[220px] p-3 text-micro tabular-nums"
        data-testid="token-progress-ring-detail"
      >
        <div className="mb-1 text-tiny uppercase tracking-wider opacity-60">
          {t("tokenProgressRing.projectedInputHeading")}
        </div>
        <div className="space-y-0.5">
          <div className="flex justify-between gap-3">
            <span>{t("tokenProgressRing.nextRequestLabel")}</span>
            <span>{formatTokensExact(used)}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>{isTpmBound ? t("tokenProgressRing.effectiveLimitTpmLabel") : t("tokenProgressRing.effectiveLimitLabel")}</span>
            <span>{formatTokensExact(displayBudget)}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>{t("tokenProgressRing.remainingLabel")}</span>
            <span>{formatTokensExact(remaining)}</span>
          </div>
        </div>
        <div className="mt-1 border-t border-border/(--opacity-medium) pt-1 space-y-0.5">
          <div className="flex justify-between gap-3 font-semibold">
            <span>{t("tokenProgressRing.usageLabel")}</span>
            <span>{pct}%</span>
          </div>
          {typeof contextBudget === "number" && contextBudget > 0 && contextBudget !== displayBudget && (
            <div className="flex justify-between gap-3 opacity-70">
              <span>{t("tokenProgressRing.contextWindowLabel")}</span>
              <span>{formatTokensExact(contextBudget)} ({contextPct}%)</span>
            </div>
          )}
          {typeof tpmPct === "number" && (
            <div className={`flex justify-between gap-3 ${isTpmBound ? "text-warning" : "opacity-70"}`}>
              <span>{t("tokenProgressRing.tpmLabel")}</span>
              <span>{formatTokensExact(tpmLimit!)} ({tpmPct}%)</span>
            </div>
          )}
        </div>
        {costEstimate !== undefined && (
          <div className="mt-1 border-t border-border/(--opacity-medium) pt-1 space-y-0.5" data-testid="token-progress-ring-cost">
            <div className="flex justify-between gap-3">
              <span>{t("chatView.costInputLabel")}</span>
              <span>
                {formatTokensExact(costEstimate.inputTokens)} tok
                {costEstimate.pricingKnown === false ? "" : ` · $${costEstimate.inputCost.toFixed(5)}`}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span>{t("chatView.costOutputLabel")}</span>
              <span>
                {formatTokensExact(costEstimate.outputTokens)} tok
                {costEstimate.pricingKnown === false ? "" : ` · $${costEstimate.outputCost.toFixed(5)}`}
              </span>
            </div>
            {costEstimate.expected !== undefined && (
              <div className="flex justify-between gap-3 opacity-70" data-testid="token-progress-ring-expected-output">
                <span>{t("chatView.costExpectedOutputLabel")}</span>
                <span>
                  {costEstimate.expected.basis === "recent-turns"
                    ? `${formatTokensExact(costEstimate.expected.tokens)} tok · ${t("chatView.costExpectedBasisRecentTurns")}`
                    : t("chatView.costExpectedBasisNone")}
                </span>
              </div>
            )}
            {costEstimate.outputLimitSource !== undefined && (
              <div className="flex justify-between gap-3 opacity-70" data-testid="token-progress-ring-output-limit-source">
                <span>{t("chatView.costOutputLimitLabel")}</span>
                <span>{t(OUTPUT_LIMIT_SOURCE_KEYS[costEstimate.outputLimitSource])}</span>
              </div>
            )}
            {costEstimate.pricingSource !== undefined && (
              <div className="flex justify-between gap-3 opacity-70" data-testid="token-progress-ring-price-source">
                <span>{t("chatView.costPriceSourceLabel")}</span>
                <span>{t(PRICE_SOURCE_KEYS[costEstimate.pricingSource])}</span>
              </div>
            )}
            {costEstimate.pricingKnown === false ? (
              <div className="font-semibold" data-testid="token-progress-ring-cost-unknown">
                {costEstimate.reason
                  ? t(PRICING_REASON_LABELS[costEstimate.reason])
                  : costEstimate.catalogListsZero !== undefined
                  ? t("chatView.costCatalogListsZero", { entry: costEstimate.catalogListsZero })
                  : t("chatView.costUnknownModel")}
              </div>
            ) : (
              <div className={`flex justify-between gap-3 font-semibold ${costClass ?? ""}`}>
                <span>{t("chatView.costTotalLabel")}</span>
                <span data-testid="token-progress-ring-cost-total">
                  {costEstimate.expected !== undefined
                    ? formatCostRange(costEstimate.expected.total, costEstimate.total)
                    : formatCostBadge(costEstimate.total, costEstimate.pricingKnown)}
                </span>
              </div>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
