import type { CustomProviderWire } from "../../../shared/custom-provider.js";
import { resolveImageTokenRoute } from "../../../shared/context-budget.js";
// Retry transient pre-stream failures only; auth, validation, cancellation, and partial output cannot fall back.
import type {
  GenericMessage,
  LLMProvider,
  ProviderRequestInputProjection,
  ProviderRequestInputProjectionParams,
  StreamEvent,
  StreamTurnParams,
} from "../types.js";
import type { LLMVendor } from "../types.js";
import type { ProviderConfig } from "../types.js";
import type { SubscriptionChatRuntimeSelection } from "../../../shared/subscription-runtime.js";
import { createProvider as defaultCreateProvider } from "../provider-factory.js";
import { createLogger } from "../../../lib/logger.js";
import { sleep } from "../../../shared/abortable-deadline.js";
import { errorMessage } from "../../../shared/error-message.js";
import { createRequestInputProjector } from "../../request-input-projection.js";
import { confirmedUnavailable, RetryableStreamEventError } from "../provider-error-diagnostics.js";
import { isPermanentProxyFailure } from "../error-classifier.js";
import { noRetirementEvidence } from "../model-wire-gate.js";
import { RetiredModelError } from "../retired-model-error.js";

const log = createLogger("fallback-chain");

export interface FallbackChainEntry {
  provider: LLMVendor;
  model: string;
  baseUrl?: string;
  wire?: CustomProviderWire;
  vertexProject?: string;
  vertexLocation?: string;
  /** The user chose this entry to serve after the conversation's first model turn. Absent: pre-first-turn only. */
  midConversation?: true;
}

/** Assistant rows the host writes without model output: error notices, and an interrupted row the model never filled. */
function carriesModelOutput(message: Extract<GenericMessage, { role: "assistant" }>): boolean {
  if (message.meta?.systemNotice !== undefined) return false;
  if (message.meta?.interrupted !== true) return true;
  return message.content.trim() !== ""
    || (message.thought ?? "").trim() !== ""
    || (message.thinkingBlocks?.length ?? 0) > 0
    || (message.toolCalls?.length ?? 0) > 0;
}

/** A model turn is committed once history holds model output or a compaction summary of earlier turns. */
function conversationModelTurnCommitted(messages: readonly GenericMessage[]): boolean {
  return messages.some((message) =>
    (message.role === "assistant" && carriesModelOutput(message))
    || (message.role === "user" && message.meta?.compactBoundary === true));
}

/**
 * The routes a failed request may fall back to. Switching models after a committed turn drops the prior
 * reasoning and cache, so mid-conversation only entries the user marked for that may serve, and only where the
 * switch is shown to the user (`announced`); before the first committed turn the whole configured chain may.
 */
function fallbackRoutesFor(
  chain: readonly FallbackChainEntry[],
  messages: readonly GenericMessage[],
  announced: boolean,
): FallbackChainEntry[] {
  if (!conversationModelTurnCommitted(messages)) return [...chain];
  return announced ? chain.filter((entry) => entry.midConversation === true) : [];
}

export interface FallbackCallbacks {
  onFallback?: (from: string, to: string) => void;
  onStatus?: (status: FallbackStatus) => void;
  onAttempt?: (provider: LLMProvider, params: StreamTurnParams) => void;
  /** Set while the caller has another way to answer after such a failure: the route is then neither tried again nor replaced from
   * the chain. Read before each try. */
  readonly givesUpOn?: ((error: unknown) => boolean) | undefined;
}

export interface FallbackStatus {
  phase: "attempt" | "retry" | "fallback";
  label?: string;
  provider?: LLMVendor;
  model?: string;
  attempt?: number;
  maxAttempts?: number;
  from?: string;
  to?: string;
  reason?: string;
}

const MIN_RETRY_WINDOW_MS = 1_000;
const MAX_ATTEMPTS_PER_PROVIDER = 5;
// The limit up to which the AI SDK obeys a named wait time for the other wires.
const MAX_NAMED_WAIT_MS = 60_000;

type ErrorStreamEvent = Extract<StreamEvent, { type: "error" }>;

function isNonRetryable(err: unknown): boolean {
  // User cancellation must propagate without retries or fallback.
  if (err instanceof Error && err.name === "AbortError") return true;

  const msg = errorMessage(err);
  const lower = msg.toLowerCase();
  if (/\b(400|401|403|404)\b/.test(msg)) return true;
  if (/api_key|authentication|unauthorized|forbidden|invalid_model|model_not_found/.test(lower)) return true;
  if (/baseurl is required|project is required|location is required/.test(lower)) return true;
  return false;
}

function isNonRetryableStreamEvent(event: ErrorStreamEvent): boolean {
  // Deterministic request failures go straight to bounded schema/context recovery; 429 remains retryable.
  const classification = event.classification ?? event.providerError?.classification;
  const diagnosticClassification = event.providerError?.classification;
  if (
    classification === "api-key"
    || classification === "model"
    || classification === "context-length"
    || classification === "refusal"
    || diagnosticClassification === "api-key"
    || diagnosticClassification === "model"
    || diagnosticClassification === "context-length"
    || diagnosticClassification === "refusal"
  ) {
    return true;
  }
  if (isPermanentProxyFailure(event.error)) return true;
  const diagnostics = event.providerError;
  if (diagnostics?.isRetryable === false) return true;
  const status = diagnostics?.statusCode;
  return status !== undefined && status !== 429 && status >= 400 && status < 500;
}

// Only retryable first-event errors may enter fallback; later events pass through unchanged.
async function* attemptStream(
  provider: LLMProvider,
  params: StreamTurnParams,
  uncertainPriorAttempt: boolean,
): AsyncIterable<StreamEvent> {
  let firstEvent = true;
  for await (const event of provider.streamTurn(params)) {
    // Preserve provider diagnostics and retry behavior. Only the suspended-child decision needs this bit.
    const ev = uncertainPriorAttempt && event.type === "error" && event.providerError?.statusCode === 503
      ? { ...event, uncertainPriorAttempt: true as const } : event;
    if (firstEvent && ev.type === "error") {
      if (isNonRetryableStreamEvent(ev)) {
        yield ev;
        return;
      }
      // Retain the complete error event across retries without widening exposed provider text.
      throw new RetryableStreamEventError(ev);
    }
    firstEvent = false;
    yield ev;
  }
}

async function* attemptStreamWithRetries(
  provider: LLMProvider,
  params: StreamTurnParams,
  label: string,
  identity: { provider: LLMVendor; model: string },
  history: { uncertain: boolean },
  callbacks?: FallbackCallbacks,
  getRetiredModelId?: () => string | undefined,
): AsyncIterable<StreamEvent> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_PROVIDER; attempt += 1) {
    throwIfAborted(params.abortSignal);
    const retiredModelId = getRetiredModelId?.();
    if (retiredModelId !== undefined) throw lastErr ?? new RetiredModelError(retiredModelId);
    const attemptStartedAt = Date.now();
    callbacks?.onStatus?.({
      phase: "attempt",
      label,
      provider: identity.provider,
      model: identity.model,
      attempt,
      maxAttempts: MAX_ATTEMPTS_PER_PROVIDER,
    });
    try {
      callbacks?.onAttempt?.(provider, params);
      yield* attemptStream(provider, attempt === 1 && callbacks?.givesUpOn ? { ...params, singleTry: true } : params, history.uncertain);
      return;
    } catch (err) {
      throwIfAborted(params.abortSignal);
      if (!(err instanceof RetryableStreamEventError && confirmedUnavailable(err.event))) history.uncertain = true;
      // The wire refused a retired model: another attempt on this route can only be refused again.
      if (err instanceof RetiredModelError || isNonRetryable(err) || callbacks?.givesUpOn?.(err)) throw err;
      lastErr = err;
      const lastAttempt = attempt >= MAX_ATTEMPTS_PER_PROVIDER;
      // Only a program behind a sign-in leaves a named time to Ave. The SDK has already waited it on Ave's own wires, and the
      // ChatGPT plan reports no time.
      const namedWaitMs = !lastAttempt && provider.subscriptionRuntime ? namedRateLimitWaitMs(err) : 0;
      if (namedWaitMs >= MAX_NAMED_WAIT_MS) break;
      if (!lastAttempt && getRetiredModelId?.() === undefined) {
        // Audit retries so slow or unstable gateways remain diagnosable.
        log.warn(`retry: ${label} attempt=${attempt + 1}/${MAX_ATTEMPTS_PER_PROVIDER} reason=${errorMessage(err)}`);
        // Before the wait, so that the person sees why nothing arrives.
        callbacks?.onStatus?.({
          phase: "retry",
          label,
          provider: identity.provider,
          model: identity.model,
          attempt: attempt + 1,
          maxAttempts: MAX_ATTEMPTS_PER_PROVIDER,
          reason: errorMessage(err),
        });
      }
      await waitForAttemptWindow(attemptStartedAt, namedWaitMs, params.abortSignal);
      // Check again before the next attempt or the next route.
      if (lastAttempt || getRetiredModelId?.() !== undefined) break;
    }
  }
  throw lastErr;
}

function makeAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) throw makeAbortError();
}

function namedRateLimitWaitMs(err: unknown): number {
  const seconds = err instanceof RetryableStreamEventError ? err.event.providerError?.rateLimit?.retryAfterSeconds : undefined;
  return (seconds ?? 0) * 1_000;
}

function waitForAttemptWindow(
  startedAt: number,
  namedWaitMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  const remainingMs = Math.max(namedWaitMs, MIN_RETRY_WINDOW_MS - (Date.now() - startedAt));
  if (abortSignal?.aborted) return Promise.reject(makeAbortError());
  if (remainingMs <= 0) return Promise.resolve();
  // Callers match AbortError by name rather than the signal reason.
  return sleep(remainingMs, abortSignal).catch(() => {
    throw makeAbortError();
  });
}

// Reuse the injected secret lookup only when constructing a needed fallback.
export type ApiKeyGetter = (vendor: LLMVendor) => string | Promise<string>;
export type ProviderFactory = (config: ProviderConfig) => LLMProvider;
interface RouteRetirementCheck {
  primaryBaseUrl?: string;
  primaryPresetId?: string;
  /** The saved route's blocking marker: it ends the whole walk with the retired reason. */
  getBlockedModelId?: () => string | undefined;
  getRetiredModelId: (route: Pick<FallbackChainEntry, "provider" | "model" | "baseUrl"> & { presetId?: string }) => string | undefined;
}

export class FallbackProvider implements LLMProvider {
  readonly vendor: LLMVendor;
  readonly subscriptionRuntime?: SubscriptionChatRuntimeSelection;
  readonly listSubscriptionModels?: () => Promise<readonly string[]>;
  constructor(
    private readonly primary: LLMProvider,
    private readonly chain: FallbackChainEntry[],
    private readonly getApiKey: ApiKeyGetter,
    private readonly factory?: ProviderFactory,
    private readonly retirement?: RouteRetirementCheck,
  ) {
    this.vendor = primary.vendor;
    this.subscriptionRuntime = primary.subscriptionRuntime;
    if (primary.listSubscriptionModels) {
      this.listSubscriptionModels = () => primary.listSubscriptionModels!();
    }
  }

  withCallbacks(callbacks: FallbackCallbacks): LLMProvider {
    return {
      vendor: this.vendor,
      ...(this.subscriptionRuntime ? { subscriptionRuntime: this.subscriptionRuntime } : {}),
      ...(this.listSubscriptionModels ? { listSubscriptionModels: this.listSubscriptionModels } : {}),
      projectRequestInput: (input) => this.projectRequestInput(input),
      streamTurn: (params) => this.streamTurnWithCallbacks(params, callbacks),
    };
  }

  /** The primary route alone: no fallback chain, retries or callbacks. A request that must reach exactly the model that
   * answered an earlier one (compaction's cached prefix) uses it, and fails rather than switching model. */
  primaryRoute(): LLMProvider {
    return this.primary;
  }

  projectRequestInput(
    input: ProviderRequestInputProjectionParams,
  ): ProviderRequestInputProjection | undefined {
    // The caller's notice sink is not known here; reserving for a marked route it may withhold only over-reserves.
    const routes = fallbackRoutesFor(this.chain, input.messages, true);
    if (routes.length === 0) return this.primary.projectRequestInput?.(input);

    // Reserve the largest complete projection among routes that may serve this request, never sum mutually exclusive requests.
    const project = createRequestInputProjector(input);
    let projection = project(this.primary);
    for (const entry of routes) {
      // Projection must not construct fallback providers or read their credentials.
      // Each route counts images on its own model's tier.
      const imageTokenRoute = resolveImageTokenRoute({
        vendor: entry.provider,
        model: entry.model,
        ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
      });
      const candidate = project({ vendor: entry.provider }, imageTokenRoute);
      if (candidate.totalTokens > projection.totalTokens) projection = candidate;
    }
    return projection;
  }

  streamTurnWithCallbacks(
    params: StreamTurnParams,
    callbacks?: FallbackCallbacks,
  ): AsyncIterable<StreamEvent> {
    return streamWithFallback(
      this.primary,
      params,
      this.chain,
      this.getApiKey,
      this.factory,
      callbacks,
      this.retirement,
    );
  }

  streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    return this.streamTurnWithCallbacks(params);
  }

  async generateStructured(request: import("../types.js").StructuredOutputRequest): Promise<unknown> {
    return this.primary.generateStructured?.(request);
  }
}

export async function* streamWithFallback(
  primary: LLMProvider,
  params: StreamTurnParams,
  chain: FallbackChainEntry[],
  getApiKey: ApiKeyGetter,
  _createProvider: ProviderFactory = defaultCreateProvider,
  callbacks?: FallbackCallbacks,
  retirement?: RouteRetirementCheck,
): AsyncIterable<StreamEvent> {
  // Construct fallback providers lazily after the primary attempt.
  const getAttempt = (entry: FallbackChainEntry | undefined, apiKey: string): {
    provider: LLMProvider;
    label: string;
    identity: { provider: LLMVendor; model: string };
    attemptParams: StreamTurnParams;
  } => {
    if (!entry) {
      return {
        provider: primary,
        label: `${primary.vendor}/${params.model}`,
        identity: { provider: primary.vendor, model: params.model },
        attemptParams: params,
      };
    }
    // Primary route limits and capabilities cannot be carried into fallback models.
    const {
      outputCeiling: _primaryCeiling,
      outputCeilingSource: _primaryCeilingSource,
      catalogModel: _primaryCatalogModel,
      modelCapabilities: _primaryCapabilities,
      ...fallbackParams
    } = params;
    return {
      provider: _createProvider({
        vendor: entry.provider,
        apiKey,
        model: entry.model,
        ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        ...(entry.wire ? { wire: entry.wire } : {}),
        ...(entry.vertexProject ? { vertexProject: entry.vertexProject } : {}),
        ...(entry.vertexLocation ? { vertexLocation: entry.vertexLocation } : {}),
        getRetiredModelId: retirement
          ? (model) => retirement.getBlockedModelId?.() ?? retirement.getRetiredModelId({ ...entry, model })
          : noRetirementEvidence,
      }),
      label: `${entry.provider}/${entry.model}`,
      identity: { provider: entry.provider, model: entry.model },
      attemptParams: {
        ...fallbackParams,
        model: entry.model,
        ...(params.requestedOutputTokenLimit !== undefined ? { outputTokenLimit: params.requestedOutputTokenLimit } : {}),
      },
    };
  };

  const history = { uncertain: false };
  let previousFailure: { label: string; error: unknown } | undefined;
  const primaryRoute = {
    provider: primary.vendor,
    model: params.model,
    baseUrl: retirement?.primaryBaseUrl,
    presetId: retirement?.primaryPresetId,
  };
  const assertSavedRouteAvailable = () => {
    const model = retirement?.getBlockedModelId?.();
    if (model !== undefined) throw new RetiredModelError(model);
  };
  // A mid-conversation switch must be shown; a caller without a fallback notice cannot show it.
  const routes = fallbackRoutesFor(chain, params.messages, callbacks?.onFallback !== undefined);
  for (const entry of [undefined, ...routes]) {
    throwIfAborted(params.abortSignal);
    assertSavedRouteAvailable();
    const getRetiredModelId = retirement
      ? () => retirement.getBlockedModelId?.() ?? retirement.getRetiredModelId(entry ?? primaryRoute)
      : undefined;
    const retiredModelId = getRetiredModelId?.();
    if (retiredModelId !== undefined) {
      if (!entry) {
        previousFailure = {
          label: `${primary.vendor}/${params.model}`,
          error: new RetiredModelError(retiredModelId),
        };
      }
      continue;
    }
    const apiKey = entry ? await getApiKey(entry.provider) : "";
    throwIfAborted(params.abortSignal);
    // Credential lookup can yield while a newer listing is published.
    assertSavedRouteAvailable();
    if (entry && getRetiredModelId?.() !== undefined) continue;
    const { provider, label, identity, attemptParams } = getAttempt(entry, apiKey);
    if (previousFailure) {
      const from = previousFailure.label;
      const reason = errorMessage(previousFailure.error);
      log.warn(`fallback: ${from}→${label} reason=${reason}`);
      callbacks?.onFallback?.(from, label);
      callbacks?.onStatus?.({ phase: "fallback", from, to: label, reason });
    }
    try {
      yield* attemptStreamWithRetries(provider, attemptParams, label, identity, history, callbacks, getRetiredModelId);
      return;
    } catch (err) {
      throwIfAborted(params.abortSignal);
      assertSavedRouteAvailable();
      // A fallback refused at the wire is skipped like one found retired before selection.
      if (entry && err instanceof RetiredModelError) continue;
      if (isNonRetryable(err) || (!entry && callbacks?.givesUpOn?.(err))) throw err;
      const retiredModelId = entry ? undefined : getRetiredModelId?.();
      previousFailure = { label, error: retiredModelId === undefined ? err : new RetiredModelError(retiredModelId) };
    }
  }
  if (routes.length < chain.length) {
    log.warn(`fallback: ${chain.length - routes.length} configured route(s) withheld after the first model turn: not marked for mid-conversation use, or no fallback notice for this caller`);
  }
  // A retired fallback can leave an older 503 as the final error after an uncertain attempt.
  let lastErr = previousFailure?.error;
  if (history.uncertain && lastErr instanceof RetryableStreamEventError && confirmedUnavailable(lastErr.event)) {
    lastErr = new RetryableStreamEventError({ ...lastErr.event, uncertainPriorAttempt: true });
  }
  // Subscription retries never construct API-key fallbacks; retain the structured event on exhaustion.
  if (primary.subscriptionRuntime && lastErr instanceof RetryableStreamEventError) {
    yield lastErr.event;
    return;
  }
  throw lastErr;
}
