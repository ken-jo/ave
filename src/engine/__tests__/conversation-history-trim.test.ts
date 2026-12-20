// Append and restore both enforce the tool-result size cap.
import { describe, expect, it } from "vitest";
import { ConversationHistory } from "../conversation-history.js";
import { MAX_SKILL_READ_RESULT_CHARS } from "../../main/skill-overlay.js";
import type { GenericMessage } from "../llm/types.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { MAX_TOOL_RESULT_TOKENS, MIN_TOOL_RESULT_TOKENS } from "../../shared/tool-result-trim.js";

const SMALL_CONTENT = "ok\nfine";
// About 27K tokens: over the ceiling, which is what restore measures an unmarked row against.
const CEILING_CONTENT = Array.from({ length: 1_600 }, (_, i) => `row ${i}: ${"x".repeat(60)}`).join("\n");
const OVERSIZE_CONTENT = Array.from({ length: 150 }, (_, i) => `row ${i}: ${"x".repeat(60)}`).join("\n");

// These cases pin marking at the floor, the cap of the smallest window.
function floorHistory(): ConversationHistory {
  const h = new ConversationHistory();
  h.setToolResultTokenCap(MIN_TOOL_RESULT_TOKENS);
  return h;
}

describe("ConversationHistory — Issue #902 tool_result cap", () => {
  it("marks meta.truncated on append for oversized tool_result", () => {
    const h = floorHistory();
    h.append({
      role: "tool_result",
      toolUseId: "t1",
      toolName: "index_documents",
      content: OVERSIZE_CONTENT,
    });
    const msg = h.getMessages()[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(msg.meta?.truncated).toBeDefined();
    expect(msg.meta!.truncated!.originalLines).toBe(150);
    // Keep content raw in memory for inspection; stub it only for sending or saving.
    expect(msg.content).toBe(OVERSIZE_CONTENT);
  });

  it("keeps a bounded skill read whole even past the token cap", () => {
    const h = floorHistory();
    const skillRead = `<ave-skill name="long-skill">\n${OVERSIZE_CONTENT}\n</ave-skill>`;
    expect(skillRead.length).toBeLessThanOrEqual(MAX_SKILL_READ_RESULT_CHARS);
    h.append({ role: "tool_result", toolUseId: "t1", toolName: "skill_load", content: skillRead });
    const msg = h.getMessages()[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(msg.meta?.truncated).toBeUndefined();
  });

  it("still caps a skill_load row that is not a bounded skill read", () => {
    const h = floorHistory();
    const forged = `<ave-skill name="x">\n${"y\n".repeat(MAX_SKILL_READ_RESULT_CHARS)}</ave-skill>`;
    h.append({ role: "tool_result", toolUseId: "t1", toolName: "skill_load", content: forged });
    h.append({ role: "tool_result", toolUseId: "t2", toolName: "skill_load", content: OVERSIZE_CONTENT });
    const [first, second] = h.getMessages() as Extract<GenericMessage, { role: "tool_result" }>[];
    expect(first.meta?.truncated).toBeDefined();
    expect(second.meta?.truncated).toBeDefined();
  });

  it("does not mark sub-cap tool_result", () => {
    const h = floorHistory();
    h.append({
      role: "tool_result",
      toolUseId: "t1",
      toolName: "bash",
      content: SMALL_CONTENT,
    });
    const msg = h.getMessages()[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(msg.meta?.truncated).toBeUndefined();
  });

  it("does not touch non-tool_result messages", () => {
    const h = floorHistory();
    h.append({ role: "user", content: OVERSIZE_CONTENT });
    h.append({ role: "assistant", content: OVERSIZE_CONTENT });
    const [u, a] = h.getMessages();
    expect((u as { meta?: { truncated?: unknown } }).meta?.truncated).toBeUndefined();
    expect((a as { meta?: { truncated?: unknown } }).meta?.truncated).toBeUndefined();
  });

  it("restore marks an unmarked rehydrated tool_result over the ceiling, whatever the cap", () => {
    const h = floorHistory();
    h.restore([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "index_documents", input: {} }],
      },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "index_documents",
        content: CEILING_CONTENT,
      },
    ]);
    const tr = h
      .getMessages()
      .find((m) => m.role === "tool_result") as Extract<GenericMessage, { role: "tool_result" }>;
    expect(tr.meta?.truncated).toBeDefined();
    expect(tr.meta!.truncated!.originalLines).toBe(1_600);
  });

  it("restore strips forged meta.serializedStub and re-derives from content (jsonl tamper defense)", () => {
    // Restore must strip forged serializedStub flags so they cannot bypass the cap.
    const h = floorHistory();
    h.restore([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "bash", input: {} }],
      },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "bash",
        content: SMALL_CONTENT,
        meta: { serializedStub: true },
      },
    ]);
    const tr = h
      .getMessages()
      .find((m) => m.role === "tool_result") as Extract<GenericMessage, { role: "tool_result" }>;
    expect(tr.meta?.serializedStub).toBeUndefined();
  });

  it("restore re-marks oversized content even if forged meta.truncated claims smaller size", () => {
    // Restore must re-measure size rather than trust persisted truncation metadata.
    const h = floorHistory();
    h.restore([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "index_documents", input: {} }],
      },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "index_documents",
        content: OVERSIZE_CONTENT,
        meta: {
          truncated: {
            originalLines: 5,
            originalTokens: 5,
            originalBytes: 5,
            trimmedAt: "1999-01-01T00:00:00.000Z",
          },
        },
      },
    ]);
    const tr = h
      .getMessages()
      .find((m) => m.role === "tool_result") as Extract<GenericMessage, { role: "tool_result" }>;
    expect(tr.meta!.truncated!.originalLines).toBe(150);
    expect(tr.meta!.truncated!.trimmedAt).not.toBe("1999-01-01T00:00:00.000Z");
  });

  it("restore preserves truncated marker on re-rehydrate (re-stamps trimmedAt — recompute invariant)", () => {
    // Restore re-stamps enforcement time; truncation and original size must remain invariant.
    const h = floorHistory();
    h.append({ role: "user", content: "hi" });
    h.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "t1", name: "index_documents", input: {} }],
    });
    h.append({
      role: "tool_result",
      toolUseId: "t1",
      toolName: "index_documents",
      content: OVERSIZE_CONTENT,
    });
    const trMsg = h
      .getMessages()
      .find((m) => m.role === "tool_result") as Extract<GenericMessage, { role: "tool_result" }>;
    const firstLines = trMsg.meta!.truncated!.originalLines;
    const firstBytes = trMsg.meta!.truncated!.originalBytes;
    const h2 = floorHistory();
    h2.restore(h.getMessages());
    const reTr = h2
      .getMessages()
      .find((m) => m.role === "tool_result") as Extract<GenericMessage, { role: "tool_result" }>;
    expect(reTr.meta?.truncated).toBeDefined();
    expect(reTr.meta!.truncated!.originalLines).toBe(firstLines);
    expect(reTr.meta!.truncated!.originalBytes).toBe(firstBytes);
  });
});

describe("ConversationHistory — per-model tool_result cap", () => {
  // About 10K tokens: over the floor, under the reference ceiling.
  const MID_CONTENT = Array.from({ length: 600 }, (_, i) => `row ${i}: ${"x".repeat(60)}`).join("\n");
  type ToolRow = Extract<GenericMessage, { role: "tool_result" }>;
  const toolRow = (h: ConversationHistory, id: string) =>
    h.getMessages().find((m) => m.role === "tool_result" && m.toolUseId === id) as ToolRow;

  it("uses the floor until a model round sets its own cap", () => {
    const h = new ConversationHistory();
    expect(h.getToolResultTokenCap()).toBe(MIN_TOOL_RESULT_TOKENS);
    h.append({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    expect(toolRow(h, "t1").meta?.truncated).toBeDefined();
  });

  it.each([undefined, "image-placeholder", "metadata-only"] as const)(
    "an in-place restore (%s) after the cap drops changes no row already appended",
    (declared) => {
      const h = new ConversationHistory();
      h.setToolResultTokenCap(MAX_TOOL_RESULT_TOKENS);
      h.append({ role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", input: {} }] });
      h.appendToolResult({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
      const before = prepareMarkedToolResultsForWire([...h.getMessages()]);
      // A model switch or a reported window lowers the cap; compaction, hooks and image eviction restore in place.
      h.setToolResultTokenCap(5_120);
      h.restore([...h.getMessages()], declared);
      expect(toolRow(h, "t1").meta?.truncated).toBeUndefined();
      expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(before);
      // A result appended after the drop is capped at the new cap.
      h.append({ role: "assistant", content: "", toolCalls: [{ id: "t2", name: "read_file", input: {} }] });
      h.appendToolResult({ role: "tool_result", toolUseId: "t2", toolName: "read_file", content: MID_CONTENT });
      expect(toolRow(h, "t2").meta?.truncated).toBeDefined();
    },
  );

  it("a resumed session keeps the marks and the whole rows the appending round chose", () => {
    const h = new ConversationHistory();
    h.setToolResultTokenCap(5_120);
    h.append({ role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", input: {} }, { id: "t2", name: "read_file", input: {} }] });
    h.appendToolResult({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    h.setToolResultTokenCap(MAX_TOOL_RESULT_TOKENS);
    h.appendToolResult({ role: "tool_result", toolUseId: "t2", toolName: "read_file", content: MID_CONTENT });
    expect(toolRow(h, "t1").meta?.truncated).toBeDefined();
    expect(toolRow(h, "t2").meta?.truncated).toBeUndefined();
    // A fresh loop restores before its first round sets a cap.
    const resumed = new ConversationHistory();
    resumed.restore(h.getMessages());
    expect(toolRow(resumed, "t1").meta?.truncated).toBeDefined();
    expect(toolRow(resumed, "t2").meta?.truncated).toBeUndefined();
  });

  it("keeps a result under a large window's cap whole and marks it under a small window's cap", () => {
    const big = new ConversationHistory();
    big.setToolResultTokenCap(MAX_TOOL_RESULT_TOKENS);
    big.append({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    expect(toolRow(big, "t1").meta?.truncated).toBeUndefined();

    const small = new ConversationHistory();
    small.setToolResultTokenCap(5_120);
    small.append({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    expect(toolRow(small, "t1").meta?.truncated?.originalLines).toBe(600);
  });

  it("restores the same marks under the same cap, so a reload sends the same rows", () => {
    const h = new ConversationHistory();
    h.setToolResultTokenCap(5_120);
    h.append({ role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", input: {} }, { id: "t2", name: "read_file", input: {} }] });
    h.appendToolResult({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    h.appendToolResult({ role: "tool_result", toolUseId: "t2", toolName: "read_file", content: SMALL_CONTENT });
    const h2 = new ConversationHistory();
    h2.setToolResultTokenCap(5_120);
    h2.restore(h.getMessages());
    expect(toolRow(h2, "t1").meta?.truncated?.originalBytes).toBe(toolRow(h, "t1").meta?.truncated?.originalBytes);
    expect(toolRow(h2, "t2").meta?.truncated).toBeUndefined();
  });

  it("refuses a cap outside the floor and ceiling", () => {
    const h = new ConversationHistory();
    for (const bad of [0, MIN_TOOL_RESULT_TOKENS - 1, MAX_TOOL_RESULT_TOKENS + 1, 1.5]) {
      expect(() => h.setToolResultTokenCap(bad)).toThrow(/tool result cap must be an integer/);
    }
    expect(h.getToolResultTokenCap()).toBe(MIN_TOOL_RESULT_TOKENS);
  });
});
