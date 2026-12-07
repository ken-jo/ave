import type { TurnResult } from "../engine/turn/types.js";

/** A fire whose every tool call the host refused did none of its work, whatever the model then said. */
export const ROUTINE_TOOL_CALLS_BLOCKED = "routine-tool-calls-blocked";

export function routineToolsBlocked(result: TurnResult): string | undefined {
  return result.allToolCallsRefused === true ? ROUTINE_TOOL_CALLS_BLOCKED : undefined;
}

export function routineTurnFailure(result: TurnResult): string | undefined {
  switch (result.stopReason) {
    case "interrupted":
    case "context-error":
    case "stream-error":
    case "authorization-required":
    case "blocked":
    case "input-required":
    case "round-cap":
    case "max_tokens":
    case "tool_use":
      return result.text.trim() || result.stopReason;
    case "end_turn":
    case undefined:
      return routineToolsBlocked(result);
  }
}
