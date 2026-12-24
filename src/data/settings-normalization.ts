import { SUBAGENT_MAX_ROUNDS_MAX, SUBAGENT_MAX_ROUNDS_MIN } from "../shared/subagent-policy.js";
import { isTelemetryLevel, telemetryLevel, telemetryLevelFlags } from "../shared/telemetry-policy.js";
import { LlmProviderSettingsError } from "../shared/custom-provider.js";
import { ACCESSIBILITY_SIGNAL_SETTING_KEYS, isAccessibilitySignalMode } from "../shared/accessibility-signals.js";
import { isDocumentOpenMode, type DocumentSettings } from "../shared/document-settings.js";
import { MAX_STORED_PINNED_MODELS } from "../shared/pinned-models.js";
import { isEditorCommandSetting } from "../shared/editor-command.js";
import { isWorkBoardToolApprovalSurface, type WorkBoardSettings } from "../shared/work-board-types.js";
import {
  normalizeCorpCaCommonName,
} from "../shared/corp-ca-common-name.js";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { isCanonicalA2APublicHttpsOrigin } from "../shared/a2a-public-origin.js";
import {
  normalizeSidePanelSplitPercent,
  normalizeSidePanelWidth,
  normalizeSidebarWidth,
  normalizeFileTreeWidth,
  fileTreeWidthFromLegacySplit,
} from "../shared/side-panel.js";
import {
  sanitizePluginConfig,
  sanitizePluginConfigKey,
  sanitizePluginConfigPluginId,
  sanitizePluginConfigStorageId,
  type PluginConfigRecord,
} from "../shared/plugin-config.js";
import {
  ALERT_HOST_PLUGIN_ID,
  isAlertKindKey,
  isAlertVisibility,
  type AlertInheritRule,
  type AlertKindChoice,
  type AlertSettings,
  type RetiredPluginConfigRecord,
  type RetirementHostKindMapping,
  type RetirementSuccessorPlugin,
  type RetirementSuccessors,
} from "../shared/alerts-types.js";
import {
  DEFAULT_LLM_VENDOR,
  getLlmVendorSettings,
  isLLMVendor,
  isMarketplaceEligibleLLMVendor,
  type LLMVendor,
  type LLMVendorSettingsMap,
  type LLMVendorSettings,
} from "../shared/llm-vendor-defaults.js";
export { normalizeAppearance } from "../shared/appearance-settings.js";
import {
  isOfficialPackageLocale,
} from "../i18n/index.js";
import { isProcessingDisplayLevel } from "../shared/processing-display-level.js";
import { isSidebarState } from "../shared/sidebar-state.js";
import { isInlineViewKey } from "../shared/view-key.js";
import { normalizeSettingsTab } from "../shared/settings-tabs.js";
import { isCurrentModelDeprecation, modelDeprecationKey, type ModelDeprecation } from "../shared/model-deprecation.js";
import {
  MAX_CACHED_LLM_MODEL_ID_LENGTH,
  MAX_CACHED_LLM_MODEL_IDS,
  MAX_LLM_MODEL_LIST_CACHE_ENTRIES,
  llmModelListCacheKey,
  type LlmModelListCache,
  type LlmModelListCacheEntry,
  type LlmModelListEntry,
} from "../shared/llm-model-list.js";
import {
  isMarketplaceProviderPresetId,
  modelDiscoveryPolicyUsesSeededOptions,
  normalizeMarketplaceMessagingConnection,
  normalizeMarketplaceProviderPreset,
  type MarketplaceInstalledMessagingConnection,
  type MarketplaceInstalledProviderPreset,
} from "../shared/marketplace-package-assets.js";
import { projectRootKey, type ProjectLastView, type ProjectSelection } from "../shared/project-identity.js";
import { parseTabId } from "../shared/tab-id.js";
import { clampLogRetentionDays } from "../shared/log-retention.js";
import {
  DEFAULT_UPSTREAM_PROXY,
  UPSTREAM_PROXY_MODES,
  type UpstreamProxyMode,
  type UpstreamProxySettings,
} from "../shared/upstream-proxy.js";
import { isSemver, isTwoMinorReleasesBehind } from "../shared/semver-compare.js";
import { SOURCE_ID_RE } from "../marketplace/sources/official.js";
import { normalizeSkippedPluginUpdateKey } from "../shared/skipped-plugin-updates.js";
import { createLogger } from "../lib/logger.js";
import { isAbsoluteHostPath, parseMainLayout, type MainLayoutSnapshot } from "../shared/main-layout.js";
import {
  STORED_FIELD,
  PATCHED_FIELD,
  acceptField,
  acceptNormalizedField,
  isBooleanValue,
  type FieldRejection,
} from "./settings-field-accept.js";
import { normalizeShutdownCleanupTimeoutMs } from "../shared/tool-timeout-policy.js";
import { normalizePricingOverrides } from "../shared/pricing-overrides.js";
import {
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  DEFAULT_SUBSCRIPTION_REASONING_SPEED,
  isSubscriptionReasoningSpeed,
  isSubscriptionRuntimeId,
  subscriptionRuntimeDescriptor,
  type ActiveChatRuntime,
  type SubscriptionReasoningSpeed,
} from "../shared/subscription-runtime.js";
import { DEFAULT_SETTINGS } from "./settings-defaults.js";
import type {
  A2ARemoteSettings,
  AutoUpdateSwitch,
  ChatSettings,
  DiagnosticsSettings,
  FeatureFlags,
  LLMSettings,
  LLMSettingsPatch,
  MarketplaceSettings,
  PrivacySettings,
  SystemCloseBehavior,
  SystemSettings,
  TelemetrySettings,
  WebViewPreferredFlow,
  WebViewSettings,
  WebSearchSettings,
} from "./settings-store.js";
import { isRecord } from "../shared/is-record.js";
import { CONTENT_INSTALL_ID, isSettingsContentKey } from "../shared/marketplace-content-key.js";
import { isAddressSearchEngine } from "../shared/browser-address.js";
import { compactionModelSelection, isCompactionModelSelection } from "../shared/compaction-model.js";
import { isMemoryManagerModelSelection } from "../shared/memory-manager-model.js";

const log = createLogger("settings");

function normalizeModelId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const model = value.trim();
  if (
    model.length === 0 ||
    model.length > MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(model)
  ) {
    return undefined;
  }
  return model;
}

function normalizeCompactionModelRoute(value: unknown): string {
  if (typeof value !== "string" || value.length > 8_192) return "";
  try {
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) && parts.every((part) => typeof part === "string")
      && ((parts[0] === "api" && parts.length === 4) || (parts[0] === "subscription" && parts.length === 2))
      ? JSON.stringify(parts) : "";
  } catch { return ""; }
}

/** Invalid subscription runtimes fall back to the API boundary without changing vendor secrets. */
/** Keep only trimmed unique string ids in original order, within the cap. */
function normalizePinnedModels(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of input) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_STORED_PINNED_MODELS) break;
  }
  return out;
}

/** Merge individual dismissals so simultaneous windows can acknowledge different notices. */
function mergeModelDeprecationDismissals(
  base: readonly ModelDeprecation[] | undefined,
  update: unknown,
): ModelDeprecation[] {
  const dismissals = new Map<string, ModelDeprecation>();
  for (const input of [base, update]) {
    if (!Array.isArray(input)) continue;
    for (const value of input) {
      if (!isRecord(value)) continue;
      const model = normalizeModelId(value.model);
      const { catalogEntry, releaseDate } = value;
      if (!model || typeof catalogEntry !== "string" || (releaseDate !== undefined && typeof releaseDate !== "string")) continue;
      const dismissal = { model, catalogEntry, ...(releaseDate !== undefined ? { releaseDate } : {}) };
      if (isCurrentModelDeprecation(dismissal)) dismissals.set(modelDeprecationKey(dismissal), dismissal);
    }
  }
  return [...dismissals.values()];
}

/** Auto or absent enables refresh; off disables it. */
function normalizeModelCatalogRefresh(input: unknown): "auto" | "off" {
  return input === "off" ? "off" : "auto";
}

/** A stored speed outside the menu (hand-edited, or from a newer build) reads as the default, never as an effort. */
function normalizeSubscriptionReasoningSpeed(input: unknown): SubscriptionReasoningSpeed {
  return isSubscriptionReasoningSpeed(input) ? input : DEFAULT_SUBSCRIPTION_REASONING_SPEED;
}

export function normalizeActiveChatRuntime(input: unknown): ActiveChatRuntime {
  if (!isRecord(input)) {
    return { kind: "api" };
  }
  const raw = input;
  if (raw.kind === "api") return { kind: "api" };
  if (raw.kind !== "subscription" || !isSubscriptionRuntimeId(raw.provider)) {
    return { kind: "api" };
  }
  const model = subscriptionRuntimeDescriptor(raw.provider).supportsModelSelection
    ? normalizeModelId(raw.model)
    : undefined;
  return {
    kind: "subscription",
    provider: raw.provider,
    ...(model ? { model } : {}),
  };
}

function isMarketplaceProviderPresetInstalled(
  providerId: string | undefined,
  installedProviderPresets: readonly MarketplaceInstalledProviderPreset[] | undefined,
): boolean {
  if (!providerId || !isMarketplaceProviderPresetId(providerId)) return false;
  if (installedProviderPresets === undefined) return true;
  return installedProviderPresets.some((preset) => preset.providerId === providerId);
}

function normalizeActiveMarketplaceProviderPresetId(
  provider: LLMVendor,
  requested: unknown,
  installedProviderPresets: readonly MarketplaceInstalledProviderPreset[] | undefined,
): string | undefined {
  if (provider !== "openai-compatible") return undefined;
  if (!isMarketplaceProviderPresetId(requested)) return undefined;
  return isMarketplaceProviderPresetInstalled(requested, installedProviderPresets)
    ? requested
    : undefined;
}

function marketplaceProviderPresetForId(
  providerId: string | undefined,
  installedProviderPresets: readonly MarketplaceInstalledProviderPreset[] | undefined,
): MarketplaceInstalledProviderPreset | undefined {
  if (!providerId || !installedProviderPresets) return undefined;
  return installedProviderPresets.find((preset) => preset.providerId === providerId);
}

function marketplaceProviderPresetUsesSeededModelOptions(
  providerId: string,
  installedProviderPresets: readonly MarketplaceInstalledProviderPreset[] | undefined,
): boolean {
  const preset = marketplaceProviderPresetForId(providerId, installedProviderPresets);
  return modelDiscoveryPolicyUsesSeededOptions(preset?.modelDiscoveryPolicy);
}

function isValidCachedModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const id = value.trim();
  return (
    id.length > 0 &&
    id.length <= MAX_CACHED_LLM_MODEL_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(id)
  );
}

function normalizeCachedModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const models: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!isValidCachedModelId(raw)) continue;
    const model = raw.trim();
    if (seen.has(model)) continue;
    seen.add(model);
    models.push(model);
    if (models.length >= MAX_CACHED_LLM_MODEL_IDS) break;
  }
  return models;
}

function normalizeCachedModelListString(
  value: unknown,
  maxLength = MAX_CACHED_LLM_MODEL_ID_LENGTH,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function normalizeCachedModelListNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function normalizeCachedModelListStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const entry = normalizeCachedModelListString(raw, 64);
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
    if (entries.length >= 32) break;
  }
  return entries.length > 0 ? entries : undefined;
}

function normalizeCachedModelListPricing(value: unknown): LlmModelListEntry["pricing"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const pricing: NonNullable<LlmModelListEntry["pricing"]> = {};
  for (const key of [
    "prompt",
    "completion",
    "request",
    "image",
    "webSearch",
    "internalReasoning",
    "inputCacheRead",
    "inputCacheWrite",
  ] as const) {
    const entry = normalizeCachedModelListString(record[key], 64);
    if (entry !== undefined) pricing[key] = entry;
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function normalizeCachedModelListTags(value: unknown): LlmModelListEntry["tags"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const tags: NonNullable<LlmModelListEntry["tags"]> = {};
  if (record.free === true) tags.free = true;
  if (record.router === true) tags.router = true;
  if (record.local === true) tags.local = true;
  return Object.keys(tags).length > 0 ? tags : undefined;
}

function normalizeCachedModelListEntries(
  value: unknown,
  models: readonly string[],
): LlmModelListEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed = new Set(models);
  const entries: LlmModelListEntry[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Partial<LlmModelListEntry>;
    const id = normalizeCachedModelListString(record.id);
    if (!id || seen.has(id)) continue;
    const entry: LlmModelListEntry = { id };
    const name = normalizeCachedModelListString(record.name);
    const provider = normalizeCachedModelListString(record.provider);
    const ownedBy = normalizeCachedModelListString(record.ownedBy);
    const description = normalizeCachedModelListString(record.description, 4_096);
    const contextLength = normalizeCachedModelListNumber(record.contextLength);
    const maxOutputTokens = normalizeCachedModelListNumber(record.maxOutputTokens);
    const inputModalities = normalizeCachedModelListStringArray(record.inputModalities);
    const outputModalities = normalizeCachedModelListStringArray(record.outputModalities);
    // Outside the chat list only a model of another stated kind is kept.
    if (!allowed.has(id) && (!outputModalities || outputModalities.includes("text"))) continue;
    seen.add(id);
    const supportedParameters = normalizeCachedModelListStringArray(record.supportedParameters);
    const reasoningEfforts = normalizeCachedModelListStringArray(record.reasoningEfforts);
    const pricing = normalizeCachedModelListPricing(record.pricing);
    const tags = normalizeCachedModelListTags(record.tags);
    if (name && name !== id) entry.name = name;
    if (provider) entry.provider = provider;
    if (ownedBy) entry.ownedBy = ownedBy;
    if (description) entry.description = description;
    if (contextLength !== undefined) entry.contextLength = contextLength;
    if (maxOutputTokens !== undefined) entry.maxOutputTokens = maxOutputTokens;
    if (inputModalities) entry.inputModalities = inputModalities;
    if (outputModalities) entry.outputModalities = outputModalities;
    const remoteHost = normalizeCachedModelListString(record.remoteHost);
    if (remoteHost) entry.remoteHost = remoteHost;
    if (supportedParameters) entry.supportedParameters = supportedParameters;
    if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts;
    if (typeof record.reasoningCanBeOff === "boolean") entry.reasoningCanBeOff = record.reasoningCanBeOff;
    if (record.imageInput === true) entry.imageInput = true;
    if (pricing) entry.pricing = pricing;
    if (tags) entry.tags = tags;
    entries.push(entry);
    if (entries.length >= MAX_CACHED_LLM_MODEL_IDS) break;
  }
  return entries.length > 0 ? entries : undefined;
}

function isValidModelListUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value.trim());
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function normalizeLlmModelListCache(
  input: unknown,
  installedProviderPresets?: readonly MarketplaceInstalledProviderPreset[],
): LlmModelListCache {
  if (!isRecord(input)) return {};
  const result: LlmModelListCache = {};
  for (const value of Object.values(input)) {
    if (!isRecord(value)) continue;
    const entry = value as Partial<LlmModelListCacheEntry>;
    if (!isLLMVendor(entry.vendor)) continue;
    if (!isValidModelListUrl(entry.endpoint)) continue;
    const models = normalizeCachedModelIds(entry.models);
    if (models.length === 0) continue;
    const modelEntries = normalizeCachedModelListEntries(entry.modelEntries, models);
    const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : "";
    let credentialScope = "";
    if (entry.credentialScope !== undefined) {
      if (!isMarketplaceProviderPresetId(entry.credentialScope)) continue;
      const scopedPresetId = entry.credentialScope.trim();
      if (!isMarketplaceProviderPresetInstalled(scopedPresetId, installedProviderPresets)) continue;
      if (marketplaceProviderPresetUsesSeededModelOptions(scopedPresetId, installedProviderPresets)) continue;
      credentialScope = scopedPresetId;
    }
    const fetchedAt = typeof entry.fetchedAt === "string" ? entry.fetchedAt.trim() : "";
    const key = llmModelListCacheKey(entry.vendor, baseUrl, credentialScope);
    result[key] = {
      vendor: entry.vendor,
      ...(baseUrl ? { baseUrl } : {}),
      ...(credentialScope ? { credentialScope } : {}),
      endpoint: entry.endpoint.trim(),
      models,
      ...(modelEntries ? { modelEntries } : {}),
      ...(entry.complete === true && fetchedAt && models.length < MAX_CACHED_LLM_MODEL_IDS ? { complete: true } : {}),
      fetchedAt: fetchedAt || new Date(0).toISOString(),
    };
    if (Object.keys(result).length >= MAX_LLM_MODEL_LIST_CACHE_ENTRIES) break;
  }
  return result;
}

export function mergeLlmPatch(
  base: LLMSettings,
  partial: LLMSettingsPatch,
  installedProviderPresets: readonly MarketplaceInstalledProviderPreset[] | undefined,
): LLMSettings {
  const activeChatRuntime = "activeChatRuntime" in partial
    ? normalizeActiveChatRuntime(partial.activeChatRuntime)
    : normalizeActiveChatRuntime(base.activeChatRuntime);
  const vendors: LLMVendorSettingsMap = { ...base.vendors };
  if (partial.vendors) {
    for (const [vendorId, incoming] of Object.entries(partial.vendors)) {
      if (!isLLMVendor(vendorId) || !incoming) continue;
      const v = vendorId;
      // Explicit undefined clears a setting; an omitted patch key preserves it.
      const previous = getLlmVendorSettings(vendors, v);
      const merged: LLMVendorSettings = { ...previous, ...incoming };
      // Mark patched output limits as user choices so load can distinguish old persisted defaults.
      if (Object.hasOwn(incoming, "outputTokenLimit")) {
        if (incoming.outputTokenLimit !== undefined) merged.outputTokenLimitSetByUser = true;
        else delete merged.outputTokenLimitSetByUser;
      }
      // Merge preset model entries independently; empty strings clear only their own route.
      if (incoming.presetModels) {
        merged.presetModels = { ...previous.presetModels, ...incoming.presetModels };
      }
      if (incoming.imageInput) {
        merged.imageInput = { ...previous.imageInput, ...incoming.imageInput };
      }
      vendors[v] = getLlmVendorSettings({ ...vendors, [v]: merged }, v);
    }
  }
  for (const vendorId of Object.keys(vendors)) {
    if (!isLLMVendor(vendorId)) continue;
    vendors[vendorId] = getLlmVendorSettings(vendors, vendorId);
  }
  // Coerce unknown stored providers before runtime consumers index vendor blocks.
  const requestedProvider: LLMVendor = isLLMVendor(partial.provider)
    ? partial.provider
    : base.provider;
  const provider = requestedProvider;
  const requestedMarketplaceProviderPresetId =
    partial.marketplaceProviderPresetId !== undefined
      ? partial.marketplaceProviderPresetId
      : base.marketplaceProviderPresetId;
  let activeProvider = provider;
  const marketplaceProviderPresetId = normalizeActiveMarketplaceProviderPresetId(
    provider,
    requestedMarketplaceProviderPresetId,
    installedProviderPresets,
  );
  const removedActiveMarketplaceProviderPreset =
    provider === "openai-compatible" &&
    isMarketplaceProviderPresetId(requestedMarketplaceProviderPresetId) &&
    !marketplaceProviderPresetId;
  if (removedActiveMarketplaceProviderPreset) {
    activeProvider = DEFAULT_LLM_VENDOR;
  }
  // Clearing a preset must preserve the user's generic provider settings.
  vendors[activeProvider] = getLlmVendorSettings(vendors, activeProvider);
  const fallbackChain = (partial.fallbackChain ?? base.fallbackChain)
    .filter((entry) =>
      isLLMVendor(entry.provider) &&
      !(marketplaceProviderPresetId && entry.provider === "openai-compatible")
    )
    // Only an explicit `true` marks a route for mid-conversation use.
    .map(({ provider, model, midConversation }) => ({ provider, model, ...(midConversation === true ? { midConversation } : {}) }));
  const isProviderSelectionAccepted = isLLMVendor(partial.provider)
    && activeProvider === partial.provider
    && !removedActiveMarketplaceProviderPreset
    && (activeProvider !== "openai-compatible"
      || !requestedMarketplaceProviderPresetId
      || (typeof requestedMarketplaceProviderPresetId === "string"
        && marketplaceProviderPresetId === requestedMarketplaceProviderPresetId.trim()));
  const modelListCache = normalizeLlmModelListCache(
    "modelListCache" in partial ? partial.modelListCache : base.modelListCache,
    installedProviderPresets,
  );
  const dismissedModelDeprecations = mergeModelDeprecationDismissals(base.dismissedModelDeprecations, partial.dismissedModelDeprecations);
  const normalized: LLMSettings = {
    activeChatRuntime,
    provider: activeProvider,
    ...(marketplaceProviderPresetId ? { marketplaceProviderPresetId } : {}),
    vendors,
    streamSmoothing: base.streamSmoothing,
    compactionModel: normalizeModelId("compactionModel" in partial ? partial.compactionModel : base.compactionModel) ?? "",
    compactionModelRoute: normalizeCompactionModelRoute("compactionModelRoute" in partial ? partial.compactionModelRoute : base.compactionModelRoute),
    fallbackChain,
    modelListCache,
    ...(dismissedModelDeprecations.length > 0 ? { dismissedModelDeprecations } : {}),
    pricingOverrides: normalizePricingOverrides(
      "pricingOverrides" in partial ? partial.pricingOverrides : base.pricingOverrides,
    ),
    pinnedModels: normalizePinnedModels(
      "pinnedModels" in partial ? partial.pinnedModels : base.pinnedModels,
    ),
    modelCatalogRefresh: normalizeModelCatalogRefresh(partial.modelCatalogRefresh ?? base.modelCatalogRefresh),
    subscriptionReasoningSpeed: normalizeSubscriptionReasoningSpeed(
      partial.subscriptionReasoningSpeed ?? base.subscriptionReasoningSpeed,
    ),
    // Only accepted explicit selection clears retired-provider state; coercion does not authorize the default.
    ...(base.retiredProvider && !isProviderSelectionAccepted
      ? { retiredProvider: base.retiredProvider }
      : {}),
    // Drop the inert legacy host-resolver map rather than retaining internal hostnames.
  };
  acceptField(normalized, "streamSmoothing", partial.streamSmoothing,
    (value) => value === "none" || value === "word" || value === "char", "llm", PATCHED_FIELD);
  const memoryManagerSelection = "memoryManagerModelSelection" in partial
    ? partial.memoryManagerModelSelection
    : base.memoryManagerModelSelection;
  // A well-formed choice is kept even when its destination is disconnected (the runtime then refuses it, never substituting chat).
  // A malformed value in the settings file cannot name a destination; it is logged and reads as unset.
  if (memoryManagerSelection === undefined || memoryManagerSelection === null) {
    normalized.memoryManagerModelSelection = null;
  } else if (isMemoryManagerModelSelection(memoryManagerSelection) && memoryManagerSelection.route) {
    normalized.memoryManagerModelSelection = {
      vendor: memoryManagerSelection.vendor,
      model: memoryManagerSelection.model.trim(),
      route: { ...memoryManagerSelection.route },
    };
  } else {
    log.warn("Invalid memory manager model selection; following the chat model");
    normalized.memoryManagerModelSelection = null;
  }
  const selection = "compactionModelSelection" in partial
    ? partial.compactionModelSelection
    : "compactionModel" in partial ? undefined : base.compactionModelSelection;
  if (selection !== undefined) {
    if (isCompactionModelSelection(selection)) {
      normalized.compactionModelSelection = selection ? {
        vendor: selection.vendor, model: selection.model.trim(), ...(selection.route ? { route: { ...selection.route } } : {}),
      } : null;
      normalized.compactionModel = "";
      normalized.compactionModelRoute = "";
    } else {
      normalized.compactionModel = JSON.stringify(selection).slice(0, MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH);
      normalized.compactionModelRoute = "";
    }
  } else {
    const migrated = compactionModelSelection(normalized, installedProviderPresets);
    if (migrated.model) {
      normalized.compactionModelSelection = migrated.model;
      normalized.compactionModel = "";
      normalized.compactionModelRoute = "";
    } else if (!migrated.unavailableLabel) {
      normalized.compactionModelSelection = null;
    }
  }
  return normalized;
}

function uniqueValidList<T extends string>(
  values: unknown,
  isValid: (value: unknown) => value is T,
): T[] {
  if (!Array.isArray(values)) return [];
  const result: T[] = [];
  for (const value of values) {
    if (!isValid(value)) continue;
    if (result.includes(value)) continue;
    result.push(value);
  }
  return result;
}

function uniqueValidProviderPresets(value: unknown): MarketplaceInstalledProviderPreset[] {
  if (!Array.isArray(value)) return [];
  const result: MarketplaceInstalledProviderPreset[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const preset = normalizeMarketplaceProviderPreset(raw);
    if (!preset || seen.has(preset.providerId)) continue;
    seen.add(preset.providerId);
    result.push(preset);
  }
  return result;
}

/** Reparse stored connections at the disk boundary so credential values cannot survive in settings. */
function uniqueValidMessagingConnections(
  value: unknown,
): MarketplaceInstalledMessagingConnection[] {
  if (!Array.isArray(value)) return [];
  const result: MarketplaceInstalledMessagingConnection[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const connection = normalizeMarketplaceMessagingConnection(raw);
    if (!connection || seen.has(connection.connectionId)) continue;
    seen.add(connection.connectionId);
    result.push(connection);
  }
  return result;
}

function removedMarketplaceProviderPresetIds(
  previous: readonly MarketplaceInstalledProviderPreset[],
  next: readonly MarketplaceInstalledProviderPreset[],
): string[] {
  const nextIds = new Set(next.map((preset) => preset.providerId));
  return previous
    .map((preset) => preset.providerId)
    .filter((providerId) => !nextIds.has(providerId));
}

export function marketplaceProviderPresetSecretInvalidationIds(
  previous: readonly MarketplaceInstalledProviderPreset[],
  next: readonly MarketplaceInstalledProviderPreset[],
): string[] {
  const ids = new Set(removedMarketplaceProviderPresetIds(previous, next));
  const previousById = new Map(previous.map((preset) => [preset.providerId, preset]));
  for (const nextPreset of next) {
    const previousPreset = previousById.get(nextPreset.providerId);
    if (!previousPreset) continue;
    if (
      previousPreset.baseUrl !== nextPreset.baseUrl ||
      previousPreset.requiresApiKey !== nextPreset.requiresApiKey
    ) {
      ids.add(nextPreset.providerId);
    }
  }
  return [...ids];
}

export function preserveInstalledProviderPresetMetadata(
  previous: readonly MarketplaceInstalledProviderPreset[],
  next: readonly MarketplaceInstalledProviderPreset[],
): MarketplaceInstalledProviderPreset[] {
  const previousById = new Map(previous.map((preset) => [preset.providerId, preset]));
  return next.map((preset) => previousById.get(preset.providerId) ?? preset);
}

export function normalizeMarketplace(input: unknown): MarketplaceSettings {
  const raw = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Partial<MarketplaceSettings>)
    : {};
  const merged: MarketplaceSettings = {
    ...DEFAULT_SETTINGS.marketplace,
    ...raw,
  };
  // Releases before the installer git stored a git mode here; it no longer selects anything.
  delete (merged as { git?: unknown }).git;
  if (raw.installedProviderIds !== undefined && !Array.isArray(raw.installedProviderIds)) {
    throw new LlmProviderSettingsError("marketplace.installedProviderIds", "marketplace.installedProviderIds must be an array");
  }
  if (raw.installedProviderIds?.some((id) => !isMarketplaceEligibleLLMVendor(id))) {
    log.warn("marketplace.installedProviderIds contains invalid provider ids");
  }
  merged.installedProviderIds = uniqueValidList(
    raw.installedProviderIds,
    isMarketplaceEligibleLLMVendor,
  );
  merged.installedProviderPresets = uniqueValidProviderPresets(
    raw.installedProviderPresets,
  );
  delete (merged as { installedThemeBundleIds?: unknown }).installedThemeBundleIds;
  merged.installedMessagingConnections = uniqueValidMessagingConnections(
    raw.installedMessagingConnections,
  );
  if (process.platform === "win32") {
    if (isRecord(raw.contentSelections)) {
      merged.contentSelections = Object.fromEntries(Object.entries(raw.contentSelections).filter(([key, value]) =>
        isSettingsContentKey(key) && (value === null || typeof value === "string" && CONTENT_INSTALL_ID.test(value))));
    } else delete merged.contentSelections;
    if (isRecord(raw.contentProviderKeyRevisions)) {
      merged.contentProviderKeyRevisions = Object.fromEntries(Object.entries(raw.contentProviderKeyRevisions).filter(([key, value]) =>
        isMarketplaceProviderPresetId(key) && typeof value === "string" && CONTENT_INSTALL_ID.test(value)));
    } else delete merged.contentProviderKeyRevisions;
  }
  merged.installedLanguagePacks = uniqueValidList(
    raw.installedLanguagePacks,
    isOfficialPackageLocale,
  );
  merged.updateCheckEnabled = typeof raw.updateCheckEnabled === "boolean"
    ? raw.updateCheckEnabled
    : DEFAULT_SETTINGS.marketplace.updateCheckEnabled;
  merged.offlineCacheEnabled = typeof raw.offlineCacheEnabled === "boolean"
    ? raw.offlineCacheEnabled
    : DEFAULT_SETTINGS.marketplace.offlineCacheEnabled;
  // Unset update switches defer to defaults.
  if (typeof raw.autoUpdate === "boolean") merged.autoUpdate = raw.autoUpdate;
  else delete merged.autoUpdate;
  const sources = autoUpdateSwitches(raw.autoUpdateSources, (id) => (SOURCE_ID_RE.test(id) ? id : null));
  if (sources) merged.autoUpdateSources = sources;
  else delete merged.autoUpdateSources;
  const packages = autoUpdateSwitches(raw.autoUpdatePackages, normalizeSkippedPluginUpdateKey);
  if (packages) merged.autoUpdatePackages = packages;
  else delete merged.autoUpdatePackages;
  return merged;
}

/** Accept only plain objects with normalized keys and on/off values in a null-prototype map. */
function autoUpdateSwitches(
  input: unknown,
  normalizeKey: (key: string) => string | null,
): Record<string, AutoUpdateSwitch> | undefined {
  if (!isRecord(input)) return undefined;
  const switches = Object.create(null) as Record<string, AutoUpdateSwitch>;
  for (const [rawKey, value] of Object.entries(input)) {
    const key = normalizeKey(rawKey);
    if (key !== null && (value === "on" || value === "off")) switches[key] = value;
  }
  return switches;
}

/** Replace only malformed web-view fields with defaults and warn once per load. */
const VALID_WEBVIEW_FLOWS: readonly WebViewPreferredFlow[] = ["in-app", "system-browser"];

/** Share the accepted flow predicate across disk load and patches so invalid values cannot persist. */
export function isWebViewPreferredFlow(value: unknown): value is WebViewPreferredFlow {
  return typeof value === "string" && (VALID_WEBVIEW_FLOWS as readonly string[]).includes(value);
}

export function isWebSearchProvider(value: unknown): value is WebSearchSettings["provider"] {
  return value === "duckduckgo" || value === "tavily" || value === "serper";
}

export function normalizeWebSearch(
  input: unknown,
  retained: WebSearchSettings = DEFAULT_SETTINGS.webSearch,
  rejection: FieldRejection = STORED_FIELD,
): WebSearchSettings {
  const result = { provider: retained.provider };
  if (isRecord(input)) acceptField(result, "provider", input.provider, isWebSearchProvider, "webSearch", rejection);
  return result;
}

export function normalizePrivacy(
  input: unknown,
  retained: PrivacySettings = DEFAULT_SETTINGS.privacy,
  rejection: FieldRejection = STORED_FIELD,
): PrivacySettings {
  const result = { piiRedactEnabled: retained.piiRedactEnabled };
  if (isRecord(input)) acceptField(result, "piiRedactEnabled", input.piiRedactEnabled, isBooleanValue, "privacy", rejection);
  return result;
}

export function normalizeWebView(input: unknown): WebViewSettings {
  if (!isRecord(input)) {
    return { ...DEFAULT_SETTINGS.webView };
  }
  const next: WebViewSettings = { ...DEFAULT_SETTINGS.webView };
  const raw = input.preferredFlow;
  if (isWebViewPreferredFlow(raw)) next.preferredFlow = raw;
  else if (raw !== undefined) {
    log.warn(
      `webView.preferredFlow invalid (received ${JSON.stringify(raw)}), using default %s`,
      DEFAULT_SETTINGS.webView.preferredFlow,
    );
  }
  const engine = input.addressSearchEngine;
  if (isAddressSearchEngine(engine)) next.addressSearchEngine = engine;
  else if (engine !== undefined) {
    log.warn(
      `webView.addressSearchEngine invalid (received ${JSON.stringify(engine)}), using default %s`,
      DEFAULT_SETTINGS.webView.addressSearchEngine,
    );
  }
  return next;
}

export function normalizeWorkBoard(input: unknown): WorkBoardSettings {
  const result = { ...DEFAULT_SETTINGS.workBoard };
  if (isRecord(input)) {
    acceptField(result, "toolApprovalSurface", input.toolApprovalSurface, isWorkBoardToolApprovalSurface, "workBoard", STORED_FIELD);
  }
  return result;
}

export function normalizeDocuments(input: unknown): DocumentSettings {
  const result = { ...DEFAULT_SETTINGS.documents };
  if (isRecord(input)) {
    acceptField(result, "openMode", input.openMode, isDocumentOpenMode, "documents", STORED_FIELD);
    acceptField(result, "editorCommand", input.editorCommand, isEditorCommandSetting, "documents", STORED_FIELD);
  }
  return result;
}

const VALID_CLOSE_BEHAVIORS: readonly SystemCloseBehavior[] = ["hide-to-tray", "quit"];

/** Report the violated layout rule and use the default for refused layouts. */
export function normalizeMainLayout(value: unknown): MainLayoutSnapshot | undefined {
  if (value === undefined) return undefined;
  const parsed = parseMainLayout(value);
  if (parsed.ok) return parsed.layout;
  // Log reasons only; page addresses may contain tokens.
  log.warn(`system.mainLayout refused: ${parsed.reason}; the window starts in the default layout`);
  return undefined;
}

export function isActiveViewKey(value: unknown): boolean {
  return typeof value === "string" && isInlineViewKey(value);
}

export function isCloseBehavior(value: unknown): value is SystemCloseBehavior {
  return typeof value === "string" && (VALID_CLOSE_BEHAVIORS as readonly string[]).includes(value);
}

export const MAX_PROJECT_ROOT_LIST = 200;
export const MAX_PROJECT_LABEL_CHARS = 60;

/** How many recently used projects the project menu remembers. */
const MAX_RECENT_PROJECT_ROOTS = 10;

/** Deduplicate pinned and archived roots by the shared case/slash-insensitive identity. */
export function normalizeProjectRootList(raw: unknown[], limit = MAX_PROJECT_ROOT_LIST): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const key = projectRootKey(trimmed) ?? trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

/** A selection names every project or one absolute root; anything else (a `"*"` sentinel included) is refused. */
export function normalizeProjectSelection(raw: unknown): ProjectSelection | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "all") return Object.keys(raw).length === 1 ? { kind: "all" } : undefined;
  if (raw.kind !== "root" || Object.keys(raw).length !== 2) return undefined;
  const root = typeof raw.root === "string" ? raw.root.trim() : "";
  return isAbsoluteHostPath(root) ? { kind: "root", root } : undefined;
}

/** Most recent first, by root identity, at most ten; only absolute roots. */
export function normalizeRecentProjectRoots(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const absolute = raw.filter((entry): entry is string => typeof entry === "string" && isAbsoluteHostPath(entry.trim()));
  const out = normalizeProjectRootList(absolute, MAX_RECENT_PROJECT_ROOTS);
  const dropped = raw.length - out.length;
  if (dropped > 0) log.warn(`system.recentProjectRoots dropped ${dropped} entr${dropped === 1 ? "y" : "ies"} (not an absolute root, repeated, or over ${MAX_RECENT_PROJECT_ROOTS})`);
  return out;
}

/** By root identity, at most the project-list cap; only absolute roots. */
export function normalizeExpandedProjectRoots(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const absolute = raw.filter((entry): entry is string => typeof entry === "string" && isAbsoluteHostPath(entry.trim()));
  const out = normalizeProjectRootList(absolute, MAX_PROJECT_ROOT_LIST);
  const dropped = raw.length - out.length;
  if (dropped > 0) log.warn(`system.expandedProjectRoots dropped ${dropped} entr${dropped === 1 ? "y" : "ies"} (not an absolute root, repeated, or over ${MAX_PROJECT_ROOT_LIST})`);
  return out;
}

/** Keyed by `projectRootKey`. An entry that is not a place (or names a surface that is not a tab id) is dropped. */
export function normalizeLastViewByProject(raw: unknown): Record<string, ProjectLastView> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, ProjectLastView> = {};
  let count = 0;
  for (const [root, value] of Object.entries(raw)) {
    const key = projectRootKey(root);
    if (!key || !isAbsoluteHostPath(key) || !isRecord(value)) continue;
    const { view, surface } = value;
    if (typeof view !== "string" || !isInlineViewKey(view)) continue;
    if (surface !== undefined && (typeof surface !== "string" || parseTabId(surface) === null)) continue;
    // Two spellings of one root fold to one key; only a new key counts toward the cap.
    if (!(key in out)) {
      if (count >= MAX_PROJECT_ROOT_LIST) continue;
      count += 1;
    }
    out[key] = surface === undefined ? { view } : { view, surface };
  }
  const dropped = Object.keys(raw).length - count;
  if (dropped > 0) log.warn(`system.lastViewByProject dropped ${dropped} entr${dropped === 1 ? "y" : "ies"} (not a place, a repeated root, or over ${MAX_PROJECT_ROOT_LIST})`);
  return out;
}

/** A moment as ISO-8601 UTC; anything that is not a date is refused. */
export function normalizeHomeSeenAt(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

/** Keyed by `projectRootKey`, at most the project-list cap; an entry that is not an absolute root with a date is dropped. */
export function normalizeHomeSeenAtByProject(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [root, value] of Object.entries(raw)) {
    const key = projectRootKey(root);
    const at = normalizeHomeSeenAt(value);
    if (!key || !isAbsoluteHostPath(key) || at === undefined) continue;
    // Two spellings of one root fold to one key, the later moment kept; only a new key counts toward the cap.
    if (!(key in out)) {
      if (count >= MAX_PROJECT_ROOT_LIST) continue;
      count += 1;
    } else if ((out[key] as string) > at) continue;
    out[key] = at;
  }
  const dropped = Object.keys(raw).length - count;
  if (dropped > 0) log.warn(`system.homeSeenAtByProject dropped ${dropped} entr${dropped === 1 ? "y" : "ies"} (not a date, a repeated root, or over ${MAX_PROJECT_ROOT_LIST})`);
  return out;
}

/** Labels rename rows only, never disk folders; key them by shared project-root identity. */
export function normalizeProjectLabels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [root, label] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof label !== "string") continue;
    const key = projectRootKey(root);
    if (!key) continue;
    const trimmed = label.replace(/[\u0000-\u001F\u007F\u2028\u2029]/g, " ").trim();
    // Drop empty labels so clearing a rename has one representation.
    if (!trimmed) continue;
    out[key] = trimmed.slice(0, MAX_PROJECT_LABEL_CHARS);
    count += 1;
    if (count >= MAX_PROJECT_ROOT_LIST) break;
  }
  return out;
}

export const SIDE_PANEL_SPLIT_KEYS = [
  "sidePanelSplitPreviewPercent",
  "sidePanelSplitSubagentPercent",
] as const satisfies readonly (keyof SystemSettings)[];

export function normalizeSystem(input: unknown): SystemSettings {
  if (!isRecord(input)) {
    return { ...DEFAULT_SETTINGS.system };
  }
  const obj = input;
  const result: SystemSettings = { ...DEFAULT_SETTINGS.system };
  for (const key of Object.values(ACCESSIBILITY_SIGNAL_SETTING_KEYS)) {
    acceptField(result, key, obj[key], isAccessibilitySignalMode, "system", STORED_FIELD);
  }
  // The retired `turnCompletionSoundEnabled` switch made the background completion notification audible; the turn-finished
  // signal replaced it. A user who had switched it off keeps silence until they choose a signal mode.
  // Deprecation owner: the accessibility signals contract (`src/shared/accessibility-signals.ts`). Remove this mapping one
  // release after protocol 5 ships: any system-settings patch writes the normalized block, which stores the signal keys and
  // drops the legacy one, so by then every profile that was opened carries `signalTurnFinished`.
  if (obj.signalTurnFinished === undefined && obj.turnCompletionSoundEnabled === false) result.signalTurnFinished = "off";
  acceptField(result, "closeBehavior", obj.closeBehavior, isCloseBehavior, "system", STORED_FIELD);
  const rawLocalApi = obj.localApiServer;
  acceptField(result, "localApiServer", rawLocalApi, isBooleanValue, "system", STORED_FIELD);
  const rawHardwareAcceleration = obj.hardwareAcceleration;
  acceptField(result, "hardwareAcceleration", rawHardwareAcceleration, isBooleanValue, "system", STORED_FIELD);
  const rawCorpCaEnabled = obj.corpCaEnabled;
  acceptField(result, "corpCaEnabled", rawCorpCaEnabled, isBooleanValue, "system", STORED_FIELD);
  const rawCorpCaDebugLog = obj.corpCaDebugLog;
  acceptField(result, "corpCaDebugLog", rawCorpCaDebugLog, isBooleanValue, "system", STORED_FIELD);
  const rawCorpCaCommonName = obj.corpCaCommonName;
  const normalizedCorpCaCommonName = normalizeCorpCaCommonName(rawCorpCaCommonName);
  if (normalizedCorpCaCommonName !== null) {
    result.corpCaCommonName = normalizedCorpCaCommonName;
  } else if (rawCorpCaCommonName !== undefined && rawCorpCaCommonName !== "") {
    // Log rejected shapes rather than contents because shared logs may contain arbitrary profile data.
    log.warn(
      "system.corpCaCommonName invalid (not a usable certificate name), using default",
    );
  }
  const rawLaunchAtStartup = obj.launchAtStartup;
  acceptField(result, "launchAtStartup", rawLaunchAtStartup, isBooleanValue, "system", STORED_FIELD);
  acceptField(result, "idleMemoryNoticeSeen", obj.idleMemoryNoticeSeen, isBooleanValue, "system", STORED_FIELD);
  const rawLaunchMinimized = obj.launchMinimized;
  acceptField(result, "launchMinimized", rawLaunchMinimized, isBooleanValue, "system", STORED_FIELD);
  acceptNormalizedField(
    result,
    "shutdownCleanupTimeoutMs",
    obj.shutdownCleanupTimeoutMs,
    normalizeShutdownCleanupTimeoutMs,
    "system",
    STORED_FIELD,
  );
  acceptNormalizedField(
    result, "sidePanelWidth", obj.sidePanelWidth,
    normalizeSidePanelWidth, "system", STORED_FIELD,
  );
  acceptNormalizedField(
    result, "sidebarWidth", obj.sidebarWidth,
    normalizeSidebarWidth, "system", STORED_FIELD,
  );
  result.sidePanelFileTreeWidth = normalizeFileTreeWidth(obj.sidePanelFileTreeWidth)
    ?? fileTreeWidthFromLegacySplit(obj.sidePanelSplitFilePercent);
  for (const key of SIDE_PANEL_SPLIT_KEYS) {
    acceptNormalizedField(
      result, key, obj[key],
      normalizeSidePanelSplitPercent, "system", STORED_FIELD,
    );
  }
  acceptField(result, "sidebarState", obj.sidebarState, isSidebarState, "system", STORED_FIELD);
  acceptField(result, "activeView", obj.activeView, isActiveViewKey, "system", STORED_FIELD);
  acceptNormalizedField(result, "projectSelection", obj.projectSelection, normalizeProjectSelection, "system", STORED_FIELD);
  acceptNormalizedField(result, "recentProjectRoots", obj.recentProjectRoots, normalizeRecentProjectRoots, "system", STORED_FIELD);
  acceptNormalizedField(result, "lastViewByProject", obj.lastViewByProject, normalizeLastViewByProject, "system", STORED_FIELD);
  acceptNormalizedField(result, "homeSeenAtByProject", obj.homeSeenAtByProject, normalizeHomeSeenAtByProject, "system", STORED_FIELD);
  acceptNormalizedField(result, "homeSeenAtAll", obj.homeSeenAtAll, normalizeHomeSeenAt, "system", STORED_FIELD);
  acceptNormalizedField(result, "expandedProjectRoots", obj.expandedProjectRoots, normalizeExpandedProjectRoots, "system", STORED_FIELD);
  // Avoid acceptNormalizedField here: its rejected-value warning could expose page tokens.
  const storedLayout = normalizeMainLayout(obj.mainLayout);
  if (storedLayout) result.mainLayout = storedLayout;
  const rawSettingsTab = obj.settingsTab;
  if (rawSettingsTab !== undefined) {
    result.settingsTab = normalizeSettingsTab(rawSettingsTab);
  }
  const rawArchivedProjectRoots = obj.archivedProjectRoots;
  if (Array.isArray(rawArchivedProjectRoots)) {
    result.archivedProjectRoots = normalizeProjectRootList(rawArchivedProjectRoots);
  } else if (rawArchivedProjectRoots !== undefined) {
    log.warn(
      `system.archivedProjectRoots invalid (received ${JSON.stringify(rawArchivedProjectRoots)}), using default %s`,
      DEFAULT_SETTINGS.system.archivedProjectRoots,
    );
  }
  if (obj.projectLabels !== undefined) {
    result.projectLabels = normalizeProjectLabels(obj.projectLabels);
  }
  const rawPinnedProjectRoots = obj.pinnedProjectRoots;
  if (Array.isArray(rawPinnedProjectRoots)) {
    result.pinnedProjectRoots = normalizeProjectRootList(rawPinnedProjectRoots);
  } else if (rawPinnedProjectRoots !== undefined) {
    log.warn(
      `system.pinnedProjectRoots invalid (received ${JSON.stringify(rawPinnedProjectRoots)}), using default %s`,
      DEFAULT_SETTINGS.system.pinnedProjectRoots,
    );
  }
  return result;
}

/** Use shared diagnostics bounds so invalid retention values cannot persist. */
export function normalizeDiagnostics(input: unknown): DiagnosticsSettings {
  const base = DEFAULT_SETTINGS.diagnostics;
  if (!isRecord(input)) {
    return { ...base };
  }
  const obj = input;
  const result: DiagnosticsSettings = { ...base };
  if (typeof obj.includeCrashDumps === "boolean") {
    result.includeCrashDumps = obj.includeCrashDumps;
  }
  if (typeof obj.logRetentionDays === "number" && Number.isInteger(obj.logRetentionDays)) {
    result.logRetentionDays = clampLogRetentionDays(obj.logRetentionDays);
  }
  return result;
}

/** Strip proxy URL userinfo because credentials belong only in the secret store; drop oversized values rather than truncate them. */
export function normalizeUpstreamProxy(input: unknown): UpstreamProxySettings {
  const result: UpstreamProxySettings = { ...DEFAULT_UPSTREAM_PROXY };
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  const obj = input as Record<string, unknown>;
  if (typeof obj.mode === "string" && (UPSTREAM_PROXY_MODES as readonly string[]).includes(obj.mode)) {
    result.mode = obj.mode as UpstreamProxyMode;
  }
  if (typeof obj.manualUrl === "string" && obj.manualUrl.length <= 2048) {
    result.manualUrl = obj.manualUrl.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/?#@]*@/iu, "$1");
  }
  if (typeof obj.bypass === "string" && obj.bypass.length <= 8192) result.bypass = obj.bypass;
  if (typeof obj.resolvesNames === "boolean") result.resolvesNames = obj.resolvesNames;
  const before = Object.hasOwn(obj, "widenedFrom") ? obj.widenedFrom : obj.mode;
  if (before === "off" || (before === "manual" && result.manualUrl !== "")) result.widenedFrom = before;
  return result;
}

/** Validate telemetry shapes at both boundaries; request-time endpoint policy owns HTTPS and host authorization. */
export function normalizeTelemetry(input: unknown): TelemetrySettings {
  const result: TelemetrySettings = { ...DEFAULT_SETTINGS.telemetry };
  if (!isRecord(input)) return result;
  for (const key of ["enabled", "crashReportingEnabled", "telemetryPromptAnswered"] as const) {
    acceptField(result, key, input[key], isBooleanValue, "telemetry", STORED_FIELD);
  }
  for (const key of TELEMETRY_TEXT_KEYS) {
    acceptTelemetryText(result, key, input[key], STORED_FIELD);
  }
  if (input.level === undefined) {
    result.level = telemetryLevel({ enabled: result.enabled, crashReportingEnabled: result.crashReportingEnabled });
  } else if (isTelemetryLevel(input.level)) {
    result.level = input.level;
    if (input.crashReportingEnabled !== false || result.level === "off") Object.assign(result, telemetryLevelFlags(result.level));
  } else {
    log.warn("telemetry.level invalid, disabling reporting");
    result.level = "off";
    Object.assign(result, telemetryLevelFlags("off"));
  }
  return result;
}

export const TELEMETRY_TEXT_KEYS = ["endpoint", "crashReportEndpoint"] as const;

/** Clearing an endpoint deletes its key; warnings name the field without exposing address contents. */
export function acceptTelemetryText(
  target: TelemetrySettings,
  key: (typeof TELEMETRY_TEXT_KEYS)[number],
  raw: unknown,
  rejection: FieldRejection,
): void {
  if (raw === undefined) return;
  if (typeof raw !== "string") {
    log.warn(
      `telemetry.${key} ${rejection.reason} (not a string), ${rejection.verb} the stored value`,
    );
    return;
  }
  const trimmed = raw.trim();
  if (trimmed === "") delete target[key];
  else target[key] = trimmed;
}

/** Stored round budgets normalize to the shared inclusive bounds. */
export function normalizeChat(input: unknown): ChatSettings {
  const result: ChatSettings = { ...DEFAULT_SETTINGS.chat };
  if (!isRecord(input)) return result;
  const chat = input;
  if (typeof chat.systemPrompt === "string") result.systemPrompt = chat.systemPrompt;
  if (typeof chat.autoCompact === "boolean") result.autoCompact = chat.autoCompact;
  if (chat.busyEnterMode === "steer" || chat.busyEnterMode === "queue") result.busyEnterMode = chat.busyEnterMode;
  if (isProcessingDisplayLevel(chat.processingDisplayLevel)) {
    result.processingDisplayLevel = chat.processingDisplayLevel;
  }
  if (typeof chat.subAgentMaxRounds === "number" && Number.isFinite(chat.subAgentMaxRounds)) {
    result.subAgentMaxRounds = Math.min(SUBAGENT_MAX_ROUNDS_MAX, Math.max(SUBAGENT_MAX_ROUNDS_MIN, Math.floor(chat.subAgentMaxRounds)));
  }
  // Preserve zero as off; invalid fractional or negative notification intervals also read as off.
  if (
    typeof chat.progressNudgeRounds === "number"
    && Number.isFinite(chat.progressNudgeRounds)
  ) {
    result.progressNudgeRounds = Math.max(0, Math.floor(chat.progressNudgeRounds));
  }
  if (typeof chat.promptCacheExtendedTtl === "boolean") result.promptCacheExtendedTtl = chat.promptCacheExtendedTtl;
  return result;
}

export function normalizeA2ARemote(input: unknown): A2ARemoteSettings {
  const result = structuredClone(DEFAULT_SETTINGS.a2aRemote);
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  const value = input as Record<string, unknown>;
  if (typeof value.routeControlBaseUrl === "string") {
    try {
      const url = new URL(value.routeControlBaseUrl);
      // Require canonical serialized URLs, including root slashes, so route-control byte bindings stay valid.
      if (url.protocol === "https:" && !url.port && !url.username && !url.password && !url.search && !url.hash && !value.routeControlBaseUrl.includes("?") && !value.routeControlBaseUrl.includes("#") && isIP(url.hostname) === 0 && url.hostname !== "localhost" && !url.hostname.endsWith(".localhost")
        && (url.pathname === "/" || url.pathname === "") && url.toString() === value.routeControlBaseUrl) result.routeControlBaseUrl = value.routeControlBaseUrl;
    } catch { /* Invalid input must remain fail-closed empty. */ }
  }
  if (isCanonicalA2APublicHttpsOrigin(value.receiverPublicOrigin)) {
    result.receiverPublicOrigin = value.receiverPublicOrigin;
  }
  for (const field of ["outboundCallerGenerationId", "receiverCallerGenerationId"] as const) {
    if (typeof value[field] === "string" && /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,255}$/.test(value[field])) result[field] = value[field];
  }
  if (typeof value.extensionSpecDigestSha256 === "string" && /^[a-f0-9]{64}$/.test(value.extensionSpecDigestSha256)) result.extensionSpecDigestSha256 = value.extensionSpecDigestSha256;
  if (Number.isSafeInteger(value.receiverMaxKeysPerGeneration) && (value.receiverMaxKeysPerGeneration as number) >= 1 && (value.receiverMaxKeysPerGeneration as number) <= 10_000) result.receiverMaxKeysPerGeneration = value.receiverMaxKeysPerGeneration as number;
  if (Array.isArray(value.targets) && value.targets.length <= 64) {
    const unique = new Set<string>();
    result.targets = value.targets.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const candidate = entry as Record<string, unknown>;
      if (!Number.isSafeInteger(candidate.targetAgentId) || (candidate.targetAgentId as number) <= 0
        || typeof candidate.label !== "string" || candidate.label.trim() !== candidate.label || candidate.label.length < 1 || candidate.label.length > 80
        || typeof candidate.interfaceUrl !== "string"
        || typeof candidate.agentCardDigestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(candidate.agentCardDigestSha256)
        || !Number.isSafeInteger(candidate.trustKeyId) || (candidate.trustKeyId as number) <= 0
        || !Number.isSafeInteger(candidate.credentialBindingId) || (candidate.credentialBindingId as number) <= 0
        || !Number.isSafeInteger(candidate.routePolicyVersion) || (candidate.routePolicyVersion as number) <= 0
        || typeof candidate.routePolicyDigestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(candidate.routePolicyDigestSha256)
        || !Number.isSafeInteger(candidate.intendedCredentialRevisionId) || (candidate.intendedCredentialRevisionId as number) <= 0) return [];
      const replayCredentialRevisionIds = candidate.replayCredentialRevisionIds === undefined
        ? []
        : Array.isArray(candidate.replayCredentialRevisionIds)
          && candidate.replayCredentialRevisionIds.length <= 16
          && candidate.replayCredentialRevisionIds.every((revision) => Number.isSafeInteger(revision) && (revision as number) > 0)
          && new Set(candidate.replayCredentialRevisionIds).size === candidate.replayCredentialRevisionIds.length
          && !candidate.replayCredentialRevisionIds.includes(candidate.intendedCredentialRevisionId)
          ? candidate.replayCredentialRevisionIds as number[]
          : null;
      if (!replayCredentialRevisionIds) return [];
      try {
        const url = new URL(candidate.interfaceUrl);
        if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || isIP(url.hostname) !== 0 || url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.toString() !== candidate.interfaceUrl) return [];
      } catch { return []; }
      const key = String(candidate.targetAgentId);
      if (unique.has(key)) return [];
      unique.add(key);
      return [{
        targetAgentId: candidate.targetAgentId as number,
        label: candidate.label,
        interfaceUrl: candidate.interfaceUrl,
        agentCardDigestSha256: candidate.agentCardDigestSha256,
        trustKeyId: candidate.trustKeyId as number,
        credentialBindingId: candidate.credentialBindingId as number,
        routePolicyVersion: candidate.routePolicyVersion as number,
        routePolicyDigestSha256: candidate.routePolicyDigestSha256,
        intendedCredentialRevisionId: candidate.intendedCredentialRevisionId as number,
        replayCredentialRevisionIds: [...replayCredentialRevisionIds],
      }];
    });
  }
  return result;
}

export const WORKTREE_SEED_FIELDS = ["worktreeIncludeFiles", "worktreeSymlinkFolders"] as const;

export function isWorktreeSeedPatternList(value: unknown): value is string[] {
  return Array.isArray(value) && [...value].every(pattern => typeof pattern === "string");
}

export function normalizeFeatureFlags(input: unknown): FeatureFlags {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const obj = input as Record<string, unknown>;
  const result: FeatureFlags = {};
  for (const key of WORKTREE_SEED_FIELDS) {
    if (!Object.hasOwn(obj, key)) continue;
    const patterns = obj[key];
    result[key] = isWorktreeSeedPatternList(patterns) ? [...patterns] : null;
  }
  if (typeof obj.idlePreferenceRefresh === "boolean") {
    result.idlePreferenceRefresh = obj.idlePreferenceRefresh;
  }
  if (process.platform === "win32" && typeof obj.sessionIndexingWithoutContainment === "boolean") {
    result.sessionIndexingWithoutContainment = obj.sessionIndexingWithoutContainment;
  }
  if (typeof obj.idleMemoryConsolidation === "boolean") {
    result.idleMemoryConsolidation = obj.idleMemoryConsolidation;
  }
  if (typeof obj.memoryRetrievalEmbeddings === "boolean") {
    result.memoryRetrievalEmbeddings = obj.memoryRetrievalEmbeddings;
  }
  if (typeof obj.suggestedRepliesEnabled === "boolean") {
    result.suggestedRepliesEnabled = obj.suggestedRepliesEnabled;
  }
  if (typeof obj.automaticSkillMemory === "boolean") {
    result.automaticSkillMemory = obj.automaticSkillMemory;
  }
  if (typeof obj.subAgentAutonomousWake === "boolean") {
    result.subAgentAutonomousWake = obj.subAgentAutonomousWake;
  }
  if (typeof obj.a2aLoopbackServer === "boolean") {
    result.a2aLoopbackServer = obj.a2aLoopbackServer;
  }
  if (typeof obj.a2aRemoteRouting === "boolean") result.a2aRemoteRouting = obj.a2aRemoteRouting;
  if (typeof obj.a2aRemoteReceiver === "boolean") result.a2aRemoteReceiver = obj.a2aRemoteReceiver;
  // Preserve legacy evidence across unrelated saves until tour-state imports it durably.
  if (typeof obj.onboardingCompleted === "boolean") {
    result.onboardingCompleted = obj.onboardingCompleted;
  }
  if (typeof obj.osToolSandbox === "boolean") {
    result.osToolSandbox = obj.osToolSandbox;
  }
  if (typeof obj.includeEnclosingRepository === "boolean") {
    result.includeEnclosingRepository = obj.includeEnclosingRepository;
  }
  if (typeof obj.pluginWorkerConfinement === "boolean") {
    result.pluginWorkerConfinement = obj.pluginWorkerConfinement;
  }
  if (typeof obj.isolatedCommandLocalPorts === "boolean") {
    result.isolatedCommandLocalPorts = obj.isolatedCommandLocalPorts;
  }
  if (typeof obj.shellEgressAsk === "boolean") {
    result.shellEgressAsk = obj.shellEgressAsk;
  }
  return result;
}

export function sanitizeStoredPluginConfigs(input: unknown): Record<string, PluginConfigRecord> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const out: Record<string, PluginConfigRecord> = {};
  for (const [pluginId, config] of Object.entries(input)) {
    try {
      const safePluginId = sanitizePluginConfigStorageId(pluginId);
      out[safePluginId] = sanitizePluginConfig(config);
    } catch (err) {
      log.warn(
        "dropping invalid stored plugin config: %s",
        (err as Error).message,
      );
    }
  }
  return out;
}

/** Persist only complete SemVer versions, never the resolver's unknown sentinel. */
function isStoredAppVersion(value: unknown): value is string {
  return typeof value === "string" && isSemver(value);
}

/** Validate alert identities exactly as stored; trimming can merge records or invent unmatched successor ids. */
function isStoredPluginId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return sanitizePluginConfigPluginId(value) === value;
  } catch {
    return false;
  }
}

function isStoredConfigKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return sanitizePluginConfigKey(value) === value;
  } catch {
    return false;
  }
}

/** Malformed choices must remain stored as disabled, unseen, lowest-visibility entries; dropping them could reenable declared defaults. */
const FAIL_CLOSED_ALERT_KIND_CHOICE: Readonly<AlertKindChoice> = Object.freeze({
  enabled: false,
  osNotification: false,
  visibility: "silent",
  seenByUser: false,
  repaired: true,
});

function normalizeAlertKindChoice(key: string, input: unknown): AlertKindChoice {
  const obj = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  let choice: AlertKindChoice;
  if (
    typeof obj.enabled === "boolean"
    && typeof obj.osNotification === "boolean"
    && typeof obj.seenByUser === "boolean"
    && isAlertVisibility(obj.visibility)
    // Damaged marks remain fail-closed; treating them as absent could reenable repaired entries.
    && (!Object.hasOwn(obj, "repaired") || obj.repaired === true)
    && (!Object.hasOwn(obj, "escalated") || obj.escalated === true)
  ) {
    choice = {
      enabled: obj.enabled,
      osNotification: obj.osNotification,
      visibility: obj.visibility,
      seenByUser: obj.seenByUser,
    };
    if (obj.repaired === true) choice.repaired = true;
    if (obj.escalated === true) choice.escalated = true;
  } else {
    log.warn("alert kind entry %s is malformed, storing it off and unseen", key);
    choice = { ...FAIL_CLOSED_ALERT_KIND_CHOICE };
  }
  if (isStoredAppVersion(obj.absentSinceAppVersion)) {
    choice.absentSinceAppVersion = obj.absentSinceAppVersion;
  }
  return choice;
}

/** Validate kind keys and fail closed on malformed choices. Prune absent entries only after two stable minor releases; repaired entries never age out. */
export function normalizeAlertSettings(input: unknown, appVersion?: string): AlertSettings {
  const base = DEFAULT_SETTINGS.alerts;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { osNotificationsEnabled: base.osNotificationsEnabled, kinds: {} };
  }
  const obj = input as Record<string, unknown>;
  const result: AlertSettings = {
    osNotificationsEnabled: typeof obj.osNotificationsEnabled === "boolean"
      ? obj.osNotificationsEnabled
      : base.osNotificationsEnabled,
    kinds: {},
  };
  const rawKinds = obj.kinds;
  if (rawKinds && typeof rawKinds === "object" && !Array.isArray(rawKinds)) {
    for (const [key, value] of Object.entries(rawKinds as Record<string, unknown>)) {
      if (!isAlertKindKey(key)) {
        log.warn("dropping alert kind entry with an invalid key: %s", key);
        continue;
      }
      const choice = normalizeAlertKindChoice(key, value);
      if (
        appVersion !== undefined
        && choice.repaired !== true
        && choice.absentSinceAppVersion !== undefined
        && isTwoMinorReleasesBehind(choice.absentSinceAppVersion, appVersion)
      ) {
        log.info("dropping alert kind entry %s: its plugin was removed at %s", key, choice.absentSinceAppVersion);
        continue;
      }
      result.kinds[key] = choice;
    }
  }
  return result;
}

/** Inheritance rules need at least one value; an empty disabled list would enable all former users. */
function normalizeAlertInheritRule(input: unknown): AlertInheritRule | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  if (
    !isStoredConfigKey(obj.key)
    || (obj.listed !== "enabled" && obj.listed !== "disabled")
    || !Array.isArray(obj.values)
    || obj.values.length === 0
    || !obj.values.every((v) => typeof v === "string" && v.length > 0)
  ) {
    return undefined;
  }
  const rule: AlertInheritRule = { key: obj.key, listed: obj.listed, values: [...obj.values] };
  if (obj.masterKey !== undefined) {
    if (!isStoredConfigKey(obj.masterKey)) return undefined;
    rule.masterKey = obj.masterKey;
  }
  return rule;
}

function normalizeRetirementSuccessors(input: unknown): RetirementSuccessors | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  if (!Array.isArray(obj.plugins) || !Array.isArray(obj.hostKinds)) return undefined;
  const plugins: RetirementSuccessorPlugin[] = [];
  for (const entry of obj.plugins) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const e = entry as Record<string, unknown>;
    if (!isStoredPluginId(e.pluginId)) return undefined;
    const pluginId = e.pluginId;
    if (e.anySource !== undefined && e.anySource !== true) return undefined;
    plugins.push(e.anySource === true ? { pluginId, anySource: true } : { pluginId });
  }
  const hostKinds: RetirementHostKindMapping[] = [];
  for (const entry of obj.hostKinds) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const e = entry as Record<string, unknown>;
    if (!isAlertKindKey(e.kind) || !e.kind.startsWith(`${ALERT_HOST_PLUGIN_ID}:`)) return undefined;
    const enabled = normalizeAlertInheritRule(e.enabled);
    if (!enabled) return undefined;
    const mapping: RetirementHostKindMapping = { kind: e.kind, enabled };
    if (e.osNotification !== undefined) {
      const osNotification = normalizeAlertInheritRule(e.osNotification);
      if (!osNotification) return undefined;
      mapping.osNotification = osNotification;
    }
    hostKinds.push(mapping);
  }
  return { plugins, hostKinds };
}

export function normalizeRetiredPluginConfigRecord(input: unknown): RetiredPluginConfigRecord | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") return undefined;
  if (obj.sourceId !== null && (typeof obj.sourceId !== "string" || !SOURCE_ID_RE.test(obj.sourceId))) {
    return undefined;
  }
  if (!isStoredAppVersion(obj.retiredAtAppVersion)) return undefined;
  const successors = normalizeRetirementSuccessors(obj.successors);
  if (!successors) return undefined;
  if (!Array.isArray(obj.consumedBy) || !obj.consumedBy.every(isStoredPluginId)) return undefined;
  const consumedBy: string[] = [...obj.consumedBy];
  let config: PluginConfigRecord;
  try {
    config = sanitizePluginConfig(obj.config);
  } catch {
    return undefined;
  }
  // Sanitization that changes config keys means the record was not host-written.
  if (!isDeepStrictEqual(config, obj.config)) return undefined;
  return {
    config,
    enabled: obj.enabled,
    sourceId: obj.sourceId,
    retiredAtAppVersion: obj.retiredAtAppVersion,
    successors,
    consumedBy,
  };
}

/** Drop malformed retirement records whole; only the alerts service may remove valid records after inheritance. */
export function normalizeRetiredPluginConfigs(input: unknown): Record<string, RetiredPluginConfigRecord> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const out: Record<string, RetiredPluginConfigRecord> = {};
  for (const [pluginId, value] of Object.entries(input)) {
    if (!isStoredPluginId(pluginId)) {
      log.warn("dropping retired plugin config with an invalid id: %s", JSON.stringify(pluginId));
      continue;
    }
    const record = normalizeRetiredPluginConfigRecord(value);
    if (!record) {
      log.warn("dropping malformed retired plugin config: %s", pluginId);
      continue;
    }
    out[pluginId] = record;
  }
  return out;
}
