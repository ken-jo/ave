// Append and restore both enforce the tool-result size cap.
import { describe, expect, it } from "vitest";
import { ConversationHistory } from "../conversation-history.js";
import { MAX_SKILL_READ_RESULT_CHARS } from "../../main/skill-overlay.js";
import type { GenericMessage } from "../llm/types.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { estimateTokens } from "../../shared/token-estimate.js";
import { MAX_TOOL_RESULT_TOKENS, MIN_TOOL_RESULT_TOKENS } from "../../shared/tool-result-trim.js";

const SMALL_CONTENT = "ok\nfine";
// About 27K tokens: over the ceiling, which is what restore measures an unmarked row against.
const CEILING_CONTENT = Array.from({ length: 1_600 }, (_, i) => `row ${i}: ${"x".repeat(60)}`).join("\n");
const OVERSIZE_CONTENT = Array.from({ length: 150 }, (_, i) => `row ${i}: ${"x".repeat(60)}`).join("\n");

// These cases pin marking at the floor, the cap of the smallest window.
function floorHistory(): ConversationHistory {
  const h = new ConversationHistory();
  h.setToolResultCaps({ perResult: MIN_TOOL_RESULT_TOKENS, perRound: MIN_TOOL_RESULT_TOKENS });
  return h;
}

// These rows carry no thinking, so the route's thinking rule does not change what is stubbed.
const NO_THINKING = { prefixCheckedThinking: true };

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
  const setCap = (h: ConversationHistory, perResult: number, perRound = Math.max(perResult, 200_000)) =>
    h.setToolResultCaps({ perResult, perRound });
  const callRound = (h: ConversationHistory, ids: string[]) =>
    h.append({ role: "assistant", content: "", toolCalls: ids.map((id) => ({ id, name: "read_file", input: {} })) });
  const result = (h: ConversationHistory, id: string, content: string) =>
    h.appendToolResult({ role: "tool_result", toolUseId: id, toolName: "read_file", content });

  it("uses the floor until a model round sets its own cap", () => {
    const h = new ConversationHistory();
    expect(h.getToolResultCaps()).toEqual({ perResult: MIN_TOOL_RESULT_TOKENS, perRound: MIN_TOOL_RESULT_TOKENS });
    h.append({ role: "tool_result", toolUseId: "t1", toolName: "read_file", content: MID_CONTENT });
    expect(toolRow(h, "t1").meta?.truncated).toBeDefined();
  });

  it("keeps a result under a large window's cap whole and marks it under a small window's cap", () => {
    const big = new ConversationHistory();
    setCap(big, MAX_TOOL_RESULT_TOKENS);
    result(big, "t1", MID_CONTENT);
    expect(toolRow(big, "t1").meta?.truncated).toBeUndefined();

    const small = new ConversationHistory();
    setCap(small, 5_120);
    result(small, "t1", MID_CONTENT);
    expect(toolRow(small, "t1").meta?.truncated?.originalLines).toBe(600);
  });

  it("restores the same marks under the same cap, so a reload sends the same rows", () => {
    const h = new ConversationHistory();
    setCap(h, 5_120);
    callRound(h, ["t1", "t2"]);
    result(h, "t1", MID_CONTENT);
    result(h, "t2", SMALL_CONTENT);
    const h2 = new ConversationHistory();
    setCap(h2, 5_120);
    h2.restore(h.getMessages());
    expect(toolRow(h2, "t1").meta?.truncated?.originalBytes).toBe(toolRow(h, "t1").meta?.truncated?.originalBytes);
    expect(toolRow(h2, "t2").meta?.truncated).toBeUndefined();
  });

  it("a resumed session on the same window sends the rows it sent before", () => {
    const h = new ConversationHistory();
    setCap(h, MAX_TOOL_RESULT_TOKENS);
    callRound(h, ["t1"]);
    result(h, "t1", MID_CONTENT);
    const before = prepareMarkedToolResultsForWire([...h.getMessages()]);
    // A fresh loop restores before its first round sets the window's cap.
    const resumed = new ConversationHistory();
    resumed.restore(h.getMessages());
    setCap(resumed, MAX_TOOL_RESULT_TOKENS);
    expect(toolRow(resumed, "t1").meta?.truncated).toBeUndefined();
    expect(prepareMarkedToolResultsForWire([...resumed.getMessages()])).toEqual(before);
  });

  it("a switch to a smaller window marks held rows over the new cap once; switching back un-marks nothing", () => {
    const h = new ConversationHistory();
    setCap(h, MAX_TOOL_RESULT_TOKENS);
    callRound(h, ["t1", "t2"]);
    result(h, "t1", MID_CONTENT);
    result(h, "t2", SMALL_CONTENT);
    expect(toolRow(h, "t1").meta?.truncated).toBeUndefined();

    setCap(h, 5_120);
    expect(toolRow(h, "t1").meta?.truncated?.originalLines).toBe(600);
    expect(toolRow(h, "t2").meta?.truncated).toBeUndefined();
    const afterShrink = prepareMarkedToolResultsForWire([...h.getMessages()]);
    for (const row of afterShrink) {
      if (row.role === "tool_result") expect(estimateTokens(row.content)).toBeLessThanOrEqual(5_120);
    }
    // Append-only resumes: the same cap again, and an in-place restore under it, change nothing.
    setCap(h, 5_120);
    h.restore([...h.getMessages()], "metadata-only");
    expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(afterShrink);

    setCap(h, MAX_TOOL_RESULT_TOKENS);
    expect(toolRow(h, "t1").meta?.truncated).toBeDefined();
    expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(afterShrink);
  });

  it.each([undefined, "image-placeholder", "metadata-only"] as const)(
    "an in-place restore (%s) under the same cap changes no row already appended",
    (declared) => {
      const h = new ConversationHistory();
      setCap(h, MAX_TOOL_RESULT_TOKENS);
      callRound(h, ["t1"]);
      result(h, "t1", MID_CONTENT);
      const before = prepareMarkedToolResultsForWire([...h.getMessages()]);
      h.restore([...h.getMessages()], declared);
      expect(toolRow(h, "t1").meta?.truncated).toBeUndefined();
      expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(before);
      // The next turn on the same window does not re-measure.
      setCap(h, MAX_TOOL_RESULT_TOKENS);
      expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(before);
    },
  );

  it("stubs a round's largest results until the round fits its budget, whatever order they finished in", () => {
    const sizes = { a: 8_000, b: 3_000, c: 9_000, d: 1_000 };
    const content = (tokens: number) => "y".repeat(tokens * 4);
    const stubbedFor = (order: Array<keyof typeof sizes>) => {
      const h = new ConversationHistory();
      setCap(h, 10_000, 12_000);
      callRound(h, ["a", "b", "c", "d"]);
      for (const id of order) result(h, id, content(sizes[id]));
      const stubbed = h.enforceToolResultRoundBudget(["a", "b", "c", "d"]).sort();
      const wire = prepareMarkedToolResultsForWire([...h.getMessages()]);
      const roundTokens = wire.filter((m) => m.role === "tool_result").reduce((sum, m) => sum + estimateTokens(m.content), 0);
      expect(roundTokens).toBeLessThanOrEqual(12_000);
      return stubbed;
    };
    // 21K over a 12K budget: the 9K and the 8K results become stubs; the 3K and the 1K stay whole.
    expect(stubbedFor(["a", "b", "c", "d"])).toEqual(["a", "c"]);
    expect(stubbedFor(["d", "c", "b", "a"])).toEqual(["a", "c"]);
  });

  it("compaction's fit stubs the largest held results, sub-floor ones included, until the request fits, keeping every row", () => {
    const h = new ConversationHistory();
    setCap(h, 5_000, 5_000);
    // A round of five results under the floor passes the round budget (the budget stubs only results over the floor).
    const ids = ["a", "b", "c", "d", "e"];
    callRound(h, ids);
    for (const id of ids) result(h, id, "y".repeat(1_999 * 4));
    expect(h.enforceToolResultRoundBudget(ids)).toEqual([]);
    const onWire = () => prepareMarkedToolResultsForWire([...h.getMessages()])
      .filter((m) => m.role === "tool_result").reduce((sum, m) => sum + estimateTokens(m.content), 0);
    expect(onWire()).toBeGreaterThan(5_000);

    const stubbed = h.stubLargestToolResultsUntil(() => onWire() <= 5_000, NO_THINKING);
    expect(onWire()).toBeLessThanOrEqual(5_000);
    // Ties go to the later call, and it stops as soon as the request fits.
    expect(stubbed).toEqual(["e", "d", "c", "b"]);
    expect(h.getMessages().find((m) => m.role === "tool_result" && m.toolUseId === "a")?.meta?.truncated).toBeUndefined();
    expect(h.getMessages().filter((m) => m.role === "tool_result").map((m) => (m as { toolUseId: string }).toolUseId)).toEqual(ids);
    // A restore keeps those marks: the content is still larger than its stub, and the request already went out stubbed.
    const before = prepareMarkedToolResultsForWire([...h.getMessages()]);
    h.restore([...h.getMessages()]);
    expect(prepareMarkedToolResultsForWire([...h.getMessages()])).toEqual(before);
  });

  it("compaction's fit stubs results the model has seen before the round it has not, whatever their size", () => {
    const build = () => {
      const h = new ConversationHistory();
      setCap(h, 25_000, 200_000);
      callRound(h, ["a", "b", "c"]);
      for (const id of ["a", "b", "c"]) result(h, id, "y".repeat(3_000 * 4));
      h.noteRequestSent(h.getMessages());
      // The round the next request carries: larger than any sent result, and not seen by the model yet.
      callRound(h, ["d"]);
      result(h, "d", "y".repeat(20_000 * 4));
      return h;
    };
    const onWire = (h: ConversationHistory) => prepareMarkedToolResultsForWire([...h.getMessages()])
      .filter((m) => m.role === "tool_result").reduce((sum, m) => sum + estimateTokens(m.content), 0);

    const h = build();
    const start = onWire(h);
    // Two sent results free enough; the unseen 20K read stays whole.
    expect(h.stubLargestToolResultsUntil(() => onWire(h) <= start - 4_000, NO_THINKING)).toEqual(["c", "b"]);
    expect(h.getMessages().find((m) => m.role === "tool_result" && m.toolUseId === "d")?.meta?.truncated).toBeUndefined();

    // Only when every sent result is a stub and the request still does not fit is the unseen one stubbed.
    const tight = build();
    expect(tight.stubLargestToolResultsUntil(() => onWire(tight) <= 5_000, NO_THINKING)).toEqual(["c", "b", "a", "d"]);
  });

  it("refuses to stub a row it does not hold, a non-result, or one that is already a stub", () => {
    const h = new ConversationHistory();
    setCap(h, 25_000, 200_000);
    callRound(h, ["a"]);
    result(h, "a", "y".repeat(3_000 * 4));
    const row = h.getMessages().find((m) => m.role === "tool_result");
    if (row === undefined) throw new Error("missing row");
    expect(() => h.markToolResultStubbed({ ...row }, "compaction-fit")).toThrow(/not a tool result this history holds/);
    expect(() => h.markToolResultStubbed(h.getMessages()[0] as GenericMessage, "compaction-fit")).toThrow(/not a tool result/);
    h.markToolResultStubbed(row, "compaction-fit", { thinking: "extended" });
    const marked = h.getMessages().find((m) => m.role === "tool_result");
    expect(marked?.meta?.truncated).toBeDefined();
    expect(() => h.markToolResultStubbed(marked as GenericMessage, "round-budget")).toThrow(/already a stub/);
  });

  it("compaction's fit leaves results no larger than their stub, and does nothing when the request already fits", () => {
    const h = new ConversationHistory();
    setCap(h, 5_000, 5_000);
    callRound(h, ["a", "b"]);
    result(h, "a", "y".repeat(500 * 4));
    result(h, "b", "y".repeat(3_000 * 4));
    expect(h.stubLargestToolResultsUntil(() => true, NO_THINKING)).toEqual([]);
    expect(h.stubLargestToolResultsUntil(() => false, NO_THINKING)).toEqual(["b"]);
    expect(h.getMessages().find((m) => m.role === "tool_result" && m.toolUseId === "a")?.meta?.truncated).toBeUndefined();
  });

  it("leaves a round within its budget alone and never stubs a result under the floor", () => {
    const h = new ConversationHistory();
    setCap(h, 10_000, 12_000);
    callRound(h, ["a", "b"]);
    result(h, "a", "y".repeat(6_000 * 4));
    result(h, "b", "y".repeat(5_000 * 4));
    expect(h.enforceToolResultRoundBudget(["a", "b"])).toEqual([]);

    const floor = new ConversationHistory();
    setCap(floor, MIN_TOOL_RESULT_TOKENS, MIN_TOOL_RESULT_TOKENS);
    callRound(floor, ["a", "b"]);
    result(floor, "a", "y".repeat(1_900 * 4));
    result(floor, "b", "y".repeat(1_900 * 4));
    expect(floor.enforceToolResultRoundBudget(["a", "b"])).toEqual([]);
  });

  it("refuses limits outside the floor and ceiling", () => {
    const h = new ConversationHistory();
    for (const bad of [0, MIN_TOOL_RESULT_TOKENS - 1, MAX_TOOL_RESULT_TOKENS + 1, 1.5]) {
      expect(() => h.setToolResultCaps({ perResult: bad, perRound: 200_000 })).toThrow(/tool result cap must be an integer/);
    }
    expect(() => h.setToolResultCaps({ perResult: 5_000, perRound: 4_999 })).toThrow(/round budget/);
    expect(h.getToolResultCaps().perResult).toBe(MIN_TOOL_RESULT_TOKENS);
  });
});
