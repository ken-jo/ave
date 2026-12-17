import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { initializeAveHomeFixture } from "../../../__tests__/support/ave-home-privacy.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import type { McpServerConfig } from "../../../mcp/types.js";
import { __resetExtensionStartsForTest } from "../../../permissions/extension-start-consent.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import { _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { policySource } from "../../__tests__/fixtures/policy.js";
import { LocalContent } from "../local-content.js";
import { LocalExecution } from "../local-execution.js";

export const INITIAL_HOOK = 'process.stdout.write(JSON.stringify({action:"allow", reason:"verified"}));';
export const MCP_DEFINITION = JSON.stringify({
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: { review: { type: "streamable-http", url: "https://example.test/mcp" } },
});

export async function localPackage(plugin: string, options?: { warning?: boolean; hook?: string }) {
  const components = join(plugin, "ai.agent-connector.ave");
  const manifest = join(plugin, "plugin.json");
  const manifestBytes = JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA_URL,
    name: "review",
    version: "1.0.0",
    ...(options?.warning ? { extraFixtureField: true } : {}),
  });
  const definition = join(components, "hooks.json");
  const mcpDefinition = join(plugin, "mcp.json");
  const script = join(plugin, "server", "check.cjs");
  await mkdir(components, { recursive: true });
  await mkdir(join(plugin, "server"));
  await writeFile(manifest, manifestBytes);
  await writeFile(definition, JSON.stringify({
    version: 1,
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/check.cjs"] }] }] },
  }));
  await writeFile(script, options?.hook ?? INITIAL_HOOK);
  await writeFile(mcpDefinition, MCP_DEFINITION);
  return { manifest, manifestBytes, definition, mcpDefinition, script };
}

export interface LocalExecutionMockCalls {
  connect: {
    mockReset: () => { mockResolvedValue: (value: undefined) => unknown };
    mockClear: () => unknown;
  };
}

export function createLocalExecutionFixture(calls: LocalExecutionMockCalls) {
  let root: string;
  let home: string;
  let workspace: string;
  let manager: McpManager;
  let runtime: LocalExecution;
  let tools: ToolRegistry;
  let hooks: ScriptHookManager;
  let activity: ReturnType<typeof createConversationActivityCoordinator>;
  let secrets: Map<string, string>;
  let scopeAllowed: boolean;

  withSourceHostResources();
  registerConfigurationOwner();

  function startRuntime() {
    manager = new McpManager(
      new McpGovernance(join(root, "mcp-policy.json")),
      tools,
      unusedNetworkFetch,
      join(home, "mcp", "servers.json"),
      undefined,
      undefined,
      {
        getSecret: async (key) => secrets.get(key) ?? null,
        setSecret: async (key, value) => { secrets.set(key, value); },
        deleteSecret: async (key) => { secrets.delete(key); },
      },
    );
    runtime = new LocalExecution(manager, hooks, activity, () => workspace);
  }

  const generationRoot = () => join(home, "runtime", "local-generations");
  const runHook = (cwd: string) => hooks.runPreToolUse({
    toolName: "read_file",
    source: "builtin",
    category: "read",
    input: {},
    sessionId: "fixture",
    trustOrigin: "user-keyboard",
  }, { cwd });

  beforeEach(async () => {
    vi.clearAllMocks();
    calls.connect.mockReset().mockResolvedValue(undefined);
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-local-execution-")));
    home = join(root, "profile");
    workspace = join(root, "project");
    vi.stubEnv("AVE_HOME", home);
    setFixtureOwner(root);
    await initializeAveHomeFixture(home);
    await mkdir(workspace);
    tools = new ToolRegistry();
    hooks = new ScriptHookManager();
    activity = createConversationActivityCoordinator();
    secrets = new Map();
    scopeAllowed = true;
    startRuntime();
  });

  afterEach(async () => {
    await runtime.close();
    if (existsSync(generationRoot())) expect(await readdir(generationRoot())).toEqual([]);
    await manager.disconnectAll();
    _resetAveHomePrivacyForTest();
    __resetExtensionStartsForTest();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function localReceiptFixture() {
    const policy = policySource();
    const receiptFile = join(home, "agent-plugin-trust", "hooks", "local-approvals.json");
    const startContent = () => new LocalContent({
      activity,
      execution: runtime,
      policy,
      skills: new SkillStore({ userDir: join(home, "skills") }),
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      checkFiles: async () => {},
      onPublished: () => {},
      workspaceAllowed: (path) => scopeAllowed && path === workspace,
    });
    let content = startContent();
    return {
      get content() { return content; },
      policy,
      async receiptCount(): Promise<number> {
        return JSON.parse(await readFile(receiptFile, "utf8")).approvals.length;
      },
      async restart() {
        await content.close();
        expect(await readdir(generationRoot())).toEqual([]);
        await manager.disconnectAll();
        hooks = new ScriptHookManager();
        startRuntime();
        content = startContent();
        await content.restore();
      },
      async approve() {
        const [row] = await content.reload(workspace);
        const review = row?.reviews[0];
        const hook = review?.components.hooks[0];
        const server = review?.components.mcpServers.review;
        if (!review || !hook || !server) throw new Error("Expected a pending local component review");
        await content.approveExecution(review.previewId, [
          { kind: "hook", index: 0, digest: hook.digest },
          { name: "review", digest: server.digest },
        ], workspace);
      },
    };
  }

  return {
    get root() { return root; },
    get home() { return home; },
    get workspace() { return workspace; },
    get manager() { return manager; },
    get runtime() { return runtime; },
    get tools() { return tools; },
    get hooks() { return hooks; },
    set hooks(value: ScriptHookManager) { hooks = value; },
    get activity() { return activity; },
    get secrets() { return secrets; },
    get scopeAllowed() { return scopeAllowed; },
    set scopeAllowed(value: boolean) { scopeAllowed = value; },
    startRuntime,
    generationRoot,
    runHook,
    localReceiptFixture,
  };
}

export function stubMcpClientClass(calls: {
  call: () => Promise<{ output: string; isError: boolean }>;
  connect: (config: McpServerConfig, signal?: AbortSignal, admitStart?: () => void) => Promise<void>;
  windowsProjects: (windowsProject: unknown) => void;
  windowsEvidence: (evidence?: import("../../../permissions/windows-extension-launch.js").WindowsExtensionLocalEvidence) => void;
  disconnect: (id: string) => void;
}, createDynamicTool: typeof import("../../../tools/base.js").createDynamicTool) {
  return class {
    constructor(
      private readonly config: McpServerConfig,
      _policy: unknown,
      private readonly registry: ToolRegistry,
      _fetch?: unknown,
      _auth?: unknown,
      _inputs?: unknown,
      _secret?: unknown,
      private readonly admitStart?: () => void,
      windowsProject?: unknown,
      _package?: unknown,
      _lifecycle?: unknown,
      evidence?: import("../../../permissions/windows-extension-launch.js").WindowsExtensionLocalEvidence,
    ) {
      calls.windowsProjects(windowsProject);
      calls.windowsEvidence(evidence);
    }
    async connect(signal?: AbortSignal) {
      await calls.connect(this.config, signal, this.admitStart);
      signal?.throwIfAborted();
      this.registry.register(createDynamicTool({
        name: this.config.transport === "http" && this.config.url.includes("other.test") ? "mcp_local_other" : "mcp_local_review",
        description: "Fixture tool",
        source: "mcp",
        category: "read",
        mcpServerId: this.config.id,
        jsonSchema: { type: "object" },
        execute: calls.call,
      }));
    }
    disconnect() { calls.disconnect(this.config.id); }
    getState() { return { id: this.config.id, status: "connected", registeredTools: ["mcp_local_review"] }; }
  };
}
