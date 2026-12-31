import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import type { GenericMessage } from "../llm/types.js";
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
