// History caps are opt-in; token preflight and compaction control context size.
import { describe, expect, it } from "vitest";
import { ConversationHistory } from "../conversation-history.js";
import type { GenericMessage } from "../llm/types.js";

function withoutRuntimeMeta(messages: ReadonlyArray<GenericMessage>) {
  return messages.map((message) => {
    const { meta, ...rest } = message;
    if (!meta) return rest;
    const {
      createdAt: _createdAt,
      messageId: _messageId,
      turnSummary: _turnSummary,
      ...stableMeta
    } = meta;
    return Object.keys(stableMeta).length > 0 ? { ...rest, meta: stableMeta } : rest;
  });
}

describe("ConversationHistory.appendToolResult", () => {
  it("keeps the declared order across early, late, unknown and repeated call ids", () => {
    const h = new ConversationHistory();
    h.append({
      role: "assistant", content: "",
      toolCalls: ["a", "b", "c", "d", "e"].map((id) => ({ id, name: "read_file", input: {} })),
    });
    for (const id of ["c", "a", "b", "d", "e", "unknown", "b"]) {
      h.appendToolResult({ role: "tool_result", toolUseId: id, content: id });
    }
    expect(h.getMessages().slice(1).map((row) => row.content)).toEqual(["a", "b", "b", "c", "d", "e", "unknown"]);
    h.append({
      role: "assistant", content: "",
      toolCalls: ["a", "b", "a"].map((id) => ({ id, name: "read_file", input: {} })),
    });
    for (const id of ["b", "a"]) h.appendToolResult({ role: "tool_result", toolUseId: id, content: id });
    expect(h.getMessages().slice(-2).map((row) => row.content)).toEqual(["a", "b"]);
  });
});

describe("ConversationHistory.getCapacityRemaining", () => {
  it("returns the full cap for an empty history", () => {
    const h = new ConversationHistory({ maxMessages: 10 });
    expect(h.getCapacityRemaining()).toBe(10);
  });

  it("decreases by one per append until cap", () => {
    const h = new ConversationHistory({ maxMessages: 3 });
    h.append({ role: "user", content: "1" });
    expect(h.getCapacityRemaining()).toBe(2);
    h.append({ role: "user", content: "2" });
    expect(h.getCapacityRemaining()).toBe(1);
    h.append({ role: "user", content: "3" });
    expect(h.getCapacityRemaining()).toBe(0);
  });

  it("never goes negative even if trim leaves length === maxMessages", () => {
    const h = new ConversationHistory({ maxMessages: 2 });
    h.append({ role: "user", content: "1" });
    h.append({ role: "user", content: "2" });
    h.append({ role: "user", content: "3" });
    expect(h.length).toBe(2);
    expect(h.getCapacityRemaining()).toBe(0);
  });

  it("does not impose a message-count cap by default", () => {
    const h = new ConversationHistory();
    expect(h.getCapacityRemaining()).toBe(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 60; i++) {
      h.append({ role: "user", content: `message ${i}` });
    }
    expect(h.length).toBe(60);
    expect(h.getCapacityRemaining()).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("ConversationHistory.removeExact", () => {
  it("removes only the append-returned message and preserves later notices", () => {
    const h = new ConversationHistory();
    const injected = h.append({ role: "user", content: "transient guidance" });
    h.append({ role: "assistant", content: "provider error" });

    expect(h.removeExact({ role: "user", content: "transient guidance" })).toBe(false);
    expect(h.removeExact(injected)).toBe(true);
    expect(h.removeExact(injected)).toBe(false);
    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "assistant", content: "provider error" },
    ]);
  });
});

describe("ConversationHistory tool-call invariant", () => {
  it("drops orphan tool_result messages after capacity trim", () => {
    const h = new ConversationHistory({ maxMessages: 3 });
    h.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "web_search", input: {} }],
    });
    h.append({
      role: "tool_result",
      toolUseId: "call-1",
      toolName: "web_search",
      content: "result",
    });
    h.append({ role: "assistant", content: "answer" });
    h.append({ role: "user", content: "next" });

    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "assistant", content: "answer" },
      { role: "user", content: "next" },
    ]);
  });

  it("repairs loaded sessions with orphan tool_result before they reach the provider", () => {
    const h = new ConversationHistory();
    h.restore([
      {
        role: "tool_result",
        toolUseId: "missing-call",
        toolName: "web_search",
        content: "orphan",
      },
      {
        role: "assistant",
        content: "visible text",
        toolCalls: [{ id: "unanswered-call", name: "web_fetch", input: {} }],
      },
      {
        role: "assistant",
        content: "final",
      },
    ]);

    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "assistant", content: "visible text" },
      { role: "assistant", content: "final" },
    ]);
  });

  it("does not keep an assistant tool call when its only result appeared before the call", () => {
    const h = new ConversationHistory();
    h.restore([
      {
        role: "tool_result",
        toolUseId: "out-of-order-call",
        toolName: "web_fetch",
        content: "result before call",
      },
      {
        role: "assistant",
        content: "visible text",
        toolCalls: [{ id: "out-of-order-call", name: "web_fetch", input: {} }],
      },
    ]);

    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "assistant", content: "visible text" },
    ]);
  });

  it("does not remove an in-flight assistant tool call while results are still being appended", () => {
    const h = new ConversationHistory({ maxMessages: 3 });
    h.append({ role: "user", content: "older" });
    h.append({ role: "assistant", content: "older answer" });
    h.append({
      role: "assistant",
      content: "calling tools",
      toolCalls: [
        { id: "call-1", name: "tool_a", input: {} },
        { id: "call-2", name: "tool_b", input: {} },
      ],
    });

    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "user", content: "older" },
      { role: "assistant", content: "older answer" },
      {
        role: "assistant",
        content: "calling tools",
        toolCalls: [
          { id: "call-1", name: "tool_a", input: {} },
          { id: "call-2", name: "tool_b", input: {} },
        ],
      },
    ]);

    h.append({
      role: "tool_result",
      toolUseId: "call-1",
      toolName: "tool_a",
      content: "A",
    });

    expect(withoutRuntimeMeta(h.getMessages())).toEqual([
      { role: "assistant", content: "older answer" },
      {
        role: "assistant",
        content: "calling tools",
        toolCalls: [
          { id: "call-1", name: "tool_a", input: {} },
          { id: "call-2", name: "tool_b", input: {} },
        ],
      },
      {
        role: "tool_result",
        toolUseId: "call-1",
        toolName: "tool_a",
        content: "A",
      },
    ]);
  });
});

// Restore must re-mint invalid or duplicate row identities from writable history.
describe("ConversationHistory.restore — row identity", () => {
  const idsOf = (h: ConversationHistory) => h.getMessages().map((m) => m.meta?.messageId);

  it("keeps a usable identity the file already carried", () => {
    const h = new ConversationHistory();
    h.restore([
      { role: "user", content: "q", meta: { messageId: "row-from-disk" } },
    ] as GenericMessage[]);
    expect(idsOf(h)).toEqual(["row-from-disk"]);
  });

  it("re-mints when two rows answer to one identity", () => {
    const h = new ConversationHistory();
    h.restore([
      { role: "user", content: "q1", meta: { messageId: "duplicate" } },
      { role: "user", content: "q2", meta: { messageId: "duplicate" } },
    ] as GenericMessage[]);

    const ids = idsOf(h);
    expect(ids[0]).toBe("duplicate");
    expect(ids[1]).not.toBe("duplicate");
    expect(typeof ids[1]).toBe("string");
  });

  it("re-mints an identity that is not a non-empty string", () => {
    const h = new ConversationHistory();
    h.restore([
      { role: "user", content: "q1", meta: { messageId: 7 } },
      { role: "user", content: "q2", meta: { messageId: "" } },
    ] as unknown as GenericMessage[]);

    for (const id of idsOf(h)) {
      expect(typeof id).toBe("string");
      expect(id).not.toBe("");
    }
    expect(idsOf(h)[0]).not.toBe(7);
  });

  it("gives every row of a session written before identities existed its own", () => {
    const h = new ConversationHistory();
    h.restore([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ] as GenericMessage[]);

    const ids = idsOf(h);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });
});

describe("ConversationHistory sent rows", () => {
  it("keeps the last owner of a duplicate ID when inserting before it, without changing the request prefix", () => {
    const h = new ConversationHistory();
    const start = h.append({
      role: "assistant", content: "",
      toolCalls: ["a", "b"].map((id) => ({ id, name: "read_file", input: {} })),
    });
    const prefix = h.noteRequestSent([start], true)?.heldRows ?? [];
    const second = h.appendToolResult({ role: "tool_result", toolUseId: "b", content: "B", meta: { messageId: "same" } });
    const first = h.appendToolResult({ role: "tool_result", toolUseId: "a", content: "A", meta: { messageId: "same" } });
    h.append({ role: "assistant", content: "done" });
    expect(h.getMessages().slice(1, 3)).toEqual([first, second]);
    expect(h.holdsUnchanged(prefix)).toBe(true);
    expect(() => h.updateRowMeta(first, { displayText: "stale" })).toThrow(/not held/);
    h.updateRowMeta(second, { displayText: "current" });
  });

  it("rechecks the index after a metadata edit changes a row ID", () => {
    const h = new ConversationHistory();
    const row = h.append({ role: "user", content: "first" });
    const prefix = h.noteRequestSent([row], true)?.heldRows ?? [];
    h.updateRowMeta(row, { messageId: "changed" });
    h.append({ role: "assistant", content: "next" });
    expect(h.holdsUnchanged(prefix)).toBe(false);
    h.updateRowMeta(row, { displayText: "current" });
  });

  it("keeps only the replacement under a reused id when append evicts its predecessor", () => {
    const h = new ConversationHistory({ maxMessages: 1 });
    const previous = h.append({ role: "user", content: "before", meta: { messageId: "reuse" } });
    const oldPrefix = h.noteRequestSent([previous], true)?.heldRows ?? [];
    const next = h.append({ role: "user", content: "after", meta: { messageId: "reuse" } });
    expect(h.getMessages()).toEqual([next]);
    expect(h.holdsUnchanged(oldPrefix)).toBe(false);
    expect(() => h.updateRowMeta(previous, { displayText: "stale" })).toThrow(/not held/);
    const newPrefix = h.noteRequestSent([next], true)?.heldRows ?? [];
    expect(newPrefix).toHaveLength(1);
    expect(h.holdsUnchanged(newPrefix)).toBe(true);
    h.updateRowMeta(next, { displayText: "new" });
    expect(h.holdsUnchanged(newPrefix)).toBe(false);
  });

  it("does not carry sent ids or prefix identity into another session with matching row ids", () => {
    const h = new ConversationHistory();
    const first = h.append({ role: "user", content: "same" });
    const prefix = h.noteRequestSent([first], true)?.heldRows ?? [];
    expect(h.wasSent(first)).toBe(true);
    h.clearSessionHistory();
    h.restore([first]);
    expect(h.holdsUnchanged(prefix)).toBe(false);
    expect(h.wasSent(first)).toBe(false);
    expect(() => h.updateRowMeta(first, { displayText: "stale" })).toThrow(/not held/);
  });

  it.each(["clear", "replace", "truncate", "trim"] as const)(
    "keeps prefix evidence free of transcript content and rejects retired rows after %s", (action) => {
      const h = new ConversationHistory({ maxMessages: 1 });
      const original = h.append({ role: "user", content: "retired transcript body" });
      const snapshot = h.noteRequestSent([original], true)?.heldRows ?? [];
      expect(snapshot).toHaveLength(1);
      expect(JSON.stringify(snapshot)).not.toContain(original.content);
      if (action === "clear") h.clear();
      if (action === "replace") h.restore([{ role: "user", content: "summary" }]);
      if (action === "truncate") h.truncate(0);
      if (action === "trim") h.append({ role: "user", content: "new" });

      expect(h.holdsUnchanged(snapshot)).toBe(false);
      expect(h.noteRequestSent([original], true)?.heldRows).toHaveLength(0);
      expect(() => h.updateRowMeta(original, { displayText: "stale" })).toThrow(/not held/);
      h.restore([original]);
      expect(h.holdsUnchanged(snapshot)).toBe(false);
      const restored = h.getMessages();
      expect(restored.every(row => h.wasSent(row))).toBe(true);
      const fresh = h.noteRequestSent(restored, true)?.heldRows ?? [];
      expect(fresh).toHaveLength(1);
      expect(h.holdsUnchanged(fresh)).toBe(true);
    },
  );

  it("captures held rows in request order and covers every projected message and schedule key", () => {
    const h = new ConversationHistory();
    const first = h.append({ role: "user", content: "first" });
    const removed = h.append({ role: "assistant", content: "retired" });
    const last = h.append({ role: "user", content: "last" });
    const late = h.append({ role: "assistant", content: "added after assembly" });
    h.removeExact(removed);
    const prefix = h.noteRequestSent([
      { role: "user", content: "host instructions" },
      { role: "user", content: "scheduled", meta: { scheduleRunId: "scheduled" } },
      { ...last, meta: { ...last.meta, scheduleRunId: "also-held" } },
      removed, first, first,
    ], true);
    expect([...(prefix?.coveredKeys ?? [])]).toEqual([
      "run:scheduled", `id:${last.meta.messageId}`, "run:also-held",
      `id:${removed.meta.messageId}`, `id:${first.meta.messageId}`,
    ]);
    expect([first, removed, last, late].map(row => h.wasSent(row))).toEqual([true, false, true, false]);
    const snapshot = prefix?.heldRows ?? [];
    expect(snapshot).toHaveLength(3);
    expect(h.holdsUnchanged(snapshot)).toBe(true);
    h.removeExact(late);
    expect(h.holdsUnchanged(snapshot)).toBe(true);
    h.updateRowMeta(first, { displayText: "changed" });
    expect(h.holdsUnchanged(snapshot)).toBe(false);
  });

  it("invalidates a captured prefix after removal and marks prefill rows without collecting a prefix", () => {
    const h = new ConversationHistory();
    const first = h.append({ role: "user", content: "first" });
    const snapshot = h.noteRequestSent([{ ...first }], true)?.heldRows ?? [];
    expect(snapshot).toHaveLength(1);
    const second = h.append({ role: "assistant", content: "partial" });
    expect(h.noteRequestSent([second], false)).toBeUndefined();
    expect(h.wasSent(second)).toBe(true);
    expect(h.holdsUnchanged(snapshot)).toBe(true);
    h.removeExact(first);
    expect(h.holdsUnchanged(snapshot)).toBe(false);
  });

  it("marks only the rows a request carried, and keeps the marks across clear and restore", () => {
    const h = new ConversationHistory();
    const carried = h.append({ role: "user", content: "question" });
    const request = h.getMessages();
    // A row appended after the request was assembled was not sent with it.
    const late = h.append({ role: "user", content: "late hook context" });
    h.noteRequestSent(request);
    expect(h.wasSent(carried)).toBe(true);
    expect(h.wasSent(late)).toBe(false);

    const rows = h.getMessages().map((row) => ({ ...row, meta: { ...row.meta } }));
    h.clear();
    h.restore(rows);
    const [first, second] = h.getMessages();
    expect(first && h.wasSent(first)).toBe(true);
    expect(second && h.wasSent(second)).toBe(false);
  });
});
