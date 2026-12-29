import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { textRevision, valueRevision } from "../utils/chat-entry-revision.js";

type ToolGroupEntry = Extract<ChatEntry, { kind: "tool_group" }>;

// Keep the original renderer comparison independent of the live renderer.
export function toolGroupRevision(group: ToolGroupEntry): string {
  return [
    group.groupId,
    group.groupIds.join(","),
    group.status,
    group.tools
      .map((tool) => [
        tool.toolUseId,
        tool.name,
        tool.displayOrder,
        tool.status,
        valueRevision(tool.input),
        textRevision(tool.result),
        tool.source ?? "",
        tool.category ?? "",
        tool.pluginId ?? "",
        tool.mcpServerId ?? "",
        tool.durationMs ?? "",
        tool.startedAt ?? "",
        textRevision(tool.liveOutput),
        tool.liveNote ?? "",
        valueRevision(tool.uiPayload),
        tool.browserPreview?.dataUrl.length ?? "",
        tool.safetyFilter?.id ?? "",
      ].join(":"))
      .join("|"),
  ].join("#");
}

export function entryRenderRevision(params: {
  entry: ChatEntry;
  idx: number;
  searchHighlight: string;
  starred: boolean;
}): string {
  const { entry, idx, searchHighlight, starred } = params;
  switch (entry.kind) {
    case "reasoning":
      return `${idx}:reasoning:${textRevision(entry.text)}:${entry.streaming ? "1" : "0"}`;
    case "assistant":
      return `${idx}:assistant:${textRevision(entry.text)}:${entry.streaming ? "1" : "0"}:${entry.phase ?? ""}:${entry.systemNotice ?? ""}:${entry.restored ? "1" : "0"}:${entry.answerSucceeded ? entry.messageId : ""}:${textRevision(searchHighlight)}:${starred ? "1" : "0"}`;
    case "permission_review":
      return [
        idx,
        "permission_review",
        entry.toolUseId,
        entry.groupId,
        entry.displayOrder,
        entry.status,
        entry.verdictLevel ?? "",
        entry.toolName,
        entry.source ?? "",
        entry.toolCategory ?? "",
        textRevision(entry.reason),
        valueRevision(entry.approvalPurpose),
      ].join(":");
    case "tool_group":
      return `${idx}:tool_group:${toolGroupRevision(entry)}`;
    case "ask_user_answer":
      return `${idx}:ask_user_answer:${entry.dismissed ? "1" : "0"}:${entry.rows.map((row) => `${row.label}:${textRevision(row.value)}`).join("|")}`;
    default:
      return `${idx}:${entry.kind}`;
  }
}
