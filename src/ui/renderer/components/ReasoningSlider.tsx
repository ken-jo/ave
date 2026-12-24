import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { getLlmVendorSettings, DEFAULT_LLM_VENDOR } from "../../../shared/llm-vendor-defaults.js";
import { getReasoningDepths, budgetToDepthIndex, reasoningBudgetLabel } from "../constants.js";
import { reasoningRoute, type ReasoningRoute } from "../../../shared/chat-model-projection.js";
import { formatTokensExact } from "../../../lib/cost-format.js";
import { isIpcErrorResult } from "../types.js";
import { ConversationModelContext } from "../hooks/use-conversation-model.js";

export interface ReasoningLevelOptions {
  /** Host-owned thinking on/off (persisted per-vendor). */
  enabled: boolean;
  onToggle: (next: boolean) => void | Promise<void>;
}

export type ReasoningLevel = 0 | 1 | 2 | 3 | 4 | 5;

const INITIAL_ROUTE: ReasoningRoute = { ...getLlmVendorSettings(undefined, DEFAULT_LLM_VENDOR), vendor: DEFAULT_LLM_VENDOR };

/**
 * The reasoning level as ONE value the composer's controls all read: for the conversation's own model when it has one, else for
 * the model in Settings.
 *
 * Level 0 is thinking off; the allowed depths are persisted per vendor as a
 * token budget. The depth follows the settings broadcast rather than a
 * one-time seed, because more than one surface shows it — the status-row
 * chip, the model card it opens, and every other tile's composer — and a
 * change made in any of them has to reach the rest.
 */
export function useReasoningLevel({ enabled: settingsEnabled, onToggle }: ReasoningLevelOptions): {
  level: ReasoningLevel;
  levelLabels: string[];
  currentLabel: string;
  custom: boolean;
  apply: (next: number) => void;
} {
  const { t } = useTranslation();
  const own = useContext(ConversationModelContext)?.view.own?.reasoning ?? null;
  const [settingsRoute, setSettingsRoute] = useState(INITIAL_ROUTE);
  // What was just chosen for the conversation's own model, until its next answer.
  const [chosen, setChosen] = useState<{ of: ReasoningRoute; now: ReasoningRoute } | null>(null);
  const block = own ? (chosen?.of === own ? chosen.now : own) : settingsRoute;
  const enabled = own ? block.enableThinking : settingsEnabled;
  const depths = useMemo(() => getReasoningDepths(block.outputTokenLimit, block), [block]);

  useEffect(() => {
    let cancelled = false;
    const seed = (llm: Parameters<typeof reasoningRoute>[0]) => {
      if (!cancelled) setSettingsRoute(reasoningRoute(llm));
    };
    let unsubscribe = () => {};
    try {
      const api = getApi();
      void api.getSettings().then((s) => seed(s.llm)).catch(() => { /* keep default */ });
      unsubscribe = api.onSettingsUpdated((s) => seed(s.llm));
    } catch {
      /* no api in this surface: keep default */
    }
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  const persistDepth = useCallback(async (index: number) => {
    try {
      const api = getApi();
      const route = reasoningRoute((await api.getSettings()).llm);
      const currentDepths = getReasoningDepths(route.outputTokenLimit, route);
      // A concurrent output-limit change can shorten the available ladder.
      const next = currentDepths[Math.min(index, currentDepths.length - 1)];
      if (!next) return;
      await api.updateSettings({
        llm: { vendors: { [route.vendor]: { thinkingBudgetTokens: next.budget } } },
      });
    } catch {
      /* best-effort; UI state already updated */
    }
  }, []);

  const level: ReasoningLevel = enabled
    ? (Math.max(1, budgetToDepthIndex(block.thinkingBudgetTokens, depths) + 1) as ReasoningLevel) : 0;
  const custom = enabled && !depths.some((depth) => depth.budget === block.thinkingBudgetTokens);
  const budgetLabel = `${reasoningBudgetLabel(block.thinkingBudgetTokens, depths)} · ${t("llmTab.reasoningBudgetTokens", {
    count: formatTokensExact(block.thinkingBudgetTokens),
  })}`;
  const currentLabel = enabled ? budgetLabel : t("bottomActionRow.reasoningNone");

  // Share reasoning-level labels with settings so localized names cannot drift.
  const levelLabels = [t("bottomActionRow.reasoningNone"), ...(depths.length > 0 ? depths.map((d) => d.label) : [budgetLabel])];

  const apply = useCallback(
    (next: number) => {
      if (!Number.isFinite(next)) return;
      const lvl = Math.max(0, Math.min(Math.max(1, depths.length), Math.round(next))) as ReasoningLevel;
      if (own) {
        const budget = depths[lvl - 1]?.budget;
        const change = { enableThinking: lvl > 0, ...(budget === undefined ? {} : { thinkingBudgetTokens: budget }) };
        setChosen({ of: own, now: { ...block, ...change } });
        // A refused save leaves the setting as it was, and the control goes back to it.
        void getApi().updateSettings({ llm: { vendors: { [own.vendor]: change } } })
          .then((saved) => { if (isIpcErrorResult(saved)) setChosen(null); }, () => { setChosen(null); });
        return;
      }
      if (lvl === 0) {
        if (enabled) void onToggle(false);
        return;
      }
      if (!enabled) void onToggle(true);
      const depth = depths[lvl - 1];
      // Below the first preset, enabling preserves the existing custom budget.
      if (!depth) return;
      setSettingsRoute((current) => ({ ...current, thinkingBudgetTokens: depth.budget }));
      void persistDepth(lvl - 1);
    },
    [block, depths, enabled, onToggle, own, persistDepth],
  );

  return { level, levelLabels, currentLabel, custom, apply };
}

/** The current value and allowed choices, shared by both composer triggers. */
export function ReasoningLevelControl({
  level,
  levelLabels,
  currentLabel,
  custom,
  apply,
  label,
}: {
  level: ReasoningLevel;
  levelLabels: string[];
  currentLabel: string;
  custom: boolean;
  apply: (next: number) => void;
  label: string;
}) {
  return (
    <>
      {custom && <span className="text-micro tracking-(--type-tracking-wide) text-muted-foreground">{currentLabel}</span>}
      <input
        type="range"
        min={0}
        max={levelLabels.length - 1}
        disabled={levelLabels.length === 1}
        step={1}
        value={level}
        onChange={(e) => apply(Number(e.target.value))}
        aria-label={`${label}: ${currentLabel}`}
        className="ave-reasoning-range h-1 w-full cursor-pointer accent-primary"
        data-testid="reasoning-range"
      />
      <div className="mt-1.5 flex justify-between text-micro tracking-(--type-tracking-wide) text-muted-foreground">
        {levelLabels.map((text, idx) => (
          <button
            key={text}
            type="button"
            onClick={() => apply(idx)}
            className={`shrink-0 cursor-pointer transition-colors duration-(--motion-fast) ease-standard hover:text-foreground motion-reduce:transition-none ${
              idx === level && !custom ? "font-medium text-primary" : ""
            }`}
          >
            {text}
          </button>
        ))}
      </div>
    </>
  );
}
