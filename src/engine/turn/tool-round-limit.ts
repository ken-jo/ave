import { BASE_TOOL_CALLS_PER_ROUND, MAX_AGENT_SPAWNS_PER_ROUND, MAX_TOOL_CALLS_PER_ROUND } from "../../shared/subagent-policy.js";
import { MIN_TOOL_RESULT_TOKENS, TOOL_RESULT_STUB_TOKENS } from "../../shared/tool-result-trim.js";
import type { TokenUsage, ToolCallBlock } from "../llm/types.js";

function roundCapacity(usage: TokenUsage | undefined, preflight: number): number {
  if (!usage || !Number.isFinite(preflight) || !(usage.inputTokens > 0 && usage.outputTokens > 0)) {
    return BASE_TOOL_CALLS_PER_ROUND;
  }
  // Small results can escape trimming. Reserve a result floor and framing for each admitted call.
  const room = preflight - usage.inputTokens - usage.outputTokens;
  const capacity = Math.floor(room / (MIN_TOOL_RESULT_TOKENS + TOOL_RESULT_STUB_TOKENS));
  return Math.max(BASE_TOOL_CALLS_PER_ROUND, Math.min(MAX_TOOL_CALLS_PER_ROUND, capacity));
}

/** Admit a prefix only. Execution still checks scope, arguments and authority for each call in order. */
export function toolRoundLimit(calls: readonly ToolCallBlock[], budget: {
  usage: TokenUsage | undefined;
  preflight: number;
}): number {
  if (calls.length <= BASE_TOOL_CALLS_PER_ROUND) return calls.length;
  const capacity = roundCapacity(budget.usage, budget.preflight);
  const limit = Math.min(calls.length, MAX_TOOL_CALLS_PER_ROUND);
  let spawns = 0;
  for (let i = 0; i < limit; i++) {
    // The loop resolves indirect calls before admission. All delegations share one allowance.
    if (calls[i].name === "agent_spawn") {
      if (spawns === MAX_AGENT_SPAWNS_PER_ROUND) return i;
      spawns++;
    }
    // Preserve the separate delegation allowance in small windows. Expanded batches share their headroom.
    if (i >= capacity && i + 1 - spawns > BASE_TOOL_CALLS_PER_ROUND) return i;
  }
  return limit;
}
