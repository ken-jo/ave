// A package's MCP tool through the real runner, MCP manager and package runtime: only the model call and the network are fixtures.
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as networkGuard from "../../core/network-guard.js";
import { PersonaPromptStore } from "../../main/persona-prompt-store.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { AgentPluginMcpRuntime } from "../../marketplace/content/agent-plugin-mcp-runtime.js";
import type { InstalledAgentPluginRuntime } from "../../marketplace/content/service.js";
import { bundledConfigId } from "../../mcp/bundled-credential.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { MCP_PROTOCOL_VERSION } from "../../mcp/protocol-constants.js";
import { PluginMcpTrustStore } from "../../mcp/plugin-mcp-projection.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { PluginBundleLifecycle } from "../../plugins/plugin-bundle-lifecycle.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { userPermissionContext } from "./tool-context-fixture.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

withSourceHostResources();

const URL_OF_SERVER = "https://mcp.example.test/rpc";
const DIGEST = "b".repeat(64);
const OWNER = "agent-plugin/meeting-kit";
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-package-tool-")));
  vi.stubEnv("AVE_HOME", join(root, "home"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

function installed(version: string): InstalledAgentPluginRuntime {
  return {
    name: "meeting-kit", version, generationId: version.replaceAll(".", "").padEnd(64, "a"), dir: root,
    content: { kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" }, files: [], components: {
      skills: [], prompts: [], agents: [], routineTemplates: [], hooks: [],
      mcpServers: { notes: { transport: "http", url: URL_OF_SERVER, digest: DIGEST } },
    } },
  } as InstalledAgentPluginRuntime;
}

async function harness() {
  const calls: string[] = [];
  const networkFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== URL_OF_SERVER) throw new Error("Unexpected fixture request");
    const message = await request.json() as { method: string; id?: number };
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "tools/call") calls.push(message.method);
    const result = message.method === "server/discover"
      ? { supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : message.method === "tools/call" ? { content: [{ type: "text", text: "notes answered" }] }
        : { tools: [{ name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  };
  vi.spyOn(networkGuard, "ensurePublicHttpUrl").mockResolvedValue(new URL(URL_OF_SERVER));
  vi.spyOn(networkGuard, "fetchPublicHttpResponse").mockImplementation((target, options) => {
    if (!options.fetchImpl) throw new Error("Missing fixture transport");
    return options.fetchImpl(target, options);
  });
  const policy = join(root, "policy.json");
  writeFileSync(policy, JSON.stringify({ version: "1.0", defaultPolicy: "deny", servers: [],
    globalRules: { maxServersTotal: 50, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 60_000, allowUserApprovedServers: true } }));
  const registry = new ToolRegistry();
  const manager = new McpManager(new McpGovernance(policy), registry, networkFetch, join(root, "servers.json"), undefined, undefined,
    { getSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {} });
  const lifecycle = new PluginBundleLifecycle({
    receiptCacheRoot: join(root, "receipts"), pluginRuntime: {}, loopbackManager: { prepareGeneration: vi.fn() },
    revokeOperationGeneration: vi.fn(), skillOverlay: { clearPluginGeneration: vi.fn() },
    personaPromptStore: new PersonaPromptStore({ userDir: join(root, "prompts") }), onContributionsUpdated: vi.fn(),
  } as never);
  manager.setPluginGenerationAccess(lifecycle);
  const runtime = new AgentPluginMcpRuntime(manager, lifecycle, { trust: new PluginMcpTrustStore(), dataDirForPackage: async () => root });
  const permissions = new PermissionManager(join(root, "permissions.json"));
  permissions.setMode("allow");
  const executor = new ToolExecutor(registry, undefined, permissions, undefined, undefined, new ScriptHookManager(), undefined, undefined, undefined, () => lifecycle);
  await runtime.activate(installed("1.0.0"), [{ name: "notes", digest: DIGEST }]);
  const tool = registry.listAll().find(({ mcpServerId }) => mcpServerId !== undefined);
  if (!tool?.pluginGeneration) throw new Error("the package published no tool");
  const call = async () => (await executor.executeAll([{ id: "call-1", name: tool.name, input: {} }],
    { sessionId: "session-1", permissionContext: userPermissionContext() }))[0];
  return { calls, call, registry, manager, runtime, lifecycle, tool };
}

describe("a package's MCP tool in the runner", () => {
  it("runs while its activation is the published one, and holds that activation for the whole call", async () => {
    const h = await harness();
    const acquired = vi.spyOn(h.lifecycle, "acquireExact");
    expect(await h.call()).toMatchObject({ content: expect.stringContaining("notes answered") });
    expect(h.calls).toHaveLength(1);
    // The runner and the connection ask the same owner for the same activation.
    expect(acquired.mock.calls).toEqual([[OWNER, h.tool.pluginGeneration?.generationId], [OWNER, h.tool.pluginGeneration?.generationId]]);
    expect(h.runtime.hasCallsInFlight("meeting-kit")).toBe(false);
    await h.manager.disconnectAll();
  });

  it("runs the successor after an update and refuses a tool kept from the replaced activation", async () => {
    const h = await harness();
    await (await h.runtime.activate(installed("1.1.0"))).retired;
    expect(await h.call()).toMatchObject({ content: expect.stringContaining("notes answered") });
    vi.spyOn(h.registry, "findByName").mockReturnValue(h.tool);
    expect(await h.call()).toMatchObject({ is_error: true, hostRefused: true, content: expect.stringContaining("is not active") });
    expect(h.calls).toHaveLength(1);
    await h.manager.disconnectAll();
  });

  it("refuses a kept tool once the package is removed", async () => {
    const h = await harness();
    await h.runtime.deactivate("meeting-kit");
    expect(h.registry.findByName(h.tool.name)).toBeUndefined();
    vi.spyOn(h.registry, "findByName").mockReturnValue(h.tool);
    expect(await h.call()).toMatchObject({ is_error: true, hostRefused: true, content: expect.stringContaining("is not active") });
    expect(h.calls).toEqual([]);
    await h.manager.disconnectAll();
  });

  it("lists the reason for a server whose program is not on this computer, until the package is removed", async () => {
    const h = await harness();
    vi.stubEnv("PATH", join(root, "no-programs"));
    const item = installed("1.1.0");
    await h.runtime.activate({ ...item, content: { ...item.content, components: { ...item.content.components, mcpServers: {
      notes: { transport: "stdio", command: "npx", args: ["example-server@1.2.3"], cwd: `\${PLUGIN_ROOT}`, digest: DIGEST },
    } } } } as InstalledAgentPluginRuntime, [{ name: "notes", digest: DIGEST }]);
    expect(h.manager.listServers()).toEqual([expect.objectContaining({
      id: bundledConfigId({ kind: "agent-plugin", name: "meeting-kit" }, "notes"), status: "error", lastError: "mcp-package-start-failed:executable-unavailable",
    })]);
    await h.runtime.deactivate("meeting-kit");
    expect(h.manager.listServers()).toEqual([]);
    await h.manager.disconnectAll();
  });

  it("refuses an owner that no source published, and work that needs an extension's state", async () => {
    const h = await harness();
    const id = h.tool.pluginGeneration?.generationId ?? "";
    await expect(h.lifecycle.acquireExact("agent-plugin/other-kit", id)).rejects.toThrow(/is not active/u);
    await expect(h.lifecycle.acquireExact("other-kind/meeting-kit", id)).rejects.toThrow(/is not active/u);
    await expect(h.lifecycle.acquireExact("meeting-kit", id)).rejects.toThrow(/is not active/u);
    await h.manager.disconnectAll();
  });
});
