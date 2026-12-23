// Resolve shared pricing from caller-supplied overrides so aggregation caches use the same inputs.
import { createHmac, randomBytes } from "node:crypto";
import type { LLMVendor } from "./types.js";
import type { ServedPricingRoute, ServedRouteEvidence } from "../../shared/model-pricing.js";
import {
  computeCost as sharedComputeCost,
  normalizeAiSdkUsageForCost,
  type TokenRates,
  type UsageForCost,
} from "../../shared/pricing-data.js";

export type { TokenRates, UsageForCost };
export { normalizeAiSdkUsageForCost };
export { resolveModelPricing, knownModelPricing } from "../../shared/model-pricing.js";

// Share pricing logic with rendering while preserving the engine caller signature.
export function computeCost(
  usage: UsageForCost,
  pricing: TokenRates,
  vendor: LLMVendor,
): number {
  return sharedComputeCost(usage, pricing, vendor);
}

/**
 * Names a configured endpoint without repeating it: a base URL can carry a credential in
 * its path, and request evidence must not. The name is an HMAC under a key that exists
 * only in this process, so a captured value cannot be tested against candidate URLs and
 * means nothing to another process. Equal settings give equal names within one identifier.
 */
export function createConfiguredEndpointIdentifier(key: Uint8Array = randomBytes(32)): (baseUrl: string) => string {
  return (baseUrl) => createHmac("sha256", key).update(baseUrl.trim()).digest("hex");
}

/** This process's identifier: its key is generated at load, held in memory, and never written or logged. */
export const configuredEndpointId = createConfiguredEndpointIdentifier();

/**
 * A request answered from under a configured endpoint can use the primary route's report
 * only when that endpoint is the primary's own setting. A fallback that keeps the vendor
 * and model but is configured elsewhere, even on the same host or under the vendor's own
 * API path, does not qualify. A request on a vendor's default route names its canonical base.
 */
export function servedPricingRoute(evidence: ServedRouteEvidence, primaryBaseUrl: string | undefined): ServedPricingRoute {
  if (evidence.kind === "unknown") return { kind: "unknown" };
  const servedByPrimarySetting = primaryBaseUrl !== undefined && evidence.configuredBaseId === configuredEndpointId(primaryBaseUrl);
  if (evidence.kind === "vendor-native") {
    if (evidence.configuredBaseId === undefined) return { kind: "vendor-native", base: evidence.base };
    return servedByPrimarySetting ? { kind: "vendor-native", base: primaryBaseUrl } : { kind: "vendor-native" };
  }
  return servedByPrimarySetting ? { kind: "report-endpoint", base: primaryBaseUrl } : { kind: "unknown" };
}
