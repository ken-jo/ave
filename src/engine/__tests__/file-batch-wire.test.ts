import { describe, expect, it } from "vitest";
import { recoverInterruptedTurn } from "../../memory/session-turn-journal.js";
import { buildToolResultStrippedStub } from "../../shared/tool-result-stub.js";
import { ConversationHistory } from "../conversation-history.js";
import { makeFileBatchPart } from "../file-batch-wire.js";
import type { GenericMessage, ToolCallBlock } from "../llm/types.js";
import { genericToModelMessages } from "../llm/vercel/adapter.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";

type Result = Extract<GenericMessage, { role: "tool_result" }>;
const read = { id: "parent", name: "read", input: { items: [
  { path: "notes.txt", mode: "file" }, { mode: "document", selection: { rowCount: 2, kind: "sheet" }, path: "sample.xlsx" },
] } };
function children(parent: ToolCallBlock, tools: Omit<ToolCallBlock, "id">[]): ToolCallBlock[] {
  return tools.map((child, index) => ({
    ...child, id: `${parent.id}-${index}`, fileBatch: makeFileBatchPart(parent, index, child),
  }));
}
function readers() {
  return children(read, [
    { name: "read_file", input: { path: "notes.txt", offset: 0, limit: 200 } },
    { name: "read_document", input: { path: "sample.xlsx", selection: { kind: "sheet", sheet: 0, rowCount: 2, columnCount: 10 } } },
  ]);
}
function reply(call: ToolCallBlock, content = "ok"): Result {
  return { role: "tool_result", toolUseId: call.id, toolName: call.name, content };
}
const wire = (rows: GenericMessage[]) => prepareMarkedToolResultsForWire(rows, true, true);

describe("file calls on the provider wire", () => {
  it("restores the original call positions, keys and arguments around signed blocks and separate tool calls", () => {
    const edit = { id: "change", name: "edit", input: { items: [
      { edits: [{ newText: "next", oldText: "before" }], path: "notes.txt" },
      { path: "other.txt", edits: [{ oldText: "old", newText: "new" }, { newText: "c", oldText: "b", replaceAll: true }] },
    ] } };
    const edits = children(edit, [
      { name: "edit_file", input: { path: "notes.txt", oldText: "before", newText: "next", replaceAll: false } },
      { name: "multi_edit", input: { path: "other.txt", replacements: [
        { oldText: "old", newText: "new", replaceAll: false }, { oldText: "b", newText: "c", replaceAll: true },
      ] } },
    ]);
    const ordinary = { id: "third", name: "web_fetch", input: { url: "fixture" }, via: "call_tool" as const };
    const calls = [...readers(), ordinary, ...edits];
    const thinkingBlocks = [{ thinking: "fixture", signature: "signed", textBefore: 1, callsBefore: 1 }];
    const rows: GenericMessage[] = [
      { role: "assistant", content: "ab", toolCalls: calls, thinkingBlocks },
      ...calls.map((call, index) => reply(call, String(index))).reverse(),
    ];
    const original = structuredClone(rows);
    const expected: GenericMessage = { role: "assistant", content: "ab", thinkingBlocks, toolCalls: [
      read, { id: "third", name: "call_tool", input: { name: "web_fetch", arguments: ordinary.input } }, edit,
    ] };
    const sent = wire(JSON.parse(JSON.stringify(rows)));
    expect(JSON.stringify(sent[0])).toBe(JSON.stringify({ ...rows[0], toolCalls: expected.toolCalls }));
    expect(genericToModelMessages(sent)[0]).toEqual(genericToModelMessages([expected])[0]);
    expect(sent.slice(1)).toMatchObject([
      { toolUseId: "parent", toolName: "read" }, { toolUseId: "third", toolName: "call_tool" }, { toolUseId: "change", toolName: "edit" },
    ]);
    expect(JSON.parse(String(sent[1].content)).items.map((item: Result) => item.content)).toEqual(["0", "1"]);
    expect(wire(sent)).toEqual(sent);
    expect(rows).toEqual(original);
  });

  it.each([
    ["write", "write_file", { path: "a", content: "text in the file" }],
    ["move", "move_file", { destinationPath: "b", sourcePath: "a" }],
    ["delete", "delete_file", { path: "a" }],
    ["copy", "copy_path", { sourcePath: "a", destinationPath: "b" }],
    ["open", "open_document", { path: "a.pdf" }],
  ] as const)("replays %s without copying paths or file contents into metadata", (name, target, item) => {
    const parent = { id: "model", name, input: { items: [item] } };
    const [child] = children(parent, [{ name: target, input: name === "move" ? { ...item, overwrite: false } : item }]);
    expect(child.fileBatch).toEqual({ id: "model", index: 0, count: 1, name, keys: Object.keys(item) });
    expect(wire([{ role: "assistant", content: "", toolCalls: [child] }, reply(child)])[0]).toMatchObject({ toolCalls: [parent] });
  });

  it("restores shell dialect selection without changing ordinary output, even across reused IDs", () => {
    const rows: GenericMessage[] = [];
    for (const interpreter of ["bash", "powershell"]) {
      const parent = { id: "shell1", name: "shell", input: { command: "echo hi", interpreter } };
      const [call] = children(parent, [{ name: interpreter, input: { command: "echo hi" } }]);
      rows.push({ role: "assistant", content: "", toolCalls: [call] }, reply(call, "hi"));
    }
    expect(wire(rows)).toMatchObject([
      { toolCalls: [{ id: "shell1", name: "shell", input: { interpreter: "bash" } }] },
      { toolUseId: "shell1", toolName: "shell", content: "hi" },
      { toolCalls: [{ id: "shell1", name: "shell", input: { interpreter: "powershell" } }] },
      { toolUseId: "shell1", toolName: "shell", content: "hi" },
    ]);
  });

  it("keeps completed work and reports interrupted siblings in order without repeating side effects", () => {
    const calls = readers();
    const rows = [{ role: "assistant", content: "", toolCalls: calls }, reply(calls[1], "finished")];
    const resumed = recoverInterruptedTurn(rows, { v: 1, startedAt: 1 }, key => key, { toolResultUnknown: "unknown" });
    const result = wire(resumed as GenericMessage[]);
    expect(result[1]).toMatchObject({ toolUseId: "parent", isError: true });
    expect(JSON.parse(String(result[1].content)).items).toEqual([
      { index: 0, ok: false, content: "unknown" }, { index: 1, ok: true, content: "finished" },
    ]);
    expect(result[2]).toMatchObject({ meta: { interrupted: true } });
  });

  it("uses child IDs for long result recovery and leaves literal file text intact", () => {
    const calls = readers();
    const history = new ConversationHistory();
    history.append({ role: "assistant", content: "", toolCalls: calls });
    const literal = buildToolResultStrippedStub(calls[1].id, calls[1].name, 123);
    history.appendToolResult(reply(calls[1], literal));
    const row = history.appendToolResult(reply(calls[0], "original ".repeat(200)));
    history.markToolResultStubbed(row, "round-budget");
    const sent = wire([...history.getMessages()]);
    const [first, second] = JSON.parse(String(sent[1].content)).items;
    expect(first.content).toContain('Call read with {"items":[{"mode":"result","toolUseId":"parent-0"}]}');
    expect(second.content).toBe(literal);
    expect(wire(sent)).toEqual(sent);
  });

  it.each([
    ["view_image", { path: "a.png", mode: "image" }, { path: "a.png" }],
    ["read_document", { path: "a.pdf", mode: "document", selection: { kind: "page", includeImage: true } },
      { path: "a.pdf", selection: { kind: "page", page: 1, includeImage: true } }],
  ] as const)("correlates a single %s image with the exact child", (name, item, input) => {
    const image = { mimeType: "image/png", data: "fixture" };
    const parent = { id: "vision", name: "read", input: { items: [read.input.items[0], item] } };
    const calls = children(parent, [readers()[0], { name, input }]);
    const assistant = { role: "assistant" as const, content: "", toolCalls: calls };
    const sent = wire([assistant, { ...reply(calls[1]), image }, reply(calls[0])]);
    expect(sent[1]).toMatchObject({ toolUseId: "vision", image });
    expect(JSON.parse(String(sent[1].content)).items[1].image).toBe(true);
    expect(() => wire([assistant, reply(calls[1]), { ...reply(calls[0]), image }])).toThrow("file-batch:invalid-history");
  });

  it("round-trips an earlier child result lookup without treating its ID as the current parent", () => {
    const parent = { id: "lookup", name: "read", input: { items: [{ toolUseId: "parent-0", mode: "result" }] } };
    const [call] = children(parent, [
      { name: "read_tool_result_chunk", input: { toolUseId: "parent-0", offset: 0, maxChars: 3000 } },
    ]);
    call.id = parent.id;
    const rows: GenericMessage[] = [
      { role: "assistant", content: "", toolCalls: [call] },
      { ...reply(call, "held"), meta: { compactedAt: "2026-10-05" } },
    ];
    const [request, result] = wire(rows);
    expect(request).toMatchObject({ toolCalls: [parent] });
    expect(result).toMatchObject({ toolUseId: parent.id });
    expect(JSON.parse(String(result.content)).items[0].content).toContain('call read with {"items":[{"mode":"result","toolUseId":"lookup"}]}');
  });

  it("retains omitted shell dialects and alternate argument order without storing command values twice", () => {
    const parent = { id: "single", name: "shell", input: { cwd: ".", command: "echo hello" } };
    const [call] = children(parent, [{ name: "bash", input: { command: "echo hello", cwd: "." } }]);
    expect(call.fileBatch).toEqual({ id: parent.id, name: parent.name, keys: ["cwd", "command"], count: 1, index: 0 });
    const [request] = wire([{ role: "assistant", content: "", toolCalls: [call] }, reply(call)]);
    expect(request).toMatchObject({ toolCalls: [parent] });
  });

  it("refuses an ambiguous replay instead of correlating unrelated results", () => {
    const calls = readers();
    const row = { role: "assistant" as const, content: "", toolCalls: calls };
    for (const results of [
      [reply(calls[0])],
      [reply(calls[1]), reply(calls[1])],
      [reply(calls[0]), { ...reply(calls[1]), toolName: "write_file" }],
    ]) expect(() => wire([row, ...results])).toThrow("file-batch:invalid-history");
    expect(() => wire([{ ...row, toolCalls: [...calls].reverse() }, ...calls.map(call => reply(call))])).toThrow("file-batch:invalid-history");
  });
});
