import { useMemo, useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { hostTpmDefault } from "../../../shared/model-host-policy.js";
import { getUsableContext } from "../../../shared/context-budget.js";
import { sharedEntryCount } from "./use-transcript-derivation-entries.js";

interface ContextUsage {
  lastCarrier: number;
  contextCarrierTokens: number | null;
  completedTurnOutputs: readonly number[];
}

const emptyUsage: ContextUsage = { lastCarrier: -1, contextCarrierTokens: null, completedTurnOutputs: [] };
const usageByEntries = new WeakMap<ChatEntry[], ContextUsage>();

/** Keep only numbers from the last usage-bearing frame. Holding its rows would pin replaced tool results. */
export function useContextUsage(entries: ChatEntry[], enabled: boolean): ContextUsage {
  const checked = useRef<ChatEntry[] | null>(null);
  const before = checked.current;
  checked.current = enabled ? entries : null;
  if (!enabled) return emptyUsage;
  const cached = usageByEntries.get(entries);
  if (cached) return cached;

  const prefix = before ? sharedEntryCount(before, entries) : 0;
  const previous = before && usageByEntries.get(before);
  // An edit before the last carrier may remove a completed turn or correct its token counts.
  const retained = previous && previous.lastCarrier < prefix ? previous : undefined;
  const base = retained ?? emptyUsage;
  let lastCarrier = -1;
  let contextCarrierTokens = 0;
  let outputs: number[] | undefined;
  for (let i = retained ? prefix : 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind !== "turn_summary" && entry.kind !== "context_usage") continue;
    if (entry.kind === "turn_summary") {
      outputs ??= [...base.completedTurnOutputs];
      outputs.push(entry.tokensOut);
    }
    lastCarrier = i;
    contextCarrierTokens = Math.max(0, entry.tokensIn);
  }
  const usage = lastCarrier < 0 ? base : {
    lastCarrier, contextCarrierTokens, completedTurnOutputs: outputs ?? base.completedTurnOutputs,
  };
  usageByEntries.set(entries, usage);
  return usage;
}

/** Use engine-projected usage, including cache tokens, and canonical composed-draft estimates; retain the last carrier
 * during streaming. Apply the shared usable-context reservation to the resolved route window so 100% matches compaction. */
export function useContextBudget(params: {
  entries: ChatEntry[];
  /**
   * The active route's context window, already resolved by
   * `resolveContextWindowForRoute` — the same number the engine budgets
   * compaction against. Not derived here: two resolutions of one fact is how
   * the ring and the engine came to disagree.
   */
  contextWindow: number;
  /** The route's prompt cap below the window, from the same resolution; bounds the usable budget. */
  inputLimit?: number;
  /** Omit when the active runtime has no verified pricing/context contract. */
  llmVendor?: string;
  /** Omit when the active runtime has no verified pricing/context contract. */
  llmModel?: string;
  /** Canonical composed-draft estimate supplied by the renderer's shared SOT. */
  draftTokenEstimate?: number;
  /** False disables all API-model-derived budget and TPM projections. */
  enabled?: boolean;
}) {
  const {
    entries,
    contextWindow,
    inputLimit,
    llmVendor,
    llmModel,
    draftTokenEstimate,
    enabled = true,
  } = params;

  const contextBudget = useMemo(() => {
    if (!enabled) return 0;
    return getUsableContext(contextWindow, inputLimit);
  }, [enabled, contextWindow, inputLimit]);

  const { contextCarrierTokens } = useContextUsage(entries, enabled);

  // App supplies one canonical composed-draft estimate so this hook stays a lightweight budget aggregator and never
  // recreates renderer/engine policy.
  const draftTokens = useMemo(() => {
    if (!enabled || typeof draftTokenEstimate !== "number" || !Number.isFinite(draftTokenEstimate)) return 0;
    return Math.max(0, Math.ceil(draftTokenEstimate));
  }, [enabled, draftTokenEstimate]);

  const usedTokens = (contextCarrierTokens ?? 0) + draftTokens;

  const contextOverflowPct = useMemo(
    () => (contextBudget > 0 ? usedTokens / contextBudget : 0),
    [usedTokens, contextBudget],
  );

  // Project per-request TPM against the host model default.
  const tpmLimit = useMemo(
    () => (enabled ? hostTpmDefault(llmVendor ?? "", llmModel ?? "") : undefined),
    [enabled, llmVendor, llmModel],
  );

  const tpmPct = useMemo(
    () => (tpmLimit && tpmLimit > 0 ? usedTokens / tpmLimit : undefined),
    [usedTokens, tpmLimit],
  );

  // The ring uses min(contextBudget, tpmLimit); the tooltip retains the context-window denominator.
  const effectiveBudget = useMemo(
    () => (typeof tpmLimit === "number" && tpmLimit < contextBudget ? tpmLimit : contextBudget),
    [contextBudget, tpmLimit],
  );

  return {
    usedTokens,
    contextBudget,
    contextOverflowPct,
    // #900 #1 — undefined for models without a host TPM default.
    tpmLimit,
    tpmPct,
    isTpmOverflow: typeof tpmPct === "number" && tpmPct >= 1,

    effectiveBudget,
  };
}
