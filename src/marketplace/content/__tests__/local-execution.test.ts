import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { AgentPluginMcpRuntime } from "../agent-plugin-mcp-runtime.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { boundBundledCredential, bundledCredentialDeclaration, bundledCredentialKey } from "../../../mcp/bundled-credential.js";
import * as startRefusal from "../../../mcp/isolation-start-refusal.js";
import type { McpServerConfig } from "../../../mcp/types.js";
import { type PendingExtensionStart, ExtensionStartConsentRequiredError, listPendingExtensionStarts, mcpStdioStartIdentity, mcpStdioStartKey, presentExtensionStartConsent,
  getTrustedWindowsRetry, setExtensionStartAsker, settlePendingExtensionStarts, takeExtensionStartGrant,
  TrustedWindowsDesktopRequiredError, trustedWindowsDesktopOwner } from "../../../permissions/extension-start-consent.js";
import * as sandbox from "../../../permissions/os-sandbox.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../../../permissions/sandbox-capability.js";
import type { LocalExecutionCandidate } from "../local-execution.js";
import { stageLocalGeneration } from "../local-generation.js";
import { LocalContent } from "../local-content.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { ToolExecutor } from "../../../tools/executor.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import { agentPluginComponentDigests } from "../../../plugins/contribution-approval-digest.js";
import { parseSourcePattern } from "../../net/source-url.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";
import { createLocalExecutionFixture, localPackage } from "./local-execution-fixture.js";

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
vi.mock("../../../mcp/mcp-client.js", async () => {
  const { createTestMcpClientClass } = await import("./local-execution-mcp-client.js");
  return {
    McpClient: createTestMcpClientClass(calls),
    scrubSecrets: (value: string) => value,
  };
});

const env = createLocalExecutionFixture(calls);
const generationRoot = () => env.generationRoot();
const reloadSignal = new AbortController().signal;
const PLUGIN_ROOT = '$' + '{PLUGIN_ROOT}';
const HOOK_DIGEST = "a".repeat(64);
const MCP_DIGEST = "b".repeat(64);

function candidate(hook: string, auth?: "api-key"): LocalExecutionCandidate {
  return {
    name: "local-fixture", path: env.workspace, version: "1.0.0",
    source: {
      sourceId: "source", scope: "project", source: "linked", workspace: env.workspace,
      project: { id: "physical-project", root: env.workspace },
      receiptScope: { child: "", physicalPath: env.workspace },
      isCurrent: (cwd) => env.scopeAllowed && cwd === env.workspace,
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
  const review = env.runtime.reviews("source")[0];
  if (!review) throw new Error("Expected pending local component review");
  return review;
}

const runHook = (cwd: string) => env.runHook(cwd);
const localReceiptFixture = () => env.localReceiptFixture();

it("runs sealed hooks, carries exact consent and leaves only a changed component pending", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"first"}));';
  await env.runtime.replace(candidate(original), reloadSignal);
  const first = currentReview();
  expect(first).toMatchObject({ pendingHooks: [0], pendingMcp: ["review"], scope: "project" });
  expect((await runHook(env.workspace)).results).toHaveLength(0);
  await env.runtime.approve(first.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect((await runHook(env.workspace)).results[0]?.reason).toBe("first");
  expect((await runHook(env.root)).results).toHaveLength(0);
  expect(env.tools.getModelVisibleTools(env.root)).toEqual([]);
  expect(env.tools.getModelVisibleTools(env.workspace)).toHaveLength(1);
  expect(calls.audit).toHaveBeenCalledWith("local_component_started", expect.objectContaining({
    component: "hook", scope: "project", source: "linked", reason: "component-approval",
  }));
  await env.runtime.replace(candidate(original), reloadSignal);
  expect(env.runtime.reviews("source")).toEqual([]);
  const revised = original.replace("first", "second");
  await env.runtime.replace(candidate(revised), reloadSignal);
  const pending = currentReview();
  expect(pending.pendingHooks).toEqual([0]);
  expect(pending.pendingMcp).toEqual([]);
  expect((await runHook(env.workspace)).results).toHaveLength(0);
  await expect(env.runtime.approve(first.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], env.workspace, reloadSignal)).rejects.toThrow(/expired/u);
  await env.runtime.approve(pending.previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], env.workspace, reloadSignal);
  expect((await runHook(env.workspace)).results[0]?.reason).toBe("second");
  env.scopeAllowed = false;
  expect((await runHook(env.workspace)).results).toHaveLength(0);
  expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([]);
});

it("drains old MCP calls and rejects stale calls and revoked workspace dispatch", async () => {
  const item = candidate("fixture");
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  const [tool] = env.tools.getModelVisibleTools(env.workspace);
  if (!tool) throw new Error("Expected project MCP tool");
  const entered = deferred<void>();
  const finish = deferred<{ output: string; isError: false }>();
  calls.call.mockImplementationOnce(async () => { entered.resolve(); return finish.promise; });
  const context = { cwd: env.workspace, extraAllowedDirectories: [], metadata: {} };
  const call = tool.execute({}, context);
  await entered.promise;
  await env.runtime.replace(candidate("changed hook definition"), reloadSignal);
  expect(await readdir(generationRoot())).toHaveLength(2);
  await expect(tool.execute({}, context)).rejects.toThrow(/retired|is not active/u);
  finish.resolve({ output: "previous", isError: false });
  await expect(call).resolves.toMatchObject({ output: "previous" });
  await vi.waitFor(async () => expect(await readdir(generationRoot())).toHaveLength(1));
  const [successor] = env.tools.getModelVisibleTools(env.workspace);
  if (!successor) throw new Error("Expected successor MCP tool");
  const revoked = env.runtime.withdraw("source");
  await expect(successor.execute({}, context)).rejects.toThrow(/unavailable/u);
  await revoked;
});

it("cancels an idle-boundary publication and removes its staged bytes", async () => {
  const stop = new AbortController();
  const entered = deferred<void>();
  const done = deferred<void>();
  const turn = env.activity.trackTurn(async () => { entered.resolve(); await done.promise; });
  await entered.promise;
  const replacing = env.runtime.replace(candidate("captured"), stop.signal);
  const cancelled = expect(replacing).rejects.toThrow("cancelled");
  try {
    await vi.waitFor(async () => expect(await readdir(generationRoot())).toHaveLength(1));
    stop.abort(new Error("cancelled"));
    await cancelled;
    expect(await readdir(generationRoot())).toEqual([]);
    expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([]);
  } finally { done.resolve(); await turn; }
});

it("cannot inject an installed package credential into a local connector", async () => {
  const item = candidate("fixture", "api-key");
  const server = item.content.components.mcpServers.review;
  if (!server) throw new Error("Expected credential declaration");
  const definition = agentPluginComponentDigests(item.content.components, item.content.files).mcpServers.review;
  if (!definition) throw new Error("Expected credential definition digest");
  const declaration = bundledCredentialDeclaration(server, definition);
  env.secrets.set(bundledCredentialKey({ kind: "agent-plugin", name: item.name }, "review"), boundBundledCredential(declaration, "installed-fixture-value"));
  await env.runtime.replace(item, reloadSignal);
  const review = currentReview();
  await expect(env.runtime.approve(review.previewId, [{ name: "review", digest: MCP_DIGEST }], env.root, reloadSignal)).rejects.toThrow(/expired/u);
  await env.runtime.approve(review.previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect(calls.connect).not.toHaveBeenCalled();
  expect(env.manager.listServers()).toEqual([]);
  expect((await env.manager.getConfigs())[0]?.bundled?.kind).toBe("local-agent-plugin");
  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await env.manager.setBundledApiKey(ref, "review", "local-fixture-value")).toMatchObject({ connected: true });
  expect(calls.connect.mock.calls[0]?.[0]).toMatchObject({ apiKey: "local-fixture-value" });
});

it("cancels a running local hook when its source is revoked", async () => {
  await env.runtime.replace(candidate('setTimeout(() => process.stdout.write("{}"), 1000);'), reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], env.workspace, reloadSignal);
  const running = runHook(env.workspace);
  try {
    await vi.waitFor(() => expect(calls.audit).toHaveBeenCalledWith("local_component_started", expect.objectContaining({ component: "hook" })));
  } finally {
    void env.runtime.withdraw("source");
  }
  const result = await running;
  expect(result.results[0]?.reason).toMatch(/cancelled/iu);
  expect((await runHook(env.workspace)).results).toHaveLength(0);
});

it("lists sealed files only for the selected component, including shared and whole-package roots", async () => {
  const files = Array.from({ length: 11 }, (_, i) => ({ path: `scripts/entry-${i}.cjs`, data: Buffer.from("fixture") }));
  const components = new Map<string, typeof files | null>();
  for (const [i, file] of files.entries()) components.set(`hook:${i}`, [file]);
  components.set("mcp:shared", files.slice(0, 1));
  components.set("mcp:dynamic", null);
  const generation = await stageLocalGeneration(files, components);
  try {
    const first = generation.componentFiles("hook:0");
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).toEqual([join(generation.componentDir("hook:0"), "scripts", "entry-0.cjs")]);
    expect(generation.componentFiles("mcp:shared")).toEqual(first);
    expect(generation.componentFiles("hook:1")).toEqual([join(generation.componentDir("hook:1"), "scripts", "entry-1.cjs")]);
    expect(generation.componentFiles("mcp:dynamic")).toEqual(files.map(file => join(generation.dir, file.path)));
    expect(() => generation.componentFiles("hook:unknown")).toThrow(/absent/u);
  } finally {
    await generation.discard(() => true);
  }
});

it("restages verified source bytes when the retained generation is invalid", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"original"}));';
  const item = candidate(original);
  delete item.content.components.mcpServers.review;
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }], env.workspace, reloadSignal);
  const owner = env.hooks.hooksOfType("pre")[0]?.owner;
  if (!owner?.localExecution) throw new Error("Expected an admitted hook generation");
  const prior = owner.localExecution;
  const staged = join(prior.componentDir("hook", "0"), "scripts", "check.cjs");
  const evidence = prior.componentLaunchEvidence("hook", "0");
  expect(evidence.componentFiles).toEqual([staged]);
  await chmod(staged, 0o600);
  await writeFile(staged, original.replace("original", "modified"));
  expect(prior.assertStart).toThrow("Local generation bytes changed");
  expect(evidence.assertPackageCurrent).toThrow("Local generation bytes changed");

  await env.runtime.replace(item, reloadSignal);

  const recovered = env.hooks.hooksOfType("pre")[0]?.owner;
  expect(recovered?.generationId).toBeDefined();
  expect(recovered?.generationId).not.toBe(owner.generationId);
  expect(prior.signal.aborted).toBe(true);
  expect(env.runtime.reviews("source")).toEqual([]);
  recovered?.localExecution?.assertStart();
});

it("names what is in the way of a package server on its settings row", async () => {
  const item = candidate("");
  // Only a program has a data folder; this stands for its refused start.
  const blocked = { name: ".vscode", folder: "D:\\data" };
  const named = vi.spyOn(startRefusal, "findNameInTheWay").mockReturnValue(blocked);
  calls.connect.mockRejectedValueOnce(new Error("Container path lies inside another live holder's writable root"));
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [
    { kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST },
  ], env.workspace, reloadSignal);
  named.mockRestore();
  expect(env.manager.listServers()).toEqual([expect.objectContaining({ status: "error", lastError: `mcp-name-in-the-way:${JSON.stringify(blocked)}` })]);
});

it("retains hook admission while retrying eligible disconnected MCP servers", async () => {
  const script = 'process.stdout.write(JSON.stringify({action:"allow", reason:"fixture"}));';
  const item = candidate(script);
  item.content.components.mcpServers.other = { transport: "http", url: "https://other.test/mcp", digest: "c".repeat(64) };
  item.content.mcpSubjects = { ...item.content.mcpSubjects, other: "mcp.json#other" };
  calls.connect.mockRejectedValueOnce(new Error("Fixture server unavailable"));
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [
    { kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST },
  ], env.workspace, reloadSignal);
  const owner = env.hooks.hooksOfType("pre")[0]?.owner;
  expect(owner).toBeDefined();
  expect(env.manager.listServers()).toEqual([expect.objectContaining({ status: "error", lastError: "mcp-package-start-failed:connection_failed" })]);

  const edited = candidate(script);
  edited.content.components.mcpServers.other = item.content.components.mcpServers.other;
  edited.content.mcpSubjects = item.content.mcpSubjects;
  edited.content.files = [...edited.content.files, { path: "prompts/review.md", data: Buffer.from("Updated text") }];
  await env.runtime.replace(edited, reloadSignal);

  expect(env.hooks.hooksOfType("pre")[0]?.owner).toBe(owner);
  expect(env.manager.listServers()).toHaveLength(1);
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
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect(calls.connect).toHaveBeenCalledOnce();
  // On Windows the start waits for the person, which is no failure.
  expect(env.manager.listServers()).toEqual(process.platform === "win32" ? [] : [
    expect.objectContaining({ status: "error", lastError: "mcp-package-start-failed:connection_failed" }),
  ]);
  expect(calls.audit).not.toHaveBeenCalledWith("local_component_started", expect.objectContaining({ component: "mcp" }));
});

it("publishes text edits automatically and swaps reviewed executables only on explicit reload", async () => {
  const plugin = join(env.workspace, ".agents", "plugins", "review");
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
  const skills = new SkillStore({ userDir: join(env.home, "skills") });
  const content = new LocalContent({
    activity: env.activity, skills, execution: env.runtime, policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    agents: new AgentProfileStore({ userDir: join(env.home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(env.home, "prompts") }),
    workspaceAllowed: (path) => path === env.workspace,
  });
  try {
    const linked = await content.add(join(env.workspace, ".agents", "plugins"), "plugins", { workspace: env.workspace, automatic: true });
    expect(linked.reviews).toEqual([]);
    expect(env.hooks.size()).toBe(0);
    const first = (await content.reload(env.workspace))[0]?.reviews[0];
    const firstHook = first?.components.hooks[0];
    if (!first || !firstHook) throw new Error("Expected initial hook review");
    const selector = skills.listCatalogSync(env.workspace)[0]?.name;
    if (!selector) throw new Error("Expected skills projection");
    expect((await skills.load(selector, env.workspace))?.body).toBe("First body");
    await content.approveExecution(first.previewId, [{ kind: "hook", index: 0, digest: firstHook.digest }], env.workspace);
    expect((await runHook(env.workspace)).results[0]?.reason).toBe("first");
    const admitted = await readdir(generationRoot());
    await saveSkill("Second body");
    await vi.waitFor(async () => expect((await skills.load(selector, env.workspace))?.body).toBe("Second body"), { timeout: 10_000 });
    expect((await content.reload(env.workspace))[0]?.reviews).toEqual([]);
    expect(await readdir(generationRoot())).toEqual(admitted);
    expect((await runHook(env.workspace)).results[0]?.reason).toBe("first");
    await saveHook("second");
    expect((await runHook(env.workspace)).results[0]?.reason).toBe("first");
    const second = (await content.reload(env.workspace))[0]?.reviews[0];
    const secondHook = second?.components.hooks[0];
    if (!second || !secondHook) throw new Error("Expected revised hook review");
    expect(second.pendingHooks).toEqual([0]);
    expect((await runHook(env.workspace)).results).toHaveLength(0);
    await expect(content.approveExecution(first.previewId, [{ kind: "hook", index: 0, digest: firstHook.digest }], env.workspace)).rejects.toThrow(/expired/u);
    expect((await skills.load(selector, env.workspace))?.body).toBe("Second body");
    await saveHook("third");
    await content.approveExecution(second.previewId, [{ kind: "hook", index: 0, digest: secondHook.digest }], env.workspace);
    expect((await runHook(env.workspace)).results[0]?.reason).toBe("second");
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
  await env.runtime.replace(independentCommands("first"), reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  await env.runtime.replace(independentCommands("changed"), reloadSignal);
  expect(currentReview().pendingHooks).toEqual([0]);
  expect(currentReview().pendingMcp).toEqual([]);
});

it.each(["cancel", "unlink"])("interrupts in-flight MCP preparation on %s", async (action) => {
  await env.runtime.replace(candidate("fixture"), reloadSignal);
  const controller = new AbortController();
  const entered = deferred<void>();
  const finish = deferred<void>();
  calls.connect.mockImplementationOnce(async (_config, signal) => {
    entered.resolve();
    await Promise.race([finish.promise, new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    })]);
  });
  const approving = env.runtime.approve(currentReview().previewId, [
    { kind: "hook", index: 0, digest: HOOK_DIGEST }, { name: "review", digest: MCP_DIGEST },
  ], env.workspace, controller.signal);
  const refused = approving.then(() => "published", () => "cancelled");
  try {
    await entered.promise;
    const revoked = action === "unlink" ? env.runtime.withdraw("source") : undefined;
    if (action === "cancel") controller.abort(new Error("cancelled"));
    const outcome = await Promise.race([refused, new Promise<string>((resolve) => setTimeout(() => resolve("still connecting"), 120))]);
    expect(outcome).toBe("cancelled");
    await revoked;
    expect(calls.disconnect).toHaveBeenCalledOnce();
    if (action === "cancel") {
      expect(env.runtime.approvedComponents("source")).toEqual([]);
      const staged = await readdir(generationRoot());
      await env.runtime.replace(candidate("fixture"), reloadSignal);
      expect(await readdir(generationRoot())).toEqual(staged);
      expect(env.runtime.reviews("source")).toEqual([]);
      expect(env.runtime.approvedComponents("source").map(({ kind }) => kind)).toEqual(["hook", "mcpServer"]);
    }
  } finally {
    finish.resolve();
    await refused;
  }
});

it("carries reviewed definitions across restart and drops receipts on revocation or definition change", async () => {
  const original = 'process.stdout.write(JSON.stringify({action:"allow", reason:"first"}));';
  const restart = async () => {
    await env.runtime.close();
    expect(await readdir(generationRoot())).toEqual([]);
    await env.manager.disconnectAll();
    env.hooks = new ScriptHookManager();
    env.startRuntime();
  };
  await env.runtime.replace(candidate(original), reloadSignal);
  await env.runtime.approve(currentReview().previewId, [
    { name: "review", digest: MCP_DIGEST }, { kind: "hook", index: 0, digest: HOOK_DIGEST },
  ], env.workspace, reloadSignal);
  await restart();
  await env.runtime.replace(candidate(original), reloadSignal);
  expect(env.runtime.reviews("source")).toEqual([]);
  expect((await runHook(env.workspace)).results[0]?.reason).toBe("first");
  const changed = candidate(original.replace("first", "second"));
  await env.runtime.reconcileReceipts(() => changed.content);
  await env.runtime.replace(changed, reloadSignal);
  expect(currentReview()).toMatchObject({ pendingHooks: [0], pendingMcp: [] });
  await restart();
  await env.runtime.replace(candidate(original), reloadSignal);
  expect(currentReview()).toMatchObject({ pendingHooks: [0], pendingMcp: [] });
  await env.runtime.reconcileReceipts(() => undefined);
  await env.runtime.withdraw("source");
  await restart();
  await env.runtime.replace(candidate(original), reloadSignal);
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
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  expect(env.manager.listServers()).toEqual([]);

  await settlePendingExtensionStarts({ sessionId: "fixture", attended: false });
  expect(ask).not.toHaveBeenCalled();
  await settlePendingExtensionStarts({ sessionId: "fixture", attended: true });

  expect(ask).toHaveBeenCalledOnce();
  expect(env.manager.listServers()).toHaveLength(1);
  await env.runtime.replace({ ...item, version: "1.0.1" }, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  await env.runtime.withdraw("source");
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
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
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
  await env.runtime.replace({ ...item, version: "1.0.1" }, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  await settlePendingExtensionStarts({ sessionId: "fixture", attended: true });
  expect(ask).not.toHaveBeenCalled();
  expect(calls.connect).toHaveBeenCalledTimes(2);

  const retry = trustedWindowsDesktopOwner.run({ sessionId: "fixture" },
    () => settlePendingExtensionStarts({ sessionId: "fixture", attended: true }));
  try {
    const serverId = await Promise.race([offered.promise, retry]);
    if (serverId === undefined) throw new Error("Local takeover did not reach approval");
    if (state === "stopped") await env.manager.killSwitch(serverId);
  } finally {
    answer.resolve();
    await retry;
  }
  expect(ask).not.toHaveBeenCalled();
  expect(calls.connect).toHaveBeenCalledTimes(3);
  expect(nativeStart).toHaveBeenCalledTimes(state === "stopped" ? 0 : 1);
  expect(env.manager.listServers()).toHaveLength(state === "stopped" ? 0 : 1);
});

it.runIf(process.platform === "win32")("passes the project identity and the exact local stdio seal to the Windows MCP client", async () => {
  const item = candidate("fixture");
  const project = { id: "physical-project", root: env.workspace };
  item.content.components.mcpServers.review = {
    transport: "stdio", command: "node", args: [`${PLUGIN_ROOT}/scripts/check.cjs`], cwd: PLUGIN_ROOT, digest: MCP_DIGEST,
  };
  await env.runtime.replace({ ...item, source: { ...item.source, project } }, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect(calls.windowsProjects).toHaveBeenLastCalledWith(project);
  const evidence = calls.windowsEvidence.mock.lastCall?.[0];
  const packageHash = agentPluginComponentDigests(item.content.components, item.content.files, true).mcpServers.review;
  expect(evidence).toMatchObject({ commandDefinition: "node", packageHash });
  const config = calls.connect.mock.lastCall?.[0];
  if (config?.transport !== "stdio" || !config.bundledPayloadRoot) throw new Error("Expected sealed stdio root");
  expect(evidence?.componentFiles).toEqual([join(config.bundledPayloadRoot, "scripts", "check.cjs")]);
  expect(evidence?.assertPackageCurrent).toBeTypeOf("function");
  evidence?.assertPackageCurrent();
  await env.runtime.withdraw("source");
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
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }, { name: "other", digest: "c".repeat(64) }], env.workspace, reloadSignal);
  const [other] = env.tools.getModelVisibleTools(env.workspace);
  expect(other).toBeDefined();
  calls.connect.mockClear();
  await writeFile(join(env.workspace, "check.cjs"), "Author edit");
  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await env.manager.setBundledApiKey(ref, "review", "local-value")).toMatchObject({ connected: true });
  expect(await env.manager.setBundledApiKey(ref, "review", "rotated-value")).toMatchObject({ connected: true });
  expect(calls.connect.mock.calls.map(([config]) => config.apiKey)).toEqual(["local-value", "rotated-value"]);
  for (const [config] of calls.connect.mock.calls) {
    if (config.transport !== "stdio") throw new Error("Expected sealed stdio");
    const entry = config.args?.[0];
    if (!entry || !config.bundledPayloadRoot) throw new Error("Expected sealed script and component root");
    expect(await readdir(config.bundledPayloadRoot)).toEqual(["scripts"]);
    expect(await readFile(entry, "utf8")).toBe(item.content.files[0]?.data.toString());
  }
  expect(env.tools.getModelVisibleTools(env.workspace)).toContain(other);
});

it("refreshes folder policy after reconnect preparation before publishing its MCP tools", async () => {
  const item = candidate("fixture", "api-key");
  const policy = policySource();
  const pattern = parseSourcePattern(`path:${env.workspace}*`);
  item.source.refreshPolicy = async () => {
    const update = await policy.check();
    if (update) {
      policy.apply(update);
      env.scopeAllowed = false;
    }
  };
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  calls.connect.mockImplementationOnce(async () => { policy.change(policyLoad({ block: [pattern] })); });

  const ref = { kind: "local-agent-plugin", name: item.name } as const;
  expect(await env.manager.setBundledApiKey(ref, "review", "local-fixture-value")).toMatchObject({ connected: false });
  expect(policy.load).toEqual(policyLoad({ block: [pattern] }));
  expect(calls.connect).toHaveBeenCalledOnce();
  expect(calls.disconnect).toHaveBeenCalledOnce();
  expect(env.manager.listServers()).toEqual([]);
  expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([]);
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
  { outcome: "collects the detached generation", detach: true },
  { outcome: "keeps the active generation", detach: false },
])("$outcome after a blocked reload review", async ({ detach }) => {
  const plugin = join(env.workspace, "review");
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
  const withdraw = vi.spyOn(env.runtime, "withdraw");
  try {
    const linked = await content.add(plugin, "plugins", { workspace: env.workspace });
    const reload = content.reload(env.workspace);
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
        expect(content.list(env.workspace)[0]?.reviews).toHaveLength(1);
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


it("requires fresh review for a different child folder at the same spelling after failed capture", async () => {
  const source = join(env.workspace, "packages");
  const child = join(source, "review");
  await localPackage(child);
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(source, "plugins", { workspace: env.workspace });
    await fixture.approve();
    await rename(child, join(env.workspace, "previous"));
    expect((await runHook(env.workspace)).results).toEqual([]);
    const replacement = await localPackage(child);
    await writeFile(replacement.manifest, "{");
    const [failed] = await fixture.content.reload(env.workspace);
    expect(failed?.candidates).toEqual([]);
    expect(await fixture.receiptCount()).toBe(1);
    await writeFile(replacement.manifest, replacement.manifestBytes);
    const [restored] = await fixture.content.reload(env.workspace);
    expect(restored?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual([0]);
    expect((await runHook(env.workspace)).results).toEqual([]);
  } finally {
    fixture.content.close();
  }
});

it("forgets a removed definition after successful capture", async () => {
  const { definition } = await localPackage(env.workspace);
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(env.workspace, "plugins");
    await fixture.approve();
    const bytes = await readFile(definition);
    await rm(definition);
    expect((await fixture.content.reload(env.workspace))[0]?.reviews).toEqual([]);
    expect(await fixture.receiptCount()).toBe(0);
    await writeFile(definition, bytes);
    expect((await fixture.content.reload(env.workspace))[0]?.reviews[0]?.pendingHooks).toEqual([0]);
  } finally {
    fixture.content.close();
  }
});

it.each([false, true])("warns about whole-package approval with an unknown field set to %s", async (warning) => {
  await localPackage(env.workspace, { warning, hook: 'console.log(String("benign"));' });
  const fixture = localReceiptFixture();
  try {
    await fixture.content.add(env.workspace, "plugins");
    const [row] = await fixture.content.reload(env.workspace);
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
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  expect(listPendingExtensionStarts()).toHaveLength(1);
  expect(env.manager.listServers()).toEqual([]);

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
  expect(env.manager.listServers()).toEqual([]);
  expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([]);
});

it("runs a linked package's MCP tool through the runner, and refuses it once its definition is replaced", async () => {
  const item = candidate("fixture");
  await env.runtime.replace(item, reloadSignal);
  await env.runtime.approve(currentReview().previewId, [{ name: "review", digest: MCP_DIGEST }], env.workspace, reloadSignal);
  const [tool] = env.tools.getModelVisibleTools(env.workspace);
  if (!tool) throw new Error("Expected project MCP tool");
  calls.call.mockResolvedValue({ output: "answered", isError: false });
  const permissions = new PermissionManager(join(env.root, "permissions.json"));
  permissions.setMode("allow");
  // The runner asks the extension lifecycle for a marked generation; a linked package is bound to its workspace instead.
  const executor = new ToolExecutor(env.tools, undefined, permissions);
  const call = async () => (await executor.executeAll([{ id: "call-1", name: tool.name, input: {} }],
    { sessionId: "session-1", permissionContext: { trustOrigin: "user-keyboard" }, executionCwd: env.workspace }))[0];
  expect(await call()).toMatchObject({ content: expect.stringContaining("answered") });
  await env.runtime.replace(candidate("changed hook definition"), reloadSignal);
  const find = vi.spyOn(env.tools, "findByName").mockReturnValue(tool);
  expect(await call()).toMatchObject({ is_error: true });
  expect(calls.call).toHaveBeenCalledOnce();
  find.mockRestore();
});
