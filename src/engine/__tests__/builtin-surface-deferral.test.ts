import { describe, expect, it, onTestFinished } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import { MAX_TOOL_SEARCH_PER_SESSION, MAX_TOOL_SEARCH_PER_TURN } from "../turn/query-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { ToolRegistry, TOOL_SEARCH_TOOL_NAME } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { EAGER_TOOL_EXPOSURE_CEILING } from "../../shared/tool-exposure-policy.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { makeTurnJournalStore } from "./support/conversation-loop-fixtures.js";
import { endTurnScript } from "./conversation-loop-test-helpers.js";

/** Records every request's tools exactly as the provider receives them: names and serialized bytes. */
class RecordingProvider implements LLMProvider {
  vendor: LLMProvider["vendor"] = "openai";
  private index = 0;
  readonly requests: Array<{ names: string[]; bytes: string }> = [];
  readonly messages: StreamTurnParams["messages"][] = [];

  constructor(private readonly turns: StreamEvent[][], private readonly beforeRequest?: (index: number) => void) {}

  request(index: number): { names: string[]; bytes: string } {
    const request = this.requests[index];
    if (!request) throw new Error(`no request ${index}`);
    return request;
  }

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const tools = input.tools ?? [];
    this.messages.push(input.messages);
    this.requests.push({
      names: tools.map((tool) => tool.name),
      bytes: JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))),
    });
    this.beforeRequest?.(this.index);
    yield* this.turns[this.index++] ?? [];
  }
}

interface Surface { open: boolean; executed: number }

function readTool(name: string, extra: Partial<Parameters<typeof createDynamicTool>[0]> = {}) {
  return createDynamicTool({
    name,
    description: `${name} does one thing.`,
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: `${name} ok`, isError: false }),
    ...extra,
  });
}

function makeLoop(provider: LLMProvider, surface: Surface, opts: {
  headless?: boolean;
  withSearch?: boolean;
  approvalSurface?: "interactive" | "unavailable";
  claudeModel?: string;
} = {}): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  // The surface-gated tool registers first, so a test can see it is sent last.
  toolRegistry.register(readTool("surface_act", {
    deferredInSession: () => !surface.open,
    execute: async () => {
      surface.executed += 1;
      return { output: "acted on the surface", isError: false };
    },
  }));
  toolRegistry.register(readTool("plain_read"));
  if (opts.withSearch !== false) {
    toolRegistry.register(readTool(TOOL_SEARCH_TOOL_NAME, {
      jsonSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
    }));
  }
  const loop = new ConversationLoop({
    settingsService: {
      get: (key: string) => (key === "experimental" ? {} : fakeLlmSettings(opts.claudeModel ? { provider: "claude", model: opts.claudeModel } : {})),
      getSecret: () => "test-key",
    },
    systemPromptBuilder: new SystemPromptBuilder({ toolRegistry, memoryManager: makePromptMemorySource() }),
    toolRegistry,
    permissionManager: new PermissionManager(),
    memoryManager: { sessions: { ...makeTurnJournalStore(), saveSession: () => {}, listSessions: () => [] } },
    headless: opts.headless,
    approvalSurface: opts.approvalSurface,
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  (loop as unknown as { provider: LLMProvider | null }).provider = provider;
  return loop;
}

const toolRound = (id: string, name: string, input: Record<string, unknown> = {}): StreamEvent[] => [
  { type: "tool_call", id, name, input },
  { type: "message_complete", stopReason: "tool_use" },
];

describe("surface-gated builtin deferral", () => {
  it("withholds the schema and names it in the catalogue while the surface is absent", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, surface);
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).toEqual(["plain_read", TOOL_SEARCH_TOOL_NAME]);
    const scope = loop.resolveToolScope("hello");
    expect([...scope.deferredBuiltinNames ?? []]).toEqual(["surface_act"]);
    expect(loop.deps.toolRegistry.getToolCatalogForScope(scope).map((entry) => [entry.name, entry.source]))
      .toEqual([["surface_act", "builtin"]]);
  });

  it("loads it eagerly, last in the tools array, when the surface is present", async () => {
    const surface = { open: true, executed: 0 };
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, surface);
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).toEqual(["plain_read", TOOL_SEARCH_TOOL_NAME, "surface_act"]);
    expect(loop.resolveToolScope("hello").deferredBuiltinNames).toBeUndefined();
  });

  it("keeps a headless run eager, since an unattended stage refuses tools it was not shown", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, surface, { headless: true });
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).toContain("surface_act");
  });

  it("keeps an unattended stage's turn and its children eager, whatever the loop's own headless flag", () => {
    const loop = makeLoop(new RecordingProvider([]), { open: false, executed: 0 });
    expect(loop.resolveToolScope("hello").deferredBuiltinNames).toBeDefined();
    for (const policy of [{ allowExternalHooks: false, unattendedStage: true as const }, { allowExternalHooks: false, headless: true }]) {
      expect(turnExtensionPolicyContext.run(policy, () => loop.resolveToolScope("hello")).deferredBuiltinNames).toBeUndefined();
    }
  });

  it("keeps it eager where tool_search is not offered, so it is never unreachable", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, surface, { withSearch: false });
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).toEqual(["plain_read", "surface_act"]);
  });

  it("offers the first browser action without discovery when the session search budget is spent", async () => {
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, { open: false, executed: 0 });
    loop.deps.toolRegistry.register(readTool("browser_execute", { deferredInSession: () => true }));
    loop.sessionToolSearches = MAX_TOOL_SEARCH_PER_SESSION;
    await loop.runTurn("open a page", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).toContain("browser_execute");
    expect(loop.deps.toolRegistry.getToolCatalogForScope(loop.resolveToolScope("again"))).toEqual([]);
  });

  it.each(["session", "turn"])("offers remaining builtins after the last %s search", async (limit) => {
    const count = limit === "turn" ? MAX_TOOL_SEARCH_PER_TURN : 1;
    const names = ["alpha", "bravo", "charlie", "delta"].slice(0, count);
    const provider = new RecordingProvider([
      ...names.map((query) => toolRound(query, TOOL_SEARCH_TOOL_NAME, { query })),
      ...endTurnScript("ok"),
    ]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    for (const name of names) loop.deps.toolRegistry.register(readTool(name, { deferredInSession: () => true }));
    if (limit === "session") loop.sessionToolSearches = MAX_TOOL_SEARCH_PER_SESSION - 1;
    await loop.runTurn("load tools", undefined, undefined, userKeyboardTurn());

    expect(provider.request(count - 1).names).not.toContain("surface_act");
    expect(provider.request(count).names).toEqual([...provider.request(0).names, ...names, "surface_act"]);
    expect(loop.sessionToolSearches).toBe(limit === "session" ? MAX_TOOL_SEARCH_PER_SESSION : count);
  });

  it.each(["en", "ko"] as const)("names automatically loaded builtins and corrects discovery guidance after the final extension search (%s)", async (locale) => {
    const previous = getLocale();
    onTestFinished(() => { setLocale(previous); });
    setLocale(locale);
    const provider = new RecordingProvider([
      toolRound("search", TOOL_SEARCH_TOOL_NAME, { query: "almanac" }),
      ...endTurnScript("ok"),
    ]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    loop.deps.toolRegistry.register(readTool("browser_execute", { deferredInSession: () => true }));
    for (let i = 0; i < EAGER_TOOL_EXPOSURE_CEILING; i++) {
      loop.deps.toolRegistry.register(readTool(i === 0 ? "almanac" : `lookup_${i}`, { source: "mcp", mcpServerId: "lookup" }));
    }
    loop.sessionToolSearches = MAX_TOOL_SEARCH_PER_SESSION - 1;
    await loop.runTurn("load lookup", undefined, undefined, userKeyboardTurn());

    expect(JSON.stringify(provider.messages[0])).toContain("**browser_execute**");
    expect(provider.request(1).names).toEqual([...provider.request(0).names, "almanac", "surface_act", "browser_execute"]);
    const next = provider.messages[1] ?? [];
    const result = next.find((row) => row.role === "tool_result" && row.toolUseId === "search");
    expect.soft(result?.content).toContain("almanac");
    expect.soft(result?.content).toContain("surface_act, browser_execute");
    expect.soft(result?.content).toContain("+3");
    expect(next.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringMatching(locale === "en"
        ? /<turn-context>[\s\S]*call surface_act, browser_execute directly without tool_search/i
        : /<turn-context>[\s\S]*surface_act, browser_execute.*tool_search 없이 바로 호출/),
    });
  });

  it.each(["interactive", "unavailable"] as const)("needs no discovery approval on a cross-agent turn with an %s surface", async (approvalSurface) => {
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop(provider, { open: false, executed: 0 }, { approvalSurface });
    await loop.runTurn("continue", undefined, undefined, {
      inputOrigin: "agent-message",
      approvalReasonPrefix: "[Sub-Agent: sender]",
    });
    expect(provider.request(0).names).toContain("surface_act");
  });

  it("offers remaining builtins when guidance introduces the cross-agent approval gate", async () => {
    const provider = new RecordingProvider([toolRound("read", "plain_read"), ...endTurnScript("ok")], (index) => {
      if (index === 0) loop.queueGuidanceWithDisposition("continue", { approvalReasonPrefix: "[Sub-Agent: sender]" });
    });
    const loop = makeLoop(provider, { open: false, executed: 0 });
    await loop.runTurn("read", undefined, undefined, userKeyboardTurn());
    expect(provider.request(0).names).not.toContain("surface_act");
    expect(provider.request(1).names).toContain("surface_act");
  });

  it("appends sequential builtin promotions in discovery order and retains that order next turn", async () => {
    const provider = new RecordingProvider([
      toolRound("first", TOOL_SEARCH_TOOL_NAME, { query: "pages" }),
      toolRound("second", TOOL_SEARCH_TOOL_NAME, { query: "browser_search" }),
      ...endTurnScript("loaded"),
      ...endTurnScript("next"),
    ]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    loop.deps.toolRegistry.register(readTool("browser_search", { deferredInSession: () => true }));
    loop.deps.toolRegistry.register(readTool("browser_execute", { description: "Open pages", deferredInSession: () => true }));
    await loop.runTurn("browse", undefined, undefined, userKeyboardTurn());
    await loop.runTurn("continue", undefined, undefined, userKeyboardTurn());

    expect(provider.request(1).names).toEqual([...provider.request(0).names, "browser_execute"]);
    expect(provider.request(2).names).toEqual([...provider.request(1).names, "browser_search"]);
    expect(provider.request(2).bytes.startsWith(provider.request(1).bytes.slice(0, -1))).toBe(true);
    expect(provider.request(3).bytes).toBe(provider.request(2).bytes);
  });

  it("loads on demand through tool_search, appends its schema and executes it", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("tu-1", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" }),
      toolRound("tu-2", "surface_act"),
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = makeLoop(provider, surface);
    const result = await loop.runTurn("act on the surface", undefined, undefined, userKeyboardTurn());

    expect(result.text).toBe("done");
    expect(surface.executed).toBe(1);
    const before = provider.request(0);
    const after = provider.request(1);
    expect(before.names).not.toContain("surface_act");
    expect(after.names).toEqual([...before.names, "surface_act"]);
    // The earlier tools are a byte-identical prefix of the promoted list.
    expect(after.bytes.startsWith(before.bytes.slice(0, -1))).toBe(true);
    const toolResult = loop.getHistory().getMessages()
      .find((message) => message.role === "tool_result" && message.toolName === "surface_act");
    expect(toolResult?.content).toContain("acted on the surface");
  });

  it("decides a direct call to a deferred tool as before: schema visibility is not a permission input", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("tu-1", "surface_act"),
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("act", undefined, undefined, userKeyboardTurn());

    expect(provider.request(0).names).not.toContain("surface_act");
    expect(surface.executed).toBe(1);
  });

  it("keeps the tools bytes stable within a turn when the surface opens between rounds", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("tu-1", "plain_read"),
      toolRound("tu-2", "plain_read"),
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ], (index) => {
      if (index === 0) surface.open = true;
    });
    const loop = makeLoop(provider, surface);
    await loop.runTurn("read twice", undefined, undefined, userKeyboardTurn());

    expect(provider.requests).toHaveLength(3);
    expect(new Set(provider.requests.map((request) => request.bytes)).size).toBe(1);
    expect(provider.request(0).names).not.toContain("surface_act");

    // The next turn starts with the surface present and loads it once.
    await loop.runTurn("again", undefined, undefined, userKeyboardTurn());
    expect(provider.request(3).names.at(-1)).toBe("surface_act");
  });

  it("stays loaded for the conversation after the surface closes", async () => {
    const surface = { open: true, executed: 0 };
    const provider = new RecordingProvider([...endTurnScript("one"), ...endTurnScript("two")]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("first", undefined, undefined, userKeyboardTurn());
    surface.open = false;
    await loop.runTurn("second", undefined, undefined, userKeyboardTurn());

    expect(provider.requests).toHaveLength(2);
    expect(provider.request(1).bytes).toBe(provider.request(0).bytes);
  });

  it("stays loaded on the next turn after a tool_search promotion", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("tu-1", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" }),
      [{ type: "text_delta", text: "loaded" }, { type: "message_complete", stopReason: "end_turn" }],
      ...endTurnScript("next"),
    ]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("load it", undefined, undefined, userKeyboardTurn());
    await loop.runTurn("next", undefined, undefined, userKeyboardTurn());

    expect(provider.request(2).bytes).toBe(provider.request(1).bytes);
    expect(provider.request(2).names).toContain("surface_act");
  });
});

describe("signed thinking when a search loads a tool in the middle of a turn", () => {
  it.each([
    // Checks each block against the tool list it followed, so a grown list would fail the request.
    ["claude-opus-5-5", []],
    // Checks nothing, and the open round's block must go back with its result.
    ["claude-haiku-4-5", ["sig-search"]],
  ])("%s: sends only blocks that are still valid", async (claudeModel, afterLoad) => {
    const signed = (id: string, name: string, input: Record<string, unknown> = {}): StreamEvent[] => toolRound(id, name, input)
      .map((event) => event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: id, signature: `sig-${id}` }] } : event);
    const provider = new RecordingProvider([
      signed("read", "plain_read"), signed("search", TOOL_SEARCH_TOOL_NAME, { query: "select:surface_act" }), signed("act", "surface_act"),
      ...endTurnScript("ok"),
    ]);
    provider.vendor = "claude";
    const loop = makeLoop(provider, { open: false, executed: 0 }, { claudeModel });
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());

    const signatures = provider.messages.map((rows) => rows.flatMap((row) =>
      row.role === "assistant" ? (row.thinkingBlocks ?? []).map((block) => block.signature) : []));
    expect(provider.request(2).names).toContain("surface_act");
    expect(signatures).toEqual([[], ["sig-read"], afterLoad, [...afterLoad, "sig-act"]]);
  });
});

describe("deferredInSession contract", () => {
  it("is refused on a plugin tool", () => {
    const registry = new ToolRegistry();
    expect(() => registry.register(createDynamicTool({
      name: "plugin_surface",
      description: "x",
      source: "plugin",
      pluginId: "com.example.p",
      category: "read",
      jsonSchema: { type: "object", properties: {} },
      deferredInSession: () => true,
      execute: async () => ({ output: "", isError: false }),
    }))).toThrow("External tool 'plugin_surface' cannot declare deferredInSession");
  });
});
