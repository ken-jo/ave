import { describe, expect, it } from "vitest";
import {
  assertToolResultTokenCap,
  HARD_BYTES_CEILING,
  MAX_TOOL_RESULT_TOKENS,
  MIN_TOOL_RESULT_TOKENS,
  TOOL_RESULT_STUB_TOKENS,
  toolOutputTokenBudget,
  toolResultCaps,
  toolResultTokenCap,
  trimOversizedToolResult as trimAt,
} from "../tool-result-trim.js";
import { buildToolResultTruncatedStub } from "../tool-result-stub.js";
import { estimateTokens } from "../token-estimate.js";
import { getPreflightThreshold, getUsableContext } from "../context-budget.js";

// The pre-existing cases pin the threshold behaviour at the smallest cap, which the history uses before a round sets one.
const CAP = MIN_TOOL_RESULT_TOKENS;
const trimOversizedToolResult = (content: string) => trimAt(content, CAP);
const capForWindow = (window: number) =>
  toolResultTokenCap({ usableContext: getUsableContext(window), preflight: getPreflightThreshold(window) });

describe("trimOversizedToolResult (Issue #902)", () => {
  it("passes small content unchanged (no truncated info)", () => {
    const result = trimOversizedToolResult("hello\nworld");
    expect(result.truncated).toBeUndefined();
  });

  it("passes content right at the token limit", () => {
    const lines = "x".repeat((CAP - 1) * 4);
    const result = trimOversizedToolResult(lines);
    expect(result.truncated).toBeUndefined();
  });

  it("keeps a small multiline snapshot within the token budget", () => {
    const lines = Array.from({ length: 220 }, (_, i) => `page outline element ${i}`).join("\n");
    expect(lines.length).toBeGreaterThan(5_000);
    expect(trimOversizedToolResult(lines).truncated).toBeUndefined();
  });

  it("trips truncated on single-line content above token limit (long-line shape)", () => {
    const oneLong = "x".repeat(12_000);
    const result = trimOversizedToolResult(oneLong);
    expect(result.truncated).toBeDefined();
    expect(result.truncated!.originalLines).toBe(1);
    expect(result.truncated!.originalTokens).toBeGreaterThan(CAP);
  });

  it("trimmedAt is a valid ISO timestamp", () => {
    const lines = "x".repeat(CAP * 4 + 1);
    const result = trimOversizedToolResult(lines);
    expect(result.truncated!.trimmedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Number.isNaN(Date.parse(result.truncated!.trimmedAt))).toBe(false);
  });

  it("empty content passes unchanged", () => {
    const result = trimOversizedToolResult("");
    expect(result.truncated).toBeUndefined();
  });

  it("hard byte ceiling short-circuits exact scan with sentinel -1 counts", () => {
    const huge = "x".repeat(HARD_BYTES_CEILING + 1);
    const result = trimOversizedToolResult(huge);
    expect(result.truncated).toBeDefined();
    expect(result.truncated!.originalLines).toBe(-1);
    expect(result.truncated!.originalTokens).toBe(-1);
    expect(result.truncated!.originalBytes).toBe(huge.length);
  });
});

describe("toolResultTokenCap: one source, scaled to the model's window", () => {
  it("takes the reference ceiling on a window with room above the compaction threshold", () => {
    expect(MAX_TOOL_RESULT_TOKENS).toBe(25_000);
    expect(capForWindow(200_000)).toBe(MAX_TOOL_RESULT_TOKENS);
    expect(capForWindow(1_000_000)).toBe(MAX_TOOL_RESULT_TOKENS);
  });

  it("scales down to the room between the compaction threshold and the usable window", () => {
    for (const window of [128_000, 64_000, 32_000]) {
      const usable = getUsableContext(window);
      const preflight = getPreflightThreshold(window);
      const cap = capForWindow(window);
      expect(cap).toBe(usable - preflight);
      expect(cap).toBeLessThan(MAX_TOOL_RESULT_TOKENS);
      // A result that arrives just below the threshold still fits the usable window.
      expect(preflight + cap).toBeLessThanOrEqual(usable);
    }
  });

  it("never goes below the floor the recovery stub is sized for", () => {
    expect(capForWindow(8_000)).toBe(MIN_TOOL_RESULT_TOKENS);
    expect(toolResultTokenCap({ usableContext: 0, preflight: 0 })).toBe(MIN_TOOL_RESULT_TOKENS);
    expect(toolResultTokenCap({ usableContext: Number.NaN, preflight: 0 })).toBe(MIN_TOOL_RESULT_TOKENS);
  });

  it("marks against the cap it is given", () => {
    const text = "x".repeat(MIN_TOOL_RESULT_TOKENS * 4 * 3);
    expect(trimAt(text, MIN_TOOL_RESULT_TOKENS).truncated).toBeDefined();
    expect(trimAt(text, MAX_TOOL_RESULT_TOKENS).truncated).toBeUndefined();
  });

  it("refuses a cap outside the floor and ceiling", () => {
    for (const bad of [0, MIN_TOOL_RESULT_TOKENS - 1, MAX_TOOL_RESULT_TOKENS + 1, 2_000.5, Number.NaN]) {
      expect(() => assertToolResultTokenCap(bad)).toThrow(/tool result cap must be an integer/);
      expect(() => trimAt("x", bad)).toThrow(/tool result cap must be an integer/);
    }
  });
});

describe("toolResultCaps: the round budget comes from the same room", () => {
  const capsFor = (window: number) =>
    toolResultCaps({ usableContext: getUsableContext(window), preflight: getPreflightThreshold(window) });

  it("gives a round the room above the compaction threshold, never less than one result's cap", () => {
    for (const window of [1_000_000, 200_000, 128_000, 32_000, 8_000]) {
      const caps = capsFor(window);
      expect(caps.perResult).toBe(capForWindow(window));
      expect(caps.perRound).toBeGreaterThanOrEqual(caps.perResult);
      const room = getUsableContext(window) - getPreflightThreshold(window);
      expect(caps.perRound).toBe(Math.max(room, MIN_TOOL_RESULT_TOKENS));
    }
    expect(capsFor(200_000)).toEqual({ perResult: 25_000, perRound: 32_000 });
  });

  it("prices a stubbed result at no less than the heaviest stub the wire builds", () => {
    const stub = buildToolResultTruncatedStub(
      "toolu_1", "read_file", { originalLines: 1, originalTokens: 99_999, originalBytes: 300_000, trimmedAt: new Date(0).toISOString() },
      "가".repeat(300_000),
    );
    expect(estimateTokens(stub)).toBeLessThanOrEqual(TOOL_RESULT_STUB_TOKENS);
    expect(TOOL_RESULT_STUB_TOKENS).toBeLessThan(MIN_TOOL_RESULT_TOKENS);
  });

  it("leaves a tenth of the cap, at most 1,000 tokens, for host notes appended after a tool returns", () => {
    expect(toolOutputTokenBudget(MAX_TOOL_RESULT_TOKENS)).toBe(24_000);
    expect(toolOutputTokenBudget(5_120)).toBe(4_608);
    expect(toolOutputTokenBudget(MIN_TOOL_RESULT_TOKENS)).toBe(1_800);
    expect(() => toolOutputTokenBudget(MIN_TOOL_RESULT_TOKENS - 1)).toThrow(/tool result cap must be an integer/);
  });
});
