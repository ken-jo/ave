import type { ChatEntry } from "../../../lib/chat-stream-state.js";

/** Content fingerprints decide when rendered chat cards need updating. */
export function textRevision(text: string | undefined): string {
  if (!text) return "0:0";
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${hash >>> 0}`;
}

export function valueRevision(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value !== "object") return textRevision(String(value));
  if (Array.isArray(value)) {
    return textRevision(`[${value.map(valueRevision).join(",")}]`);
  }
  const objectValue = value as Record<string, unknown>;
  return textRevision(`{${Object.keys(objectValue)
    .sort()
    .map((key) => `${key}:${valueRevision(objectValue[key])}`)
    .join(",")}}`);
}

export function bottomFollowSignature(entries: ChatEntry[]): string {
  const last = entries.at(-1);
  if (!last) return "empty";
  switch (last.kind) {
    case "user":
    case "system":
      return `${entries.length}:${last.kind}:${last.text.length}`;
    case "reasoning":
    case "assistant":
      return `${entries.length}:${last.kind}:${last.text.length}:${last.streaming ? "streaming" : "done"}`;
    case "tool_group":
      return `${entries.length}:tool_group:${last.status}:${last.tools
        .map((tool) => `${tool.toolUseId}:${tool.status}:${tool.result?.length ?? 0}:${tool.durationMs ?? ""}`)
        .join("|")}`;
    case "turn_summary":
      return `${entries.length}:turn_summary:${last.tokensIn}:${last.tokensOut}:${last.toolCount}`;
    case "checkpoint":
      return `${entries.length}:checkpoint:${last.compactNum ?? ""}:${last.freedTokens}`;
    default:
      return `${entries.length}:${last.kind}`;
  }
}
