import { ReadDocumentInputSchema } from "../../tools/document-tool-input.js";
import { MAX_AGENT_SPAWNS_PER_ROUND, MAX_FILE_CALLS_PER_ROUND, MAX_TOOL_CALLS_PER_ROUND } from "../../shared/subagent-policy.js";
import { MIN_TOOL_RESULT_TOKENS, TOOL_RESULT_STUB_TOKENS } from "../../shared/tool-result-trim.js";
import type { TokenUsage, ToolCallBlock } from "../llm/types.js";

/** Checklist changes can precede work. Directory lookups can accompany plain file reads. */
function isFileBatch(calls: readonly ToolCallBlock[], builtin: (name: string) => boolean): boolean {
  const fileTool = calls.find(call => call.name === "read_file" || call.name === "move_file" || call.name === "read_document")?.name;
  if (!fileTool || !builtin(fileTool)) return false;
  let workbook: string | undefined;
  let otherCalls = 0;
  let leadingUpdates = 0;
  return calls.every((call, index) => {
    if (call.invalidInput || call.via) return false;
    if (call.name === fileTool) {
      if (fileTool === "read_document") {
        // Admit bounded text windows together. Each read still takes its own parser slot in sequence.
        const parsed = ReadDocumentInputSchema.safeParse(call.input);
        if (!parsed.success || parsed.data.selection?.kind !== "sheet") return false;
        workbook ??= parsed.data.path;
        return parsed.data.path === workbook;
      }
      return fileTool !== "move_file" || call.input.overwrite === undefined || call.input.overwrite === false;
    }
    const status = index === leadingUpdates && call.name === "session_tasks";
    if (status) leadingUpdates++;
    const listing = fileTool === "read_file" && (call.name === "list_files" || call.name === "glob_files");
    otherCalls++;
    return (status || listing) && otherCalls <= MAX_TOOL_CALLS_PER_ROUND && builtin(call.name);
  });
}

/** Admit a prefix only. Decisions, ordering, concurrency and result delivery stay with the executor. */
export function toolRoundLimit(calls: readonly ToolCallBlock[], budget: {
  builtin: (name: string) => boolean;
  usage: TokenUsage | undefined;
  preflight: number;
}): number {
  if (calls.length <= MAX_TOOL_CALLS_PER_ROUND) return MAX_TOOL_CALLS_PER_ROUND;
  if (isFileBatch(calls, budget.builtin)) {
    // Reserve the full round budget for large results. Small results can escape trimming, so leave
    // room for each floor-sized result and its framing before crossing the compaction threshold.
    const usage = budget.usage;
    if (!usage || !Number.isFinite(budget.preflight) || !(usage.inputTokens > 0 && usage.outputTokens > 0)) return MAX_TOOL_CALLS_PER_ROUND;
    const room = budget.preflight - usage.inputTokens - usage.outputTokens;
    const capacity = Math.floor(room / (MIN_TOOL_RESULT_TOKENS + TOOL_RESULT_STUB_TOKENS));
    return Math.max(MAX_TOOL_CALLS_PER_ROUND, Math.min(MAX_FILE_CALLS_PER_ROUND, capacity));
  }
  // A checklist update can precede a batch of delegations without spending one of its slots.
  let spawns = 0;
  let ordinary = 0;
  const delegation = budget.builtin("agent_spawn");
  for (const call of calls) {
    if (delegation && call.name === "agent_spawn") {
      if (spawns === MAX_AGENT_SPAWNS_PER_ROUND) break;
      spawns++;
    } else {
      if (ordinary === MAX_TOOL_CALLS_PER_ROUND) break;
      ordinary++;
    }
  }
  return spawns + ordinary;
}
