// Asks a decision model typed questions about a state. Every failure is an outcome of its own, never an answer.
// The SDK's decision API is experimental: this is the only file that calls it, and decision-model.test.ts pins what is relied on.
import { AISDKError, APICallError, experimental_decide, Experimental_DecisionRefusalError } from "ai";
import type { DecisionFailure, DecisionModelRef } from "../../shared/decision-model.js";
import { runWithCeiling } from "../../tools/executor-ceiling.js";
import { createDecisionModel } from "../llm/provider-factory.js";
import { RetiredModelError } from "../llm/retired-model-error.js";
import { createSystemSubagentProviderPlan, type SystemSubagentRouteDeps } from "../system-subagent-route.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { recordModelCallUsage } from "../telemetry/model-call-usage.js";

type DecisionQuestion =
  | { type: "boolean"; instructions: string }
  /** Each option with what it means. */
  | { type: "choice"; instructions: string; criteria: Readonly<Record<string, string>> };

type DecisionAnswer<Question extends DecisionQuestion> = Question extends { type: "choice"; criteria: infer Criteria }
  /** A chat model as judge names its option without a distribution; `probabilities` is then absent. */
  ? { type: "choice"; choice: Extract<keyof Criteria, string>; probabilities?: Record<Extract<keyof Criteria, string>, number> }
  : { type: "boolean"; probability: number };

interface DecisionRequest<Questions extends Record<string, DecisionQuestion>> {
  /** What the questions are about. A decision model reads it as data. */
  state: string;
  questions: Questions;
  timeoutMs: number;
  /** The most bytes of state and questions the model accepts. A longer request is not sent and not cut. */
  inputLimitBytes: number;
  signal?: AbortSignal;
}

type DecisionOutcome<Questions extends Record<string, DecisionQuestion>> =
  | {
    kind: "answers";
    answers: { [Id in keyof Questions]: DecisionAnswer<Questions[Id]> };
    latencyMs: number;
    usage: { inputTokens?: number; outputTokens?: number };
  }
  | DecisionFailure;

const failed = (reason: DecisionFailure["reason"], status?: number): DecisionFailure =>
  ({ kind: "failed", reason, ...(status === undefined ? {} : { status }) });

function failureOf(error: unknown): DecisionFailure {
  if (error instanceof RetiredModelError || (error instanceof Error && error.cause instanceof RetiredModelError)) return failed("unavailable");
  if (Experimental_DecisionRefusalError.isInstance(error)) return failed("refused");
  if (APICallError.isInstance(error)) {
    const { statusCode: status } = error;
    if (status === undefined) return failed("unreachable");
    // An accepted request whose body broke off carries the network error; one with the wrong content an SDK error.
    if (status < 400) return failed(AISDKError.isInstance(error.cause) ? "invalid" : "unreachable");
    if (status === 401 || status === 403) return failed("unauthorized", status);
    if (status === 413) return failed("too-large", status);
    if (status === 429 || status === 529) return failed("rate-limited", status);
    return failed(status >= 500 ? "unreachable" : "invalid", status);
  }
  return failed(AISDKError.isInstance(error) ? "invalid" : "unreachable");
}

export async function decide<const Questions extends Record<string, DecisionQuestion>>(
  deps: SystemSubagentRouteDeps,
  ref: DecisionModelRef,
  { state, questions, timeoutMs, inputLimitBytes, signal }: DecisionRequest<Questions>,
): Promise<DecisionOutcome<Questions>> {
  const questionText = JSON.stringify(questions);
  if (Buffer.byteLength(state) + Buffer.byteLength(questionText) > inputLimitBytes) return failed("too-large");
  const startedAt = performance.now();
  const outcome = await runWithCeiling(async (abortSignal) => {
    const plan = createSystemSubagentProviderPlan(deps, ref.vendor, ref.model, ref.route);
    const apiKey = plan?.secretKey ? await deps.settingsService.getSecret(plan.secretKey) : null;
    const config = plan?.providerConfig(apiKey);
    const model = config && await createDecisionModel(config, ref.model, ref.wire);
    if (!model) return undefined;
    return experimental_decide({
      model,
      state,
      questions,
      abortSignal,
      // The caller has a fixed answer for a failure and no time for a second attempt.
      maxRetries: 0,
      // A chat judge on the Responses wire stores the request by default.
      ...(ref.wire === "chat" ? { providerOptions: { openai: { store: false }, azure: { store: false } } } : {}),
      telemetry: { recordInputs: false, recordOutputs: false, functionId: MODEL_CALL_FUNCTION_IDS.decision },
    });
  }, timeoutMs, signal, "decision model");
  if (!outcome.ok) {
    if (outcome.reason === "ceiling") return failed("timeout");
    return outcome.reason === "user-abort" ? failed("cancelled") : failureOf(outcome.error);
  }
  if (!outcome.value) return failed("unavailable");
  const { answers, usage: { inputTokens, outputTokens } } = outcome.value;
  recordModelCallUsage({
    functionId: MODEL_CALL_FUNCTION_IDS.decision, vendor: ref.vendor, model: ref.model,
    systemPrompt: questionText, tools: undefined,
    usage: { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 },
  });
  return {
    kind: "answers",
    answers: answers as { [Id in keyof Questions]: DecisionAnswer<Questions[Id]> },
    latencyMs: Math.round(performance.now() - startedAt),
    usage: { inputTokens, outputTokens },
  };
}
