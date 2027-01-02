// Main owns credential presence; renderer and send path must share its active-model answer.
import { unreadSettingsPath } from "../../data/settings-read-state.js";
import type { SettingsService } from "../../data/settings-store.js";
import {
  resolveActiveChatModel,
  type ActiveChatModel,
} from "../../shared/active-chat-model.js";
import {
  canUseLlmVendorWithoutApiKey,
  getLlmVendorSettings,
  LLM_VENDOR_DEFAULTS,
  LLM_VENDORS,
} from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import type { SubscriptionRuntimeId } from "../../shared/subscription-runtime.js";
import { secretKeyFor } from "../llm/provider-factory.js";

export type ActiveChatModelSettingsReader = Pick<SettingsService, "get" | "hasStoredSecret" | "isMarketplaceContentWithheld">
  & Partial<Pick<SettingsService, "hasAnyStoredSecret">>;
export type SubscriptionConnectionReader = (provider: SubscriptionRuntimeId) => Promise<boolean>;

/** Check credential presence without decrypting on settings broadcasts. */
async function activeApiRouteConnected(
  settingsService: ActiveChatModelSettingsReader,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const llm = settingsService.get("llm");
  const vendor = llm.provider;
  const block = getLlmVendorSettings(llm.vendors, vendor);
  const presetId = vendor === "openai-compatible" ? llm.marketplaceProviderPresetId : undefined;
  if (presetId) {
    const preset = (settingsService.get("marketplace").installedProviderPresets ?? [])
      .find((entry) => entry.providerId === presetId);
    // A removed preset has no active route.
    if (!preset) return false;
    if (preset.requiresApiKey === false && preset.baseUrl.trim()) return true;
    return await settingsService.hasStoredSecret(marketplaceProviderPresetSecretKey(preset.providerId));
  }
  if (vendor === "vertex-ai") {
    // Native project authentication requires a project rather than an API key.
    return Boolean(block.vertexProject || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT);
  }
  if (canUseLlmVendorWithoutApiKey(vendor, block)) return true;
  return await settingsService.hasStoredSecret(secretKeyFor(vendor));
}

/** Subscriptions whose latest status answer said connected. Asking a runtime takes seconds, so settings reads never do. */
const connectedSubscriptions = new Set<SubscriptionRuntimeId>();

export function noteSubscriptionConnection(provider: SubscriptionRuntimeId, connected: boolean): void {
  if (connected) connectedSubscriptions.add(provider);
  else connectedSubscriptions.delete(provider);
}

/** Whether anything the user set up could serve a chat once they choose one of its models. */
async function hasConnectedProvider(
  settingsService: ActiveChatModelSettingsReader,
  signedOut?: SubscriptionRuntimeId,
): Promise<boolean> {
  if ([...connectedSubscriptions].some((provider) => provider !== signedOut)) return true;
  const { vendors } = settingsService.get("llm");
  const candidates: string[] = [];
  let keyless = false;
  for (const vendor of LLM_VENDORS) {
    const block = vendors?.[vendor];
    // Every profile holds the built-in local addresses, so such an address alone does not show that a server is set up.
    if ((block && canUseLlmVendorWithoutApiKey(vendor, block)
      && (block.model || block.baseUrl?.trim() !== LLM_VENDOR_DEFAULTS[vendor].baseUrl))
      || (vendor === "vertex-ai" && block?.vertexProject)) {
      keyless = true;
      break;
    }
    if (vendor !== "vertex-ai") candidates.push(secretKeyFor(vendor));
  }
  if (settingsService.hasAnyStoredSecret) {
    if (await settingsService.hasAnyStoredSecret(candidates)) return true;
  } else {
    for (const key of candidates) if (await settingsService.hasStoredSecret(key)) return true;
  }
  if (keyless) return true;
  for (const preset of settingsService.get("marketplace").installedProviderPresets ?? []) {
    if (preset.requiresApiKey === false ? preset.baseUrl.trim()
      : await settingsService.hasStoredSecret(marketplaceProviderPresetSecretKey(preset.providerId))) return true;
  }
  return false;
}

export async function resolveMainActiveChatModel(
  settingsService: ActiveChatModelSettingsReader,
  env: NodeJS.ProcessEnv = process.env,
  isSubscriptionConnected?: SubscriptionConnectionReader,
): Promise<ActiveChatModel> {
  const unread = unreadSettingsPath();
  if (unread !== undefined) return { kind: "none", reason: "settings-not-read", path: unread };
  const llm = settingsService.get("llm");
  const subscription = llm.activeChatRuntime.kind === "subscription" ? llm.activeChatRuntime.provider : undefined;
  if (!subscription && llm.retiredProvider) return resolveActiveChatModel(llm, false);
  const active = resolveActiveChatModel(llm, subscription
    ? await isSubscriptionConnected?.(subscription) === true
    : await activeApiRouteConnected(settingsService, env));
  if (active.kind !== "none" || active.reason !== "no-connected-provider") return active;
  // Every surface shows this one answer. The withheld provider comes first: it is why the chosen model is gone.
  const presetId = !subscription && llm.provider === "openai-compatible" ? llm.marketplaceProviderPresetId : undefined;
  if (presetId && settingsService.isMarketplaceContentWithheld("provider", presetId)) return { kind: "none", reason: "provider-withheld" };
  // Another connected provider needs a model choice, not a key; which model is the user's to say.
  return await hasConnectedProvider(settingsService, subscription) ? { kind: "none", reason: "no-model-selected" } : active;
}
