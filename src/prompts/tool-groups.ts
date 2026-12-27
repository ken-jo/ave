import { t } from "../i18n/index.js";
import { neutralizeFenceClose } from "../shared/fence-sanitizer.js";
import type { SourceLines } from "./source-lines.js";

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

function groupBySource<T extends ToolProvenanceEntry>(entries: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const label = toolProvenanceLabel(entry);
    const group = groups.get(label);
    if (group) group.push(entry);
    else groups.set(label, [entry]);
  }
  return groups;
}

export function renderToolGroups<T extends ToolProvenanceEntry>(
  entries: readonly T[],
  renderEntry: (entry: T) => string,
): string[] {
  return [...groupBySource(entries)].flatMap(([label, group], index) => [...(index > 0 ? [""] : []), `### ${label}`, ...group.map(renderEntry)]);
}

/** A line for each held-back tool, by source. */
export function toolSourceLines(entries: readonly (ToolProvenanceEntry & { name: string; description: string })[]): SourceLines[] {
  return [...groupBySource(entries)].map(([source, group]) => ({
    source,
    lines: [`### ${source}`, ...group.map(({ name, description }) => `- **${name}**: ${description}`)].join("\n"),
    names: [`### ${source}`, t("be_systemPromptBuilder.namesOnly"), group.map(({ name }) => name).join(", ")].join("\n"),
  }));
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
