// Owner decision 2026-12-21: the memory taint follows real tool objects, not names. Each production tool below is built the way the
// registry gets it, so a tool that loses its egress, MCP or external-content flag fails here instead of silently keeping memory writable.
import { describe, expect, it } from "vitest";
import { isExternalContentTool } from "../trust-origin.js";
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
});
