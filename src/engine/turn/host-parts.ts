// Host-written text (turn context, progress notifications, skill memory) is stored on the row it follows and
// repeated unchanged on every later request, so each request is an exact prefix of the next.
// Freezing per-turn context into history follows VS Code Copilot's RenderedUserMessageMetadata
// (extensions/copilot/src/extension/intents/node/agentIntent.ts); the diff follows Codex CLI's world-state rendering.
import { createHash } from "node:crypto";
import type { GenericMessage, MessageMeta, ToolSchema, UserContentPart } from "../llm/types.js";

/** Project stored host parts, optionally including the turn context an estimate previews on the last user row. */
export function projectHostParts(rows: readonly GenericMessage[], turnContext?: string): GenericMessage[] {
  // Copy the unchanged prefix once. Estimation may need to project just the last row.
  const limit = turnContext && rows.at(-1)?.role === "user" ? rows.length - 1 : rows.length;
  let first = 0;
  while (first < limit && !rows[first].meta?.hostParts?.length) first++;
  if (first === rows.length) return [...rows];
  const out = rows.slice(0, first);
  const toolParts: string[] = [];
  for (let index = first; index < rows.length; index++) {
    const row = rows[index];
    const stored = row.meta?.hostParts;
    const parts = index === limit && turnContext ? [...(stored ?? []), turnContext] : stored;
    if (!parts?.length) {
      out.push(row);
    } else {
      const { hostParts: _parts, hostContextState: _state, browserHandbackNoticeIds: _noticeIds, ...meta } = row.meta ?? {};
      if (row.role === "user") {
        const content: UserContentPart[] = typeof row.content === "string" ? [{ type: "text", text: row.content }] : [...row.content];
        for (const text of parts) content.push({ type: "text", text });
        out.push({ ...row, content, meta });
      } else if (row.role === "tool_result") {
        out.push({ ...row, meta });
        toolParts.push(...parts);
      } else {
        out.push({ ...row, meta }, { role: "user", content: parts.join("\n\n"), meta: { hostText: true } });
      }
    }
    // Keep siblings together even when the last tool result carries no host text itself.
    if (toolParts.length > 0 && rows[index + 1]?.role !== "tool_result") {
      out.push({ role: "user", content: toolParts.join("\n\n"), meta: { hostText: true } });
      toolParts.length = 0;
    }
  }
  return out;
}

/**
 * The latest emitted value of each turn-context key among the rows still in history. Compaction or a rolled-back
 * row removes its copy, so the next turn sends that item again.
 */
export function hostContextBaseline(rows: readonly GenericMessage[]): Record<string, string> {
  const baseline: Record<string, string> = {};
  for (let index = rows.length - 1; index >= 0; index--) {
    const state = rows[index].meta?.hostContextState;
    if (!state) continue;
    for (const key in state) {
      if (!(key in baseline) && Object.hasOwn(state, key)) baseline[key] = state[key];
    }
  }
  return baseline;
}

/** Host context state key under which written skill memory is recorded, so it is written again only when it changes. */
export const SKILL_MEMORY_KEY = "skillMemory";

/** The baseline for turn-context items alone: skill memory shares the state map but is not a turn-context item, so a
 * turn context never sent before must not read as a partial update because skill memory was. */
export function turnContextBaseline(baseline: Readonly<Record<string, string>>): Record<string, string> {
  const { [SKILL_MEMORY_KEY]: _skillMemory, ...items } = baseline;
  return items;
}

/** The metadata patch that stores `texts` (and their emitted item values) after `row`'s existing host parts. */
export function hostPartsPatch(
  row: GenericMessage,
  texts: readonly string[],
  emitted: Readonly<Record<string, string>>,
): Partial<MessageMeta> | undefined {
  const parts = texts.filter((text) => text.length > 0);
  if (parts.length === 0) return undefined;
  const state = { ...(row.meta?.hostContextState ?? {}), ...emitted };
  return {
    hostParts: [...(row.meta?.hostParts ?? []), ...parts],
    ...(Object.keys(state).length > 0 ? { hostContextState: state } : {}),
  };
}

/**
 * The SHA-256 of what every request puts before the conversation, the system prompt and the tool definitions, recorded in
 * row metadata (MessageMeta.systemPromptSha256).
 */
export function systemPromptSha256(systemPrompt: string, tools: readonly ToolSchema[] | undefined): string {
  return createHash("sha256").update(JSON.stringify([systemPrompt, tools ?? []])).digest("hex");
}

/** The hash the latest stamped row in history was sent with, if any row carries one. */
export function latestSystemPromptSha256(rows: readonly GenericMessage[]): string | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const stamped = rows[index]?.meta?.systemPromptSha256;
    if (stamped !== undefined) return stamped;
  }
  return undefined;
}
