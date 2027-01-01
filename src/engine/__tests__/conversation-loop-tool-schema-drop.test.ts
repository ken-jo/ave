// Drop only the provider-rejected schema and retry with the reduced tool set.
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import * as installations from "../../shared/powershell-executable.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import { createCallTool } from "../../tools/call-tool.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { rebuildToolSchemas } from "../turn/tool-scope.js";
import { batchSearchWords, resolveBatchCalls, offersBash } from "../turn/file-batch-offer.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams, ToolCallBlock, TurnSummary,
} from "../llm/types.js";
import type { LLMVendor } from "../../shared/llm-vendor-defaults.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { createFileTools, ReadFileTool } from "../../tools/file-tools.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { llmModelListCacheKey } from "../../shared/llm-model-list.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { makeBasicConversationLoopDeps, said, toolRound } from "./support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

afterEach(() => vi.restoreAllMocks());

class ToolRecordingProvider implements LLMProvider {
  private index = 0;
  readonly toolNamesPerCall: string[][] = [];
  constructor(private readonly turns: StreamEvent[][], readonly vendor: LLMVendor = "openai") {}
  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.toolNamesPerCall.push((input.tools ?? []).map((t) => t.name));
    yield* this.turns[this.index++] ?? [];
  }
}

function rejection(toolName: string): StreamEvent {
  return {
    type: "error",
    error: `400 Invalid schema for function '${toolName}'`,
    providerError: {
      origin: "provider",
      statusCode: 400,
      providerCode: "invalid_function_parameters",
      messagePreview: `Invalid schema for function '${toolName}': In context=('properties','tags'), array schema is missing items.`,
    },
  } as StreamEvent;
}

type ToolSpec = { name: string; source?: "builtin" | "mcp" };

function makeLoop(
  provider: LLMProvider,
  tools: ToolSpec[] = [{ name: "good_tool" }, { name: "bad_tool" }],
  settings = fakeLlmSettings(),
  compactNewMainSessions = false,
) {
  const toolRegistry = new ToolRegistry();
  for (const { name, source = "builtin" } of tools) {
    toolRegistry.register(
      createDynamicTool({
        name,
        description: `${name} description`,
        source,
        category: "read",
        ...(source === "mcp" ? { mcpServerId: "test-server" } : {}),
        jsonSchema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: [],
        },
        isReadOnly: () => true,
        execute: async () => ({ output: "ok", isError: false }),
      }),
    );
  }
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    settingsService: {
      get: () => settings,
      getSecret: () => "test-key",
    },
    toolRegistry,
    ...(compactNewMainSessions ? { compactNewMainSessions, disableSessionPersistence: true } : {}),
  }));
  (loop as unknown as { provider: LLMProvider | null }).provider = provider;
  return loop;
}

function makeFileLoop(provider: LLMProvider, settings = fakeLlmSettings()) {
  const tools = ["tool_search", "call_tool", "skill_read"].map(name => ({ name }));
  const loop = makeLoop(provider, tools, settings, true);
  for (const tool of [...createFileTools(), createReadToolResultChunkTool()]) loop.deps.toolRegistry.register(tool);
  loop.initializeConversation();
  return loop;
}

// Use a catalog alias without a Responses family to exercise Chat Completions.
// An uncataloged model lets the endpoint report its own reasoning parameter contract.
function chatCompletionsGpt5Settings(): ReturnType<typeof fakeLlmSettings> {
  const model = "team-alias";
  const settings = fakeLlmSettings({ provider: "openai", model, outputTokenLimit: 32_000 });
  settings.modelListCache = {
    [llmModelListCacheKey("openai", settings.vendors.openai.baseUrl)]: {
      vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: [model],
      modelEntries: [{ id: model, supportedParameters: ["tools", "reasoning_effort"] }],
      fetchedAt: new Date().toISOString(),
    },
  };
  settings.vendors.openai.enableThinking = true;
  settings.vendors.openai.thinkingBudgetTokens = 16_000;
  return settings;
}

describe("ConversationLoop — the price a turn records (design §6, endpoint report)", () => {
  it("prices the primary route from its endpoint's own report when the catalog cannot", async () => {
    const model = "lab/unlisted-reasoner";
    const provider = new ToolRecordingProvider([[
      { type: "text_delta", text: "done" },
      { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 1_000, outputTokens: 100 } },
    ]], "openrouter");
    const settings = fakeLlmSettings({ provider: "openrouter", model, outputTokenLimit: 32_000 });
    settings.modelListCache = {
      [llmModelListCacheKey("openrouter", settings.vendors.openrouter.baseUrl)]: {
        vendor: "openrouter", endpoint: "https://openrouter.ai/api/v1/models", models: [model],
        modelEntries: [{ id: model, pricing: { prompt: "0.0000025", completion: "0.00001", inputCacheRead: "0.00000025" } }],
        fetchedAt: new Date().toISOString(),
      },
    };
    const loop = makeLoop(provider, [], settings);
    let summary: TurnSummary | undefined;
    await loop.runTurn("go", { onTurnSummary: (value) => { summary = value; } }, undefined, { ...userKeyboardTurn() });
    const expected = { source: "endpoint-report", rates: { inputPer1M: 2.5, outputPer1M: 10, cacheReadPer1M: 0.25 } };
    expect(summary?.modelSettings?.pricing).toEqual(expected);
    expect(summary?.usageByModel?.[0]).toMatchObject({ vendorProvider: "openrouter", vendorModel: model, pricing: expected });
  });
});

describe("ConversationLoop — provider-as-oracle tool-schema guard (#1182)", () => {
  it.each(["tool_search", "call_tool"])("offers reference tools directly for the turn after %s is rejected", async rejected => {
    const done: StreamEvent[] = [
      { type: "text_delta", text: "done" },
      { type: "message_complete", stopReason: "end_turn" },
    ];
    const provider = new ToolRecordingProvider([[rejection("bad_tool")], [rejection(rejected)], done, done]);
    const tools = ["tool_search", "call_tool", "bad_tool", "memory_write", "skill_read"].map(name => ({ name }));
    const loop = makeLoop(provider, tools, fakeLlmSettings(), true);
    loop.initializeConversation();
    loop.deps.toolRegistry.setDenyRules([{ pattern: "memory_write" }]);
    await loop.runTurn("check", undefined, undefined, userKeyboardTurn());
    await loop.runTurn("again", undefined, undefined, userKeyboardTurn());
    const [first, retry, direct, later] = provider.toolNamesPerCall;
    expect(first).toEqual(["tool_search", "call_tool", "bad_tool"]);
    expect(retry).toEqual(["tool_search", "call_tool"]);
    expect(direct).toEqual([rejected === "tool_search" ? "call_tool" : "tool_search", "skill_read"]);
    expect(later).toEqual(first);
    expect(loop.sessionToolHelp).toBe("compact-file-batches");
    expect(loop.resolveToolScope("")).toMatchObject({ referenceCatalog: true, fileBatches: true });
  });

  it("filters image-only input before grouping the available readers", () => {
    const reader = (model: string) => {
      const loop = makeFileLoop(new ToolRecordingProvider([]), fakeLlmSettings({ provider: "openai", model }));
      const read = loop.rebuildToolSchemas(loop.resolveToolScope("")).find(schema => schema.name === "read");
      if (!read) throw new Error("Missing grouped reader");
      return read.inputSchema;
    };
    const modes = (values: string[]) => ({
      properties: { items: { items: { properties: { mode: { enum: expect.arrayContaining(values) } } } } },
    });
    const text = reader("gpt-4");
    expect(text).toMatchObject(modes(["file", "document", "result"]));
    expect(text).not.toMatchObject(modes(["image"]));
    expect(reader("gpt-5.4-mini")).toMatchObject(modes(["file", "image"]));
  });

  it("keeps a rejected grouped reader out of the direct offer until the next turn", async () => {
    const done: StreamEvent[] = [
      { type: "text_delta", text: "done" },
      { type: "message_complete", stopReason: "end_turn" },
    ];
    const provider = new ToolRecordingProvider([[rejection("read")], [rejection("tool_search")], done, done]);
    const loop = makeFileLoop(provider);
    await loop.runTurn("check", undefined, undefined, userKeyboardTurn());
    await loop.runTurn("again", undefined, undefined, userKeyboardTurn());
    const [first, retry, direct, later] = provider.toolNamesPerCall;
    expect(first?.toSorted()).toEqual(["call_tool", "copy", "delete", "edit", "move", "open", "read", "tool_search", "write"]);
    expect(retry).toEqual(first?.filter(name => name !== "read"));
    expect(direct?.toSorted()).toEqual(["call_tool", "copy", "delete", "edit", "move", "open", "skill_read", "write"]);
    expect(later).toEqual(first);
  });

  it("records the reasoning of the retry after the last rejected tool is removed", async () => {
    const provider = new ToolRecordingProvider([
      [rejection("bad_tool")],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ], "openai");
    const settings = chatCompletionsGpt5Settings();
    const loop = makeLoop(provider, [{ name: "bad_tool" }], settings);
    let summary: TurnSummary | undefined;
    await loop.runTurn("go", { onTurnSummary: (value) => { summary = value; } }, undefined,
      { ...userKeyboardTurn() });
    expect(provider.toolNamesPerCall).toEqual([["bad_tool"], []]);
    expect(summary?.modelSettings?.reasoning).toMatchObject({ kind: "openai-effort", effort: "high" });
    expect(summary?.modelSettings?.reasoning).not.toHaveProperty("suppressed");
  });

  it("interrupts the reduced-tool retry when the runtime switches", async () => {
    const provider = new ToolRecordingProvider([[rejection("bad_tool")]], "openai");
    const settings = chatCompletionsGpt5Settings();
    let switched = false;
    Object.defineProperty(settings, "activeChatRuntime", { get: () => switched
      ? { kind: "subscription", provider: "codex", model: "gpt-5.5-codex" }
      : undefined });
    const loop = makeLoop(provider, [{ name: "bad_tool" }], settings);
    const result = await loop.runTurn("go", {
      onDecision: (event) => { if (event.kind === "tool_schema.drop") switched = true; },
    }, undefined, { ...userKeyboardTurn() });
    expect(provider.toolNamesPerCall).toEqual([["bad_tool"]]);
    expect(result.stopReason).toBe("interrupted");
    expect(switched).toBe(true);
  });

  it("drops the rejected tool and retries the round with the reduced tool set", async () => {
    const provider = new ToolRecordingProvider([
      [rejection("bad_tool")],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop(provider);

    const result = await loop.runTurn("go", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(result.text).toContain("done");
    expect(result.stopReason).toBe("end_turn");
    expect(provider.toolNamesPerCall).toHaveLength(2);
    expect(provider.toolNamesPerCall[0]).toEqual(
      expect.arrayContaining(["good_tool", "bad_tool"]),
    );
    expect(provider.toolNamesPerCall[1]).toContain("good_tool");
    expect(provider.toolNamesPerCall[1]).not.toContain("bad_tool");
  });

  it("reports the drop as a loop decision naming the tool the provider rejected", async () => {
    const provider = new ToolRecordingProvider([
      [rejection("bad_tool")],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop(provider);
    const decisions: TurnDecisionEvent[] = [];

    await loop.runTurn("go", {
      onDecision: (event) => { decisions.push(event); },
    }, undefined, { ...userKeyboardTurn() });

    expect(decisions).toContainEqual(expect.objectContaining({
      kind: "tool_schema.drop",
      branch: "dropped",
      reason: "bad_tool",
      data: expect.objectContaining({ dropped: 1 }),
    }));
  });

  it("does not loop forever when the same tool is reported again after being dropped", async () => {
    // Repeated rejection of an already-dropped tool must surface instead of retrying forever.
    const provider = new ToolRecordingProvider([
      [rejection("bad_tool")],
      [rejection("bad_tool")],
    ]);
    const loop = makeLoop(provider);

    const result = await loop.runTurn("go", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(provider.toolNamesPerCall).toHaveLength(2);
    expect(provider.toolNamesPerCall[1]).not.toContain("bad_tool");
    expect(result.stopReason).toBe("stream-error");
  });

  it("drops an MCP-sourced tool the same way (MCP tools have no plugin-load lint — the oracle is their only guard)", async () => {
    const provider = new ToolRecordingProvider([
      [rejection("mcp_bad_tool")],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop(provider, [
      { name: "good_tool", source: "builtin" },
      { name: "mcp_bad_tool", source: "mcp" },
    ]);

    const result = await loop.runTurn("go", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(result.stopReason).toBe("end_turn");
    expect(provider.toolNamesPerCall).toHaveLength(2);
    expect(provider.toolNamesPerCall[0]).toEqual(
      expect.arrayContaining(["good_tool", "mcp_bad_tool"]),
    );
    expect(provider.toolNamesPerCall[1]).toContain("good_tool");
    expect(provider.toolNamesPerCall[1]).not.toContain("mcp_bad_tool");
  });

  it("does not drop tools for a non-schema provider error (rate limit)", async () => {
    const provider = new ToolRecordingProvider([
      [
        {
          type: "error",
          error: "429 Rate limit reached; please retry the bad_tool call later",
          providerError: {
            origin: "provider",
            statusCode: 429,
            providerCode: "rate_limit_exceeded",
            messagePreview:
              "Rate limit reached; please retry the bad_tool call later",
          },
        } as StreamEvent,
      ],
    ]);
    const loop = makeLoop(provider);

    const result = await loop.runTurn("go", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(provider.toolNamesPerCall).toHaveLength(1);
    expect(result.stopReason).toBe("stream-error");
  });
});

describe("desktop file and shell offer", () => {
  function fixture() {
    const registry = new ToolRegistry();
    for (const tool of [...createFileTools(), new BashTool(), new PowerShellTool(), createCallTool(), createToolSearchTool()]) {
      registry.register(tool);
    }
    const scope = { activePluginIds: new Set<string>(), sessionId: "test", includeBuiltins: true, includeEgress: true,
      holdBuiltins: true, deferral: false, fileBatches: true as const, includeMcp: false };
    const schemas = rebuildToolSchemas(registry, scope);
    function resolve(calls: ToolCallBlock[], available = schemas, preflight = 262144) {
      return resolveBatchCalls({ calls, refusals: new Map(), misfits: new Map() }, available, registry, scope,
        { usage: { inputTokens: 1000, outputTokens: 128 }, preflight });
    }
    return { registry, schemas, resolve, scope };
  }

  const files = (count: number) => Array.from({ length: count }, (_, index) => ({ mode: "file", path: `item-${index}` }));
  const read = { id: "request", name: "read", input: { items: files(24) } };

  it("knows whether a request may run Bash, under either name of the tool", () => {
    const { registry, schemas, scope } = fixture();
    expect(schemas.map(({ name }) => name)).not.toContain("bash");
    expect(offersBash(schemas)).toBe(true);
    expect(offersBash(rebuildToolSchemas(registry, { ...scope, fileBatches: undefined }))).toBe(true);
    expect(offersBash(schemas.filter(({ name }) => name !== "shell"))).toBe(false);
  });

  it("binds dialects to the exact builtin and honors a later visibility denial", () => {
    const trusted = vi.spyOn(installations, "resolveTrustedPowerShellExecutable").mockReturnValue({ executable: "fixed", kind: "pwsh" });
    const { registry, schemas, resolve, scope } = fixture();
    trusted.mockRestore();
    const call = { id: "cmd", name: "shell", input: { interpreter: "powershell", command: "Get-Location" } };
    expect(resolve([call]).calls[0]).toMatchObject({ name: "powershell", input: { command: "Get-Location" } });
    const shell = schemas.find(tool => tool.name === "shell");
    const reader = schemas.find(tool => tool.name === "read");
    assert.isDefined(shell);
    assert.isDefined(reader);
    expect(batchSearchWords(shell)).toContain("powershell");
    expect(batchSearchWords(reader)).toContain("list_files");
    registry.setDenyRules([{ pattern: "powershell" }, { pattern: "read" }]);
    expect(resolve([call, read]).refusals.size).toBe(2);
    expect(rebuildToolSchemas(registry, scope).map(tool => tool.name)).not.toContain("read");
    expect(registry.getToolCatalogForScope(scope).map(tool => tool.name)).not.toContain("powershell");
  });
  it.skipIf(process.platform === "win32")("omits an absent interpreter and never substitutes a different one", () => {
    const trusted = vi.spyOn(installations, "resolveTrustedPowerShellExecutable").mockReturnValue(null);
    const { schemas, resolve } = fixture();
    trusted.mockRestore();
    expect(schemas.find(tool => tool.name === "shell")?.inputSchema.properties).not.toHaveProperty("interpreter");
    const command = { id: "cmd", name: "shell", input: { command: "pwd" } };
    expect(resolve([command]).calls[0].name).toBe("bash");
    expect(resolve([{ ...command, input: { interpreter: "powershell", command: "pwd" } }]).refusals.size).toBe(1);
  });
  it("refuses a removed schema, a malformed change or insufficient space before running any item", () => {
    const { schemas, resolve } = fixture();
    for (const result of [
      resolve([read], schemas.filter(schema => schema.name !== "read")),
      resolve([{ id: "request", name: "write", input: { items: [{ path: "f", content: "" }, { path: "g" }] } }]),
      resolve([read], schemas, 1100),
    ]) {
      expect(result.calls.map(call => call.id)).toEqual(["request"]);
      expect(result.refusals.has("request")).toBe(true);
    }
  });
  it("runs a document read that says beside the selection that it wants no image", () => {
    const { resolve } = fixture();
    const item = { mode: "document", path: "minutes.docx", selection: { kind: "page", page: 1 }, includeImage: false };
    const { calls, refusals } = resolve([{ ...read, input: { items: [item] } }]);
    expect([...refusals]).toEqual([]);
    expect(calls).toMatchObject([{ id: "request", name: "read_document", fileBatch: { keys: ["mode", "path", "selection"] } }]);
  });
  it("refuses only the malformed item of a read, under its own id and in its place", () => {
    const { resolve } = fixture();
    const { calls, refusals } = resolve([{ ...read, input: { items: [...files(1), { mode: "file" }, ...files(1)] } }]);
    expect(calls.map(call => call.name)).toEqual(["read_file", "read", "read_file"]);
    expect(new Set(calls.map(call => call.id)).size).toBe(3);
    expect([...refusals]).toEqual([[calls[1].id, expect.stringMatching(/^items\[1\]: /)]]);
  });
  it("does not execute legacy names, indirect aliases or a move contingent on a pending edit", () => {
    const { resolve } = fixture();
    const edit = { id: "edit", name: "edit", input: { items: [{ path: "f", edits: [{ oldText: "a", newText: "b" }] }] } };
    const move = { id: "move", name: "move", input: { items: [{ sourcePath: "f", destinationPath: "g" }] } };
    const result = resolve([edit, move, { ...read, via: "call_tool" }, ...["read_file", "apply_patch", "bash"].map(name => ({ name, id: name, input: {} }))]);
    expect([...result.refusals.keys()]).toEqual(["move", "request", "read_file", "apply_patch", "bash"]);
    expect(result.calls[0].name).toBe("edit_file");
    expect(resolve([move]).calls[0].name).toBe("move_file");
  });
  it("pairs malformed terminal calls with errors and executes only a separately corrected request", async () => {
    const reader = new ReadFileTool();
    const execute = vi.spyOn(reader, "execute").mockResolvedValue({ output: "ok", isError: false });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(reader);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, disableSessionPersistence: true }));
    loop.sessionToolHelp = "compact-file-batches";
    const requests: StreamTurnParams[] = [];
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(input) {
        requests.push(input);
        if (requests.length === 1) {
          yield { type: "tool_call", name: "edit", id: "broken", input: {},
            invalidInput: { raw: "{", rawChars: 1, reason: "unparsable-json" } };
          yield { type: "tool_call", name: "read", id: "sibling", input: { items: files(2) } };
          yield { type: "message_complete", stopReason: "end_turn" };
        } else if (requests.length === 2) yield* toolRound("retry", "read", { items: files(1) });
        else yield* said("done");
      },
    };
    loop.provider = provider;
    const result = await loop.runTurn("Read a file", undefined, undefined, userKeyboardTurn());
    expect(result.text).toBe("done");
    expect(execute).toHaveBeenCalledOnce();
    expect(requests[1].messages.filter(message => message.role === "tool_result")).toMatchObject([
      { toolUseId: "broken", isError: true }, { toolUseId: "sibling", isError: true },
    ]);
    expect(requests[2].messages.at(-1)).toMatchObject({ role: "tool_result", toolUseId: "retry" });
  });
  it("keeps the text restriction in a search hit for a binary document editor", async () => {
    const { registry } = fixture();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry: registry, disableSessionPersistence: true }));
    loop.sessionToolHelp = "compact-file-batches";
    const requests: StreamTurnParams[] = [];
    loop.provider = {
      vendor: "openai",
      async *streamTurn(input) {
        requests.push(input);
        if (requests.length === 1) yield* toolRound("lookup", "tool_search", { query: "docx document edit binary replace text" });
        else yield* said("done");
      },
    };
    await loop.runTurn("Find a document editor", undefined, undefined, userKeyboardTurn());
    expect(requests[1].messages.at(-1)).toMatchObject({
      role: "tool_result", toolUseId: "lookup", content: expect.stringMatching(/edit is already loaded.*UTF-8 plain text only.*binary file/),
    });
  });
  it("preserves 24 result identities in the journal and one ordered reply on the next request", async () => {
    const reader = new ReadFileTool();
    const execute = vi.spyOn(reader, "execute").mockImplementation(async input => ({
      output: reader.inputSchema.parse(input).path, isError: false,
    }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(reader);
    const settings = fakeLlmSettings();
    settings.vendors.openai.contextWindow = 262144;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, disableSessionPersistence: true, settingsService: { get: () => settings, getSecret: () => null },
    }));
    loop.sessionToolHelp = "compact-file-batches";
    const requests: StreamTurnParams[] = [];
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(input) {
        requests.push(input);
        if (requests.length === 1) {
          yield toolRound(read.id, read.name, read.input)[0];
          yield { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 5000, outputTokens: 900 } };
        } else yield* said("done");
      },
    };
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("Read the 24 files", undefined, undefined, userKeyboardTurn());
    expect(execute).toHaveBeenCalledTimes(24);
    const rows = loop.getHistory().getMessages();
    const journal = rows.flatMap(row => row.role === "assistant" ? row.toolCalls ?? [] : []);
    expect(new Set(journal.map(call => call.id)).size).toBe(24);
    expect(journal.every(call => call.name === "read_file")).toBe(true);
    const wire = requests[1].messages;
    expect(wire.at(-2)).toMatchObject({ toolCalls: [read] });
    const project = vi.fn(() => undefined);
    provider.projectRequestInput = project;
    loop.projectProviderRequestInput({ systemPrompt: "test", messages: rows, toolSchemas: requests[1].tools ?? [] });
    expect(project).toHaveBeenCalledWith(expect.objectContaining({ messages: expect.arrayContaining([
      expect.objectContaining({ role: "assistant", toolCalls: [read] }),
      expect.objectContaining({ role: "tool_result", toolUseId: read.id }),
    ]) }));
    const last = wire.at(-1);
    if (last?.role !== "tool_result") throw new Error("Missing file result");
    expect(last.toolUseId).toBe(read.id);
    expect(JSON.parse(last.content).items).toEqual(files(24).map(({ path }, index) => ({ index, ok: true, content: path })));
  });
});
