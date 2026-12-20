import type { MemoryTurnQuery } from "../../memory/memory-manager.js";
import { isTurnStartMessage, userContentText, type GenericMessage } from "../llm/types.js";

const MAX_PREVIOUS_TURN_CHARS = 1_000;

/**
 * A turn's memory query: the new input plus the conversation's two turns before it (the last turn-opening message and
 * the assistant's final reply to it), so a short follow-up is judged with what it follows up on. Read from history
 * before the new input is appended. Earlier turns only rank notes; they grant nothing.
 */
export function memoryTurnQuery(input: string, history: readonly GenericMessage[]): MemoryTurnQuery {
  const start = history.findLastIndex(isTurnStartMessage);
  const opening = start >= 0 ? history[start] : undefined;
  if (opening?.role !== "user") return { text: input, previousTurns: [] };
  const reply = history.slice(start + 1).findLast((message) => message.role === "assistant" && message.content.trim() !== "");
  const previousTurns = [userContentText(opening.content), reply?.role === "assistant" ? reply.content : ""]
    .map((text) => text.trim().slice(0, MAX_PREVIOUS_TURN_CHARS))
    .filter((text) => text !== "");
  return { text: input, previousTurns };
}
