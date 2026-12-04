import type { TurnResult } from "../engine/turn/types.js";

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
      return undefined;
  }
}
