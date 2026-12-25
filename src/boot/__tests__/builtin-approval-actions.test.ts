import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBuiltinTools, registerRequestPluginMetaTool, registerToolSearchMetaTool } from "../tools.js";
import { bootstrapCoreServices } from "../services.js";
import { SubAgentRunner, exactToolScope } from "../../engine/subagent-runner.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { workBoardOriginSessionId } from "../../shared/work-board-types.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { isUnattendedReadTool } from "../../tools/base.js";
import { lintToolInputSchema } from "../../plugins/tool-schema-lint.js";
import { tmpdir } from "node:os";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { BUILTIN_APPROVAL_ACTIONS } from "../../ui/renderer/components/permissions/builtin-approval-action.js";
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
  registerBuiltinTools(registry, settingsService, {
    networkFetch: unusedNetworkFetch, singleHopNetworkFetch: unusedNetworkFetch,
    getAskUserQuestionGate: () => undefined, getSubAgentRunner: () => undefined, emitAgentSpawn: vi.fn(),
    routinesStore: available, routineScheduleDeps: available, sessionTasksStore: available, sessionGoalStore: available,
    workflowTemplateStore: available,
    agentProfileStore: available, terminalRead: available, terminalRun: available, browser: available,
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
        sessions: { saveSession: async () => {}, saveSessionMetadata: async () => {} },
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
