import type { DecisionModelAddResult, DecisionModelCheckResult, DecisionModelEntry, DecisionModelRef, DecisionModelRemoveResult, DecisionModelsReadResult } from "../../shared/decision-model.js";
import { hasLoopbackAddress, isDecisionInputLimit, isDecisionModelRef, MAX_DECISION_MODELS, mayReceiveContent, sameDecisionModel } from "../../shared/decision-model.js";
import { resumeJudge } from "../../engine/orchestrator.js";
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
    const entry: DecisionModelEntry = {
      ref,
      inputLimitBytes,
      runsOnThisComputer: body.runsOnThisComputer === true,
      ...(body.consent === true ? { consentedAt: new Date().toISOString() } : {}),
    };
    if (!mayReceiveContent(entry)) return { ok: false, error: "decision-model-consent-required" };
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

  handleChange(SETTINGS.decisionModelRemove, async ({ ref }): Promise<DecisionModelRemoveResult> => {
    if (!isDecisionModelRef(ref)) return { ok: false, error: "invalid-decision-model" };
    const models = others(ref);
    await settingsService.set("decisionModels", models);
    await broadcastSettingsFromMain();
    return { ok: true, models };
  });
}
