import { Badge } from "../../../components/ui/badge.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ResolvedReasoningSupport, ResolvedToolCallSupport } from "../../../shared/context-budget.js";
import type { LlmModelListEntry } from "../../../shared/llm-model-list.js";
import { isOpenRouterFreeModel } from "../../../shared/openrouter-free-models.js";

function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  if (value >= 1_000) return `${Math.round(value / 100) / 10}k`;
  return String(value);
}

function modelEntryPricingLabel(entry: LlmModelListEntry | undefined): string | null {
  const pricing = entry?.pricing;
  if (!pricing) return null;
  if (pricing.prompt === undefined && pricing.completion === undefined) return null;
  return `in ${pricing.prompt ?? "?"} / out ${pricing.completion ?? "?"}`;
}

export function ModelSelectItemContent({
  option,
  entry,
  provider,
  vision,
  toolCall,
  reasoning,
  reasoningUnstatedVendor,
  factsOverride,
  tone,
  compact = false,
}: {
  option: string;
  entry?: LlmModelListEntry;
  /** Whether images may be attached to a turn on THIS model, when the route serving it has answered.
   * Undefined draws nothing: the badge is a positive claim, and a route that has not answered has not made one. */
  vision?: boolean;
  /** The same capability result the request uses to withhold tool definitions. */
  toolCall?: ResolvedToolCallSupport;
  /** The shared reasoning answer (`resolveReasoningSupport`) the engine plans with. */
  reasoning?: ResolvedReasoningSupport;
  /** Set when thinking here would send no effort (host fallback): the vendor whose `catalogModel` setting supplies the levels, named in the badge's help. */
  reasoningUnstatedVendor?: string;
  /** Leading column: who serves this model. The caller decides whether the catalogue entry may name it;
   * see `UnifiedModelOption.vendorLabel`; and the fallback chain lists a vendor's own models without one. */
  provider?: string;
  /** Trailing facts for the same case. */
  factsOverride?: string;
  /** The facts carry a problem, not a number; a saved model the endpoint dropped. */
  tone?: "destructive";
  /** One line without badges, for a closed chooser's trigger; the names shorten only when they do not both fit. */
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const isFree = entry?.tags?.free === true || isOpenRouterFreeModel(option);
  const isRouter = entry?.tags?.router === true;
  const isLocal = entry?.tags?.local === true;
  const isReasoning = reasoning?.supported === true;
  const noTools = toolCall?.supported === false;
  // Provider is the leading column now, so it is NOT repeated in the trailing facts; those are the numbers that differ between models.
  const facts = factsOverride ? [factsOverride] : [
    entry?.contextLength !== undefined
      ? t("llmTab.modelContextTokens", { count: compactNumber(entry.contextLength) })
      : undefined,
    modelEntryPricingLabel(entry) ?? undefined,
  ].filter((part): part is string => Boolean(part));
  return (
    <span
      className="flex w-full min-w-0 flex-col gap-1"
      data-model-id={option}
      {...(isFree ? { title: t("llmTab.openRouterFreeDisclaimer") } : {})}
    >
      <span className={cn("flex w-full min-w-0 items-center gap-x-2", !compact && "flex-wrap")}>
        {provider && (
          <span
            className={cn("min-w-0 text-muted-foreground", compact ? "truncate" : "wrap-anywhere")}
            data-testid={`llm-tab:model-provider:${option}`}
          >
            {provider}
          </span>
        )}
        <span className={cn("min-w-0 flex-auto", compact ? "truncate" : "wrap-anywhere")}>{option}</span>
        {reasoningUnstatedVendor !== undefined && (
          <Badge
            variant="outline"
            className="h-4 shrink-0 px-1 text-tiny"
            data-testid={`llm-tab:model-reasoning-unstated:${option}`}
            role="note"
            title={t("llmTab.modelReasoningUnstatedHelp", { vendor: reasoningUnstatedVendor })}
            aria-label={t("llmTab.modelReasoningUnstatedHelp", { vendor: reasoningUnstatedVendor })}
          >
            {t("llmTab.modelReasoningUnstatedBadge")}
          </Badge>
        )}
      </span>
      {!compact && (isFree || isRouter || isLocal || vision === true || isReasoning || noTools || facts.length > 0) && (
        <span className="flex min-w-0 flex-wrap items-center gap-1 [[data-slot=select-value]_&]:hidden">
          {isFree && (
            <Badge variant="secondary" className="h-4 shrink-0 px-1 text-tiny uppercase">
              {t("llmTab.openRouterFreeBadge")}
            </Badge>
          )}
          {isRouter && (
            <Badge variant="outline" className="h-4 shrink-0 px-1 text-tiny uppercase">
              {t("llmTab.modelRouterBadge")}
            </Badge>
          )}
          {isLocal && (
            <Badge variant="outline" className="h-4 shrink-0 px-1 text-tiny uppercase">
              {t("llmTab.modelLocalBadge")}
            </Badge>
          )}
          {vision === true && (
            <Badge
              variant="outline"
              className="h-4 shrink-0 px-1 text-tiny uppercase"
              data-testid={`llm-tab:model-vision:${option}`}
            >
              {t("llmTab.modelVisionBadge")}
            </Badge>
          )}
          {isReasoning && (
            <Badge
              variant="outline"
              className="h-4 shrink-0 px-1 text-tiny uppercase"
              data-testid={`llm-tab:model-reasoning:${option}`}
            >
              {t("llmTab.modelReasoningBadge")}
            </Badge>
          )}
          {noTools && (
            <Badge
              variant="outline"
              className="h-4 shrink-0 px-1 text-tiny uppercase"
              data-testid={`llm-tab:model-no-tools:${option}`}
              role="note"
              title={t("llmTab.modelNoToolsHelp")}
              aria-label={t("llmTab.modelNoToolsHelp")}
            >
              {t("llmTab.modelNoToolsBadge")}
            </Badge>
          )}
          {facts.length > 0 && (
            <span
              className={`min-w-0 truncate text-tiny ${tone === "destructive" ? "ave-mark-destructive" : "text-muted-foreground"}`}
              data-testid={`llm-tab:model-facts:${option}`}
            >
              {facts.join(" · ")}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
