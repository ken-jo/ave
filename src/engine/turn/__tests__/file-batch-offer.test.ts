import { assert, describe, expect, it, vi } from "vitest";
import * as installations from "../../../shared/powershell-executable.js";
import { ConversationLoop } from "../../conversation-loop.js";
import { makeBasicConversationLoopDeps, said, toolRound } from "../../__tests__/support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createFileTools, ReadFileTool } from "../../../tools/file-tools.js";
import { BashTool, PowerShellTool } from "../../../tools/shell-tools.js";
import { createCallTool } from "../../../tools/call-tool.js";
import { createToolSearchTool } from "../../../tools/tool-search.js";
import type { LLMProvider, StreamTurnParams, ToolCallBlock } from "../../llm/types.js";
import { rebuildToolSchemas } from "../tool-scope.js";
import { batchSearchWords, resolveBatchCalls } from "../file-batch-offer.js";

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

describe("desktop file and shell offer", () => {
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
  it("refuses a removed schema, a malformed sibling or insufficient space before running any item", () => {
    const { schemas, resolve } = fixture();
    for (const result of [
      resolve([read], schemas.filter(schema => schema.name !== "read")),
      resolve([{ ...read, input: { items: [...files(2), { mode: "file" }] } }]),
      resolve([read], schemas, 1100),
    ]) {
      expect(result.calls.map(call => call.id)).toEqual(["request"]);
      expect(result.refusals.has("request")).toBe(true);
    }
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
