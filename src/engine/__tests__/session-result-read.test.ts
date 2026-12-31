import { afterEach, describe, expect, it, vi } from "vitest";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { createDynamicTool } from "../../tools/base.js";
import { createCallTool } from "../../tools/call-tool.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ReadFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { StreamTurnParams } from "../llm/types.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolRound } from "./support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";

afterEach(() => vi.restoreAllMocks());

function open(readers: "both" | "file" | "result" = "both") {
  const toolRegistry = new ToolRegistry();
  const file = new ReadFileTool();
  if (readers !== "result") toolRegistry.register(file);
  if (readers !== "file") toolRegistry.register(createReadToolResultChunkTool());
  toolRegistry.register(createCallTool());
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, compactNewMainSessions: true, disableSessionPersistence: true,
  }));
  loop.initializeConversation();
  return { loop, toolRegistry, file };
}

describe("session result reads", () => {
  it.each(["file", "result"] as const)("preserves a scope with just the %s reader", (kind) => {
    const { loop } = open(kind);
    const scope = loop.resolveToolScope("");
    expect(scope.resultRead).toBe(true);
    expect(loop.rebuildToolSchemas(scope)).toEqual(loop.rebuildToolSchemas({ ...scope, resultRead: undefined }));
  });

  it.each(["read_file", "read_tool_result_chunk"])("does not combine a denied reader (%s)", pattern => {
    const { loop, toolRegistry } = open();
    toolRegistry.setDenyRules([{ pattern }]);
    const scope = loop.resolveToolScope("");
    const tools = loop.rebuildToolSchemas(scope);
    expect(tools.map(tool => tool.name)).not.toContain(pattern);
    expect(tools).toEqual(loop.rebuildToolSchemas({ ...scope, resultRead: undefined }));
  });

  it("shortens only shell annotations while retaining live host guidance and authority fields", () => {
    const { loop, toolRegistry } = open();
    const shell = new BashTool();
    const original = shell.description;
    let suffix = "";
    vi.spyOn(shell, "description", "get").mockImplementation(() => original + suffix);
    toolRegistry.register(shell);
    const scope = loop.resolveToolScope("");
    const compact = { ...scope, resultRead: undefined };
    const before = loop.rebuildToolSchemas(compact).find(s => s.name === "bash")!;
    const wire = loop.rebuildToolSchemas(scope).find(s => s.name === "bash")!;
    const plain = loop.rebuildToolSchemas({ ...compact, compactTools: undefined }).find(s => s.name === "bash")!;
    expect(before).toEqual(plain);
    expect(before.description).toBe(original);
    expect(wire.description).toContain("result.toolUseId");
    expect(wire.description).toContain("path and permission checks");
    expect(wire.description).toContain(original.slice(original.indexOf("Recursive copying")));
    const shape = (value: unknown) => JSON.stringify(value, (key, item) => key === "description" ? undefined : item);
    expect(shape(wire)).toBe(shape(before));
    for (const key of ["command", "executionMode", "justification"]) {
      expect(wire.inputSchema.properties[key]).toEqual(before.inputSchema.properties[key]);
    }
    for (const key of ["cwd", "timeoutSeconds", "run_in_background"]) {
      expect(JSON.stringify(wire.inputSchema.properties[key]).length).toBeLessThan(JSON.stringify(before.inputSchema.properties[key]).length);
    }
    expect(JSON.stringify(wire)).toBe(JSON.stringify(loop.rebuildToolSchemas(scope).find(s => s.name === "bash")));
    suffix = " Host commands require approval.";
    expect(wire.description.endsWith(suffix)).toBe(true);
    expect(before.description).toBe(original + suffix);
    toolRegistry.setDenyRules([{ pattern: "read_tool_result_chunk" }]);
    expect(loop.rebuildToolSchemas(scope).find(s => s.name === "bash")).toEqual(before);
  });

  it("does not change the registry or the older compact definition", () => {
    const { loop, toolRegistry } = open();
    const scope = loop.resolveToolScope("");
    const registry = JSON.stringify(toolRegistry.getToolSchemasForScope(scope));
    const legacy = { ...scope, resultRead: undefined };
    const before = JSON.stringify(loop.rebuildToolSchemas(legacy));
    const after = JSON.stringify(loop.rebuildToolSchemas(scope));
    expect(after).toContain("toolUseId");
    expect(after).not.toContain("read_tool_result_chunk");
    expect(after.length).toBeLessThan(before.length);
    expect(JSON.stringify(loop.rebuildToolSchemas(legacy))).toBe(before);
    expect(JSON.stringify(toolRegistry.getToolSchemasForScope(scope))).toBe(registry);
  });

  it.each([false, true])("routes large reads through the original authority and replays the written call (indirect %s)", async (indirect) => {
    const { loop, toolRegistry, file } = open();
    const fileRead = vi.spyOn(file, "execute");
    const content = JSON.stringify({ prefix: "가".repeat(50000), value: "SENTINEL", suffix: "😀".repeat(25000) });
    toolRegistry.register(createDynamicTool({
      name: "long_output", source: "builtin", category: "read", description: "Large output",
      jsonSchema: { type: "object", properties: {} }, isReadOnly: () => true,
      execute: async () => ({ output: content, isError: false }),
    }));
    const args = { result: { toolUseId: "large", query: "SENTINEL", maxChars: 500 } };
    const name = indirect ? "call_tool" : "read_file";
    const input = indirect ? { name: "read_file", arguments: args } : args;
    const provider = new ScriptedTurnProvider([
      toolRound("large", "long_output"),
      toolRound("find", name, input),
      toolRound("mixed", "read_file", { ...args, path: "private" }),
      toolRound("missing", "read_file", { result: { toolUseId: "another-session" } }),
      said("done"),
    ]);
    const requests = vi.spyOn(provider, "streamTurn");
    patchLoopProvider(provider);
    await loop.runTurn("find the marker", undefined, undefined, userKeyboardTurn());
    const sent = requests.mock.calls as unknown as [StreamTurnParams][];
    expect(sent).toHaveLength(5);
    const last = sent.at(-1)?.[0];
    if (!last) throw new Error("Missing final request");
    for (const [request] of sent) {
      expect(JSON.stringify(request.tools)).toBe(JSON.stringify(last.tools));
      expect(JSON.stringify(request.tools)).not.toContain("read_tool_result_chunk");
    }
    const rows = last.messages;
    expect(rows.find(m => m.role === "tool_result" && m.toolUseId === "large")?.content).toContain('Call read_file with {"result":{"toolUseId":');
    expect(rows).toContainEqual(expect.objectContaining({ role: "assistant", toolCalls: [expect.objectContaining({ id: "find", name, input })] }));
    const found = rows.find(m => m.role === "tool_result" && m.toolUseId === "find");
    expect(found).toMatchObject({ toolName: name });
    if (found?.role !== "tool_result") throw new Error("Missing result");
    expect(JSON.parse(found.content)).toMatchObject({ matchOffset: content.indexOf(args.result.query), found: true });
    for (const id of ["mixed", "missing"]) {
      expect(rows.find(m => m.role === "tool_result" && m.toolUseId === id)).toMatchObject({ isError: true });
    }
    expect(fileRead).not.toHaveBeenCalled();
    const history = loop.getHistory().getMessages();
    expect(history).toContainEqual(expect.objectContaining({ role: "tool_result", toolName: "read_tool_result_chunk", toolUseId: "find" }));
    expect(prepareMarkedToolResultsForWire(history, true)).toContainEqual(found);
  });
});
