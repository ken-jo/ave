import type { DecisionModelAddResult, DecisionModelCheckResult, DecisionModelEntry, DecisionModelRef, DecisionModelRemoveResult, DecisionModelsReadResult, DecisionUse } from "../../shared/decision-model.js";
import { hasLoopbackAddress, isDecisionInputLimit, isDecisionModelRef, MAX_DECISION_MODELS, mayReceiveContent, sameDecisionModel, withoutUse } from "../../shared/decision-model.js";
import { resumeJudge } from "../../engine/orchestrator.js";
import { resumeSafetyFilter } from "../../engine/safety-filter.js";
import { activeOrchestrator } from "../../shared/orchestrator.js";
import { SETTINGS } from "../../shared/ipc-channels.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { createCoreChannels } from "../core-command.js";
import type { IpcDeps } from "../types.js";
import { broadcastSettingsFromMain } from "./settings.js";

/** Asks the test question, also for an entry that is not saved yet. A slow answer may only be the model loading, so it is asked again. */
async function checkModel(deps: IpcDeps, entry: DecisionModelEntry): Promise<DecisionModelCheckResult> {
  const { askTestQuestion } = await import("../../engine/decision/decision-model.js");
  let outcome = await askTestQuestion(deps, entry);
  if (outcome.kind === "answers" && outcome.latencyMs > TOOL_TIMEOUT_POLICY.orchestratorMs) outcome = await askTestQuestion(deps, entry);
  if (outcome.kind === "answers") {
    const { latencyMs } = outcome;
    if (latencyMs <= TOOL_TIMEOUT_POLICY.safetyFilterMs) resumeSafetyFilter(entry);
    if (latencyMs > TOOL_TIMEOUT_POLICY.orchestratorMs) return { ok: true, latencyMs, tooSlow: true };
    resumeJudge(entry);
    return { ok: true, latencyMs };
  }
  const { reason, status } = outcome;
  return { ok: false, error: "decision-model-check-failed", reason, ...(status === undefined ? {} : { status }) };
}

/** The decision models the user added. Only these channels read or change the list. */
export function registerDecisionModelHandlers(deps: IpcDeps): void {
  const { settingsService } = deps;
  const { handleRead, handleChange } = createCoreChannels();
  const others = (ref: DecisionModelRef) => settingsService.get("decisionModels").filter((entry) => !sameDecisionModel(entry.ref, ref));

  handleRead(SETTINGS.decisionModels, (): DecisionModelsReadResult => ({ ok: true, models: settingsService.get("decisionModels") }));

  handleChange(SETTINGS.decisionModelAdd, async (body): Promise<DecisionModelAddResult> => {
    const { ref, inputLimitBytes } = body;
    if (!isDecisionModelRef(ref) || !isDecisionInputLimit(inputLimitBytes)) return { ok: false, error: "invalid-decision-model" };
    if (body.runsOnThisComputer === true && !hasLoopbackAddress(ref)) return { ok: false, error: "invalid-decision-model" };
    const uses: readonly DecisionUse[] = Array.isArray(body.uses) && body.uses.includes("tool-results")
      ? body.uses.includes("message") ? ["message", "tool-results"] : ["tool-results"] : ["message"];
    const known = settingsService.get("decisionModels").find((stored) => sameDecisionModel(stored.ref, ref));
    const now = new Date().toISOString();
    const given = body.consent !== true ? {} : Object.fromEntries(uses.map((use) => [use === "message" ? "consentedAt" : "resultsConsentedAt", now]));
    const entry: DecisionModelEntry = {
      ref,
      inputLimitBytes,
      runsOnThisComputer: body.runsOnThisComputer === true,
      // The agreement of the other use stays.
      ...(known?.consentedAt ? { consentedAt: known.consentedAt } : {}),
      ...(known?.resultsConsentedAt ? { resultsConsentedAt: known.resultsConsentedAt } : {}),
      ...given,
    };
    if (!uses.every((use) => mayReceiveContent(entry, use))) return { ok: false, error: "decision-model-consent-required" };
    const checked = await checkModel(deps, entry);
    if (!checked.ok) return checked;
    const kept = others(ref);
    if (kept.length >= MAX_DECISION_MODELS) return { ok: false, error: "decision-model-limit" };
    const models = [...kept, entry];
    await settingsService.set("decisionModels", models);
    await broadcastSettingsFromMain();
    return { ...checked, models };
  });

  handleChange(SETTINGS.decisionModelCheck, async ({ ref }): Promise<DecisionModelCheckResult> => {
    const entry = isDecisionModelRef(ref) && settingsService.get("decisionModels").find((stored) => sameDecisionModel(stored.ref, ref));
    return entry ? checkModel(deps, entry) : { ok: false, error: "invalid-decision-model" };
  });

  handleChange(SETTINGS.decisionModelRemove, async ({ ref, use }): Promise<DecisionModelRemoveResult> => {
    if (!isDecisionModelRef(ref)) return { ok: false, error: "invalid-decision-model" };
    // The other feature may use the same model: then only the agreement of this one goes.
    const isFilter = use === "tool-results";
    const other = isFilter ? activeOrchestrator(settingsService.get("orchestrator"), settingsService.get("decisionModels"))?.judge.ref ?? settingsService.get("orchestrator").judge : settingsService.get("safetyFilter").judge;
    const entry = settingsService.get("decisionModels").find((stored) => sameDecisionModel(stored.ref, ref));
    const rest = entry && withoutUse(entry, isFilter ? "tool-results" : "message", other !== undefined && sameDecisionModel(other, ref));
    const models = rest ? [...others(ref), rest] : others(ref);
    await settingsService.set("decisionModels", models);
    await broadcastSettingsFromMain();
    return { ok: true, models };
  });
}
