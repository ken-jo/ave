import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { ProcessingDisplayLevel } from "../../../shared/processing-display-level.js";
import { isToolResultStubContent } from "../../../shared/tool-result-stub.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";
import { shouldShowAssistantEntry } from "../utils/processing-display-policy.js";
import { formatToolPayloadValue } from "../utils/tool-payload-format.js";

// Lowercasing can expand a scalar. Map a folded hit back to the original
// UTF-16 boundaries before slicing an excerpt or building a highlight.
export function contentMatch(text: string, query: string, sensitive = false) {
  const source = sensitive ? text : text.toLowerCase();
  const needle = sensitive ? query : query.toLowerCase();
  const start = source.indexOf(needle);
  if (start < 0 || !needle) return;
  const end = start + needle.length;
  if (source.length === text.length) return { start, end };
  let offset = 0;
  let folded = 0;
  let first = 0;
  for (const scalar of text) {
    if (folded <= start) first = offset;
    folded += scalar.toLowerCase().length;
    offset += scalar.length;
    if (folded >= end) return { start: first, end: offset };
  }
}

// Keep turns atomic so a result never contains half an entry. A single
// large payload can consume an entire frame's scan allowance on its own.
export function searchBlockEnd(turns: TranscriptTurn[], start: number, extended: boolean) {
  let remaining = 1024 * 1024;
  let end = start;
  while (remaining > 0 && end < turns.length && end - start < 128) {
    for (const entry of turns[end++].entries) {
      if ("text" in entry && typeof entry.text === "string") remaining -= entry.text.length;
      if (extended && entry.kind === "tool_group") {
        for (const tool of entry.tools) if (typeof tool.result === "string") remaining -= tool.result.length;
      }
    }
  }
  return end;
}

// Search the same renderer projection as the payload card. Never request an
// artifact or unwrap a compacted result for a search.
export function searchExcerpt(text: string, hit: { start: number; end: number }) {
  let start = Math.max(0, hit.start - 60);
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--;
  let end = Math.min(text.length, start + 180);
  if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end++;
  // A substring may retain the entire formatted payload. Copy at most 181 units.
  const excerpt = Array.from(text.slice(start, end)).join("");
  return {
    before: (start ? "…" : "") + excerpt.slice(0, hit.start - start),
    match: excerpt.slice(hit.start - start, hit.end - start),
    after: excerpt.slice(hit.end - start) + (end < text.length ? "…" : ""),
  };
}

export type ToolExcerpts = WeakMap<ChatEntry, ReturnType<typeof searchExcerpt>>;

export function matchingResult(entry: Extract<ChatEntry, { kind: "tool_group" }>, query: string, sensitive: boolean) {
  const trimmed = query.trim();
  for (const tool of entry.tools.toSorted((a, b) => a.displayOrder - b.displayOrder)) {
    if (tool.status === "running") continue;
    const result = tool.result;
    if (result === undefined || (typeof result === "string" && isToolResultStubContent(result))) continue;
    const text = formatToolPayloadValue(result);
    const hit = contentMatch(text, query, sensitive);
    if (hit) return { text, hit: query === trimmed ? hit : contentMatch(text, trimmed, sensitive) };
  }
}

export function transcriptFinder(
  query: string, sensitive: boolean, level: ProcessingDisplayLevel, extended: boolean, excerpts?: ToolExcerpts,
) {
  const needle = sensitive ? query : query.toLowerCase();
  let excerptCount = 0;
  const ranks = new WeakMap<TranscriptTurn, number[]>();
  // Stream deltas rebuild the active turn but leave earlier tool groups intact.
  // Cache only the hit, never the formatted payload or the group's position.
  const toolHits = extended ? new WeakMap<ChatEntry, boolean>() : undefined;
  return (turn: TranscriptTurn) => {
    const cached = ranks.get(turn);
    if (cached) return cached;
    const hits: number[] = [];
    turn.entries.forEach((entry, i) => {
      if (toolHits && entry.kind === "tool_group") {
        let hit = toolHits.get(entry);
        if (hit === undefined) {
          const result = matchingResult(entry, query, sensitive);
          hit = result !== undefined;
          if (excerpts && result?.hit && excerptCount < 8) {
            excerpts.set(entry, searchExcerpt(result.text, result.hit));
            excerptCount++;
          }
          if (turn.active) toolHits.set(entry, hit);
        }
        if (hit) hits.push(turn.start + i);
        return;
      }
      if (entry.kind !== "assistant" && entry.kind !== "user" && entry.kind !== "reasoning") return;
      const kind = turn.classes.get(i);
      if (turn.active && kind === "intermediate"
        && (entry.kind === "reasoning" || (entry.kind === "assistant" && entry.phase === "status"))) return;
      if (!extended && entry.kind === "reasoning" && level === "tools") return;
      if (!extended && entry.kind === "assistant" && !shouldShowAssistantEntry(entry, kind, level)) return;
      if ((sensitive ? entry.text : entry.text.toLowerCase()).includes(needle)) hits.push(turn.start + i);
    });
    ranks.set(turn, hits);
    return hits;
  };
}
