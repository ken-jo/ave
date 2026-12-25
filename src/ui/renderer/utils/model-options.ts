import { getVendorOption, visibleVendorsFor, type VendorOption } from "../constants.js";
import type { I18nContextValue } from "../../../i18n/react.js";
import {
  LLM_VENDOR_DEFAULTS,
  canUseLlmVendorWithoutApiKey,
  isLLMVendor,
  llmRouteImageInput,
  llmRouteModel,
  type LLMVendor,
  type LLMVendorSettings,
  type LlmModelRetirementReason,
} from "../../../shared/llm-vendor-defaults.js";
import { customProviderWire } from "../../../shared/custom-provider.js";
import {
  STANDARD_CATALOGUE_ENDPOINT_VENDORS,
  cachedModelListEntry,
  chatRouteModelOptions,
  llmModelListCacheKey,
  usesEndpointModelCatalogue,
  type LlmModelListCache,
  type LlmModelListCacheEntry,
  type LlmModelListEntry,
  type LlmModelListRequest,
} from "../../../shared/llm-model-list.js";
import {
  marketplaceProviderPresetIdFromSecretId,
  marketplaceProviderPresetSecretId,
  modelDiscoveryPolicyAllowsFetch,
  modelDiscoveryPolicyUsesSeededOptions,
  type MarketplaceInstalledProviderPreset,
  type MarketplaceProviderModelDiscoveryPolicy,
} from "../../../shared/marketplace-package-assets.js";
import {
  SUBSCRIPTION_RUNTIME_API_COUNTERPART,
  SUBSCRIPTION_RUNTIME_ROW_PARTNER,
  isSubscriptionRuntimeId,
  subscriptionRuntimeDescriptor,
  type SubscriptionRuntimeId,
} from "../../../shared/subscription-runtime.js";
import {
  resolveInputModalities,
  resolveModelRetirement,
  resolveReasoningSupport,
  resolveToolCallSupport,
  type ResolvedReasoningSupport,
  type ResolvedToolCallSupport,
} from "../../../shared/context-budget.js";
import { modelFit, modelKinds, type ModelKind } from "../../../shared/model-kind.js";
import { parseSubscriptionModelPin, subscriptionModelPin } from "../../../shared/pinned-models.js";
import { planReasoning } from "../../../engine/llm/reasoning-plan.js";
import { supportsVision } from "../../../engine/llm/vendor-capabilities.js";
import type { SubscriptionProviderView } from "../tabs/SubscriptionProvidersSection.js";
import { apiModelBillingRoute, type ModelBillingRoute } from "./model-billing.js";

/** What the settings chooser and the composer's model card offer, derived once for both. */

export type ModelListState =
  | {
      /** Not attempted, and here is why: this provider's endpoint is fixed and its /models call is credentialed, so with nothing stored
       * the request could only come back 401. Reporting that as an error would paint a healthy card red for a state that is not a failure. */
      status: "needs-credential";
      options?: string[];
      entries?: LlmModelListEntry[];
      endpoint?: string;
      fetchedAt?: string;
      source?: "cache" | "network";
    }
  | {
      status: "loading";
      options?: string[];
      entries?: LlmModelListEntry[];
      endpoint?: string;
      fetchedAt?: string;
      source?: "cache" | "network";
    }
  | {
      status: "ready";
      options: string[];
      entries?: LlmModelListEntry[];
      endpoint: string;
      fetchedAt: string;
      source?: "cache" | "network";
    }
  | {
      status: "error";
      error: string;
      options?: string[];
      entries?: LlmModelListEntry[];
      endpoint?: string;
      fetchedAt?: string;
      source?: "cache" | "network";
    };

export type ProviderOption = Omit<VendorOption, "id"> & {
  id: string;
  requiresApiKey?: boolean;
  modelDiscoveryPolicy?: MarketplaceProviderModelDiscoveryPolicy;
};

export function normalizeProviderSearch(value: string): string {
  return value.trim().toLocaleLowerCase();
}

export function getVendorInfo(vendorId: string): VendorOption {
  return getVendorOption(vendorId);
}

export function providerOptionFromPreset(
  preset: MarketplaceInstalledProviderPreset,
): ProviderOption {
  return {
    id: marketplaceProviderPresetSecretId(preset.providerId),
    label: preset.label,
    placeholder: preset.apiKeyPlaceholder ?? "sk-...",
    needsBaseUrl: true,
    baseUrlPlaceholder: preset.baseUrl,
    modelOptions: preset.modelOptions,
    requiresApiKey: preset.requiresApiKey,
    ...(preset.modelDiscoveryPolicy ? { modelDiscoveryPolicy: preset.modelDiscoveryPolicy } : {}),
  };
}

export function providerOptionsForPresets(
  presets: readonly MarketplaceInstalledProviderPreset[],
): ProviderOption[] {
  return presets.map(providerOptionFromPreset);
}

/** Every provider that could own a row, including the API counterparts of the subscription runtimes; each counterpart's key is
 * its own API row, and that vendor need not be in the visible catalogue. */
export function credentialCandidateKeyFor(presets: readonly MarketplaceInstalledProviderPreset[]): string {
  return [...new Set([
    ...[...visibleVendorsFor(), ...providerOptionsForPresets(presets)].map((option) => option.id),
    ...Object.values(SUBSCRIPTION_RUNTIME_API_COUNTERPART),
  ])].filter(Boolean).sort().join("\n");
}

export function credentialPresenceCacheKey(candidateKey: string): string {
  return `llm.credentialPresence\n${candidateKey}`;
}

function modelOptionsFor(
  vendorId: string,
  selectedModel: string,
  syncedOptions?: readonly string[],
  info: ProviderOption | VendorOption = getVendorInfo(vendorId),
  modelDiscoveryPolicy?: MarketplaceProviderModelDiscoveryPolicy,
  isRetired: (model: string) => boolean = () => false,
): string[] {
  // The one derivation the chat chooser and the permission reviewer's model catalog share (`chatRouteModelOptions`).
  return chatRouteModelOptions({
    vendorId,
    selectedModel,
    ...(syncedOptions ? { syncedOptions } : {}),
    seed: info,
    ...(modelDiscoveryPolicy ? { modelDiscoveryPolicy } : {}),
    isRetired,
  });
}

/** Which retirement tier a model is in on the route this cache key names, judged from the catalog and that route's last successful listing. */
export function modelRetirementOn(
  cache: LlmModelListCache,
  modelListKey: string | undefined,
  vendorId: string,
): (model: string) => LlmModelRetirementReason | undefined {
  const [, baseUrl = ""] = modelListKey?.split("\n") ?? [];
  const listing = modelListKey ? cache[modelListKey] : undefined;
  return (model) => resolveModelRetirement({
    vendor: vendorId,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(listing ? { listing } : {}),
  });
}

/** Whether a model is in either retirement tier; both are hidden from the pickers. */
function modelRetiredOn(
  cache: LlmModelListCache,
  modelListKey: string | undefined,
  vendorId: string,
): (model: string) => boolean {
  const tier = modelRetirementOn(cache, modelListKey, vendorId);
  return (model) => tier(model) !== undefined;
}

/** The saved model, when the endpoint's catalogue no longer lists it. `modelOptionsFor` keeps the saved id in the chooser so a configured provider never shows a blank selection; but that also lets a model the server has since dropped sit at the top of the
 * list looking exactly like one it still serves, while every request to it is rejected. This names that case so the chooser and the status line can say it. Only a catalogue that actually landed counts: with nothing synced yet there is nothing to disagree with. */
export function unlistedSavedModel(
  selectedModel: string,
  catalogue: readonly string[] | undefined,
): string | null {
  const model = selectedModel.trim();
  if (!model || !catalogue || catalogue.length === 0) return null;
  return catalogue.includes(model) ? null : model;
}

function modelEntryMap(entries: readonly LlmModelListEntry[] | undefined): Map<string, LlmModelListEntry> {
  const map = new Map<string, LlmModelListEntry>();
  for (const entry of entries ?? []) {
    if (!entry.id || map.has(entry.id)) continue;
    map.set(entry.id, entry);
  }
  return map;
}

/** Keep provider and model on one line; put the free-route disclaimer in the title.
 * Determine missing reasoning levels from the engine plan independently of the selected budget. */
export function reasoningFallsToHost(params: {
  vendor: LLMVendor;
  model: string;
  baseUrl?: string;
  catalogModel?: string;
  reasoning?: ResolvedReasoningSupport;
}): boolean {
  const plan = planReasoning({
    vendor: params.vendor,
    model: params.model,
    enableThinking: true,
    budgetTokens: 16_000,
    ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
    ...(params.catalogModel !== undefined ? { catalogModel: params.catalogModel } : {}),
    ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
    request: { hasTools: false },
  });
  return plan?.kind === "none" && plan.source === "host-fallback";
}

/** One choosable model, wherever it comes from. The API vendor's catalogue and every connected subscription's models are the same kind
 * of choice; "who answers, with what"; and the user makes exactly one of them. Keeping them in two lists made the screen say otherwise. */
export interface UnifiedModelOption {
  /** `providerId::modelId`. The Select's value, so a model id repeated by two providers still resolves to the right one. */
  value: string;
  providerId: string;
  billingRoute?: ModelBillingRoute;
  /** The name of the ROW this model is offered on; the card title. It is the chooser's group label. */
  providerLabel: string;
  /** Leading column: who serves THIS model. Usually the catalogue's own word, because an aggregator's catalogue is other companies' models and the sub-vendor is the only thing that tells them apart. It falls back to the row
   * name for the rows whose catalogue cannot name itself; an OpenAI-compatible server reports everything it serves as owned by "openai"; so a self-hosted endpoint is named by what the user connected. See `unifiedOptions`. */
  vendorLabel: string;
  modelId: string;
  entry?: LlmModelListEntry;
  /** Whether images may be attached on this model, per the route that serves it; the same gate the composer and the send path use. */
  vision?: boolean;
  toolCall?: ResolvedToolCallSupport;
  reasoning?: ResolvedReasoningSupport;
  /** The vendor whose `catalogModel` would state the levels, when nobody does. */
  reasoningUnstatedVendor?: string;
  /** Subscription-side facts, where there is no catalogue entry to read them from. */
  facts?: string;
  /** The provider exposes no model choice; this row IS the provider. */
  fixed?: boolean;
  /** Saved, but no longer in the endpoint's catalogue; see `unlistedSavedModel`. */
  unlisted?: boolean;
  /** What the model answers with; absent when no source says. Read only by a list that picks for a job. */
  kinds?: readonly ModelKind[];
  /** Why this row cannot take the model: it is shown with the reason and cannot be picked. */
  blocked?: string;
  /** This model's entry in `llm.pinnedModels`; absent where models cannot be favorites. */
  pin?: string;
}

/** One configured way in to an API vendor; see `configuredApiRoutes`. */
export interface ConfiguredApiRoute {
  vendorId: string;
  presetId?: string;
  modelListKey: string;
}

/** The name Settings gives a subscription runtime: its company's, through the API counterpart ("OpenAI" for the
 * ChatGPT plan, "Anthropic Claude" for the Claude plan). The runtime's own name is never a provider a user picks. */
export function subscriptionCompanyLabel(view: SubscriptionProviderView): string {
  const counterpart = SUBSCRIPTION_RUNTIME_API_COUNTERPART[
    SUBSCRIPTION_RUNTIME_ROW_PARTNER[view.descriptor.id] ?? view.descriptor.id
  ];
  return counterpart ? getVendorInfo(counterpart).label : view.descriptor.planName;
}

/** The chooser's group name for a subscription's models: the company and the plan, so a subscription pick and
 * an API-key pick from the same company cannot be confused for one another ("OpenAI · ChatGPT subscription"). */
export function subscriptionModelsLabel(t: I18nContextValue["t"], view: SubscriptionProviderView): string {
  // A partner runtime shares its company with the primary one, so its group names its own way in.
  if (SUBSCRIPTION_RUNTIME_ROW_PARTNER[view.descriptor.id]) {
    return t("subscriptionProvidersSection.chatgptPlanModels", {
      company: subscriptionCompanyLabel(view),
      plan: view.descriptor.planName,
    });
  }
  return t("subscriptionProvidersSection.subscriptionModels", {
    company: subscriptionCompanyLabel(view),
    plan: view.descriptor.planName,
  });
}

/** Whether a subscription model may be sent original images: the runtime's capability, then (for a runtime whose image
 * input follows the model) the same catalog predicate the composer and the send path use. */
function subscriptionModelAcceptsImages(runtimeId: string, modelId: string): boolean {
  if (!isSubscriptionRuntimeId(runtimeId)) return false;
  const vendor = subscriptionRuntimeDescriptor(runtimeId).imageInputFollowsModelOf;
  return vendor === undefined || supportsVision(vendor, modelId);
}

export function apiRouteRowId(route: ConfiguredApiRoute): string {
  return route.presetId ? marketplaceProviderPresetSecretId(route.presetId) : route.vendorId;
}

export const API_PROVIDER_PREFIX = "api:";

export function apiProviderId(vendorId: string): string {
  return `${API_PROVIDER_PREFIX}${vendorId}`;
}

export function unifiedValue(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

export function parseUnifiedValue(value: string): { providerId: string; modelId: string } | null {
  const at = value.indexOf("::");
  if (at <= 0) return null;
  return { providerId: value.slice(0, at), modelId: value.slice(at + 2) };
}

function modelListStateFromCacheEntry(entry: LlmModelListCacheEntry): ModelListState {
  return {
    status: "ready",
    options: entry.models,
    entries: entry.modelEntries,
    endpoint: entry.endpoint,
    fetchedAt: entry.fetchedAt,
    source: "cache",
  };
}

export function modelListStatesFromCache(
  cache?: LlmModelListCache,
  marketplaceProviderPresets: readonly MarketplaceInstalledProviderPreset[] = [],
): Record<string, ModelListState> {
  if (!cache) return {};
  const states: Record<string, ModelListState> = {};
  for (const [key, entry] of Object.entries(cache)) {
    if (!entry.models.length) continue;
    if (entry.vendor === "openai-compatible" && entry.credentialScope) {
      const preset = marketplaceProviderPresets.find((candidate) =>
        candidate.providerId === entry.credentialScope
      );
      if (modelDiscoveryPolicyUsesSeededOptions(preset?.modelDiscoveryPolicy)) continue;
    }
    states[key] = modelListStateFromCacheEntry(entry);
  }
  return states;
}

export function optionsFromModelListState(state: ModelListState | undefined): readonly string[] | undefined {
  if (state?.status === "ready") return state.options ?? [];
  return state?.options && state.options.length > 0 ? state.options : undefined;
}

export function hasUsableModelListOptions(state: ModelListState | undefined): boolean {
  return (optionsFromModelListState(state)?.length ?? 0) > 0;
}

/** Why an API row cannot serve chat yet, by cause. */
export const CHAT_BLOCKER_MESSAGE_KEYS = {
  "needs-api-key": "llmTab.chatNeedsApiKey",
  "needs-gcp-project": "llmTab.chatNeedsGcpProject",
  "awaiting-catalogue": "llmTab.chatAwaitingCatalogue",
  "catalogue-empty": "llmTab.chatCatalogueEmpty",
  "catalogue-failed": "llmTab.chatCatalogueFailed",
} as const;

type ChatBlocker = keyof typeof CHAT_BLOCKER_MESSAGE_KEYS;

/** The part of a provider row the model list reads. */
export interface ApiModelRow {
  label: string;
  apiVendorId?: string;
  presetId?: string;
  modelListKey?: string;
}

/** The saved API configuration and what its endpoints have answered. */
export interface ApiModelCatalog {
  vendors: Readonly<Partial<Record<string, Partial<LLMVendorSettings>>>>;
  presets: ReadonlyMap<string, MarketplaceInstalledProviderPreset>;
  modelLists: Readonly<Record<string, ModelListState>>;
  modelListCache: LlmModelListCache;
  /** Null until the credential store has answered; a row is not called unconnected before that. */
  credentialedIds: ReadonlySet<string> | null;
  /** The row chat runs on and the model it is set to. */
  activeRowId: string;
  activeModel: string;
}

/** The id a row's secret is stored under. */
function apiRowCredentialId(row: Pick<ApiModelRow, "apiVendorId" | "presetId">): string {
  return row.presetId ? marketplaceProviderPresetSecretId(row.presetId) : row.apiVendorId ?? "";
}

/** The address a row's catalogue lives at, or "" when the row has none of its own. */
export function apiModelListBaseUrl(
  vendors: ApiModelCatalog["vendors"],
  vendorId: string,
  preset: MarketplaceInstalledProviderPreset | undefined,
): string {
  if (preset) return preset.baseUrl.trim();
  const saved = vendors[vendorId]?.baseUrl?.trim();
  if (saved) return saved;
  // A preset vendor ships the one address it serves from; the generic custom provider ships none until the user supplies one.
  return isLLMVendor(vendorId) ? LLM_VENDOR_DEFAULTS[vendorId].baseUrl?.trim() ?? "" : "";
}

export function apiRowRequiresApiKey(
  { vendors, presets }: Pick<ApiModelCatalog, "vendors" | "presets">,
  row: Pick<ApiModelRow, "apiVendorId" | "presetId">,
): boolean {
  const preset = row.presetId ? presets.get(row.presetId) : undefined;
  if (preset) return preset.requiresApiKey !== false;
  // A preset that is not installed must not pass as the generic provider it is reached through.
  if (row.presetId) return true;
  const vendorId = row.apiVendorId ?? "";
  return !(isLLMVendor(vendorId) && canUseLlmVendorWithoutApiKey(vendorId, { baseUrl: vendors[vendorId]?.baseUrl ?? "" }));
}

/** Whether this provider has a model list worth asking its endpoint for. The two contract questions come FIRST, before any address is considered: may the host fetch this provider's list at all, and does this provider have an endpoint list at all. An address is not a catalogue; Azure AI Foundry's `baseUrl` names one deployment
 * while its models are the curated table here; so letting a configured endpoint short-circuit these made a card fetch a list it does not read, and paint itself red when the fetch failed. Only once both are answered does the address decide: a user-supplied endpoint is asked, and so are the vendors whose `/models` is fixed and known. */
export function shouldSyncModelList(
  vendorId: string,
  baseUrl?: string,
  modelDiscoveryPolicy?: MarketplaceProviderModelDiscoveryPolicy,
): boolean {
  if (!vendorId) return false;
  if (!modelDiscoveryPolicyAllowsFetch(modelDiscoveryPolicy)) return false;
  if (STANDARD_CATALOGUE_ENDPOINT_VENDORS.has(vendorId)) return true;
  if (!usesEndpointModelCatalogue(vendorId)) return false;
  return Boolean(baseUrl?.trim());
}

/** The request that fetches this row's list, or null when it has none to fetch or its key is missing. Read out of
 * `modelListKey`, so the answer lands where the row is looking. */
export function apiRowModelListRequest(
  { vendors, presets, credentialedIds }: Pick<ApiModelCatalog, "vendors" | "presets" | "credentialedIds">,
  row: ApiModelRow,
): LlmModelListRequest | null {
  const [vendor, baseUrl, credentialScope] = row.modelListKey?.split("\n") ?? [];
  if (!row.apiVendorId || !vendor) return null;
  const modelDiscoveryPolicy = credentialScope ? presets.get(credentialScope)?.modelDiscoveryPolicy : undefined;
  if (!shouldSyncModelList(vendor, baseUrl, modelDiscoveryPolicy)) return null;
  if (apiRowRequiresApiKey({ vendors, presets }, row) && !credentialedIds?.has(apiRowCredentialId(row))) return null;
  return {
    vendor,
    ...(baseUrl ? { baseUrl } : {}),
    ...(vendor === "openai-compatible" && !credentialScope ? { wire: customProviderWire(vendors[vendor]?.wire) } : {}),
    ...(credentialScope ? { credentialScope } : {}),
    ...(modelDiscoveryPolicy ? { modelDiscoveryPolicy } : {}),
  };
}

/** Every way in to an API vendor that is set up: the active route, each catalogue that landed, and each stored key. */
export function configuredApiRoutes(
  { vendors, presets, modelLists, credentialedIds }: Pick<ApiModelCatalog, "vendors" | "presets" | "modelLists" | "credentialedIds">,
  activeRoute: ConfiguredApiRoute | null,
): readonly ConfiguredApiRoute[] {
  const routes = new Map<string, ConfiguredApiRoute>();
  const add = (route: ConfiguredApiRoute) => {
    const rowId = apiRouteRowId(route);
    if (!routes.has(rowId)) routes.set(rowId, route);
  };
  // The active route's key is the current configuration rather than a stale cache entry, so it goes first.
  if (activeRoute) add(activeRoute);
  for (const [cacheKey, state] of Object.entries(modelLists)) {
    // A handshake that only started is not evidence of configuration; a later failure does not un-configure what already landed.
    if (state.status !== "ready" && !hasUsableModelListOptions(state)) continue;
    const [cachedVendor, cachedBaseUrl, scope] = cacheKey.split("\n");
    if (!cachedVendor) continue;
    const preset = scope ? presets.get(scope) : undefined;
    if (scope && !preset) continue;
    // A list fetched from another address than the row's current one describes a route that no longer exists.
    if ((cachedBaseUrl ?? "") !== apiModelListBaseUrl(vendors, cachedVendor, preset)) continue;
    add({ vendorId: cachedVendor, ...(scope ? { presetId: scope } : {}), modelListKey: cacheKey });
  }
  // A provider whose key has gone stale must keep its row, because that row is where the key is replaced or removed.
  for (const providerId of credentialedIds ?? []) {
    const presetId = marketplaceProviderPresetIdFromSecretId(providerId);
    const preset = presetId ? presets.get(presetId) : undefined;
    if (presetId && !preset) continue;
    const vendorId = presetId ? "openai-compatible" : providerId;
    add({
      vendorId,
      ...(presetId ? { presetId } : {}),
      // Built from the row's current address, never searched for in the cache.
      modelListKey: llmModelListCacheKey(vendorId, preset?.baseUrl ?? apiModelListBaseUrl(vendors, vendorId, undefined), presetId ?? ""),
    });
  }
  return [...routes.values()];
}

export function apiRouteLabel(presets: ApiModelCatalog["presets"], route: ConfiguredApiRoute): string {
  const preset = route.presetId ? presets.get(route.presetId) : undefined;
  return preset ? preset.label : getVendorInfo(route.vendorId).label;
}

/** The model a row has stored; its own, never another row's. */
function apiRowSavedModel(vendors: ApiModelCatalog["vendors"], row: ApiModelRow): string {
  const block = vendors[row.apiVendorId ?? ""];
  if (!block) return "";
  return llmRouteModel(
    { model: block.model ?? "", ...(block.presetModels ? { presetModels: block.presetModels } : {}) },
    row.presetId,
  );
}

/** What a row can be asked for right now; the one computation behind the chooser's options and the card's status line. */
function apiRowModelIds(catalog: ApiModelCatalog, row: ApiModelRow): readonly string[] {
  const vendorId = row.apiVendorId ?? "";
  if (!vendorId) return [];
  const preset = row.presetId ? catalog.presets.get(row.presetId) : undefined;
  const discoveryPolicy = preset?.modelDiscoveryPolicy;
  const synced = modelDiscoveryPolicyUsesSeededOptions(discoveryPolicy) || !row.modelListKey
    ? undefined
    : optionsFromModelListState(catalog.modelLists[row.modelListKey]);
  return modelOptionsFor(
    vendorId,
    apiRowCredentialId(row) === catalog.activeRowId ? catalog.activeModel : apiRowSavedModel(catalog.vendors, row),
    synced,
    preset ? providerOptionFromPreset(preset) : getVendorInfo(vendorId),
    discoveryPolicy,
    modelRetiredOn(catalog.modelListCache, row.modelListKey, vendorId),
  );
}

/** Readiness from the route's actual credential requirement and offered catalogue. */
export function apiRowChatBlocker(catalog: ApiModelCatalog, row: ApiModelRow): ChatBlocker | null {
  const vendorId = row.apiVendorId;
  if (!vendorId) return null;
  if (vendorId === "vertex-ai" && !catalog.vendors[vendorId]?.vertexProject?.trim()) return "needs-gcp-project";
  if (
    vendorId !== "vertex-ai"
    && catalog.credentialedIds !== null
    && apiRowRequiresApiKey(catalog, row)
    && !catalog.credentialedIds.has(apiRowCredentialId(row))
  ) return "needs-api-key";
  if (apiRowModelIds(catalog, row).length > 0) return null;
  // A list that never came, one that failed and one that came back empty are different news.
  const state = row.modelListKey ? catalog.modelLists[row.modelListKey] : undefined;
  if (state?.status === "error") return "catalogue-failed";
  return state?.status === "ready" ? "catalogue-empty" : "awaiting-catalogue";
}

/** The models of every API row chat can use; `otherKinds` adds what the same routes list for other jobs. */
export function apiModelOptions(
  catalog: ApiModelCatalog,
  rows: readonly ApiModelRow[],
  { unlistedModel, otherKinds = false, t }: { unlistedModel?: string | null; otherKinds?: boolean; t: I18nContextValue["t"] },
): UnifiedModelOption[] {
  const options: UnifiedModelOption[] = [];
  const pushed = new Set<string>();
  for (const row of rows) {
    if (!row.apiVendorId || apiRowChatBlocker(catalog, row) !== null) continue;
    const rowId = apiRowCredentialId(row);
    const block = catalog.vendors[row.apiVendorId];
    const state = row.modelListKey ? catalog.modelLists[row.modelListKey] : undefined;
    const entries = modelEntryMap(state?.entries);
    const [, reportedBaseUrl, credentialScope] = row.modelListKey?.split("\n") ?? [];
    // An OpenAI-compatible server reports `owned_by: "openai"` for everything it serves, so those rows take the card title; an
    // aggregator's catalogue names its own sub-vendors.
    const catalogueNamesItsModels = row.apiVendorId !== "openai-compatible" && !row.presetId;
    const vendor = isLLMVendor(row.apiVendorId) ? row.apiVendorId : null;
    const catalogModel = row.presetId ? undefined : block?.catalogModel;
    const billingRoute = apiModelBillingRoute(
      row.apiVendorId, apiRowRequiresApiKey(catalog, row), catalog.credentialedIds?.has(rowId) === true);
    for (const modelId of new Set([...apiRowModelIds(catalog, row), ...(otherKinds ? entries.keys() : [])])) {
      // Keyed by the row, not the vendor: two presets are two providers reached through one vendor.
      const value = unifiedValue(apiProviderId(rowId), modelId);
      if (pushed.has(value)) continue;
      pushed.add(value);
      const savedEntry = row.modelListKey ? cachedModelListEntry(catalog.modelListCache, {
        vendor: row.apiVendorId, model: modelId, baseUrl: reportedBaseUrl, credentialScope,
      }) : undefined;
      // An exact live report first; otherwise the report the engine matches under the same rule.
      const entry = entries.get(modelId) ?? savedEntry;
      const toolCall = resolveToolCallSupport({
        vendor: row.apiVendorId,
        model: modelId,
        baseUrl: reportedBaseUrl || undefined,
        reported: savedEntry?.supportedParameters,
        catalogModel,
      });
      // The same reasoning answer the engine plans the request with.
      const reasoning = resolveReasoningSupport({
        vendor: row.apiVendorId,
        model: modelId,
        ...(reportedBaseUrl ? { baseUrl: reportedBaseUrl } : {}),
        ...(savedEntry ? { reported: savedEntry } : {}),
        ...(catalogModel !== undefined ? { catalogModel } : {}),
      });
      const reasoningUnstated = vendor !== null && reasoningFallsToHost({
        vendor,
        model: modelId,
        ...(reportedBaseUrl ? { baseUrl: reportedBaseUrl } : {}),
        ...(catalogModel !== undefined ? { catalogModel } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
      });
      options.push({
        value,
        providerId: apiProviderId(rowId),
        billingRoute,
        providerLabel: row.label,
        vendorLabel: catalogueNamesItsModels ? entry?.provider ?? entry?.ownedBy ?? row.label : row.label,
        modelId,
        pin: modelId,
        ...(entry ? { entry } : {}),
        ...(toolCall ? { toolCall } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(reasoningUnstated ? { reasoningUnstatedVendor: row.apiVendorId } : {}),
        // The same predicate the composer and the send path use, so a badge never promises what sending refuses.
        ...(vendor && supportsVision(vendor, modelId, {
          inputModalities: resolveInputModalities({
            vendor, model: modelId,
            baseUrl: reportedBaseUrl || undefined,
            imageInput: llmRouteImageInput(block ?? {}, modelId, row.presetId),
            reported: savedEntry?.inputModalities,
            reportedImageInput: savedEntry?.imageInput,
            catalogModel,
          }),
        }) ? { vision: true } : {}),
        ...statedKinds({ vendor: row.apiVendorId, model: modelId, baseUrl: reportedBaseUrl || undefined, entry }),
        ...(rowId === catalog.activeRowId && modelId === unlistedModel
          ? { unlisted: true, facts: t("llmTab.modelUnlisted") }
          : {}),
      });
    }
  }
  return options;
}

function statedKinds(params: Parameters<typeof modelKinds>[0]): Pick<UnifiedModelOption, "kinds"> {
  const kinds = modelKinds(params);
  return kinds ? { kinds } : {};
}

/** How well an option fits the job a list picks for. */
export function optionFit(role: ModelKind, option: UnifiedModelOption): ReturnType<typeof modelFit> {
  return modelFit(role, option.modelId, option.kinds);
}

/** An API model a settings row may save, for the closed field and wherever no catalogue describes it better. */
export function apiModelOption(params: { vendor: string; presetId?: string | undefined; model: string; label?: string }): UnifiedModelOption {
  const label = params.label ?? getVendorInfo(params.vendor).label;
  const rowLabel = params.presetId ? `${label} · ${params.presetId}` : label;
  const providerId = apiProviderId(params.presetId ? marketplaceProviderPresetSecretId(params.presetId) : params.vendor);
  return {
    value: unifiedValue(providerId, params.model),
    providerId,
    providerLabel: rowLabel,
    vendorLabel: rowLabel,
    modelId: params.model,
    pin: params.model,
    ...statedKinds({ vendor: params.vendor, model: params.model }),
  };
}

/** The catalogue as one settings row sees it: what the row can save, described by the catalogue where that lists it. With `blocked`,
 * the rest of the catalogue carries the reason it cannot be saved. */
export function rowModelChoices(
  catalog: { options: readonly UnifiedModelOption[]; tabs: readonly ModelProviderTab[] },
  offered: readonly UnifiedModelOption[],
  blocked?: (option: UnifiedModelOption) => string,
): { options: UnifiedModelOption[]; tabs: ModelProviderTab[] } {
  const byValue = new Map(offered.map((option) => [option.value, option]));
  const described = new Set(catalog.options.map((option) => option.value));
  const options = [
    ...offered.filter((option) => !described.has(option.value)),
    ...catalog.options.map((option) => {
      const own = byValue.get(option.value);
      if (!own) return blocked ? { ...option, blocked: blocked(option) } : option;
      // The row's own source may know the kind where the listing does not.
      return option.kinds === undefined && own.kinds ? { ...option, kinds: own.kinds } : option;
    }),
  ];
  const known = new Set(catalog.tabs.map((tab) => tab.id));
  const added = new Map(options.filter((option) => !known.has(option.providerId))
    .map((option) => [option.providerId, { id: option.providerId, label: option.providerLabel }]));
  return { options, tabs: [...catalog.tabs, ...added.values()] };
}

export interface SubscriptionModelRef {
  provider: SubscriptionRuntimeId;
  modelId: string;
}

/** Whether a runtime's sign-in or model list is still being read, so what settings remember stands in for it. */
function subscriptionStillReading(view: SubscriptionProviderView): boolean {
  const status = view.status;
  if (!status) return true;
  if (status.connection === "connected") return view.busyAction === "load-models" && (status.models ?? []).length === 0;
  return !status.errorCode && status.connection === "unknown" && status.runtime !== "not-configured" && status.runtime !== "unavailable";
}

/** The models of every connected subscription; `remembered` models are offered while their runtime is still being read. */
export function subscriptionModelOptions(
  providers: readonly SubscriptionProviderView[],
  { remembered = [], t }: { remembered?: readonly SubscriptionModelRef[]; t: I18nContextValue["t"] },
): UnifiedModelOption[] {
  const options: UnifiedModelOption[] = [];
  for (const view of providers) {
    const provider = view.descriptor.id;
    if (!isSubscriptionRuntimeId(provider)) continue;
    const descriptor = subscriptionRuntimeDescriptor(provider);
    const label = subscriptionModelsLabel(t, view);
    const push = (modelId: string, name: string, extra: Partial<UnifiedModelOption> = {}) => options.push({
      value: unifiedValue(provider, modelId),
      providerId: provider,
      billingRoute: { kind: "subscription", provider },
      providerLabel: label,
      vendorLabel: label,
      modelId: name,
      kinds: ["chat"],
      pin: subscriptionModelPin(provider, modelId),
      ...extra,
    });
    // Choosing no model is a real choice: the runtime runs its own default.
    const pushDefault = () => descriptor.offersCliDefaultModel
      ? push("", t("llmTab.cliDefaultModel"))
      : push("", t("llmTab.providerDefaultModel"), { facts: t("llmTab.modelFixedByProvider"), fixed: true });
    const known = remembered.filter((model) => model.provider === provider);
    if (known.length > 0 && subscriptionStillReading(view)) {
      for (const modelId of new Set(known.map((model) => model.modelId))) {
        if (modelId) push(modelId, modelId);
        else if (!descriptor.requiresModelSelection) pushDefault();
      }
      continue;
    }
    if (view.status?.connection !== "connected") continue;
    const models = (view.status.models ?? []).filter((model) => model.id.trim());
    if (models.length === 0) {
      // A runtime with no default model offers only what its list names.
      if (!descriptor.requiresModelSelection) push("", t("llmTab.providerDefaultModel"), { facts: t("llmTab.modelFixedByProvider"), fixed: true });
      continue;
    }
    if (descriptor.offersCliDefaultModel) pushDefault();
    for (const model of models) {
      push(model.id, model.label || model.id,
        view.status.capabilities?.images === true && subscriptionModelAcceptsImages(provider, model.id) ? { vision: true } : {});
    }
  }
  return options;
}

/** One provider in the chooser's column. */
export interface ModelProviderTab {
  /** The `providerId` of its options. */
  id: string;
  label: string;
  /** How the provider is paid for or signed in to; tells two ways into one company apart. */
  kind?: string;
  /** Why there is nothing to pick; absent while the provider's models are offered. */
  problem?: "not-connected" | ChatBlocker;
  /** The list may still grow. */
  loading?: boolean;
  /** The last request for its list failed; the built-in or saved models it still offers may not fit every job. */
  listFailed?: boolean;
}

function subscriptionKindLabel(t: I18nContextValue["t"], view: SubscriptionProviderView): string {
  const plan = view.descriptor.planName;
  if (SUBSCRIPTION_RUNTIME_ROW_PARTNER[view.descriptor.id]) return t("modelPicker.kindPlan", { plan });
  return subscriptionCompanyLabel(view).endsWith(plan)
    ? t("llmTab.modeSubscription")
    : t("modelPicker.kindSubscription", { plan });
}

/** Every provider that is set up, connected or not, in a fixed order: by company, its subscription before its key. */
export function modelProviderTabs(
  catalog: ApiModelCatalog,
  rows: readonly ApiModelRow[],
  providers: readonly SubscriptionProviderView[],
  { remembered = [], t }: { remembered?: readonly SubscriptionModelRef[]; t: I18nContextValue["t"] },
): ModelProviderTab[] {
  const tabs: ModelProviderTab[] = [];
  for (const view of providers) {
    const status = view.status;
    const connected = status?.connection === "connected";
    const loading = !status || view.refreshPending === true || (connected && (status.models ?? []).length === 0 && view.busyAction === "load-models");
    const known = remembered.some((model) => model.provider === view.descriptor.id);
    const pending = status?.connection === "pending" || status?.pendingLoginMethod != null;
    const installed = status?.runtime === "ready" && view.descriptor.executable !== "none";
    if (!connected && !known && !pending && !installed) continue;
    tabs.push({
      id: view.descriptor.id,
      label: subscriptionCompanyLabel(view),
      kind: subscriptionKindLabel(t, view),
      ...(connected || loading || (known && subscriptionStillReading(view)) ? {} : { problem: "not-connected" as const }),
      ...(loading ? { loading: true } : {}),
    });
  }
  for (const row of rows) {
    if (!row.apiVendorId) continue;
    const state = row.modelListKey ? catalog.modelLists[row.modelListKey] : undefined;
    const loading = state?.status === "loading" && !hasUsableModelListOptions(state);
    const blocker = apiRowChatBlocker(catalog, row);
    const problem = loading && blocker === "awaiting-catalogue" ? null : blocker;
    tabs.push({
      id: apiProviderId(apiRowCredentialId(row)),
      label: row.label,
      ...(row.apiVendorId !== "vertex-ai" && apiRowRequiresApiKey(catalog, row) ? { kind: t("modelPicker.kindApiKey") } : {}),
      ...(problem ? { problem: problem === "needs-api-key" ? "not-connected" as const : problem } : {}),
      ...(state?.status === "error" && !problem ? { listFailed: true } : {}),
      ...(loading ? { loading: true } : {}),
    });
  }
  return tabs
    .map((tab, index) => ({ tab, index }))
    .sort((a, b) => a.tab.label.localeCompare(b.tab.label) || a.index - b.index)
    .map(({ tab }) => tab);
}

/** Subscription models settings name: the active one and the favorites. */
export function rememberedSubscriptionModels(
  pinned: readonly string[],
  active?: { provider: SubscriptionRuntimeId; model?: string | null | undefined } | null,
): SubscriptionModelRef[] {
  return [
    ...(active ? [{ provider: active.provider, modelId: active.model ?? "" }] : []),
    ...pinned.map(parseSubscriptionModelPin).filter((model) => model !== null),
  ];
}

/** Whether `pin` names this option. Settings used to pin a subscription model by its bare label; that still counts where the
 * label cannot be an API model's id. */
function pinNamesOption(pin: string, option: UnifiedModelOption, options: readonly UnifiedModelOption[]): boolean {
  if (option.pin === undefined) return false;
  if (option.pin === pin) return true;
  const subscription = parseSubscriptionModelPin(option.pin);
  return subscription !== null && subscription.modelId !== option.modelId
    && option.modelId === pin && !options.some((other) => other.pin === pin);
}

/** The offered favorites in the order they were added; a favorite nothing offers now stays stored and is not listed. */
export function favoriteModelOptions(options: readonly UnifiedModelOption[], pinned: readonly string[]): UnifiedModelOption[] {
  return [...new Set(pinned.flatMap((pin) => options.filter((option) => pinNamesOption(pin, option, options))))];
}

/** The pins after flipping one option's star. */
export function toggledModelPins(
  pinned: readonly string[],
  option: UnifiedModelOption,
  options: readonly UnifiedModelOption[],
): readonly string[] {
  if (option.pin === undefined) return pinned;
  const kept = pinned.filter((pin) => !pinNamesOption(pin, option, options));
  return kept.length < pinned.length ? kept : [...pinned, option.pin];
}
