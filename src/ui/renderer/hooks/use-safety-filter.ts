import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { mayReceiveContent, type DecisionModelEntry, type DecisionModelRef } from "../../../shared/decision-model.js";
import { safetyFilterJudge, type SafetyFilterSettings } from "../../../shared/safety-filter.js";
import { formatIpcError } from "../format-ipc-error.js";
import type { AveApi } from "../types.js";
import { addDecisionModel, decisionRefusalKey } from "../utils/decision-models.js";
import type { JudgeDraft } from "./use-orchestrator.js";

export interface SafetyFilter {
  settings: SafetyFilterSettings;
  /** The models the person agreed to send tool results to. */
  models: readonly DecisionModelEntry[];
  judge: DecisionModelEntry | undefined;
  /** How long the last test here took, in ms. */
  answeredMs: number | null;
  /** Each change answers null once it is saved, else the reason to show. */
  save: (change: Partial<SafetyFilterSettings>) => Promise<string | null>;
  /** Tests the model, adds it and makes it the filter's, together with `change`. */
  add: (draft: JudgeDraft, given: { runsOnThisComputer: boolean; consent: boolean }, change: Partial<SafetyFilterSettings>) => Promise<string | null>;
  check: (ref: DecisionModelRef) => Promise<string | null>;
  /** Also turns the filter off. */
  remove: (ref: DecisionModelRef) => Promise<string | null>;
}

/** A model added only as judge of messages is not offered as the filter's. */
const filtersIn = (models: readonly DecisionModelEntry[]) => models.filter((entry) => mayReceiveContent(entry, "tool-results"));

/** The safety filter's settings and model; null until they are read. */
export function useSafetyFilter(api: AveApi): SafetyFilter | null {
  const { t } = useTranslation();
  const [data, setData] = useState<{ settings: SafetyFilterSettings; models: readonly DecisionModelEntry[] } | null>(null);
  const [answeredMs, setAnsweredMs] = useState<number | null>(null);

  useEffect(() => {
    let latest = 0;
    const read = () => {
      const request = ++latest;
      void Promise.all([api.safetyFilter(), api.decisionModels()]).then(([{ settings }, { models }]) => {
        if (request === latest) setData({ settings, models: filtersIn(models) });
      }).catch(() => undefined);
    };
    const unsubscribe = api.onSettingsUpdated(read);
    read();
    return () => { latest = -1; unsubscribe(); };
  }, [api]);

  const attempt = useCallback(async (change: () => Promise<string | null>): Promise<string | null> => {
    try {
      return await change();
    } catch {
      return t("useSettingsOrchestration.saveFailed");
    }
  }, [t]);

  return useMemo<SafetyFilter | null>(() => {
    if (!data) return null;
    const { settings, models } = data;
    const write = async (next: SafetyFilterSettings): Promise<string | null> => {
      const result = await api.safetyFilterSet(next);
      if (!result.ok) return formatIpcError(result.error, undefined);
      setData((current) => current && { ...current, settings: result.settings });
      return null;
    };
    const refusalOf = (refusal: { error: string; reason?: Parameters<typeof decisionRefusalKey>[0] }) => {
      const key = decisionRefusalKey(refusal.reason);
      return key ? t(key) : formatIpcError(refusal.error, undefined);
    };
    return {
      settings, models, judge: safetyFilterJudge(settings, models), answeredMs,
      save: (change) => attempt(() => write({ ...settings, ...change })),
      add: ({ route: { vendor, model, route }, kinds }, given, change) => attempt(async () => {
        const added = await addDecisionModel(api, { vendor, model, route }, kinds, { ...given, uses: ["tool-results"] });
        if (!added.ok) return refusalOf(added);
        setAnsweredMs(added.latencyMs);
        setData((current) => current && { ...current, models: filtersIn(added.models) });
        return write({ ...settings, ...change, judge: added.ref });
      }),
      check: (ref) => attempt(async () => {
        setAnsweredMs(null);
        const result = await api.decisionModelCheck(ref);
        if (!result.ok) return refusalOf(result);
        setAnsweredMs(result.latencyMs);
        return null;
      }),
      remove: (ref) => attempt(async () => {
        const { judge: _removed, ...rest } = settings;
        const refused = await write({ ...rest, on: false });
        if (refused !== null) return refused;
        setAnsweredMs(null);
        const result = await api.decisionModelRemove(ref, "tool-results");
        if (!result.ok) return refusalOf(result);
        setData((current) => current && { ...current, models: filtersIn(result.models) });
        return null;
      }),
    };
  }, [answeredMs, api, attempt, data, t]);
}
