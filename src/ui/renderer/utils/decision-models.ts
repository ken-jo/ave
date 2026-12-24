import {
  DECISION_INPUT_LIMIT_BYTES, decisionWiresFor,
  type DecisionFailureReason, type DecisionModelAddResult, type DecisionModelDraft, type DecisionModelRef,
} from "../../../shared/decision-model.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import type { AveApi } from "../types.js";

const CHECK_TEXT: Partial<Record<DecisionFailureReason, string>> = {
  timeout: "agentSetup.check.timeout",
  unreachable: "agentSetup.check.unreachable",
  unauthorized: "agentSetup.check.unauthorized",
  "rate-limited": "agentSetup.check.rateLimited",
};

/** The text for why a test question failed, where there is a better one than the error's own. */
export const decisionRefusalKey = (reason: DecisionFailureReason | undefined): string | undefined => reason && CHECK_TEXT[reason];

type Added = Extract<DecisionModelAddResult, { ok: true }> & { ref: DecisionModelRef };
type Refused = Extract<DecisionModelAddResult, { ok: false }>;

/** Adds a model the person picked, with the first request shape it answers in. */
export async function addDecisionModel(
  api: AveApi, target: Omit<DecisionModelRef, "wire">, kinds: readonly ModelKind[] | undefined, given: Omit<DecisionModelDraft, "ref" | "inputLimitBytes">,
): Promise<Added | Refused> {
  let refusal: Refused | undefined;
  for (const wire of decisionWiresFor(kinds)) {
    const ref: DecisionModelRef = { ...target, wire };
    const result = await api.decisionModelAdd({ ref, inputLimitBytes: DECISION_INPUT_LIMIT_BYTES, ...given });
    if (result.ok) return { ...result, ref };
    refusal ??= result;
    // The next one only after an answer in another shape, or where this provider has no such request and nothing was sent.
    if (result.error !== "decision-model-check-failed" || (result.reason !== "invalid" && result.reason !== "unavailable")) return result;
  }
  return refusal ?? { ok: false, error: "decision-model-check-failed", reason: "unavailable" };
}
