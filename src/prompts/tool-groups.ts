import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";

/** Lists tools by where they come from, so that text of an extension or MCP server never reads as Ave's own. */
export interface ToolProvenanceEntry {
  source: "builtin" | "plugin" | "mcp";
  pluginId?: string;
  mcpServerId?: string;
}

function toolProvenanceLabel(tool: ToolProvenanceEntry): string {
  if (tool.source === "plugin") return `plugin:${tool.pluginId ?? "unknown"}`;
  if (tool.source === "mcp") return `mcp:${tool.mcpServerId ?? "unknown"}`;
  return "builtin";
}

export function renderToolGroups<T extends ToolProvenanceEntry>(
  entries: readonly T[],
  renderEntry: (entry: T) => string,
): string[] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const label = toolProvenanceLabel(entry);
    const group = groups.get(label) ?? [];
    group.push(entry);
    groups.set(label, group);
  }

  const lines: string[] = [];
  for (const [label, group] of groups) {
    if (lines.length > 0) lines.push("");
    lines.push(`### ${label}`);
    for (const entry of group) lines.push(renderEntry(entry));
  }
  return lines;
}

export const definitionStart = (name: string): string => `<tool-definition name="${name}">`;

/** Full definitions as text, for tools that are not in the tool list. */
export function renderToolDefinitions(entries: readonly (ToolProvenanceEntry & {
  name: string; description: string; input_schema: unknown; guidance?: () => readonly string[];
})[]): string {
  const definitions = renderToolGroups(entries, (entry) => {
    const json = JSON.stringify({ name: entry.name, description: entry.description, input_schema: entry.input_schema });
    return `${definitionStart(entry.name)}\n${neutralizeFenceClose(json, "tool-definition")}\n</tool-definition>`;
  });
  return [...definitions, ...new Set(entries.flatMap((entry) => entry.guidance?.() ?? []))].join("\n");
}
