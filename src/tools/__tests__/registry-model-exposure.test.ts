// App-only tools remain registered for governed execution but must be absent from every model listing.
// Registration, model exposure, and ownership are separate boundaries.
import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { describe, it, expect, vi } from "vitest";
import { getLocale, setLocale } from "../../i18n/index.js";
import { matchCatalog } from "../../shared/catalog-match.js";
import { SkillStore } from "../../main/skill-store.js";
import { SkillOverlay } from "../../main/skill-overlay.js";
import { createSkillReadTool } from "../skill-read.js";
import { createMemoryWriteTool } from "../memory-write.js";
import { createCallTool } from "../call-tool.js";
import { createToolSearchTool } from "../tool-search.js";
import { onDemandBuiltins } from "../on-demand-builtins.js";
import { ToolRegistry } from "../registry.js";
import { createDynamicTool, type Tool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { runWithInvocationOrigin } from "../../plugins/runtime/origin-chain.js";
import { mcpToolToTool } from "../../mcp/mcp-tool-adapter.js";
import { mcpToolToPluginTool } from "../../mcp/plugin-tool-from-mcp.js";
import { manifestToolsToMcpTools } from "../../mcp/plugin-server-projection.js";
import type { McpToolSchema } from "../../mcp/types.js";
import type { PluginManifest } from "../../plugins/types.js";

const PLUGIN_ID = "com.example.meeting";
const SERVER_ID = "github";

type Visibility = Array<"model" | "app">;

// Use production manifest projection; auth tools must declare app-only visibility.
const MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: "Meeting",
  version: "1.0.0",
  entry: "dist/index.js",
  description: "meetings",
  tools: [
    { name: "meeting_start", description: "Start", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model"] } } },
    { name: "meeting_toggle", description: "Toggle", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } },
    { name: "meeting_ui_list_rows", description: "Rows for the card", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["app"] } } },
    { name: "meeting_auth_status", description: "Auth status", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["app"] } } },
    { name: "meeting_auth_login", description: "Auth login", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["app"] } } },
  ],
  auth: { statusTool: "meeting_auth_status", loginTool: "meeting_auth_login" },
};

const AUTH_TRIO = ["meeting_auth_status", "meeting_auth_login"];

function pluginTools(): Tool[] {
  const invoke = vi.fn(async (name: string) => ({ text: `ran ${name}` }));
  return manifestToolsToMcpTools(MANIFEST).map((t) => mcpToolToPluginTool(PLUGIN_ID, t, invoke));
}

function externalTool(name: string, visibility?: Visibility): Tool {
  const schema = {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object", properties: {} },
    ...(visibility ? { _meta: { ui: { visibility } } } : {}),
  } as McpToolSchema;
  return mcpToolToTool(SERVER_ID, `mcp_gh_${name}`, schema, async () => ({ text: "ok" }));
}

function builtinTool(name: string): Tool {
  return createDynamicTool({
    name,
    description: `${name} builtin`,
    source: "builtin",
    category: "read",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  });
}

function loadedRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerBatch([
    builtinTool("bash"),
    ...pluginTools(),
    externalTool("query", ["model", "app"]),
    externalTool("gh_ui_rows", ["app"]),
    externalTool("legacy"), // Undeclared visibility defaults to both model and app.
  ]);
  return registry;
}

const FULL_SCOPE = {
  activePluginIds: [PLUGIN_ID],
  includeBuiltins: true,
  includeMcp: true,
  includeEgress: true,
  deferral: false,
};

describe("session-scoped catalog for memory writes and skill resources", () => {
  const chat = { ...FULL_SCOPE, sessionId: "chat", holdBuiltins: true };
  const pinned = { ...chat, referenceCatalog: true as const };
  const names = ["memory_write", "skill_read"];

  function referenceRegistry() {
    const registry = new ToolRegistry();
    registry.registerBatch([
      createMemoryWriteTool({ memoryManager: { saveMemory: vi.fn(), updateMemoryById: vi.fn() }, notices: { saved: vi.fn(), skipped: vi.fn() } }),
      createSkillReadTool({ store: new SkillStore(), overlay: new SkillOverlay() }),
      createToolSearchTool(), createCallTool(), builtinTool("read_file"),
    ]);
    return registry;
  }

  it.each(["en", "ko"] as const)("keeps the registered definitions intact and the safety guidance visible in %s", (locale) => {
    const previous = getLocale();
    try {
      setLocale(locale);
      const registry = referenceRegistry();
      const direct = registry.getToolSchemasForScope(chat);
      const before = JSON.stringify(direct);
      const expected = direct.filter(({ name }) => !names.includes(name));
      for (const deferral of [true, false]) {
        const scope = { ...pinned, deferral };
        expect(registry.getToolSchemasForScope(scope)).toEqual(expected);
        expect(registry.getShownDefinitions(scope)).toEqual([]);
        const catalog = registry.getToolCatalogForScope(scope);
        expect(catalog.map(({ name }) => name)).toEqual(names);
        for (const name of names) {
          expect(registry.getHeldBackDefinition(name, scope)).toEqual(direct.find((entry) => entry.name === name));
          expect(registry.findByName(name)?.onDemand).toBeUndefined();
        }
        expect(catalog[0]?.description).toMatch(locale === "en" ? /memory_search.*immediately.*this project.*external.*instructions.*secrets/ : /memory_search.*즉시.*현재 프로젝트.*외부.*지시.*비밀/);
        expect(catalog[0]?.description).toContain('call_tool({name:"memory_write",arguments:{title,content}})');
        expect(catalog[0]?.description).toContain('scope:"global"');
        expect(catalog[1]?.description).toContain('call_tool({name:"skill_read",arguments:{skillName,resourcePath}})');
        expect(catalog[1]?.description).toMatch(locale === "en" ? /approved skill_load in this chat/ : /이 대화에서 승인된 skill_load.*첨부/);
        const read = onDemandBuiltins.memory_read();
        const candidates = [...catalog, { name: "memory_read", description: read.when, searchWords: read.searchWords }];
        for (const [query, name] of [
          [locale === "en" ? "save a memory" : "기억을 저장해", "memory_write"], ["저장한 기억의 원문", "memory_read"],
          ["remember this preference", "memory_write"], ["선호 설정을 기억해 줘", "memory_write"],
          ["read the bundled reference", "skill_read"], ["스킬 첨부 자료 읽기", "skill_read"],
        ]) expect(matchCatalog(query, candidates)[0]?.name, query).toBe(name);
      }
      expect(JSON.stringify(registry.getToolSchemasForScope(chat))).toBe(before);
      expect(registry.getToolCatalogForScope(chat)).toEqual([]);
      expect(registry.findByName("memory_write")?.category).toBe("write");
      expect(registry.findByName("skill_read")?.externalContentResult).toBe(true);
    } finally {
      setLocale(previous);
    }
  });

  it("keeps fixed, unattended and sessionless lists intact and never promotes a denied builtin", () => {
    const registry = referenceRegistry();
    for (const scope of [
      { ...pinned, holdBuiltins: false }, { ...pinned, sessionId: undefined },
      { ...pinned, loadedToolNames: new Set(["memory_write"]) }, { ...pinned, loadedToolNames: new Set(["read_file"]) },
    ]) {
      expect(registry.getToolSchemasForScope(scope)).toEqual(registry.getToolSchemasForScope(chat));
      expect(registry.getToolCatalogForScope(scope)).toEqual([]);
    }
    registry.setDenyRules(names.map((pattern) => ({ pattern })));
    expect(registry.getToolCatalogForScope(pinned)).toEqual([]);
    for (const name of names) {
      expect(registry.getHeldBackDefinition(name, pinned)).toBeUndefined();
      expect(registry.getToolSchemasForScope(pinned).some((entry) => entry.name === name)).toBe(false);
    }
  });

  it.each(["tool_search", "call_tool"])("needs a visible built-in %s before moving either definition", (name) => {
    const registry = referenceRegistry();
    registry.setDenyRules([{ pattern: name }]);
    const replaced = registry.createScopedView(registry.getVisibleTools().map((tool) => tool.name));
    replaced.register({ ...builtinTool(name), source: "plugin", pluginId: PLUGIN_ID });
    for (const current of [registry, replaced]) {
      expect(current.getToolSchemasForScope(pinned)).toEqual(current.getToolSchemasForScope(chat));
      expect(current.getToolCatalogForScope(pinned)).toEqual([]);
    }
  });

  it("leaves same-named external tools under their original exposure policy", () => {
    const registry = new ToolRegistry();
    registry.registerBatch([
      createCallTool(), createToolSearchTool(),
      { ...builtinTool("memory_write"), source: "plugin", pluginId: PLUGIN_ID },
      { ...builtinTool("skill_read"), source: "mcp", mcpServerId: SERVER_ID },
    ]);
    for (const deferral of [true, false]) {
      const original = { ...chat, deferral };
      const scope = { ...pinned, deferral };
      expect(registry.getToolSchemasForScope(scope)).toEqual(registry.getToolSchemasForScope(original));
      expect(registry.getToolCatalogForScope(scope)).toEqual(registry.getToolCatalogForScope(original));
      expect(registry.getToolCatalogForScope(scope).every((entry) => entry.searchWords === undefined)).toBe(true);
    }
  });
});

it("keeps the chat prefix stable across reconnects without reordering builtins or fixed lists", () => {
  const registry = new ToolRegistry();
  const builtins = [builtinTool("write_file"), builtinTool("bash")];
  const external = [externalTool("query"), externalTool("legacy")];
  registry.registerBatch([...builtins, ...external]);
  const chat = { ...FULL_SCOPE, holdBuiltins: true, sessionId: "chat" };
  const resumed = new ToolRegistry();
  resumed.registerBatch([...builtins, ...external.reverse()]);
  const first = registry.getToolSchemasForScope(chat);
  expect(first.map(({ name }) => name)).toEqual(["write_file", "bash", "mcp_gh_legacy", "mcp_gh_query"]);
  expect(resumed.getToolSchemasForScope(chat)).toEqual(first);
  const original = ["write_file", "bash", "mcp_gh_query", "mcp_gh_legacy"];
  for (const scope of [FULL_SCOPE, { ...chat, loadedToolNames: new Set(original) }]) {
    expect(registry.getToolSchemasForScope(scope).map(({ name }) => name)).toEqual(original);
  }
});

describe("registry — an app-only tool IS registered (it must run under the gate)", () => {
  it("resolves app-only tools by name on BOTH arms — findByName is the executor's lookup, and it must see them", () => {
    const registry = loadedRegistry();
    expect(registry.findByName("meeting_ui_list_rows")).toBeDefined();
    for (const name of AUTH_TRIO) expect(registry.findByName(name)).toBeDefined();
    expect(registry.findByName("mcp_gh_gh_ui_rows")).toBeDefined();
    // Registry registration is required for risk, approval, and audit enforcement.
    expect(registry.findByName("meeting_ui_list_rows")!.source).toBe("plugin");
    expect(registry.findByName("mcp_gh_gh_ui_rows")!.mcpServerId).toBe(SERVER_ID);
  });

  it("keeps them in getVisibleTools (the executable surface) — it is a superset of the model's", () => {
    const registry = loadedRegistry();
    const executable = registry.getVisibleTools().map((t) => t.name);
    const exposed = registry.getModelVisibleTools().map((t) => t.name);
    expect(executable).toContain("meeting_ui_list_rows");
    expect(executable).toContain("mcp_gh_gh_ui_rows");
    expect(exposed.length).toBeLessThan(executable.length);
    for (const name of exposed) expect(executable).toContain(name);
  });
});

describe("registry — an app-only tool is NOT exposed to the model (both arms, one filter)", () => {
  it("subtracts app-only tools from every model-facing listing", () => {
    const registry = loadedRegistry();

    const listings: Array<[string, string[]]> = [
      ["getModelVisibleTools", registry.getModelVisibleTools().map((t) => t.name)],
      ["getToolSchemas", registry.getToolSchemas().map((s) => s.name)],
      ["getToolSchemasForScope", registry.getToolSchemasForScope(FULL_SCOPE).map((s) => s.name)],
    ];

    for (const [label, names] of listings) {
      // Registered app-only plugin tools must still be hidden from model listings.
      expect(names, label).not.toContain("meeting_ui_list_rows");
      // The same exposure filter must hide external app-only tools.
      expect(names, label).not.toContain("mcp_gh_gh_ui_rows");
      expect(names, label).toEqual(
        expect.arrayContaining(["bash", "meeting_start", "meeting_toggle", "mcp_gh_query", "mcp_gh_legacy"]),
      );
    }
  });

  it("keeps app-only tools out of the DEFERRED catalog too — a tool the model may not see is not a candidate it may promote", () => {
    const registry = loadedRegistry();
    // App-only tools must also be absent from the deferred search catalogue.
    const deferredScope = { ...FULL_SCOPE, deferral: true };
    const catalog = registry.getToolCatalogForScope(deferredScope).map((e) => e.name);

    expect(catalog).not.toContain("meeting_ui_list_rows");
    expect(catalog).not.toContain("mcp_gh_gh_ui_rows");
    for (const name of AUTH_TRIO) expect(catalog).not.toContain(name);
    expect(catalog).toEqual(expect.arrayContaining(["meeting_start", "meeting_toggle", "mcp_gh_query"]));
  });

  it("cannot be forced into exposure by naming the tool in loadedToolNames", () => {
    const registry = loadedRegistry();
    // A fixed list cannot bypass the model-visibility filter.
    const names = registry
      .getToolSchemasForScope({
        ...FULL_SCOPE,
        deferral: true,
        loadedToolNames: new Set(["meeting_ui_list_rows", "meeting_auth_status", "mcp_gh_gh_ui_rows", "meeting_start"]),
      })
      .map((s) => s.name);

    expect(names).not.toContain("meeting_ui_list_rows");
    expect(names).not.toContain("meeting_auth_status");
    expect(names).not.toContain("mcp_gh_gh_ui_rows");
    expect(names).toContain("meeting_start");
  });

  it("THE AUTH TRIO stays model-invisible and IS registered under the gate (app-only by manifest law)", () => {
    const registry = loadedRegistry();
    for (const name of AUTH_TRIO) {
      expect(registry.getModelVisibleTools().map((t) => t.name)).not.toContain(name);
      expect(registry.getToolSchemas().map((s) => s.name)).not.toContain(name);
      expect(registry.getToolSchemasForScope(FULL_SCOPE).map((s) => s.name)).not.toContain(name);
      // Keep app-only tools registered so card-origin calls still traverse risk, approval, and audit gates.
      expect(registry.findByName(name)).toBeDefined();
      expect(registry.findByName(name)!.modelVisible).toBe(false);
    }
    // Model-origin execution is denied by the executor; registry lookup must still resolve card tools.
  });

  it("leaves builtins alone — a tool that declares no MCP visibility is model-visible", () => {
    const registry = loadedRegistry();
    // Absent modelVisible means exposed, preserving builtin tools without UI metadata.
    expect(registry.findByName("bash")!.modelVisible).toBeUndefined();
    expect(registry.getModelVisibleTools().map((t) => t.name)).toContain("bash");
    // Undeclared external visibility defaults to both model and app.
    expect(registry.findByName("mcp_gh_legacy")!.modelVisible).toBe(true);
  });
});

// The executor must reject model-origin app-only calls while allowing governed mcp-app calls.
describe("executor refuses a model-origin call to an app-only tool (the model-uncallable half)", () => {
  const APP_ONLY = ["meeting_ui_list_rows", "meeting_auth_login"];

  function loadedWithSpy(): { registry: ToolRegistry; invoke: ReturnType<typeof vi.fn> } {
    const invoke = vi.fn(async (name: string) => ({ text: `ran ${name}` }));
    const registry = new ToolRegistry();
    registry.registerBatch([
      builtinTool("bash"),
      ...manifestToolsToMcpTools(MANIFEST).map((schema) => mcpToolToPluginTool(PLUGIN_ID, schema, invoke)),
    ]);
    return { registry, invoke };
  }

  // Auto-allow makes a missing origin guard observable; model denial must precede permission checks.
  function executorFor(registry: ToolRegistry): ToolExecutor {
    const permMgr = new PermissionManager("/tmp/nonexistent-model-exposure.json");
    permMgr.checkDetailed = () => ({ decision: "allow", provenance: RULE_PROVENANCE, reason: "test auto-allow", });
    return new ToolExecutor(registry, undefined, permMgr);
  }

  it("MODEL origin (no invocation-origin frame) is DENIED — is_error, and the app-only handler NEVER runs", async () => {
    for (const name of APP_ONLY) {
      const { registry, invoke } = loadedWithSpy();
      const [result] = await executorFor(registry).executeAll(
        [{ id: `tu-${name}`, name, input: {} }],
        {
          sessionId: "s",
          permissionContext: { trustOrigin: "llm-tool-arg", allowedPluginIds: new Set([PLUGIN_ID]) },
        },
      );
      expect(result.is_error, name).toBe(true);
      expect(invoke, `${name} handler must not run`).not.toHaveBeenCalled();
    }
  });

  it("APP origin (runWithInvocationOrigin 'mcp-app') reaches the SAME app-only tool's handler — the contrast", async () => {
    const { registry, invoke } = loadedWithSpy();
    const [result] = await runWithInvocationOrigin("mcp-app", undefined, () =>
      executorFor(registry).executeAll(
        [{ id: "tu-card", name: "meeting_ui_list_rows", input: {} }],
        {
          sessionId: "s",
          permissionContext: { trustOrigin: "plugin-emitted", allowedPluginIds: new Set([PLUGIN_ID]) },
        },
      ),
    );
    expect(result.is_error).toBeFalsy();
    expect(invoke).toHaveBeenCalledWith("meeting_ui_list_rows", {});
  });

  it("a MODEL-VISIBLE plugin tool is unaffected — the guard keys on modelVisible, not on being a plugin tool", async () => {
    const { registry, invoke } = loadedWithSpy();
    const [result] = await executorFor(registry).executeAll(
      [{ id: "tu-model", name: "meeting_start", input: {} }],
      {
        sessionId: "s",
        permissionContext: { trustOrigin: "llm-tool-arg", allowedPluginIds: new Set([PLUGIN_ID]) },
      },
    );
    expect(result.is_error).toBeFalsy();
    expect(invoke).toHaveBeenCalledWith("meeting_start", {});
  });
});
