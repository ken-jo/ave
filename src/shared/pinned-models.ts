import { isSubscriptionRuntimeId, type SubscriptionRuntimeId } from "./subscription-runtime.js";

/** Favorites a list offers room for; only the ones it can show count. */
export const MAX_PINNED_MODELS = 24;

/** Bounds the stored list, favorites of providers that are gone included, against a corrupted profile. */
export const MAX_STORED_PINNED_MODELS = 200;

const SUBSCRIPTION_PIN_PREFIX = "subscription:";

/** A subscription model's entry in `llm.pinnedModels`; an API model's entry is its bare id. An empty model id is the runtime's own default. */
export function subscriptionModelPin(provider: SubscriptionRuntimeId, modelId: string): string {
  return `${SUBSCRIPTION_PIN_PREFIX}${provider}:${modelId}`;
}

/** The subscription model a pin names, or null for an API model's bare id. */
export function parseSubscriptionModelPin(pin: string): { provider: SubscriptionRuntimeId; modelId: string } | null {
  if (!pin.startsWith(SUBSCRIPTION_PIN_PREFIX)) return null;
  const rest = pin.slice(SUBSCRIPTION_PIN_PREFIX.length);
  const at = rest.indexOf(":");
  const provider = at < 0 ? "" : rest.slice(0, at);
  return isSubscriptionRuntimeId(provider) ? { provider, modelId: rest.slice(at + 1) } : null;
}
