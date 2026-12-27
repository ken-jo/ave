import { createContext, useCallback, useEffect, useMemo, useState } from "react";
import { subscriptionModelRefusesImages, supportsVision } from "../../../engine/llm/vendor-capabilities.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ConversationModelView } from "../../../shared/conversation-model.js";
import { isLLMVendor } from "../../../shared/llm-vendor-defaults.js";
import {
  marketplaceProviderPresetIdFromSecretId, marketplaceProviderPresetSecretId,
} from "../../../shared/marketplace-package-assets.js";
import type { ConversationModelChoice } from "../../../shared/orchestrator.js";
import { isSubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import type { ChatGroupEnvironment } from "../components/ChatGroupSession.js";
import { formatIpcError } from "../format-ipc-error.js";
import type { AveApi } from "../types.js";
import { API_PROVIDER_PREFIX, apiProviderId, parseUnifiedValue, unifiedValue } from "../utils/model-options.js";
import { useSubscriptionRuntimePolicy } from "./use-subscription-runtime-policy.js";

export interface ConversationModel {
  view: ConversationModelView;
  /** The composer's list row in use, when the conversation has its own model. */
  value: string | null;
  /** The person's choice for this conversation. Null once it took, else the reason to show. */
  choose: (choice: ConversationModelChoice) => Promise<string | null>;
}

/** The model of the conversation around it; null before the first answer and outside a chat tile. */
export const ConversationModelContext = createContext<ConversationModel | null>(null);

/** A row of the composer's list as a choice for one conversation. */
export function choiceOfRow(value: string): ConversationModelChoice | null {
  const row = parseUnifiedValue(value);
  if (!row) return null;
  if (isSubscriptionRuntimeId(row.providerId)) {
    return { kind: "subscription", provider: row.providerId, ...(row.modelId ? { model: row.modelId } : {}) };
  }
  const rowId = row.providerId.slice(API_PROVIDER_PREFIX.length);
  const presetId = marketplaceProviderPresetIdFromSecretId(rowId);
  const vendor = presetId ? "openai-compatible" : rowId;
  return isLLMVendor(vendor)
    ? { kind: "api", vendor, model: row.modelId, ...(presetId ? { marketplaceProviderPresetId: presetId } : {}) } : null;
}

export function useConversationModel(api: AveApi, sessionId: string): ConversationModel | null {
  const { t } = useTranslation();
  const [view, setView] = useState<ConversationModelView | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    let latest = 0;
    const read = () => {
      const request = ++latest;
      void api.chatConversationModel().then((result) => {
        if (request !== latest || !result.ok) return;
        setView((current) => JSON.stringify(current) === JSON.stringify(result.view) ? current : result.view);
      }).catch(() => undefined);
    };
    const offModel = api.onChatConversationModelChanged(read);
    const offSettings = api.onSettingsUpdated(read);
    read();
    return () => { latest = -1; offModel(); offSettings(); };
  }, [api, sessionId]);

  const choose = useCallback(async (choice: ConversationModelChoice): Promise<string | null> => {
    try {
      const result = await api.chatConversationModelSet({ sessionId, choice });
      return result.ok ? null : formatIpcError(result.error, undefined);
    } catch {
      return t("modelPicker.saveFailed");
    }
  }, [api, sessionId, t]);

  return useMemo(() => {
    if (view?.sessionId !== sessionId) return null;
    const active = view.own?.active;
    const value = !active ? null : active.kind === "subscription"
      ? unifiedValue(active.provider, active.model ?? "")
      : unifiedValue(apiProviderId(active.marketplaceProviderPresetId
        ? marketplaceProviderPresetSecretId(active.marketplaceProviderPresetId) : active.vendor), active.model);
    return { view, value, choose };
  }, [choose, sessionId, view]);
}

/** The window's environment with the conversation's own model laid over the one in Settings. */
export function useConversationEnvironment(api: AveApi, env: ChatGroupEnvironment, model: ConversationModel | null): ChatGroupEnvironment {
  const own = model?.view.own ?? null;
  const movesUp = model?.view.movesUp === true;
  const active = own?.active;
  const provider = active?.kind === "subscription" ? active.provider : null;
  const planModel = active?.kind === "subscription" ? active.model : null;
  const runtime = useMemo(() => provider
    ? { kind: "subscription" as const, provider, ...(planModel ? { model: planModel } : {}) } : null, [provider, planModel]);
  const ownPolicy = useSubscriptionRuntimePolicy(api, runtime, env.settingsLoaded);
  return useMemo(() => {
    if (!own) return env;
    const { projection } = own;
    const { subscriptionSelected: onPlan } = ownPolicy;
    const { subscriptionRuntimePolicy: settingsPolicy, llmVendor, llmModel } = env;
    // A picture the easy model cannot take moves the conversation to the model in Settings, so that one decides whether it may be attached.
    const imagesMoveUp = movesUp
      && (active?.kind === "subscription" ? subscriptionModelRefusesImages({ provider: active.provider, model: active.model ?? undefined }) : !supportsVision(projection.vendor, projection.model, projection.modalities))
      && (settingsPolicy.subscriptionSelected ? settingsPolicy.imagesReady === true
        : llmVendor !== undefined && llmModel !== undefined && supportsVision(llmVendor, llmModel, env.llmRouteModalities));
    const policy = !imagesMoveUp ? ownPolicy : {
      ...ownPolicy, imagesReady: true, imagesEnabled: ownPolicy.attachmentInputsReady, imageAttachmentProvider: undefined,
      imageAttachmentLimits: settingsPolicy.imageAttachmentLimits,
    };
    // A provider that lost its key still takes the message: the turn names the model, which Settings would not.
    const ready = !onPlan || policy.chatReady === true;
    return {
      ...env,
      llmVendor: projection.vendor,
      llmModel: projection.model,
      llmContextWindow: projection.contextWindow,
      llmInputLimit: projection.inputLimit,
      llmRoutePricing: projection.pricing,
      llmRouteModalities: imagesMoveUp ? { inputModalities: { input: ["text", "image"], source: "vendor-setting" as const } } : projection.modalities,
      llmImageTokenRoute: projection.imageTokenRoute,
      maxOutputTokens: projection.output.effective,
      maxOutputTokensSource: projection.output.effectiveSource,
      subscriptionRuntimeSelected: onPlan,
      subscriptionRuntimePolicy: policy,
      subscriptionImageAttachmentProvider: policy.imageAttachmentProvider,
      subscriptionFileAttachmentProvider: policy.fileAttachmentProvider,
      subscriptionUnavailableProvider: policy.unavailableProvider,
      subscriptionPendingProvider: policy.pendingProvider,
      apiUsageProjectionAvailable: env.settingsLoaded && !onPlan,
      chatReasoningAvailable: env.settingsLoaded && !onPlan,
      effectiveLlmReady: ready,
      chatReadyWithoutApiKey: ready,
      activeChatModel: own.active,
    };
  }, [active, env, movesUp, own, ownPolicy]);
}
