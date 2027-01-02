import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBuiltinTools, registerRequestPluginMetaTool, registerToolSearchMetaTool } from "../tools.js";
import { bootstrapCoreServices } from "../services.js";
import { SubAgentRunner, exactToolScope } from "../../engine/subagent-runner.js";
import { makeChildMetadataStore, makeSubagentLoopDeps, patchLoopProvider } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { workBoardOriginSessionId } from "../../shared/work-board-types.js";
import { makeBasicConversationLoopDeps, said, toolRound } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { compactBuiltinHelp } from "../../tools/compact-builtin-help.js";
import { rebuildToolSchemas } from "../../engine/turn/tool-scope.js";
import { handleToolSearch } from "../../engine/turn/on-demand-tools.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { isUnattendedReadTool } from "../../tools/base.js";
import { lintToolInputSchema } from "../../plugins/tool-schema-lint.js";
import { tmpdir } from "node:os";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { BUILTIN_APPROVAL_ACTIONS } from "../../ui/renderer/components/permissions/builtin-approval-action.js";
import { matchCatalog } from "../../shared/catalog-match.js";
import { toolInputErrors } from "../../tools/input-schema.js";
import { isRecord } from "../../shared/is-record.js";
import { BROWSER_CODE_METHODS } from "../../shared/browser-tools.js";
import { approvalAction } from "../../ui/renderer/components/permissions/approval-action.js";
import type { ApprovalRequest } from "../../ui/renderer/types.js";
import { getLocale, setLocale, t } from "../../i18n/runtime.js";

const originalLocale = getLocale();
afterEach(() => { setLocale(originalLocale); });

vi.mock("../../core/model-catalog/bundled.js", () => ({ installBootModelCatalog: vi.fn(async () => {}) }));
vi.mock("../../main/python-runtime.js", () => ({ PythonRuntimeBootstrapper: class {} }));
vi.mock("../../main/bash-ast-validator.js", () => ({ BashAstValidator: class {} }));
vi.mock("../../main/app-shutdown.js", () => ({ registerShutdownHook: vi.fn() }));
vi.mock("../../lib/log-file-sink.js", () => ({
  LOG_RETENTION_DAYS: 7, LOG_MAX_BYTES: 1000, reprunePersistedRetention: vi.fn(),
}));
vi.mock("../../data/settings-store.js", () => ({ SettingsService: class {
  get(key: string) { return key === "appearance" ? { language: "en" } : {}; }
  async migrateSecrets() {}
  async deleteRetiredLlmVendorApiKeys() {}
  assertRead() {}
} }));
vi.mock("../../memory/memory-manager.js", () => ({ MemoryManager: class {
  sessions = { verifyOrRebuildSearchIndex: async () => {}, closeSearchIndex() {} };
  load() {}
  startPersistentContextWatcher() {}
  stopPersistentContextWatcher() {}
  getDir() { return tmpdir(); }
} }));
vi.mock("../../memory/memory-usage-log.js", () => ({ MemoryUsageLog: class {} }));
vi.mock("../../memory/memory-save-notices.js", () => ({ MemorySaveNotices: class { setSink() {} } }));
vi.mock("../../memory/memory-capture-service.js", () => ({ MemoryCaptureService: class {} }));

async function registeredBuiltins() {
  // Run the actual registration paths; only infrastructure with disk/process side effects is replaced.
  const { toolRegistry: registry, settingsService } = await bootstrapCoreServices(null, {
    userDataPath: tmpdir(), systemLocale: "en", isPackaged: false, followProxySetting: async (_source: unknown) => undefined,
  } as unknown as Parameters<typeof bootstrapCoreServices>[1]);
  const available = {};
  const noWindow = { liveOriginSessionId: () => undefined, windowIdForHostedSession: () => null };
  registerBuiltinTools(registry, settingsService, {
    networkFetch: unusedNetworkFetch, singleHopNetworkFetch: unusedNetworkFetch,
    getAskUserQuestionGate: () => undefined, getSubAgentRunner: () => undefined, emitAgentSpawn: vi.fn(),
    routinesStore: available, routineScheduleDeps: available, sessionTasksStore: available, sessionGoalStore: available,
    workflowTemplateStore: available,
    agentProfileStore: available, terminalRead: noWindow, terminalRun: noWindow, browser: noWindow,
    getAgentSendRuntime: () => undefined, skillStore: available, emitSkillLoad: vi.fn(),
    skillOverlay: available, skillApprovalsStore: available, approvalGate: available,
    getMcpResourceAccess: () => undefined,
  } as unknown as Parameters<typeof registerBuiltinTools>[2]);
  registerRequestPluginMetaTool(registry);
  registerToolSearchMetaTool(registry);
  return registry;
}

function request(toolName: string, args: Record<string, unknown> = {}): ApprovalRequest {
  return { id: "action", category: "tool", kind: "tool", toolName, source: "builtin", toolCategory: "write", args,
    reason: "Explicit approval", createdAt: 0, requireExplicit: true, allowedChoices: ["allow-once", "deny-once"] };
}

describe("builtin tool schemas", () => {
  // Some providers refuse the whole request over one malformed schema, even when that tool is never used.
  it("pass the lint that plugin tools must pass", async () => {
    const tools = (await registeredBuiltins()).listAll();
    expect(tools.length).toBeGreaterThan(40);
    expect(tools.flatMap(tool => lintToolInputSchema(tool.toJsonSchema()).map(violation => `${tool.name} ${violation.pointer} ${violation.rule}`))).toEqual([]);
  });
});

describe("builtin approval action coverage", () => {
  it.each(["en", "ko"] as const)("summarizes every tool registered by core and workflow boot in %s", async (locale) => {
    const tools = (await registeredBuiltins()).listAll().filter(tool => tool.source === "builtin");
    setLocale(locale);
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["extract_archive", "memory_delete", "browser_execute", "skill_load", "terminal_run", "workflow_template_propose"]));
    expect(tools.filter(tool => !Object.hasOwn(BUILTIN_APPROVAL_ACTIONS, tool.name)).map(tool => tool.name)).toEqual([]);
    const missing = tools.flatMap(tool => {
      const action = approvalAction(request(tool.name), t);
      return action.title === t("toolApprovalDialog.toolApprovalTitle") || !action.primary?.trim() ? [tool.name] : [];
    });
    expect(missing).toEqual([]);
    for (const tool of tools) {
      if (!Object.hasOwn(BUILTIN_APPROVAL_ACTIONS, tool.name)) continue;
      const descriptor = BUILTIN_APPROVAL_ACTIONS[tool.name as keyof typeof BUILTIN_APPROVAL_ACTIONS];
      const schema = tool.toJsonSchema();
      const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
      const fields = descriptor.fields.filter(field => Object.hasOwn(properties, field));
      expect(fields.length > 0 || Object.keys(properties).length === 0, tool.name).toBe(true);
      if (fields.length === 0) continue;
      const subject = `subject-${tool.name}`;
      const value = descriptor.kind === "patch" ? `*** Begin Patch\n*** Add File: ${subject}\n+text\n*** End Patch`
        : descriptor.kind === "questions" ? [{ question: subject }] : subject;
      const action = approvalAction(request(tool.name, { [fields[0] ?? ""]: value }), t);
      expect(action.primary, tool.name).toContain(subject);
    }
  });

  // The Anthropic API refuses the whole request, not only the tool, when one input schema breaks this.
  it("registers no tool whose input schema the Anthropic API refuses", async () => {
    const tools = (await registeredBuiltins()).listAll().filter(tool => tool.source === "builtin");
    expect(tools.length).toBeGreaterThan(40);
    const refused = tools.filter(tool => {
      const schema = tool.toJsonSchema();
      return !isRecord(schema) || schema.type !== "object" || ["oneOf", "allOf", "anyOf"].some(keyword => Object.hasOwn(schema, keyword));
    });
    expect(refused.map(tool => tool.name)).toEqual([]);
  });

  it.each(["en", "ko"] as const)("keeps a card for every browser action browser_execute can call in %s", (locale) => {
    setLocale(locale);
    for (const name of Object.values(BROWSER_CODE_METHODS)) {
      expect(Object.hasOwn(BUILTIN_APPROVAL_ACTIONS, name), name).toBe(true);
      const action = approvalAction(request(name), t);
      expect(action.title, name).not.toBe(t("toolApprovalDialog.toolApprovalTitle"));
      expect(action.primary?.trim(), name).toBeTruthy();
    }
  });

  it.each([
    ["extract_archive", { archivePath: "/workspace/source.tar", destinationPath: "/workspace/unpacked" }, ["/workspace/source.tar", "/workspace/unpacked"]],
    ["memory_delete", { id: "memory-42" }, ["memory-42"]],
    ["browser_navigate", { tabId: "browser:2", url: "https://destination.example/path" }, ["https://destination.example/path"]],
  ] as const)("describes the actual subject of %s", (name, args, subjects) => {
    const action = approvalAction(request(name, args), t);
    expect(action.title).not.toBe(t("toolApprovalDialog.toolApprovalTitle"));
    for (const subject of subjects) expect(action.primary).toContain(subject);
  });

  it.each(["future_builtin", "__proto__", "constructor"])("never routes builtin %s through the external execution fallback", (name) => {
    const action = approvalAction(request(name, { path: "/workspace/report.md" }), t);
    expect(action.title).not.toBe(t("toolApprovalDialog.toolApprovalTitle"));
    expect(action.primary?.trim()).toBeTruthy();
  });

  it("describes an existing agent's resumption", () => {
    const action = approvalAction(request("agent_spawn", { resumeId: "child-42" }), t);
    expect(action.title).toBe(t("toolApprovalDialog.resumeActionTitle"));
    expect(action.primary).toContain("child-42");
  });

  it.each(["mcp", "plugin"] as const)("retains the generic execution fallback for unattributed %s tools", (source) => {
    const action = approvalAction({ ...request("external_action"), source }, t);
    expect(action.title).toBe(t("toolApprovalDialog.toolApprovalTitle"));
    expect(action.primary).toBeNull();
  });
});

it("exposes exactly the scheduled read-only stage tools from the boot registry", async () => {
  const registry = await registeredBuiltins();
  const requests: string[][] = [];
  const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider({
    vendor: "openai",
    async *streamTurn({ tools }) {
      requests.push((tools ?? []).map(tool => tool.name).sort());
      yield { type: "text_delta", text: "Finished" };
      yield { type: "message_complete", stopReason: "end_turn" };
    },
  });
  try {
    const runner = new SubAgentRunner({
      parentDeps: makeSubagentLoopDeps(registry), toolRegistry: registry,
      subAgentMemoryManager: {
        ...makePromptMemorySource(),
        sessions: { saveSession: async () => {}, ...makeChildMetadataStore() },
      } as unknown as ConstructorParameters<typeof SubAgentRunner>[0]["subAgentMemoryManager"],
    });
    const result = await runner.spawn({
      title: "Scheduled stage", instructions: "Read the input", originSessionId: workBoardOriginSessionId(1),
      toolScope: exactToolScope(registry.listAll().filter(isUnattendedReadTool).map(tool => tool.name)),
      unattendedStage: { runKey: "scheduled", stageId: "gather" },
    });
    expect(result.ok).toBe(true);
    expect(requests).toEqual([[
      "agent_list", "bash_output", "glob_files", "grep_files", "list_files", "memory_read", "memory_search",
      "read_document", "read_file", "read_tool_result_chunk", "render_html",
      "skill_list", "skill_load", "skill_read", "terminal_read", "tool_search", "view_image",
    ]]);
  } finally {
    hasProviderSpy.mockRestore();
    refreshProviderSpy.mockRestore();
  }
});

describe("concise tool help", () => {
  it.each(["en", "ko"] as const)("preserves inputs and order without changing the registered %s definitions", async (locale) => {
    const registry = await registeredBuiltins();
    setLocale(locale);
    const scope = {
      sessionId: "session", activePluginIds: new Set<string>(), includeBuiltins: true, includeMcp: true, includeEgress: true,
      deferral: false, holdBuiltins: true,
    };
    const original = rebuildToolSchemas(registry, scope);
    const before = JSON.stringify(original);
    const concise = rebuildToolSchemas(registry, { ...scope, compactTools: true });
    const constraints = (value: unknown) => JSON.stringify(value, (key, v) => key === "description" ? undefined : v);
    expect(constraints(concise)).toBe(constraints(original));
    expect(JSON.stringify(concise).length).toBeLessThan(before.length);
    expect(JSON.stringify(rebuildToolSchemas(registry, scope))).toBe(before);
    for (const [i, entry] of original.entries()) {
      const help = compactBuiltinHelp(entry.name);
      if (!help) {
        expect(concise[i]).toEqual(entry);
        continue;
      }
      expect(concise[i]?.description).toBe(help.description);
      for (const [field, text] of Object.entries(help.fields ?? {})) {
        expect(entry.inputSchema.properties[field], `${entry.name}.${field}`).toHaveProperty("description");
        expect(concise[i]?.inputSchema.properties[field]).toHaveProperty("description", text);
      }
    }
  });

  it.each([true, false])("pins the initial tool help across calls and retained turns (compact %s)", async (compact) => {
    const registry = await registeredBuiltins();
    const { ConversationLoop } = await import("../../engine/conversation-loop.js");
    const requests: string[] = [];
    const rounds = [toolRound("look", "tool_search", { query: "memory_read" }), said("done"), said("done")];
    patchLoopProvider({ vendor: "openai", async *streamTurn({ tools }) {
      requests.push(JSON.stringify(tools));
      yield* rounds.shift() ?? [];
    } });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry: registry }));
    for (const input of ["look", "continue"]) {
      await loop.runTurn(input, {}, undefined, {
        inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority(),
        ...(compact === (input === "look") ? { compactTools: true as const } : {}),
      });
    }
    expect(requests).toHaveLength(3);
    expect(requests[0]).toBe(requests[1]);
    expect(requests[0]).toBe(requests[2]);
    const grep = compact ? compactBuiltinHelp("grep_files") : registry.findByName("grep_files");
    expect(grep).toBeDefined();
    expect(requests[0]).toContain(JSON.stringify(grep?.description));
    expect(loop.resolveToolScope("", undefined, "other")).not.toHaveProperty("compactTools");
  });
});

describe("builtins on demand", () => {
  const HELD = [
    "agent_guide", "agent_interrupt", "agent_list", "agent_status", "bash_kill", "browser_execute", "browser_search", "extract_archive", "mcp_resource_list",
    "mcp_resource_read", "memory_delete", "memory_read", "multi_edit", "open_document", "plugin_studio_draft", "plugin_studio_read", "plugin_studio_validate",
    ...(process.platform === "win32" ? [] : ["powershell"]), "render_html", "request_plugin", "routine_schedule",
    "session_goal", "skill_list", "terminal_read", "workflow_template_propose",
  ];

  it("holds back exactly the rare tools, each with a line and search words in both languages", async () => {
    const held = (await registeredBuiltins()).listAll().filter((tool) => tool.onDemand !== undefined);
    expect(held.map((tool) => tool.name).sort()).toEqual(HELD);
    for (const { name, onDemand } of held) {
      expect(onDemand?.when, name).not.toMatch(/^be_|^$/);
      expect(onDemand?.searchWords, name).toMatch(/[a-z]{3}/);
      expect(onDemand?.searchWords, name).toMatch(/[가-힣]{2}/);
    }
  });

  it.runIf(process.platform === "win32")("offers a usable PowerShell schema before discovery on Windows", async () => {
    const registry = await registeredBuiltins();
    const first = registry.getToolSchemasForScope({ activePluginIds: [], sessionId: "chat", includeBuiltins: true, includeMcp: true, includeEgress: true, holdBuiltins: true });
    const shell = first.find(({ name }) => name === "powershell");
    expect(shell).toBeDefined();
    expect(toolInputErrors(shell?.input_schema, { command: "Get-Date" }, { fillDefaults: true })).toEqual([]);
    expect(toolInputErrors(shell?.input_schema, {}, { fillDefaults: true })).not.toEqual([]);
  });

  it("keeps follow-up tools discoverable in chat and available directly in a fixed list", async () => {
    const registry = await registeredBuiltins();
    const scope = { activePluginIds: [], sessionId: "chat", includeBuiltins: true, includeMcp: true, includeEgress: true, holdBuiltins: true };
    const first = registry.getToolSchemasForScope(scope);
    // The conversation loop also removes view_image on text-only routes.
    expect(registry.findByName("view_image")?.requiresImageInput).toBe(true);
    expect(first.map(({ name }) => name).sort()).toEqual([
      "agent_spawn", "apply_patch", "ask_user_question", "bash", "bash_output", "call_tool", "copy_path", "delete_file",
      "edit_file", "glob_files", "grep_files", "list_files", "memory_search", "memory_write", "move_file",
      ...(process.platform === "win32" ? ["powershell"] : []), "read_document", "read_file", "read_tool_result_chunk",
      "session_tasks", "skill_load", "skill_read", "tool_search", "view_image", "web_fetch", "web_search", "write_file",
    ]);
    expect(first.find(({ name }) => name === "bash_output")?.description).toContain("bash_kill");
    expect(first.find(({ name }) => name === "memory_search")?.description).toContain("memory_read");
    const moved = ["bash_kill", "memory_read", "multi_edit", "request_plugin", "routine_schedule", "skill_list"];
    const offered = registry.getToolCatalogForScope(scope);
    for (const name of moved) expect(offered.some((entry) => entry.name === name), name).toBe(true);
    for (const explicit of [{ holdBuiltins: false }, { loadedToolNames: new Set(moved) }]) {
      const names = registry.getToolSchemasForScope({ ...scope, ...explicit }).map((entry) => entry.name);
      expect(names).toEqual(expect.arrayContaining(moved));
    }
  });

  it.each(["en", "ko"] as const)("ranks loaded and held-back tools together in %s with either level of help", async (locale) => {
    const registry = await registeredBuiltins();
    setLocale(locale);
    const scope = {
      sessionId: "chat", activePluginIds: new Set<string>(), includeBuiltins: true, includeMcp: true, includeEgress: true,
      deferral: false, holdBuiltins: true,
    };
    const heldBack = registry.getToolCatalogForScope(scope);
    for (const compactTools of [undefined, true] as const) {
      const loaded = rebuildToolSchemas(registry, { ...scope, compactTools })
        .filter(({ name }) => !registry.findByName(name)?.requiresImageInput);
      const offered = { loaded, heldBack, skills: [], definition: (name: string) => registry.getHeldBackDefinition(name, scope) };
      const ask = (query: string) => handleToolSearch([{ id: "lookup", name: "tool_search", input: { query } }], offered, 0);
      for (const { name } of heldBack) expect(ask(name).lookedUpToolNames, name).toEqual([name]);
      for (const { name } of loaded) {
        if (name === "tool_search" || name === "call_tool") continue;
        expect(ask(name).results[0]?.content, name).toEqual(t("be_toolSearch.alreadyLoaded", { name }));
      }
      for (const query of ["calculator arithmetic exact decimal computation tool", "calculator arithmetic exact decimal computation",
        "calculator arithmetic decimal computation", "astronomy tool", "도구 천문학"]) {
        expect(ask(query).results[0]?.content, query).toEqual(t("be_toolSearch.noMatchFound", { query }));
      }
      expect(ask("find a large tool result").results[0]?.content).toEqual(t("be_toolSearch.alreadyLoaded", { name: "read_tool_result_chunk" }));
      for (const [words, name] of [
        ["edit several places together", "multi_edit"], ["draw a chart", "render_html"],
        ["압축파일 풀어줘", "extract_archive"], ["저장한 기억의 원문", "memory_read"],
      ] as const) expect(ask(words).lookedUpToolNames, words).toEqual([name]);
    }
  });

  it("finds every one by its exact name, and by a person's words in both languages", async () => {
    const catalog = (await registeredBuiltins()).listAll().flatMap(({ name, onDemand }) => onDemand ? [{ name, description: onDemand.when, searchWords: onDemand.searchWords }] : []);
    for (const name of HELD) expect(matchCatalog(name, catalog).map((entry) => entry.name)).toEqual([name]);
    for (const [words, name] of [
      ["차트로 그려서 보여줘", "render_html"], ["draw a chart", "render_html"], ["압축파일 풀어줘", "extract_archive"], ["unpacking an archive", "extract_archive"],
      ["그 얘기는 잊어줘", "memory_delete"], ["reusable process", "workflow_template_propose"], ["확장 하나 만들어줘", "plugin_studio_draft"],
    ] as const) expect(matchCatalog(words, catalog)[0]?.name, words).toBe(name);
    for (const [words, name] of [
      ["맡겨둔 작업 어디까지 됐어?", "agent_status"], ["Unzip the download and look inside", "extract_archive"],
      ["표로 정리해서 문서로", "open_document"], ["차트로 보여줘", "render_html"],
      ["매일 아침 9시에 메일 온 거 정리해서 알려줘", "routine_schedule"], ["draft a reusable workflow", "workflow_template_propose"],
      ["금요일마다 알려 줘", "routine_schedule"], ["stop the background process", "bash_kill"], ["저장한 기억의 원문", "memory_read"],
      ["edit several places together", "multi_edit"], ["켜 둔 플러그인 선택", "request_plugin"], ["available skills", "skill_list"],
    ] as const) expect(matchCatalog(words, catalog).map((entry) => entry.name), words).toContain(name);
  });

  it("can check the arguments of every one, and lets a field with a default be left out", async () => {
    const registry = await registeredBuiltins();
    for (const name of HELD) expect(() => toolInputErrors(registry.findByName(name)?.toJsonSchema(), {}, { fillDefaults: true }), name).not.toThrow();
    if (process.platform !== "win32") {
      const input = { command: "Get-Date" };
      expect(toolInputErrors(registry.findByName("powershell")?.toJsonSchema(), input, { fillDefaults: true })).toEqual([]);
      expect(input).toEqual({ command: "Get-Date" });
    }
  });

  // Stubbed services end most calls early; what a tool says up to there must be the same on both ways.
  it("answers odd arguments through call_tool as a direct call does, once the definition was looked up", async () => {
    const registry = await registeredBuiltins();
    const { ConversationLoop } = await import("../../engine/conversation-loop.js");
    const answers = async (name: string, inputs: Record<string, unknown>[], through: boolean) => {
      const rounds = [toolRound("look", "tool_search", { query: name }),
        ...inputs.map((input, index) => through ? toolRound(`odd-${index}`, "call_tool", { name, arguments: input }) : toolRound(`odd-${index}`, name, input)), said("done")];
      patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* rounds.shift() ?? []; } });
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry: registry }));
      await loop.runTurn("go", {}, undefined, userKeyboardTurn());
      return loop.getHistory().getMessages().flatMap((row) => row.role === "tool_result" && row.toolUseId !== "look" ? [[row.isError === true, row.content]] : []);
    };
    for (const name of HELD) {
      const schema = registry.findByName(name)?.toJsonSchema() as { properties?: Record<string, { type?: string }>; required?: string[] };
      const usual = Object.fromEntries((schema.required ?? []).map((field) => [field, schema.properties?.[field]?.type === "array" ? [] : "x"]));
      const inputs: Record<string, unknown>[] = [{ ...usual, notAField: 1 }, {}, ...Object.keys(schema.properties ?? {}).slice(0, 4).map((field) => ({ ...usual, [field]: null }))];
      const direct = await answers(name, inputs, false);
      const through = await answers(name, inputs, true);
      expect(direct, name).toHaveLength(inputs.length);
      const asDirect = through.map(([isError, content]) => [isError, String(content).replace(/\n\nThese arguments do not fit the definition earlier in this conversation: .*\.$/s, "")]);
      expect(asDirect, name).toEqual(direct);
    }
  }, 120_000);
});
