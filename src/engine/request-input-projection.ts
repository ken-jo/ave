import type {
  GenericMessage,
  LLMProvider,
  ProviderRequestInputProjection,
  ProviderRequestInputProjectionParams,
  ToolSchema,
} from "./llm/types.js";
import { estimateMessagesTokens, estimateTokens } from "./auto-compact.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";

export interface RequestInputProjection extends ProviderRequestInputProjection {
  totalTokens: number;
  systemPromptTokens: number;
  messageTokens: number;
  toolSchemaTokens: number;
}

export interface RequestInputProjectionInput extends ProviderRequestInputProjectionParams {
  systemPrompt: string;
  messages: GenericMessage[];
  toolSchemas: ToolSchema[];
}

function isValidProviderRequestInputProjection(value: unknown): value is RequestInputProjection {
  if (!value || typeof value !== "object") return false;
  const {
    totalTokens,
    systemPromptTokens,
    messageTokens,
    toolSchemaTokens,
  } = value as Partial<ProviderRequestInputProjection>;
  return isNonNegativeSafeInteger(totalTokens)
    && isNonNegativeSafeInteger(systemPromptTokens)
    && isNonNegativeSafeInteger(messageTokens)
    && isNonNegativeSafeInteger(toolSchemaTokens)
    && totalTokens === systemPromptTokens + messageTokens + toolSchemaTokens;
}

type ProjectionProvider = Pick<LLMProvider, "projectRequestInput"> & Partial<Pick<LLMProvider, "vendor">>;
type SharedTokenCounts = Partial<Pick<RequestInputProjection, "systemPromptTokens" | "toolSchemaTokens">>;

// Compute pressure in the engine from the exact prompt, wire messages, and exposed schemas sent.
export function estimateRequestInputProjection(
  input: RequestInputProjectionInput,
  provider?: ProjectionProvider,
): RequestInputProjection {
  return projectRoute(input, provider, {});
}

// One synchronous route comparison owns these counts. A later request may reuse
// the same inputs with different tool descriptions, so never keep them on a provider.
export function createRequestInputProjector(input: RequestInputProjectionInput) {
  const shared: SharedTokenCounts = {};
  return (provider: ProjectionProvider, imageTokenRoute?: RequestInputProjectionInput["imageTokenRoute"]) =>
    projectRoute(imageTokenRoute === undefined ? input : { ...input, imageTokenRoute }, provider, shared);
}

function projectRoute(
  input: RequestInputProjectionInput,
  provider: ProjectionProvider | undefined,
  shared: SharedTokenCounts,
): RequestInputProjection {
  try {
    const providerProjection = provider?.projectRequestInput?.(input);
    if (isValidProviderRequestInputProjection(providerProjection)) return providerProjection;
  } catch {
    // Projection hooks are advisory and must not introduce preflight or compaction failures.
  }
  // A native projection owns all of its counts. Share only the common estimator's work.
  shared.systemPromptTokens ??= input.systemPrompt.trim().length > 0
    ? estimateTokens(JSON.stringify({ role: "system", content: input.systemPrompt }))
    : 0;
  // Independent transports own projection; shared API estimates count live images, never compacted stubs.
  const messageTokens = estimateMessagesTokens(input.messages, {
    ...(provider?.vendor !== undefined ? { vendor: provider.vendor } : {}),
    imageRoute: input.imageTokenRoute,
  });
  shared.toolSchemaTokens ??= input.toolSchemas.length > 0
    ? estimateTokens(JSON.stringify({ tools: input.toolSchemas }))
    : 0;
  const { systemPromptTokens, toolSchemaTokens } = shared;
  return {
    totalTokens: systemPromptTokens + messageTokens + toolSchemaTokens,
    systemPromptTokens,
    messageTokens,
    toolSchemaTokens,
  };
}

/**
 * How far a real count may lie from the estimate of the same text; 0.59 is the least an honest one was measured at. Above the range the
 * count holds something the estimate never saw; below it the provider left something out, as some do with cached tokens.
 */
export const COUNT_PER_ESTIMATE = { min: 0.5, max: 1.6 };

/** The size of a request from the provider's count of an earlier one; what was added since costs what this conversation's text has cost. */
export function tokensFromCount(count: number, estimateOfCounted: number, estimate: number): number {
  const ratio = Math.min(COUNT_PER_ESTIMATE.max, Math.max(COUNT_PER_ESTIMATE.min, count / Math.max(1, estimateOfCounted)));
  return Math.max(0, Math.round(count + (estimate - estimateOfCounted) * ratio));
}

export function projectNextTurnInputTokens(params: {
  providerInputTokens: number;
  lastRoundProjection: RequestInputProjection;
  postTurnProjection: RequestInputProjection;
}): number {
  if (params.providerInputTokens <= 0) return params.postTurnProjection.totalTokens;
  return tokensFromCount(params.providerInputTokens, params.lastRoundProjection.totalTokens, params.postTurnProjection.totalTokens);
}
