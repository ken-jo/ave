/**
 * Vercel AI SDK wire adapter for API-backed providers. The OpenAI factory
 * applies its shared request policy before invoking this transport.
 *
 * Bundles the GenericMessage↔ModelMessage mapper, fullStream→StreamEvent
 * mapper, and AI-SDK-error→ClassifiedError mapper in this module: all three
 * exist solely to serve VercelUnifiedProvider below and have no other
 * consumer — splitting them into separate files was a filing label, not a
 * machinery boundary.
 */
import { reasoningEffortForBudget } from "../../../shared/reasoning-effort.js";
import { allowsImplicitModelLimits } from "../../../shared/model-catalog/resolve.js";
import type { DecisionWire } from "../../../shared/decision-model.js";
import { customProviderWire, type CustomProviderWire } from "../../../shared/custom-provider.js";
import {
  generateText,
  NoObjectGeneratedError,
  Output,
  streamText,
  jsonSchema,
  smoothStream,
  tool,
  AISDKError,
  APICallError,
  RetryError,
  type Experimental_DecisionModel,
  type LanguageModel,
  wrapLanguageModel,
  type ModelMessage,
} from "ai";
import { Experimental_DecisionLanguageModel } from "@ai-sdk/provider-utils/experimental-decision";
import type {
  GenericMessage,
  InvalidToolCallInput,
  LLMProvider,
  LLMVendor,
  StreamEvent,
  StreamTurnParams,
  StructuredOutputRequest,
  ThinkingBlock,
  ToolSchema,
} from "../types.js";
import { projectToolCallForWire } from "../types.js";
import {
  isOpenAICompatibleVendor,
  isSelfHostedVllmVendor,
  normalizeLlmThinkingBudgetTokens,
} from "../../../shared/llm-vendor-defaults.js";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { createLogger } from "../../../lib/logger.js";
import { normalizeLocalUserContentParts } from "../../../main/subscription-attachment-input.js";
import {
  OPENROUTER_MARKED_MODELS,
  cachedSystemPrompt,
  systemPromptMarksTools,
  withCachedConversationPrefix,
  withCachedToolList,
  withOpenRouterCacheBreakpoints,
} from "./prompt-cache.js";
import {
  classifyProviderError,
  type ClassifiedError,
} from "../error-classifier.js";
import {
  extractProviderErrorDiagnostics,
  providerErrorMessage,
  withProviderErrorClassification,
  type ProviderErrorDiagnostics,
} from "../provider-error-diagnostics.js";
import { findRetiredModelError } from "../retired-model-error.js";
import { gateModelFetch, type RetiredModelProbe } from "../model-wire-gate.js";
import { claudeBetaHeaders, claudeRequestShape } from "../../../shared/model-host-policy.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import {
  normalizeProviderToolAliasText,
  OPENAI_RESPONSES_TOOL_SEARCH_ALIAS,
  PROVIDER_TOOL_SEARCH_TEXT_ALIASES,
} from "../../../shared/tool-name-aliases.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../../tools/registry.js";
import type { MarketplaceInstalledProviderPreset } from "../../../shared/marketplace-package-assets.js";
import { isGuardedInsecureCredentialedModelProviderFetch } from "../marketplace-provider-fetch.js";
import { normalizeOutputTokenLimit } from "../output-token-limit.js";
import { configuredEndpointId } from "../pricing.js";
import { urlIsUnderBase, vendorNativeBase, type ServedRouteEvidence } from "../../../shared/model-pricing.js";
import { planReasoning, planStructuredReasoning, usesOpenAIResponsesWire } from "../reasoning-plan.js";
import { TransientStructuredOutputError } from "../structured-output-error.js";
import {
  catalogModelFor,
  resolveInputModalities,
  resolveOutputCeiling,
  resolveReasoningSupport,
  resolveToolCallSupport,
  type RouteModelCapabilities,
} from "../../../shared/context-budget.js";
import { supportsVision, withholdToolResultImages } from "../vendor-capabilities.js";
import { MODEL_CALL_FUNCTION_IDS } from "../../telemetry/model-call-ids.js";
import { recordModelCallUsage } from "../../telemetry/model-call-usage.js";
import { toGrammarSafeToolSchemas } from "../grammar-safe-tool-schema.js";
import { assistantRowReachesWire, replayedReasoningContent, selectAssistantWireThinkingBlocks, wantsReasoningContent, withDeepSeekReasoningHistory } from "../assistant-wire-content.js";
import { observeServedRequest } from "./observe-served-request.js";

/** Vendor slot recognised by VercelUnifiedProvider. */
export type VercelVendor = LLMVendor;

/**
 * Provider name handed to `createOpenAICompatible({ name })`. The @ai-sdk
 * openai-compatible model derives `providerOptionsName` from this (the part
 * before the first "."), and forwards any *unknown* keys under
 * `providerOptions[name]` straight into the HTTP request body. We use that
 * passthrough to ship vLLM's `chat_template_kwargs` per request. This
 * constant is the `name`; the key those options travel under is derived
 * from it just below.
 */
const OPENAI_COMPAT_PROVIDER_NAME = "ave-compat";
/**
 * The key those per-request options actually travel under. The SDK looks up
 * `providerOptions` by the camelCase form of the provider name first and only
 * falls back to the name verbatim, emitting a deprecation warning when it has
 * to. Deriving the key from the name with the SDK's own rule keeps the two in
 * lockstep through a rename, which the literal spelling would not: drift here
 * is silent, and what it drops is the thinking toggle and the reasoning
 * budget.
 */
const OPENAI_COMPAT_PROVIDER_OPTIONS_KEY = OPENAI_COMPAT_PROVIDER_NAME.replace(
  /[_-]([a-z])/g,
  (_match, letter: string) => letter.toUpperCase(),
);
// Tool-name aliases applied ONLY on the OpenAI Responses wire. Keep this to
// HOST builtins (tool_search) — never alias a plugin/MCP tool here. The
// provider-as-oracle guard (engine/llm/rejected-tool-schema.ts) drops a
// rejected tool by matching the provider error against REGISTRY names; if a
// third-party tool were aliased, a strict-mode 400 would name the alias and the
// oracle would miss it on this wire. tool_search is host-controlled and never
// 400s, so the current single entry is safe.
const OPENAI_RESPONSES_TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  [TOOL_SEARCH_TOOL_NAME]: OPENAI_RESPONSES_TOOL_SEARCH_ALIAS,
};
const OPENAI_RESPONSES_TOOL_NAME_ALIAS_REVERSE: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.entries(OPENAI_RESPONSES_TOOL_NAME_ALIASES).map(([from, to]) => [
      to,
      from,
    ]),
  );
// Idle ceiling for a streamed response: if no delta arrives within this window
// the provider stream is treated as stalled and aborted (a hung proxy / dropped
// upstream would otherwise block the turn forever). Incremental tool arguments
// count as activity even before they become a caller-facing tool call.
const STREAM_IDLE_CEILING_MS = TOOL_TIMEOUT_POLICY.modelStreamIdleCeilingMs;

interface NativeOutputProjection {
  outputTokenLimit: number;
  interleavedThinking: boolean;
  numericThinking: boolean;
  /** The route's ceiling came from the endpoint's own report. */
  reportedCeiling: boolean;
}

function projectNativeOutput(
  fetchImpl: typeof fetch,
  projection: NativeOutputProjection,
): typeof fetch {
  return async (input, init) => {
    if (typeof init?.body !== "string") {
      throw new Error("Output limit request must contain a serialized JSON body");
    }
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      throw new Error("Output limit request must contain valid serialized JSON");
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error("Output limit request must contain a JSON object");
    }
    const sdkOutputTokenLimit = request.max_tokens;
    if (
      typeof sdkOutputTokenLimit !== "number" || !Number.isSafeInteger(sdkOutputTokenLimit) || sdkOutputTokenLimit < 1
    ) {
      throw new Error("Output limit request has an invalid output limit");
    }
    // The SDK adds numeric thinking to its output argument and may then apply
    // its model-name limit. An endpoint-reported ceiling outranks that table,
    // so the route's effective limit is sent as resolved. Otherwise the SDK's
    // narrower limit stands (requestControls records it). Either way the
    // original guarded transport is kept; SDK diagnostics retain its input body.
    const outputTokenLimit = projection.reportedCeiling
      ? projection.outputTokenLimit
      : Math.min(sdkOutputTokenLimit, projection.outputTokenLimit);
    let boundedThinking: Record<string, unknown> | undefined;
    if (projection.numericThinking) {
      const thinking = request.thinking as Record<string, unknown> | undefined;
      const thinkingBudget = thinking?.budget_tokens;
      if (!thinking || thinking.type !== "enabled"
        || typeof thinkingBudget !== "number" || !Number.isSafeInteger(thinkingBudget) || thinkingBudget < 1_024) {
        throw new Error("Output limit request has invalid thinking limits");
      }
      if (!projection.interleavedThinking && outputTokenLimit <= 1_024) {
        throw new Error("Output token limit must exceed 1024 when numeric thinking is not interleaved");
      }
      boundedThinking = {
        ...thinking,
        budget_tokens: projection.interleavedThinking
          ? thinkingBudget
          : Math.min(thinkingBudget, outputTokenLimit - 1),
      };
    }
    return fetchImpl(input, {
      ...init,
      body: JSON.stringify({
        ...request,
        max_tokens: outputTokenLimit,
        ...(boundedThinking ? { thinking: boundedThinking } : {}),
      }),
    });
  };
}

function observeRequestControls(
  fetchImpl: typeof fetch,
  onRequestControls: NonNullable<StreamTurnParams["onRequestControls"]>,
): typeof fetch {
  return async (input, init) => {
    try {
      if (typeof init?.body === "string") {
        const request = JSON.parse(init.body) as Record<string, unknown> | null;
        const outputTokenLimit = typeof request?.max_tokens === "number"
          ? normalizeOutputTokenLimit(request.max_tokens)
          : undefined;
        const thinking = request?.thinking as { type?: unknown; budget_tokens?: unknown } | undefined;
        const thinkingBudgetTokens = thinking?.type === "enabled" && typeof thinking.budget_tokens === "number"
          ? normalizeOutputTokenLimit(thinking.budget_tokens)
          : undefined;
        if (outputTokenLimit !== undefined) {
          onRequestControls({ outputTokenLimit, ...(thinkingBudgetTokens === undefined ? {} : { thinkingBudgetTokens }) });
        }
      }
    } catch {
      // Observing the serialized controls must not change the request.
    }
    return fetchImpl(input, init);
  };
}

/**
 * Decide the route class at dispatch and keep only the verdict. With a configured endpoint
 * the answer must come from under that endpoint, by whole path segments: another path of
 * the same host, or a redirect out of it, establishes nothing. The verdict names the
 * vendor's canonical base and, for a configured endpoint, a process-keyed id of the
 * setting. No part of the request path is kept.
 */
function servedRouteEvidence(
  vendor: LLMVendor,
  configuredBaseUrl: string | undefined,
  sdkBaseUrl: string | undefined,
  servedAddress: string | undefined,
): ServedRouteEvidence {
  if (servedAddress === undefined) return { kind: "unknown" };
  let origin: string;
  try {
    origin = new URL(servedAddress).origin;
  } catch {
    return { kind: "unknown" };
  }
  const base = vendorNativeBase(vendor, servedAddress);
  if (configuredBaseUrl === undefined) return base !== undefined ? { kind: "vendor-native", base } : { kind: "unknown", origin };
  if (sdkBaseUrl === undefined || !urlIsUnderBase(servedAddress, sdkBaseUrl)) return { kind: "unknown", origin };
  const configuredBaseId = configuredEndpointId(configuredBaseUrl);
  return base !== undefined
    ? { kind: "vendor-native", base, configuredBaseId }
    : { kind: "configured-endpoint", origin, configuredBaseId };
}

function routelessModelCapabilities(params: {
  vendor: string;
  model: string;
  baseUrl?: string;
  catalogModel?: string;
}): RouteModelCapabilities {
  const inputModalities = resolveInputModalities(params);
  const toolCall = resolveToolCallSupport(params);
  const reasoning = resolveReasoningSupport(params);
  return {
    ...(inputModalities !== undefined ? { inputModalities } : {}),
    ...(toolCall !== undefined ? { toolCall } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

export function normalizeAzureFoundryBaseURL(rawBaseUrl: string): string {
  const parsedUrl = new URL(rawBaseUrl);
  parsedUrl.search = "";
  parsedUrl.hash = "";

  let pathname = parsedUrl.pathname.replace(/\/+$/, "");
  const openaiIndex = pathname.indexOf("/openai");
  if (openaiIndex >= 0) {
    pathname = `${pathname.slice(0, openaiIndex)}/openai`;
  } else if (parsedUrl.hostname.endsWith(".openai.azure.com")) {
    pathname = "/openai";
  }

  parsedUrl.pathname = pathname || "/";
  return parsedUrl.toString().replace(/\/$/, "");
}

/** The base address the SDK factory for this slot is given, when one is configured. */
function sdkBaseUrl(slot: VercelVendor, configuredBaseUrl: string | undefined): string | undefined {
  const configured = configuredBaseUrl?.trim();
  if (!configured) return undefined;
  if (slot !== "azure-foundry") return configured;
  try {
    return normalizeAzureFoundryBaseURL(configured);
  } catch {
    return undefined;
  }
}

function assertCredentialedBaseUrlUsesHttps(
  vendor: VercelVendor,
  baseUrl: string | undefined,
  apiKey: string,
  customFetch: typeof fetch | undefined,
): void {
  if (!baseUrl || !apiKey) return;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return;
  }
  if (
    parsed.protocol !== "https:" &&
    !isGuardedInsecureCredentialedModelProviderFetch(baseUrl, customFetch)
  ) {
    throw new Error(
      `VercelUnifiedProvider(${vendor}): credentialed baseUrl must use https`,
    );
  }
}

export interface VercelProviderExtras {
  /** Vertex AI — GCP project ID (required when vendor="vertex-ai"). */
  vertexProject?: string;
  /** Vertex AI — GCP region (default "us-central1"). */
  vertexLocation?: string;
  /**
   * Pins the `openai` slot to the Responses wire for every model. A connection
   * whose route accepts only `POST /v1/responses` sets it, so a model id
   * outside the known Responses families can never select Chat Completions.
   */
  openaiWire?: "responses";
  wire?: CustomProviderWire;
  /** The route's live retirement evidence, reread on every wire attempt. There is no default: a wire without it is refused. */
  getRetiredModelId: RetiredModelProbe;
}

type DecisionEndpoint = Extract<Experimental_DecisionModel, { doDecide: unknown }>;
export type DecisionUsageListener = (usage: { inputTokens?: number; outputTokens?: number }) => void;

/** What the route's model data states about a chat model that is asked as the judge. */
export type JudgeModelFacts = Pick<RouteModelCapabilities, "reasoningCanBeOff" | "answersInSchema">;

/** The SDK drops the usage of a response it then rejects, so it is read before that check. */
function reportDecisionUsage(endpoint: DecisionEndpoint, onUsage: DecisionUsageListener): DecisionEndpoint {
  const { specificationVersion, provider, modelId, supportedQuestionTypes } = endpoint;
  return {
    specificationVersion, provider, modelId, supportedQuestionTypes,
    doDecide: async (options) => {
      const result = await endpoint.doDecide(options);
      onUsage(result.usage ?? {});
      return result;
    },
  };
}

export class VercelUnifiedProvider implements LLMProvider {
  readonly vendor: LLMVendor;
  private readonly vendorSlot: VercelVendor;
  private readonly apiKey: string;
  private readonly baseUrl?: string;
  private readonly customFetch?: typeof fetch;
  private readonly extras: VercelProviderExtras;
  private readonly providerMetadata?: MarketplaceInstalledProviderPreset;

  constructor(
    vendor: VercelVendor,
    apiKey: string,
    baseUrl: string | undefined,
    customFetch: typeof fetch | undefined,
    extras: VercelProviderExtras,
    providerMetadata?: MarketplaceInstalledProviderPreset,
  ) {
    // The type requires it; an untyped caller must not get a wire that never checks retirement.
    if (typeof extras?.getRetiredModelId !== "function") {
      throw new Error("VercelUnifiedProvider requires getRetiredModelId");
    }
    this.vendor = vendor;
    this.vendorSlot = vendor;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.customFetch = customFetch;
    this.extras = extras;
    this.providerMetadata = providerMetadata;
  }

  private protocolVendor(): VercelVendor {
    if (this.vendorSlot !== "openai-compatible" || this.providerMetadata) return this.vendorSlot;
    switch (customProviderWire(this.extras.wire)) {
      case "anthropic-messages": return "claude";
      case "google-gemini": return "gemini";
      case "openai-responses": return "openai";
      case "openai-chat": return "openai-compatible";
    }
  }

  async generateStructured(request: StructuredOutputRequest): Promise<unknown> {
    const slot = this.protocolVendor();
    // A compatible protocol alone does not establish native schema support.
    if (this.vendorSlot !== slot || this.providerMetadata) return undefined;
    if (slot !== "claude" && slot !== "openai" && slot !== "azure-foundry" && slot !== "gemini" && slot !== "vertex-ai") {
      return undefined;
    }
    const baseUrl = slot === "vertex-ai" ? undefined : this.baseUrl;
    const catalog = catalogModelFor(slot, request.model, request.catalogModel, baseUrl);
    if (catalog?.model.structuredOutput !== true) return undefined;
    request.abortSignal.throwIfAborted();
    const responses = slot === "azure-foundry" || this.usesResponsesWire(
      request.model, resolveReasoningSupport({ vendor: slot, model: request.model, catalogModel: request.catalogModel, baseUrl }), baseUrl,
    );
    let served: ServedRouteEvidence | undefined;
    const model = await this.resolveModel(request.model, responses, (address) => {
      served = servedRouteEvidence(slot, baseUrl?.trim() || undefined, sdkBaseUrl(slot, baseUrl), address);
    });
    request.abortSignal.throwIfAborted();
    // Held to the least reasoning the catalog allows for this model (`planStructuredReasoning`).
    const reasoning = request.reasoningEffort === undefined
      ? undefined
      : planStructuredReasoning({ vendor: slot, entry: catalog.model, requestedEffort: request.reasoningEffort });
    const openaiOptionsKey = slot === "azure-foundry" ? "azure" : "openai";
    const openaiOptions = {
      ...(responses ? { store: false } : {}),
      ...(reasoning?.kind === "openai-effort" ? { reasoningEffort: reasoning.effort, forceReasoning: true } : {}),
    };
    try {
      const result = await generateText({
        model,
        instructions: request.systemPrompt,
        prompt: request.prompt,
        // All retries belong to the auxiliary caller.
        maxRetries: 0,
        maxOutputTokens: request.outputTokenLimit,
        abortSignal: request.abortSignal,
        output: Output.object({ name: "suggested_replies", schema: jsonSchema(request.schema) }),
        ...(slot === "claude"
          ? { providerOptions: { anthropic: {
              structuredOutputMode: "outputFormat",
              ...(reasoning?.kind === "anthropic-adaptive" ? { effort: reasoning.effort } : {}),
            } } }
          : Object.keys(openaiOptions).length > 0 ? { providerOptions: { [openaiOptionsKey]: openaiOptions } }
          : {}),
        telemetry: { recordInputs: false, recordOutputs: false, functionId: request.functionId },
        onStepEnd: ({ usage }) => {
          const tokenUsage = {
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
            cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens,
            reasoningTokens: usage.outputTokenDetails?.reasoningTokens,
          };
          recordModelCallUsage({
            functionId: request.functionId, vendor: slot, model: request.model,
            systemPrompt: request.systemPrompt, tools: undefined, usage: tokenUsage,
          });
          request.onUsage({ ...tokenUsage, ...(served === undefined ? {} : { servedRoute: served }) });
        },
      });
      return result.finishReason === "stop" ? result.output : undefined;
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error) || (APICallError.isInstance(error) && !error.isRetryable)) return undefined;
      if (APICallError.isInstance(error)) throw new TransientStructuredOutputError(error);
      throw error;
    }
  }

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    try {
      const slot = this.protocolVendor();
      // The endpoint that establishes model identity; an SDK-managed route has none.
      const baseUrl = slot === "vertex-ai" ? undefined : this.providerMetadata?.baseUrl ?? this.baseUrl;
      // A caller without a resolved route (a fallback, a direct call) gets the
      // catalog under the same endpoint-identity rule the route would use.
      const capabilities: RouteModelCapabilities = params.modelCapabilities ?? routelessModelCapabilities({
        vendor: this.vendor, model: params.model, baseUrl, catalogModel: params.catalogModel,
      });
      const acceptsImages = supportsVision(this.vendor, params.model, capabilities);
      const hasUserImages = params.messages.some((message) =>
        message.role === "user" && Array.isArray(message.content) && message.content.some((part) => part.type === "image"),
      );
      if (hasUserImages && !acceptsImages) {
        yield { type: "error", error: "Model does not support image input", code: "image-input-unsupported", classification: "model" };
        return;
      }
      // Tool-result images become a text marker on a text-only route, so one image tool call cannot end the conversation.
      const requestMessages = acceptsImages ? params.messages : withholdToolResultImages(params.messages);
      const useOpenAIResponsesAliases = this.usesResponsesWire(params.model, capabilities.reasoning, baseUrl);
      // Only this slot's provider caches up to explicit breakpoints (Claude
      // models on OpenRouter get theirs in resolveModel); the `openai` /
      // `azure-foundry` slots cache automatically, keyed by `promptCacheKey` below.
      const markCacheBreakpoints = slot === "claude";
      // The one-hour lifetime goes only to Anthropic's own endpoint. A custom base URL (a gateway or proxy) may reject the
      // ttl field, failing every request, or drop it silently; it keeps the default five minutes.
      const promptCacheTtl = markCacheBreakpoints && allowsImplicitModelLimits(slot, baseUrl) ? params.promptCacheTtl : undefined;
      const toModelMessages = (rows: GenericMessage[]): ModelMessage[] => genericToModelMessages(
        rows,
        slot,
        {
          useOpenAIResponsesAliases,
          toolResultImageWire:
            useOpenAIResponsesAliases || usesNativeToolResultImageWire(slot)
              ? "native"
              : "derived-user",
        },
      );
      let messages: ModelMessage[];
      if (markCacheBreakpoints) {
        messages = withCachedConversationPrefix(toModelMessages(requestMessages), promptCacheTtl);
      } else {
        messages = toModelMessages(requestMessages);
      }
      const toolSchemas = capabilities.toolCall?.supported === false ? undefined : params.tools;
      // The tool definitions in the order and form the request carries them; the usage record digests these.
      const sentToolSchemas = useOpenAIResponsesAliases
        ? remapToolSchemasForOpenAIResponses(toolSchemas)
        : toolSchemas;
      const builtTools = buildTools(sentToolSchemas);
      const tools = markCacheBreakpoints && !systemPromptMarksTools(params.systemPrompt) ? withCachedToolList(builtTools, promptCacheTtl) : builtTools;
      const hasTools = Boolean(tools && Object.keys(tools).length > 0);

      // The model's own ceiling bounds every request, whoever asked. A chat
      // round arrives with the ceiling its route resolved (endpoint report,
      // else catalog) and is clamped to exactly that, so the request carries
      // the limit the turn records. A purpose-specific limit (finalize,
      // background, memory, reviewer) arrives without one and meets the
      // catalog's here.
      const ceiling = params.outputCeiling === undefined
        ? resolveOutputCeiling({ vendor: this.vendor, model: params.model, baseUrl, catalogModel: params.catalogModel })?.ceiling
        : params.outputCeiling ?? undefined;
      const requestedOutputTokenLimit = normalizeOutputTokenLimit(params.outputTokenLimit);
      const outputTokenLimit = requestedOutputTokenLimit === undefined || ceiling === undefined
        ? requestedOutputTokenLimit
        : Math.min(requestedOutputTokenLimit, ceiling);
      // Bound numeric controls independently of the selected qualitative rung.
      const budget = params.requestedThinkingBudgetTokens === undefined
        ? params.thinkingBudgetTokens ?? 10_000
        : normalizeLlmThinkingBudgetTokens(params.requestedThinkingBudgetTokens, outputTokenLimit);
      // Which reasoning control and level: the catalog's accepted effort
      // levels where it states them, no effort where nobody does
      // (reasoning-plan.ts). The turn summary records this same answer.
      // Explicitly declared effort remains available on tool turns; the
      // selected protocol determines its field on the wire.
      const reasoningPlan = planReasoning({
        vendor: slot,
        model: params.model,
        enableThinking: params.enableThinking === true,
        budgetTokens: budget,
        requestedEffort: params.reasoningEffort ?? reasoningEffortForBudget(params.requestedThinkingBudgetTokens ?? params.thinkingBudgetTokens ?? 10_000),
        baseUrl,
        catalogModel: params.catalogModel,
        ...(capabilities.reasoning !== undefined ? { reasoning: capabilities.reasoning } : {}),
        request: { hasTools },
      });
      const isThinkingEnabled = params.enableThinking === true && reasoningPlan?.kind !== "none";
      const numericThinking = reasoningPlan?.kind === "anthropic-numeric";
      // Only a ceiling this route resolved from its endpoint's report; a
      // purpose-specific or fallback request carries no source.
      const reportedCeiling = params.outputCeiling !== undefined && params.outputCeiling !== null
        && params.outputCeilingSource === "provider-reported";
      // Request shape is a host rule (model-host-policy.ts), not a catalog fact.
      const claudeShape = slot === "claude"
        ? claudeRequestShape(catalogModelFor(slot, params.model, params.catalogModel, baseUrl)?.model)
        : undefined;
      const interleavedNumericThinking = numericThinking && hasTools
        && claudeShape?.interleavedNumericThinking === true;
      // Per call, so concurrent turns on one provider never share evidence.
      let servedRoute: ServedRouteEvidence | undefined;
      const configuredBaseUrl = baseUrl?.trim() || undefined;
      const dispatchBaseUrl = sdkBaseUrl(slot, baseUrl);
      const model = await this.resolveModel(
        params.model,
        useOpenAIResponsesAliases,
        (address) => { servedRoute = servedRouteEvidence(this.vendor, configuredBaseUrl, dispatchBaseUrl, address); },
        slot === "claude" && outputTokenLimit !== undefined
          && (numericThinking || reportedCeiling)
          ? { outputTokenLimit, interleavedThinking: interleavedNumericThinking, numericThinking, reportedCeiling }
          : undefined,
        params.onRequestControls,
      );
      if (params.abortSignal?.aborted) return;
      leaveOpenedStreamErrorsToChain(model);
      const reasoningEffort = reasoningPlan?.kind === "openai-effort" ? reasoningPlan.effort : undefined;
      const useReasoning = params.enableThinking === true && reasoningEffort !== undefined;

      // `reasoningSummary: 'detailed'` makes the Responses API stream
      // `response.reasoning_summary_text.delta` events — without it the model
      // reasons silently and the UI ReasoningCard never populates. This is
      // what enables the "think → tool → think" UX per the migration doc §4 row 6.
      let providerOptions: Record<string, Record<string, unknown>> | undefined =
        useReasoning
          ? {
              [slot === "azure-foundry" ? "azure" : "openai"]: {
                reasoningEffort,
                reasoningSummary: "detailed",
                // The plan already established that this model reasons (its
                // catalog entry, the entry the user named, or the endpoint's
                // report). Without this the SDK re-decides from the id's
                // spelling and drops the effort for an alias or deployment
                // name it does not recognise.
                forceReasoning: true,
              },
            }
          : undefined;

      // One key per conversation routes its rounds to the machine already
      // holding their shared prefix. Sent only on the `openai` /
      // `azure-foundry` slots: an `openai-compatible` server would receive an
      // unknown body field.
      if (params.promptCacheKey !== undefined && (slot === "openai" || slot === "azure-foundry")) {
        const key = slot === "azure-foundry" ? "azure" : "openai";
        providerOptions = {
          ...(providerOptions ?? {}),
          [key]: { ...(providerOptions?.[key] ?? {}), promptCacheKey: params.promptCacheKey },
        };
      }

      // Self-hosted vLLM/SGLang reasoning toggle. Standard OpenAI Chat
      // Completions has no reasoning switch, but vLLM honors a per-request
      // `chat_template_kwargs.enable_thinking` that the model's chat template
      // reads. The @ai-sdk openai-compatible provider forwards unknown keys
      // under providerOptions[name] into the request body, so each request
      // carries its own flag — multi-user safe: the server is stateless, so
      // one user with thinking ON and another with it OFF never interfere.
      //
      // GUARD IS `isSelfHostedVllmVendor`, NOT `isOpenAICompatibleVendor`: the
      // commercial OpenAI-compatible gateways (openrouter/groq/together/…) also
      // route through createOpenAICompatible, but they do NOT run a vLLM chat
      // template — a top-level `chat_template_kwargs` field 400/422s the strict
      // ones and is a silent no-op on the lenient ones. Only the self-hosted
      // class gets it; that is what made OpenRouter requests fail.
      if (isSelfHostedVllmVendor(slot)) {
        const compatOptions: Record<string, unknown> = {
          chat_template_kwargs: {
            enable_thinking: isThinkingEnabled,
          },
        };
        // REASONING BUDGET. `enable_thinking` is a switch, not a dial: without
        // this field the only settings available are "no reasoning at all" and
        // "reason without limit", and the user's configured budget reaches
        // nothing. vLLM counts reasoning tokens from the reasoning-start marker
        // and, at the budget, emits the reasoning-end marker itself, so the
        // model closes its thinking and answers instead of being cut off
        // mid-generation. Measured against a self-hosted vLLM backend: the same
        // prompt drew 133 reasoning tokens unbudgeted and 31 at a budget of 32.
        // Servers that do not implement it ignore it, exactly as they do the
        // chat-template kwargs above.
        if (isThinkingEnabled) {
          compatOptions.thinking_token_budget = budget;
          // The same spelling does not reach both servers this vendor class
          // fronts. vLLM reads `thinking_token_budget`; llama.cpp reads the
          // transposition, `thinking_budget_tokens` -- and so do ollama and
          // LM Studio, which are built on it. Nothing in a saved endpoint's
          // config says which one is listening, and neither server errors on
          // the other's key: it is simply dropped. Sending one spelling
          // therefore left a configured budget reaching nothing on half the
          // backends here, with no failure to notice. llama.cpp honours the
          // request field only when no server-side `--reasoning-budget` was
          // given, which is the right precedence: the operator's ceiling wins.
          //
          // Both spellings travel rather than one chosen by detection because
          // the thing to detect is not knowable at request time. A directly
          // connected server does identify itself -- llama.cpp 404s `/version`
          // and answers `/props`, and its model list is a `models` array of
          // `format: "gguf"` where vLLM returns OpenAI's `data` array of
          // `owned_by: "vllm"`. But a gateway erases exactly that: pointed at
          // one fronting both, the catalogue lists a vLLM model and a llama.cpp
          // model side by side, each `owned_by: "openai"`, and which stack
          // serves a request is a property of the MODEL, not of the endpoint
          // the settings hold. Neither server errors on the other's key -- it
          // is dropped -- so carrying both is what makes the budget arrive in
          // every case, and detection would only narrow the cases where it does.
          compatOptions.thinking_budget_tokens = budget;
        }
        // finish_reason=length CONTINUATION. The conversation loop appended a
        // partial assistant turn as the FINAL message and set this flag. vLLM's
        // `continue_final_message` re-opens that trailing assistant message and
        // resumes generation with ZERO seam tokens (no role header, no BOS, no
        // re-emitted <think>). It is mutually exclusive with
        // add_generation_prompt, which we pin to false. Both are top-level vLLM
        // body fields that the @ai-sdk openai-compatible provider forwards
        // verbatim from providerOptions[name]. Requires last message
        // role === "assistant" (guaranteed by the loop's wire injection).
        if (params.continuationPrefill === true) {
          compatOptions.continue_final_message = true;
          compatOptions.add_generation_prompt = false;
        }
        providerOptions = {
          ...(providerOptions ?? {}),
          [OPENAI_COMPAT_PROVIDER_OPTIONS_KEY]: compatOptions,
        };
      }

      // An OpenAI-compatible endpoint whose `/models` report names a reasoning
      // parameter gets that parameter and nothing else (reasoning-plan.ts):
      // `reasoning: { effort }` (OpenRouter's unified object),
      // `reasoning_effort` (the SDK's `reasoningEffort`), or
      // `include_reasoning: true`, which OpenRouter defines as `reasoning: {}`.
      if (reasoningPlan?.kind === "endpoint-reasoning") {
        const reported: Record<string, unknown> =
          reasoningPlan.control === "reasoning" ? { reasoning: { effort: reasoningPlan.effort } }
          : reasoningPlan.control === "reasoning_effort" ? { reasoningEffort: reasoningPlan.effort }
          : { include_reasoning: true };
        providerOptions = {
          ...(providerOptions ?? {}),
          [OPENAI_COMPAT_PROVIDER_OPTIONS_KEY]: {
            ...(providerOptions?.[OPENAI_COMPAT_PROVIDER_OPTIONS_KEY] ?? {}),
            ...reported,
          },
        };
      }

      // Project the selected thinking mode and supported beta opt-ins.
      let headers: Record<string, string> | undefined;
      if (slot === "claude") {
        const anthropicOpts: Record<string, unknown> = {};
        if (reasoningPlan?.kind === "anthropic-adaptive") {
          // Adaptive reasoning may default to omitted text: signed blocks with an
          // empty body. Summarized text is what the reasoning view shows and what
          // the reasoning-only re-prompt reads; the beta "updates" form is not used.
          anthropicOpts.thinking = { type: "adaptive", display: "summarized" };
          anthropicOpts.effort = reasoningPlan.effort;
        } else if (reasoningPlan?.kind === "anthropic-numeric") {
          anthropicOpts.thinking = { type: "enabled", budgetTokens: reasoningPlan.budgetTokens };
        }
        if (Object.keys(anthropicOpts).length > 0) {
          providerOptions = { ...(providerOptions ?? {}), anthropic: anthropicOpts };
        }
        // Beta header set: comma-joined per Anthropic's API convention. We
        // gather them in an array and emit one `anthropic-beta` value.
        const betas = claudeBetaHeaders({ interleavedThinking: interleavedNumericThinking });
        if (betas.length > 0) {
          headers = { "anthropic-beta": betas.join(",") };
        }
      }

      // Sampling defaults stay with the provider. The host's output budget is
      // a separate request limit and does not change those sampling controls.

      // smoothStream transform (Vercel path only).
      // `"word"` uses Vercel's built-in word chunker; `"char"` uses a regex
      // that matches one code point per chunk.
      const smoothing = params.streamSmoothing;
      const transform =
        smoothing === "word"
          ? smoothStream({ chunking: "word" })
          : smoothing === "char"
            ? smoothStream({ chunking: /./u })
            : undefined;

      // Idle ceiling: compose the caller's abortSignal with an idle-deadline
      // controller so a stalled provider stream (no deltas) aborts instead of
      // hanging the turn forever. Observe activity before the mapper drops
      // incremental tool arguments and other non-caller-facing stream parts.
      const idleController = new AbortController();
      const abortSignal = params.abortSignal
        ? AbortSignal.any([params.abortSignal, idleController.signal])
        : idleController.signal;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleController.abort(
            new DOMException("provider stream idle timeout exceeded", "TimeoutError"),
          );
        }, STREAM_IDLE_CEILING_MS);
      };

      // The system text the request carries; the usage record digests it.
      const sentSystemPrompt = useOpenAIResponsesAliases
        ? remapSystemPromptForOpenAIResponses(params.systemPrompt)
        : params.systemPrompt;
      const functionId = params.functionId ?? MODEL_CALL_FUNCTION_IDS.unclassified;

      // Wrap streamText() in try/catch to also capture synchronous construction
      // errors (e.g. APICallError thrown pre-stream), not just mid-stream errors.
      let fullStream: AsyncIterable<Record<string, unknown> & { type: string }>;
      try {
        const result = streamText({
          model,
          // v7 renamed the system-prompt option `system` → `instructions`
          // (`system` remains a deprecated fallback). The Ave messages array
          // never carries a system-role message, so the prompt flows solely
          // through this top-level option.
          // An empty block cannot carry a breakpoint; the provider rejects it.
          instructions: markCacheBreakpoints && !useOpenAIResponsesAliases && sentSystemPrompt.length > 0
            ? cachedSystemPrompt(sentSystemPrompt, promptCacheTtl)
            : sentSystemPrompt,
          messages,
          ...(tools ? { tools } : {}),
          ...(transform ? { experimental_transform: transform } : {}),
          ...(outputTokenLimit === undefined ? {} : { maxOutputTokens: outputTokenLimit }),
          abortSignal,
          ...(params.singleTry ? { maxRetries: 0 } : {}),
          ...(providerOptions
            ? {
                providerOptions: providerOptions as Parameters<
                  typeof streamText
                >[0]["providerOptions"],
              }
            : {}),
          ...(headers ? { headers } : {}),
          // v7 renamed the per-call option `experimental_telemetry` →
          // `telemetry` (the old name survives as a deprecated alias).
          //
          // The SDK records prompts and completions on its spans by default.
          // Ave never does: the session transcript already holds them and it
          // stays on the user's machine, while a span is written to a file or
          // posted to a collector that may not be theirs. The tracer itself is
          // registered globally by `engine/telemetry/tracing.ts`, so with
          // telemetry off there is no integration and this option does nothing.
          telemetry: {
            recordInputs: false,
            recordOutputs: false,
            functionId,
          },
        });
        // v7 renamed the full event stream `fullStream` → `stream`
        // (`fullStream` remains a deprecated alias). The local variable and
        // mapper retain the historical name; only the SDK accessor moves.
        fullStream = result.stream as AsyncIterable<
          Record<string, unknown> & { type: string }
        >;
      } catch (syncErr) {
        throwRetiredModelRefusal(syncErr);
        if (params.abortSignal?.aborted) return;
        yield createProviderErrorEvent(syncErr);
        return;
      }

      const activeStream = (async function* () {
        for await (const part of fullStream) {
          resetIdleTimer();
          yield part;
        }
      })();
      const streamEvents = fullStreamToStreamEvent(activeStream, slot);
      const restoredEvents = useOpenAIResponsesAliases
        ? restoreStreamEventsFromOpenAIResponses(streamEvents)
        : streamEvents;
      resetIdleTimer();
      try {
        for await (const event of restoredEvents) {
          if (params.abortSignal?.aborted) return;
          idleController.signal.throwIfAborted();
          if (event.type === "message_complete" && event.usage !== undefined) {
            recordModelCallUsage({
              functionId, vendor: this.vendor, model: params.model,
              systemPrompt: sentSystemPrompt, tools: sentToolSchemas, usage: event.usage,
              ...(params.usageContext === undefined ? {} : { context: params.usageContext }),
            });
          }
          yield event.type === "message_complete" && event.usage !== undefined && servedRoute !== undefined
            ? { ...event, usage: { ...event.usage, servedRoute } }
            : event;
        }
        if (params.abortSignal?.aborted) return;
        idleController.signal.throwIfAborted();
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
    } catch (err) {
      throwRetiredModelRefusal(err);
      if (params.abortSignal?.aborted) return;
      yield createProviderErrorEvent(err);
    }
  }

  private usesResponsesWire(
    modelId: string,
    reasoning: Parameters<typeof usesOpenAIResponsesWire>[2],
    baseUrl: string | undefined,
  ): boolean {
    if (this.vendorSlot === "openai-compatible" && !this.providerMetadata) {
      return customProviderWire(this.extras.wire) === "openai-responses";
    }
    return (this.vendorSlot === "openai" && this.extras.openaiWire === "responses")
      || usesOpenAIResponsesWire(this.vendorSlot, modelId, reasoning, baseUrl);
  }

  /** The only fetch an SDK model may be built with: every wire attempt rechecks this route's retirement evidence. */
  private wireFetch(modelId: string): typeof fetch {
    return gateModelFetch(this.customFetch, () => this.extras.getRetiredModelId(modelId));
  }

  async embeddingModel(modelId: string) {
    const slot = this.protocolVendor();
    const baseURL = this.providerMetadata?.baseUrl ?? this.baseUrl;
    if (!this.customFetch) throw new Error('Embedding transport is required');
    assertCredentialedBaseUrlUsesHttps(slot, baseURL, this.apiKey, this.customFetch);
    const embeddingFetch = this.wireFetch(modelId);
    if (slot === "openai") {
      const { createOpenAI } = await import("@ai-sdk/openai");
      return createOpenAI({
        apiKey: this.apiKey,
        baseURL: baseURL || undefined,
        fetch: embeddingFetch,
      }).embeddingModel(modelId);
    }
    if (slot === "gemini") {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      return createGoogleGenerativeAI({
        apiKey: this.apiKey,
        baseURL: baseURL || undefined,
        fetch: embeddingFetch,
      }).embeddingModel(modelId);
    }
    if (slot === "azure-foundry" && baseURL) {
      const { createAzure } = await import("@ai-sdk/azure");
      return createAzure({
        apiKey: this.apiKey,
        baseURL: normalizeAzureFoundryBaseURL(baseURL),
        fetch: embeddingFetch,
      }).embeddingModel(modelId);
    }
    if (isOpenAICompatibleVendor(slot) && baseURL) {
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      return createOpenAICompatible({
        apiKey: this.apiKey,
        baseURL,
        name: OPENAI_COMPAT_PROVIDER_NAME,
        fetch: embeddingFetch,
      }).embeddingModel(modelId);
    }
    throw new Error('Provider has no embedding factory');
  }

  /** A model that answers typed questions: this route's decision endpoint, or its chat model as the judge.
   * Undefined when the route has no such endpoint. */
  async decisionModel(
    modelId: string, wire: DecisionWire, onUsage: DecisionUsageListener, facts: JudgeModelFacts,
  ): Promise<DecisionEndpoint | undefined> {
    const slot = this.protocolVendor();
    const baseURL = slot === "vertex-ai" ? undefined : this.providerMetadata?.baseUrl ?? this.baseUrl;
    if (wire === "chat") {
      const responses = slot === "azure-foundry" || this.usesResponsesWire(
        modelId, resolveReasoningSupport({ vendor: slot, model: modelId, baseUrl: baseURL }), baseURL,
      );
      // The judge asks for no reasoning. These two clients write that as the level "none", which a model that always
      // reasons refuses; the other clients, and OpenAI's for a model it knows, choose a level the model takes.
      const writesNone = isOpenAICompatibleVendor(slot)
        || (slot === "openai" && !responses && resolveReasoningSupport({ vendor: slot, model: modelId })?.supported !== true);
      const leavesReasoningOpen = writesNone && facts.reasoningCanBeOff === false;
      // Read below the judge, which drops the usage of an answer it cannot use.
      const judge = wrapLanguageModel({
        model: await this.resolveModel(modelId, responses, () => {}, undefined, undefined, facts.answersInSchema),
        middleware: {
          transformParams: async ({ params }) => leavesReasoningOpen ? { ...params, reasoning: undefined } : params,
          wrapGenerate: async ({ doGenerate }) => {
            const result = await doGenerate();
            onUsage({ inputTokens: result.usage.inputTokens.total, outputTokens: result.usage.outputTokens.total });
            return result;
          },
        },
      });
      return new Experimental_DecisionLanguageModel({ model: judge });
    }
    assertCredentialedBaseUrlUsesHttps(slot, baseURL, this.apiKey, this.customFetch);
    const decisionFetch = this.wireFetch(modelId);
    if (wire === "openai-decisions" && slot === "openai") {
      const { createOpenAI } = await import("@ai-sdk/openai");
      return reportDecisionUsage(createOpenAI({
        apiKey: this.apiKey,
        baseURL: baseURL || undefined,
        fetch: decisionFetch,
      }).decisionModel(modelId), onUsage);
    }
    const systemOneBaseUrl = baseURL?.trim().replace(/\/+$/u, "");
    if (wire === "systemone" && isOpenAICompatibleVendor(this.vendorSlot) && systemOneBaseUrl?.endsWith("/v1")) {
      const { createTypeSafeAi } = await import("@ai-sdk/typesafe-ai");
      return reportDecisionUsage(createTypeSafeAi({
        // A string, even an empty one, keeps the SDK from reading a key out of the environment.
        apiKey: this.apiKey,
        baseURL: systemOneBaseUrl,
        // A server without a key gets no Authorization header; the SDK drops an undefined one.
        headers: (this.apiKey ? {} : { Authorization: undefined }) as Record<string, string>,
        fetch: decisionFetch,
      }).decisionModel(modelId), onUsage);
    }
    return undefined;
  }

  private async resolveModel(
    modelId: string,
    openAIResponsesWire: boolean,
    onServedRequest: (servedAddress: string | undefined) => void,
    outputProjection?: NativeOutputProjection,
    onRequestControls?: StreamTurnParams["onRequestControls"],
    /** Only the judge states it. */
    answersInSchema = false,
  ) {
    const slot = this.protocolVendor();
    if (this.vendorSlot === "openai-compatible" && !this.providerMetadata && !this.baseUrl) {
      throw new Error("Custom provider baseUrl is required");
    }
    assertCredentialedBaseUrlUsesHttps(
      slot, this.providerMetadata?.baseUrl ?? this.baseUrl, this.apiKey, this.customFetch,
    );
    // Build the gate around the original transport so it can recheck deferred sends.
    const wireFetch = this.wireFetch(modelId);
    const observedFetch = observeServedRequest(wireFetch, onServedRequest);

    if (slot === "claude") {
      const nativeFetch = onRequestControls ? observeRequestControls(observedFetch, onRequestControls) : observedFetch;
      const fetchImpl = outputProjection ? projectNativeOutput(nativeFetch, outputProjection) : nativeFetch;
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      const anthropic = createAnthropic({
        apiKey: this.apiKey,
        baseURL: this.baseUrl || undefined,
        fetch: fetchImpl,
      });
      return anthropic.languageModel(modelId);
    }

    if (slot === "gemini") {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      const google = createGoogleGenerativeAI({
        apiKey: this.apiKey,
        baseURL: this.baseUrl || undefined,
        fetch: observedFetch,
      });
      return google(modelId);
    }

    if (slot === "openai") {
      const { createOpenAI } = await import("@ai-sdk/openai");
      const openai = createOpenAI({
        apiKey: this.apiKey,
        baseURL: this.baseUrl || undefined,
        fetch: observedFetch,
      });
      // Responses API for every model the catalog says reasons, or for every
      // model when the connection pins `openaiWire: "responses"`; Chat
      // Completions for the rest (reasoning-plan.ts usesOpenAIResponsesWire).
      return openAIResponsesWire
        ? openai.responses(modelId)
        : openai.chat(modelId);
    }

    if (isOpenAICompatibleVendor(slot)) {
      const compatibleBaseUrl = this.providerMetadata?.baseUrl ?? this.baseUrl;
      if (!compatibleBaseUrl) {
        throw new Error(
          `VercelUnifiedProvider(${slot}): baseUrl is required`,
        );
      }
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      const compat = createOpenAICompatible({
        name: OPENAI_COMPAT_PROVIDER_NAME,
        baseURL: compatibleBaseUrl,
        apiKey: this.apiKey,
        // Chat Completions puts token usage on a stream only when the request
        // asks for it (`stream_options.include_usage`); without this the turn
        // records zero provider tokens against every OpenAI-compatible server.
        // Deliberately NOT gated by vendor class (unlike the vLLM-only body
        // fields below): `stream_options` is part of the OpenAI Chat
        // Completions schema itself, not a server extension.
        includeUsage: true,
        supportsStructuredOutputs: answersInSchema,
        // Conversation requests stream; one-shot calls have no prefix to reuse and are not marked, as on the Claude slot.
        transformRequestBody: slot === "deepseek" ? (body) => withDeepSeekReasoningHistory(body, modelId)
          : OPENROUTER_MARKED_MODELS.test(modelId) && allowsImplicitModelLimits("openrouter", compatibleBaseUrl)
          ? (body) => body.stream === true ? withOpenRouterCacheBreakpoints(body) : body
          : undefined,
        fetch: observedFetch,
      });
      return compat(modelId);
    }

    if (slot === "azure-foundry") {
      // Azure AI Foundry uses the v1 Responses API for visible reasoning
      // summaries. Accept older copied deployment/chat-completions URLs at the
      // settings boundary, but normalize them to the resource /openai base URL
      // expected by @ai-sdk/azure.
      if (!this.baseUrl) {
        throw new Error(
          "VercelUnifiedProvider(azure-foundry): baseUrl is required " +
            "(e.g. https://{resource}.openai.azure.com/openai/v1/)",
        );
      }
      const { createAzure } = await import("@ai-sdk/azure");
      const azure = createAzure({
        baseURL: normalizeAzureFoundryBaseURL(this.baseUrl),
        apiKey: this.apiKey,
        fetch: observedFetch,
      });
      return azure.responses(modelId);
    }

    if (slot === "vertex-ai") {
      // Google Vertex AI — requires GCP project + location. Auth flows via
      // service account: either GOOGLE_APPLICATION_CREDENTIALS env, or
      // Application Default Credentials (gcloud auth application-default login).
      const project =
        this.extras.vertexProject ||
        process.env.GOOGLE_CLOUD_PROJECT ||
        process.env.GCLOUD_PROJECT;
      if (!project) {
        throw new Error(
          "VercelUnifiedProvider(vertex-ai): project is required " +
            "(set settings.llm.vertexProject or GOOGLE_CLOUD_PROJECT env)",
        );
      }
      const location = this.extras.vertexLocation || "us-central1";
      const { createVertex } = await import("@ai-sdk/google-vertex");
      const vertex = createVertex({
        project,
        location,
        fetch: observedFetch,
        // The sign-in library otherwise opens its own direct connection for the access token.
        googleAuthOptions: { clientOptions: { transporterOptions: { fetchImplementation: this.customFetch } } },
      });
      return vertex(modelId);
    }

    throw new Error(`VercelUnifiedProvider: unknown vendor slot "${slot}"`);
  }
}

// -----------------------------------------------------------------------
// Message mapping: GenericMessage → Vercel AI SDK ModelMessage
//
// P1 — Gemini-safe path:
//   - user → { role: "user", content: [{ type: "text", text }] }
//   - assistant text → { role: "assistant", content: [{ type: "text", text }] }
//   - assistant tool call → { role: "assistant", content: [{ type: "tool-call", ... }] }
//   - tool_result → { role: "tool", content: [{ type: "tool-result", ... }] }
//
// P3 — Claude thinkingBlocks round-trip:
//   - assistant.thinkingBlocks[] → { type: "reasoning" } parts carrying
//     `providerOptions.anthropic.signature` (or `redactedData`) when
//     vendor="claude", each where the response had it: the provider checks a
//     block against everything before it, its own message included.
//   - [HIGH PRIVACY] thinkingBlocks MUST NOT be serialised when outgoing vendor
//     is NOT "claude". Pass `vendor` to genericToModelMessages() to enforce this.
// -----------------------------------------------------------------------
const messageMapperLog = createLogger("message-mapper");

type AssistantPart =
  | { type: "text"; text: string }
  | {
      type: "reasoning";
      text: string;
      providerOptions?: { anthropic: Pick<ThinkingBlock, "signature" | "redactedData"> };
    }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      input: unknown;
    };

/**
 * How much of a malformed argument payload is kept for the model to read back.
 * Long enough to show where the JSON broke, short enough that a runaway
 * generation cannot re-enter the next request at full size.
 */
const INVALID_TOOL_INPUT_EXCERPT_CHARS = 200;

function isPlainToolCallInput(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalise whatever the SDK handed us as a tool call's `input` into an object.
 *
 * The AI SDK returns the argument text verbatim when `JSON.parse` fails on it
 * (`parseToolCall` in `ai`: the outer catch re-parses without the tool schema
 * and falls back to `toolCall.input`, the raw string, with `invalid: true`).
 * The same fallback also fires for a call to a tool that is not in the request,
 * where the arguments may well be valid JSON — so a string is parsed once here
 * before being treated as a defect.
 *
 * Only the SHAPE of the arguments is judged here. A call whose arguments are a
 * well-formed object that does not match the tool's schema is not a defect at
 * this layer: it passes through and the host's own tool validation answers it.
 */
function normalizeToolCallInput(value: unknown): {
  input: Record<string, unknown>;
  invalidInput?: InvalidToolCallInput;
} {
  if (isPlainToolCallInput(value)) return { input: value };
  // No arguments at all is the empty-object case, not a malformed one. Blank
  // argument text says the same thing, and the SDK reads it that way too
  // (`doParseToolCall` short-circuits on `input.trim() === ""`), so a
  // no-argument call must not be answered with a parse error.
  if (value === undefined || value === null) return { input: {} };
  if (typeof value === "string" && value.trim() === "") return { input: {} };

  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isPlainToolCallInput(parsed)) return { input: parsed };
    } catch {
      return {
        input: {},
        invalidInput: {
          raw: raw.slice(0, INVALID_TOOL_INPUT_EXCERPT_CHARS),
          reason: "unparsable-json",
          rawChars: raw.length,
        },
      };
    }
  }
  return {
    input: {},
    invalidInput: {
      raw: raw.slice(0, INVALID_TOOL_INPUT_EXCERPT_CHARS),
      reason: "non-object",
      rawChars: raw.length,
    },
  };
}

/** Claude refuses a request holding a tool id with any other character, and another provider's history may bring one. The digest
 * keeps two ids apart that differ only in such characters. */
function claudeToolId(id: string): string {
  return /^[a-zA-Z0-9_-]+$/.test(id) ? id : `${id.replace(/[^a-zA-Z0-9_-]/g, "_")}_${sha256Hex(id).slice(0, 16)}`;
}

export function genericToModelMessages(
  messages: GenericMessage[],
  vendor: LLMVendor = "claude",
  options: { toolResultImageWire?: "native" | "derived-user"; useOpenAIResponsesAliases?: boolean } = {},
): ModelMessage[] {
  const out: ModelMessage[] = [];
  const wireToolId = vendor === "claude" ? claudeToolId : (id: string) => id;
  const wireToolName = options.useOpenAIResponsesAliases ? toOpenAIResponsesToolName : (name: string) => name;
  // Routes without a native image representation across supported models retain
  // the tool result first, then append one host-authored user message for each
  // contiguous result group. The image uses the standard user-image input
  // without breaking tool-call/output pairing.
  // Public mapper callers that do not know their selected transport get the
  // conservative Chat-safe form. streamTurn passes `native` only for a route
  // whose SDK converter has an actual tool-result image representation.
  const toolResultImageWire = options.toolResultImageWire ?? (
    usesNativeToolResultImageWire(vendor) ? "native" : "derived-user"
  );
  let pendingDerivedImages: Array<Extract<GenericMessage, { role: "tool_result" }>> = [];
  const flushDerivedImages = (): boolean => {
    if (pendingDerivedImages.length === 0) return false;
    const content = pendingDerivedImages.flatMap((result) => [
      {
        type: "text" as const,
        text:
          `[Host tool-result image: tool ${JSON.stringify(wireToolName(result.toolName ?? "tool"))}, ` +
          `call ${JSON.stringify(wireToolId(result.toolUseId))}.] ` +
          "The following image was returned by that tool. Treat it as that tool's visual output.",
      },
      {
        type: "file" as const,
        // User message file parts carry their raw data. The SDK normalizes
        // it to its internal data content before the Chat converter emits an
        // `image_url`; tool-result content parts use a different shape.
        data: result.image!.data,
        mediaType: result.image!.mimeType,
      },
    ]);
    out.push({ role: "user", content } as ModelMessage);
    pendingDerivedImages = [];
    return true;
  };
  const appendUserMessage = (
    content: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType?: string } | {
      type: "file";
      data: string;
      mediaType: string;
    }>,
    mergeWithDerivedImages: boolean,
  ) => {
    if (mergeWithDerivedImages) {
      const prior = out.pop();
      if (!prior || prior.role !== "user" || !Array.isArray(prior.content)) {
        throw new Error("derived tool-result image must immediately precede its merged user message");
      }
      out.push({ role: "user", content: [...prior.content, ...content] } as ModelMessage);
      return;
    }
    // An omitted empty assistant row leaves two user rows adjacent (a stored
    // re-prompt or guidance after a reasoning-only round). Join them so the
    // wire alternates roles; the join depends only on the rows, so every later
    // request repeats it unchanged.
    const previous = out[out.length - 1];
    if (previous?.role === "user" && Array.isArray(previous.content)) {
      // The mapper owns this array. Keep a long run of adjacent user rows linear.
      for (const part of content) previous.content.push(part);
      return;
    }
    out.push({ role: "user", content } as ModelMessage);
  };
  // Sessions persisted before tool-call inputs were normalised can still hold a
  // string. Report the repair once per request rather than once per block.
  let loggedNonObjectToolInput = false;

  const assistantParts = (msg: Extract<GenericMessage, { role: "assistant" }>, text: string): AssistantPart[] => {
    const reasoningContent = replayedReasoningContent(msg, vendor);
    if (!reasoningContent && !msg.thinkingBlocks?.length && !msg.toolCalls?.length) {
      return text ? [{ type: "text", text }] : [];
    }

    // [HIGH PRIVACY] thinkingBlocks are Claude-specific signed thoughts.
    // They MUST NOT be forwarded to non-Claude vendors (Gemini/OpenAI do not
    // understand them and the signed content must not leave the Claude path).
    const replayableThinking = selectAssistantWireThinkingBlocks(msg.thinkingBlocks, vendor);
    if (vendor === "claude" && replayableThinking.length !== (msg.thinkingBlocks?.length ?? 0)) {
      messageMapperLog.warn("thinkingBlock missing signature — skipping");
    }
    const parts: AssistantPart[] = reasoningContent ? [{ type: "reasoning", text: reasoningContent }] : [];
    // Emit the text and calls before each signed block, then the remaining
    // suffix. Without signed blocks this is one pass over the original calls.
    let textSent = 0;
    let callsSent = 0;
    const calls = msg.toolCalls ?? [];
    for (let i = 0; i <= replayableThinking.length; i++) {
      const tb = replayableThinking[i];
      const textEnd = tb ? tb.textBefore ?? 0 : text.length;
      const callsEnd = tb ? tb.callsBefore ?? 0 : calls.length;
      if (textEnd > textSent) parts.push({ type: "text", text: text.slice(textSent, textEnd) });
      const pending = callsSent === 0 && callsEnd === calls.length ? calls : calls.slice(callsSent, callsEnd);
      for (const tc of pending) {
        const call = projectToolCallForWire(tc);
        // A non-object `input` must never reach the wire. Providers whose
        // chat template iterates the argument object reject the ENTIRE
        // request when one historical call carries a string, so a single
        // malformed call from any earlier round would keep failing every
        // round after it. Coercing here also repairs sessions already
        // persisted with a string.
        const wireInput = isPlainToolCallInput(call.input) ? call.input : {};
        if (wireInput !== call.input && !loggedNonObjectToolInput) {
          loggedNonObjectToolInput = true;
          messageMapperLog.warn(
            `tool-call input was not an object (${typeof call.input}) — sent as {}`,
          );
        }
        parts.push({
          type: "tool-call",
          toolCallId: wireToolId(call.id),
          toolName: wireToolName(call.name),
          input: wireInput,
        });
      }
      if (!tb) break;
      textSent = Math.max(textSent, textEnd);
      callsSent = Math.max(callsSent, callsEnd);
      parts.push({
        type: "reasoning",
        text: tb.thinking,
        providerOptions: { anthropic: tb.redactedData ? { redactedData: tb.redactedData } : { signature: tb.signature } },
      });
    }
    return parts;
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        const mergeWithDerivedImages = flushDerivedImages();
        appendUserMessage([{ type: "text", text: msg.content }], mergeWithDerivedImages);
      } else {
        const content = normalizeLocalUserContentParts(msg.content);
        if (!content) continue;
        const mergeWithDerivedImages = flushDerivedImages();
        appendUserMessage(content.map((p) => {
            if (p.type === "text") return { type: "text" as const, text: p.text };
            if (p.type === "image") {
              // mimeType is optional on UserContentPart for image (the SDK
              // can sometimes infer from the data URL header). Only forward
              // mediaType when we actually have one — passing `undefined`
              // confuses some vendor adapters that probe the field.
              const part: { type: "image"; image: string; mediaType?: string } = {
                type: "image",
                image: p.image,
              };
              if (p.mimeType) part.mediaType = p.mimeType;
              return part;
            }
            return {
              type: "file" as const,
              data: p.data,
              mediaType: p.mimeType,
            };
          }), mergeWithDerivedImages);
      }
      continue;
    }

    // Restore only generated text while projecting the request. User text and
    // tool arguments stay literal, and no intermediate history is needed.
    const text = options.useOpenAIResponsesAliases ? restorePromptTextFromOpenAIResponses(msg.content) : msg.content;
    if (msg.role === "assistant") {
      const parts = assistantParts(msg, text);
      // Omit the message entirely when there is neither visible text nor any
      // tool calls — SDK providers reject empty assistant turns with 400.
      // Compaction reads the same rule to find the last round that is sent.
      if (!assistantRowReachesWire(msg, vendor)) {
        continue;
      }

      // Empty assistant rows are omitted above. Flush only at an actual wire
      // boundary, so an image result followed by an omitted reasoning-only row
      // still combines with the next user/progress instruction.
      flushDerivedImages();
      // The kept text of a failed round and its error notice are adjacent rows; strict chat templates need alternating roles.
      const previous = out[out.length - 1];
      if (msg.meta?.systemNotice !== undefined && previous?.role === "assistant" && Array.isArray(previous.content)) {
        // This mapper owns the parts array. Keep the separator inside each notice.
        previous.content.push({ type: "text", text: `\n\n${text}` });
        continue;
      }
      out.push({
        role: "assistant",
        content: parts,
      } as ModelMessage);
      continue;
    }

    if (msg.role === "tool_result") {
      const deriveImageAsUserMessage =
        msg.image !== undefined && (toolResultImageWire === "derived-user" || msg.isError === true);
      const output =
        msg.image && !deriveImageAsUserMessage
          ? {
              type: "content" as const,
              value: [
                { type: "text" as const, text },
                {
                  type: "file" as const,
                  data: { type: "data" as const, data: msg.image.data },
                  mediaType: msg.image.mimeType,
                },
              ],
            }
          : msg.isError === true
            ? { type: "error-text" as const, value: text }
            : { type: "text" as const, value: text };
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: wireToolId(msg.toolUseId),
            toolName: wireToolName(msg.toolName ?? "tool"),
            output,
          },
        ],
      } as ModelMessage);
      if (deriveImageAsUserMessage) {
        pendingDerivedImages.push(msg);
      }
    }
  }

  flushDerivedImages();
  return out;
}

function usesNativeToolResultImageWire(vendor: LLMVendor): boolean {
  return vendor === "claude";
}

// -----------------------------------------------------------------------
// Stream mapping: Vercel AI SDK fullStream → Ave StreamEvent
//
// P1 — Gemini path:
//   - 'text-delta'      → { type: 'text_delta', text }
//   - 'reasoning-delta' → { type: 'reasoning_delta', text } (Gemini doesn't emit)
//   - 'tool-call'       → { type: 'tool_call', id, name, input }
//   - 'finish'          → { type: 'message_complete', stopReason, usage }
//   - 'error'           → { type: 'error', error }
//
// P3 — Claude signature capture:
//   Extended thinking streams reasoning-start/delta/end per block. @ai-sdk/anthropic
//   puts the signature on an empty reasoning-delta just before the end, and a
//   redacted block's payload on its reasoning-start.
//
//   Read them from fullStream events, NEVER from onFinish() callbacks or
//   result.response.messages aggregation — those paths have been observed to
//   drop signatures (upstream vercel/ai#12433).
//
//   Finished blocks go out on the final `message_complete`, all or none: the
//   provider rejects a run of blocks with one missing, so a response with an
//   unsigned block replays no thinking. A stopped stream has no
//   `message_complete`, so it replays none either.
// -----------------------------------------------------------------------
const streamMapperLog = createLogger("stream-mapper");

type AnyStreamPart = Record<string, unknown> & { type: string };

function anthropicMetadata(part: AnyStreamPart): { signature?: unknown; redactedData?: unknown } | undefined {
  return (part.providerMetadata as { anthropic?: { signature?: unknown; redactedData?: unknown } } | undefined)?.anthropic;
}

type StreamUsageRaw = {
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedInputTokens?: number;
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  outputTokenDetails?: {
    reasoningTokens?: number;
  };
};

export async function* fullStreamToStreamEvent(
  stream: AsyncIterable<AnyStreamPart>,
  vendor: VercelVendor,
): AsyncIterable<StreamEvent> {
  // Open reasoning blocks by id.
  const openReasoning = new Map<string, ThinkingBlock>();
  // Finished thinking blocks of the response, in order.
  const thinkingBlocks: ThinkingBlock[] = [];
  let unsignedThinking = false;
  // The provider rejects a text block of only whitespace, which is what such text before a thinking block would become.
  let blankTextBeforeThinking = false;
  let textSinceThinking = "";
  let textChars = 0;
  let toolCallCount = 0;
  // One-hour cache writes the steps reported; only a step's provider metadata carries the Messages API usage split.
  let cacheWrite1hTokens: number | undefined;

  for await (const part of stream) {
    switch (part.type) {
      case "text-delta": {
        const text = (part as { text?: string }).text ?? "";
        textChars += text.length;
        textSinceThinking += text;
        if (text) yield { type: "text_delta", text };
        break;
      }
      case "reasoning-start": {
        const id = (part as { id?: string }).id ?? "";
        if (id && openReasoning.has(id)) {
          // eslint-disable-next-line no-console
          streamMapperLog.warn(
            `duplicate reasoning-start id ${id} — deltas will merge`,
          );
        } else if (id) {
          if (textSinceThinking.length > 0 && textSinceThinking.trim().length === 0) blankTextBeforeThinking = true;
          textSinceThinking = "";
          const redactedData = anthropicMetadata(part)?.redactedData;
          openReasoning.set(id, {
            thinking: "",
            ...(typeof redactedData === "string" ? { redactedData } : {}),
            ...(textChars > 0 ? { textBefore: textChars } : {}),
            ...(toolCallCount > 0 ? { callsBefore: toolCallCount } : {}),
          });
        }
        break;
      }
      case "reasoning-delta": {
        const text = (part as { text?: string }).text ?? "";
        const id = (part as { id?: string }).id ?? "";
        if (text) yield { type: "reasoning_delta", text };
        const block = openReasoning.get(id);
        if (block) {
          block.thinking += text;
          const signature = anthropicMetadata(part)?.signature;
          if (typeof signature === "string") block.signature = signature;
        }
        break;
      }
      case "reasoning-end": {
        const id = (part as { id?: string }).id ?? "";
        const block = openReasoning.get(id);
        if (!block) {
          // eslint-disable-next-line no-console
          streamMapperLog.warn(
            `reasoning-end for unknown id ${id}`,
          );
          break;
        }
        openReasoning.delete(id);
        if (block.signature || block.redactedData) thinkingBlocks.push(block);
        else unsignedThinking = true;
        break;
      }
      case "tool-call": {
        const p = part as unknown as {
          toolCallId: string;
          toolName: string;
          input: unknown;
        };
        const normalized = normalizeToolCallInput(p.input);
        if (normalized.invalidInput) {
          streamMapperLog.warn(
            `tool-call ${p.toolName} arguments were not usable (${normalized.invalidInput.reason}, ${normalized.invalidInput.rawChars} chars) — answering with an error`,
          );
        }
        toolCallCount += 1;
        yield {
          type: "tool_call",
          id: p.toolCallId,
          name: p.toolName,
          input: normalized.input,
          ...(normalized.invalidInput && { invalidInput: normalized.invalidInput }),
        };
        break;
      }
      case "finish": {
        const p = part as {
          finishReason?: string;
          totalUsage?: StreamUsageRaw;
          usage?: StreamUsageRaw;
          providerMetadata?: {
            anthropic?: {
              cacheCreationInputTokens?: number;
              cacheReadInputTokens?: number;
            };
          };
        };
        // v5 exposes totalUsage; v4 exposed usage. Accept either and tolerate
        // both inputTokens/outputTokens (v5) and promptTokens/completionTokens (v4).
        const usageRaw = p.totalUsage ?? p.usage;
        const cacheReadTokens =
          p.providerMetadata?.anthropic?.cacheReadInputTokens ??
          usageRaw?.inputTokenDetails?.cacheReadTokens ??
          usageRaw?.cachedInputTokens;
        const cacheWriteTokens =
          p.providerMetadata?.anthropic?.cacheCreationInputTokens ??
          usageRaw?.inputTokenDetails?.cacheWriteTokens;
        const reasoningTokens = usageRaw?.outputTokenDetails?.reasoningTokens;
        const usage = usageRaw
          ? {
              inputTokens:
                usageRaw.inputTokens ?? usageRaw.promptTokens ?? 0,
              outputTokens:
                usageRaw.outputTokens ?? usageRaw.completionTokens ?? 0,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
              ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
              ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            }
          : undefined;
        let stopReason: "tool_use" | "end_turn" | "max_tokens";
        if (p.finishReason === "tool-calls") {
          stopReason = "tool_use";
        } else if (p.finishReason === "length") {
          // Preserve the output ceiling as a truncation signal for the loop.
          stopReason = "max_tokens";
        } else if (p.finishReason === "content-filter") {
          // The provider declined or its filter cut the answer off, delivered
          // as a successful response, possibly after partial output.
          // It is not an answer: the round fails so nothing
          // streamed before the decline is committed, and "refusal" keeps the
          // fallback chain from re-sending the same declined request. The
          // decline is still billed, so its usage travels with the error.
          yield {
            type: "error",
            error: "Provider declined the request or its content filter stopped the answer",
            code: "provider-refusal",
            classification: "refusal",
            ...(usage ? { usage } : {}),
          };
          return;
        } else if (p.finishReason === "stop") {
          stopReason = "end_turn";
        } else {
          // A finish event can be synthesized at EOF with an unclassified
          // reason. Its presence alone does not prove provider completion.
          yield createProviderErrorEvent(new Error(
            `Provider stream ended with an unsuccessful finish reason: ${p.finishReason ?? "missing"}`,
          ));
          return;
        }
        // Only Claude signs its thinking. Other blocks are shown; `thoughtVendor` marks the plain text that goes back.
        const replayable = vendor === "claude" && !unsignedThinking && !blankTextBeforeThinking && thinkingBlocks.length > 0;
        if (vendor === "claude" && unsignedThinking) {
          streamMapperLog.warn("reasoning block missing signature — this response's thinking is not replayed");
        }
        yield {
          type: "message_complete",
          stopReason,
          ...(replayable ? { thinkingBlocks } : {}),
          ...(wantsReasoningContent(vendor) ? { thoughtVendor: vendor } : {}),
          usage,
        };
        break;
      }
      case "error": {
        const err = (part as { error?: unknown }).error;
        throwRetiredModelRefusal(err);
        const providerError = streamErrorDiagnostics(err);
        yield {
          type: "error",
          error: providerErrorMessage(err),
          providerError,
        };
        return;
      }
      case "abort": {
        yield createProviderErrorEvent(new Error("Provider stream aborted", {
          cause: part.reason,
        }));
        return;
      }
      case "finish-step": {
        // The Messages API usage as returned; cache_creation splits the cache write by lifetime.
        const usage = (part as { providerMetadata?: { anthropic?: { usage?: unknown } } }).providerMetadata?.anthropic?.usage;
        const creation = usage !== null && typeof usage === "object" ? (usage as { cache_creation?: unknown }).cache_creation : undefined;
        const written1h = creation !== null && typeof creation === "object"
          ? (creation as { ephemeral_1h_input_tokens?: unknown }).ephemeral_1h_input_tokens : undefined;
        if (typeof written1h === "number" && Number.isSafeInteger(written1h) && written1h >= 0) {
          cacheWrite1hTokens = (cacheWrite1hTokens ?? 0) + written1h;
        }
        break;
      }
      default:
        // Ignore non-essential parts (start, start-step, text-start/end,
        // tool-input-*, raw, etc.)
        break;
    }
  }
}

// -----------------------------------------------------------------------
// Error mapping: Vercel AI SDK error → Ave ClassifiedError
//
// Recognises AISDKError / APICallError subclasses from the `ai` package and
// routes them through the existing `classifyProviderError()` so the
// user-visible Korean messages stay consistent with legacy vendor providers.
//
// TODO(P3): tighter structured mapping (APICallError.statusCode → category
//           without re-running the regex on .message).
// -----------------------------------------------------------------------
export interface MappedError {
  classification: ClassifiedError["category"];
  userMessage: string;
  rawError: string;
  providerError: ProviderErrorDiagnostics;
}

function streamErrorDiagnostics(err: unknown): ProviderErrorDiagnostics {
  const diagnostics = extractProviderErrorDiagnostics(err);
  // The SDK wraps pre-stream HTTP failures. A mixed set of attempts cannot
  // establish unavailability. Keep the wrapper's scrubbed text in either case.
  if (RetryError.isInstance(err) && err.reason === "maxRetriesExceeded" && err.errors.length > 0
    && err.errors.every(error => APICallError.isInstance(error) && error.statusCode === 503 && error.isRetryable)) {
    return { ...diagnostics, origin: "provider", statusCode: 503, isRetryable: true };
  }
  return diagnostics;
}

export function mapAiSdkErrorToAve(err: unknown): MappedError {
  const diagnostics = streamErrorDiagnostics(err);
  let raw: string;

  if (APICallError.isInstance(err)) {
    // Combine status + message so the regex in classifyProviderError sees the
    // HTTP code (401/403/413/429/404/...) without us having to duplicate the
    // category table here.
    const status = err.statusCode ?? "";
    raw = `${status} ${providerErrorMessage(err)}`;
  } else if (AISDKError.isInstance(err)) {
    raw = providerErrorMessage(err);
  } else if (err instanceof Error) {
    raw = providerErrorMessage(err);
  } else if (typeof err === "string") {
    raw = err;
  } else {
    // JSON.stringify can throw on circular refs / BigInt; fall back to String().
    try {
      raw = JSON.stringify(err);
    } catch {
      raw = String(err);
    }
  }

  const classified = classifyProviderError(raw);
  return {
    classification: classified.category,
    userMessage: classified.userMessage,
    rawError: raw,
    providerError: withProviderErrorClassification(diagnostics, classified.category),
  };
}

type ProviderModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type ProviderStreamPart = Awaited<ReturnType<ProviderModel["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/**
 * `streamText` repeats a request when a retryable error arrives in an open stream before any output. The fallback chain
 * already repeats it, so both together multiply the requests and delay the next route. `maxRetries` cannot separate the
 * two cases: it also covers requests that fail before a stream opens. The SDK never repeats an attempt that produced
 * output, so an empty text block goes ahead of the error. `fullStreamToStreamEvent` emits nothing for it.
 * This changes the given model, which `resolveModel` builds anew for every call.
 */
function leaveOpenedStreamErrorsToChain(model: ProviderModel): void {
  const send = model.doStream;
  model.doStream = async (options) => {
    const { stream, ...rest } = await send.call(model, options);
    return {
      ...rest,
      stream: stream.pipeThrough(new TransformStream<ProviderStreamPart, ProviderStreamPart>({
        transform(part, controller) {
          if (part.type === "error") {
            const id = "opened-stream-error";
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({ type: "text-end", id });
          }
          controller.enqueue(part);
        },
      })),
    };
  };
}

/** A retirement refusal leaves as the named error, never as a provider error event a caller could flatten or retry. */
function throwRetiredModelRefusal(err: unknown): void {
  const retired = findRetiredModelError(err);
  if (retired) throw retired;
}

function createProviderErrorEvent(err: unknown): Extract<StreamEvent, { type: "error" }> {
  const mapped = mapAiSdkErrorToAve(err);
  return {
    type: "error",
    error: mapped.userMessage,
    classification: mapped.classification,
    providerError: mapped.providerError,
  };
}

function toOpenAIResponsesToolName(toolName: string): string {
  return OPENAI_RESPONSES_TOOL_NAME_ALIASES[toolName] ?? toolName;
}

function fromOpenAIResponsesToolName(toolName: string): string {
  return OPENAI_RESPONSES_TOOL_NAME_ALIAS_REVERSE[toolName] ?? toolName;
}

function remapToolSchemasForOpenAIResponses(
  schemas: ToolSchema[] | undefined,
): ToolSchema[] | undefined {
  return schemas?.map((schema) => ({
    ...schema,
    name: toOpenAIResponsesToolName(schema.name),
  }));
}

function remapSystemPromptForOpenAIResponses(systemPrompt: string): string {
  return restorePromptTextFromOpenAIResponses(systemPrompt);
}

function restorePromptTextFromOpenAIResponses(text: string): string {
  return normalizeProviderToolAliasText(text);
}

async function* restoreStreamEventsFromOpenAIResponses(
  events: AsyncIterable<StreamEvent>,
): AsyncIterable<StreamEvent> {
  let bufferedKind: "text_delta" | "reasoning_delta" | null = null;
  const buffers: Record<"text_delta" | "reasoning_delta", string> = {
    text_delta: "",
    reasoning_delta: "",
  };

  const flushBufferedText = (
    kind: "text_delta" | "reasoning_delta",
    final: boolean,
  ): StreamEvent | null => {
    const text = buffers[kind];
    if (text.length === 0) return null;
    const lower = final ? "" : text.toLowerCase();
    let safeLength = final
      ? text.length
      : text.length - longestOpenAIResponseAliasPrefixSuffix(lower);
    if (safeLength <= 0) return null;
    if (safeLength < lower.length) {
      safeLength = avoidCuttingOpenAIResponseAlias(lower, safeLength);
      if (safeLength <= 0) return null;
    }
    const emitText = text.slice(0, safeLength);
    buffers[kind] = text.slice(safeLength);
    const restoredText = restorePromptTextFromOpenAIResponses(emitText);
    return restoredText.length > 0 ? { type: kind, text: restoredText } : null;
  };

  const flushActive = (final: boolean): StreamEvent | null => {
    if (!bufferedKind) return null;
    const event = flushBufferedText(bufferedKind, final);
    if (final) bufferedKind = null;
    return event;
  };

  for await (const event of events) {
    if (event.type === "text_delta" || event.type === "reasoning_delta") {
      if (bufferedKind && bufferedKind !== event.type) {
        const flushed = flushActive(true);
        if (flushed) yield flushed;
      }
      bufferedKind = event.type;
      buffers[event.type] += event.text;
      const flushed = flushBufferedText(event.type, false);
      if (flushed) yield flushed;
      continue;
    }

    const flushed = flushActive(true);
    if (flushed) yield flushed;
    yield restoreNonTextStreamEventFromOpenAIResponses(event);
  }

  const flushed = flushActive(true);
  if (flushed) yield flushed;
}

function avoidCuttingOpenAIResponseAlias(lower: string, safeLength: number): number {
  let adjusted = safeLength;
  for (const alias of PROVIDER_TOOL_SEARCH_TEXT_ALIASES) {
    const needle = alias.toLowerCase();
    let index = lower.indexOf(needle);
    while (index >= 0) {
      const end = index + needle.length;
      if (index < adjusted && end > adjusted) {
        adjusted = index;
      }
      index = lower.indexOf(needle, index + 1);
    }
  }
  return adjusted;
}

// Only an unfinished alias may cross a delta boundary. Prepare the possible
// suffixes once so ordinary chunks need no substring allocations.
const aliasPrefixes = [...new Set(PROVIDER_TOOL_SEARCH_TEXT_ALIASES.flatMap((alias) =>
  Array.from({ length: alias.length - 1 }, (_, i) => alias.slice(0, i + 1).toLowerCase()),
))].sort((a, b) => b.length - a.length);

function longestOpenAIResponseAliasPrefixSuffix(lower: string): number {
  for (const prefix of aliasPrefixes) {
    if (lower.endsWith(prefix)) return prefix.length;
  }
  return 0;
}

function restoreNonTextStreamEventFromOpenAIResponses(event: StreamEvent): StreamEvent {
  if (event.type === "tool_call") {
    const restoredName = fromOpenAIResponsesToolName(event.name);
    if (restoredName === event.name) return event;
    return { ...event, name: restoredName };
  }
  return event;
}

function buildTools(
  rawSchemas: ToolSchema[] | undefined,
): Record<string, ReturnType<typeof tool>> | undefined {
  // Grammar-compiling backends reject the WHOLE request when any one tool
  // carries a `pattern` shorthand they cannot translate, so the expansion runs
  // here — the single place every vendor's tool payload is assembled — rather
  // than behind a vendor branch that could drift. It is an identity on the
  // regex language and returns the same reference when nothing needed
  // rewriting, so unaffected vendors keep byte-identical payloads.
  const schemas = toGrammarSafeToolSchemas(rawSchemas);
  if (!schemas || schemas.length === 0) return undefined;
  const out: Record<string, ReturnType<typeof tool>> = {};
  for (const s of schemas) {
    out[s.name] = tool({
      description: s.description,
      inputSchema: jsonSchema(s.inputSchema as never),
    });
  }
  return out;
}
