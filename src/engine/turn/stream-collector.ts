import { raceWithAbort } from "../../shared/abortable-deadline.js";
import type { LLMProvider, StreamTurnParams, StreamEvent, ToolCallBlock, ToolSchema, GenericMessage, TokenUsage, ThinkingBlock, LLMVendor } from "../llm/types.js";
import { isContextLengthError } from "../auto-compact.js";
import { offersFileResultRead } from "./file-batch-offer.js";
import { offersResultRead } from "./result-read.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { classifyProviderError, type ClassifiedError } from "../llm/error-classifier.js";
import {
  extractProviderErrorDiagnostics,
  confirmedUnavailable,
  RetryableStreamEventError,
  withProviderErrorClassification,
  type ProviderErrorDiagnostics,
  type ProviderErrorReason,
} from "../llm/provider-error-diagnostics.js";
import { t } from "../../i18n/index.js";
import { isValidToolUseId } from "../../shared/tool-use-id.js";
import type { LLMSettings } from "../../data/settings-store.js";
import {
  normalizeSubscriptionUsageTelemetry,
  type SubscriptionContextReport,
  type SubscriptionUsageTelemetry,
} from "../../shared/subscription-runtime.js";
import { providerMatchesActiveChatRuntime } from "./provider.js";
import { errorMessage } from "../../shared/error-message.js";
import { imageInputRecoveryMessage } from "../../shared/model-capability-settings.js";
import { RetiredModelError } from "../llm/retired-model-error.js";

// Subscription results that another attempt cannot change, with the text that says what to do.
const SUBSCRIPTION_STOP_TEXT = {
  "subscription-runtime-incompatible": "be_streamCollector.subscriptionOutputRefused",
  "subscription-runtime-version-unsupported": "subscriptionProvidersSection.errorRuntimeVersionUnsupported",
  "subscription-sign-in-rejected": "be_streamCollector.subscriptionSignInRejected",
  "subscription-usage-limit": "be_streamCollector.subscriptionUsageLimit",
  "subscription-model-changed": "be_streamCollector.subscriptionModelChanged",
} as const;

export interface ActiveRuntimeStreamGuard {
  getLlm: () => Pick<LLMSettings, "activeChatRuntime" | "retiredProvider">;
  onMismatch: () => void;
}

export interface StreamCollectParams {
  provider: LLMProvider;
  model: string;
  systemPrompt: string;
  messages: GenericMessage[];
  toolSchemas: ToolSchema[];
  // Sampling stays provider-owned; resolved output and thinking controls remain separate from stream presentation.
  llmSettings: Pick<StreamTurnParams,
    "thinkingBudgetTokens" | "requestedThinkingBudgetTokens" | "reasoningEffort" | "outputTokenLimit"
    | "requestedOutputTokenLimit" | "outputCeiling" | "outputCeilingSource" | "catalogModel" | "modelCapabilities"
  > & {
    streamSmoothing: "none" | "word" | "char";
    enableThinking: boolean;
  };
  abortSignal?: AbortSignal;
  // Prefill marks the final assistant row as a partial response to continue verbatim.
  continuationPrefill?: boolean;
  promptCacheKey?: string;
  promptCacheTtl?: StreamTurnParams["promptCacheTtl"];
  /** The call class and, for chat rounds, the round's identity and projection; see `StreamTurnParams`. */
  functionId?: StreamTurnParams["functionId"];
  usageContext?: StreamTurnParams["usageContext"];

  onReasoningDelta?: (text: string) => void;
  onTextDelta?: (text: string) => void;
  /** The provider took back streamed text; `text` is all the round has now. */
  onTextReplaced?: (text: string) => void;
  /** Called with the exact request handed to the provider, just before it is sent. */
  onRequestStarted?: (request: StreamTurnParams) => void;
  onRequestControls?: StreamTurnParams["onRequestControls"];
}

export type StreamCollectResult =

  | {
      kind: "ok";
      text: string;
      thought: string;
      thinkingBlocks: ThinkingBlock[];
      thoughtVendor?: LLMVendor;
      toolCalls: ToolCallBlock[];
      stopReason: "end_turn" | "tool_use" | "max_tokens";
      callsMayBeMissing?: true;
      usage?: TokenUsage;
      subscriptionUsage?: SubscriptionUsageTelemetry;
      subscriptionContext?: SubscriptionContextReport;
    }

  | { kind: "interrupted"; text: string }

  /** `began` says that text, reasoning or a tool call of this round came before the refusal, so the request may not be repeated. */
  | { kind: "context_error"; errorMessage: string; began: boolean }

  | {
      kind: "stream_error";
      userMessage: string;
      classification: string;
      providerError: ProviderErrorDiagnostics;
      unavailableBeforeOutput?: true;
      /** Billed usage the provider reported for a failed round (a decline). */
      usage?: TokenUsage;
      /** Tools whose calls a connected program had already handed over. None of them ran. */
      droppedCalls?: string[];
    };

/** Name the provider's own reason when the classified text would hide it (a retry wrapper reads "Provider returned error").
 * Display only: the classification that drives recovery is unchanged. */
function withProviderReason(classified: ClassifiedError, reason: ProviderErrorReason | undefined): string {
  if (!reason) return classified.userMessage;
  if (classified.category === "rate-limit" || reason.statusCode === 429) {
    return t("be_errorClassifier.rateLimitWithReason", { reason: reason.message });
  }
  return classified.category === "unknown" ? t("be_errorClassifier.unknownError", { raw: reason.message }) : classified.userMessage;
}

// Recheck the active route beside dispatch to cover independently constructed or stale loops.
export async function collectActiveRuntimeRoundStream(
  params: StreamCollectParams,
  activeRuntime: ActiveRuntimeStreamGuard,
  partialText?: () => string,
): Promise<StreamCollectResult> {
  if (!providerMatchesActiveChatRuntime(params.provider, activeRuntime.getLlm())) {
    activeRuntime.onMismatch();
    return Promise.resolve({ kind: "interrupted", text: "" });
  }
  // Some providers wait indefinitely for another event after cancellation.
  // Race once per round. The collector ignores late events on this signal.
  if (!params.abortSignal) return collectRoundStream(params);
  try {
    return await raceWithAbort(collectRoundStream(params), params.abortSignal);
  } catch (error) {
    if (!params.abortSignal.aborted) throw error;
    return { kind: "interrupted", text: partialText?.() ?? "" };
  }
}

export async function collectRoundStream(
  params: StreamCollectParams,
): Promise<StreamCollectResult> {
  const {
    provider,
    model,
    systemPrompt,
    messages,
    toolSchemas,
    llmSettings,
    abortSignal,
    continuationPrefill,
    onReasoningDelta,
    onTextDelta,
  } = params;

  if (abortSignal?.aborted) {
    return { kind: "interrupted", text: "" };
  }

  let text = "";
  let thought = "";
  let thinkingBlocks: ThinkingBlock[] = [];
  let thoughtVendor: LLMVendor | undefined;
  const toolCalls: ToolCallBlock[] = [];
  const toolCallIds = new Set<string>();
  // A replacement can clear a partial answer, but it cannot undo having streamed it.
  let began = false;
  let stopReason: "end_turn" | "tool_use" | "max_tokens" = "end_turn";
  let callsMayBeMissing: true | undefined;
  const droppedCalls = () => {
    const names = toolCalls.filter((call) => call.invalidInput?.reason === "not-run").map((call) => call.name);
    return names.length > 0 ? { droppedCalls: names } : {};
  };
  let usage: TokenUsage | undefined;
  let subscriptionUsage: SubscriptionUsageTelemetry | undefined;
  let subscriptionContext: SubscriptionContextReport | undefined;
  let sawMessageComplete = false;

  const batchRead = offersFileResultRead(toolSchemas);
  const wireMessages = prepareMarkedToolResultsForWire(messages, batchRead || offersResultRead(toolSchemas), batchRead);

  try {
    const request: StreamTurnParams = {
      model,
      systemPrompt,
      messages: wireMessages,
      tools: toolSchemas.length > 0 ? toolSchemas : undefined,
      streamSmoothing: llmSettings.streamSmoothing as never,
      enableThinking: llmSettings.enableThinking,
      ...(llmSettings.thinkingBudgetTokens === undefined
        ? {}
        : { thinkingBudgetTokens: llmSettings.thinkingBudgetTokens }),
      ...(continuationPrefill ? { continuationPrefill: true } : {}),
      ...(params.promptCacheKey === undefined ? {} : { promptCacheKey: params.promptCacheKey }),
      ...(params.promptCacheTtl === undefined ? {} : { promptCacheTtl: params.promptCacheTtl }),
      // API limits resolve before collection; managed runtimes own their protocol output controls.
      ...(llmSettings.outputTokenLimit === undefined
        ? {}
        : { outputTokenLimit: llmSettings.outputTokenLimit }),
      ...(llmSettings.outputCeiling === undefined ? {} : { outputCeiling: llmSettings.outputCeiling }),
      ...(llmSettings.outputCeilingSource === undefined ? {} : { outputCeilingSource: llmSettings.outputCeilingSource }),
      ...(llmSettings.modelCapabilities === undefined ? {} : { modelCapabilities: llmSettings.modelCapabilities }),
      ...(llmSettings.requestedOutputTokenLimit === undefined ? {} : { requestedOutputTokenLimit: llmSettings.requestedOutputTokenLimit }),
      ...(llmSettings.requestedThinkingBudgetTokens === undefined ? {} : { requestedThinkingBudgetTokens: llmSettings.requestedThinkingBudgetTokens }),
      ...(llmSettings.reasoningEffort === undefined ? {} : { reasoningEffort: llmSettings.reasoningEffort }),
      ...(llmSettings.catalogModel === undefined ? {} : { catalogModel: llmSettings.catalogModel }),
      ...(params.onRequestControls === undefined ? {} : { onRequestControls: params.onRequestControls }),
      ...(params.functionId === undefined ? {} : { functionId: params.functionId }),
      ...(params.usageContext === undefined ? {} : { usageContext: params.usageContext }),
      abortSignal,
    };
    params.onRequestStarted?.(request);
    for await (const event of provider.streamTurn(request) as AsyncIterable<StreamEvent>) {
      if (abortSignal?.aborted) return { kind: "interrupted", text };
      switch (event.type) {
        case "reasoning_delta":
          began ||= event.text !== "";
          thought += event.text;
          onReasoningDelta?.(event.text);
          break;
        case "text_delta":
          began ||= event.text !== "";
          text += event.text;
          onTextDelta?.(event.text);
          break;
        case "text_replaced":
          began ||= event.text !== "";
          text = event.text;
          params.onTextReplaced?.(event.text);
          break;
        case "tool_call":
          began = true;
          if (!isValidToolUseId(event.id)) {
            return {
              kind: "stream_error",
              userMessage: t("be_streamCollector.streamError", {
                userMessage: "Provider returned an invalid tool call ID.",
              }),
              classification: "unknown",
              providerError: {
                origin: "unknown",
                classification: "unknown",
                messagePreview: "invalid tool_call id in assistant response",
              },
            };
          }
          if (toolCallIds.has(event.id)) {
            return {
              kind: "stream_error",
              userMessage: t("be_streamCollector.streamError", {
                userMessage: "Provider returned duplicate tool call IDs.",
              }),
              classification: "unknown",
              providerError: {
                origin: "unknown",
                classification: "unknown",
                messagePreview: "duplicate tool_call id in one assistant response",
              },
            };
          }
          toolCallIds.add(event.id);
          toolCalls.push({
            id: event.id,
            name: event.name,
            input: event.input,
            ...(event.invalidInput && { invalidInput: event.invalidInput }),
          });
          break;
        case "message_complete":
          sawMessageComplete = true;
          stopReason = event.stopReason;
          callsMayBeMissing = event.callsMayBeMissing;
          if (event.thinkingBlocks && event.thinkingBlocks.length > 0) {
            thinkingBlocks = event.thinkingBlocks;
          }
          thoughtVendor = event.thoughtVendor;
          if (event.usage) usage = event.usage;
          subscriptionContext = event.subscriptionContext;
          if (event.subscriptionUsage) {
            subscriptionUsage = normalizeSubscriptionUsageTelemetry(event.subscriptionUsage);
          }
          break;
        case "error": {
          if (abortSignal?.aborted) return { kind: "interrupted", text };
          const rawForClassification = event.providerError?.messagePreview ?? event.error;
          // Subscription diagnostics are host-recovery-only; never build visible errors from their private preview.
          const classified = classifyProviderError(
            provider.subscriptionRuntime ? event.error : rawForClassification,
          );
          if (isContextLengthError(rawForClassification, { classification: classified.category, ...event.providerError })) {
            return { kind: "context_error", errorMessage: rawForClassification, began };
          }
          const imageInputRefused = event.code === "image-input-unsupported";
          const providerDeclined = event.code === "provider-refusal";
          const subscriptionModelRefused = provider.subscriptionRuntime !== undefined
            && event.providerError?.providerCode === "subscription-model-not-supported";
          const subscriptionNativeRequired = provider.subscriptionRuntime !== undefined
            && event.providerError?.providerCode === "subscription-runtime-native-required";
          const subscriptionUnauthenticated = provider.subscriptionRuntime !== undefined
            && event.providerError?.providerCode === "subscription-runtime-unauthenticated";
          const subscriptionReleaseMetadataUnavailable = provider.subscriptionRuntime !== undefined
            && event.providerError?.providerCode === "subscription-runtime-release-metadata-unavailable";
          const subscriptionStopText = provider.subscriptionRuntime !== undefined && event.providerError?.providerCode !== undefined
            && Object.hasOwn(SUBSCRIPTION_STOP_TEXT, event.providerError.providerCode)
            ? SUBSCRIPTION_STOP_TEXT[event.providerError.providerCode as keyof typeof SUBSCRIPTION_STOP_TEXT] : undefined;
          const subscriptionRateLimited = provider.subscriptionRuntime !== undefined && event.providerError?.classification === "rate-limit";
          const retryAfterSeconds = event.providerError?.rateLimit?.retryAfterSeconds;
          const classification = providerDeclined
            ? "refusal"
            : imageInputRefused || subscriptionModelRefused
              ? "model" : event.providerError?.providerCode === "subscription-usage-limit"
                ? "rate-limit" : event.providerError?.classification ?? classified.category;
          const userMessage = imageInputRefused
            ? `${t("be_streamCollector.imageInputUnsupported")} ${imageInputRecoveryMessage(t)}`
            : providerDeclined
              ? t("be_streamCollector.providerRefusal")
              : subscriptionModelRefused
                ? t("be_errorClassifier.modelNotFound")
                : subscriptionNativeRequired
                  ? t("be_streamCollector.nativeRuntimeRequired")
                  : subscriptionUnauthenticated
                    ? t("be_streamCollector.runtimeUnauthenticated")
                    : event.providerError?.providerCode === "subscription-proxy-unusable"
                    ? t("be_streamCollector.subscriptionProxyUnusable")
                    : subscriptionReleaseMetadataUnavailable
                      ? t("be_streamCollector.runtimeReleaseMetadataUnavailable")
                      : subscriptionStopText
                        ? t(subscriptionStopText)
                      : subscriptionRateLimited
                        ? retryAfterSeconds
                          ? t("be_streamCollector.subscriptionRateLimitWait", { minutes: Math.ceil(retryAfterSeconds / 60) })
                          : t("be_errorClassifier.rateLimitExceeded")
                      : provider.subscriptionRuntime
                        ? classified.userMessage
                        : withProviderReason(classified, event.providerError?.providerReason);
          const providerError = withProviderErrorClassification(
            event.providerError ?? extractProviderErrorDiagnostics(event.error),
            classification,
          );
          return {
            kind: "stream_error",
            userMessage,
            classification,
            providerError,
            ...(!began && !sawMessageComplete && confirmedUnavailable(event, classification) ? { unavailableBeforeOutput: true } : {}),
            ...(event.usage ? { usage: event.usage } : {}),
            ...droppedCalls(),
          };
        }
      }
    }
  } catch (err) {
    if (abortSignal?.aborted) {
      return { kind: "interrupted", text };
    }
    if (err instanceof RetiredModelError) {
      return {
        kind: "stream_error",
        userMessage: t("app.retiredModelNoticeTitle", { model: err.model }),
        classification: "model",
        providerError: {
          origin: "unknown",
          classification: "model",
          providerCode: "model-retired",
          messagePreview: err.message,
        },
      };
    }
    const raw = errorMessage(err);
    const classified = classifyProviderError(raw);
    // A repeated event carries text that is already classified; its own preview is what a single event is shown from. Display only.
    const shown = err instanceof RetryableStreamEventError && !provider.subscriptionRuntime
      ? classifyProviderError(err.event.providerError?.messagePreview ?? err.event.error) : classified;
    const diagnostics = extractProviderErrorDiagnostics(err);
    if (isContextLengthError(err, { classification: classified.category, ...diagnostics })) {
      return { kind: "context_error", errorMessage: raw, began };
    }
    return {
      kind: "stream_error",
      userMessage: provider.subscriptionRuntime ? classified.userMessage : withProviderReason(shown, diagnostics.providerReason),
      classification: classified.category,
      providerError: withProviderErrorClassification(diagnostics, classified.category),
      ...(!began && !sawMessageComplete && err instanceof RetryableStreamEventError
        && confirmedUnavailable(err.event, classified.category) ? { unavailableBeforeOutput: true } : {}),
      ...droppedCalls(),
    };
  }

  if (abortSignal?.aborted) return { kind: "interrupted", text };
  if (!sawMessageComplete) {
    return {
      kind: "stream_error",
      userMessage: t("be_streamCollector.streamEndedWithoutCompletion"),
      classification: "unknown",
      providerError: {
        origin: "unknown",
        classification: "unknown",
        messagePreview: "model stream ended without message_complete",
      },
    };
  }

  // The output limit can cut a call off before any argument text arrived. It then reads as `{}`,
  // which a tool with only optional arguments would accept.
  const lastCall = toolCalls.at(-1);
  if (stopReason === "max_tokens" && lastCall && !lastCall.invalidInput && Object.keys(lastCall.input).length === 0) {
    lastCall.invalidInput = { raw: "", reason: "unparsable-json", rawChars: 0 };
  }

  return {
    kind: "ok",
    text,
    thought,
    thinkingBlocks,
    ...(thoughtVendor ? { thoughtVendor } : {}),
    toolCalls,
    stopReason,
    ...(callsMayBeMissing ? { callsMayBeMissing } : {}),
    usage,
    ...(subscriptionUsage ? { subscriptionUsage } : {}),
    ...(subscriptionContext ? { subscriptionContext } : {}),
  };
}
