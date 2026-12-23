import type { ActiveChatModel } from "../../../shared/active-chat-model.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getVendorOption } from "../constants.js";
import { llmRouteModel } from "../../../shared/llm-vendor-defaults.js";
import { isIpcErrorResult, type AppSettings, type AveApi } from "../types.js";
import {
  canUseLlmVendorWithoutApiKey,
  DEFAULT_LLM_VENDOR,
  getLlmVendorSettings,
  narrowLlmVendor,
  isLLMVendor,
  isLlmRouteRetirement,
  isRetiredLlmModelMarker,
  type LLMVendor,
  type LlmRouteRetirement,
} from "../../../shared/llm-vendor-defaults.js";
import {
  DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
  isSubscriptionRuntimeId,
  isSubscriptionRuntimeProvableOnUse,
  subscriptionRuntimeDescriptor,
  type SubscriptionChatRuntimeSelection,
  type SubscriptionRuntimeCapabilities,
  type SubscriptionRuntimeId,
} from "../../../shared/subscription-runtime.js";
import { selectSubscriptionRuntimeUiPolicy, type SubscriptionRuntimeUiPolicy } from "../utils/subscription-runtime-ui-policy.js";
import {
  resolveContextWindowForRoute,
  resolveRouteModelRetirement,
  resolveSubscriptionImageTokenRoute,
  type ResolvedOutputTokenLimit,
  type RouteInputModalities,
} from "../../../shared/context-budget.js";
import { modelDeprecationForRoute, modelDeprecationKey, type ModelDeprecation } from "../../../shared/model-deprecation.js";
import type { ModelPricingRoute } from "../../../shared/model-pricing.js";
import type { ImageTokenRoute } from "../../../shared/multimodal-token-estimate.js";
import { syncPricingOverrides } from "./use-pricing-overrides.js";
import { DEFAULT_LLM_OUTPUT_TOKEN_LIMIT } from "../../../shared/model-host-policy.js";
import {
  DEFAULT_PROCESSING_DISPLAY_LEVEL,
  type ProcessingDisplayLevel,
} from "../../../shared/processing-display-level.js";

function canUseSettingsWithoutApiKey(
  settings: Awaited<ReturnType<AveApi["getSettings"]>>,
  provider: LLMVendor,
): boolean {
  const block = getLlmVendorSettings(settings.llm.vendors, provider);
  if (provider === "openai-compatible" && settings.llm.marketplaceProviderPresetId) {
    const preset = settings.marketplace?.installedProviderPresets?.find(
      (entry) => entry.providerId === settings.llm.marketplaceProviderPresetId,
    );
    const baseUrl = block.baseUrl?.trim() || preset?.baseUrl?.trim();
    return Boolean(
      preset &&
      preset.requiresApiKey === false &&
      baseUrl,
    );
  }
  return canUseLlmVendorWithoutApiKey(provider, block);
}

/** Settings arrive over IPC, so narrow the selected runtime before it can influence renderer readiness or attachment egress
 * policy. */
function activeSubscriptionRuntimeFromSettings(
  settings: Awaited<ReturnType<AveApi["getSettings"]>>,
): SubscriptionChatRuntimeSelection | null {
  const activeRuntime = settings.llm.activeChatRuntime;
  if (activeRuntime?.kind !== "subscription" || !isSubscriptionRuntimeId(activeRuntime.provider)) {
    return null;
  }
  const model = typeof activeRuntime.model === "string" ? activeRuntime.model.trim() : "";
  return model.length > 0
    ? { kind: "subscription", provider: activeRuntime.provider, model }
    : { kind: "subscription", provider: activeRuntime.provider };
}

function sameSubscriptionRuntime(
  left: SubscriptionChatRuntimeSelection | null,
  right: SubscriptionChatRuntimeSelection | null,
): boolean {
  return left?.provider === right?.provider
    && left?.model === right?.model;
}

/** LLM settings cache hook. Centralises the chat-input-bar's read-through cache of LLM provider/model/ thinking state.
 * Settings broadcasts are authoritative so provider changes and marketplace installs take effect without a restart. */
export interface UseSettingsResult {
  /** Cached provider — narrowed to the LLMVendor union. */
  llmVendor: LLMVendor;
  /** Cached model id. */
  llmModel: string;
  /**
   * The active route's context window, resolved once from the settings
   * snapshot through `resolveContextWindowForRoute` — the same number the
   * engine budgets compaction against. The context-fill ring divides by it
   * rather than resolving it a second time.
   */
  llmContextWindow: number;
  /** The active route's output limit — requested, the model's ceiling, and the effective value a request carries — from the
   * same resolution as the window, so the cost estimate assumes the limit the engine sends. */
  llmOutputTokenLimit: ResolvedOutputTokenLimit;
  /** The active route's prompt cap, when one is stated below the window (`resolveContextWindowForRoute(...).inputLimit`). The
   * ring's usable budget is bounded by it, as the engine's compaction threshold is. */
  llmInputLimit: number | undefined;
  autoCompactEnabled: boolean | undefined;
  /** The active route's endpoint and the prices its own `/models` answer reported, for the pre-send estimate
   * (`resolveModelPricing`'s route), so it prices a request as the engine records it. */
  llmRoutePricing: ModelPricingRoute;
  /**
   * The active route's input modalities, as its endpoint or the catalog states
   * them (`resolveContextWindowForRoute(...).inputModalities`), for the image
   * gate (`supportsVision(vendor, model, route)`). `undefined` until settings
   * have resolved; a route whose modalities nobody states carries none, and
   * the image gate refuses images for it.
   */
  llmRouteModalities: RouteInputModalities | undefined;
  /**
   * How the model chat sends to counts images: the API route's (`resolveContextWindowForRoute(...).imageTokenRoute`), or
   * the selected subscription runtime's (`resolveSubscriptionImageTokenRoute`), the same answer the main-process
   * projection uses. Conservative until settings have resolved, so no draft is undercounted.
   */
  llmImageTokenRoute: ImageTokenRoute;
  /** True after an authoritative settings snapshot has been applied. */
  settingsLoaded: boolean;
  /**
   * Main's answer to which model chat is on (`RendererSettingsSnapshot`),
   * null until the first snapshot lands. `kind: "none"` is a first-class
   * state: `llmModel` may still hold the vendor default, but nothing chose it
   * and no route can answer on it.
   */
  activeChatModel: ActiveChatModel | null;
  /** Cached `enableThinking` flag for the active vendor. */
  enableThinkingChat: boolean;
  /** User-selected detail shown inside transcript work groups. */
  processingDisplayLevel: ProcessingDisplayLevel;
  busyEnterMode: "steer" | "queue";
  /** True when the active vendor can run with no stored API key. */
  llmReadyWithoutApiKey: boolean;
  /** The removed vendor the stored profile was moved off, or the retired model it names, until the user picks in Settings.
   * API-key chat is not ready while it is set. */
  retiredLlmProvider: LlmRouteRetirement | null;
  /** The current, undismissed catalog deprecation for the saved API model. */
  deprecatedLlmModel: ModelDeprecation | null;
  /** The person has not yet opened or cleared the notice about idle memory upkeep, and it is on. */
  idleMemoryNoticeVisible: boolean;
  /** The person has not used Ave yet while that notice was in the inbox. */
  idleMemoryNoticeUndelivered: boolean;
  markIdleMemoryNotice: (state: "delivered" | "seen") => Promise<void>;
  dismissDeprecatedLlmModel: () => Promise<void>;
  /** Single source of truth for selected subscription chat and attachment UX. */
  subscriptionRuntimePolicy: SubscriptionRuntimeUiPolicy;
  /** Active subscription runtime after untrusted settings boundary validation. */
  activeSubscriptionRuntime: SubscriptionChatRuntimeSelection | null;
  /** Whether the active subscription runtime has explicitly verified chat support. */
  subscriptionChatReady: boolean | null;
  /** Whether the active subscription runtime has explicitly verified raw image input support. */
  subscriptionImagesReady: boolean | null;
  /** Whether the active subscription runtime has explicitly verified file attachment support. */
  subscriptionFilesReady: boolean | null;
  /** Re-read settings from disk (call after SettingsContent save). */
  refresh: () => Promise<void>;
  /** Persist + optimistically update the thinking toggle. */
  toggleThinking: (next: boolean) => Promise<void>;
}

/** Before the first snapshot: the host default, unclamped (nothing estimates until settings load). */
const INITIAL_OUTPUT_TOKEN_LIMIT: ResolvedOutputTokenLimit = {
  requested: DEFAULT_LLM_OUTPUT_TOKEN_LIMIT,
  requestedSource: "host-default",
  effective: DEFAULT_LLM_OUTPUT_TOKEN_LIMIT,
  effectiveSource: "host-default",
};

export function useSettings(api: AveApi): UseSettingsResult {
  const [llmVendor, setLlmVendor] = useState<LLMVendor>(DEFAULT_LLM_VENDOR);
  const [llmModel, setLlmModel] = useState<string>("");
  const [llmContextWindow, setLlmContextWindow] = useState<number>(0);
  const [llmOutputTokenLimit, setLlmOutputTokenLimit] = useState<ResolvedOutputTokenLimit>(INITIAL_OUTPUT_TOKEN_LIMIT);
  const [llmInputLimit, setLlmInputLimit] = useState<number | undefined>(undefined);
  const [autoCompactEnabled, setAutoCompactEnabled] = useState<boolean | undefined>(undefined);
  const [llmRoutePricing, setLlmRoutePricing] = useState<ModelPricingRoute>({});
  const [llmRouteModalities, setLlmRouteModalities] = useState<UseSettingsResult["llmRouteModalities"]>(undefined);
  const [apiImageTokenRoute, setApiImageTokenRoute] = useState<ImageTokenRoute>({ kind: "conservative" });
  const [enableThinkingChat, setEnableThinkingChat] = useState<boolean>(true);
  const [busyEnterMode, setBusyEnterMode] = useState<"steer" | "queue">("steer");
  const [processingDisplayLevel, setProcessingDisplayLevel] = useState<ProcessingDisplayLevel>(
    DEFAULT_PROCESSING_DISPLAY_LEVEL,
  );
  const [llmReadyWithoutApiKey, setLlmReadyWithoutApiKey] = useState(false);
  const [retiredLlmProvider, setRetiredLlmProvider] = useState<LlmRouteRetirement | null>(null);
  const [idleMemoryNoticeVisible, setIdleMemoryNoticeVisible] = useState(false);
  const [idleMemoryNoticeUndelivered, setIdleMemoryNoticeUndelivered] = useState(false);
  const [deprecatedLlmModel, setDeprecatedLlmModel] = useState<ModelDeprecation | null>(null);
  const [activeSubscriptionRuntime, setActiveSubscriptionRuntime] =
    useState<SubscriptionChatRuntimeSelection | null>(null);
  const [subscriptionRuntimeCapabilities, setSubscriptionRuntimeCapabilities] =
    useState<SubscriptionRuntimeCapabilities | null>(null);
  const [subscriptionRuntimeProvableOnUse, setSubscriptionRuntimeProvableOnUse] = useState(false);
  const [subscriptionStatusRevision, setSubscriptionStatusRevision] = useState(0);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [activeChatModel, setActiveChatModel] = useState<ActiveChatModel | null>(null);
  // Guard late callbacks firing after unmount (matches pattern in renderer.tsx where this state lived before the hook
  // extraction).
  const isMountedRef = useRef(true);
  const snapshotRevisionRef = useRef(0);
  const activeSubscriptionRuntimeRef = useRef<SubscriptionChatRuntimeSelection | null>(null);
  const subscriptionStatusRequestRef = useRef(0);
  const subscriptionStatusRevisionByProviderRef = useRef(new Map<string, number>());
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const applySettingsSnapshot = useCallback(
    (settings: Awaited<ReturnType<AveApi["getSettings"]>>) => {
      if (!isMountedRef.current) return;
      const provider = narrowLlmVendor(settings.llm.provider);
      const block = getLlmVendorSettings(settings.llm.vendors, provider);
      setLlmVendor(provider);
      setActiveChatModel((current) =>
        JSON.stringify(current) === JSON.stringify(settings.activeChatModel) ? current : settings.activeChatModel);
      const routeModel = llmRouteModel(
        block,
        provider === "openai-compatible" ? settings.llm.marketplaceProviderPresetId : undefined,
      );
      setLlmModel(routeModel);
      const route = resolveContextWindowForRoute(
        { ...settings.llm, provider },
        settings.marketplace?.installedProviderPresets,
      );
      // A saved price correction arrives as a settings snapshot; the list in force is main's answer, which the environment can
      // override.
      void syncPricingOverrides(api).catch((error: unknown) => {
        console.error("[use-settings] pricing overrides could not be read", error);
      });
      setLlmContextWindow(route.contextWindow);
      setLlmOutputTokenLimit(route.output);
      setLlmInputLimit(route.inputLimit);
      const nextRoutePricing: ModelPricingRoute = {
        ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
        ...(route.reportedPricing !== undefined ? { reported: route.reportedPricing } : {}),
        ...(route.reportedPricingEndpoint !== undefined ? { reportedAt: route.reportedPricingEndpoint } : {}),
      };
      // Content-compared: every settings broadcast resolves a fresh object, and a new identity would re-render every chat tile
      // for the same route.
      setLlmRoutePricing((current) =>
        JSON.stringify(current) === JSON.stringify(nextRoutePricing) ? current : nextRoutePricing);
      setLlmRouteModalities(route.inputModalities !== undefined ? { inputModalities: route.inputModalities } : {});
      // Content-compared for the same reason as the pricing route.
      setApiImageTokenRoute((current) =>
        JSON.stringify(current) === JSON.stringify(route.imageTokenRoute) ? current : route.imageTokenRoute);
      setEnableThinkingChat(block.enableThinking);
      setProcessingDisplayLevel(
        settings.chat.processingDisplayLevel ?? DEFAULT_PROCESSING_DISPLAY_LEVEL,
      );
      setLlmReadyWithoutApiKey(canUseSettingsWithoutApiKey(settings, provider));
      setAutoCompactEnabled(settings.chat.autoCompact);
      setBusyEnterMode(settings.chat.busyEnterMode === "queue" ? "queue" : "steer");
      const retiredRoute = isLlmRouteRetirement(settings.llm.retiredProvider) ? settings.llm.retiredProvider : null;
      setRetiredLlmProvider(retiredRoute);
      const deprecation = retiredRoute === null
        ? modelDeprecationForRoute(
          { ...settings.llm, provider },
          settings.marketplace?.installedProviderPresets,
        ) : undefined;
      const key = deprecation && modelDeprecationKey(deprecation);
      const nextNotice = deprecation && !settings.llm.dismissedModelDeprecations?.some((entry) => modelDeprecationKey(entry) === key)
        ? deprecation : null;
      setDeprecatedLlmModel((current) => current && nextNotice && modelDeprecationKey(current) === key ? current : nextNotice);
      setIdleMemoryNoticeUndelivered(settings.system?.idleMemoryNoticeSeen === undefined);
      setIdleMemoryNoticeVisible(settings.system?.idleMemoryNoticeSeen !== true
        && (settings.features?.idlePreferenceRefresh === true || settings.features?.idleMemoryConsolidation === true));
      const nextSubscriptionRuntime = activeSubscriptionRuntimeFromSettings(settings);
      const runtimeChanged = !sameSubscriptionRuntime(
        activeSubscriptionRuntimeRef.current,
        nextSubscriptionRuntime,
      );
      activeSubscriptionRuntimeRef.current = nextSubscriptionRuntime;
      setActiveSubscriptionRuntime((current) =>
        sameSubscriptionRuntime(current, nextSubscriptionRuntime) ? current : nextSubscriptionRuntime,
      );
      if (runtimeChanged) {
        subscriptionStatusRequestRef.current += 1;
        setSubscriptionRuntimeCapabilities(null);
        setSubscriptionRuntimeProvableOnUse(false);
      }
      setSettingsLoaded(true);
    },
    [api],
  );

  const refresh = useCallback(async () => {
    const revisionAtReadStart = snapshotRevisionRef.current;
    try {
      const settings = await api.getSettings();
      if (revisionAtReadStart !== snapshotRevisionRef.current) return;
      applySettingsSnapshot(settings);
    } catch {
      /* ignore */
    }
  }, [api, applySettingsSnapshot]);

  const dismissDeprecatedLlmModel = useCallback(async () => {
    if (!deprecatedLlmModel) return;
    const result = await api.updateSettings({ llm: { dismissedModelDeprecations: [deprecatedLlmModel] } });
    if (isIpcErrorResult(result)) throw new Error(result.error);
    await refresh();
  }, [api, deprecatedLlmModel, refresh]);

  const markIdleMemoryNotice = useCallback(async (state: "delivered" | "seen") => {
    const result = await api.updateSettings({ system: { idleMemoryNoticeSeen: state === "seen" } });
    if (isIpcErrorResult(result)) throw new Error(result.error);
    await refresh();
  }, [api, refresh]);

  // Subscribe before the initial read so a cross-window update cannot be missed between getSettings() and listener
  // registration. The revision guard prevents a slow initial read from overwriting a newer broadcast snapshot.
  useEffect(() => {
    const unsubscribe = api.onSettingsUpdated((settings) => {
      snapshotRevisionRef.current += 1;
      applySettingsSnapshot(settings);
    });
    const revisionAtReadStart = snapshotRevisionRef.current;
    void api
      .getSettings()
      .then((settings) => {
        if (revisionAtReadStart !== snapshotRevisionRef.current) return;
        applySettingsSnapshot(settings);
      })
      .catch(() => {});
    return unsubscribe;
  }, [api, applySettingsSnapshot]);

  useEffect(() => {
    return api.onSubscriptionRuntimeStatusUpdated((event) => {
      const activeRuntime = activeSubscriptionRuntimeRef.current;
      if (!activeRuntime || activeRuntime.provider !== event.provider) return;
      const previousRevision =
        subscriptionStatusRevisionByProviderRef.current.get(event.provider) ?? 0;
      if (event.revision <= previousRevision) return;
      subscriptionStatusRevisionByProviderRef.current.set(event.provider, event.revision);
      // Invalidate synchronously before React schedules the re-probe. A status response that was already in flight must not put
      // stale capabilities back after logout, login, verification, or a runtime reconfiguration.
      subscriptionStatusRequestRef.current += 1;
      setSubscriptionRuntimeCapabilities(null);
      setSubscriptionRuntimeProvableOnUse(false);
      setSubscriptionStatusRevision(event.revision);
    });
  }, [api]);

  useEffect(() => {
    if (!activeSubscriptionRuntime) {
      subscriptionStatusRequestRef.current += 1;
      setSubscriptionRuntimeCapabilities(null);
      setSubscriptionRuntimeProvableOnUse(false);
      return;
    }

    const provider = activeSubscriptionRuntime.provider;
    setSubscriptionRuntimeCapabilities(null);
    setSubscriptionRuntimeProvableOnUse(false);
    let poll: number | undefined;
    const readStatus = async (refresh = false): Promise<void> => {
      window.clearTimeout(poll);
      const request = ++subscriptionStatusRequestRef.current;
      const result = await (refresh
        ? api.subscriptionRuntimeStatus(provider, { refresh: true })
        : api.subscriptionRuntimeStatus(provider)).catch(() => null);
      if (!isMountedRef.current || request !== subscriptionStatusRequestRef.current) return;
      const status = result?.ok && result.status.provider === provider ? result.status : null;
      if (status?.connection === "pending" || status?.pendingLogin != null) {
        poll = window.setTimeout(() => void readStatus(), 3_000);
      }
      setSubscriptionRuntimeProvableOnUse(status !== null && isSubscriptionRuntimeProvableOnUse(status));
      setSubscriptionRuntimeCapabilities(status?.capabilities ?? DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES);
    };
    const handleFocus = () => void readStatus(true);
    void readStatus();
    window.addEventListener("focus", handleFocus);
    return () => {
      window.clearTimeout(poll);
      window.removeEventListener("focus", handleFocus);
      subscriptionStatusRequestRef.current += 1;
    };
  }, [api, activeSubscriptionRuntime, subscriptionStatusRevision]);

  const toggleThinking = useCallback(
    async (next: boolean) => {
      // A subscription runtime owns its own effort controls. The renderer can
      // momentarily still hold API defaults while the authoritative settings
      // snapshot is loading, so do not let an old slider write to the inactive
      // API vendor during that window.
      if (!settingsLoaded || activeSubscriptionRuntimeRef.current !== null) return;
      try {
        const s = await api.getSettings();
        // The fresh disk snapshot and live broadcast ref must both still agree that API-key chat is active before writing an
        // API-vendor preference.
        if (
          activeSubscriptionRuntimeFromSettings(s) !== null
          || activeSubscriptionRuntimeRef.current !== null
        ) {
          return;
        }
        // Narrow before constructing the patch key. If `s.llm.provider`
        // is stale/corrupt (a since-removed vendor name), `mergeLlmPatch` would skip
        // the unknown vendor entry and the toggle would silently no-op.
        // The narrower's `DEFAULT_LLM_VENDOR` fallback guarantees the
        // update lands somewhere valid; if the user is actively on a
        // different vendor, the next settings load will re-narrow and
        // the toggle re-targets correctly.
        const provider = narrowLlmVendor(s.llm.provider);
        setEnableThinkingChat(next);
        await api.updateSettings({
          llm: { vendors: { [provider]: { enableThinking: next } } },
        });
      } catch {
        /* ignore */
      }
    },
    [api, settingsLoaded],
  );

  const subscriptionRuntimePolicy = useMemo(
    () => selectSubscriptionRuntimeUiPolicy({
      activeSubscriptionRuntime,
      settingsLoaded,
      capabilities: subscriptionRuntimeCapabilities,
      provableOnUse: subscriptionRuntimeProvableOnUse,
    }),
    [activeSubscriptionRuntime, settingsLoaded, subscriptionRuntimeCapabilities, subscriptionRuntimeProvableOnUse],
  );

  const llmImageTokenRoute = useMemo(
    () => activeSubscriptionRuntime ? resolveSubscriptionImageTokenRoute(activeSubscriptionRuntime) : apiImageTokenRoute,
    [activeSubscriptionRuntime, apiImageTokenRoute],
  );

  return {
    llmVendor,
    llmModel,
    llmContextWindow,
    llmOutputTokenLimit,
    llmInputLimit,
    autoCompactEnabled,
    llmRoutePricing,
    llmRouteModalities,
    llmImageTokenRoute,
    enableThinkingChat,
    processingDisplayLevel,
    busyEnterMode,
    llmReadyWithoutApiKey,
    retiredLlmProvider,
    deprecatedLlmModel,
    idleMemoryNoticeVisible,
    idleMemoryNoticeUndelivered,
    markIdleMemoryNotice,
    dismissDeprecatedLlmModel,
    subscriptionRuntimePolicy,
    activeSubscriptionRuntime: subscriptionRuntimePolicy.activeSubscriptionRuntime,
    subscriptionChatReady: subscriptionRuntimePolicy.chatReady,
    subscriptionImagesReady: subscriptionRuntimePolicy.imagesReady,
    subscriptionFilesReady: subscriptionRuntimePolicy.filesReady,
    refresh,
    toggleThinking,
    settingsLoaded,
    activeChatModel,
  };
}

interface ApiModelCardChoice {
  kind: "api";
  vendor: LLMVendor;
  vendorLabel: string;
  modelId: string;
  /** The model the chat is on right now. */
  current: boolean;
}

/**
 * The card's row for an active subscription runtime. A subscription session
 * has exactly one active route, and this is it — it is never one of several
 * candidates, so `current` is always `true` and it is never clickable.
 * `modelId` is null when the runtime has no model of its own to name (see
 * `SubscriptionRuntimeDescriptor.supportsModelSelection`).
 */
interface SubscriptionModelCardChoice {
  kind: "subscription";
  provider: SubscriptionRuntimeId;
  vendorLabel: string;
  modelId: string | null;
  current: true;
}

export type ModelCardChoice = ApiModelCardChoice | SubscriptionModelCardChoice;

/** Show the active runtime as checked and API pins as alternatives; resolve pins against offered models and retain user
 * order. */
export function modelCardChoices(llm: AppSettings["llm"], activeChatModel: ActiveChatModel): ModelCardChoice[] {
  const pinned = llm.pinnedModels ?? [];
  const offered = new Map<string, Set<LLMVendor>>();
  const active = llm.provider;
  const marker = isRetiredLlmModelMarker(llm.retiredProvider) ? llm.retiredProvider : null;
  // A pin saves the vendor and model on its configured route, independently of which cached endpoint offered it.
  const retired = (vendor: LLMVendor, modelId: string) =>
    (marker !== null && marker.vendor === vendor && marker.model === modelId) ||
    resolveRouteModelRetirement({ ...llm, provider: vendor }, undefined, modelId) !== undefined;
  const activeBlock = llm.vendors[active];
  const currentModel = activeBlock && llmRouteModel(
    activeBlock,
    active === "openai-compatible" ? llm.marketplaceProviderPresetId : undefined,
  );
  const offer = (vendor: LLMVendor, modelId: string) => {
    let models = offered.get(modelId);
    if (!models) {
      models = new Set();
      offered.set(modelId, models);
    }
    models.add(vendor);
  };
  // Synced catalogues first: a model a provider actually answered with belongs
  // to THAT provider, and `offered` keeps insertion order — offering the active
  // vendor's bundled line first made a pin resolve to whichever vendor happens
  // to be active rather than to the one serving it.
  for (const entry of Object.values(llm.modelListCache ?? {})) {
    // The cache is persisted host data keyed by vendor string; only entries naming a known vendor can be offered as a pick.
    if (!isLLMVendor(entry.vendor)) continue;
    for (const modelId of entry.models) offer(entry.vendor, modelId);
  }
  for (const modelId of getVendorOption(active).modelOptions) {
    offer(active, modelId);
  }
  // A saved subscription keeps the stored API choice unchecked, even when the subscription is disconnected.
  const activeRuntime = llm.activeChatRuntime;
  const subscription = activeRuntime?.kind === "subscription" ? activeRuntime : null;
  const choices: ModelCardChoice[] = [];
  for (const modelId of pinned) {
    for (const vendor of offered.get(modelId) ?? []) {
      if (retired(vendor, modelId)) continue;
      choices.push({
        kind: "api",
        vendor,
        vendorLabel: getVendorOption(vendor).label,
        modelId,
        // A pinned API model can equal the vendor/model the settings still hold for the API path even while a subscription runtime
        // is what the chat is actually on — that stale match is not "current".
        current: subscription === null && !llm.retiredProvider && vendor === active && modelId === currentModel,
      });
    }
  }
  // A retired vendor leaves its configured model as an unselected candidate; a retired model is not offered at all.
  if (subscription === null && currentModel && !retired(active, currentModel) && !choices.some((choice) =>
    choice.kind === "api" && choice.vendor === active && choice.modelId === currentModel
  )) {
    choices.unshift({ kind: "api", vendor: active, vendorLabel: getVendorOption(active).label, modelId: currentModel, current: !llm.retiredProvider });
  }
  if (activeChatModel?.kind === "subscription" && activeChatModel.provider === subscription?.provider
    && isSubscriptionRuntimeId(activeChatModel.provider)) {
    choices.unshift({
      kind: "subscription",
      provider: activeChatModel.provider,
      vendorLabel: subscriptionRuntimeDescriptor(activeChatModel.provider).planName,
      modelId: activeChatModel.model,
      current: true,
    });
  }
  return choices;
}
