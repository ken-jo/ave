import { describe, expect, it } from "vitest";
import { MIN_TOOL_RESULT_TOKENS, TOOL_RESULT_STUB_TOKENS } from "../../shared/tool-result-trim.js";
import { toolRoundLimit } from "../turn/tool-round-limit.js";
import type { ToolCallBlock } from "../llm/types.js";

const budget = {
  usage: { inputTokens: 11_000, outputTokens: 900 },
  preflight: 160_000,
};

function batch(name: string, count: number): ToolCallBlock[] {
  return Array.from({ length: count }, (_, i) => ({ name, id: String(i), input: {} }));
}

describe("per-round tool admission", () => {
  it("shares the same result budget across tools and mixed batches", () => {
    for (const name of ["read_file", "move_file", "read_document", "list_files", "bash", "web_fetch", "session_tasks"]) {
      expect(toolRoundLimit(batch(name, 24), budget)).toBe(24);
      expect(toolRoundLimit(batch(name, 33), budget)).toBe(32);
    }
    const mixed = [
      ...batch("session_tasks", 2), ...batch("glob_files", 4), ...batch("read_file", 8),
      ...batch("move_file", 9), ...batch("extension_tool", 4), ...batch("server_tool", 5),
    ];
    mixed[25].via = "call_tool";
    expect(toolRoundLimit(mixed, budget)).toBe(32);
    expect(toolRoundLimit([...mixed, ...batch("write_file", 1)], budget)).toBe(32);
  });

  it("charges a floor and framing per slot including delegated work", () => {
    const calls = [...batch("agent_spawn", 2), ...batch("read_file", 20)];
    const preflight = 11_900 + 9 * (MIN_TOOL_RESULT_TOKENS + TOOL_RESULT_STUB_TOKENS);
    expect(toolRoundLimit(calls, { ...budget, preflight })).toBe(9);
    expect(toolRoundLimit(calls, { ...budget, preflight: preflight - 1 })).toBe(8);
  });

  it("retains five ordinary slots when headroom cannot be established", () => {
    const calls = batch("read_file", 24);
    for (const limited of [
      { ...budget, usage: undefined }, { ...budget, preflight: 12_000 },
      { ...budget, preflight: Infinity }, { ...budget, usage: { inputTokens: 0, outputTokens: 1 } },
      { ...budget, usage: { inputTokens: 1, outputTokens: Number.NaN } },
    ]) expect(toolRoundLimit(calls, limited)).toBe(5);
  });

  it("counts direct and resolved spawns together and never skips over a rejected call", () => {
    const spawns = batch("agent_spawn", 11);
    spawns[0].via = "call_tool";
    const ordinary = batch("list_files", 5);
    const all = [...ordinary, ...spawns, ...batch("write_file", 1)];
    expect(toolRoundLimit(all, budget)).toBe(15);
    expect(toolRoundLimit(all, { ...budget, usage: undefined })).toBe(15);
    expect(toolRoundLimit([...batch("bash", 6), ...spawns], budget)).toBe(16);
    expect(toolRoundLimit([...batch("bash", 6), ...spawns], { ...budget, usage: undefined })).toBe(5);
    expect(toolRoundLimit([...batch("read_file", 28), ...spawns], budget)).toBe(32);
  });
});
