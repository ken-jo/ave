import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeAveHomeFixture } from "../../../__tests__/support/ave-home-privacy.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { AgentPluginMcpRuntime } from "../agent-plugin-mcp-runtime.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { boundBundledCredential, bundledCredentialDeclaration, bundledCredentialKey } from "../../../mcp/bundled-credential.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import type { McpServerConfig } from "../../../mcp/types.js";
import { type PendingExtensionStart, __resetExtensionStartsForTest, ExtensionStartConsentRequiredError, listPendingExtensionStarts, mcpStdioStartIdentity, mcpStdioStartKey, presentExtensionStartConsent,
  getTrustedWindowsRetry, setExtensionStartAsker, settlePendingExtensionStarts, takeExtensionStartGrant,
  TrustedWindowsDesktopRequiredError, trustedWindowsDesktopOwner } from "../../../permissions/extension-start-consent.js";
import * as sandbox from "../../../permissions/asrt-sandbox.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../../../permissions/sandbox-capability.js";
import { createDynamicTool } from "../../../tools/base.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { LocalExecution, type LocalExecutionCandidate } from "../local-execution.js";
import { forgetRemovedWorkspaceReceipts, LocalContent } from "../local-content.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import { agentPluginComponentDigests } from "../../../plugins/contribution-approval-digest.js";
import { parseSourcePattern } from "../../net/source-url.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { addAllowedDirectoryPersist } from "../../../permissions/permission-settings-store.js";
import { reconcileWorkspaceRoots, removeWorkspaceRootWithIntent } from "../../../permissions/workspace-root-reconciler.js";
import { _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";

const calls = vi.hoisted(() => ({
  call: vi.fn(async () => ({ output: "retained", isError: false })),
  connect: vi.fn<(config: McpServerConfig, signal?: AbortSignal, admitStart?: () => void) => Promise<void>>(async () => {}),
  windowsProjects: vi.fn(),
  windowsEvidence: vi.fn<(evidence?: import("../../../permissions/windows-extension-launch.js").WindowsExtensionLocalEvidence) => void>(),
  disconnect: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("../../../lib/permission-log.js", async (original) => ({
  ...await original<typeof import("../../../lib/permission-log.js")>(),
  logPermissionEvent: calls.audit,
}));
vi.mock("../../../mcp/mcp-client.js", () => ({
  McpClient: class {
    constructor(private readonly config: McpServerConfig, _policy: unknown, private readonly registry: ToolRegistry,
      _fetch?: unknown, _auth?: unknown, _inputs?: unknown, _secret?: unknown, private readonly admitStart?: () => void,
      windowsProject?: unknown, _package?: unknown, _lifecycle?: unknown,
      evidence?: import("../../../permissions/windows-extension-launch.js").WindowsExtensionLocalEvidence) {
      calls.windowsProjects(windowsProject);
      calls.windowsEvidence(evidence);
    }
    async connect(signal?: AbortSignal) {
      await calls.connect(this.config, signal, this.admitStart);
      signal?.throwIfAborted();
      this.registry.register(createDynamicTool({
        name: this.config.transport === "http" && this.config.url.includes("other.test") ? "mcp_local_other" : "mcp_local_review", description: "Fixture tool", source: "mcp", category: "read",
        mcpServerId: this.config.id, jsonSchema: { type: "object" }, execute: calls.call,
      }));
    }
    disconnect() { calls.disconnect(this.config.id); }
    getState() { return { id: this.config.id, status: "connected", registeredTools: ["mcp_local_review"] }; }
  },
  scrubSecrets: (value: string) => value,
}));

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

function startRuntime() {
  manager = new McpManager(new McpGovernance(join(root, "mcp-policy.json")), tools, unusedNetworkFetch, join(home, "mcp", "servers.json"),
    undefined, undefined, {
      getSecret: async (key) => secrets.get(key) ?? null,
      setSecret: async (key, value) => { secrets.set(key, value); },
      deleteSecret: async (key) => { secrets.delete(key); },
    });
  runtime = new LocalExecution(manager, hooks, activity, () => workspace);
}

const generationRoot = () => join(home, "runtime", "local-generations");
const reloadSignal = new AbortController().signal;
const PLUGIN_ROOT = '$' + '{PLUGIN_ROOT}';
const HOOK_DIGEST = "a".repeat(64);
const MCP_DIGEST = "b".repeat(64);

function candidate(hook: string, auth?: "api-key"): LocalExecutionCandidate {
  return {
    name: "local-fixture", path: workspace, version: "1.0.0",
    source: {
      sourceId: "source", scope: "project", source: "linked", workspace,
      project: { id: "physical-project", root: workspace },
      receiptScope: { child: "", physicalPath: workspace },
      isCurrent: (cwd) => scopeAllowed && cwd === workspace,
      refreshPolicy: async () => {},
    },
    content: {
      kind: "agent-plugin",
      mcpSubjects: { review: "mcp.json#review" },
      files: [{ path: "scripts/check.cjs", data: Buffer.from(hook) }],
      components: {
        skills: [], prompts: [], agents: [], routineTemplates: [],
        hooks: [{ event: "pre", command: ["node", `${PLUGIN_ROOT}/scripts/check.cjs`], digest: HOOK_DIGEST, timeoutMs: 2_000 }],
        mcpServers: {
          review: { transport: "http", url: "https://example.test/mcp", digest: MCP_DIGEST, ...(auth ? { auth, apiKeyHeader: "X-Fake-Key" } : {}) },
        },
      },
    },
  };
}

function currentReview() {
  const review = runtime.reviews("source")[0];
  if (!review) throw new Error("Expected pending local component review");
  return review;
}

const runHook = (cwd: string) => hooks.runPreToolUse({
  toolName: "read_file", source: "builtin", category: "read", input: {}, sessionId: "fixture", trustOrigin: "user-keyboard",
}, { cwd });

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

it("runs sealed hooks, carries exact consent and leaves only a changed component pending", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"first"}));';
  await runtime.replace(candidate(original), reloadSignal);
  const first = currentReview();
  expect(first).toMatchObject({ pendingHooks: [0], pendingMcp: ["review"], scope: "project" });
  expect((await runHook(workspace)).results).toHaveLength(0);
  await runtime.approve(first.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect((await runHook(workspace)).results[0]?.reason).toBe("first");
  expect((await runHook(root)).results).toHaveLength(0);
  expect(tools.getModelVisibleTools(root)).toEqual([]);
  expect(tools.getModelVisibleTools(workspace)).toHaveLength(1);
  expect(calls.audit).toHaveBeenCalledWith("local_component_started", expect.objectContaining({
    component: "hook", scope: "project", source: "linked", reason: "component-approval",
  }));
  await runtime.replace(candidate(original), reloadSignal);
  expect(runtime.reviews("source")).toEqual([]);
  const revised = original.replace("first", "second");
  await runtime.replace(candidate(revised), reloadSignal);
  const pending = currentReview();
  expect(pending.pendingHooks).toEqual([0]);
  expect(pending.pendingMcp).toEqual([]);
  expect((await runHook(workspace)).results).toHaveLength(0);
  await expect(runtime.approve(first.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], workspace, reloadSignal)).rejects.toThrow(/expired/u);
  await runtime.approve(pending.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], workspace, reloadSignal);
  expect((await runHook(workspace)).results[0]?.reason).toBe("second");
  scopeAllowed = false;
  expect((await runHook(workspace)).results).toHaveLength(0);
  expect(tools.getModelVisibleTools(workspace)).toEqual([]);
});

it("drains old MCP calls and rejects stale calls and revoked workspace dispatch", async () => {
  const item = candidate("fixture");
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  const [tool] = tools.getModelVisibleTools(workspace);
  if (!tool) throw new Error("Expected project MCP tool");
  const entered = deferred<void>();
  const finish = deferred<{ output: string; isError: false }>();
  calls.call.mockImplementationOnce(async () => { entered.resolve(); return finish.promise; });
  const context = { cwd: workspace, extraAllowedDirectories: [], metadata: {} };
  const call = tool.execute({}, context);
  await entered.promise;
  await runtime.replace(candidate("changed hook definition"), reloadSignal);
  expect(await readdir(generationRoot())).toHaveLength(2);
  await expect(tool.execute({}, context)).rejects.toThrow(/retired/u);
  finish.resolve({ output: "previous", isError: false });
  await expect(call).resolves.toMatchObject({ output: "previous" });
  await vi.waitFor(async () => expect(await readdir(generationRoot())).toHaveLength(1));
  const [successor] = tools.getModelVisibleTools(workspace);
  if (!successor) throw new Error("Expected successor MCP tool");
  const revoked = runtime.withdraw("source");
  await expect(successor.execute({}, context)).rejects.toThrow(/unavailable/u);
  await revoked;
});

it("cancels an idle-boundary publication and removes its staged bytes", async () => {
  const stop = new AbortController();
  const entered = deferred<void>();
  const done = deferred<void>();
  const turn = activity.trackTurn(async () => { entered.resolve(); await done.promise; });
  await entered.promise;
  const replacing = runtime.replace(candidate("captured"), stop.signal);
  const cancelled = expect(replacing).rejects.toThrow("cancelled");
  try {
    await vi.waitFor(async () => expect(await readdir(generationRoot())).toHaveLength(1));
    stop.abort(new Error("cancelled"));
    await cancelled;
    expect(await readdir(generationRoot())).toEqual([]);
    expect(tools.getModelVisibleTools(workspace)).toEqual([]);
  } finally { done.resolve(); await turn; }
});

it("cannot inject an installed package credential into a local connector", async () => {
  const item = candidate("fixture", "api-key");
  const server = item.content.components.mcpServers.review;
  if (!server) throw new Error("Expected credential declaration");
  const definition = agentPluginComponentDigests(item.content.components, item.content.files).mcpServers.review;
  if (!definition) throw new Error("Expected credential definition digest");
  const declaration = bundledCredentialDeclaration(server, definition);
  secrets.set(bundledCredentialKey({ kind: "agent-plugin", name: item.name }, "review"), boundBundledCredential(declaration, "installed-fixture-value"));
  await runtime.replace(item, reloadSignal);
  const review = currentReview();
  await expect(runtime.approve(review.previewId, [{ name: "review", digest: MCP_DIGEST }], root, reloadSignal)).rejects.toThrow(/expired/u);
  await runtime.approve(review.previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect(calls.connect).not.toHaveBeenCalled();
  expect(manager.listServers()).toEqual([]);
  expect((await manager.getConfigs())[0]?.bundled?.kind).toBe("local-agent-plugin");
  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await manager.setBundledApiKey(ref, "review", "local-fixture-value")).toMatchObject({ connected: true });
  expect(calls.connect.mock.calls[0]?.[0]).toMatchObject({ apiKey: "local-fixture-value" });
});

it("cancels a running local hook when its source is revoked", async () => {
  await runtime.replace(candidate('setTimeout(() => process.stdout.write("{}"), 1000);'), reloadSignal);
  await runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], workspace, reloadSignal);
  const running = runHook(workspace);
  try {
    await vi.waitFor(() => expect(calls.audit).toHaveBeenCalledWith("local_component_started", expect.objectContaining({ component: "hook" })));
  } finally {
    void runtime.withdraw("source");
  }
  const result = await running;
  expect(result.results[0]?.reason).toMatch(/cancelled/iu);
  expect((await runHook(workspace)).results).toHaveLength(0);
});

it("restages verified source bytes when the retained generation is invalid", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"original"}));';
  const item = candidate(original);
  delete item.content.components.mcpServers.review;
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], workspace, reloadSignal);
  const owner = hooks.hooksOfType("pre")[0]?.owner;
  if (!owner?.localExecution) throw new Error("Expected an admitted hook generation");
  const prior = owner.localExecution;
  const staged = join(prior.componentDir("hook", "0"), "scripts", "check.cjs");
  await chmod(staged, 0o600);
  await writeFile(staged, original.replace("original", "modified"));
  expect(prior.assertStart).toThrow("Local generation bytes changed");

  await runtime.replace(item, reloadSignal);

  const recovered = hooks.hooksOfType("pre")[0]?.owner;
  expect(recovered?.generationId).toBeDefined();
  expect(recovered?.generationId).not.toBe(owner.generationId);
  expect(prior.signal.aborted).toBe(true);
  expect(runtime.reviews("source")).toEqual([]);
  recovered?.localExecution?.assertStart();
});

it("retains hook admission while retrying eligible disconnected MCP servers", async () => {
  const script = 'process.stdout.write(JSON.stringify({action:"allow", reason:"fixture"}));';
  const item = candidate(script);
  item.content.components.mcpServers.other = { transport: "http", url: "https://other.test/mcp", digest: "c".repeat(64) };
  item.content.mcpSubjects = { ...item.content.mcpSubjects, other: "mcp.json#other" };
  calls.connect.mockRejectedValueOnce(new Error("Fixture server unavailable"));
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [
    { kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST },
  ], workspace, reloadSignal);
  const owner = hooks.hooksOfType("pre")[0]?.owner;
  expect(owner).toBeDefined();
  expect(manager.listServers()).toEqual([]);

  const edited = candidate(script);
  edited.content.components.mcpServers.other = item.content.components.mcpServers.other;
  edited.content.mcpSubjects = item.content.mcpSubjects;
  edited.content.files = [...edited.content.files, { path: "prompts/review.md", data: Buffer.from("Updated text") }];
  await runtime.replace(edited, reloadSignal);

  expect(hooks.hooksOfType("pre")[0]?.owner).toBe(owner);
  expect(manager.listServers()).toHaveLength(1);
  expect(calls.connect.mock.calls.map(([config]) => config)).toEqual([
    expect.objectContaining({ url: "https://example.test/mcp" }),
    expect.objectContaining({ url: "https://example.test/mcp" }),
  ]);
  expect(currentReview().pendingMcp).toEqual(["other"]);
});

it("keeps the Windows launch gate separate from local MCP component consent", async () => {
  const item = candidate("fixture");
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  calls.connect.mockImplementationOnce(async (config) => {
    if (config.transport !== "stdio") throw new Error("Expected stdio");
    const script = config.args?.[0];
    if (!script) throw new Error("Expected sealed script path");
    expect(await readFile(script, "utf8")).toBe("fixture");
    const platform = process.platform;
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    try { sandbox.assertExtensionStartAllowed(); }
    finally { setProcessPlatform(platform); __resetSandboxRequestedAtBootForTest(); }
  });
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect(calls.connect).toHaveBeenCalledOnce();
  expect(manager.listServers()).toEqual([]);
  expect(calls.audit).not.toHaveBeenCalledWith("local_component_started", expect.objectContaining({ component: "mcp" }));
});

it("publishes text edits automatically and swaps reviewed executables only on explicit reload", async () => {
  const plugin = join(workspace, ".agents", "plugins", "review");
  const skillsDir = join(plugin, "skills", "review");
  await mkdir(skillsDir, { recursive: true });
  await mkdir(join(plugin, "server"));
  await mkdir(join(plugin, "ai.agent-connector.ave"));
  const skillPath = join(skillsDir, "SKILL.md");
  const scriptPath = join(plugin, "server", "check.cjs");
  const saveSkill = (body: string) => writeFile(skillPath, `---\nname: review\ndescription: Review code\n---\n${body}`);
  const saveHook = (value: string) => writeFile(scriptPath, `process.stdout.write(JSON.stringify({action:"allow", reason:${JSON.stringify(value)}}));`);
  await writeFile(join(plugin, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "review", version: "1.0.0" }));
  await writeFile(join(plugin, "ai.agent-connector.ave", "hooks.json"), JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/check.cjs"] }] }] },
  }));
  await saveSkill("First body");
  await saveHook("first");
  const skills = new SkillStore({ userDir: join(home, "skills") });
  const content = new LocalContent({
    activity, skills, execution: runtime, policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    workspaceAllowed: (path) => path === workspace,
  });
  try {
    const linked = await content.add(join(workspace, ".agents", "plugins"), "plugins", { workspace, automatic: true });
    expect(linked.reviews).toEqual([]);
    expect(hooks.size()).toBe(0);
    const first = (await content.reload(workspace))[0]?.reviews[0];
    const firstHook = first?.components.hooks[0];
    if (!first || !firstHook) throw new Error("Expected initial hook review");
    const selector = skills.listCatalogSync(workspace)[0]?.name;
    if (!selector) throw new Error("Expected skills projection");
    expect((await skills.load(selector, workspace))?.body).toBe("First body");
    await content.approveExecution(first.previewId, [{ kind: "hook", index: 0, digest: firstHook.digest }], workspace);
    expect((await runHook(workspace)).results[0]?.reason).toBe("first");
    const admitted = await readdir(generationRoot());
    await saveSkill("Second body");
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("Second body"));
    expect((await content.reload(workspace))[0]?.reviews).toEqual([]);
    expect(await readdir(generationRoot())).toEqual(admitted);
    expect((await runHook(workspace)).results[0]?.reason).toBe("first");
    await saveHook("second");
    expect((await runHook(workspace)).results[0]?.reason).toBe("first");
    const second = (await content.reload(workspace))[0]?.reviews[0];
    const secondHook = second?.components.hooks[0];
    if (!second || !secondHook) throw new Error("Expected revised hook review");
    expect(second.pendingHooks).toEqual([0]);
    expect((await runHook(workspace)).results).toHaveLength(0);
    await expect(content.approveExecution(first.previewId, [{ kind: "hook", index: 0, digest: firstHook.digest }], workspace)).rejects.toThrow(/expired/u);
    expect((await skills.load(selector, workspace))?.body).toBe("Second body");
    await saveHook("third");
    await content.approveExecution(second.previewId, [{ kind: "hook", index: 0, digest: secondHook.digest }], workspace);
    expect((await runHook(workspace)).results[0]?.reason).toBe("second");
  } finally { content.close(); }
});
it("keeps consent for a separate stdio component when a hook script changes", async () => {
  function independentCommands(body: string) {
    const item = candidate(body);
    item.content.files = [...item.content.files, { path: "scripts/independent.cjs", data: Buffer.from('console.log("independent");') }];
    item.content.components.mcpServers.review = {
      transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/independent.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
    };
    return item;
  }
  await runtime.replace(independentCommands("first"), reloadSignal);
  await runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  await runtime.replace(independentCommands("changed"), reloadSignal);
  expect(currentReview().pendingHooks).toEqual([0]);
  expect(currentReview().pendingMcp).toEqual([]);
});

it.each(["cancel", "unlink"])("interrupts in-flight MCP preparation on %s", async (action) => {
  await runtime.replace(candidate("fixture"), reloadSignal);
  const controller = new AbortController();
  const entered = deferred<void>();
  const finish = deferred<void>();
  calls.connect.mockImplementationOnce(async (_config, signal) => {
    entered.resolve();
    await Promise.race([finish.promise, new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    })]);
  });
  const approving = runtime.approve(currentReview().previewId, [
    { kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST },
  ], workspace, controller.signal);
  const refused = approving.then(() => "published", () => "cancelled");
  try {
    await entered.promise;
    const revoked = action === "unlink" ? runtime.withdraw("source") : undefined;
    if (action === "cancel") controller.abort(new Error("cancelled"));
    const outcome = await Promise.race([refused, new Promise<string>((resolve) => setTimeout(() => resolve("still connecting"), 120))]);
    expect(outcome).toBe("cancelled");
    await revoked;
    expect(calls.disconnect).toHaveBeenCalledOnce();
    if (action === "cancel") {
      expect(runtime.approvedComponents("source")).toEqual([]);
      const staged = await readdir(generationRoot());
      await runtime.replace(candidate("fixture"), reloadSignal);
      expect(await readdir(generationRoot())).toEqual(staged);
      expect(runtime.reviews("source")).toEqual([]);
      expect(runtime.approvedComponents("source").map(({ kind }) => kind)).toEqual(["hook", "mcpServer"]);
    }
  } finally {
    finish.resolve();
    await refused;
  }
});

it("carries reviewed definitions across restart and drops receipts on revocation or definition change", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"first"}));';
  const restart = async () => {
    await runtime.close();
    expect(await readdir(generationRoot())).toEqual([]);
    await manager.disconnectAll();
    hooks = new ScriptHookManager();
    startRuntime();
  };
  await runtime.replace(candidate(original), reloadSignal);
  await runtime.approve(currentReview().previewId, [
    { name: "review", digest: MCP_DIGEST }, { kind: "hook", index: 0, digest: HOOK_DIGEST },
  ], workspace, reloadSignal);
  await restart();
  await runtime.replace(candidate(original), reloadSignal);
  expect(runtime.reviews("source")).toEqual([]);
  expect((await runHook(workspace)).results[0]?.reason).toBe("first");
  const changed = candidate(original.replace("first", "second"));
  await runtime.reconcileReceipts(() => changed.content);
  await runtime.replace(changed, reloadSignal);
  expect(currentReview()).toMatchObject({ pendingHooks: [0], pendingMcp: [] });
  await restart();
  await runtime.replace(candidate(original), reloadSignal);
  expect(currentReview()).toMatchObject({ pendingHooks: [0], pendingMcp: [] });
  await runtime.reconcileReceipts(() => undefined);
  await runtime.withdraw("source");
  await restart();
  await runtime.replace(candidate(original), reloadSignal);
  expect(currentReview()).toMatchObject({ pendingHooks: [0], pendingMcp: ["review"] });
});

it("uses an attended one-start answer for local stdio and withdraws the question with its source", async () => {
  const item = candidate("fixture");
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  vi.spyOn(sandbox, "probeExtensionStart").mockReturnValue("no-backend");
  const gate = async (config: McpServerConfig) => {
    if (config.transport !== "stdio") throw new Error("Expected stdio");
    const key = mcpStdioStartKey(config.id);
    const identity = mcpStdioStartIdentity(config);
    if (!presentExtensionStartConsent({ key, identity, authority: takeExtensionStartGrant(key), spend: true })) {
      throw new ExtensionStartConsentRequiredError("no-backend", { key, identity });
    }
  };
  calls.connect.mockImplementationOnce(gate).mockImplementationOnce(gate).mockImplementationOnce(gate);
  const ask = vi.fn(async (starts: readonly PendingExtensionStart[]) =>
    new Map(starts.map(({ key }) => [key, "yes"] as const)));
  setExtensionStartAsker({ ask, notify: () => {} });
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  expect(manager.listServers()).toEqual([]);

  await settlePendingExtensionStarts({ sessionId: "fixture", attended: false });
  expect(ask).not.toHaveBeenCalled();
  await settlePendingExtensionStarts({ sessionId: "fixture", attended: true });

  expect(ask).toHaveBeenCalledOnce();
  expect(manager.listServers()).toHaveLength(1);
  await runtime.replace({ ...item, version: "1.0.1" }, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  await runtime.withdraw("source");
  expect(listPendingExtensionStarts()).toEqual([]);
});

it.runIf(process.platform === "win32").each(["current", "stopped"] as const)("rechecks a %s local Windows takeover after the approval card", async (state) => {
  const item = candidate("fixture");
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  vi.spyOn(sandbox, "probeExtensionStart").mockReturnValue("no-backend");
  const ask = vi.fn(async (starts: readonly PendingExtensionStart[]) => new Map(starts.map(({ key }) => [key, "yes"] as const)));
  setExtensionStartAsker({ ask, notify: () => {} });
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  const admission = {
    cause: { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" }, generation: "sealed-reload",
  } as const;
  const offered = deferred<string>();
  const answer = deferred<void>();
  const nativeStart = vi.fn();
  calls.connect.mockImplementationOnce(async config => {
    throw new TrustedWindowsDesktopRequiredError(
      { key: mcpStdioStartKey(config.id), identity: "reviewed-reload" }, admission, () => "no-backend",
    );
  }).mockImplementationOnce(async (config, _signal, admitStart) => {
    expect(getTrustedWindowsRetry(mcpStdioStartKey(config.id))).toEqual(admission);
    offered.resolve(config.id);
    await answer.promise;
    admitStart?.();
    nativeStart();
  });
  await runtime.replace({ ...item, version: "1.0.1" }, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  await settlePendingExtensionStarts({ sessionId: "fixture", attended: true });
  expect(ask).not.toHaveBeenCalled();
  expect(calls.connect).toHaveBeenCalledTimes(2);

  const retry = trustedWindowsDesktopOwner.run({ sessionId: "fixture" },
    () => settlePendingExtensionStarts({ sessionId: "fixture", attended: true }));
  try {
    const serverId = await Promise.race([offered.promise, retry]);
    if (serverId === undefined) throw new Error("Local takeover did not reach approval");
    if (state === "stopped") await manager.killSwitch(serverId);
  } finally {
    answer.resolve();
    await retry;
  }
  expect(ask).not.toHaveBeenCalled();
  expect(calls.connect).toHaveBeenCalledTimes(3);
  expect(nativeStart).toHaveBeenCalledTimes(state === "stopped" ? 0 : 1);
  expect(manager.listServers()).toHaveLength(state === "stopped" ? 0 : 1);
});

it.runIf(process.platform === "win32")("passes the project identity and the exact local stdio seal to the Windows MCP client", async () => {
  const item = candidate("fixture");
  const project = { id: "physical-project", root: workspace };
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  await runtime.replace({ ...item, source: { ...item.source, project } }, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect(calls.windowsProjects).toHaveBeenLastCalledWith(project);
  const evidence = calls.windowsEvidence.mock.lastCall?.[0];
  const packageHash = agentPluginComponentDigests(item.content.components, item.content.files, true).mcpServers.review;
  expect(evidence).toMatchObject({ commandDefinition: "node", packageHash });
  expect(evidence?.assertPackageCurrent).toBeTypeOf("function");
  evidence?.assertPackageCurrent();
  await runtime.withdraw("source");
  expect(() => evidence?.assertPackageCurrent()).toThrow(/unavailable/u);
});

it("rotates one credential from its activated seal without starting another connector", async () => {
  const item = candidate("console.log('captured');", "api-key");
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT,
    auth: "api-key", apiKeyEnv: "FIXTURE_API_KEY", digest: MCP_DIGEST,
  };
  item.content.files = [...item.content.files, { path: "SKILL.md", data: Buffer.from("Do not mount in the static closure") }];
  item.content.components.mcpServers.other = {
    transport: "http", url: "https://other.test/mcp", digest: "c".repeat(64),
  };
  item.content.mcpSubjects = { ...item.content.mcpSubjects, other: "mcp.json#other" };
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }, { name: "other", digest: "c".repeat(64) }], workspace, reloadSignal);
  const [other] = tools.getModelVisibleTools(workspace);
  expect(other).toBeDefined();
  calls.connect.mockClear();
  await writeFile(join(workspace, "check.cjs"), "Author edit");
  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await manager.setBundledApiKey(ref, "review", "local-value")).toMatchObject({ connected: true });
  expect(await manager.setBundledApiKey(ref, "review", "rotated-value")).toMatchObject({ connected: true });
  expect(calls.connect.mock.calls.map(([config]) => config.apiKey)).toEqual(["local-value", "rotated-value"]);
  for (const [config] of calls.connect.mock.calls) {
    if (config.transport !== "stdio") throw new Error("Expected sealed stdio");
    const entry = config.args?.[0];
    if (!entry || !config.bundledPayloadRoot) throw new Error("Expected sealed script and component root");
    expect(await readdir(config.bundledPayloadRoot)).toEqual(["scripts"]);
    expect(await readFile(entry, "utf8")).toBe(item.content.files[0]?.data.toString());
  }
  expect(tools.getModelVisibleTools(workspace)).toContain(other);
});

it("refreshes folder policy after reconnect preparation before publishing its MCP tools", async () => {
  const item = candidate("fixture", "api-key");
  const policy = policySource();
  const pattern = parseSourcePattern(`path:${workspace}*`);
  item.source.refreshPolicy = async () => {
    const update = await policy.check();
    if (update) {
      policy.apply(update);
      scopeAllowed = false;
    }
  };
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  calls.connect.mockImplementationOnce(async () => { policy.change(policyLoad({ block: [pattern] })); });

  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await manager.setBundledApiKey(ref, "review", "local-fixture-value")).toMatchObject({ connected: false });
  expect(policy.load).toEqual(policyLoad({ block: [pattern] }));
  expect(calls.connect).toHaveBeenCalledOnce();
  expect(calls.disconnect).toHaveBeenCalledOnce();
  expect(manager.listServers()).toEqual([]);
  expect(tools.getModelVisibleTools(workspace)).toEqual([]);
});

it("hashes transitive literal references and reports whole-package coverage for dynamic dependencies", () => {
  const item = candidate('console.log(require("./dependency.cjs"));');
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/dynamic.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  const compare = (dependency: string, text: string) => agentPluginComponentDigests(item.content.components, [
    ...item.content.files,
    { path: "scripts/dependency.cjs", data: Buffer.from('module.exports = require("./resource.json");') },
    { path: "scripts/resource.json", data: Buffer.from(dependency) },
    { path: "scripts/dynamic.cjs", data: Buffer.from('require(process.env.FIXTURE_PATH);') },
    { path: "SKILL.md", data: Buffer.from(text) },
  ], true);
  const first = compare("123", "first");
  const textEdit = compare("123", "second");
  const dependencyEdit = compare("456", "first");
  expect(first.wholePackageHooks).toEqual([]);
  expect(first.wholePackageMcp).toEqual(["review"]);
  expect(first.hooks).toEqual(textEdit.hooks);
  expect(first.hooks).not.toEqual(dependencyEdit.hooks);
  expect(first.mcpServers.review).not.toBe(textEdit.mcpServers.review);
});

const INITIAL_HOOK = 'process.stdout.write(JSON.stringify({action:"allow", reason:"verified"}));';
const MCP_DEFINITION = JSON.stringify({
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: { review: { type: "streamable-http", url: "https://example.test/mcp" } },
});

async function localPackage(plugin: string, options?: { warning?: boolean; hook?: string }) {
  const components = join(plugin, "ai.agent-connector.ave");
  const manifest = join(plugin, "plugin.json");
  const manifestBytes = JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "review", version: "1.0.0",
    ...(options?.warning ? { extraFixtureField: true } : {}) });
  const definition = join(components, "hooks.json");
  const mcpDefinition = join(plugin, "mcp.json");
  const script = join(plugin, "server", "check.cjs");
  await mkdir(components, { recursive: true });
  await mkdir(join(plugin, "server"));
  await writeFile(manifest, manifestBytes);
  await writeFile(definition, JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/check.cjs"] }] }] },
  }));
  await writeFile(script, options?.hook ?? INITIAL_HOOK);
  await writeFile(mcpDefinition, MCP_DEFINITION);
  return { manifest, manifestBytes, definition, mcpDefinition, script };
}

function localReceiptFixture() {
  const policy = policySource();
  const receiptFile = join(home, "agent-plugin-trust", "hooks", "local-approvals.json");
  const startContent = () => new LocalContent({
    activity, execution: runtime, policy,
    skills: new SkillStore({ userDir: join(home, "skills") }),
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    checkFiles: async () => {}, onPublished: () => {}, workspaceAllowed: (path) => scopeAllowed && path === workspace,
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

it.each([
  { outcome: "collects the detached generation", detach: true },
  { outcome: "keeps the active generation", detach: false },
])("$outcome after a blocked reload review", async ({ detach }) => {
  const plugin = join(workspace, "review");
  await localPackage(plugin);
  const { content } = localReceiptFixture();
  const reviewEntered = deferred<void>();
  const finishReview = deferred<void>();
  const approvals = AgentPluginMcpRuntime.prototype.approvals;
  vi.spyOn(AgentPluginMcpRuntime.prototype, "approvals").mockImplementationOnce(async function (this: AgentPluginMcpRuntime, name) {
    reviewEntered.resolve();
    await finishReview.promise;
    return approvals.call(this, name);
  });
  const withdraw = vi.spyOn(runtime, "withdraw");
  try {
    const linked = await content.add(plugin, "plugins", { workspace });
    const reload = content.reload(workspace);
    try {
      await Promise.race([
        reviewEntered.promise,
        reload.then(() => { throw new Error("Reload finished before the review refresh"); }),
      ]);
      const generations = await readdir(generationRoot());
      expect(generations).toHaveLength(1);
      const detached = detach ? content.detach(linked.id) : undefined;
      const retirement = withdraw.mock.results[0];
      if (detach) {
        expect(retirement?.type).toBe("return");
        await retirement?.value;
        expect(await readdir(generationRoot())).toEqual(generations);
      }
      finishReview.resolve();
      await reload;
      if (detach) {
        await expect(detached).resolves.toEqual([]);
        await vi.waitFor(async () => expect(await readdir(generationRoot())).toEqual([]));
      } else {
        expect(content.list(workspace)[0]?.reviews).toHaveLength(1);
        expect(await readdir(generationRoot())).toEqual(generations);
      }
    } finally {
      finishReview.resolve();
      await reload;
    }
  } finally {
    content.close();
  }
});

const receiptCases = (["parent", "child", "project", "profile"] as const).flatMap((receipt) =>
  (["admitted", "denied"] as const).flatMap((admission) =>
    (["never withdrawn", "transiently withdrawn and restored", "explicitly revoked", "workspace removed"] as const).flatMap((history) =>
      (["identical", "changed", "failed"] as const).map((capture) => ({ receipt, admission, history, capture })))));

// Windows replays each receipt through every history, admission and capture at least once; other hosts replay the whole matrix.
const windowsReceiptCases = new Set([
  "parent admitted never withdrawn identical",
  "parent admitted never withdrawn changed",
  "parent admitted never withdrawn failed",
  "parent denied transiently withdrawn and restored changed",
  "parent admitted explicitly revoked identical",
  "parent admitted workspace removed identical",
  "child admitted never withdrawn identical",
  "child denied never withdrawn identical",
  "child admitted transiently withdrawn and restored identical",
  "child admitted explicitly revoked changed",
  "child denied explicitly revoked identical",
  "child admitted workspace removed failed",
  "project admitted never withdrawn changed",
  "project denied never withdrawn identical",
  "project admitted transiently withdrawn and restored identical",
  "project admitted transiently withdrawn and restored failed",
  "project admitted explicitly revoked identical",
  "project admitted workspace removed identical",
  "project denied workspace removed identical",
  "profile admitted never withdrawn identical",
  "profile denied never withdrawn failed",
  "profile admitted transiently withdrawn and restored changed",
  "profile admitted explicitly revoked identical",
  "profile admitted explicitly revoked failed",
  "profile admitted workspace removed identical",
  "profile denied workspace removed identical",
]);
const windowsRows = receiptCases.filter((row) => windowsReceiptCases.has(Object.values(row).join(" ")));
const hostReceiptCases = process.platform === "win32" ? windowsRows : receiptCases;

it("names only receipt cases the matrix has, spanning every axis value for each receipt", () => {
  expect(windowsRows).toHaveLength(windowsReceiptCases.size);
  for (const receipt of new Set(receiptCases.map((row) => row.receipt))) {
    const subset = windowsRows.filter((row) => row.receipt === receipt);
    for (const axis of ["admission", "history", "capture"] as const) {
      expect(new Set(subset.map((row) => row[axis])), `${receipt} ${axis}`).toEqual(new Set(receiptCases.map((row) => row[axis])));
    }
  }
});

it.each(hostReceiptCases)("evaluates a $receipt receipt with $admission admission, $history history and $capture capture", async ({
  receipt, admission, history, capture,
}) => {
  const source = receipt === "project" ? join(workspace, ".agents", "plugins") : join(workspace, "packages");
  const plugin = receipt === "parent" ? source : join(source, "review");
  const { manifest, manifestBytes, mcpDefinition, script } = await localPackage(plugin);
  const projectBound = receipt !== "profile";
  const registration = projectBound ? { workspace, automatic: receipt === "project" } : undefined;
  const fixture = localReceiptFixture();
  const denyPackage = () => fixture.policy.change(policyLoad({ block: [parseSourcePattern(`path:${plugin}*`)] }));
  try {
    await fixture.content.add(source, "plugins", registration);
    await fixture.approve();
    expect(await fixture.receiptCount()).toBe(1);
    if (history === "transiently withdrawn and restored") {
      if (receipt === "project") scopeAllowed = false;
      else denyPackage();
      // An active hook must observe denial before starting, even without Reload.
      expect((await runHook(workspace)).results).toEqual([]);
      expect(await fixture.receiptCount()).toBe(1);
      fixture.policy.change(policyLoad());
      scopeAllowed = true;
    }
    if (history === "explicitly revoked") {
      const [row] = fixture.content.list(workspace);
      const hook = row?.approvedComponents.find(({ kind }) => kind === "hook");
      const mcp = row?.approvedComponents.find(({ kind }) => kind === "mcpServer");
      if (!hook || !mcp) throw new Error("Expected approved local components");
      const [tool] = tools.getModelVisibleTools(workspace);
      if (!tool) throw new Error("Expected approved local MCP tool");
      await fixture.content.revokeComponent(hook.pluginId, hook.kind, hook.localId, workspace);
      expect((await runHook(workspace)).results).toEqual([]);
      expect(tools.getModelVisibleTools(workspace)).toEqual([tool]);
      expect(fixture.content.list(workspace)[0]?.approvedComponents).toEqual([mcp]);
      await fixture.content.revokeComponent(mcp.pluginId, mcp.kind, mcp.localId, workspace);
      expect(tools.getModelVisibleTools(workspace)).toEqual([]);
      await expect(tool.execute({}, { cwd: workspace, extraAllowedDirectories: [], metadata: {} })).rejects.toThrow(/retired/u);
    }
    if (history === "workspace removed") {
      const settingsPath = join(root, "workspace-settings.json");
      await addAllowedDirectoryPersist(workspace, settingsPath);
      const result = await removeWorkspaceRootWithIntent(workspace, {
        settingsPath,
        source: CHANNELS.workspace.removeRoot,
        onInactive: async (intent) => {
          scopeAllowed = false;
          if (receipt === "project") {
            fixture.content.close();
            throw new Error("Cleanup interrupted");
          } else {
            await fixture.content.forgetWorkspaceReceipts(intent);
          }
        },
      });
      expect(result?.completed).toBe(receipt !== "project");
      if (receipt === "project") {
        const resumed = await reconcileWorkspaceRoots({ source: "boot", settingsPath, onInactive: forgetRemovedWorkspaceReceipts });
        expect(resumed.pending).toBeUndefined();
      }
      await addAllowedDirectoryPersist(workspace, settingsPath);
      scopeAllowed = true;
    }

    const explicitlyDeleted = history === "explicitly revoked" || (history === "workspace removed" && projectBound);
    expect(await fixture.receiptCount()).toBe(explicitlyDeleted ? 0 : 1);
    if (admission === "denied") {
      if (receipt === "project") scopeAllowed = false;
      else denyPackage();
    }
    if (capture === "changed") {
      await writeFile(script, INITIAL_HOOK.replace("verified", "changed"));
      await writeFile(mcpDefinition, MCP_DEFINITION.replace("example.test/mcp", "example.test/revised"));
    }
    if (capture === "failed") await writeFile(manifest, "{");
    await fixture.restart();
    calls.connect.mockClear();
    const [row] = await fixture.content.reload(workspace);
    const canEvaluate = admission === "admitted" && capture !== "failed";
    const reused = admission === "admitted" && capture === "identical" && !explicitlyDeleted;
    expect(row?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual(canEvaluate && !reused ? [0] : []);
    expect(row?.reviews.flatMap(({ pendingMcp }) => pendingMcp)).toEqual(canEvaluate && !reused ? ["review"] : []);
    expect(calls.connect).toHaveBeenCalledTimes(reused ? 1 : 0);
    expect((await runHook(workspace)).results.map(({ reason }) => reason)).toEqual(reused ? ["verified"] : []);

    const stillSaved = !explicitlyDeleted && !(canEvaluate && capture === "changed");
    expect(await fixture.receiptCount()).toBe(stillSaved ? 1 : 0);
    await writeFile(manifest, manifestBytes);
    await writeFile(script, INITIAL_HOOK);
    await writeFile(mcpDefinition, MCP_DEFINITION);
    scopeAllowed = true;
    fixture.policy.change(policyLoad());
    const [restored] = await fixture.content.reload(workspace);
    expect(restored?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual(stillSaved ? [] : [0]);
    expect(restored?.reviews.flatMap(({ pendingMcp }) => pendingMcp)).toEqual(stillSaved ? [] : ["review"]);
  } finally {
    fixture.content.close();
  }
});

it("requires fresh review for a different child folder at the same spelling after failed capture", async () => {
  const source = join(workspace, "packages");
  const child = join(source, "review");
  await localPackage(child);
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(source, "plugins", { workspace });
    await fixture.approve();
    await rename(child, join(workspace, "previous"));
    expect((await runHook(workspace)).results).toEqual([]);
    const replacement = await localPackage(child);
    await writeFile(replacement.manifest, "{");
    const [failed] = await fixture.content.reload(workspace);
    expect(failed?.candidates).toEqual([]);
    expect(await fixture.receiptCount()).toBe(1);
    await writeFile(replacement.manifest, replacement.manifestBytes);
    const [restored] = await fixture.content.reload(workspace);
    expect(restored?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual([0]);
    expect((await runHook(workspace)).results).toEqual([]);
  } finally {
    fixture.content.close();
  }
});

it("forgets a removed definition after successful capture", async () => {
  const { definition } = await localPackage(workspace);
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(workspace, "plugins");
    await fixture.approve();
    const bytes = await readFile(definition);
    await rm(definition);
    expect((await fixture.content.reload(workspace))[0]?.reviews).toEqual([]);
    expect(await fixture.receiptCount()).toBe(0);
    await writeFile(definition, bytes);
    expect((await fixture.content.reload(workspace))[0]?.reviews[0]?.pendingHooks).toEqual([0]);
  } finally {
    fixture.content.close();
  }
});

it.each([false, true])("warns about whole-package approval with an unknown field set to %s", async (warning) => {
  await localPackage(workspace, { warning, hook: 'console.log(String("benign"));' });
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(workspace, "plugins");
    const [row] = await fixture.content.reload(workspace);
    if (warning) expect(row?.warning).toContain("Ignoring unknown top-level field");
    expect(row?.warning).toContain("Approval covers the entire package");
  } finally {
    fixture.content.close();
  }
});

it("cancels the attended one-start retry during handshake", async () => {
  const item = candidate("fixture");
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  vi.spyOn(sandbox, "probeExtensionStart").mockReturnValue("no-backend");
  const gate = async (config: McpServerConfig) => {
    if (config.transport !== "stdio") throw new Error("Expected stdio");
    const key = mcpStdioStartKey(config.id);
    const identity = mcpStdioStartIdentity(config);
    if (!presentExtensionStartConsent({ key, identity, authority: takeExtensionStartGrant(key), spend: true })) {
      throw new ExtensionStartConsentRequiredError("no-backend", { key, identity });
    }
  };
  const controller = new AbortController();
  const entered = deferred<void>();
  const finish = deferred<void>();
  calls.connect.mockImplementationOnce(gate).mockImplementationOnce(async (config, signal) => {
    await gate(config);
    entered.resolve();
    await Promise.race([finish.promise, new Promise((_, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
  });
  const ask = vi.fn(async (starts: readonly PendingExtensionStart[]) =>
    new Map(starts.map(({ key }) => [key, "yes"] as const)));
  setExtensionStartAsker({ ask, notify: () => {} });
  await runtime.replace(item, reloadSignal);
  await runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  expect(manager.listServers()).toEqual([]);

  calls.disconnect.mockClear();
  const retry = settlePendingExtensionStarts({ sessionId: "fixture", attended: true, abortSignal: controller.signal });
  try {
    await entered.promise;
    controller.abort(new Error("Attended turn cancelled"));
    const state = await Promise.race([retry.then(() => "settled"), new Promise((resolve) => setTimeout(() => resolve("connecting"), 120))]);
    expect(state).toBe("settled");
  } finally {
    finish.resolve();
    await retry;
  }
  expect(calls.disconnect).toHaveBeenCalledOnce();
  expect(manager.listServers()).toEqual([]);
  expect(tools.getModelVisibleTools(workspace)).toEqual([]);
});
