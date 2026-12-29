import { useMemo } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { hostTpmDefault } from "../../../shared/model-host-policy.js";
import { getUsableContext } from "../../../shared/context-budget.js";
import { useTranscriptDerivationEntries } from "./use-transcript-derivation-entries.js";

const noEntries: ChatEntry[] = [];
const carrierTokens = new WeakMap<ChatEntry[], number | null>();

/** The cost estimate and budget ring share one lookup. A missing carrier differs from a measured zero. */
export function useContextUsage(entries: ChatEntry[], enabled: boolean) {
  const usage = useTranscriptDerivationEntries(enabled ? entries : noEntries, ["turn_summary", "context_usage"]);
  let tokens = carrierTokens.get(usage);
  if (tokens === undefined) {
    const latest = usage.findLast(entry => entry.kind === "turn_summary" || entry.kind === "context_usage");
    tokens = latest ? Math.max(0, latest.tokensIn) : null;
    carrierTokens.set(usage, tokens);
  }
  return { usage, contextCarrierTokens: tokens };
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
