import type { LLMSettings } from "../data/settings-store.js";
import { createLogger } from "../lib/logger.js";
import { resolveSubscriptionImageTokenRoute } from "../shared/context-budget.js";
import { errorMessage } from "../shared/error-message.js";
import type { SubscriptionUsageTelemetry } from "../shared/subscription-runtime.js";
import type { LLMProvider, LLMVendor, StreamEvent, StreamTurnParams, TokenUsage } from "./llm/types.js";
import { FallbackProvider } from "./llm/vercel/fallback-chain.js";
import { estimateRequestInputProjection } from "./request-input-projection.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "./telemetry/model-call-ids.js";
import { createSubscriptionUsageCollector } from "./turn/subscription-usage-telemetry.js";

// Usage of the model calls Ave makes outside a conversation turn. A turn stores its own usage in its saved summary; these calls have no
// transcript, so each one is reported here once, when it ends.

const log = createLogger("background-usage");

export interface BackgroundCall {
  kind: ModelCallFunctionId;
  /** The model that served the call, which can be a fallback. */
  vendor: LLMVendor;
  model: string;
  /** Absent when the provider reported none: the call's cost is then unknown, not zero. */
  usage?: TokenUsage;
  subscription?: SubscriptionUsageTelemetry;
  /** The route the call was resolved with; the current settings when absent. A function is read only when the call is priced. */
  llm?: LLMSettings | (() => LLMSettings);
}

let recorder: ((call: BackgroundCall) => void) | undefined;

/** Boot names the process's one recorder. Without it nothing is recorded. */
export function setBackgroundUsageRecorder(next: ((call: BackgroundCall) => void) | undefined): void {
  recorder = next;
}

/** Accounting never changes the outcome of the call it describes; pass a function when building the report can itself fail. */
export function reportBackgroundCall(call: BackgroundCall | (() => BackgroundCall)): void {
  try {
    recorder?.(typeof call === "function" ? call() : call);
  } catch (error) {
    log.warn("background model call not recorded: %s", errorMessage(error));
  }
}

/** Stream a call and report it when it ends, however it ends. A request the provider refused before any output is not usage. */
export async function* streamBackgroundCall(
  provider: LLMProvider,
  params: StreamTurnParams,
  llm?: BackgroundCall["llm"],
): AsyncIterable<StreamEvent> {
  let served: Pick<BackgroundCall, "vendor" | "model"> = { vendor: provider.vendor, model: params.model };
  const source = provider instanceof FallbackProvider
    ? provider.withCallbacks({
        ...(params.singleTry ? { givesUpOn: () => true } : {}),
        onStatus: (status) => {
          if (status.provider && status.model) served = { vendor: status.provider, model: status.model };
        },
      })
    : provider;
  const sent = params.abortSignal?.aborted !== true;
  let answered = false;
  let text = "";
  let thought = "";
  let usage: TokenUsage | undefined;
  let subscriptionUsage: SubscriptionUsageTelemetry | undefined;
  try {
    for await (const event of source.streamTurn(params)) {
      if (event.type !== "error") answered = true;
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "text_replaced") text = event.text;
      else if (event.type === "reasoning_delta") thought += event.text;
      else if (event.type === "message_complete" || event.type === "error") {
        usage = event.usage;
        if (event.type === "message_complete") subscriptionUsage = event.subscriptionUsage;
      }
      yield event;
    }
  } finally {
    if (answered || usage || (sent && params.abortSignal?.aborted)) {
      reportBackgroundCall(() => {
        const kind = params.functionId ?? MODEL_CALL_FUNCTION_IDS.unclassified;
        const runtime = provider.subscriptionRuntime;
        const subscription = runtime && createSubscriptionUsageCollector().record(
          runtime,
          { text, thought, thinkingBlocks: [], toolCalls: [], ...(subscriptionUsage ? { subscriptionUsage } : {}) },
          estimateRequestInputProjection({
            ...params, toolSchemas: params.tools ?? [], imageTokenRoute: resolveSubscriptionImageTokenRoute(runtime),
          }, provider).totalTokens,
        );
        return { kind, ...served, ...(usage ? { usage } : {}), ...(subscription ? { subscription } : {}), ...(llm ? { llm } : {}) };
      });
    }
  }
}
