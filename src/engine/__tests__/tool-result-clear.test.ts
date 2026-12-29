// The turn-start clear: once a request passes half the preflight threshold, older large tool results are sent as a stub
// that names them and how to read them back, in one batch, re-armed only after real growth. Rows are marked, never
// rewritten: the history keeps the text, so the chunk reader still recovers it.
import { describe, expect, it, vi } from "vitest";
import * as tokenEstimate from "../../shared/token-estimate.js";

import { ConversationHistory } from "../conversation-history.js";
import {
  clearAgedToolResults,
  estimateMessagesTokens,
  TOOL_RESULT_CLEAR_KEEP_TURNS,
  TOOL_RESULT_CLEAR_MIN_TOKENS,
  applyRequestImageBound,
} from "../auto-compact.js";
import { promptCacheLifetimeMs } from "../llm/vercel/prompt-cache.js";
import { genericToModelMessages } from "../llm/vercel/adapter.js";
import { unchangedReadPointer } from "../../tools/file-read-state.js";
import { orphanReadPointerText, prepareMarkedToolResultsForWire, toolResultContentReachesWire } from "../wire-serialize.js";
import type { GenericMessage } from "../llm/types.js";
import { claudeThinkingIsAdaptive } from "../llm/thinking-route.js";
import bundledCatalog from "../../core/model-catalog/bundled-snapshot.json" with { type: "json" };

const LARGE = "const value = compute(input); // a line of a source file\n".repeat(60);

function session(turns: number, extra: (turn: number) => Array<Extract<GenericMessage, { role: "tool_result" }>> = () => []): ConversationHistory {
  const history = new ConversationHistory();
  for (let turn = 0; turn < turns; turn++) {
    history.append({ role: "user", content: `turn ${turn}` });
    const results = [
      { role: "tool_result" as const, toolUseId: `toolu_${turn}`, toolName: "read_file", content: `${turn}\n${LARGE}` },
      ...extra(turn),
    ];
    history.append({ role: "assistant", content: "", toolCalls: results.map((row) => ({ id: row.toolUseId, name: row.toolName ?? "x", input: {} })) });
    for (const row of results) history.appendToolResult(row);
    history.append({ role: "assistant", content: `done ${turn}` });
  }
  history.append({ role: "user", content: "next question" });
  return history;
}

const tokens = (history: ConversationHistory) => estimateMessagesTokens(history.getMessages());
const results = (history: ConversationHistory) =>
  history.getMessages().filter((row): row is Extract<GenericMessage, { role: "tool_result" }> => row.role === "tool_result");

describe("clearAgedToolResults", () => {
  it("reuses preflight counts for unchanged tool text but recounts a live edit", () => {
    const history = session(8);
    const requestTokens = tokens(history);
    const [first] = results(history);
    first.content = "edited";
    const estimate = vi.spyOn(tokenEstimate, "estimateTokens");
    try {
      const pass = clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: false });
      expect(pass.cleared).toBe(4);
      expect(first.meta?.compactedAt).toBeUndefined();
      // Recount the edited row and count each proposed stub once.
      expect(estimate).toHaveBeenCalledTimes(1 + pass.cleared);
    } finally {
      estimate.mockRestore();
    }
  });

  it("keeps the original rows in history order across size and sent status, excluding kept pointer targets", () => {
    const history = session(5, (turn) => {
      if (turn === 0) return [{ role: "tool_result", toolUseId: "small", content: "tiny" }];
      if (turn === 4) return [{ role: "tool_result", toolUseId: "pointer", content: "see earlier", meta: { readPointerTo: "toolu_1" } }];
      return [];
    });
    const [first, small, , third, fourth] = results(history);
    history.noteRequestSent([third]);
    const keptFrom = history.getMessages().indexOf(fourth);
    const candidates = history.toolResultClearCandidates(keptFrom);
    expect(candidates).toHaveLength(3);
    expect(candidates[0]).toBe(first);
    expect(candidates[1]).toBe(small);
    expect(candidates[2]).toBe(third);
  });

  it("does nothing below half the preflight threshold", () => {
    const history = session(8);
    const requestTokens = tokens(history);
    const pass = clearAgedToolResults(history, { requestTokens, preflight: requestTokens * 2 + 2, armedAbove: 0, cacheLapsed: true });
    expect(pass.cleared).toBe(0);
    expect(results(history).every((row) => row.meta?.compactedAt === undefined)).toBe(true);
  });

  it("marks older large results in one batch, keeps the recent turns, and sends a stub that names each result", () => {
    const history = session(8);
    const before = history.getMessages().map((row) => row.content);
    const requestTokens = tokens(history);
    const preflight = requestTokens;
    const pass = clearAgedToolResults(history, { requestTokens, preflight, armedAbove: 0, cacheLapsed: true });
    const cleared = results(history).filter((row) => row.meta?.compactedAt !== undefined).map((row) => row.toolUseId);
    expect(cleared).toEqual(Array.from({ length: 8 - TOOL_RESULT_CLEAR_KEEP_TURNS }, (_, turn) => `toolu_${turn}`));
    expect(pass.cleared).toBe(cleared.length);
    expect(pass.freedTokens).toBe(requestTokens - tokens(history));
    expect(pass.armedAbove).toBe(tokens(history) + Math.floor(preflight * 0.25));
    // Marked, not rewritten: the history keeps every row's text for the chunk reader.
    expect(history.getMessages().map((row) => row.content)).toEqual(before);
    const wire = prepareMarkedToolResultsForWire(history.getMessages()).filter((row) => row.role === "tool_result");
    expect(wire[0]?.content).toContain('toolUseId="toolu_0"');
    expect(wire[0]?.content).toContain("read_tool_result_chunk");
    expect(wire.at(-1)?.content).toContain(LARGE.slice(0, 40));
  });

  it("with the provider cache warm, clears only once the turn-start guard would otherwise compact", () => {
    const history = session(8);
    const requestTokens = tokens(history);
    // Below the threshold a warm cache is worth more than the clear.
    const held = clearAgedToolResults(history, { requestTokens, preflight: Math.ceil(requestTokens / 0.95), armedAbove: 0, cacheLapsed: false });
    expect(held.cleared).toBe(0);
    // At the threshold the alternative is compaction now, which breaks the whole prefix anyway.
    const pass = clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: false });
    expect(pass.cleared).toBe(8 - TOOL_RESULT_CLEAR_KEEP_TURNS);
  });

  it("after an idle gap past the cache lifetime, clears from half the threshold", () => {
    const history = session(8);
    const requestTokens = tokens(history);
    const pass = clearAgedToolResults(history, { requestTokens, preflight: Math.ceil(requestTokens / 0.55), armedAbove: 0, cacheLapsed: true });
    expect(pass.cleared).toBe(8 - TOOL_RESULT_CLEAR_KEEP_TURNS);
  });

  it("waits for the request to grow past the re-arm point after a pass", () => {
    const history = session(8);
    const requestTokens = tokens(history);
    const first = clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true });
    history.append({ role: "assistant", content: "more" });
    for (let turn = 8; turn < 11; turn++) {
      history.append({ role: "user", content: `turn ${turn}` });
      history.append({ role: "assistant", content: "", toolCalls: [{ id: `toolu_${turn}`, name: "read_file", input: {} }] });
      history.appendToolResult({ role: "tool_result", toolUseId: `toolu_${turn}`, toolName: "read_file", content: LARGE });
    }
    history.append({ role: "user", content: "again" });
    const held = clearAgedToolResults(history, { requestTokens: first.armedAbove - 1, preflight: requestTokens, armedAbove: first.armedAbove, cacheLapsed: true });
    expect(held).toEqual({ cleared: 0, freedTokens: 0, armedAbove: first.armedAbove });
  });

  it("does not break the prefix for a batch that frees little", () => {
    const history = session(TOOL_RESULT_CLEAR_KEEP_TURNS + 1);
    for (let i = 0; i < 40; i++) history.append({ role: "assistant", content: LARGE });
    history.append({ role: "user", content: "long chat" });
    const requestTokens = tokens(history);
    const pass = clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true });
    expect(pass.cleared).toBe(0);
    expect(results(history).every((row) => toolResultContentReachesWire(row.meta))).toBe(true);
  });

  it("leaves small, failed, image, skill, directory-instruction and already-stubbed results as they are", () => {
    const history = session(8, (turn) => turn === 0 ? [
      { role: "tool_result", toolUseId: "toolu_small", toolName: "read_file", content: "short" },
      { role: "tool_result", toolUseId: "toolu_error", toolName: "read_file", content: LARGE, isError: true },
      { role: "tool_result", toolUseId: "toolu_dir", toolName: "read_file", content: LARGE, meta: { directoryInstructions: [{ source: "AGENTS.md", bytes: 10 }] } },
      { role: "tool_result", toolUseId: "toolu_big", toolName: "read_file", content: LARGE.repeat(20) },
      { role: "tool_result", toolUseId: "toolu_skill", toolName: "skill", content: LARGE },
      { role: "tool_result", toolUseId: "toolu_image", toolName: "screenshot", content: LARGE, image: { data: "iVBORw0KGgo=", mimeType: "image/png", width: 8, height: 8 } },
    ] : []);
    expect(TOOL_RESULT_CLEAR_MIN_TOKENS).toBeGreaterThan(10);
    const requestTokens = tokens(history);
    clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true });
    const byId = new Map(results(history).map((row) => [row.toolUseId, row]));
    for (const id of ["toolu_small", "toolu_error", "toolu_image", "toolu_skill", "toolu_dir"]) {
      expect(byId.get(id)?.meta?.compactedAt).toBeUndefined();
    }
    // Clearing it would re-attach the instructions to the next result on every turn.
    expect(byId.get("toolu_dir")?.meta?.directoryInstructions).toBeDefined();
    // Over the cap it is already sent as the size-cap stub, which the clear leaves alone.
    expect(byId.get("toolu_big")?.meta?.truncated).toBeDefined();
    expect(byId.get("toolu_big")?.meta?.compactedAt).toBeUndefined();
    expect(byId.get("toolu_0")?.meta?.compactedAt).toBeDefined();
  });

  it("stops replaying the signed thinking after the first cleared row, keeping the older run and the text", () => {
    const history = new ConversationHistory();
    const thinking = (turn: number) => [{ thinking: `reasoning ${turn}`, signature: `sig-${turn}` }];
    for (let turn = 0; turn < 8; turn++) {
      history.append({ role: "user", content: `turn ${turn}` });
      history.append({ role: "assistant", content: "", thinkingBlocks: thinking(turn), toolCalls: [{ id: `toolu_${turn}`, name: "read_file", input: {} }] });
      // Turn 0's result is small, so the first cleared row is turn 1's and turn 0's thinking stays valid.
      history.appendToolResult({ role: "tool_result", toolUseId: `toolu_${turn}`, toolName: "read_file", content: turn === 0 ? "short" : `${turn}\n${LARGE}` });
      history.append({ role: "assistant", content: `done ${turn}`, thinkingBlocks: thinking(100 + turn) });
    }
    history.append({ role: "user", content: "next question" });
    const requestTokens = tokens(history);
    const pass = clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true });
    expect(pass.cleared).toBeGreaterThan(0);

    const wire = prepareMarkedToolResultsForWire(history.getMessages());
    const firstCleared = wire.findIndex((row) => row.role === "tool_result" && row.toolUseId === "toolu_1");
    const sent = wire.flatMap((row, index) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0 ? [index] : []);
    // No thinking block is sent at or after the first rewritten row; the blocks before it are sent, an unbroken oldest run.
    expect(sent.every((index) => index < firstCleared)).toBe(true);
    // Turn 0's two rows and turn 1's tool call, which precedes the cleared result it asked for.
    expect(sent).toEqual([1, 3, 5]);
    // The rows keep their thinking in history, and their text and tool calls on the wire.
    expect(history.getMessages().filter((row) => row.role === "assistant").every((row) => (row.thinkingBlocks?.length ?? 0) === 1)).toBe(true);
    expect(wire.filter((row) => row.role === "assistant").map((row) => row.content)).toContain("done 7");
  });

  it("judges a lapsed cache by the lifetime the request's older message breakpoint asked for", () => {
    expect(promptCacheLifetimeMs(undefined)).toBe(5 * 60 * 1000);
    expect(promptCacheLifetimeMs("1h")).toBe(60 * 60 * 1000);
  });

  it("omits a reasoning-only row whose thinking is withheld instead of sending an empty assistant message", () => {
    const rows = session(8).getMessages();
    const lastAnswer = rows.findLast((row) => row.role === "assistant");
    if (!lastAnswer) throw new Error("missing answer");
    // A round that produced only signed reasoning, after every clearable result.
    const history = new ConversationHistory();
    history.restore([
      ...rows.slice(0, rows.indexOf(lastAnswer) + 1),
      { role: "assistant", content: "", thinkingBlocks: [{ thinking: "only reasoning", signature: "sig-only" }] },
      ...rows.slice(rows.indexOf(lastAnswer) + 1),
    ]);
    const requestTokens = tokens(history);
    expect(clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true }).cleared).toBeGreaterThan(0);
    const reasoningOnly = history.getMessages().find((row) => row.role === "assistant" && row.content === "" && !row.toolCalls);
    expect(reasoningOnly?.meta?.replayedThinkingWithheld).toBe(true);

    const sent = genericToModelMessages(prepareMarkedToolResultsForWire(history.getMessages()), "claude");
    const assistants = sent.filter((message) => message.role === "assistant");
    expect(assistants.every((message) => typeof message.content === "string" ? message.content.length > 0 : message.content.length > 0)).toBe(true);
    expect(assistants.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "reasoning"))).toBe(false);
  });

  it.each([
    ["a kept turn", 6, false],
    ["an older turn, which then says the result was cleared", 1, true],
  ] as const)("never sends a read_file pointer to a cleared result: pointer in %s", (_label, pointerTurn, cleared) => {
    const pointerTo = (id: string) => unchangedReadPointer("/work/src/module.ts", id, 1, 60, 60);
    const history = session(8, (turn) => turn === pointerTurn
      ? [{ role: "tool_result" as const, toolUseId: `toolu_pointer_${turn}`, toolName: "read_file", content: pointerTo("toolu_0"), meta: { readPointerTo: "toolu_0" } }]
      : []);
    const requestTokens = tokens(history);
    expect(clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true }).cleared).toBeGreaterThan(0);
    const byId = (id: string) => results(history).find((row) => row.toolUseId === id);
    expect(byId("toolu_0")?.meta?.compactedAt !== undefined).toBe(cleared);
    // The pointer row itself is never stubbed; the wire rewrites it once its result is gone.
    expect(byId(`toolu_pointer_${pointerTurn}`)?.meta?.compactedAt).toBeUndefined();
    // Other old results are still cleared.
    expect(byId("toolu_1")?.meta?.compactedAt).toBeDefined();
    // On the wire, no pointer names a result that is sent as a stub.
    const wire = prepareMarkedToolResultsForWire(history.getMessages());
    const stubbed = new Set(wire.flatMap((row) => row.role === "tool_result" && row.content.startsWith("[tool_result stripped") ? [row.toolUseId] : []));
    const pointed = wire.flatMap((row) => row.role === "tool_result" ? [/read_file result (\S+) earlier/.exec(row.content)?.[1]] : []).filter(Boolean);
    expect(pointed.every((id) => !stubbed.has(id as string))).toBe(true);
    const pointerSent = wire.find((row) => row.role === "tool_result" && row.toolUseId === `toolu_pointer_${pointerTurn}`)?.content;
    expect(pointerSent === orphanReadPointerText("toolu_0")).toBe(cleared);
  });

  it("treats a row as a read_file pointer by its mark, never by its text", () => {
    // A file whose last line reads like a pointer is an ordinary result: it does not pin toolu_0.
    const history = session(8, (turn) => turn === 6
      ? [{ role: "tool_result" as const, toolUseId: "toolu_lookalike", toolName: "read_file", content: unchangedReadPointer("/work/notes.md", "toolu_0", 1, 60, 60) }]
      : []);
    const requestTokens = tokens(history);
    clearAgedToolResults(history, { requestTokens, preflight: requestTokens, armedAbove: 0, cacheLapsed: true });
    expect(results(history).find((row) => row.toolUseId === "toolu_0")?.meta?.compactedAt).toBeDefined();
  });
});

describe("markToolResultStubbed: thinking and read_file pointers per reason", () => {
  // Past the preview stub, under the per-result cap.
  const BIG = "a line of a large source file, past the preview stub\n".repeat(100);
  const sig = (label: string) => [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }];
  /** A turn in progress: A1(think, call) R1(sent) A2(think, call) [R2(sent) A3(think, call)] and the open round's result,
   * not yet sent. With `pointer`, R2 is a read_file pointer naming R1. */
  function turn(withA3: boolean, pointer = false): ConversationHistory {
    const history = new ConversationHistory();
    history.append({ role: "user", content: "start" });
    const round = (label: string, content: string, meta?: { readPointerTo: string }) => {
      history.append({ role: "assistant", content: "", thinkingBlocks: sig(label), toolCalls: [{ id: `toolu_${label}`, name: "read_file", input: {} }] });
      history.appendToolResult({ role: "tool_result", toolUseId: `toolu_${label}`, toolName: "read_file", content, ...(meta ? { meta } : {}) });
    };
    // R1 is the largest result, so every route reaches for it first.
    round("a1", `${BIG}${BIG.slice(0, BIG.length / 2)}`);
    if (withA3) round("a2", pointer ? "pointer" : BIG, pointer ? { readPointerTo: "toolu_a1" } : undefined);
    history.append({ role: "assistant", content: "", thinkingBlocks: sig(withA3 ? "a3" : "a2"), toolCalls: [{ id: "toolu_open", name: "read_file", input: {} }] });
    history.noteRequestSent(history.getMessages());
    history.appendToolResult({ role: "tool_result", toolUseId: "toolu_open", toolName: "read_file", content: BIG });
    return history;
  }
  const withheld = (history: ConversationHistory) => history.getMessages().flatMap((row) =>
    row.role === "assistant" && row.meta?.replayedThinkingWithheld === true ? [row.thinkingBlocks?.[0]?.signature] : []);
  const stubbed = (history: ConversationHistory) => history.getMessages().flatMap((row) =>
    row.role === "tool_result" && row.meta?.truncated !== undefined ? [row.toolUseId] : []);
  /** The preserved-thinking rule: no thinking the wire still sends may follow a sent row that changed. */
  const prefixValid = (history: ConversationHistory) => {
    const rows = history.getMessages();
    const firstChanged = rows.findIndex((row) => row.role === "tool_result" && row.meta?.truncated !== undefined && history.wasSent(row));
    return firstChanged < 0 || !rows.slice(firstChanged + 1).some((row) =>
      row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0 && row.meta?.replayedThinkingWithheld !== true);
  };
  const fitAfter = (history: ConversationHistory, count: number, prefixCheckedThinking: boolean) =>
    history.stubLargestToolResultsUntil(() => stubbed(history).length >= count, { prefixCheckedThinking });
  const row = (history: ConversationHistory, id: string) => {
    const found = history.getMessages().find((message) => message.role === "tool_result" && message.toolUseId === id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  };

  it("reads numeric thinking as a route without prefix checks, adaptive as one with them, anything else as unknown", () => {
    expect(claudeThinkingIsAdaptive("anthropic-adaptive")).toBe(true);
    expect(claudeThinkingIsAdaptive("anthropic-numeric")).toBe(false);
    expect(claudeThinkingIsAdaptive(undefined)).toBeUndefined();
    expect(claudeThinkingIsAdaptive("none")).toBeUndefined();
    // That reading holds only while the catalog gives a numeric budget to no model the provider prefix-checks (the
    // preserved-thinking docs' model list).
    const prefixChecked = /^claude-(?:(?:fable|mythos)-5-[12]|(?:opus|sonnet|haiku)-5-5)(?:$|[-@])/;
    const models = Object.values((bundledCatalog as { providers: { anthropic: { models: Record<string, { id: string; reasoning?: { budgetTokens?: unknown } }> } } })
      .providers.anthropic.models);
    expect(models.some((model) => prefixChecked.test(model.id))).toBe(true);
    expect(models.filter((model) => model.reasoning?.budgetTokens !== undefined && prefixChecked.test(model.id)).map((model) => model.id)).toEqual([]);
  });

  describe.each([false, true])("compaction-fit, A3 present: %s", (withA3) => {
    it("on a prefix-checked (adaptive) route, stubs only results no sent thinking follows while that is enough", () => {
      const history = turn(withA3);
      expect(fitAfter(history, 1, true)).toEqual(["toolu_open"]);
      expect(withheld(history)).toEqual([]);
      expect(prefixValid(history)).toBe(true);
    });

    it("on a prefix-checked route, leaves out the thinking after a sent result, the open round's included, before it stubs it", () => {
      const history = turn(withA3);
      fitAfter(history, 2, true);
      expect(stubbed(history)).toContain("toolu_a1");
      // A1's block keeps its unchanged prefix; everything newer is left out, none in between.
      expect(withheld(history)).toEqual(withA3 ? ["sig-a2", "sig-a3"] : ["sig-a2"]);
      expect(prefixValid(history)).toBe(true);
    });

    it("on an extended-thinking route without prefix checks, keeps the open round's thinking and withholds the rest after it", () => {
      const history = turn(withA3);
      expect(fitAfter(history, 1, false)).toEqual(["toolu_a1"]);
      expect(withheld(history)).toEqual(withA3 ? ["sig-a2"] : []);
    });
  });

  it("round-budget stubs a result not yet sent and withholds nothing", () => {
    const history = turn(false);
    history.markToolResultStubbed(row(history, "toolu_open"), "round-budget");
    expect(withheld(history)).toEqual([]);
  });

  it("turn-start-clear withholds every block after the row", () => {
    const history = turn(true);
    history.markToolResultStubbed(row(history, "toolu_a1"), "turn-start-clear", { at: "2026-12-21T00:00:00.000Z" });
    expect(withheld(history)).toEqual(["sig-a2", "sig-a3"]);
  });

  it("a prefix-checked compaction-fit stub of a sent row with sendable thinking after it is a contract error", () => {
    const history = turn(false);
    expect(() => history.markToolResultStubbed(row(history, "toolu_a1"), "compaction-fit", { thinking: "prefix-checked" }))
      .toThrow(/sendable thinking follows the row/);
  });

  it("the compaction fit takes sent results before unseen ones, and a pointed-at sent result after other sent ones", () => {
    const history = new ConversationHistory();
    history.append({ role: "user", content: "start" });
    for (const id of ["x", "y", "z"]) {
      history.append({ role: "assistant", content: "", toolCalls: [{ id: `toolu_${id}`, name: "read_file", input: {} }] });
      history.appendToolResult({
        role: "tool_result", toolUseId: `toolu_${id}`, toolName: "read_file", content: id === "z" ? "pointer" : BIG,
        ...(id === "z" ? { meta: { readPointerTo: "toolu_x" } } : {}),
      });
    }
    history.noteRequestSent(history.getMessages());
    history.append({ role: "assistant", content: "", toolCalls: [{ id: "toolu_new", name: "read_file", input: {} }] });
    history.appendToolResult({ role: "tool_result", toolUseId: "toolu_new", toolName: "read_file", content: BIG });
    // y (sent), then x (sent, but a pointer names it), then the unseen result.
    expect(history.stubLargestToolResultsUntil(() => false, { prefixCheckedThinking: true })).toEqual(["toolu_y", "toolu_x", "toolu_new"]);
  });
});

describe("the request image bound and signed thinking", () => {
  it.each([[true, ["before", "open"]], [false, ["before"]]])("stops sending blocks after the first withheld image (open round kept: %s)", (keepOpenToolRound, kept) => {
    const history = new ConversationHistory();
    const round = (id: string, image: boolean): void => {
      history.append({ role: "assistant", content: "", toolCalls: [{ id, name: "shot", input: {} }], thinkingBlocks: [{ thinking: id, signature: `sig-${id}` }] });
      history.append({ role: "tool_result", toolUseId: id, toolName: "shot", content: "page", ...(image ? { image: { data: "aGVsbG8=", mimeType: "image/png" } } : {}) });
    };
    history.append({ role: "user", content: "look" });
    round("before", true);
    round("between", true);
    round("open", true);
    expect(applyRequestImageBound(history, 1, { keepOpenToolRound })).toBe(1);
    expect(history.getMessages().flatMap((row) =>
      row.role === "assistant" && row.meta?.replayedThinkingWithheld !== true ? [row.toolCalls?.[0]?.id] : [])).toEqual(kept);
  });
});
