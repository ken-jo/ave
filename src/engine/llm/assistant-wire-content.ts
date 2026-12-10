import type { GenericMessage, LLMVendor, ThinkingBlock } from "./types.js";

/** Replay only route-supported signed reasoning; unknown routes retain it for conservative estimation.
 * Display-only thought never enters request content. */
export function selectAssistantWireThinkingBlocks(
  blocks: readonly ThinkingBlock[] | undefined,
  vendor?: LLMVendor,
): ThinkingBlock[] {
  if (vendor !== undefined && vendor !== "claude") return [];
  return (blocks ?? []).filter(
    (block) => typeof block.signature === "string" && block.signature.length > 0,
  );
}

/** Whether an assistant row becomes a wire message; a row with no text, no tool calls and no replayable reasoning is omitted. */
export function assistantRowReachesWire(
  row: Pick<Extract<GenericMessage, { role: "assistant" }>, "content" | "toolCalls" | "thinkingBlocks">,
  vendor?: LLMVendor,
): boolean {
  return row.content.length > 0
    || (row.toolCalls?.length ?? 0) > 0
    || selectAssistantWireThinkingBlocks(row.thinkingBlocks, vendor).length > 0;
}
