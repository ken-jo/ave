import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { isRetiredLlmModelMarker, isLLMVendor, llmRouteModel } from "../../../shared/llm-vendor-defaults.js";
import { llmModelListCacheKey, type LlmModelListRequest, type LlmModelListResult } from "../../../shared/llm-model-list.js";
import { marketplaceProviderPresetIdFromSecretId, marketplaceProviderPresetSecretId } from "../../../shared/marketplace-package-assets.js";
import { isSubscriptionRuntimeId, subscriptionRuntimeDescriptor } from "../../../shared/subscription-runtime.js";
import { getApi } from "../api-client.js";
import { errorMessage } from "../../../shared/error-message.js";
import { useSettingsEditor } from "../context/SettingsEditorContext.js";
import { formatIpcError } from "../format-ipc-error.js";
import { useSubscriptionProviders } from "../tabs/SubscriptionProvidersController.js";
import { ERROR_MESSAGE_KEYS } from "../tabs/SubscriptionProvidersSection.js";
import { isIpcErrorResult, type AppSettings } from "../types.js";
import {
  API_PROVIDER_PREFIX,
  apiModelListBaseUrl,
  apiModelOptions,
  apiProviderId,
  apiRouteLabel,
  apiRowModelListRequest,
  apiRowRequiresApiKey,
  configuredApiRoutes,
  credentialCandidateKeyFor,
  credentialPresenceCacheKey,
  modelListStatesFromCache,
  modelProviderTabs,
  parseUnifiedValue,
  rememberedSubscriptionModels,
  subscriptionModelOptions,
  toggledModelPins,
  unifiedValue,
  type ApiModelCatalog,
  type ModelListState,
  type UnifiedModelOption,
} from "../utils/model-options.js";

const NO_PINS: readonly string[] = [];

/** Counts the picks of every pane in this window, so an older one can tell it was overtaken. */
let latestPick = 0;

/** List requests still running, by route, so a picker opened again or in another pane joins one instead of repeating it. */
const runningListRequests = new Map<string, Promise<ModelListState>>();

function listStateFrom(result: LlmModelListResult): ModelListState {
  if (!result.ok) return { status: "error", error: result.message ?? result.error };
  return {
    status: "ready",
    options: result.models,
    ...(result.modelEntries ? { entries: result.modelEntries } : {}),
    endpoint: result.endpoint,
    fetchedAt: result.fetchedAt,
    source: "network",
  };
}

function askForModelList(api: ReturnType<typeof getApi>, key: string, request: LlmModelListRequest): Promise<ModelListState> {
  const running = runningListRequests.get(key);
  if (running) return running;
  const asked = api.listLlmModels(request)
    .then(listStateFrom, (error: unknown): ModelListState => ({ status: "error", error: errorMessage(error) }))
    .finally(() => { runningListRequests.delete(key); });
  runningListRequests.set(key, asked);
  return asked;
}

/** Tells a row that main saved a provider's list, so it can read again which models it may save. */
export function useSavedModelListsChange(settings: AppSettings | null | undefined, onChange: () => void): void {
  const revision = settings
    ? JSON.stringify(Object.entries(settings.llm.modelListCache ?? {}).map(([key, { fetchedAt }]) => [key, fetchedAt]).sort())
    : null;
  const seen = useRef(revision);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    const previous = seen.current;
    seen.current = revision;
    if (previous !== null && revision !== null && previous !== revision) latest.current();
  }, [revision]);
}

/** Null when the change was saved, else the reason to show. */
function useGuardedSave() {
  const { t } = useTranslation();
  const api = useMemo(() => getApi(), []);
  const save = async (
    patch: Parameters<typeof api.updateSettings>[0],
    onSaved?: (saved: AppSettings) => void,
  ): Promise<string | null> => {
    const saved = await api.updateSettings(patch);
    if (isIpcErrorResult(saved)) return formatIpcError(saved.error, undefined);
    onSaved?.(saved);
    return null;
  };
  const guarded = async (change: () => Promise<string | null>): Promise<string | null> => {
    try {
      return await change();
    } catch {
      return t("modelPicker.saveFailed");
    }
  };
  return { api, save, guarded };
}

/** Every provider that is set up and its models, from what settings already hold; connection answers refine it as they arrive.
 * Mounted once per opening of the picker, which asks each provider without a saved list for one.
 * `otherKinds` adds the models the same providers list for other jobs than chat. */
export function useModelCatalog(settings: AppSettings, { otherKinds = false }: { otherKinds?: boolean } = {}) {
  const { t } = useTranslation();
  const { api, save, guarded } = useGuardedSave();
  const subscription = useSubscriptionProviders(api);
  const { llm, activeChatModel } = settings;
  const installedPresets = settings.marketplace?.installedProviderPresets;
  const presets = useMemo(() => new Map((installedPresets ?? []).map((preset) => [preset.providerId, preset])), [installedPresets]);

  const cache = useSettingsEditor()?.cache;
  const [credentialedIds, setCredentialedIds] = useState<ReadonlySet<string> | null>(null);
  const candidateKey = useMemo(() => credentialCandidateKeyFor(installedPresets ?? []), [installedPresets]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settings` changes with every broadcast, and saving or removing a key sends one.
  useEffect(() => {
    let cancelled = false;
    const read = async (): Promise<ReadonlySet<string>> => {
      const ids = await Promise.all(candidateKey.split("\n").map(async (id) => await api.hasApiKey(id) ? id : null));
      return new Set(ids.filter((id) => id !== null));
    };
    // One answer for the whole settings view; its cache starts over with every settings change.
    void (cache ? cache.load(credentialPresenceCacheKey(candidateKey), read) : read()).then((ids) => {
      if (!cancelled) setCredentialedIds(ids);
    }).catch(() => { /* Unknown stays unknown: nothing is called unconnected on a failed read. */ });
    return () => { cancelled = true; };
  }, [api, cache, candidateKey, settings]);

  // The clicked change shows at once, until settings answer with a list of their own.
  const [pendingPins, setPendingPins] = useState<{ saved: readonly string[]; next: readonly string[] } | null>(null);
  const savedPins = llm.pinnedModels ?? NO_PINS;
  const pinned = pendingPins?.saved === savedPins ? pendingPins.next : savedPins;

  const presetId = llm.provider === "openai-compatible" ? llm.marketplaceProviderPresetId ?? "" : "";
  const activeRowId = presetId ? marketplaceProviderPresetSecretId(presetId) : llm.provider;
  const [askedLists, setAskedLists] = useState<Record<string, ModelListState>>({});
  const askedKeys = useRef(new Set<string>());
  const catalog = useMemo<ApiModelCatalog>(() => {
    const block = llm.vendors[llm.provider];
    const savedModel = block ? llmRouteModel(block, presetId || undefined) ?? "" : "";
    const marker = isRetiredLlmModelMarker(llm.retiredProvider) ? llm.retiredProvider : null;
    return {
      vendors: llm.vendors,
      presets,
      // A saved list outranks what this opening was told.
      modelLists: { ...askedLists, ...modelListStatesFromCache(llm.modelListCache, installedPresets ?? []) },
      modelListCache: llm.modelListCache ?? {},
      credentialedIds,
      activeRowId,
      activeModel: marker?.model === savedModel ? "" : savedModel,
    };
  }, [activeRowId, askedLists, credentialedIds, installedPresets, llm, presetId, presets]);
  const rows = useMemo(() => {
    const active = { apiVendorId: llm.provider, ...(presetId ? { presetId } : {}) };
    const activeSetUp = activeChatModel.kind === "api"
      || (credentialedIds !== null && (!apiRowRequiresApiKey(catalog, active) || credentialedIds.has(activeRowId)));
    const baseUrl = apiModelListBaseUrl(catalog.vendors, llm.provider, presetId ? presets.get(presetId) : undefined);
    return configuredApiRoutes(catalog, activeSetUp ? {
      vendorId: llm.provider,
      ...(presetId ? { presetId } : {}),
      modelListKey: llmModelListCacheKey(llm.provider, baseUrl, presetId),
    } : null).map((route) => ({
      label: apiRouteLabel(presets, route),
      apiVendorId: route.vendorId,
      ...(route.presetId ? { presetId: route.presetId } : {}),
      modelListKey: route.modelListKey,
    }));
  }, [activeChatModel.kind, activeRowId, catalog, credentialedIds, llm.provider, presetId, presets]);

  /** The lists nobody saved yet, with how to ask for each. */
  const unsaved = useMemo(() => rows.flatMap((row) => {
    if (llm.modelListCache?.[row.modelListKey]?.models.length) return [];
    // A gateway that chat is not on is not listed; see `isUnlistedGateway`.
    if (row.presetId && row.presetId !== presetId) return [];
    const request = apiRowModelListRequest(catalog, row);
    return request ? [{ key: row.modelListKey, request, providerId: apiProviderId(row.presetId ? marketplaceProviderPresetSecretId(row.presetId) : row.apiVendorId) }] : [];
  }), [catalog, llm.modelListCache, presetId, rows]);
  useEffect(() => {
    for (const { key, request } of unsaved) {
      if (askedKeys.current.has(key)) continue;
      askedKeys.current.add(key);
      setAskedLists((lists) => ({ ...lists, [key]: { status: "loading" } }));
      void askForModelList(api, key, request).then((state) => { setAskedLists((lists) => ({ ...lists, [key]: state })); });
    }
  }, [api, unsaved]);

  /** Main lists a gateway only while chat is on it, so what another one offers is unknown until it was listed once. */
  const isUnlistedGateway = useCallback((providerId: string) => {
    const gateway = marketplaceProviderPresetIdFromSecretId(providerId.slice(API_PROVIDER_PREFIX.length));
    const preset = gateway === undefined || gateway === presetId ? undefined : presets.get(gateway);
    return preset !== undefined
      && !llm.modelListCache?.[llmModelListCacheKey("openai-compatible", apiModelListBaseUrl(llm.vendors, "openai-compatible", preset), gateway)]?.models.length;
  }, [llm.modelListCache, llm.vendors, presetId, presets]);

  /** Whether a model that is not in `options` can be called missing yet. */
  const listOf = useCallback((providerId: string): "waiting" | "failed" | "known" => {
    if (isSubscriptionRuntimeId(providerId)) {
      const status = subscription.providers.find(({ descriptor }) => descriptor.id === providerId)?.status;
      if (!status) return "waiting";
      if (status.errorCode) return "failed";
      return status.connection === "connected" && subscriptionRuntimeDescriptor(providerId).supportsModelSelection && !status.models?.length ? "waiting" : "known";
    }
    if (credentialedIds === null) return "waiting";
    if (isUnlistedGateway(providerId)) return "failed";
    const list = unsaved.find((entry) => entry.providerId === providerId);
    if (!list) return "known";
    const { status = "loading" } = askedLists[list.key] ?? {};
    return status === "loading" ? "waiting" : status === "error" ? "failed" : "known";
  }, [askedLists, credentialedIds, isUnlistedGateway, subscription.providers, unsaved]);

  const runtime = llm.activeChatRuntime?.kind === "subscription" ? llm.activeChatRuntime : null;
  const remembered = useMemo(() => rememberedSubscriptionModels(pinned, runtime), [pinned, runtime]);
  const options = useMemo<UnifiedModelOption[]>(() => [
    ...apiModelOptions(catalog, rows, { otherKinds, t }),
    ...subscriptionModelOptions(subscription.providers, { remembered, t }),
  ], [catalog, otherKinds, remembered, rows, subscription.providers, t]);
  const tabs = useMemo(
    () => modelProviderTabs(catalog, rows, subscription.providers, { remembered, t }),
    [catalog, remembered, rows, subscription.providers, t],
  );
  const value = activeChatModel.kind === "subscription"
    ? unifiedValue(activeChatModel.provider, activeChatModel.model ?? "")
    : activeChatModel.kind === "api" ? unifiedValue(apiProviderId(activeRowId), activeChatModel.model) : "";

  const togglePin = async (option: UnifiedModelOption): Promise<string | null> => {
    const next = [...toggledModelPins(pinned, option, options)];
    setPendingPins({ saved: savedPins, next });
    const refused = await guarded(() => save({ llm: { pinnedModels: next } }));
    if (refused !== null) setPendingPins(null);
    return refused;
  };

  return { options, tabs, value, pinned, togglePin, listOf };
}

/** The composer's catalogue: `pick` makes a model the one in Settings, for the first model a person ever picks. */
export function useChatModelCatalog(settings: AppSettings) {
  const { t } = useTranslation();
  const { api, save, guarded } = useGuardedSave();
  const catalog = useModelCatalog(settings);
  const { llm } = settings;

  const pick = (picked: string) => guarded(async () => {
    const parsed = parseUnifiedValue(picked);
    if (!parsed) return null;
    const turn = ++latestPick;
    if (isSubscriptionRuntimeId(parsed.providerId)) {
      const result = await api.subscriptionUseForChat(parsed.providerId, parsed.modelId || undefined);
      return result.ok || result.superseded ? null : t(ERROR_MESSAGE_KEYS[result.error]);
    }
    const rowId = parsed.providerId.slice(API_PROVIDER_PREFIX.length);
    const pickedPreset = marketplaceProviderPresetIdFromSecretId(rowId);
    const vendor = pickedPreset ? "openai-compatible" : rowId;
    if (!isLLMVendor(vendor)) return null;
    // What main holds after the patch; this window may not have heard of a subscription applied just before it.
    let leavesSubscription = false;
    const refused = await save({
      llm: {
        provider: vendor,
        ...(pickedPreset || (vendor === "openai-compatible" && llm.marketplaceProviderPresetId)
          ? { marketplaceProviderPresetId: pickedPreset ?? "" } : {}),
        vendors: { [vendor]: pickedPreset ? { presetModels: { [pickedPreset]: parsed.modelId } } : { model: parsed.modelId } },
      },
    }, (saved) => {
      const active = saved.llm?.activeChatRuntime;
      if (active) leavesSubscription = active.kind === "subscription";
    });
    if (refused !== null || !leavesSubscription || turn !== latestPick) return refused;
    // Leaving a subscription has its own request; the settings patch refuses a runtime change.
    const switched = await api.subscriptionUseApiForChat();
    return switched.ok ? null : t(ERROR_MESSAGE_KEYS[switched.error]);
  });

  return { ...catalog, pick };
}
