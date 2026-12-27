// Host-written text (turn context, progress notifications, skill memory) is stored on the row it follows and
// repeated unchanged on every later request, so each request is an exact prefix of the next.
// Freezing per-turn context into history follows VS Code Copilot's RenderedUserMessageMetadata
// (extensions/copilot/src/extension/intents/node/agentIntent.ts); the diff follows Codex CLI's world-state rendering.
import { createHash } from "node:crypto";
import type { GenericMessage, MessageMeta, ToolSchema, UserContentPart } from "../llm/types.js";

/** Project stored host parts into request rows. Pure over the rows and idempotent: projected rows carry no host parts. */
export function projectHostParts(rows: readonly GenericMessage[]): GenericMessage[] {
  if (!rows.some((row) => (row.meta?.hostParts?.length ?? 0) > 0)) return [...rows];
  const out: GenericMessage[] = [];
  const toolParts: string[] = [];
  for (const [index, row] of rows.entries()) {
    const parts = row.meta?.hostParts;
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
        out.push({ ...row, meta }, { role: "user", content: parts.join("\n\n") });
      }
    }
    // Keep siblings together even when the last tool result carries no host text itself.
    if (toolParts.length > 0 && rows[index + 1]?.role !== "tool_result") {
      out.push({ role: "user", content: toolParts.join("\n\n") });
      toolParts.length = 0;
    }
  }
  return out;
}

/** Estimation only: the request as it would look once `texts` are stored on the last row. */
export function withPendingHostParts(rows: readonly GenericMessage[], texts: readonly string[]): GenericMessage[] {
  const parts = texts.filter((text) => text.length > 0);
  const last = rows[rows.length - 1];
  if (parts.length === 0 || last === undefined) return projectHostParts(rows);
  return projectHostParts([
    ...rows.slice(0, -1),
    { ...last, meta: { ...(last.meta ?? {}), hostParts: [...(last.meta?.hostParts ?? []), ...parts] } } as GenericMessage,
  ]);
}

/**
 * The latest emitted value of each turn-context key among the rows still in history. Compaction or a rolled-back
 * row removes its copy, so the next turn sends that item again.
 */
export function hostContextBaseline(rows: readonly GenericMessage[]): Record<string, string> {
  const baseline: Record<string, string> = {};
  for (const row of [...rows].reverse()) {
    const state = row.meta?.hostContextState;
    if (!state) continue;
    for (const [key, value] of Object.entries(state)) {
      if (!(key in baseline)) baseline[key] = value;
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
