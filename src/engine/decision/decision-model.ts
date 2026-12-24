// Asks a decision model typed questions about a state. Every failure is an outcome of its own, never an answer.
// The SDK's decision API is experimental: this is the only file that calls it, and decision-model.test.ts pins what is relied on.
import { AISDKError, APICallError, experimental_decide, Experimental_DecisionRefusalError } from "ai";
import { mayReceiveContent, type DecisionContent, type DecisionFailure, type DecisionModelEntry } from "../../shared/decision-model.js";
import { resolveContextWindowForRoute } from "../../shared/context-budget.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { runWithCeiling } from "../../tools/executor-ceiling.js";
import { createDecisionModel } from "../llm/provider-factory.js";
import { RetiredModelError } from "../llm/retired-model-error.js";
import { createSystemSubagentProviderPlan, systemSubagentLlmSettings, type SystemSubagentRouteDeps } from "../system-subagent-route.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "../telemetry/model-call-ids.js";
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
  signal?: AbortSignal;
  /** What `state` holds; the user agreed to each kind apart. */
  content?: DecisionContent;
  /** Who asks, so its use is counted apart. */
  functionId?: ModelCallFunctionId;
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

/** The only way to a decision model. It takes the entry the user added, so consent and the input limit hold for every caller. */
export async function decide<const Questions extends Record<string, DecisionQuestion>>(
  deps: SystemSubagentRouteDeps,
  entry: DecisionModelEntry,
  { state, questions, timeoutMs, signal, content, functionId = MODEL_CALL_FUNCTION_IDS.decision }: DecisionRequest<Questions>,
): Promise<DecisionOutcome<Questions>> {
  if (!mayReceiveContent(entry, content)) return failed("consent-required");
  const { ref } = entry;
  const questionText = JSON.stringify(questions);
  // A longer request is not sent and not cut.
  if (Buffer.byteLength(state) + Buffer.byteLength(questionText) > entry.inputLimitBytes) return failed("too-large");
  let spent: { inputTokens?: number; outputTokens?: number } | undefined;
  const startedAt = performance.now();
  const outcome = await runWithCeiling(async (abortSignal) => {
    const plan = createSystemSubagentProviderPlan(deps, ref.vendor, ref.model, ref.route);
    const apiKey = plan?.secretKey ? await deps.settingsService.getSecret(plan.secretKey) : null;
    const config = plan?.providerConfig(apiKey);
    if (!config) return undefined;
    const facts = resolveContextWindowForRoute(
      systemSubagentLlmSettings(deps.settingsService, ref), deps.settingsService.get("marketplace").installedProviderPresets,
    );
    const model = await createDecisionModel(config, ref.model, ref.wire, (usage) => { spent = usage; }, facts);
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
      telemetry: { recordInputs: false, recordOutputs: false, functionId },
    });
  }, timeoutMs, signal, "decision model");
  // Every answered request is counted here, also one whose answer was refused or unusable.
  if (spent) {
    recordModelCallUsage({
      functionId, vendor: ref.vendor, model: ref.model,
      systemPrompt: questionText, tools: undefined,
      usage: { inputTokens: spent.inputTokens ?? 0, outputTokens: spent.outputTokens ?? 0 },
    });
  }
  if (!outcome.ok) {
    if (outcome.reason === "ceiling") return failed("timeout");
    return outcome.reason === "user-abort" ? failed("cancelled") : failureOf(outcome.error);
  }
  if (!outcome.value) return failed("unavailable");
  const { answers, usage: { inputTokens, outputTokens } } = outcome.value;
  return {
    kind: "answers",
    answers: answers as { [Id in keyof Questions]: DecisionAnswer<Questions[Id]> },
    latencyMs: Math.round(performance.now() - startedAt),
    usage: { inputTokens, outputTokens },
  };
}

/** One fixed harmless question: whether the model answers at all, and how fast. */
export function askTestQuestion(deps: SystemSubagentRouteDeps, entry: DecisionModelEntry) {
  return decide(deps, entry, {
    state: "The sky is blue.",
    content: "test",
    questions: { check: { type: "boolean", instructions: "Does the text name a color?" } },
    timeoutMs: TOOL_TIMEOUT_POLICY.decisionModelCheckMs,
  });
}
