import { CutOffAnswerError } from "../../shared/cut-off-answer.js";
import type { ModelCallFunctionId } from "../telemetry/model-call-ids.js";
import { streamBackgroundCall } from "../background-usage.js";
import { createProvider, secretKeyFor } from "../llm/provider-factory.js";
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import type { LLMProvider, LLMVendor, ProviderConfig, StreamTurnParams, TokenUsage } from "../llm/types.js";
import type { LLMSettings, SettingsService } from "../../data/settings-store.js";
import {
  canUseLlmVendorWithoutApiKey,
  getLlmVendorSettings,
  activeLlmRouteModel,
} from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { resolveContextWindowForRoute, resolveModelRetirement, type LlmRouteProviderPreset } from "../../shared/context-budget.js";
import { llmModelListCacheKey } from "../../shared/llm-model-list.js";
import { selectProviderRuntimeFetch } from "../llm/marketplace-provider-fetch.js";
import { systemSubagentCurrentRouteIdentity } from "../system-subagent-route.js";
import { sameSystemSubagentRouteIdentity, type SystemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { chatRouteDestinationUnchanged, llmSettingsForRoute } from "../conversation-route.js";
import type { ChatRouteRef } from "../../shared/chat-route.js";
import type { ConversationLoopDeps } from "./types.js";
import type { PreviousCompactionTurn } from "./compaction.js";
import {
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  subscriptionAcceptsModelOverride,
  type SubscriptionChatRuntimeSelection,
} from "../../shared/subscription-runtime.js";
import { t } from "../../i18n/index.js";
import { budgetTokens } from "../../shared/token-estimate.js";
import {
  BACKGROUND_OUTPUT_ROOM_TOKENS,
  backgroundOutputTokenLimitWithRoom,
  cautiousInputTokens,
  clampBackgroundOutputTokenLimit,
} from "../llm/output-token-limit.js";

// Export the probe prompt so fixtures recognize the actual request without a drifting copy.
export const PROVIDER_PING_SYSTEM_PROMPT =
  "You are a connectivity probe. Reply with PONG only.";

export interface GenerateTextOptions {
  /** The length of the answer. More is sent where the route has room, so thinking does not use the answer up. */
  outputTokenLimit?: number;
  modelOverride?: string;
  /** Throw `CutOffAnswerError` for an answer that ended at its output limit, instead of returning the part that arrived. */
  rejectCutOff?: boolean;
  /** With `rejectCutOff`: text past `outputTokenLimit` counts as cut off too, instead of being kept inside the room. */
  strictLength?: boolean;
  /** A bounded batch spends one attempt on each request, including transport retries. */
  singleTry?: true;
  /** Tells a marketplace provider's address, and with it the route's limits. */
  installedProviderPresets?: readonly LlmRouteProviderPreset[];
  /** The call class the one-shot request is recorded under. */
  functionId?: ModelCallFunctionId;
}

// Native transports may need estimated local output bounds; adding an ellipsis would exceed the cap.
function truncateTextToOutputTokenLimit(value: string, tokenLimit: number): string {
  if (budgetTokens(value) <= tokenLimit) return value;
  const codePoints = Array.from(value);
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    const candidate = codePoints.slice(0, midpoint).join("");
    if (budgetTokens(candidate) <= tokenLimit) {
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }
  return codePoints.slice(0, low).join("");
}

/** Accept only trimmed, bounded model IDs without control characters; invalid IDs are never forwarded. */
export function cleanModelOverride(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const model = value.trim();
  if (
    model.length === 0
    || model.length > MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH
    || /[\u0000-\u001f\u007f]/.test(model)
  ) {
    return undefined;
  }
  return model;
}

export { subscriptionAcceptsModelOverride } from "../../shared/subscription-runtime.js";

function selectionWithModelOverride(
  selection: SubscriptionChatRuntimeSelection,
  modelOverride: string | undefined,
): SubscriptionChatRuntimeSelection {
  // Runtimes owning their default model must not receive unsupported profile selections.
  if (!subscriptionAcceptsModelOverride(selection)) return selection;
  const model = cleanModelOverride(modelOverride);
  return model ? Object.freeze({ ...selection, model }) : selection;
}

/** Match the active authentication boundary, not model equality; stale API-key transports are forbidden. */
export function providerMatchesActiveChatRuntime(
  provider: LLMProvider | null,
  llm: Pick<LLMSettings, "activeChatRuntime" | "retiredProvider">,
): boolean {
  if (!provider) return false;
  const { activeChatRuntime, retiredProvider } = llm;
  if (activeChatRuntime?.kind !== "subscription") {
    return !retiredProvider && provider.subscriptionRuntime === undefined;
  }
  return provider.subscriptionRuntime?.provider === activeChatRuntime.provider;
}

/** The configured destination of the API route `llm` selects; null once its preset is gone. */
export function apiRouteIdentity(settingsService: SettingsService, llm: LLMSettings): SystemSubagentRouteIdentity | null {
  const vendor = llm.provider;
  const presetId = vendor === "openai-compatible" ? llm.marketplaceProviderPresetId : undefined;
  const presets = presetId ? settingsService.get("marketplace").installedProviderPresets : undefined;
  const route = systemSubagentCurrentRouteIdentity(llm, presets, vendor, presetId);
  // The shared identity reads a cleared address as the vendor's default address.
  return route && !presetId && !getLlmVendorSettings(llm.vendors, vendor).baseUrl?.trim() ? { ...route, baseUrl: "" } : route;
}

/** `route` is the conversation's own; without one Settings decide. `previous` rebuilds the route an earlier turn used. Both only
 * while their destination is unchanged. */
export async function buildProvider(
  deps: ConversationLoopDeps,
  { fallbackEnabled = true, route, previous }: {
    fallbackEnabled?: boolean;
    route?: ChatRouteRef;
    previous?: Pick<PreviousCompactionTurn, "llmSettings" | "route">;
  } = {},
): Promise<LLMProvider | null> {
    const readLlm = (): LLMSettings => llmSettingsForRoute(deps.settingsService, route);
    const llmSettings = previous?.llmSettings ?? readLlm();
    const modelOverride = route ? undefined : deps.modelOverride;
    const activeChatRuntime = llmSettings.activeChatRuntime;
    if (activeChatRuntime?.kind === "subscription") {
      try {
        const selection = selectionWithModelOverride(activeChatRuntime, modelOverride);
        // Validate model candidates against the live catalog; the caller controls parent-model fallback.
        const fallbackSelection = !fallbackEnabled || selection.model === activeChatRuntime.model
          ? undefined
          : activeChatRuntime;
        const candidate = fallbackSelection
          ? deps.subscriptionProviderFactory?.(selection, fallbackSelection) ?? null
          : deps.subscriptionProviderFactory?.(selection) ?? null;
        const marker = candidate?.subscriptionRuntime;
        if (
          !marker
          || marker.provider !== selection.provider
          || marker.model !== selection.model
        ) {
          return null;
        }
        // Subscription retries stay on the selected runtime and never consult API-key fallbacks or credentials.
        return new FallbackProvider(candidate, [], () => "");
      } catch {
        // Subscription bootstrap failure must not fall through to an earlier API-key provider.
        return null;
      }
    }
    // Removed-vendor profiles remain unconfigured until selection; stored default-vendor keys are not consent.
    if (llmSettings.retiredProvider) {
      return null;
    }
    const vendor = llmSettings.provider;
    const block = getLlmVendorSettings(llmSettings.vendors, vendor);
    const hasMarketplaceProviderPresetSelection =
      vendor === "openai-compatible" && Boolean(llmSettings.marketplaceProviderPresetId);
    const marketplaceProviderPreset = hasMarketplaceProviderPresetSelection
      ? (deps.settingsService.get("marketplace").installedProviderPresets ?? [])
        .find((preset) => preset.providerId === llmSettings.marketplaceProviderPresetId)
      : undefined;
    if (hasMarketplaceProviderPresetSelection && !marketplaceProviderPreset) {
      return null;
    }
    const readKey = (key: string) => route
      ? deps.settingsService.getSecret(key, { forConversationRoute: true })
      : deps.settingsService.getSecret(key);
    const apiKey = await readKey(
      marketplaceProviderPreset
        ? marketplaceProviderPresetSecretKey(marketplaceProviderPreset.providerId)
        : secretKeyFor(vendor),
    );
    if (previous) {
      // Compared after the key read, with no await before the build: Settings saves an address before its key, so a new
      // server's key never reaches the old address.
      const { provider, marketplaceProviderPresetId } = llmSettings;
      const current = apiRouteIdentity(deps.settingsService, { ...readLlm(), provider, marketplaceProviderPresetId });
      if (!previous.route || !current || !sameSystemSubagentRouteIdentity(previous.route, current)) return null;
    }
    // Checked at the same point for the conversation's own route, for the same reason.
    if (route && !chatRouteDestinationUnchanged(deps.settingsService, route)) return null;
    const effectiveBaseUrl = marketplaceProviderPreset
      ? marketplaceProviderPreset.baseUrl
      : block.baseUrl;

    // Project-authenticated routes require a project; configured self-hosted routes may be keyless.
    const isVertex = vendor === "vertex-ai";
    const canUseWithoutApiKey = marketplaceProviderPreset
      ? marketplaceProviderPreset.requiresApiKey === false && Boolean(effectiveBaseUrl?.trim())
      : canUseLlmVendorWithoutApiKey(vendor, block);
    if (!apiKey && !isVertex && !canUseWithoutApiKey) {
      return null;
    }
    if (isVertex && !block.vertexProject && !process.env.GOOGLE_CLOUD_PROJECT && !process.env.GCLOUD_PROJECT) {
      return null;
    }

    // A credential connects the route; only a selected model configures chat.
    const effectiveModel = activeLlmRouteModel(llmSettings, modelOverride);
    if (!effectiveModel) {
      return null;
    }

    const providerApiKey = apiKey ?? "";

    try {
      const createLoopProvider = (config: ProviderConfig): LLMProvider => {
        const providerFetch = selectProviderRuntimeFetch({
          vendor: config.vendor,
          baseUrl: config.baseUrl,
          providerMetadata: config.providerMetadata,
          providerFetch: deps.providerFetch,
        });
        return createProvider({
          ...config,
          fetch: providerFetch,
        });
      };

      const routeRetirement = {
        primaryBaseUrl: effectiveBaseUrl,
        primaryPresetId: marketplaceProviderPreset?.providerId,
        // The saved-route marker fences API-key dispatch and credential access for the whole walk.
        getBlockedModelId: (): string | undefined => {
          const { retiredProvider } = readLlm();
          return typeof retiredProvider === "object" ? retiredProvider.model : undefined;
        },
        getRetiredModelId: (route: { provider: LLMVendor; model: string; baseUrl?: string; presetId?: string }): string | undefined => {
          const { modelListCache } = deps.settingsService.get("llm");
          const retirement = resolveModelRetirement({
            vendor: route.provider,
            model: route.model,
            baseUrl: route.baseUrl,
            listing: modelListCache?.[llmModelListCacheKey(route.provider, route.baseUrl, route.presetId)],
          });
          return retirement === "unlisted" ? route.model : undefined;
        },
      };
      const primary = createLoopProvider({
        vendor,
        apiKey: providerApiKey,
        getRetiredModelId: (model) => routeRetirement.getBlockedModelId() ?? routeRetirement.getRetiredModelId({
          provider: vendor, model, baseUrl: effectiveBaseUrl, presetId: routeRetirement.primaryPresetId,
        }),
        // Child model overrides take precedence; absent overrides retain the configured vendor model.
        model: effectiveModel,
        ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
        ...(vendor === "openai-compatible" && !marketplaceProviderPreset ? { wire: block.wire } : {}),
        ...(block.vertexProject ? { vertexProject: block.vertexProject } : {}),
        ...(block.vertexLocation ? { vertexLocation: block.vertexLocation } : {}),
        ...(marketplaceProviderPreset ? { providerMetadata: marketplaceProviderPreset } : {}),
      });
      const chain = (fallbackEnabled ? llmSettings.fallbackChain : [])
        .filter((e) =>
          e.provider &&
          e.model &&
          !(marketplaceProviderPreset && e.provider === "openai-compatible")
        )
        .map((entry) => {
          const fallbackBlock = getLlmVendorSettings(
            llmSettings.vendors,
            entry.provider,
          );
          return {
            ...entry,
            ...(fallbackBlock?.baseUrl ? { baseUrl: fallbackBlock.baseUrl } : {}),
            ...(entry.provider === "openai-compatible" ? { wire: fallbackBlock.wire } : {}),
            ...(fallbackBlock?.vertexProject ? { vertexProject: fallbackBlock.vertexProject } : {}),
            ...(fallbackBlock?.vertexLocation ? { vertexLocation: fallbackBlock.vertexLocation } : {}),
          };
        });
      return new FallbackProvider(
        primary,
        chain,
        async (v) => (await readKey(secretKeyFor(v))) ?? "",
        createLoopProvider,
        routeRetirement,
      );
    } catch {
      return null;
    }
}

export function resolveVendorName(provider: LLMProvider | null): string {
    return provider?.subscriptionRuntime
      ? `subscription:${provider.subscriptionRuntime.provider}`
      : provider?.vendor ?? "none";
}

/** One-shot work outside any conversation: `provider` and the model both follow Settings. */
export async function generateText(
  provider: LLMProvider | null,
  settingsService: SettingsService,
  prompt: string,
  systemPrompt = t("be_conversationLoop.generateTextSystemPrompt"),
  abortSignal?: AbortSignal,
  options?: GenerateTextOptions,
): Promise<string> {
    return generateTextForRoute(provider, settingsService.get("llm"), prompt, systemPrompt, abortSignal, {
      ...options,
      installedProviderPresets: settingsService.get("marketplace")?.installedProviderPresets,
    });
}

/** A one-shot system instance receives its resolved route independently of chat state. */
export async function generateTextForRoute(
  provider: LLMProvider | null,
  llm: LLMSettings,
  prompt: string,
  systemPrompt = t("be_conversationLoop.generateTextSystemPrompt"),
  abortSignal?: AbortSignal,
  options?: GenerateTextOptions,
): Promise<string> {
    const model = provider?.subscriptionRuntime
      ? provider.subscriptionRuntime.model ?? "default"
      : activeLlmRouteModel(llm, cleanModelOverride(options?.modelOverride));
    if (!provider || !model || !providerMatchesActiveChatRuntime(provider, llm)) {
      throw new Error("LLM provider not configured");
    }
    // This background caller owns its ceiling; applying it in shared transport would also clamp chat.
    const wantedLimit = clampBackgroundOutputTokenLimit(options?.outputTokenLimit);
    // A subscription runtime owns its limits.
    const outputTokenLimit = wantedLimit === undefined || provider.subscriptionRuntime
      ? wantedLimit
      : backgroundOutputTokenLimitWithRoom(
        wantedLimit,
        { vendor: llm.provider, ...resolveContextWindowForRoute(llm, options?.installedProviderPresets, model) },
        cautiousInputTokens(systemPrompt + prompt),
      );
    // The local bound ends a runtime that ignores the limit. Who needs a whole answer gets one that only runs a bit long.
    const textLimit = wantedLimit !== undefined && options?.rejectCutOff && !options.strictLength
      ? wantedLimit + BACKGROUND_OUTPUT_ROOM_TOKENS
      : wantedLimit;
    return collectOneShotText(provider, {
      systemPrompt,
      messages: [{ role: "user", content: prompt }],
      tools: [],
      model,
      ...(options?.singleTry ? { singleTry: true } : {}),
      // A fallback model has its own limits, so it is asked for the wanted length alone.
      ...(outputTokenLimit === undefined ? {} : { outputTokenLimit, requestedOutputTokenLimit: wantedLimit }),
      ...(options?.functionId === undefined ? {} : { functionId: options.functionId }),
    }, llm, abortSignal, textLimit, undefined, options?.rejectCutOff);
}

/**
 * Compaction's cached-prefix request: the last chat request exactly as it was sent (system prompt, tools, model, thinking
 * and output controls, cache key and messages), with one user message appended. Everything before that message is the
 * prefix the provider already holds in its prompt cache. The request's own output controls stay as they were, since a
 * changed thinking setting would invalidate the cached messages; the text is cut at `textTokenLimit` instead. A tool
 * call the model makes is not executed and yields no text.
 */
export async function generateTextOnCachedPrefix(
  provider: LLMProvider,
  llm: LLMSettings,
  params: Omit<StreamTurnParams, "abortSignal" | "onRequestControls">,
  userText: string,
  abortSignal?: AbortSignal,
  textTokenLimit?: number,
  onUsage?: (usage: TokenUsage | undefined) => void,
  rejectCutOff?: boolean,
): Promise<string> {
  if (!providerMatchesActiveChatRuntime(provider, llm)) throw new Error("LLM provider not configured");
  return collectOneShotText(provider, {
    ...params,
    messages: [...params.messages, { role: "user", content: userText }],
  }, llm, abortSignal, clampBackgroundOutputTokenLimit(textTokenLimit), onUsage, rejectCutOff);
}

async function collectOneShotText(
  provider: LLMProvider,
  request: Omit<StreamTurnParams, "abortSignal">,
  llm: LLMSettings,
  abortSignal: AbortSignal | undefined,
  outputTokenLimit: number | undefined,
  onUsage?: (usage: TokenUsage | undefined) => void,
  rejectCutOff = false,
): Promise<string> {
    if (abortSignal?.aborted) throw new Error("LLM generation aborted");
    const outputLimitController = outputTokenLimit === undefined
      ? undefined
      : new AbortController();
    const providerAbortSignal = outputLimitController
      ? abortSignal
        ? AbortSignal.any([abortSignal, outputLimitController.signal])
        : outputLimitController.signal
      : abortSignal;
    let outputLimitReached = false;
    let stoppedAtLimit = false;
    let text = "";
    try {
    for await (const ev of streamBackgroundCall(provider, { ...request, functionId: request.functionId, abortSignal: providerAbortSignal }, llm)) {
      if (abortSignal?.aborted) throw new Error("LLM generation aborted");
      if ((ev.type === "text_delta" && ev.text) || ev.type === "text_replaced") {
        const nextText = ev.type === "text_replaced" ? ev.text : text + ev.text;
        if (outputTokenLimit === undefined) {
          text = nextText;
        } else {
          text = truncateTextToOutputTokenLimit(nextText, outputTokenLimit);
          if (
            text.length < nextText.length
            || budgetTokens(text) >= outputTokenLimit
          ) {
            outputLimitReached = true;
            outputLimitController?.abort();
            break;
          }
        }
      }
      if (ev.type === "message_complete") {
        onUsage?.(ev.usage);
        stoppedAtLimit = ev.stopReason === "max_tokens";
        break;
      }
      if (ev.type === "error") throw new Error(`LLM stream error: ${ev.error}`);
    }
    } catch (error) {
      if (!outputLimitReached || abortSignal?.aborted) throw error;
    }
    if (abortSignal?.aborted) throw new Error("LLM generation aborted");
    if (rejectCutOff && (outputLimitReached || stoppedAtLimit)) throw new CutOffAnswerError(text.trim());
    return text.trim();
}
