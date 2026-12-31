import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { recoverInterruptedTurn } from "../../memory/session-turn-journal.js";
import { currentHostTerminalTurn, runWithHostTerminalTurn } from "../../tools/host-terminal-turn.js";
import { makeFileBatchPart } from "../file-batch-wire.js";
import type { GenericMessage, ToolCallBlock } from "../llm/types.js";
import { genericToModelMessages } from "../llm/vercel/adapter.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { buildToolResultStrippedStub } from "../../shared/tool-result-stub.js";
import { ConversationHistory } from "../conversation-history.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

describe("prepareMarkedToolResultsForWire", () => {
  it("returns reference-equal when no tool_result is marked", () => {
    const messages: GenericMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok", toolCalls: [{ id: "t1", name: "search", input: {} }] },
      { role: "tool_result", toolUseId: "t1", toolName: "search", content: "raw output 200 chars".repeat(20) },
    ];
    const out = prepareMarkedToolResultsForWire(messages);
    expect(out).toBe(messages);
  });

  it("pairs each forwarded result with its own round when call ids repeat", () => {
    const id = "call_0";
    const read = { id, name: "read_tool_result_chunk", input: { toolUseId: "earlier" } };
    const fetch = { id, name: "web_fetch", input: {} };
    const result = { role: "tool_result" as const, toolUseId: id, content: "ok" };
    const messages: GenericMessage[] = [
      { role: "assistant", content: "", toolCalls: [fetch] },
      { ...result, toolName: fetch.name },
      { role: "assistant", content: "", toolCalls: [{ ...read, via: "read_file" }] },
      { ...result, toolName: read.name },
      { role: "assistant", content: "", toolCalls: [{ ...fetch, via: "call_tool" }] },
      { ...result, toolName: fetch.name },
      { role: "assistant", content: "", toolCalls: [read] },
      { ...result, toolName: read.name },
    ];
    const original = structuredClone(messages);
    expect(prepareMarkedToolResultsForWire(messages, true)).toMatchObject([
      { toolCalls: [fetch] }, { toolName: fetch.name },
      { toolCalls: [{ name: "read_file", input: { result: read.input } }] }, { toolName: "read_file" },
      { toolCalls: [{ name: "call_tool", input: { name: fetch.name, arguments: {} } }] }, { toolName: "call_tool" },
      { toolCalls: [read] }, { toolName: read.name },
    ]);
    expect(messages).toEqual(original);
  });

  it("resolves later targets on each projection and keeps forwarded calls paired without mutating history", () => {
    const messages: GenericMessage[] = [
      { role: "tool_result", toolUseId: "pointer", content: "unchanged", meta: { readPointerTo: "target" } },
      { role: "assistant", content: "", toolCalls: [{ id: "target", name: "read_file", input: { path: "a" }, via: "call_tool" }] },
      { role: "tool_result", toolUseId: "target", toolName: "read_file", content: "original" },
    ];
    const copy = structuredClone(messages);
    const first = prepareMarkedToolResultsForWire(messages);
    expect(first).toMatchObject([
      { content: "unchanged" },
      { toolCalls: [{ name: "call_tool", input: { name: "read_file", arguments: { path: "a" } } }] },
      { toolName: "call_tool" },
    ]);
    expect(messages).toEqual(copy);
    messages[2].meta = { compactedAt: "2026-05-08T00:00:00.000Z" };
    expect(prepareMarkedToolResultsForWire(messages)[0].content).toContain("summarized or cleared");
    expect(first[0].content).toBe("unchanged");
  });

  it("replaces marked tool_result content and excludes host metadata from the request", () => {
    const verbatim = "raw output 200 chars".repeat(50);
    const messages: GenericMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "search",
        content: verbatim,
        meta: { compactedAt: "2026-05-08T00:00:00.000Z" },
      },
    ];
    const out = prepareMarkedToolResultsForWire(messages);

    expect(out).not.toBe(messages);
    expect(out).toHaveLength(messages.length);

    const wireToolResult = out[1];
    expect(wireToolResult.role).toBe("tool_result");
    if (wireToolResult.role === "tool_result") {
      expect(wireToolResult.content).toContain("[tool_result stripped:");
      expect(wireToolResult.content).toContain("tool=search");
      expect(wireToolResult.content).toContain(`origLen=${verbatim.length}`);
      expect(wireToolResult.toolUseId).toBe("t1");
      expect(wireToolResult.toolName).toBe("search");
      expect(wireToolResult.meta).toBeUndefined();
    }

    const memoryToolResult = messages[1];
    if (memoryToolResult.role === "tool_result") {
      expect(memoryToolResult.content).toBe(verbatim);
      expect(memoryToolResult.content.length).toBe(verbatim.length);
      expect(memoryToolResult.meta?.serializedStub).toBeUndefined();
    }
  });

  it("preserves content while excluding host-only tool_result metadata", () => {
    const messages: GenericMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "search",
        content: "verbatim short content",
      },
      {
        role: "tool_result",
        toolUseId: "t2",
        toolName: "edit",
        content: "another verbatim — no compactedAt",
        meta: { lock: true },
      },
    ];
    const out = prepareMarkedToolResultsForWire(messages);
    expect(out).not.toBe(messages);
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toEqual({
      role: "tool_result",
      toolUseId: "t2",
      toolName: "edit",
      content: "another verbatim — no compactedAt",
    });
    expect(messages[2]?.meta).toEqual({ lock: true });
  });

  it("keeps an existing serialized stub while excluding its host metadata", () => {
    const messages: GenericMessage[] = [
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "search",
        content: "[tool_result stripped: tool=search, origLen=12345]",
        meta: { compactedAt: "2026-05-08T00:00:00.000Z", serializedStub: true },
      },
    ];
    const out = prepareMarkedToolResultsForWire(messages);
    expect(out).not.toBe(messages);
    expect(out[0]).not.toBe(messages[0]);
    expect(out[0]?.meta).toBeUndefined();
    expect(out[0]?.content).toBe("[tool_result stripped: tool=search, origLen=12345]");
  });

  it("false-positive guard — tool output starting with stub prefix still converted when serializedStub not set", () => {
    // Stub-like content without serializedStub metadata is still unprocessed tool output.
    const trickContent = "[tool_result stripped: this is real tool output, not a stub]";
    const messages: GenericMessage[] = [
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "search",
        content: trickContent,
        meta: { compactedAt: "2026-05-08T00:00:00.000Z" },
      },
    ];
    const out = prepareMarkedToolResultsForWire(messages);
    expect(out).not.toBe(messages);
    const wireMsg = out[0];
    if (wireMsg.role === "tool_result") {
      expect(wireMsg.content).toContain(`origLen=${trickContent.length}`);
      expect(wireMsg.meta).toBeUndefined();
    }
  });

  it("transforms only tool_result roles (user/assistant unchanged)", () => {
    const messages: GenericMessage[] = [
      {
        role: "user",
        content: "verbatim user message",
        meta: { compactedAt: "2026-05-08T00:00:00.000Z" },
      },
      {
        role: "assistant",
        content: "verbatim assistant message",
        meta: { compactedAt: "2026-05-08T00:00:00.000Z" },
      },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "search",
        content: "should be stubbed",
        meta: { compactedAt: "2026-05-08T00:00:00.000Z" },
      },
    ];
    const out = prepareMarkedToolResultsForWire(messages);

    expect(out[0].content).toBe("verbatim user message");
    expect(out[1].content).toBe("verbatim assistant message");
    const wireToolResult = out[2];
    if (wireToolResult.role === "tool_result") {
      expect(wireToolResult.content).toContain("[tool_result stripped:");
    }
  });
});

describe("stripped tool-result stub across a session resume", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await cleanupTmpDir(dir);
    dir = undefined;
  });

  it("sends the same wire bytes before and after the session is saved, reloaded and restored", async () => {
    dir = mkdtempSync(join(tmpdir(), "ave-wire-resume-"));
    const sessionId = "7c0f5a52-41f4-4d55-9d38-0a5fb4c1c0a1";
    const mm = new MemoryManager({ aveDir: dir });
    const live: GenericMessage[] = [
      { role: "user", content: "read it" },
      { role: "assistant", content: "", toolCalls: [{ id: "toolu_r1", name: "read_file", input: { path: "a.txt" } }] },
      { role: "tool_result", toolUseId: "toolu_r1", toolName: "read_file", content: "r".repeat(2583), meta: { compactedAt: "2026-05-19T00:00:00.000Z" } },
      { role: "assistant", content: "done" },
    ];
    const wireContent = (messages: GenericMessage[]): string | undefined => {
      const row = prepareMarkedToolResultsForWire(messages).find((message) => message.role === "tool_result");
      return row?.role === "tool_result" ? row.content : undefined;
    };
    const before = wireContent(live);
    expect(before).toBe(buildToolResultStrippedStub("toolu_r1", "read_file", 2583));

    await mm.sessions.saveSession(sessionId, live);
    const loaded = mm.sessions.loadSession(sessionId);
    expect(loaded).not.toBeNull();
    const history = new ConversationHistory();
    // Persisted rows are untyped JSON; resume normalizes them before restore, which this fixture does not need.
    history.restore((loaded ?? []) as GenericMessage[]);
    expect(wireContent(history.getMessages())).toBe(before);
  });

  it("still re-stubs real tool output that only starts like a stub", () => {
    const trick = "[tool_result stripped: tool=read_file, origLen=12] and then real output";
    const out = prepareMarkedToolResultsForWire([
      { role: "tool_result", toolUseId: "t1", toolName: "read_file", content: trick, meta: { compactedAt: "2026-05-08T00:00:00.000Z" } },
    ]);
    expect(out[0]).toMatchObject({ content: buildToolResultStrippedStub("t1", "read_file", trick.length) });
  });
});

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
  it("marks each incoming result as external and only groups already held rows on send", async () => {
    const history = new ConversationHistory();
    const calls = readers();
    history.append({ role: "assistant", content: "", toolCalls: calls });
    const sessionId = "pane";
    for (const index of [1, 0]) {
      await runWithHostTerminalTurn({ sessionId, turnId: `append-${index}` }, async () => {
        const turn = currentHostTerminalTurn(sessionId);
        if (!turn) throw new Error("Missing terminal turn");
        expect(turn.externalContentSeen()).toBe(false);
        history.appendToolResult(index === 0 ? reply(calls[0], "first") : { ...reply(calls[1], "denied"), isError: true });
        expect(turn.externalContentSeen()).toBe(true);
      });
    }
    await runWithHostTerminalTurn({ sessionId, turnId: "replay" }, async () => {
      const before = structuredClone(history.getMessages());
      const sent = wire([...history.getMessages()]);
      expect(sent[1]).toEqual({
        role: "tool_result", toolUseId: "parent", toolName: "read", isError: true,
        content: '{"items":[{"index":0,"ok":true,"content":"first"},{"index":1,"ok":false,"content":"denied"}]}',
      });
      expect(history.getMessages()).toEqual(before);
      expect(currentHostTerminalTurn(sessionId)?.externalContentSeen()).toBe(false);
    });
  });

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
