import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { TurnSummary } from "../components/TranscriptRenderer.js";
import { isTurnStartEntry } from "./classify-turn-entries.js";

type TurnSummaryEntry = Extract<ChatEntry, { kind: "turn_summary" }>;

// Immutable turn_summary entries keep one projected TurnSummary identity so
// TranscriptRenderer's per-turn render cache stays warm for settled turns when
// a later prompt or summary appends to the timeline.
const withSubscriptionByEntry = new WeakMap<TurnSummaryEntry, TurnSummary>();
const withoutSubscriptionByEntry = new WeakMap<TurnSummaryEntry, TurnSummary>();

function projectTurnSummary(e: TurnSummaryEntry, includeSubscriptionUsage: boolean): TurnSummary {
  const byEntry = includeSubscriptionUsage ? withSubscriptionByEntry : withoutSubscriptionByEntry;
  const existing = byEntry.get(e);
  if (existing !== undefined) return existing;
  const projected: TurnSummary = {
    ...(e.endedByEndTurn === true ? { endedByEndTurn: true as const } : {}),
    turnDurationMs: e.turnDurationMs,
    toolCount: e.toolCount,
    cumulativeToolMs: e.cumulativeToolMs,
    tokensIn: e.tokensIn,
    freshInputTokens: e.freshInputTokens,
    tokensOut: e.tokensOut,
    ...(e.cacheReadTokens !== undefined ? { cacheReadTokens: e.cacheReadTokens } : {}),
    ...(e.cacheWriteTokens !== undefined ? { cacheWriteTokens: e.cacheWriteTokens } : {}),
    ...(e.vendorProvider !== undefined ? { vendorProvider: e.vendorProvider } : {}),
    ...(e.vendorModel !== undefined ? { vendorModel: e.vendorModel } : {}),
    ...(e.usageByModel !== undefined ? { usageByModel: e.usageByModel } : {}),
    ...(includeSubscriptionUsage && e.subscriptionUsage !== undefined ? { subscriptionUsage: e.subscriptionUsage } : {}),
  };
  byEntry.set(e, projected);
  return projected;
}

export function indexTurnSummaries(
  entries: readonly ChatEntry[],
  { includeSubscriptionUsage = true }: { includeSubscriptionUsage?: boolean } = {},
): Map<number, TurnSummary> {
  const map = new Map<number, TurnSummary>();
  let curTurnStart = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    if (isTurnStartEntry(e)) curTurnStart = i;
    else if (e.kind === "turn_summary" && curTurnStart >= 0) {
      map.set(curTurnStart, projectTurnSummary(e, includeSubscriptionUsage));
    }
  }
  return map;
}
