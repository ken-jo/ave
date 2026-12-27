import type { GenericMessage, LLMVendor, ThinkingBlock } from "./types.js";

/** Replay only route-supported signed reasoning; unknown routes retain it for conservative estimation.
 * Display-only thought never enters request content. */
export function selectAssistantWireThinkingBlocks(
  blocks: readonly ThinkingBlock[] | undefined,
  vendor?: LLMVendor,
): ThinkingBlock[] {
  if (vendor !== undefined && vendor !== "claude") return [];
  return (blocks ?? []).filter(
    (block) => Boolean(block.signature) || Boolean(block.redactedData),
  );
}

/**
 * Vendors whose own documentation asks for `reasoning_content` back with later requests, tool rounds above all. Another
 * server may refuse the field, so a vendor joins only with such a rule: https://platform.kimi.ai/docs/guide/use-reasoning-effort
 * and https://api-docs.deepseek.com/guides/thinking_mode.
 */
const REASONING_CONTENT_VENDORS: ReadonlySet<LLMVendor> = new Set<LLMVendor>(["moonshot", "deepseek"]);

export function wantsReasoningContent(vendor: LLMVendor): boolean {
  return REASONING_CONTENT_VENDORS.has(vendor);
}

/** The plain reasoning a row sends back: only to the vendor that wrote it. */
export function replayedReasoningContent(
  row: Pick<Extract<GenericMessage, { role: "assistant" }>, "thought" | "thoughtVendor">,
  vendor?: LLMVendor,
): string | undefined {
  return vendor !== undefined && row.thoughtVendor === vendor && wantsReasoningContent(vendor) ? row.thought : undefined;
}

/** Older DeepSeek models; every other name, also an unknown one, follows the current protocol. As in `@ai-sdk/deepseek` 3.0.97. */
const DEEPSEEK_WITHOUT_REASONING_HISTORY = /(^|[/.])deepseek-(?:chat|reasoner|v[1-3](?:\.\d+)?)(?=[-/:.]|$)/;

/**
 * Finishes a DeepSeek request as DeepSeek's own SDK package does. From V4 on every assistant row needs `reasoning_content`,
 * so a row without its own (a stopped answer, an older conversation, another vendor's answer) says it is empty. An older
 * model gets only the reasoning of the turn in progress.
 */
export function withDeepSeekReasoningHistory(body: Record<string, unknown>, modelId: string): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  const rows = body.messages as Array<Record<string, unknown>>;
  const older = DEEPSEEK_WITHOUT_REASONING_HISTORY.test(modelId);
  const lastUser = rows.findLastIndex((row) => row.role === "user");
  return { ...body, messages: rows.map((row, index) => {
    if (row.role !== "assistant") return row;
    if (!older) return { ...row, reasoning_content: row.reasoning_content ?? "" };
    if (index > lastUser) return row;
    const { reasoning_content: _earlierTurn, ...rest } = row;
    return rest;
  }) };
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
