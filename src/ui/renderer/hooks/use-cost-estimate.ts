import { useMemo } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { costTier, estimateTokens, expectedTurnOutput, type EstimateBreakdown } from "../../../lib/cost-estimator.js";
import {
  computeCost,
  toPricingVendor,
  type PricingVendor,
  type TokenRates,
} from "../../../shared/pricing-data.js";
import { resolveModelPricing, type ModelPricingRoute } from "../../../shared/model-pricing.js";
import { usePricingOverrides } from "./use-pricing-overrides.js";
import { useTranscriptDerivationEntries } from "./use-transcript-derivation-entries.js";
import {
  estimateOutgoingUserMessageTokens,
  type ImageTokenRoute,
} from "../../../shared/multimodal-token-estimate.js";
import type { ComposedOutgoing } from "../utils/compose.js";

type CostEstimateParams = {
  entries: ChatEntry[];
  /** Already-composed draft snapshot; App shares this with the context ring. */
  draft: Pick<ComposedOutgoing, "text"> & Partial<Pick<ComposedOutgoing, "attachments">>;
  /** Omit when the active runtime has no verified billing contract. */
  llmVendor?: string;
  /** Omit when the active runtime has no verified billing contract. */
  llmModel?: string;
  /** How the route counts images (`UseSettingsResult.llmImageTokenRoute`). */
  imageRoute: ImageTokenRoute;
  /** The route's configured endpoint and its own price report (`resolveModelPricing`'s route), projected before any request is sent. */
  pricingRoute?: ModelPricingRoute;
  /** The route's effective output limit: the most a reply may cost in output. */
  maxOutputTokens: number;
  /** Who set that limit, shown beside the output estimate. */
  outputLimitSource?: EstimateBreakdown["outputLimitSource"];

  /** False suppresses all API-model-derived billing estimates. */
  enabled?: boolean;
};

type EnabledCostEstimate = { costEstimate: EstimateBreakdown; costBadgeClass: string; draftTokenEstimate: number };
type DisabledCostEstimate = { costEstimate: undefined; costBadgeClass: undefined; draftTokenEstimate: 0 };

// Transcript reducers replace edited rows. Cache only their numeric estimate, never the serialized text or tool output.
const rowTokens = new WeakMap<ChatEntry, number>();
const noEntries: ChatEntry[] = [];

function historyEntryTokens(entry: ChatEntry): number {
  const cached = rowTokens.get(entry);
  if (cached !== undefined) return cached;
  let tokens = 0;
  if (entry.kind === "user" || entry.kind === "assistant" || entry.kind === "reasoning" || entry.kind === "system") {
    tokens = estimateTokens(JSON.stringify({ kind: entry.kind, text: entry.text ?? "" }));
  } else if (entry.kind === "tool_group") {
    tokens = estimateTokens(JSON.stringify({
      kind: entry.kind,
      tools: (entry.tools ?? []).map((tool) => ({ input: tool.input ?? {}, result: tool.result ?? "" })),
    }));
  }
  rowTokens.set(entry, tokens);
  return tokens;
}

export function useCostEstimate(params: CostEstimateParams & { enabled?: true }): EnabledCostEstimate;
export function useCostEstimate(params: CostEstimateParams & { enabled: false }): DisabledCostEstimate;
export function useCostEstimate(params: CostEstimateParams & { enabled: boolean }): EnabledCostEstimate | DisabledCostEstimate;

/** Memoize history serialization separately from draft changes so typing in long sessions does not reserialize the
 * transcript. */
export function useCostEstimate(params: CostEstimateParams): EnabledCostEstimate | DisabledCostEstimate {
  const { entries, draft, llmVendor, llmModel, imageRoute, pricingRoute, maxOutputTokens, outputLimitSource, enabled = true } = params;
  const pricingOverrides = usePricingOverrides();

  const usage = useTranscriptDerivationEntries(enabled ? entries : noEntries, ["turn_summary", "context_usage"]);
  const contextCarrierTokens = useMemo(() => {
    if (!enabled) return undefined;
    for (let i = usage.length - 1; i >= 0; i--) {
      const entry = usage[i];
      if (entry?.kind === "turn_summary" || entry?.kind === "context_usage") {
        return Math.max(0, entry.tokensIn);
      }
    }
    return undefined;
  }, [enabled, usage]);

  const historyTokens = useMemo(() => {
    if (!enabled) return 0;
    return contextCarrierTokens ?? entries.reduce((total, entry) => total + historyEntryTokens(entry), 0);
  }, [enabled, contextCarrierTokens, entries]);

  // Price and context usage share this estimate even when history changes under the draft.
  const draftTokenEstimate = useMemo(() => enabled
    ? estimateOutgoingUserMessageTokens(draft.text, draft.attachments ?? [], imageRoute)
    : 0, [enabled, draft.text, draft.attachments, imageRoute]);
  const costEstimate = useMemo<EstimateBreakdown | undefined>(() => {
    if (!enabled) return undefined;
    const resolved = resolveModelPricing(llmVendor ?? "", llmModel ?? "", pricingOverrides, pricingRoute);
    const estimated = { inputTokens: historyTokens + draftTokenEstimate, outputTokens: Math.max(0, maxOutputTokens) };
    if (resolved.source === "unknown") {
      return {
        ...estimated,
        pricingKnown: false,
        ...(resolved.catalogListsZero !== undefined ? { catalogListsZero: resolved.catalogListsZero } : {}),
        ...(resolved.reason !== undefined ? { reason: resolved.reason } : {}),
      };
    }
    const amounts = computeEstimatedCost(estimated.inputTokens, estimated.outputTokens, resolved.rates, toPricingVendor(llmVendor ?? ""));
    if (!Number.isFinite(amounts.total)) return { ...estimated, pricingKnown: false };
    return {
      ...estimated,
      ...amounts,
      pricingKnown: true,
      pricingSource: resolved.source,
    };
  }, [enabled, historyTokens, draftTokenEstimate, llmVendor, llmModel, pricingRoute, maxOutputTokens, pricingOverrides]);
  // What this conversation's turns have produced, not the most a turn may: the limit is the upper end of the range, never
  // the tier on its own.
  const completedTurnOutputs = useMemo(() => {
    if (!enabled) return [];
    return usage.flatMap((entry) => (entry.kind === "turn_summary" ? [entry.tokensOut] : []));
  }, [enabled, usage]);
  const sourcedCostEstimate = useMemo<EstimateBreakdown | undefined>(() => {
    if (!costEstimate) return costEstimate;
    const expectedOutput = expectedTurnOutput(completedTurnOutputs, costEstimate.outputTokens);
    const limit = outputLimitSource ? { outputLimitSource } : {};
    if (costEstimate.pricingKnown === false) return { ...costEstimate, ...limit, expected: expectedOutput };
    const outputRate = costEstimate.outputTokens > 0 ? costEstimate.outputCost / costEstimate.outputTokens : 0;
    return {
      ...costEstimate,
      ...limit,
      expected: { ...expectedOutput, total: costEstimate.inputCost + expectedOutput.tokens * outputRate },
    };
  }, [costEstimate, outputLimitSource, completedTurnOutputs]);

  const costBadgeClass = useMemo(() => {
    if (!sourcedCostEstimate) return undefined;
    if (sourcedCostEstimate.pricingKnown === false) return "text-muted-foreground";
    const t = costTier(sourcedCostEstimate.expected?.total ?? sourcedCostEstimate.total);
    if (t === "trivial") return "text-muted-foreground";
    if (t === "low") return "text-success";
    if (t === "medium") return "text-warning";
    return "text-destructive";
  }, [sourcedCostEstimate]);

  if (!enabled) {
    return { costEstimate: undefined, costBadgeClass: undefined, draftTokenEstimate: 0 };
  }
  // The `costEstimate` memo returns undefined only through the disabled branch above; retain that correlation for the
  // overload contract.
  return { costEstimate: sourcedCostEstimate!, costBadgeClass: costBadgeClass!, draftTokenEstimate };
}

function computeEstimatedCost(
  inputTokens: number,
  outputTokens: number,
  pricing: TokenRates,
  vendor: PricingVendor,
): { inputCost: number; outputCost: number; total: number } {
  const inputCost = computeCost({ inputTokens, outputTokens: 0 }, pricing, vendor);
  const total = computeCost({ inputTokens, outputTokens }, pricing, vendor);
  return {
    inputCost,
    outputCost: Math.max(0, total - inputCost),
    total,
  };
}
