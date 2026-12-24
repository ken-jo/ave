import { customProviderWire } from "../../shared/custom-provider.js";
import type { SettingsService } from "../../data/settings-store.js";
import type {
  LlmModelListCache,
  LlmModelListEntry,
  LlmModelListPricing,
  LlmModelListRequest,
  LlmModelListResult,
} from "../../shared/llm-model-list.js";
import {
  getLlmVendorSettings,
  isLLMVendor,
  isSelfHostedTrustedNetworkVendor,
  type LLMVendor,
  type LLMVendorSettingsMap,
} from "../../shared/llm-vendor-defaults.js";
import {
  isMarketplaceProviderPresetId,
  marketplaceProviderPresetSecretKey,
  modelDiscoveryPolicyAllowsFetch,
  type MarketplaceInstalledProviderPreset,
  type MarketplaceProviderModelDiscoveryPolicy,
} from "../../shared/marketplace-package-assets.js";
import {
  ensurePublicHttpUrl,
  fetchPublicHttpResponse,
  NetworkGuardError,
} from "../../core/network-guard.js";
import {
  configuredModelProviderLoopbackAccess,
  configuredModelProviderNetworkAccess,
  type ModelProviderNetworkAccess,
} from "./marketplace-provider-fetch.js";
import { secretKeyFor } from "./provider-factory.js";
import { trimmedString } from "../../shared/trimmed-string.js";
import { REASONING_EFFORT_ORDER } from "../../shared/reasoning-effort.js";
import { errorMessageWithCauseCode } from "../../shared/error-message.js";
import { llmModelListCacheKey, MAX_CACHED_LLM_MODEL_IDS } from "../../shared/llm-model-list.js";
import type { LlmRouteCatalogAddress } from "../../shared/context-budget.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger("ave");

const DEFAULT_TIMEOUT_MS = 8_000;
/** For the second question that only adds kinds; the chat list is already in hand. */
const KIND_LIST_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_IDS = 2_000;
const MAX_MODEL_ID_LENGTH = 256;

const STANDARD_MODEL_LIST_BASE_URLS: Partial<Record<LLMVendor, string>> = {
  openai: "https://api.openai.com/v1",
  claude: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

/** A bounded paginated listing remains incomplete when its page cap is reached. */
const MAX_MODEL_LIST_PAGES = 10;
const VENDOR_MODEL_LIST_PAGE_SIZE = 1_000;

function modelListAuthHeaders(vendor: LLMVendor, apiKey: string): Record<string, string> {
  if (!apiKey) return {};
  if (vendor === "claude") return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  if (vendor === "gemini") return { "x-goog-api-key": apiKey };
  return { Authorization: `Bearer ${apiKey}` };
}

function modelListPageUrl(vendor: LLMVendor, endpoint: string, cursor: string | null): string {
  if (vendor !== "claude" && vendor !== "gemini") return endpoint;
  const url = new URL(endpoint);
  if (vendor === "claude") {
    url.searchParams.set("limit", String(VENDOR_MODEL_LIST_PAGE_SIZE));
    if (cursor !== null) url.searchParams.set("after_id", cursor);
  } else {
    url.searchParams.set("pageSize", String(VENDOR_MODEL_LIST_PAGE_SIZE));
    if (cursor !== null) url.searchParams.set("pageToken", cursor);
  }
  return url.toString();
}

/** A continuation without a usable cursor is a malformed listing. */
function modelListNextCursor(vendor: LLMVendor, payload: unknown): string | null {
  if (vendor !== "claude" && vendor !== "gemini") return null;
  const record = payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
  if (vendor === "claude") {
    if (record.has_more !== true) return null;
    if (typeof record.last_id === "string" && record.last_id.trim() !== "") return record.last_id;
    throw new ModelListError("invalid-model-list-response", "model list says has_more without a last_id");
  }
  const token = record.nextPageToken;
  return typeof token === "string" && token.trim() !== "" ? token : null;
}

function modelListPageRows(vendor: LLMVendor, payload: unknown): unknown[] {
  const rows = modelListRows(payload);
  if (vendor === "claude") {
    return rows.filter((row) => {
      const lifecycle = optionalRecord(row)?.lifecycle;
      return lifecycle !== "retired";
    });
  }
  if (vendor !== "gemini") return rows;
  const geminiRows: unknown[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const methods = record.supportedGenerationMethods;
    if (!Array.isArray(methods)) continue;
    const chat = methods.includes("generateContent");
    if (!chat && !methods.includes("embedContent")) continue;
    if (typeof record.name !== "string") continue;
    geminiRows.push({
      ...record,
      id: record.name.replace(/^models\//u, ""),
      context_length: record.inputTokenLimit,
      max_output_tokens: record.outputTokenLimit,
      ...(chat ? {} : { supported_output_modalities: ["embedding"] }),
    });
  }
  return geminiRows;
}

export type LlmModelListFetchOptions = {
  // The caller must supply the host proxy and trust-store transport; this engine module cannot import it.
  fetchImpl: typeof fetch;
  fetchPublicHttpResponseImpl?: typeof fetchPublicHttpResponse;
  timeoutMs?: number;
  maxResponseBytes?: number;
  ensurePublicUrl?: typeof ensurePublicHttpUrl;
};

class ModelListError extends Error {
  constructor(
    readonly code: Exclude<LlmModelListResult, { ok: true }>["error"],
    message: string,
  ) {
    super(message);
    this.name = "ModelListError";
  }
}

type ResolvedModelListBaseUrl = {
  baseUrl: string | null;
  mayUseStoredCredential: boolean;
  isDraftEndpoint: boolean;
};

// Preset endpoints belong to their registry, not the unrelated generic custom-provider block.
function configuredModelListBaseUrl(
  settingsService: SettingsService,
  vendor: LLMVendor,
  credentialScope?: string,
): string | null {
  if (vendor === "openai-compatible" && isMarketplaceProviderPresetId(credentialScope)) {
    const preset = installedProviderPresetForScope(settingsService, credentialScope);
    return preset?.baseUrl.trim() || null;
  }
  return vendorModelListBaseUrl(settingsService.get("llm").vendors, vendor);
}

/** Capture the cache coordinates before discovery can yield to another settings write. */
export function modelListCacheAddress(
  settingsService: SettingsService,
  vendor: LLMVendor,
  request: Pick<LlmModelListRequest, "baseUrl" | "credentialScope">,
): LlmRouteCatalogAddress {
  const credentialScope = vendor === "openai-compatible" ? request.credentialScope?.trim() : undefined;
  const baseUrl = request.baseUrl?.trim() || (credentialScope
    ? configuredModelListBaseUrl(settingsService, vendor, credentialScope)
    : getLlmVendorSettings(settingsService.get("llm").vendors, vendor).baseUrl?.trim());
  return { vendor, ...(baseUrl ? { baseUrl } : {}), ...(credentialScope ? { credentialScope } : {}) };
}

type ModelListVendorBlocks = Readonly<Partial<Record<LLMVendor, { readonly baseUrl?: string }>>>;

// Stored blank baseUrl overrides the vendor default and falls through to the standard catalog address.
function vendorModelListBaseUrl(vendors: ModelListVendorBlocks | undefined, vendor: LLMVendor): string | null {
  const block = getLlmVendorSettings(vendors as LLMVendorSettingsMap | undefined, vendor);
  return block.baseUrl?.trim() || STANDARD_MODEL_LIST_BASE_URLS[vendor] || null;
}

function sameModelListEndpoint(a: string, b: string): boolean {
  try {
    return modelListEndpointFromBaseUrl(a) === modelListEndpointFromBaseUrl(b);
  } catch {
    return false;
  }
}

/** Compare against the same saved endpoint resolution used by dispatch, including blank overrides. */
export function isDefaultModelListEndpoint(
  vendors: ModelListVendorBlocks | undefined,
  vendor: LLMVendor,
  endpoint: string,
): boolean {
  const base = vendorModelListBaseUrl(vendors, vendor);
  return base ? sameModelListEndpoint(endpoint, base) : false;
}

/** Read only cached IDs from a handshake matching the route endpoint. */
export function cachedLiveModelIds(
  llm: {
    readonly vendors?: ModelListVendorBlocks;
    readonly modelListCache?: LlmModelListCache;
  },
  vendor: LLMVendor,
): string[] {
  const ids = new Set<string>();
  for (const entry of Object.values(llm.modelListCache ?? {})) {
    if (entry.vendor !== vendor) continue;
    if (!isDefaultModelListEndpoint(llm.vendors, vendor, entry.endpoint)) continue;
    for (const model of entry.models) ids.add(model);
  }
  return [...ids];
}

function resolveModelListBaseUrl(
  settingsService: SettingsService,
  vendor: LLMVendor,
  requestBaseUrl: unknown,
  credentialScope?: string,
): ResolvedModelListBaseUrl {
  const configuredBaseUrl = configuredModelListBaseUrl(settingsService, vendor, credentialScope);
  if (typeof requestBaseUrl === "string" && requestBaseUrl.trim()) {
    const baseUrl = requestBaseUrl.trim();
    return {
      baseUrl,
      mayUseStoredCredential:
        configuredBaseUrl !== null &&
        sameModelListEndpoint(baseUrl, configuredBaseUrl),
      isDraftEndpoint:
        configuredBaseUrl === null ||
        !sameModelListEndpoint(baseUrl, configuredBaseUrl),
    };
  }

  return {
    baseUrl: configuredBaseUrl,
    mayUseStoredCredential: configuredBaseUrl !== null,
    isDraftEndpoint: false,
  };
}

async function storedCredentialForModelList(
  settingsService: SettingsService,
  vendor: LLMVendor,
  resolved: ResolvedModelListBaseUrl,
  credentialScope?: string,
): Promise<string> {
  if (!resolved.mayUseStoredCredential) return "";
  const requestedPresetId = vendor === "openai-compatible" && isMarketplaceProviderPresetId(credentialScope)
    ? credentialScope
    : undefined;
  if (requestedPresetId) {
    const installedPreset = settingsService
      .get("marketplace")
      .installedProviderPresets ?? [];
    const requestedPreset = installedPreset
      .find((preset) => preset.providerId === requestedPresetId);
    if (requestedPreset) {
      if (!resolved.baseUrl || !sameModelListEndpoint(resolved.baseUrl, requestedPreset.baseUrl)) {
        return "";
      }
      return (await settingsService.getSecret(
        marketplaceProviderPresetSecretKey(requestedPreset.providerId),
      )) ?? "";
    }
    return "";
  }
  const llm = settingsService.get("llm");
  if (
    vendor === "openai-compatible" &&
    llm.provider === "openai-compatible" &&
    llm.marketplaceProviderPresetId
  ) {
    const installedPreset = settingsService
      .get("marketplace")
      .installedProviderPresets ?? [];
    const activePreset = installedPreset
      .find((preset) => preset.providerId === llm.marketplaceProviderPresetId);
    if (activePreset) {
      if (!resolved.baseUrl || !sameModelListEndpoint(resolved.baseUrl, activePreset.baseUrl)) {
        return "";
      }
      return (await settingsService.getSecret(
        marketplaceProviderPresetSecretKey(activePreset.providerId),
      )) ?? "";
    }
  }
  return (await settingsService.getSecret(secretKeyFor(vendor))) ?? "";
}

function installedProviderPresetForScope(
  settingsService: SettingsService,
  providerId: string,
): MarketplaceInstalledProviderPreset | undefined {
  return (settingsService.get("marketplace").installedProviderPresets ?? [])
    .find((preset) => preset.providerId === providerId);
}

function validateModelListCredentialScope(
  settingsService: SettingsService,
  vendor: LLMVendor,
  resolved: ResolvedModelListBaseUrl,
  credentialScope?: string,
): LlmModelListResult | null {
  if (vendor !== "openai-compatible" || !credentialScope) return null;
  if (!isMarketplaceProviderPresetId(credentialScope)) {
    return {
      ok: false,
      error: "provider-not-installed",
      message: "Install this marketplace provider before syncing its models.",
    };
  }
  const installedPreset = installedProviderPresetForScope(settingsService, credentialScope);
  if (!installedPreset) {
    return {
      ok: false,
      error: "provider-not-installed",
      message: "Install this marketplace provider before syncing its models.",
    };
  }
  const llm = settingsService.get("llm");
  if (
    llm.provider !== "openai-compatible" ||
    llm.marketplaceProviderPresetId !== credentialScope
  ) {
    return {
      ok: false,
      error: "provider-not-installed",
      message: "Only the active marketplace provider can sync models with its stored credential.",
    };
  }
  if (!resolved.baseUrl || !sameModelListEndpoint(resolved.baseUrl, installedPreset.baseUrl)) {
    return {
      ok: false,
      error: "invalid-model-list-endpoint",
      message: "Model list endpoint must match the active marketplace provider preset.",
    };
  }
  return null;
}

function isSavedSelfHostedModelListEndpoint(
  settingsService: SettingsService,
  vendor: LLMVendor,
  resolved: ResolvedModelListBaseUrl,
  credentialScope?: string,
): boolean {
  if (
    resolved.isDraftEndpoint ||
    !resolved.baseUrl ||
    !isSelfHostedTrustedNetworkVendor(vendor)
  ) {
    return false;
  }
  if (vendor !== "openai-compatible") return true;
  if (isMarketplaceProviderPresetId(credentialScope)) return false;
  const llm = settingsService.get("llm");
  return !(
    llm.provider === "openai-compatible" &&
    Boolean(llm.marketplaceProviderPresetId)
  );
}

function keylessMarketplaceModelListNetworkAccess(
  settingsService: SettingsService,
  vendor: LLMVendor,
  resolved: ResolvedModelListBaseUrl,
  apiKey: string,
  credentialScope?: string,
): ModelProviderNetworkAccess {
  if (apiKey || vendor !== "openai-compatible" || !resolved.baseUrl) {
    return { allowPrivateNetworks: false, allowLoopback: false, allowCarrierGradeNat: false };
  }
  const llm = settingsService.get("llm");
  const presetId = isMarketplaceProviderPresetId(credentialScope)
    ? credentialScope
    : llm.provider === "openai-compatible"
      ? llm.marketplaceProviderPresetId
      : undefined;
  if (!presetId) return { allowPrivateNetworks: false, allowLoopback: false, allowCarrierGradeNat: false };
  const preset = installedProviderPresetForScope(settingsService, presetId);
  if (
    !preset ||
    preset.requiresApiKey !== false ||
    !sameModelListEndpoint(resolved.baseUrl, preset.baseUrl)
  ) {
    return { allowPrivateNetworks: false, allowLoopback: false, allowCarrierGradeNat: false };
  }
  return configuredModelProviderLoopbackAccess(resolved.baseUrl);
}

export function modelListEndpointFromBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
    url = new URL(`${normalizedBase}/`);
  } catch {
    throw new ModelListError(
      "invalid-model-list-endpoint",
      "baseUrl is not a valid URL",
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ModelListError(
      "invalid-model-list-endpoint",
      "baseUrl must use http or https",
    );
  }
  if (url.username || url.password) {
    throw new ModelListError(
      "invalid-model-list-endpoint",
      "baseUrl must not include embedded credentials",
    );
  }

  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname.endsWith("/models") ? pathname : `${pathname}/models`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function isValidModelId(value: string): boolean {
  const id = value.trim();
  return (
    id.length > 0 &&
    id.length <= MAX_MODEL_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(id)
  );
}

function candidateId(value: unknown): string | null {
  if (typeof value === "string") {
    const id = value.trim();
    return isValidModelId(id) ? id : null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["id", "name", "model"]) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (isValidModelId(id)) return id;
  }
  return null;
}

function modelListRows(payload: unknown): unknown[] {
  const record =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : null;
  const rows = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(record?.models)
      ? record.models
      : Array.isArray(payload)
        ? payload
        : null;

  if (!rows) {
    throw new ModelListError(
      "invalid-model-list-response",
      "model list response must contain data[] or models[]",
    );
  }
  return rows;
}

function optionalNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value >= 0 ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .map(trimmedString)
    .filter((entry): entry is string => Boolean(entry));
  return entries.length > 0 ? [...new Set(entries)] : undefined;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function pricingValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return String(value);
  }
  return trimmedString(value);
}

function pricingFromRecord(value: unknown): LlmModelListPricing | undefined {
  const record = optionalRecord(value);
  if (!record) return undefined;
  const pricing: LlmModelListPricing = {};
  const fields: Array<[keyof LlmModelListPricing, string[]]> = [
    ["prompt", ["prompt", "input"]],
    ["completion", ["completion", "output"]],
    ["request", ["request"]],
    ["image", ["image"]],
    ["webSearch", ["web_search", "webSearch"]],
    ["internalReasoning", ["internal_reasoning", "internalReasoning"]],
    ["inputCacheRead", ["input_cache_read", "inputCacheRead"]],
    ["inputCacheWrite", ["input_cache_write", "inputCacheWrite"]],
  ];
  for (const [target, keys] of fields) {
    for (const key of keys) {
      const value = pricingValue(record[key]);
      if (value !== undefined) {
        pricing[target] = value;
        break;
      }
    }
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function isZeroPrice(value: string | undefined): boolean {
  if (value === undefined) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed === 0;
}

function hasFreePricing(pricing: LlmModelListPricing | undefined): boolean {
  if (!pricing) return false;
  return isZeroPrice(pricing.prompt) && isZeroPrice(pricing.completion);
}

function modelEntryTags(
  id: string,
  record: Record<string, unknown> | undefined,
  pricing: LlmModelListPricing | undefined,
): LlmModelListEntry["tags"] | undefined {
  const lowerId = id.toLocaleLowerCase();
  const provider = trimmedString(record?.provider)?.toLocaleLowerCase()
    ?? trimmedString(record?.owned_by)?.toLocaleLowerCase()
    ?? trimmedString(optionalRecord(record?.top_provider)?.name)?.toLocaleLowerCase()
    ?? "";
  const free = lowerId === "openrouter/free" || lowerId.endsWith(":free") || hasFreePricing(pricing);
  const router = lowerId === "openrouter/auto"
    || lowerId === "openrouter/free"
    || lowerId.startsWith("openrouter/")
    || provider.includes("router")
    || Boolean(record?.route)
    || Boolean(record?.routing);
  const local = lowerId.startsWith("ollama/")
    || lowerId.startsWith("lmstudio/")
    || lowerId.startsWith("lm-studio/")
    || provider.includes("ollama")
    || provider.includes("lm studio");
  const tags: LlmModelListEntry["tags"] = {};
  if (free) tags.free = true;
  if (router) tags.router = true;
  if (local) tags.local = true;
  return Object.keys(tags).length > 0 ? tags : undefined;
}

/** Effort levels an Anthropic Models API row states (`capabilities.effort.<level>.supported`), only where the row also
 * states adaptive thinking, the control they are sent with.
 * https://platform.claude.com/docs/en/api/models/list */
function anthropicReasoningEfforts(record: Record<string, unknown>): string[] | undefined {
  const supported = (value: unknown): boolean => optionalRecord(value)?.supported === true;
  const capabilities = optionalRecord(record.capabilities);
  const effort = optionalRecord(capabilities?.effort);
  const thinkingTypes = optionalRecord(optionalRecord(capabilities?.thinking)?.types);
  if (!effort || !supported(effort) || !supported(thinkingTypes?.adaptive)) return undefined;
  const levels = REASONING_EFFORT_ORDER.filter((level) => supported(effort[level]));
  return levels.length > 0 ? levels : undefined;
}

/** What a row's `reasoning` object states: `mandatory`, or else "none" among its levels. Other levels alone say nothing.
 * https://openrouter.ai/docs/guides/best-practices/reasoning-tokens */
function reasoningCanBeOff(record: Record<string, unknown>): boolean | undefined {
  const reasoning = optionalRecord(record.reasoning);
  if (typeof reasoning?.mandatory === "boolean") return !reasoning.mandatory;
  return optionalStringArray(reasoning?.supported_efforts)?.includes("none") || undefined;
}

function modelEntryFromRow(row: unknown): LlmModelListEntry | null {
  const id = candidateId(row);
  if (!id) return null;
  const record = optionalRecord(row);
  if (!record) return { id };
  const architecture = optionalRecord(record.architecture);
  const topProvider = optionalRecord(record.top_provider);
  const limits = optionalRecord(record.limits);
  const pricing = pricingFromRecord(record.pricing);
  const name = trimmedString(record.display_name) ?? trimmedString(record.displayName) ?? trimmedString(record.name);
  const provider = trimmedString(record.provider) ?? trimmedString(record.publisher);
  const ownedBy = trimmedString(record.owned_by);
  const description = trimmedString(record.description) ?? trimmedString(record.summary);
  // Accept catalog prompt-limit aliases; absent limits defer to the next source.
  const contextLength = optionalNumber(record.context_length)
    ?? optionalNumber(record.contextLength)
    ?? optionalNumber(topProvider?.context_length)
    ?? optionalNumber(limits?.max_input_tokens)
    ?? optionalNumber(record.max_input_tokens)
    ?? optionalNumber(record.max_model_len);
  const maxOutputTokens = optionalNumber(record.max_tokens)
    ?? optionalNumber(record.max_output_tokens)
    ?? optionalNumber(limits?.max_output_tokens);
  const inputModalities = optionalStringArray(architecture?.input_modalities)
    ?? optionalStringArray(record.supported_input_modalities);
  const outputModalities = optionalStringArray(architecture?.output_modalities)
    ?? optionalStringArray(record.supported_output_modalities);
  const remoteHost = typeof record.remote_host === "string" ? record.remote_host.trim() : "";
  const supportedParameters = optionalStringArray(record.supported_parameters);
  const reasoningEfforts = anthropicReasoningEfforts(record);
  const canBeOff = reasoningCanBeOff(record);
  const imageInput = optionalRecord(optionalRecord(record.capabilities)?.image_input)?.supported === true;
  const entry: LlmModelListEntry = {
    id,
    ...(name && name !== id ? { name } : {}),
    ...(provider ? { provider } : {}),
    ...(ownedBy ? { ownedBy } : {}),
    ...(description ? { description } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(remoteHost ? { remoteHost: URL.parse(remoteHost)?.host || remoteHost } : {}),
    ...(supportedParameters ? { supportedParameters } : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(canBeOff !== undefined ? { reasoningCanBeOff: canBeOff } : {}),
    ...(imageInput ? { imageInput } : {}),
    ...(pricing ? { pricing } : {}),
  };
  const tags = modelEntryTags(id, record, pricing);
  if (tags) entry.tags = tags;
  return entry;
}

/** Paginated or cache-truncated listings cannot prove a model retired. */
export function modelListPayloadIsComplete(payload: unknown, modelCount: number): boolean {
  if (modelCount >= MAX_CACHED_LLM_MODEL_IDS) return false;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return true;
  const record = payload as Record<string, unknown>;
  if (record.has_more === true) return false;
  return !["next_page_token", "nextPageToken"].some((key) => {
    const token = record[key];
    return typeof token === "string" ? token.trim() !== "" : token !== undefined && token !== null;
  });
}

export function parseStandardModelListEntries(payload: unknown): LlmModelListEntry[] {
  const entries = modelListEntriesFrom(modelListRows(payload));
  if (entries.length === 0) {
    throw new ModelListError(
      "invalid-model-list-response",
      "model list response did not contain model ids",
    );
  }
  return entries;
}

function modelListEntriesFrom(rows: readonly unknown[]): LlmModelListEntry[] {
  const entries: LlmModelListEntry[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const entry = modelEntryFromRow(row);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
    if (entries.length >= MAX_MODEL_IDS) break;
  }
  return entries;
}

/** The second address of a vendor that states kinds somewhere else than in the list chat uses. */
function kindListUrl(vendor: LLMVendor, endpoint: string): string | null {
  const url = new URL(endpoint);
  if (vendor === "openrouter") {
    // The default answer lists text models only.
    url.searchParams.set("output_modalities", "embeddings,decisions");
    return url.toString();
  }
  const path = vendor === "ollama" ? "/api/tags" : vendor === "lmstudio" ? "/api/v1/models" : null;
  if (path === null || !url.pathname.endsWith("/v1/models")) return null;
  url.pathname = url.pathname.replace(/\/v1\/models$/u, path);
  return url.toString();
}

/** The local servers' own rows in the shape of a standard list. A row that states neither a kind nor a host it passes on to is left out. */
function kindListRows(vendor: LLMVendor, payload: unknown): unknown[] {
  const rows = modelListRows(payload);
  if (vendor === "openrouter") return rows;
  return rows.flatMap((row) => {
    const record = optionalRecord(row);
    const id = vendor === "ollama" ? record?.name : record?.key;
    const stated = vendor === "ollama" ? optionalStringArray(record?.capabilities)
      : typeof record?.type === "string" ? [record.type] : undefined;
    // Both name text generation in their own word; tools, vision and the like are not kinds.
    const outputs = stated?.flatMap((kind) => kind === "completion" || kind === "llm" ? ["text"]
      : kind === "embedding" || kind === "decision" ? [kind] : []);
    const remote = typeof record?.remote_host === "string" && record.remote_host ? { remote_host: record.remote_host } : undefined;
    return outputs?.length || remote ? [{ id, ...(outputs?.length ? { supported_output_modalities: outputs } : {}), ...remote }] : [];
  });
}

/** The chat list's entries with the kinds a vendor states elsewhere, then its models of another kind. */
function withStatedKinds(chat: readonly LlmModelListEntry[], stated: readonly LlmModelListEntry[]): LlmModelListEntry[] {
  const byId = new Map(stated.map((entry) => [entry.id, entry]));
  const listed = new Set(chat.map((entry) => entry.id));
  return [
    ...chat.map((entry) => {
      const own = byId.get(entry.id);
      const outputModalities = entry.outputModalities ?? own?.outputModalities;
      return { ...entry, ...(outputModalities ? { outputModalities } : {}), ...(own?.remoteHost ? { remoteHost: own.remoteHost } : {}) };
    }),
    ...stated.filter((entry) => !listed.has(entry.id) && entry.outputModalities !== undefined && !entry.outputModalities.includes("text")),
  ];
}

export function parseStandardModelListResponse(payload: unknown): string[] {
  const ids = parseStandardModelListEntries(payload).map((entry) => entry.id);
  return ids;
}

export async function readResponseTextLimited(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new ModelListError(
        "model-list-response-too-large",
        "model list response is too large",
      );
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new ModelListError(
        "model-list-response-too-large",
        "model list response is too large",
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ModelListError(
          "model-list-response-too-large",
          "model list response is too large",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export async function listLlmModelsFromSettings(
  settingsService: SettingsService,
  request: LlmModelListRequest,
  options: LlmModelListFetchOptions,
): Promise<LlmModelListResult> {
  if (!isLLMVendor(request.vendor)) {
    return {
      ok: false,
      error: "invalid-provider",
      message: "Unknown LLM provider.",
    };
  }
  if (!modelDiscoveryPolicyAllowsFetch(request.modelDiscoveryPolicy)) {
    return {
      ok: false,
      error: "model-list-not-supported",
      message: "This provider uses a static or manually configured model list.",
    };
  }
  const resolved = resolveModelListBaseUrl(
    settingsService,
    request.vendor,
    request.baseUrl,
    request.credentialScope,
  );
  // Report credential-scope refusal before unresolved endpoint errors so the actual boundary is clear.
  const credentialScopeError = validateModelListCredentialScope(
    settingsService,
    request.vendor,
    resolved,
    request.credentialScope,
  );
  if (credentialScopeError) return credentialScopeError;
  if (!resolved.baseUrl) {
    return {
      ok: false,
      error: "model-list-not-supported",
      message: "This provider does not expose a standard model list endpoint.",
    };
  }

  let endpoint: string;
  try {
    endpoint = modelListEndpointFromBaseUrl(resolved.baseUrl);
  } catch (err) {
    if (err instanceof ModelListError) {
      return { ok: false, error: err.code, message: err.message };
    }
    throw err;
  }

  const apiKey = await storedCredentialForModelList(
    settingsService,
    request.vendor,
    resolved,
    request.credentialScope,
  );
  // Private and credentialed HTTP trust applies only to saved self-hosted routes, never drafts or presets.
  const isSavedSelfHostedEndpoint = isSavedSelfHostedModelListEndpoint(
    settingsService,
    request.vendor,
    resolved,
    request.credentialScope,
  );
  const networkAccess = isSavedSelfHostedEndpoint && resolved.baseUrl
    ? configuredModelProviderNetworkAccess(resolved.baseUrl)
    : keylessMarketplaceModelListNetworkAccess(
      settingsService,
      request.vendor,
      resolved,
      apiKey,
      request.credentialScope,
    );
  if (apiKey && endpoint.startsWith("http:") && !isSavedSelfHostedEndpoint) {
    return {
      ok: false,
      error: "invalid-model-list-endpoint",
      endpoint,
      message: "Credentialed model list endpoints must use https.",
    };
  }
  const wire = request.vendor === "openai-compatible" && !request.credentialScope
    ? customProviderWire(request.wire ?? (resolved.isDraftEndpoint
      ? undefined
      : getLlmVendorSettings(settingsService.get("llm").vendors, "openai-compatible").wire))
    : undefined;
  const listingVendor = wire === "anthropic-messages" ? "claude"
    : wire === "google-gemini" ? "gemini" : request.vendor;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...modelListAuthHeaders(listingVendor, apiKey),
  };

  let requestEndpoint = endpoint;
  try {
    // DNS-validate configured endpoints; the request wrapper must also guard redirects.
    requestEndpoint = (await (options.ensurePublicUrl ?? ensurePublicHttpUrl)(
      endpoint,
      {
        ...networkAccess,
      },
    )).toString();
    const get = async (url: string, timeoutMs: number) => await (
      options.fetchPublicHttpResponseImpl ?? fetchPublicHttpResponse
    )(url, {
      method: "GET",
      headers,
      fetchImpl: options.fetchImpl,
      maxRedirects: 0,
      timeoutMs,
      ...networkAccess,
    });
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    /** Empty when the vendor has no second list or it did not answer: the kinds stay unknown and the chat list stands. */
    const statedKindEntries = async (): Promise<LlmModelListEntry[]> => {
      const url = kindListUrl(listingVendor, requestEndpoint);
      if (url === null) return [];
      try {
        const response = await get(url, KIND_LIST_TIMEOUT_MS);
        if (!response.ok) return [];
        const payload = JSON.parse(await readResponseTextLimited(response, maxResponseBytes)) as unknown;
        return modelListEntriesFrom(kindListRows(listingVendor, payload));
      } catch (error) {
        log.info(`model list: ${listingVendor} did not state model kinds (${errorMessageWithCauseCode(error)})`);
        return [];
      }
    };
    const rows: unknown[] = [];
    let cursor: string | null = null;
    let lastPayload: unknown;
    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
      const pageUrl = modelListPageUrl(listingVendor, requestEndpoint, cursor);
      const response = await get(pageUrl, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      if (!response.ok) {
        return {
          ok: false,
          error: "model-list-fetch-failed",
          endpoint: requestEndpoint,
          status: response.status,
          message: `Model list request failed with HTTP ${response.status}.`,
        };
      }

      const text = await readResponseTextLimited(
        response,
        maxResponseBytes,
      );
      try {
        lastPayload = JSON.parse(text) as unknown;
      } catch {
        throw new ModelListError(
          "invalid-model-list-response",
          "model list response must be valid JSON",
        );
      }
      rows.push(...modelListPageRows(listingVendor, lastPayload));
      cursor = modelListNextCursor(listingVendor, lastPayload);
      if (cursor === null || rows.length >= MAX_MODEL_IDS) break;
    }
    const listedEntries = parseStandardModelListEntries({ data: rows });
    // This list names its embedding models beside the chat ones; they are not chat choices.
    const chatEntries = listingVendor === "gemini"
      ? listedEntries.filter((entry) => !entry.outputModalities?.includes("embedding")) : listedEntries;
    if (chatEntries.length === 0) throw new ModelListError("invalid-model-list-response", "model list response did not contain model ids");
    // Page or ID caps leave a listing incomplete and cannot prove retirement.
    const complete = cursor === null && modelListPayloadIsComplete(lastPayload, chatEntries.length);
    const modelEntries = withStatedKinds(chatEntries, listingVendor === "gemini" ? listedEntries : await statedKindEntries());
    return {
      ok: true,
      vendor: request.vendor,
      endpoint: requestEndpoint,
      models: chatEntries.map((entry) => entry.id),
      modelEntries,
      ...(complete ? { complete: true as const } : {}),
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof ModelListError) {
      return { ok: false, error: err.code, endpoint, message: err.message };
    }
    if (err instanceof NetworkGuardError) {
      return {
        ok: false,
        error: "invalid-model-list-endpoint",
        endpoint,
        message: err.message,
      };
    }
    return {
      ok: false,
      error: "model-list-fetch-failed",
      endpoint: requestEndpoint,
      message:
        err instanceof Error && err.name === "AbortError"
          ? "Model list request timed out."
          : errorMessageWithCauseCode(err),
    };
  }
}

// Cache reported capacity for six hours to limit probes while noticing same-day redeploys.
export const MODEL_LIST_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;

const modelListProbeAttempted = new Set<string>();

export function resetModelListProbeStateForTesting(): void {
  modelListProbeAttempted.clear();
}

function modelListEntryIsFresh(
  entry: { fetchedAt?: string } | undefined,
  now: number,
): boolean {
  if (!entry?.fetchedAt) return false;
  const fetchedAt = Date.parse(entry.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return false;
  return now - fetchedAt < MODEL_LIST_REFRESH_TTL_MS;
}

/** Persist one host discovery under the route it actually queried. */
export async function persistRouteModelList(
  settingsService: SettingsService,
  address: LlmRouteCatalogAddress,
  result: Extract<LlmModelListResult, { ok: true }>,
  options?: Parameters<SettingsService["patch"]>[1],
): Promise<"saved" | "route-mismatch" | "empty" | "superseded"> {
  const { vendor, baseUrl, credentialScope } = address;
  const expectedBaseUrl = baseUrl || STANDARD_MODEL_LIST_BASE_URLS[vendor];
  if (!expectedBaseUrl || result.vendor !== vendor || !sameModelListEndpoint(result.endpoint, expectedBaseUrl)) return "route-mismatch";
  if (!result.models.length) return "empty";
  const key = llmModelListCacheKey(vendor, baseUrl, credentialScope);
  // Merge at write time so another route's discovery is never replaced by a stale snapshot.
  const { [key]: previous, ...otherEntries } = settingsService.get("llm").modelListCache ?? {};
  if (previous && Date.parse(previous.fetchedAt) > Date.parse(result.fetchedAt)) return "superseded";
  await settingsService.patch({
    llm: {
      modelListCache: {
        [key]: {
          vendor,
          ...(baseUrl ? { baseUrl } : {}),
          ...(credentialScope ? { credentialScope } : {}),
          endpoint: result.endpoint,
          models: result.models,
          ...(result.modelEntries ? { modelEntries: result.modelEntries } : {}),
          ...(result.complete ? { complete: true } : {}),
          fetchedAt: result.fetchedAt,
        },
        ...otherEntries,
      },
    },
  }, options);
  return "saved";
}

/** Refresh capacity from the active endpoint without requiring a settings window.
 * Unreachable endpoints retain existing knowledge and never throw from this probe. */
export async function refreshRouteModelList(params: {
  settingsService: SettingsService;
  fetchOptions: LlmModelListFetchOptions;
  address: LlmRouteCatalogAddress;
  modelDiscoveryPolicy?: MarketplaceProviderModelDiscoveryPolicy;
  /** The saved list lacks facts the caller needs, whatever its age. Still one request per route and launch. */
  evenIfFresh?: boolean;
  now?: number;
}): Promise<boolean> {
  const { settingsService, fetchOptions, address } = params;
  // Project/location selects this endpoint; the standard reader would resolve an unrelated baseUrl.
  if (address.vendor === "vertex-ai") return false;
  const now = params.now ?? Date.now();
  // Static and manual presets forbid probing; check before consuming the route probe slot.
  if (!modelDiscoveryPolicyAllowsFetch(params.modelDiscoveryPolicy)) return false;
  const key = llmModelListCacheKey(address.vendor, address.baseUrl, address.credentialScope);
  if (modelListProbeAttempted.has(key)) return false;
  if (!params.evenIfFresh && modelListEntryIsFresh(settingsService.get("llm").modelListCache?.[key], now)) return false;
  modelListProbeAttempted.add(key);
  log.info(
    `model list: asking ${address.vendor} what it serves — no usable catalogue entry for this route`,
  );
  const result = await listLlmModelsFromSettings(
    settingsService,
    {
      vendor: address.vendor,
      ...(address.baseUrl ? { baseUrl: address.baseUrl } : {}),
      ...(address.credentialScope ? { credentialScope: address.credentialScope } : {}),
      ...(params.modelDiscoveryPolicy ? { modelDiscoveryPolicy: params.modelDiscoveryPolicy } : {}),
    },
    fetchOptions,
  );
  if (!result.ok) {
    log.info(`model list: ${address.vendor} did not answer (${result.error})`);
    return false;
  }
  return (await persistRouteModelList(settingsService, address, result, { notifyLlmListeners: true })) === "saved";
}
