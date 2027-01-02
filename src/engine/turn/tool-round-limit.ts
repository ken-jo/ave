import { t } from "../../i18n/index.js";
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

const MAX_HELD_INPUT_CHARS = 500;
const MAX_NAMES = 10;

/** The calls behind the limit, marked as not run. Long arguments are left out: the model has to send the call again anyway. */
export function holdCallsOverLimit(calls: readonly ToolCallBlock[], limit: number): ToolCallBlock[] {
  return calls.map((call, index) => {
    if (index < limit || call.invalidInput) return call;
    const rawChars = JSON.stringify(call.input).length;
    return {
      ...call,
      // A batch is put together again from the arguments of all its members.
      input: call.fileBatch || rawChars <= MAX_HELD_INPUT_CHARS ? call.input : {},
      invalidInput: { raw: "", rawChars, reason: "over-limit" },
    };
  });
}

/** The first call over the limit names them all; the others stay short, because there can be many. */
export function overLimitText(calls: readonly ToolCallBlock[], call: ToolCallBlock, limit: number): string {
  const over = calls.filter(({ invalidInput }) => invalidInput?.reason === "over-limit");
  if (over[0] !== call) return t("be_conversationLoop.toolCallOverLimit");
  return t("be_conversationLoop.toolCallsOverLimit", { limit, count: over.length, names: countedNames(over.map(({ name }) => name)) });
}

export function countedNames(calls: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of calls) counts.set(name, (counts.get(name) ?? 0) + 1);
  const names = [...counts].slice(0, MAX_NAMES).map(([name, count]) => `${name} x${count}`);
  if (counts.size > MAX_NAMES) names.push("…");
  return names.join(", ");
}
