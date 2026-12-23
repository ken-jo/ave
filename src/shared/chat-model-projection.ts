import type { LLMSettings } from "../data/settings-store.js";
import {
  resolveContextWindowForRoute, resolveSubscriptionImageTokenRoute,
  type ResolvedOutputTokenLimit, type ResolvedReasoningSupport, type RouteInputModalities,
} from "./context-budget.js";
import {
  activeLlmRouteModel, getLlmVendorSettings, narrowLlmVendor, type LLMVendor, type LLMVendorSettings,
} from "./llm-vendor-defaults.js";
import type { ModelPricingRoute } from "./model-pricing.js";
import type { ImageTokenRoute } from "./multimodal-token-estimate.js";

/** What the composer shows and measures a draft by, for the model `llm` selects. */
export interface ChatModelProjection {
  vendor: LLMVendor;
  model: string;
  contextWindow: number;
  output: ResolvedOutputTokenLimit;
  inputLimit?: number;
  pricing: ModelPricingRoute;
  modalities: RouteInputModalities;
  /** How the model counts images: the plan's when one is selected, else the API route's. */
  imageTokenRoute: ImageTokenRoute;
}

export function projectChatModel(
  llm: LLMSettings, presets: Parameters<typeof resolveContextWindowForRoute>[1],
): ChatModelProjection {
  const provider = narrowLlmVendor(llm.provider);
  const route = resolveContextWindowForRoute({ ...llm, provider }, presets);
  return {
    vendor: provider,
    model: activeLlmRouteModel({ ...llm, provider }),
    contextWindow: route.contextWindow,
    output: route.output,
    ...(route.inputLimit !== undefined ? { inputLimit: route.inputLimit } : {}),
    pricing: {
      ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
      ...(route.reportedPricing !== undefined ? { reported: route.reportedPricing } : {}),
      ...(route.reportedPricingEndpoint !== undefined ? { reportedAt: route.reportedPricingEndpoint } : {}),
    },
    modalities: route.inputModalities !== undefined ? { inputModalities: route.inputModalities } : {},
    imageTokenRoute: llm.activeChatRuntime?.kind === "subscription"
      ? resolveSubscriptionImageTokenRoute(llm.activeChatRuntime) : route.imageTokenRoute,
  };
}

/** What the reasoning control shows for the model `llm` selects, and the provider whose settings hold it. */
export interface ReasoningRoute extends Pick<LLMVendorSettings, "enableThinking" | "thinkingBudgetTokens" | "outputTokenLimit" | "catalogModel"> {
  vendor: LLMVendor;
  model: string;
  baseUrl?: string | undefined;
  reasoning?: ResolvedReasoningSupport | undefined;
}

export function reasoningRoute(llm: Pick<LLMSettings, "vendors" | "modelListCache"> & { provider: unknown }): ReasoningRoute {
  const vendor = narrowLlmVendor(llm.provider);
  const { enableThinking, thinkingBudgetTokens, outputTokenLimit } = getLlmVendorSettings(llm.vendors, vendor);
  const { model, baseUrl, catalogModel, reasoning } = resolveContextWindowForRoute({ ...llm, provider: vendor });
  return { vendor, enableThinking, thinkingBudgetTokens, outputTokenLimit, model, baseUrl, catalogModel, reasoning };
}
