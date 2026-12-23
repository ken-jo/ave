import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatRouteRef } from "../../../shared/chat-route.js";
import {
  DECISION_INPUT_LIMIT_BYTES, decisionWiresFor, sameDecisionModel,
  type DecisionFailureReason, type DecisionModelCheck, type DecisionModelEntry, type DecisionModelRef,
} from "../../../shared/decision-model.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import type { OrchestratorSettings } from "../../../shared/orchestrator.js";
import { formatIpcError } from "../format-ipc-error.js";
import { announceModelByTaskOn } from "../onboarding/guide-signals.js";
import type { AveApi } from "../types.js";

interface OrchestratorData {
  settings: OrchestratorSettings;
  proposedEasy: ChatRouteRef | null;
  judges: readonly DecisionModelEntry[];
}

/** A model the person picked as judge, with where its questions go. */
export interface JudgeDraft {
  route: Extract<ChatRouteRef, { kind: "api" }>;
  kinds: readonly ModelKind[] | undefined;
}

const CHECK_TEXT: Partial<Record<DecisionFailureReason, string>> = {
  timeout: "agentSetup.check.timeout",
  unreachable: "agentSetup.check.unreachable",
  unauthorized: "agentSetup.check.unauthorized",
  "rate-limited": "agentSetup.check.rateLimited",
};

export interface Orchestrator extends OrchestratorData {
  /** The added judge in use: the chosen one, else the first. */
  judge: DecisionModelEntry | undefined;
  /** Each change answers null once it is saved, else the reason to show. */
  save: (change: Partial<OrchestratorSettings>) => Promise<string | null>;
  /** Tests the model, adds it and makes it the judge, together with `change`. */
  addJudge: (draft: JudgeDraft, given: { runsOnThisComputer: boolean; consent: boolean }, change: Partial<OrchestratorSettings>) => Promise<string | null>;
  checkJudge: (ref: DecisionModelRef) => Promise<string | null>;
  /** How the judge in use answered its last test here, if it did. */
  answered: DecisionModelCheck | null;
  /** Removing the judge in use also turns the choice by task off. */
  removeJudge: (ref: DecisionModelRef) => Promise<string | null>;
}

/** The orchestrator's settings and judges; null until they are read. */
export function useOrchestrator(api: AveApi): { orchestrator: Orchestrator | null; failed: boolean } {
  const { t } = useTranslation();
  const [data, setData] = useState<OrchestratorData | null>(null);
  const [failed, setFailed] = useState(false);
  const [tested, setTested] = useState<(DecisionModelCheck & { ref: DecisionModelRef }) | null>(null);

  useEffect(() => {
    let latest = 0;
    const read = () => {
      const request = ++latest;
      void Promise.all([api.orchestrator(), api.decisionModels()]).then(([{ settings, proposedEasy }, { models }]) => {
        if (request !== latest) return;
        setData({ settings, proposedEasy, judges: models });
        setFailed(false);
      }).catch(() => { if (request === latest) setFailed(true); });
    };
    const unsubscribe = api.onSettingsUpdated(read);
    read();
    return () => { latest = -1; unsubscribe(); };
  }, [api]);

  const attempt = useCallback(async <T,>(change: () => Promise<T>, failure: (text: string) => T): Promise<T> => {
    try {
      return await change();
    } catch {
      return failure(t("useSettingsOrchestration.saveFailed"));
    }
  }, [t]);
  const refusalOf = useCallback((refusal: { error: string; reason?: DecisionFailureReason }) => {
    const key = refusal.reason && CHECK_TEXT[refusal.reason];
    return key ? t(key) : formatIpcError(refusal.error, undefined);
  }, [t]);

  const orchestrator = useMemo<Orchestrator | null>(() => {
    if (!data) return null;
    const { settings, judges } = data;
    const chosen = settings.judge;
    const judge = chosen ? judges.find(({ ref }) => sameDecisionModel(ref, chosen)) : judges[0];
    const write = async (next: OrchestratorSettings): Promise<string | null> => {
      const result = await api.orchestratorSet(next);
      if (!result.ok) return refusalOf(result);
      setData((current) => current && { ...current, settings: result.settings });
      if (result.settings.mode === "by-task") announceModelByTaskOn();
      return null;
    };
    return {
      ...data,
      judge,
      answered: judge && tested && sameDecisionModel(judge.ref, tested.ref) ? tested : null,
      save: (change) => attempt(() => write({ ...settings, ...change }), (text) => text),
      addJudge: ({ route: { vendor, model, route }, kinds }, given, change) => attempt(async () => {
        let refusal: string | null = null;
        for (const wire of decisionWiresFor(kinds)) {
          const ref: DecisionModelRef = { vendor, model, route, wire };
          const result = await api.decisionModelAdd({ ref, inputLimitBytes: DECISION_INPUT_LIMIT_BYTES, ...given });
          if (result.ok) {
            setTested({ ref, latencyMs: result.latencyMs, tooSlow: result.tooSlow });
            setData((current) => current && { ...current, judges: result.models });
            return write({ ...settings, ...change, judge: ref });
          }
          refusal ??= refusalOf(result);
          // The next one only after an answer in another shape, or where this provider has no such request and nothing was sent.
          if (result.error !== "decision-model-check-failed" || (result.reason !== "invalid" && result.reason !== "unavailable")) return refusalOf(result);
        }
        return refusal ?? formatIpcError("decision-model-check-failed", undefined);
      }, (text) => text),
      checkJudge: (ref) => attempt(async () => {
        setTested(null);
        const result = await api.decisionModelCheck(ref);
        if (!result.ok) return refusalOf(result);
        setTested({ ref, latencyMs: result.latencyMs, tooSlow: result.tooSlow });
        return null;
      }, (text) => text),
      removeJudge: (ref) => attempt(async () => {
        if (judge && sameDecisionModel(judge.ref, ref)) {
          const { judge: _removed, ...rest } = settings;
          const refused = await write({ ...rest, mode: "same" });
          if (refused !== null) return refused;
        }
        const result = await api.decisionModelRemove(ref);
        if (!result.ok) return refusalOf(result);
        setData((current) => current && { ...current, judges: result.models });
        return null;
      }, (text) => text),
    };
  }, [api, attempt, data, refusalOf, tested]);

  return { orchestrator, failed };
}
