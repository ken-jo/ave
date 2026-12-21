// Owner decision 2026-12-21: the memory taint follows real tool objects, not names. Each production tool below is built the way the
// registry gets it, so a tool that loses its egress, MCP or external-content flag fails here instead of silently keeping memory writable.
import { describe, expect, it } from "vitest";
import { isExternalContentTool, roundTookExternalContent } from "../trust-origin.js";
import { createSkillLoadTool } from "../../../tools/skill-load.js";
import { createReadToolResultChunkTool } from "../../../tools/tool-result-chunk.js";
import { ReadFileTool } from "../../../tools/file-tools.js";
import { createWebFetchTool } from "../../../tools/web-fetch.js";
import { createWebSearchTool } from "../../../tools/web-search.js";
import { createBrowserTools } from "../../../tools/browser-tools.js";
import { createMcpResourceListTool, createMcpResourceReadTool } from "../../../tools/mcp-resource-tools.js";
import { mcpToolToTool } from "../../../mcp/mcp-tool-adapter.js";
import { mcpToolToPluginTool } from "../../../mcp/plugin-tool-from-mcp.js";
import { createTerminalReadTool } from "../../../tools/terminal-read.js";
import { createTerminalRunTool } from "../../../tools/terminal-run.js";
import { createSkillReadTool } from "../../../tools/skill-read.js";
import { createAgentInterruptTool, createAgentSpawnTool, createAgentStatusTool } from "../../../tools/agent-spawn.js";
import { createAgentSendTool } from "../../../tools/agent-send.js";
import type { Tool } from "../../../tools/base.js";

const unused = {} as never;

function byName(tools: readonly Tool[], name: string): Tool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

describe("external-content classification of production tools", () => {
  const browser = createBrowserTools(unused);
  const external: Array<[string, Tool]> = [
    ["web_fetch", createWebFetchTool(fetch)],
    ["web_search", createWebSearchTool(unused, fetch)],
    ["browser_execute", byName(browser, "browser_execute")],
    ["browser_search", byName(browser, "browser_search")],
    ["MCP resource list", createMcpResourceListTool(unused)],
    ["MCP resource read", createMcpResourceReadTool(unused)],
    ["MCP server tool", mcpToolToTool("docs", "docs_lookup", {
      name: "lookup", description: "Look up docs", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true },
    }, async () => ({ text: "server text" }))],
    ["plugin tool", mcpToolToPluginTool("ave-plugin-fixture", {
      name: "fixture_run", description: "fixture plugin tool", inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["model"] } },
    }, async () => ({ text: "ok" }))],
    ["terminal_read", createTerminalReadTool(unused)],
    ["terminal_run", createTerminalRunTool(unused)],
    ["skill_read", createSkillReadTool(unused)],
    ["skill_load", createSkillLoadTool(unused)],
    ["agent_spawn", createAgentSpawnTool(unused)],
    ["agent_status", createAgentStatusTool(unused)],
    ["agent_send", createAgentSendTool(unused)],
  ];

  it.each(external)("%s blocks memory for the rest of the turn", (_label, tool) => {
    expect(isExternalContentTool(tool)).toBe(true);
  });

  it("agent_interrupt returns only the interrupt status, so it does not", () => {
    expect(isExternalContentTool(createAgentInterruptTool(unused))).toBe(false);
  });

  it("read_tool_result_chunk takes the class of the result it re-reads, and an unknown producer is external", () => {
    const tools = new Map<string, Tool>([
      ["read_tool_result_chunk", createReadToolResultChunkTool()],
      ["web_fetch", createWebFetchTool(fetch)],
      ["read_file", new ReadFileTool()],
    ]);
    const find = (name: string) => tools.get(name);
    const producers: Record<string, string> = { "tu-web": "web_fetch", "tu-file": "read_file", "tu-chunk": "read_tool_result_chunk" };
    const producerOf = (id: string) => (id in producers ? [producers[id]] : []);
    const chunk = (toolUseId: string) => [{ id: "c", name: "read_tool_result_chunk", input: { toolUseId } }];
    expect(isExternalContentTool(tools.get("read_tool_result_chunk"))).toBe(false);
    expect(roundTookExternalContent(chunk("tu-web"), find, producerOf)).toBe(true);
    expect(roundTookExternalContent(chunk("tu-file"), find, producerOf)).toBe(false);
    expect(roundTookExternalContent(chunk("tu-missing"), find, producerOf)).toBe(true);
    expect(roundTookExternalContent(chunk("tu-chunk"), find, producerOf)).toBe(true);
    // A reused id: any external producer among the rows taints.
    expect(roundTookExternalContent(chunk("call_0"), find, () => ["read_file", "web_fetch"])).toBe(true);
    expect(roundTookExternalContent(chunk("call_0"), find, () => ["read_file", undefined])).toBe(true);
  });
});
