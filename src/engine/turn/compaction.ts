import { resolveModelPricing } from "../../shared/model-pricing.js";
import { resolvePricingOverrides } from "../../shared/pricing-overrides.js";
import { RetiredModelError } from "../llm/retired-model-error.js";
import { carriedOwnAddressMeta } from "../typed-own-address.js";
import { claudeThinkingIsAdaptive } from "../llm/thinking-route.js";
import type { ConversationLoop } from "../conversation-loop.js";
import { subscriptionModelRefusesImages, supportsVision } from "../llm/vendor-capabilities.js";
import { compactionModelSelection } from "../../shared/compaction-model.js";
import { COUNT_PER_ESTIMATE, tokensFromCount } from "../request-input-projection.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import type { LLMSettings } from "../../data/settings-store.js";
import { buildProvider, generateTextForRoute, providerMatchesActiveChatRuntime } from "./provider.js";
import { conversationLlmSettings, conversationModelOverride } from "../conversation-route.js";
import { systemSubagentLlmSettings } from "../system-subagent-route.js";
import type { SystemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import type { GenericMessage, LLMVendor, MessageMeta } from "../llm/types.js";
import type {
  CachedChatRequest,
  CompactTriggerSource,
  PreflightGuardOptions,
  RequestProjectionContext,
  RunTurnOptions,
  TurnCallbacks,
} from "./types.js";
import {
  compactWithBoundary,
  IncompleteSummaryError,
  DEFAULT_PRESERVE_RECENT_TURNS,
  renderBoundaryAsPreamble,
  type CompactWithBoundaryArgs,
  type CompactWithBoundaryResult,
  type CompactionCachedPrefix,
  type CompactRecapReviewer,
} from "../structured-compact.js";
import { CompressionStatus } from "../../shared/compact-status.js";
import {
  clearAgedToolResults,
  estimateMessagesTokens,
  getModelPreflightThreshold,
  getModelPreflightThresholdSource,
  getModelUsableContext,
  type PreflightThresholdSource,
  type WireEstimateRoute,
} from "../auto-compact.js";
import { t } from "../../i18n/index.js";
import { promptCacheLifetimeMs } from "../llm/vercel/prompt-cache.js";
import { raceWithAbort } from "../../shared/abortable-deadline.js";
import { createLogger } from "../../lib/logger.js";
import { FALLBACK_CONTEXT_WINDOW } from "../../shared/model-host-policy.js";
import {
  getPreflightThreshold,
  getSummaryOutputLimit,
  getUsableContext,
  llmRouteCatalogAddress,
  resolveContextWindowForRoute,
  resolveModelContextWindow,
  resolveSubscriptionImageTokenRoute,
  type ContextWindowSource,
  type ResolvedOutputTokenLimit,
  type RouteContextWindow,
  type RouteModelCapabilities,
  type LlmRouteProviderPreset,
  type LlmRouteSettings,
} from "../../shared/context-budget.js";
import { CutOffAnswerError } from "../../shared/cut-off-answer.js";
import { refreshRouteModelList } from "../llm/model-list.js";
import type { ReasoningPlan } from "../llm/reasoning-plan.js";
import type { SubscriptionChatRuntimeSelection } from "../../shared/subscription-runtime.js";
import { CLAUDE_CODE_MAX_PROMPT_BYTES } from "../../shared/claude-code-subscription.js";
import type { ImageTokenRoute } from "../../shared/multimodal-token-estimate.js";

const log = createLogger("ave");

// Runtimes without trustworthy capacity use an independent budget, never inactive API-key settings.
const SUBSCRIPTION_FALLBACK_CONTEXT_WINDOW = 64_000;
const SUBSCRIPTION_FALLBACK_PREFLIGHT = getPreflightThreshold(
  SUBSCRIPTION_FALLBACK_CONTEXT_WINDOW,
);
const SUBSCRIPTION_FALLBACK_USABLE_CONTEXT = getUsableContext(
  SUBSCRIPTION_FALLBACK_CONTEXT_WINDOW,
);

// A longer window is not filled: every message of a long conversation costs plan usage for all of it.
const CLAUDE_SIGN_IN_MAX_CONTEXT_WINDOW = 200_000;
// The CLI gets the conversation as one text of limited bytes. An estimated token was measured at 2.8 to 3.4 bytes.
const CLAUDE_SIGN_IN_INPUT_LIMIT = Math.floor(CLAUDE_CODE_MAX_PROMPT_BYTES / 4);

interface RuntimeContextBudget
  extends RouteModelCapabilities,
    Pick<RouteContextWindow, "catalogEntry" | "inputLimit" | "inputLimitSource" | "baseUrl" | "catalogModel" | "reportedPricing" | "reportedPricingEndpoint"> {
  readonly model: string;
  readonly preflight: number;
  readonly usableContext: number;
  readonly identity: string;
  readonly thresholdSource: PreflightThresholdSource | "subscription-fallback" | "reported-context-window";
  // Capacity source is diagnostic; fallback means the budget rests on a conservative estimate.
  readonly contextWindowSource: ContextWindowSource | "subscription-fallback";
  readonly contextWindow?: number;
  // API output controls record requested, model ceiling, and effective limit; subscriptions own theirs.
  readonly output?: ResolvedOutputTokenLimit;
  /** How this runtime's model counts images, for every estimate of what it is sent. */
  readonly imageTokenRoute: ImageTokenRoute;
  /** Bytes this runtime takes as one prompt, where it limits them. */
  readonly maxPromptBytes?: number;
}

// Warn once per route; repeated preflight evaluations must not flood long-turn logs.
const fallbackContextWindowWarned = new Set<string>();

function warnFallbackContextWindowOnce(identity: string, model: string): void {
  if (fallbackContextWindowWarned.has(identity)) return;
  fallbackContextWindowWarned.add(identity);
  log.warn(
    `context budget: no context window known for model '${model}' — using the ${FALLBACK_CONTEXT_WINDOW}-token fallback. `
    + `Declare the endpoint's real capacity as llm.vendors.<vendor>.contextWindow, or sync the provider's model list so it can report one.`,
  );
}

const unresolvedCatalogModelWarned = new Set<string>();

// Warn once for unknown declared entries so settings typos do not silently select lower knowledge.
function warnUnresolvedCatalogModelOnce(identity: string, catalogModel: string): void {
  const key = `${identity}\u0000${catalogModel}`;
  if (unresolvedCatalogModelWarned.has(key)) return;
  unresolvedCatalogModelWarned.add(key);
  log.warn(
    `context budget: llm.vendors.<vendor>.catalogModel '${catalogModel}' for '${identity}' names no model catalog entry — `
    + "the window comes from the next source. Name an entry as <provider>/<id> from the catalog.",
  );
}

const unstatedReasoningWarned = new Set<string>();

// Warn once when enabled thinking lacks declared effort controls or summary support.
export function warnUnstatedReasoningOnce(
  route: { identity: string; vendor: string; model: string },
  plan: Pick<ReasoningPlan, "kind" | "source" | "suppressed"> | undefined,
): void {
  if (plan === undefined || plan.kind !== "none" || plan.source !== "host-fallback" || plan.suppressed !== undefined) return;
  if (unstatedReasoningWarned.has(route.identity)) return;
  unstatedReasoningWarned.add(route.identity);
  log.warn(
    `reasoning: no effort levels known for model '${route.model}' on '${route.identity}' — the request carries no reasoning_effort and no reasoning summary. `
    + `Name the catalog entry the endpoint serves as llm.vendors.${route.vendor}.catalogModel (<provider>/<id>).`,
  );
}

// Probe unknown capacity without blocking preflight; only later budgets use the persisted answer.
function probeRouteModelListInBackground(
  self: RouteRuntime,
  llm: LlmRouteSettings,
  presets: readonly LlmRouteProviderPreset[] | undefined,
  options: { evenIfFresh?: boolean } = {},
): void {
  const address = llmRouteCatalogAddress(llm, presets);
  // Background probing must honor the same declared discovery policy as settings sync.
  const policy = address.credentialScope
    ? presets?.find((preset) => preset.providerId === address.credentialScope)?.modelDiscoveryPolicy
    : undefined;
  void refreshRouteModelList({
    settingsService: self.deps.settingsService,
    fetchOptions: { fetchImpl: self.deps.networkFetch },
    address,
    ...(policy ? { modelDiscoveryPolicy: policy } : {}),
    ...options,
  }).catch((err: unknown) => {
    log.debug(`model list probe failed: ${(err as Error).message}`);
  });
}

function safeReportedContextBudget(
  contextWindow: number | undefined,
): Pick<RuntimeContextBudget, "preflight" | "usableContext"> | undefined {
  if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined;
  const usableContext = getUsableContext(contextWindow);
  const preflight = getPreflightThreshold(contextWindow);
  // Tiny malformed capacity reports must not disable preflight.
  return usableContext > 0 && preflight > 0 ? { preflight, usableContext } : undefined;
}

/** The Claude sign-in: what the CLI stated for this very model (or for its own default), else the catalog's window; undefined where neither knows it. */
function claudeSignInBudget(
  model: string | undefined,
  reported: ConversationLoop["lastReportedSubscriptionContextWindow"],
): Pick<RuntimeContextBudget, "preflight" | "usableContext" | "thresholdSource" | "contextWindowSource" | "catalogEntry" | "inputLimit"> | undefined {
  const stated = reported?.provider === "claude-code" && (model === undefined || reported.model === model)
    && safeReportedContextBudget(reported.contextWindow) !== undefined ? reported.contextWindow : undefined;
  const known = resolveModelContextWindow({ vendor: "claude", model: model ?? "default", reported: stated });
  if (known.source === "fallback") return undefined;
  const contextWindow = Math.min(CLAUDE_SIGN_IN_MAX_CONTEXT_WINDOW, known.contextWindow);
  const inputLimit = Math.min(CLAUDE_SIGN_IN_INPUT_LIMIT, known.inputLimit ?? Number.POSITIVE_INFINITY);
  const preflight = getPreflightThreshold(contextWindow, inputLimit);
  return {
    preflight,
    usableContext: getUsableContext(contextWindow, inputLimit),
    inputLimit,
    thresholdSource: preflight < getPreflightThreshold(contextWindow) ? "input-limit" : "context-window",
    contextWindowSource: known.source,
    ...(known.catalogEntry !== undefined ? { catalogEntry: known.catalogEntry } : {}),
  };
}

// Keep candidate and stale subscription models on one conservative child budget until capacity is verified.
function hasPendingCodexProfileFallback(
  self: RouteRuntime,
  subscriptionRuntime: SubscriptionChatRuntimeSelection,
): boolean {
  if (subscriptionRuntime.provider !== "codex" || subscriptionRuntime.model === undefined) return false;
  const activeChatRuntime = conversationLlmSettings(self).activeChatRuntime;
  return activeChatRuntime?.kind === "subscription"
    && activeChatRuntime.provider === "codex"
    && activeChatRuntime.model !== subscriptionRuntime.model;
}

/** The vendor and image tokenizer the request projection counts with, so compaction's own size checks agree with it. */
export function wireEstimateRoute(self: ConversationLoop, budget: Pick<RuntimeContextBudget, "imageTokenRoute">): WireEstimateRoute {
  return { ...(self.provider ? { vendor: self.provider.vendor } : {}), imageRoute: budget.imageTokenRoute };
}

/** What a route's limits are read from: a conversation as it runs, or as it would run on another route. */
export type RouteRuntime = Pick<ConversationLoop, "deps" | "conversationRoute" | "lastReportedSubscriptionContextWindow">
  & { readonly provider: { readonly subscriptionRuntime?: SubscriptionChatRuntimeSelection } | null };

/** Whether the current route's model refuses image input: the predicate the transport applies on send. The turn's tool
 * list, preflight, manual compaction and request estimates all read it, so they see the request the wire sends. */
export function currentRouteRefusesImageInput(self: RouteRuntime): boolean {
  // Without a selected model there is no route to judge, so nothing is withheld: the verdict is route-bound, never a default.
  const subscriptionRuntime = self.provider?.subscriptionRuntime;
  if (subscriptionRuntime) {
    return subscriptionRuntime.model !== undefined && subscriptionModelRefusesImages(subscriptionRuntime);
  }
  const budget = contextBudgetForCurrentRuntime(self);
  if (budget.model.trim().length === 0) return false;
  return !supportsVision(
    conversationLlmSettings(self).provider,
    budget.model,
    budget.inputModalities !== undefined ? { inputModalities: budget.inputModalities } : {},
  );
}

export function contextBudgetForCurrentRuntime(self: RouteRuntime): RuntimeContextBudget {
  const subscriptionRuntime = self.provider?.subscriptionRuntime;
  if (subscriptionRuntime) {
    const model = subscriptionRuntime.model ?? "default";
    const imageTokenRoute = resolveSubscriptionImageTokenRoute(subscriptionRuntime);
    if (subscriptionRuntime.provider === "codex" && subscriptionRuntime.model) {
      if (hasPendingCodexProfileFallback(self, subscriptionRuntime)) {
        return {
          model,
          preflight: SUBSCRIPTION_FALLBACK_PREFLIGHT,
          usableContext: SUBSCRIPTION_FALLBACK_USABLE_CONTEXT,
          identity: `subscription:codex/${model}`,
          imageTokenRoute,
          thresholdSource: "subscription-fallback",
          contextWindowSource: "subscription-fallback",
        };
      }
      // Subscription model IDs stay isolated from inactive API-key settings and pricing.
      const catalogWindow = resolveModelContextWindow({ vendor: "openai", model });
      const catalogPreflight = getModelPreflightThreshold("openai", model);
      const catalogUsableContext = getModelUsableContext("openai", model);
      const reported = self.lastReportedSubscriptionContextWindow;
      const reportedBudget = safeReportedContextBudget(
        reported?.provider === "codex" && reported.model === model
          ? reported.contextWindow
          : undefined,
      );
      // Matching runtime reports may lower budgets, never raise them; invalid tiny values retain thresholds.
      const reportedIsTighter = reportedBudget !== undefined && reportedBudget.preflight < catalogPreflight;
      return {
        model,
        preflight: reportedBudget
          ? Math.min(catalogPreflight, reportedBudget.preflight)
          : catalogPreflight,
        usableContext: reportedBudget
          ? Math.min(catalogUsableContext, reportedBudget.usableContext)
          : catalogUsableContext,
        identity: `subscription:codex/${model}`,
        imageTokenRoute,
        thresholdSource: reportedIsTighter
          ? "reported-context-window"
          : getModelPreflightThresholdSource("openai", model),
        contextWindowSource: reportedIsTighter ? "provider-reported" : catalogWindow.source,
        ...(catalogWindow.catalogEntry !== undefined ? { catalogEntry: catalogWindow.catalogEntry } : {}),
        ...(catalogWindow.inputLimit !== undefined ? { inputLimit: catalogWindow.inputLimit, inputLimitSource: catalogWindow.inputLimitSource } : {}),
      };
    }
    const promptLimit = subscriptionRuntime.provider === "claude-code" ? { maxPromptBytes: CLAUDE_CODE_MAX_PROMPT_BYTES } : {};
    const claudeBudget = subscriptionRuntime.provider === "claude-code"
      ? claudeSignInBudget(subscriptionRuntime.model, self.lastReportedSubscriptionContextWindow) : undefined;
    if (claudeBudget) return { model, ...claudeBudget, ...promptLimit, identity: `subscription:claude-code/${model}`, imageTokenRoute };
    return {
      model,
      preflight: SUBSCRIPTION_FALLBACK_PREFLIGHT,
      usableContext: SUBSCRIPTION_FALLBACK_USABLE_CONTEXT,
      identity: `subscription:${subscriptionRuntime.provider}/${model}`,
      ...promptLimit,
      imageTokenRoute,
      thresholdSource: "subscription-fallback",
      contextWindowSource: "subscription-fallback",
    };
  }

  const llmSettings = conversationLlmSettings(self);
  const provider = llmSettings.provider;
  // Engine preflight and UI fullness use the same route resolution.
  const installedProviderPresets =
    provider === "openai-compatible" && llmSettings.marketplaceProviderPresetId
      ? self.deps.settingsService.get("marketplace").installedProviderPresets
      : undefined;
  const route = resolveContextWindowForRoute(llmSettings, installedProviderPresets, conversationModelOverride(self));
  const model = route.model;
  const identity = `${provider}/${model}`;
  if (route.unresolvedCatalogModel !== undefined) warnUnresolvedCatalogModelOnce(identity, route.unresolvedCatalogModel);
  if (route.source === "fallback") {
    warnFallbackContextWindowOnce(identity, model);
    probeRouteModelListInBackground(self, llmSettings, installedProviderPresets);
  } else if (provider === "claude" && route.reasoning === undefined) {
    // Anthropic's list states effort levels and image input, but a list saved before Ave read them holds only the window.
    probeRouteModelListInBackground(self, llmSettings, installedProviderPresets, { evenIfFresh: true });
  }
  return {
    model,
    ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
    ...(route.catalogModel !== undefined ? { catalogModel: route.catalogModel } : {}),
    preflight: getModelPreflightThreshold(provider, model, route.contextWindow, route.inputLimit),
    usableContext: getModelUsableContext(provider, model, route.contextWindow, route.inputLimit),
    identity,
    thresholdSource: getModelPreflightThresholdSource(provider, model, route.contextWindow, route.inputLimit),
    ...(route.inputLimit !== undefined ? { inputLimit: route.inputLimit } : {}),
    ...(route.inputLimitSource !== undefined ? { inputLimitSource: route.inputLimitSource } : {}),
    ...(route.inputLimit !== undefined ? { inputLimit: route.inputLimit } : {}),
    ...(route.catalogEntry !== undefined ? { catalogEntry: route.catalogEntry } : {}),
    contextWindowSource: route.source,
    contextWindow: route.contextWindow,
    ...(route.catalogEntry !== undefined ? { catalogEntry: route.catalogEntry } : {}),
    output: route.output,
    ...(route.inputModalities !== undefined ? { inputModalities: route.inputModalities } : {}),
    ...(route.toolCall !== undefined ? { toolCall: route.toolCall } : {}),
    ...(route.reasoning !== undefined ? { reasoning: route.reasoning } : {}),
    imageTokenRoute: route.imageTokenRoute,
    ...(route.reportedPricing !== undefined ? { reportedPricing: route.reportedPricing } : {}),
    ...(route.reportedPricingEndpoint !== undefined ? { reportedPricingEndpoint: route.reportedPricingEndpoint } : {}),
  };
}

export interface PreviousCompactionTurn {
  llmSettings: LLMSettings;
  /** Where the turn's API route sent the chat; a subscription checks its own account. */
  route: SystemSubagentRouteIdentity | null;
  modelOverride: string | undefined;
  budget: Pick<RuntimeContextBudget, "usableContext" | "preflight" | "thresholdSource" | "imageTokenRoute" | "contextWindow" | "contextWindowSource"
    | "model" | "baseUrl" | "reportedPricing" | "reportedPricingEndpoint" | "maxPromptBytes">;
  vendor: LLMVendor;
}

const MAX_FORCE_RECOVER_PER_SESSION = 3;

export type ManualCompactOptions = Pick<TurnCallbacks, "onCompactOccurred" | "onCompactStarted"> & {
  focus?: string;
  replay?: RunTurnOptions["replay"];
};

/** Keep the shared reviewer queue, but resolve the summarizer on the loop whose history is being compacted. A request
 * offered as a cached prefix (see compactionCachedPrefix) is sent through the chat provider after that prefix. */
export function compactionReviewer(self: ConversationLoop, previous?: PreviousCompactionTurn, singleTry?: true): CompactRecapReviewer | undefined {
  const shared = self.deps.memoryReviewer;
  if (!shared) return undefined;
  return {
    review: (task, prompt, options) => {
      const { cachedPrefix, ...rest } = options ?? {};
      return shared.review(task, prompt, {
        ...rest,
        recapCaller: async (text, generation) => {
          if (previous) {
            const { llmSettings, modelOverride } = previous;
            const built = await buildProvider({ ...self.deps, modelOverride }, { fallbackEnabled: false, previous });
            const provider = built instanceof FallbackProvider ? built.primaryRoute() : built;
            return generateTextForRoute(provider, llmSettings, text, generation.systemPrompt, generation.signal, {
              functionId: MODEL_CALL_FUNCTION_IDS.compaction,
              modelOverride,
              outputTokenLimit: generation.maxTokens,
              rejectCutOff: generation.rejectCutOff,
              strictLength: true,
              installedProviderPresets: self.deps.settingsService.get("marketplace").installedProviderPresets,
            });
          }
          if (singleTry) {
            return self.generateCompactionText(text, generation.systemPrompt, generation.signal, generation.maxTokens, generation.rejectCutOff, true);
          }
          return cachedPrefix === undefined
            ? self.generateCompactionText(text, generation.systemPrompt, generation.signal, generation.maxTokens, generation.rejectCutOff)
            : self.generateCompactionTextOnCachedPrefix(
              cachedPrefix as CachedChatRequest, text, generation.systemPrompt, generation.signal, generation.maxTokens,
              generation.rejectCutOff,
            );
        },
      });
    },
  };
}

/**
 * The last chat request, offered to compaction as a cached prefix only when it can really hit the provider's prompt cache:
 * the provider reported cache use for it and the primary route answered it (not a fallback model), compaction runs on the
 * same chat provider, route and cache key (no separate compaction model, which can never share the chat cache), within
 * the cache lifetime, every history row it carried is still held unchanged, and appending a user message keeps its
 * thinking in context (see CachedChatRequest.appendKeepsThinking). Forced recovery follows a request the route refused as
 * too large, and a rate-limit compaction must not spend a second large request, so neither repeats one. Otherwise there is
 * none, and the summary request is today's digest alone.
 */
function withCachedPrefix(cachedPrefix: CompactionCachedPrefix | undefined): { cachedPrefix?: CompactionCachedPrefix } {
  return cachedPrefix === undefined ? {} : { cachedPrefix };
}

function compactionCachedPrefix(self: ConversationLoop, forced = false): CompactionCachedPrefix | undefined {
  const request = self.lastCachedChatRequest;
  if (!request || forced || !self.provider || request.chatProvider !== self.provider || !request.appendKeepsThinking) return undefined;
  const llm = conversationLlmSettings(self);
  const selection = compactionModelSelection(llm, self.deps.settingsService.get("marketplace").installedProviderPresets);
  if (selection.model || selection.unavailableLabel) return undefined;
  if (!providerMatchesActiveChatRuntime(request.provider, llm)) return undefined;
  const budget = contextBudgetForCurrentRuntime(self);
  if (request.identity !== budget.identity || request.params.promptCacheKey !== self.sessionId) return undefined;
  if (Date.now() - request.sentAt > promptCacheLifetimeMs(request.writtenCacheTtl)) return undefined;
  if (!self.history.holdsUnchanged(request.heldRows)) return undefined;
  const prefixTokens = self.projectProviderRequestInput({
    systemPrompt: request.params.systemPrompt,
    messages: request.params.messages,
    toolSchemas: request.params.tools ?? [],
  }).totalTokens;
  return { coveredKeys: request.coveredKeys, prefixTokens, maxInputTokens: budget.usableContext, request };
}

export function compactionInputBudget(self: ConversationLoop, chat: RuntimeContextBudget): Pick<CompactWithBoundaryArgs, "summaryInputTokens" | "summaryMaxTokens" | "summaryPriceSteps" | "summaryMaxPromptBytes"> {
  const llm = conversationLlmSettings(self);
  const presets = self.deps.settingsService.get("marketplace").installedProviderPresets;
  const { model } = compactionModelSelection(llm, presets);
  if (!model) return { ...summaryOutputLimit(chat), ...promptByteLimit(chat), ...(self.provider?.subscriptionRuntime ? {} : summaryPriceSteps(self, llm.provider, chat.model, chat)) };
  const summaryLlm = systemSubagentLlmSettings(self.deps.settingsService, model);
  const route = resolveContextWindowForRoute(summaryLlm, presets, model.model);
  const capacity = {
    usableContext: getModelUsableContext(model.vendor, model.model, route.contextWindow, route.inputLimit),
    preflight: getModelPreflightThreshold(model.vendor, model.model, route.contextWindow, route.inputLimit),
    thresholdSource: getModelPreflightThresholdSource(model.vendor, model.model, route.contextWindow, route.inputLimit),
  };
  return {
    summaryInputTokens: summaryRouteInputLimit(capacity) > summaryRouteInputLimit(chat)
      ? summaryRouteInputLimit(capacity)
      : Math.min(chat.preflight, capacity.preflight),
    summaryMaxTokens: getSummaryOutputLimit(route.contextWindow, route.source),
    ...summaryPriceSteps(self, model.vendor, model.model, route),
  };
}

const promptByteLimit = ({ maxPromptBytes }: Pick<RuntimeContextBudget, "maxPromptBytes">) =>
  maxPromptBytes === undefined ? {} : { summaryMaxPromptBytes: maxPromptBytes };

function summaryPriceSteps(
  self: ConversationLoop, vendor: string, model: string,
  route: Pick<RuntimeContextBudget, "baseUrl" | "reportedPricing" | "reportedPricingEndpoint">,
): Pick<CompactWithBoundaryArgs, "summaryPriceSteps"> {
  const pricing = resolveModelPricing(vendor, model, resolvePricingOverrides(conversationLlmSettings(self).pricingOverrides), {
    ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
    ...(route.reportedPricing !== undefined ? { reported: route.reportedPricing } : {}),
    ...(route.reportedPricingEndpoint !== undefined ? { reportedAt: route.reportedPricingEndpoint } : {}),
  });
  return "rates" in pricing && pricing.rates.tiers ? { summaryPriceSteps: pricing.rates.tiers.map((tier) => tier.afterInputTokens) } : {};
}

/** A subscription that states no window keeps the recap limit: its models are large. */
function summaryOutputLimit(
  budget: Pick<RuntimeContextBudget, "contextWindow" | "contextWindowSource">,
): Pick<CompactWithBoundaryArgs, "summaryMaxTokens"> {
  return budget.contextWindow === undefined
    ? {}
    : { summaryMaxTokens: getSummaryOutputLimit(budget.contextWindow, budget.contextWindowSource) };
}

function summarizerIdentity(self: ConversationLoop, chatIdentity: string): string {
  const { model } = compactionModelSelection(
    conversationLlmSettings(self),
    self.deps.settingsService.get("marketplace").installedProviderPresets,
  );
  return model ? JSON.stringify(model) : chatIdentity;
}

/** How much a request grows before an ineffective automatic compaction is tried again. */
export function compactRearmGrowth(preflight: number): number {
  return Math.max(1_000, Math.floor(preflight * 0.25));
}

function summaryRouteInputLimit(budget: Pick<RuntimeContextBudget, "usableContext" | "preflight" | "thresholdSource">): number {
  return budget.thresholdSource === "tpm-capped"
    || budget.thresholdSource === "runtime-override" || budget.thresholdSource === "dev-env-override"
    ? Math.min(budget.usableContext, budget.preflight)
    : budget.usableContext;
}

async function compactAfterModelSwitch(
  self: ConversationLoop,
  args: CompactWithBoundaryArgs,
  chat: RuntimeContextBudget,
  previous: PreviousCompactionTurn | undefined,
): Promise<CompactWithBoundaryResult> {
  if (!previous || summaryRouteInputLimit(previous.budget) <= summaryRouteInputLimit(chat)) {
    return compactWithBoundary(args);
  }
  const selection = compactionModelSelection(
    conversationLlmSettings(self),
    self.deps.settingsService.get("marketplace").installedProviderPresets,
  );
  if (selection.model || selection.unavailableLabel) return compactWithBoundary(args);
  const memoryReviewer = compactionReviewer(self, previous);
  if (!memoryReviewer) return compactWithBoundary(args);
  try {
    const result = await compactWithBoundary({
      ...args,
      memoryReviewer,
      cachedPrefix: undefined,
      summaryInputTokens: summaryRouteInputLimit(previous.budget),
      summaryMaxTokens: summaryOutputLimit(previous.budget).summaryMaxTokens,
      summaryMaxPromptBytes: previous.budget.maxPromptBytes,
      summaryPriceSteps: undefined,
      ...(previous.route ? summaryPriceSteps(self, previous.vendor, previous.budget.model, previous.budget) : {}),
      requireStructuredSummary: true,
    });
    self.lastCompactionTurn = undefined;
    return result;
  } catch {
    // A stopped summary keeps the route for the next send.
    args.abortSignal?.throwIfAborted();
    self.lastCompactionTurn = undefined;
    log.debug("Previous model compaction was unavailable; using the active compaction route");
  }
  return compactWithBoundary(args);
}

export async function manualCompact(self: ConversationLoop, callbacks?: ManualCompactOptions): Promise<{
    compacted: boolean;
    compactedAt: string | null;
    summary: string;
    removedMessageCount: number;
  }> {
    if (self.isCompacting) {
      return {
        compacted: false,
        compactedAt: null,
        summary: t("be_conversationLoop.manualCompactAlreadyRunning"),
        removedMessageCount: 0,
      };
    }

    const controller = new AbortController();
    const turnSignal = self.currentAbortController?.signal;
    const abortSignal = turnSignal ? AbortSignal.any([turnSignal, controller.signal]) : controller.signal;
    const sessionEpoch = self.sessionEpoch;
    const sessionId = self.sessionId;
    self.manualCompactionAbortController = controller;
    self.isCompacting = true;
    try {
      abortSignal.throwIfAborted();
      if (self.isSessionTransitioning()) throw new Error("session transition in progress");
      if (self.providerPending) await raceWithAbort(self.whenProviderReady(), abortSignal);
      abortSignal.throwIfAborted();
      if (!self.provider) {
        return {
          compacted: false,
          compactedAt: null,
          summary: t("be_conversationLoop.manualCompactNoProvider"),
          removedMessageCount: 0,
        };
      }
      const memoryReviewer = compactionReviewer(self);
      if (!memoryReviewer) {
        log.warn("manualCompact skipped: common Memory Reviewer is unavailable");
        return {
          compacted: false,
          compactedAt: null,
          summary: t("be_conversationLoop.manualCompactFailed", {
            message: "Memory reviewer is unavailable",
          }),
          removedMessageCount: 0,
        };
      }
      const runtimeBudget = contextBudgetForCurrentRuntime(self);
      const { preflight } = runtimeBudget;
      const wireRoute = wireEstimateRoute(self, runtimeBudget);
      const preserveRecentTokens = Math.max(1_000, Math.floor(preflight * 0.4));
      // Prepare only the kept prefix. The live tail and its quote evidence survive a refusal or cancellation.
      const replay = callbacks?.replay;
      const messagesBefore = self.history.getMessages().slice(0, replay?.from);
      const scope = self.resolveToolScope("");
      const toolSchemas = self.rebuildToolSchemas(scope);
      const projectionContext = self.createRequestProjectionContext(scope, null, undefined, toolSchemas);
      const requestProjection = projectionContext.estimateCurrent(messagesBefore);

      callbacks?.onCompactStarted?.({
        triggerSource: "manual",
        estimatedBefore: requestProjection.totalTokens,
        preflight,
      });
      await self.fireLifecycleEvent("PreCompact", {
        reason: "manual",
        tokenEstimate: requestProjection.totalTokens,
      });
      abortSignal.throwIfAborted();
      const messagesBeforeCount = messagesBefore.length;
      const tokensBefore = requestProjection.totalTokens;
      const compactNum = self.compactNum + 1;
      const result = await compactAfterModelSwitch(self, {
        messages: messagesBefore,
        buildProviderMessages: (messages) => self.buildProviderMessages(messages, sessionId, { hostParts: false }),
        memoryReviewer,
        preserveRecentTokens,
        preserveRecentTurns: DEFAULT_PRESERVE_RECENT_TURNS,
        compactNum,
        sessionId,
        preflightTokens: preflight,
        wireRoute,
        contextWindow: runtimeBudget.contextWindow ?? runtimeBudget.usableContext,
        ...compactionInputBudget(self, runtimeBudget),
        ...(replay ? {} : withCachedPrefix(compactionCachedPrefix(self))),
        prefixCheckedThinking: routePrefixChecksThinking(self),
        abortSignal,
        ...(callbacks?.focus !== undefined ? { focus: callbacks.focus } : {}),
      }, runtimeBudget, tokensBefore >= preflight ? self.lastCompactionTurn : undefined);
      abortSignal.throwIfAborted();
      if (self.sessionEpoch !== sessionEpoch) throw new Error("session changed");

      if (result.status === CompressionStatus.NOOP) {
        return {
          compacted: false,
          compactedAt: null,
          // NOOP means nothing lies outside the preserved recent tail (the larger of the turn floor and the token budget),
          // not a message count. historyTokens is the message-only estimate the split used, not the request projection.
          summary: t("be_conversationLoop.manualCompactNoop", {
            historyTokens: result.estimatedAfter.toLocaleString("en-US"),
            turns: DEFAULT_PRESERVE_RECENT_TURNS,
            keepTokens: preserveRecentTokens.toLocaleString("en-US"),
          }),
          removedMessageCount: 0,
        };
      }

      await applyBoundaryToSession(self,
        result,
        "manual",
        requestProjection.totalTokens,
        callbacks,
        messagesBefore.length,
        messagesBefore,
        projectionContext,
        abortSignal,
        replay?.accept,
      );

      if (self.sessionEpoch === sessionEpoch) {
        // The person shortened it: if it is still too long, the next message may be shortened automatically again.
        self.contextErrorPending = false;
        self.contextErrorRecoveryCount = 0;
        self.recoveryExhausted = false;
        const committedHistory = self.history.getMessages();
        void Promise.resolve(
          self.deps.memoryManager?.sessions.saveSession(sessionId, committedHistory),
        ).catch((err: unknown) => {
          log.warn("manualCompact saveSession failed: %s", (err as Error).message);
        });
        if (!abortSignal.aborted) {
          await self.fireLifecycleEvent("PostCompact", {
            reason: "manual",
            messagesBefore: messagesBeforeCount,
            messagesAfter: committedHistory.length,
            tokensBefore,
            tokensAfter: self.lastContextInputTokens,
          });
        }
      }

      const compactedAt = result.boundary?.createdAt ?? new Date().toISOString();
      const summary = result.status === CompressionStatus.CONTENT_TRUNCATED
        ? t("be_conversationLoop.manualCompactSummaryTruncated", { count: result.removedCount })
        : result.status === CompressionStatus.REDUCED_INSUFFICIENT_FORCED
        ? t("be_conversationLoop.manualCompactSummaryForced", { count: result.removedCount, num: compactNum })
        : t("be_conversationLoop.manualCompactSummarySummarized", { count: result.newHistory[0]?.meta?.checkpointMeta?.summaryCounts?.summarized ?? result.removedCount, num: compactNum });
      return {
        compacted: true,
        compactedAt,
        summary,
        removedMessageCount: result.removedCount,
      };
    } catch (err) {
      log.error("manualCompact failed: %s", (err as Error).message);
      // Return a safe failure instead of rejecting IPC; callers show the compact error.
      // The named refusal carries the model; its own message is fixed English.
      const message = err instanceof RetiredModelError
        ? t("app.retiredModelNoticeTitle", { model: err.model })
        : err instanceof IncompleteSummaryError || err instanceof CutOffAnswerError ? t("be_conversationLoop.summaryIncomplete")
        : (err as Error).message;
      return {
        compacted: false,
        compactedAt: null,
        summary: t("be_conversationLoop.manualCompactFailed", { message }),
        removedMessageCount: 0,
      };
    } finally {
      if (self.manualCompactionAbortController === controller) self.manualCompactionAbortController = null;
      self.isCompacting = false;
    }
  }

/**
 * Before the rewrite drops rows, hand the user rows it drops to memory capture for one bounded harvest. Queuing is all
 * that happens here: the harvest runs later in the capture queue, so it can never fail or delay the compaction.
 */
function queueMemoryHarvest(
  self: ConversationLoop,
  sessionId: string,
  messagesBefore: readonly import("../llm/types.js").GenericMessage[],
  newHistory: readonly import("../llm/types.js").GenericMessage[],
): void {
  const enqueueHarvest = self.deps.memoryCaptureService?.enqueueHarvest;
  if (!enqueueHarvest) return;
  try {
    const kept = new Set(newHistory.flatMap((message) => message.meta?.messageId ? [message.meta.messageId] : []));
    const messageIds = messagesBefore.flatMap((message) =>
      message.role === "user" && message.meta?.messageId && !kept.has(message.meta.messageId) ? [message.meta.messageId] : []);
    if (messageIds.length > 0) enqueueHarvest.call(self.deps.memoryCaptureService, { sessionId, messageIds });
  } catch (error) {
    log.warn(`applyBoundaryToSession: memory harvest was not queued — ${(error as Error).message}`);
  }
}

export async function applyBoundaryToSession(
  self: ConversationLoop,
    result: import("../structured-compact.js").CompactWithBoundaryResult,
    trigger: "auto-compact" | "manual",
    estimatedBefore: number,
    callbacks: TurnCallbacks | undefined,

    prevMessageCount: number,
    messagesBefore: import("../llm/types.js").GenericMessage[],
    projectionContext: RequestProjectionContext,
    abortSignal?: AbortSignal,
    acceptReplay?: () => void,
  ): Promise<void> {
    const sessionId = self.sessionId;
    self.unusableSummary = undefined;
    self.compactionHold = undefined;
    queueMemoryHarvest(self, sessionId, messagesBefore, result.newHistory);
    // The rewrite below drops the first request from the transcript; an untitled conversation keeps the title it gave.
    try {
      await self.deps.memoryManager.sessions.keepTranscriptTitle(sessionId, messagesBefore);
    } catch (titleErr) {
      log.warn(`applyBoundaryToSession: conversation title was not kept — ${(titleErr as Error).message}`);
    }
    if (result.boundary === null) {
      const compactNum = self.compactNum + 1;
      try {
        await self.deps.memoryManager.sessions.saveCheckpointSnapshot(sessionId, compactNum, messagesBefore);
      } catch (snapshotErr) {
        log.warn(`applyBoundaryToSession: saveCheckpointSnapshot failed — ${(snapshotErr as Error).message}`);
      }
      abortSignal?.throwIfAborted();
      acceptReplay?.();
      self.compactNum += 1;
      const ownAddresses = carriedOwnAddressMeta(messagesBefore, sessionId);
      let truncated = contentTruncatedHistoryWithContextCarrier({
        messages: result.newHistory,
        compactNum: self.compactNum,
        trigger,
        removedCount: result.removedCount,
        estimatedAfter: result.estimatedAfter,
        freedTokens: Math.max(0, estimatedBefore - result.estimatedAfter),
        ...(result.truncatedDir !== undefined ? { truncatedDir: result.truncatedDir } : {}),
        ownAddresses,
      });
      self.history.clear();
      self.history.restore(truncated.history);
      const contextTokensAfter = projectionContext.estimateCurrent().totalTokens;
      const freedTokens = Math.max(0, estimatedBefore - contextTokensAfter);
      truncated = contentTruncatedHistoryWithContextCarrier({
        messages: result.newHistory,
        compactNum: self.compactNum,
        trigger,
        removedCount: result.removedCount,
        freedTokens,
        estimatedAfter: contextTokensAfter,
        ...(result.truncatedDir !== undefined ? { truncatedDir: result.truncatedDir } : {}),
        ownAddresses,
      });
      self.history.clear();
      self.history.restore(truncated.history);
      self.cumulativeUsage = {
        ...self.cumulativeUsage,
        inputTokens: truncated.contextTokensAfter,
      };
      self.lastContextInputTokens = truncated.contextTokensAfter;
      self.lastContextInputProjectionTokens = truncated.contextTokensAfter;
      try {
        const { usableContext: usable } = contextBudgetForCurrentRuntime(self);
        const ctxUsageAtTrigger = usable > 0 ? Math.min(1.0, estimatedBefore / usable) : 0;
        const checkpointEntry: import("../../memory/session-repository.js").Checkpoint = {
          id: crypto.randomUUID(),
          triggeredAt: truncated.createdAt,
          trigger,
          ctxUsageAtTrigger,
          summary: t("be_conversationLoop.contentTruncatedSummary", { count: result.removedCount }),
          messageCountAtTrigger: prevMessageCount,
          compactNum: self.compactNum,
        };
        const existingMeta = self.deps.memoryManager.sessions.loadSessionMetadata(sessionId) ?? {};
        const updatedMeta = self.deps.memoryManager.sessions.appendCheckpoint(existingMeta, checkpointEntry);
        await self.deps.memoryManager.sessions.saveSessionMetadata(sessionId, updatedMeta);
      } catch (storageErr) {
        log.warn(`applyBoundaryToSession: content-truncated checkpoint persist failed — ${(storageErr as Error).message}`);
      }
      if (abortSignal?.aborted) return;
      callbacks?.onCompactOccurred?.({
        removedMessages: result.removedCount,
        freedTokens,
        trigger,
        compactNum: self.compactNum,
        summary: t("be_conversationLoop.contentTruncatedSummary", { count: result.removedCount }),
        estimatedAfter: truncated.contextTokensAfter,
        compactStatus: result.status,
        ...(result.truncatedDir !== undefined ? { truncatedDir: result.truncatedDir } : {}),
      });
      return;
    }

    // Snapshot failure is non-fatal to compaction; branching reports the missing snapshot when used.
    try {
      await self.deps.memoryManager.sessions.saveCheckpointSnapshot(
        sessionId,
        result.boundary.compactNum,
        messagesBefore,
      );
    } catch (snapshotErr) {
      log.warn(`applyBoundaryToSession: saveCheckpointSnapshot failed — ${(snapshotErr as Error).message}`);
    }
    abortSignal?.throwIfAborted();
    acceptReplay?.();
    self.compactNum = result.boundary.compactNum;

    const preamble = renderBoundaryAsPreamble(result.boundary);
    let compactedHistory = compactedHistoryWithContextCarrier(result.newHistory, result.estimatedAfter);
    self.history.clear();
    self.history.restore(compactedHistory);
    const contextTokensAfter = projectionContext.estimateCurrent().totalTokens;
    compactedHistory = compactedHistoryWithContextCarrier(result.newHistory, contextTokensAfter);
    self.history.clear();
    self.history.restore(compactedHistory);
    self.cumulativeUsage = {
      inputTokens: contextTokensAfter,
      outputTokens: self.cumulativeUsage.outputTokens,
      ...(self.cumulativeUsage.cacheReadTokens !== undefined && { cacheReadTokens: 0 }),
      ...(self.cumulativeUsage.cacheWriteTokens !== undefined && { cacheWriteTokens: 0 }),
    };
    self.lastContextInputTokens = contextTokensAfter;
    self.lastContextInputProjectionTokens = contextTokensAfter;

    // Checkpoint usage divides by usable context after reservations.
    try {
      const { usableContext: usable } = contextBudgetForCurrentRuntime(self);
      const ctxUsageAtTrigger = usable > 0 ? Math.min(1.0, estimatedBefore / usable) : 0;
      const checkpointEntry: import("../../memory/session-repository.js").Checkpoint = {
        id: crypto.randomUUID(),
        triggeredAt: result.boundary.createdAt,
        trigger,
        ctxUsageAtTrigger,
        summary: preamble,
        messageCountAtTrigger: prevMessageCount,
        compactNum: self.compactNum,
      };
      const existingMeta = self.deps.memoryManager.sessions.loadSessionMetadata(sessionId) ?? {};
      const updatedMeta = self.deps.memoryManager.sessions.appendCheckpoint(existingMeta, checkpointEntry);
      await self.deps.memoryManager.sessions.saveSessionMetadata(sessionId, {
        ...updatedMeta,
        summaryPreamble: preamble,
      });
    } catch (storageErr) {
      log.warn(`applyBoundaryToSession: checkpoint persist failed — ${(storageErr as Error).message}`);
    }

    if (abortSignal?.aborted) return;
    const summaryCounts = result.newHistory[0]?.meta?.checkpointMeta?.summaryCounts;
    callbacks?.onCompactOccurred?.({
      removedMessages: result.removedCount,
      freedTokens: Math.max(0, estimatedBefore - contextTokensAfter),
      estimatedAfter: contextTokensAfter,
      trigger,
      summary: preamble,
      compactNum: self.compactNum,
      compactStatus: result.status,
      ...(summaryCounts !== undefined ? { summaryCounts } : {}),
      ...(result.truncatedDir !== undefined ? { truncatedDir: result.truncatedDir } : {}),
    });
  }

// Trace counts and decisions only, never prompt or message content.
function tracePreflightGuard(
  self: ConversationLoop,
  outcome: "skipped" | "not-reached" | "fired",
  reason: string,
  extra?: Record<string, unknown>,
): void {
  self.tracer.step("PREFLIGHT_GUARD", { outcome, reason, ...extra });
}

/** Pair the local projection with the provider-calibrated context fill; cumulative billing is not context pressure. */
function calibratedContextTokens(self: ConversationLoop, estimated: number): number {
  if (self.lastContextInputTokens <= 0) return estimated;
  if (self.lastContextInputProjectionTokens <= 0) return self.lastContextInputTokens;
  return tokensFromCount(
    self.lastContextInputTokens, self.lastContextInputProjectionTokens, Math.max(estimated, self.lastContextInputProjectionTokens),
  );
}

/**
 * What is held against the threshold: this model's own count where a complete one exists, else the larger of the estimate and the count.
 * A count is taken as incomplete below half of its estimate; one that leaves out less than that cannot be told from a light count and decides.
 * A count whose request is not known, after a model change or in a resumed conversation, belongs to another model or content and does not decide.
 */
export function requestPressure(self: ConversationLoop, estimated: number): number {
  if (self.lastContextInputProjectionTokens <= 0) return estimated;
  const counted = calibratedContextTokens(self, estimated);
  const complete = self.lastContextInputTokens >= self.lastContextInputProjectionTokens * COUNT_PER_ESTIMATE.min;
  return complete ? counted : Math.max(estimated, counted);
}

/**
 * The turn-boundary tool-result clear (see clearAgedToolResults), run just before the turn-start preflight guard so a
 * pass that brings the request back under the threshold replaces a compaction. It is a context-management rewrite like
 * compaction, so it follows the same switches, and it reads the same pressure the guard does. The provider cache counts as
 * lapsed when the last request it reported cache use for was sent longer ago than its lifetime, or there is none. After a pass the calibrated fill is reset to the new
 * projection, as compaction does, so the guard does not compact on the last provider report from before the clear.
 */
export function clearAgedToolResultsAtTurnStart(
  self: ConversationLoop,
  projectionContext: RequestProjectionContext,
  callbacks?: TurnCallbacks,
): void {
  if (!self.isAutoCompactEnabled() || self.deps.disableSessionPersistence || self.isCompacting) return;
  const { preflight } = contextBudgetForCurrentRuntime(self);
  if (preflight <= 0) return;
  const estimated = projectionContext.estimateCurrent().totalTokens;
  const pass = clearAgedToolResults(self.history, {
    requestTokens: requestPressure(self, estimated),
    preflight,
    armedAbove: self.toolResultClearArmedAbove,
    // No request with reported cache use since the session started or resumed: nothing is known to be cached.
    cacheLapsed: self.promptCacheWarmUntil === undefined || Date.now() > self.promptCacheWarmUntil,
  });
  self.toolResultClearArmedAbove = pass.armedAbove;
  if (pass.cleared === 0) return;
  const after = projectionContext.estimateCurrent().totalTokens;
  self.lastContextInputTokens = after;
  self.lastContextInputProjectionTokens = after;
  try {
    callbacks?.onDecision?.({ kind: "tool_result.clear", branch: "turn-start", data: { cleared: pass.cleared, freedTokens: pass.freedTokens } });
  } catch {
    // Decision reporting is observational.
  }
}

/** Where the fit step stops, as a share of the threshold: far enough under it that the next request, which adds a
 * reply and a new message or round, does not cross it again and compact once more. */
const STUB_FIT_TARGET_SHARE = 0.9;

/**
 * Compaction keeps the most recent tool rounds verbatim, and a few cap-sized rounds alone can exceed the window. When
 * the request is still at or over the compaction threshold, results (protected or not) become retrievable stubs until
 * it is at or under STUB_FIT_TARGET_SHARE of it: each call keeps its result row and recovery id, so no pair is broken
 * and nothing is dropped. A non-positive threshold gives no target, so nothing is stubbed.
 */
/**
 * Whether the current route binds replayed thinking to everything before it: the last request's reasoning control, if it
 * went to the current route. Unknown counts as checked: keeping a block back costs reasoning, a broken prefix fails the
 * request.
 */
export function routePrefixChecksThinking(self: ConversationLoop): boolean {
  const last = self.lastRequestReasoning;
  const kind = last?.identity === contextBudgetForCurrentRuntime(self).identity ? last.kind : undefined;
  return claudeThinkingIsAdaptive(kind) !== false;
}

function stubToolResultsToFit(self: ConversationLoop, projectionContext: RequestProjectionContext, threshold: number): string[] {
  if (threshold <= 0 || projectionContext.estimateCurrent().totalTokens < threshold) return [];
  const target = Math.floor(threshold * STUB_FIT_TARGET_SHARE);
  const stubbed = self.history.stubLargestToolResultsUntil(
    () => projectionContext.estimateCurrent().totalTokens <= target, { prefixCheckedThinking: routePrefixChecksThinking(self) },
  );
  if (stubbed.length === 0) return stubbed;
  const after = projectionContext.estimateCurrent().totalTokens;
  self.lastContextInputTokens = after;
  self.lastContextInputProjectionTokens = after;
  log.info(`preflight: stubbed ${stubbed.length} tool result(s) to fit at or under ${target} tokens — estimatedAfter=${after}`);
  return stubbed;
}

export async function runPreflightGuard(
  self: ConversationLoop,
    projectionContext: RequestProjectionContext,
    abortSignal?: AbortSignal,
    callbacks?: TurnCallbacks,
    options?: PreflightGuardOptions,
  ): Promise<boolean> {
    // Pending recovery bypasses compact-off once per cycle, within the per-session recovery budget.
    // Exhaustion blocks repeated API spending until a clean turn re-arms recovery.
    const overRecoveryBudget = self.contextErrorRecoveryCount >= MAX_FORCE_RECOVER_PER_SESSION;
    const forceRecover = self.contextErrorPending && !overRecoveryBudget;
    const forceRateLimit = options?.forceReason === "rate-limit";
    const forceImageCount = options?.forceReason === "image-count";
    if (self.contextErrorPending && overRecoveryBudget) {
      log.warn(
        `preflight: force-recover BUDGET EXHAUSTED (count=${self.contextErrorRecoveryCount}/${MAX_FORCE_RECOVER_PER_SESSION}) — blocking all compact API calls`,
      );
      // Recovery exhaustion blocks both forced and normal compact calls; threshold fallthrough would bypass the cap.
      self.contextErrorPending = false;
      self.recoveryExhausted = true;
      callbacks?.onRecoveryExhausted?.();
      tracePreflightGuard(self, "skipped", "recovery-budget-exhausted", {
        contextErrorRecoveryCount: self.contextErrorRecoveryCount,
      });
      return false;
    }
    if (self.recoveryExhausted) {
      log.warn("preflight: recoveryExhausted — all compact API calls blocked until normal turn completes");
      tracePreflightGuard(self, "skipped", "recovery-exhausted");
      return false;
    }
    if (!forceRecover && !forceRateLimit && !self.isAutoCompactEnabled()) {
    log.debug("runPreflightGuard: skipped (autoCompact setting OFF)");
      tracePreflightGuard(self, "skipped", "auto-compact-disabled");
      return false;
    }
    if (self.isCompacting) {
      log.info("preflight: SKIPPED — isCompacting lock held (concurrent turn race avoided)");
      tracePreflightGuard(self, "skipped", "concurrent-compaction-lock");
      return false;
    }
    if (!self.provider) {
      tracePreflightGuard(self, "skipped", "no-provider");
      return false;
    }

    const memoryReviewer = compactionReviewer(self);
    if (!memoryReviewer) {
      log.warn("preflight: compact skipped because common Memory Reviewer is unavailable");
      tracePreflightGuard(self, "skipped", "memory-reviewer-unavailable");
      return false;
    }

    const runtimeBudget = contextBudgetForCurrentRuntime(self);
    const { preflight, identity, thresholdSource, contextWindowSource, inputLimitSource, inputLimit, catalogEntry } = runtimeBudget;
    const wireRoute = wireEstimateRoute(self, runtimeBudget);
    if (!forceRecover && !forceRateLimit && preflight <= 0) {
      tracePreflightGuard(self, "skipped", "invalid-preflight-threshold", {
        threshold: preflight, thresholdSource, contextWindowSource, inputLimitSource, inputLimit, catalogEntry, model: identity,
      });
      return false;
    }

    const sessionId = self.sessionId;
    const messagesBefore = self.history.getMessages();
    const requestProjection = projectionContext.estimateCurrent();
    const estimated = requestProjection.totalTokens;
    const contextTokensIn = calibratedContextTokens(self, estimated);
    const pressure = requestPressure(self, estimated);
    if (!forceRecover && !forceRateLimit && !forceImageCount && pressure < preflight) {
      tracePreflightGuard(self, "not-reached", "below-threshold", {
        threshold: preflight, thresholdSource, contextWindowSource, inputLimitSource, inputLimit, catalogEntry, model: identity, estimated, contextTokensIn,
      });
      return false;
    }
    const summarizer = summarizerIdentity(self, identity);
    if (!forceRecover && !forceRateLimit && self.unusableSummary?.summarizer === summarizer && pressure < self.unusableSummary.armedAbove) {
      tracePreflightGuard(self, "skipped", "summary-unusable", { threshold: preflight, armedAbove: self.unusableSummary.armedAbove, estimated, contextTokensIn });
      return false;
    }
    const hold = self.compactionHold;
    if (!forceRecover && !forceRateLimit && !forceImageCount && hold?.identity === identity && estimated < hold.armedAbove) {
      tracePreflightGuard(self, "skipped", "little-added", { threshold: preflight, armedAbove: hold.armedAbove, estimated, contextTokensIn });
      return false;
    }
    // Rows of a read may still be on their way to the disk; none of them may meet a history that was rewritten meanwhile.
    await self.activeTurnJournal?.settled();
    const triggerSource: Exclude<CompactTriggerSource, "manual"> = forceRecover
      ? "force-recover"
      : forceRateLimit
        ? "rate-limit"
        : forceImageCount
          ? "image-count"
          : estimated >= preflight
          ? "estimate"
          : "context-tokens";
    tracePreflightGuard(self, "fired", triggerSource, {
      threshold: preflight, thresholdSource, contextWindowSource, inputLimitSource, inputLimit, catalogEntry, model: identity, estimated, contextTokensIn,
    });

    // The threshold in the measure of the estimate, which is all a shortened history can be sized with.
    const thresholdEstimate = pressure > 0 ? Math.floor(preflight * estimated / pressure) : preflight;
    // A request that was refused as too long, maybe below the threshold, says the limit is lower than this one's size.
    const recoveryTarget = Math.max(1, Math.floor(estimated / COUNT_PER_ESTIMATE.max));
    const preflightEstimate = !forceRecover ? thresholdEstimate
      : thresholdEstimate > 0 ? Math.min(thresholdEstimate, recoveryTarget) : recoveryTarget;
    // Where instructions, tools and protected rounds fill most of the threshold, a shortening each turn would cost a wait and free little.
    // One that ends at the threshold is due again a quarter above it, which is all of the usable context.
    const holdUntilGrown = () => {
      const after = projectionContext.estimateCurrent().totalTokens;
      self.compactionHold = { identity, armedAbove: after + compactRearmGrowth(thresholdEstimate) };
    };
    self.isCompacting = true;
    // Notify before blocking summary generation so the renderer can show compact progress.
    callbacks?.onCompactStarted?.({
      triggerSource,
      estimatedBefore: estimated,
      preflight,
    });
    try {
      log.info(
        `preflight: TRIGGER — source=${triggerSource} estimated=${estimated} contextTokensIn=${contextTokensIn} preflight=${preflight} (model=${identity}) → LLM compact #${self.compactNum + 1}`,
      );
      // Reduce token preservation under pressure; forced recovery uses zero token preserve but retains the turn floor.
      const usagePct = preflight > 0 ? pressure / preflight : 0;
      const basePreserveRecentTokens = forceRecover || forceRateLimit || forceImageCount || usagePct >= 1.0
        ? 0
        : usagePct >= 0.8
          ? Math.max(1_000, Math.floor(preflight * 0.2))
          : Math.max(1_000, Math.floor(preflight * 0.4));
      const latestMessage = messagesBefore.at(-1);
      const currentUserPreserveTokens = latestMessage?.role === "user"
        ? Math.max(1, estimateMessagesTokens([latestMessage], wireRoute))
        : 0;
      // Preserve the just-entered question verbatim even during forced recovery.
      const preserveRecentTokens = Math.max(basePreserveRecentTokens, currentUserPreserveTokens);
      // Fewer tool rounds than are kept would keep the whole conversation; a recovery then shortens the turns before this one.
      const byToolRounds = options?.intraTurn === true && !(forceRecover
        && messagesBefore.filter((message) => message.role === "assistant" && message.toolCalls?.length).length < DEFAULT_PRESERVE_RECENT_TURNS);
      // PreCompact is observe-only; a hook cannot veto compaction.
      await self.fireLifecycleEvent("PreCompact", {
        reason: "auto-compact",
        tokenEstimate: estimated,
      });
      const messagesBeforeCount = messagesBefore.length;
      const tokensBefore = estimated;
      const compactResult = await compactAfterModelSwitch(self, {
        messages: messagesBefore,
        buildProviderMessages: (messages) => self.buildProviderMessages(messages, sessionId, { hostParts: false }),
        memoryReviewer,
        preserveRecentTokens,
        preserveRecentTurns: DEFAULT_PRESERVE_RECENT_TURNS,
        // In-turn preservation counts tool rounds; a user-turn floor would prevent all reduction.
        ...(byToolRounds ? { preserveUnit: "tool-rounds" as const } : {}),
        // Recovery from an overflow keeps no schedule run verbatim, so a conversation held up by runs can still shrink.
        ...(forceRecover ? { keepRecentScheduleRuns: 0 } : {}),
        compactNum: self.compactNum + 1,
        sessionId,
        // The summary request goes to the same model, so after a refusal it has to be smaller too.
        preflightTokens: forceRecover ? preflightEstimate : preflight,
        wireRoute,
        // A rate limit must not be answered with a second large request.
        ...(forceRateLimit ? { smallSummary: true, summaryInputTokens: Math.min(preflight > 0 ? preflight : recoveryTarget, recoveryTarget) } : {}),
        contextWindow: runtimeBudget.contextWindow ?? runtimeBudget.usableContext,
        ...compactionInputBudget(self, runtimeBudget),
        ...withCachedPrefix(compactionCachedPrefix(self, forceRecover || forceRateLimit)),
        prefixCheckedThinking: routePrefixChecksThinking(self),
        ...(abortSignal !== undefined && { abortSignal }),
        preserveFromMessageId: byToolRounds ? undefined : options?.turnStartMessageId,
      }, runtimeBudget, !forceRecover && options?.turnStartMessageId !== undefined ? self.lastCompactionTurn : undefined);

      if (compactResult.status === CompressionStatus.NOOP) {
        self.lastContextInputTokens = contextTokensIn;
        self.lastContextInputProjectionTokens = estimated;
        // Nothing outside the protected rounds to summarize; their largest results can still become stubs.
        const stubbed = stubToolResultsToFit(self, projectionContext, preflightEstimate);
        holdUntilGrown();
        if (stubbed.length > 0) {
          self.tracer.step("COMPACTION_RESULT", { status: "stubbed", triggerSource, stubbedResults: stubbed.length });
          return true;
        }
        log.info("preflight: LLM compact returned NOOP (history within preserveRecentTokens) — no mutation");
        self.tracer.step("COMPACTION_RESULT", { status: "noop", triggerSource });
        // No applied boundary means no PostCompact notification.
        return false;
      }

      // Boundary application emits the compact event once; a second event duplicates the divider.
      await applyBoundaryToSession(self,
        compactResult,
        "auto-compact",
        estimated,
        callbacks,
        messagesBefore.length,
        messagesBefore,
        projectionContext,
      );

      // The summary cannot shrink the protected recent rounds; their largest results become stubs if still too big.
      const stubbed = stubToolResultsToFit(self, projectionContext, preflightEstimate);
      holdUntilGrown();
      log.info(
        `preflight: APPLIED — removed=${compactResult.removedCount} estimatedAfter=${compactResult.estimatedAfter} compactNum=${self.compactNum} stubbedResults=${stubbed.length}`,
      );
      self.tracer.step("COMPACTION_RESULT", {
        status: "applied",
        triggerSource,
        removedCount: compactResult.removedCount,
        estimatedAfter: compactResult.estimatedAfter,
        compactNum: self.compactNum,
        stubbedResults: stubbed.length,
      });
      // PostCompact observes counts after boundary mutation and cannot veto the result.
      await self.fireLifecycleEvent("PostCompact", {
        reason: "auto-compact",
        messagesBefore: messagesBeforeCount,
        messagesAfter: self.history.getMessages().length,
        tokensBefore,
        tokensAfter: self.lastContextInputTokens,
      });
      return true;
    } catch (err) {
      // Failed compaction leaves history and the chat turn intact; report a nonterminal maintenance notice.
      log.warn(`preflight: LLM compact failed — ${(err as Error).message}. Delegating to context_error safety net.`);
      self.tracer.step("COMPACTION_RESULT", { status: "error", triggerSource, message: (err as Error).message });
      // The same model would most likely fail the same way again, at the price of two requests a turn: wait for growth or another model.
      if (err instanceof CutOffAnswerError || err instanceof IncompleteSummaryError) {
        self.unusableSummary = { summarizer, armedAbove: pressure + compactRearmGrowth(preflight) };
      }
      if (!abortSignal?.aborted) callbacks?.onError?.("Automatic compaction failed", undefined, undefined, "compaction");
      return false;
    } finally {
      self.isCompacting = false;
      // Finally clears recovery and charges every attempt, including throws and no-ops, to prevent infinite retry.
      if (forceRecover) {
        self.contextErrorPending = false;
        self.contextErrorRecoveryCount += 1;
      }
    }
  }

// Compact and content-truncated histories carry their post-compact context size on checkpoint metadata.
function compactedHistoryWithContextCarrier(
  messages: GenericMessage[],
  contextTokensAfter: number,
): GenericMessage[] {
  let contextCarrierAttached = false;
  return messages.map((message) => {
    const meta = message.meta;
    if (!meta) return message;
    const nextMeta: MessageMeta = { ...meta };
    delete nextMeta.turnSummary;
    if (!contextCarrierAttached && nextMeta.checkpointMeta) {
      nextMeta.checkpointMeta = {
        ...nextMeta.checkpointMeta,
        contextTokensAfter,
      };
      contextCarrierAttached = true;
    }
    return { ...message, meta: nextMeta };
  });
}

function contentTruncatedHistoryWithContextCarrier(params: {
  messages: GenericMessage[];
  compactNum: number;
  trigger: "auto-compact" | "manual";
  removedCount: number;
  freedTokens: number;
  estimatedAfter: number;
  truncatedDir?: string;
  ownAddresses: Pick<MessageMeta, "typedOwnAddresses">;
}): { history: GenericMessage[]; contextTokensAfter: number; createdAt: string } {
  const createdAt = new Date().toISOString();
  const checkpointContent = `[compact #${params.compactNum}: content truncated]`;
  const checkpoint: GenericMessage = {
    role: "user",
    content: checkpointContent,
    meta: {
      compactBoundary: true,
      ...params.ownAddresses,
      compactNum: params.compactNum,
      removedCount: params.removedCount,
      compactedAt: createdAt,
      createdAt: new Date(createdAt).getTime(),
      checkpointMeta: {
        removedMessages: params.removedCount,
        freedTokens: params.freedTokens,
        compactNum: params.compactNum,
        trigger: params.trigger,
        compactStatus: CompressionStatus.CONTENT_TRUNCATED,
        summary: t("be_conversationLoop.contentTruncatedSummary", { count: params.removedCount }),
        ...(params.truncatedDir !== undefined ? { truncatedDir: params.truncatedDir } : {}),
      },
    },
  };
  const contextTokensAfter = params.estimatedAfter + estimateMessagesTokens([checkpoint]);
  return {
    history: compactedHistoryWithContextCarrier([checkpoint, ...params.messages], contextTokensAfter),
    contextTokensAfter,
    createdAt,
  };
}
