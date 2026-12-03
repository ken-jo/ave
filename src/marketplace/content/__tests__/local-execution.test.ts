import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { boundBundledCredential, bundledCredentialDeclaration, bundledCredentialKey } from "../../../mcp/bundled-credential.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import type { McpServerConfig } from "../../../mcp/types.js";
import { type PendingExtensionStart, __resetExtensionStartsForTest, ExtensionStartConsentRequiredError, listPendingExtensionStarts, mcpStdioStartIdentity, mcpStdioStartKey, presentExtensionStartConsent,
  setExtensionStartAsker, settlePendingExtensionStarts, takeExtensionStartGrant } from "../../../permissions/extension-start-consent.js";
import * as sandbox from "../../../permissions/asrt-sandbox.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../../../permissions/sandbox-capability.js";
import { createDynamicTool } from "../../../tools/base.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { LocalExecution, type LocalExecutionCandidate } from "../local-execution.js";
import { LocalContent } from "../local-content.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import { agentPluginComponentDigests } from "../../../plugins/contribution-approval-digest.js";
import { parseSourcePattern } from "../../net/source-url.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";

const calls = vi.hoisted(() => ({
  call: vi.fn(async () => ({ output: "retained", isError: false })),
  connect: vi.fn<(config: McpServerConfig, signal?: AbortSignal) => Promise<void>>(async () => {}),
  disconnect: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("../../../lib/permission-log.js", async (original) => ({
  ...await original<typeof import("../../../lib/permission-log.js")>(),
  logPermissionEvent: calls.audit,
}));
vi.mock("../../../mcp/mcp-client.js", () => ({
  McpClient: class {
    constructor(private readonly config: McpServerConfig, _policy: unknown, private readonly registry: ToolRegistry) {}
    async connect(signal?: AbortSignal) {
      await calls.connect(this.config, signal);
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

beforeEach(async () => {
  vi.clearAllMocks();
  calls.connect.mockReset().mockResolvedValue(undefined);
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-local-execution-")));
  home = join(root, "profile");
  workspace = join(root, "project");
  vi.stubEnv("AVE_HOME", home);
  await mkdir(workspace);
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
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
      receiptScope: { child: "", physicalPath: workspace },
      isCurrent: (cwd) => scopeAllowed && cwd === workspace,
      refreshPolicy: async () => {},
    },
    content: {
      kind: "agent-plugin",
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
  runtime.close();
  await vi.waitFor(async () => {
    if (existsSync(generationRoot())) expect(await readdir(generationRoot())).toEqual([]);
  });
  await manager.disconnectAll();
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
  await runtime.replace(item, reloadSignal);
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
    await saveSkill("Second body");
    await saveHook("second");
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("Second body"));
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
  const approving = runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], workspace, controller.signal);
  const refused = approving.then(() => "published", () => "cancelled");
  try {
    await entered.promise;
    const revoked = action === "unlink" ? runtime.withdraw("source") : undefined;
    if (action === "cancel") controller.abort(new Error("cancelled"));
    const outcome = await Promise.race([refused, new Promise<string>((resolve) => setTimeout(() => resolve("still connecting"), 120))]);
    expect(outcome).toBe("cancelled");
    await revoked;
    expect(calls.disconnect).toHaveBeenCalledOnce();
  } finally {
    finish.resolve();
    await refused;
  }
});

it("carries reviewed definitions across restart and drops receipts on revocation or definition change", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"first"}));';
  const restart = async () => {
    runtime.close();
    await vi.waitFor(async () => expect(await readdir(generationRoot())).toEqual([]));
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
  await runtime.replace(candidate(original.replace("first", "second")), reloadSignal);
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
  await runtime.replace(item, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  await runtime.withdraw("source");
  expect(listPendingExtensionStarts()).toEqual([]);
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

it.each([
  "managed revocation", "managed block at restore", "unlink", "definition removal", "failed capture", "warning", "fallback only",
  "workspace withdrawal", "discovered profile",
])("reconciles local component review after %s", async (variant) => {
  const source = join(workspace, ".agents", "plugins");
  const plugin = join(source, "review");
  const files = join(plugin, "ai.agent-connector.ave");
  await mkdir(files, { recursive: true });
  await mkdir(join(plugin, "server"));
  await writeFile(join(plugin, "plugin.json"), JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA_URL, name: "review", version: "1.0.0",
    ...(variant === "warning" ? { extraFixtureField: true } : {}),
  }));
  await writeFile(join(files, "hooks.json"), JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/check.cjs"] }] }] },
  }));
  await writeFile(join(plugin, "server", "check.cjs"), variant === "warning" || variant === "fallback only"
    ? 'console.log(String("benign"));'
    : 'process.stdout.write(JSON.stringify({action:"allow", reason:"original"}));');
  const policy = policySource();
  let captureInterrupted = false;
  let workspaceAllowed = true;
  const discovered = variant === "discovered profile";
  const startContent = () => new LocalContent({
    activity, execution: runtime, policy,
    skills: new SkillStore({ userDir: join(home, "skills") }),
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    checkFiles: async () => { if (captureInterrupted) throw new Error("Capture interrupted"); },
    onPublished: () => {}, workspaceAllowed: (path) => workspaceAllowed && path === workspace,
  });
  let content = startContent();
  try {
    const linked = await content.add(source, "plugins", discovered ? { automatic: true } : { workspace });
    const [row] = await content.reload(workspace);
    const review = row?.reviews[0];
    const hook = review?.components.hooks[0];
    if (!hook || !review) throw new Error("Expected a pending hook review");
    if (variant === "warning" || variant === "fallback only") {
      if (variant === "warning") expect(row.warning).toContain("Ignoring unknown top-level field");
      expect(row.warning).toContain("Approval covers the entire package");
      return;
    }
    await content.approveExecution(review.previewId, [{ kind: "hook", index: 0, digest: hook.digest }], workspace);
    content.close();
    await vi.waitFor(async () => expect(await readdir(generationRoot())).toEqual([]));
    await manager.disconnectAll();
    hooks = new ScriptHookManager();
    startRuntime();
    content = startContent();
    if (variant === "managed block at restore") policy.change(policyLoad({ allowLocalSources: false }));
    await content.restore(discovered ? join(workspace, ".agents") : undefined);
    if (variant === "unlink") {
      expect(await content.detach(linked.id)).toEqual([]);
      await content.add(source, "plugins", { workspace });
    } else if (variant === "definition removal") {
      const definition = join(files, "hooks.json");
      const bytes = await readFile(definition);
      await rm(definition);
      expect((await content.reload(workspace))[0]?.reviews).toEqual([]);
      await writeFile(definition, bytes);
    } else if (variant === "failed capture") {
      captureInterrupted = true;
      expect((await content.reload(workspace))[0]?.warning).toBe("Capture interrupted");
      captureInterrupted = false;
    } else if (variant === "workspace withdrawal") {
      workspaceAllowed = false;
      expect((await content.reload(workspace))[0]?.warning).toMatch(/workspace admission/iu);
      workspaceAllowed = true;
    } else if (!discovered) {
      policy.change(policyLoad({ allowLocalSources: false }));
      const [blocked] = await content.reload(workspace);
      expect(blocked?.warning).toMatch(/policy/iu);
      expect(blocked?.reviews).toEqual([]);
      policy.change(policyLoad());
    }
    const [opened] = await content.reload(workspace);
    if (variant === "failed capture" || discovered) expect(opened?.reviews).toEqual([]);
    else expect(opened?.reviews[0]?.pendingHooks).toEqual([0]);
  } finally {
    content.close();
  }
});

const receiptCases = (["parent", "child"] as const).flatMap((receipt) =>
  (["success", "failed", "not attempted"] as const).flatMap((capture) =>
    (["admitted", "parent withdrawn", "child withdrawn", "unlinked"] as const).map((admission) =>
      ({ receipt, capture, admission }))));

it.each(receiptCases)("reconciles a $receipt receipt after $capture capture with $admission policy", async ({ receipt, capture, admission }) => {
  const source = join(workspace, "packages");
  const child = join(source, "review");
  const plugin = receipt === "parent" ? source : child;
  const files = join(plugin, "ai.agent-connector.ave");
  const manifest = join(plugin, "plugin.json");
  const manifestBytes = JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "review", version: "1.0.0" });
  await mkdir(child, { recursive: true });
  await mkdir(files, { recursive: true });
  await mkdir(join(plugin, "server"));
  await writeFile(manifest, manifestBytes);
  await writeFile(join(files, "hooks.json"), JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/check.cjs"] }] }] },
  }));
  await writeFile(join(plugin, "server", "check.cjs"), 'process.stdout.write(JSON.stringify({action:"allow", reason:"verified"}));');
  const policy = policySource();
  const checkFiles = vi.fn(async () => {});
  const receiptFile = join(home, "agent-plugin-trust", "hooks", "local-approvals.json");
  const savedReceipts = async () => JSON.parse(await readFile(receiptFile, "utf8")).approvals;
  const startContent = () => new LocalContent({
    activity, execution: runtime, policy,
    skills: new SkillStore({ userDir: join(home, "skills") }),
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    checkFiles, onPublished: () => {}, workspaceAllowed: (path) => path === workspace,
  });
  let content = startContent();
  const restart = async () => {
    content.close();
    await vi.waitFor(async () => expect(await readdir(generationRoot())).toEqual([]));
    await manager.disconnectAll();
    hooks = new ScriptHookManager();
    startRuntime();
    content = startContent();
    await content.restore();
  };
  try {
    const linked = await content.add(source, "plugins", { workspace });
    const [row] = await content.reload(workspace);
    const review = row?.reviews[0];
    const hook = review?.components.hooks[0];
    if (!hook || !review) throw new Error("Expected a pending hook review");
    await content.approveExecution(review.previewId, [{ kind: "hook", index: 0, digest: hook.digest }], workspace);
    expect(await savedReceipts()).toHaveLength(1);

    if (capture !== "not attempted") {
      if (capture === "failed") await writeFile(manifest, "{");
      await restart();
      expect(content.list(workspace)[0]?.candidates).toEqual(capture === "success" ? ["review"] : []);
      expect((await runHook(workspace)).results).toEqual([]);
    }

    if (admission === "unlinked") {
      await content.detach(linked.id);
    } else {
      const blocked = admission === "parent withdrawn" ? source : child;
      if (admission !== "admitted") policy.change(policyLoad({ block: [parseSourcePattern(`path:${blocked}*`)] }));
      checkFiles.mockClear();
      // Observe policy without recapturing the registered source.
      const missing = join(blocked, "missing");
      await expect(content.add(missing, "plugins")).rejects.toThrow(admission === "admitted" ? /does not exist/iu : /managed policy/iu);
      expect(checkFiles).not.toHaveBeenCalled();
      policy.change(policyLoad());
    }
    const retained = admission === "admitted" || (admission === "child withdrawn" && receipt === "parent");
    expect(await savedReceipts()).toHaveLength(retained ? 1 : 0);
    if (capture === "failed") {
      if (admission !== "unlinked") {
        const [failed] = await content.reload(workspace);
        expect(failed?.candidates).toEqual([]);
        expect((await runHook(workspace)).results).toEqual([]);
      }
      await writeFile(manifest, manifestBytes);
    }
    if (admission === "unlinked") await content.add(source, "plugins", { workspace });
    const [reloaded] = await content.reload(workspace);
    expect(reloaded?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual(retained ? [] : [0]);
    expect((await runHook(workspace)).results.map(({ reason }) => reason)).toEqual(retained ? ["verified"] : []);
  } finally {
    content.close();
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
