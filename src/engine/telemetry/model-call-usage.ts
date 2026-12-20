// One usage record per provider request, written as a step span to the AVE_TELEMETRY sink.
// It carries counts and sha256 digests only: the digests show when the system prompt or the tool list
// changed between requests (each change re-writes the provider's prompt cache), without the text.
import { createHash } from "node:crypto";
import { trace, type Tracer } from "@opentelemetry/api";
import type { ProviderRequestInputProjection, TokenUsage } from "../llm/types.js";
import type { ModelCallFunctionId } from "./model-call-ids.js";
import { isModelCallUsageRecording, stepEventAttributes } from "./tracing.js";

/** What only the caller knows about a request: where it sits in a conversation and what the engine projected. */
export interface ModelCallUsageContext {
  sessionId?: string;
  turnId?: string;
  round?: number;
  projection?: ProviderRequestInputProjection;
}

export interface ModelCallUsageInput {
  functionId: ModelCallFunctionId;
  vendor: string;
  model: string;
  /** The system prompt exactly as sent. Digested, never written. */
  systemPrompt: string;
  /** The tool definitions exactly as sent, in order. Digested, never written. */
  tools: readonly unknown[] | undefined;
  usage: TokenUsage;
  context?: ModelCallUsageContext;
}

/** The digest function, kept on an object so a test can prove it never runs while recording is off. */
export const modelCallUsageDigest = {
  sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  },
};

/** Record one provider request. A no-op, with no digest computed, unless a telemetry sink is recording. */
export function recordModelCallUsage(input: ModelCallUsageInput, tracer: Tracer = trace.getTracer("ave")): void {
  if (!isModelCallUsageRecording()) return;
  const { usage, context } = input;
  const sessionId = context?.sessionId;
  // Its own span (a child of the active turn, when there is one), not an event on the turn span: a long turn
  // already carries many step and decision events, and a span drops events past its event limit silently.
  const attributes = stepEventAttributes("LLM_USAGE", {
    functionId: input.functionId,
    routeVendor: input.vendor,
    routeModel: input.model,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(context?.turnId === undefined ? {} : { turnId: context.turnId }),
    ...(context?.round === undefined ? {} : { round: context.round }),
    ...(context?.projection === undefined ? {} : {
      projSystemTokens: context.projection.systemPromptTokens,
      projMessageTokens: context.projection.messageTokens,
      projToolTokens: context.projection.toolSchemaTokens,
    }),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
    systemSha256: modelCallUsageDigest.sha256(input.systemPrompt),
    toolsSha256: modelCallUsageDigest.sha256(JSON.stringify(input.tools ?? [])),
  });
  // The span names the session only when the id passed the step tracer's id shape.
  const session = attributes["ave.step.sessionId"];
  const span = tracer.startSpan("ave.step", session === undefined ? {} : { attributes: { "ave.session_id": session } });
  span.addEvent("ave.step", attributes);
  span.end();
}
