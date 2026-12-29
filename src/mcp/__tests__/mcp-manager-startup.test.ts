import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ToolRegistry } from "../../tools/registry.js";
import { McpGovernance } from "../mcp-governance.js";
import { PluginMcpTrustStore } from "../plugin-mcp-projection.js";
import { McpManager } from "../mcp-manager.js";

const loadTransport = vi.hoisted(() => vi.fn());
vi.mock("../mcp-client.js", () => {
  loadTransport();
  return {};
});

it("does not load a client for an empty startup or a generation without servers", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-mcp-empty-"));
  try {
    const manager = new McpManager(
      new McpGovernance(join(root, "policy.json")),
      new ToolRegistry(),
      async () => { throw new Error("Unexpected network request"); },
      join(root, "mcp-servers.json"),
    );
    expect(await manager.connectAll({ boot: true })).toEqual({ connected: [], failed: [] });
    const owner = { pluginId: "empty", generationId: "initial" };
    const trust = new PluginMcpTrustStore(join(root, "trust.json"));
    manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [], trust));
    await manager.disconnectAll();
    expect(loadTransport).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
