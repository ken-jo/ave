import { describe, expect, it } from "vitest";
import { toolRoundLimit } from "../turn/tool-round-limit.js";
import type { ToolCallBlock } from "../llm/types.js";

const budget = {
  builtin: () => true,
  usage: { inputTokens: 11_000, outputTokens: 900 },
  preflight: 160_000,
};

function batch(name: string, count: number): ToolCallBlock[] {
  return Array.from({ length: count }, (_, i) => ({ name, id: String(i), input: {} }));
}

describe("per-round tool admission", () => {
  it("allows ten spawns beside ordinary calls and stops at the first excess call", () => {
    const spawns = batch("agent_spawn", 11);
    const status = batch("session_tasks", 1);
    expect(toolRoundLimit(spawns, budget)).toBe(10);
    expect(toolRoundLimit([...status, ...spawns, ...status], budget)).toBe(11);
    expect(toolRoundLimit([...batch("bash", 6), ...spawns], budget)).toBe(5);
    expect(toolRoundLimit(spawns, { ...budget, builtin: () => false })).toBe(5);
    spawns[0].via = "call_tool";
    expect(toolRoundLimit(spawns, budget)).toBe(10);
  });

  it("counts leading checklist updates and directory lookups within the same file budget", () => {
    const update = batch("session_tasks", 1);
    const reads = batch("read_file", 24);
    const moves = batch("move_file", 24);
    const listing = batch("list_files", 1);
    expect(toolRoundLimit([...update, ...reads], budget)).toBe(32);
    expect(toolRoundLimit([...update, ...moves], budget)).toBe(32);
    expect(toolRoundLimit([...batch("session_tasks", 3), ...moves], budget)).toBe(32);
    expect(toolRoundLimit([...batch("session_tasks", 5), ...reads], budget)).toBe(32);
    expect(toolRoundLimit([...reads, ...listing], budget)).toBe(32);
    expect(toolRoundLimit([...update, ...batch("glob_files", 4), ...reads], budget)).toBe(32);
    expect(toolRoundLimit([...update, ...batch("read_file", 32)], budget)).toBe(32);
    expect(toolRoundLimit([...update, ...reads], { ...budget, preflight: 12_000 })).toBe(5);
  });

  it("keeps directory-only work, other mixed calls and indirect tools at the ordinary limit", () => {
    const reads = batch("read_file", 24);
    const moves = batch("move_file", 24);
    const update = batch("session_tasks", 1);
    const listing = batch("list_files", 1);
    for (const calls of [
      [...reads, ...moves], [...listing, ...moves], [...update, ...reads, ...update], [...batch("session_tasks", 6), ...reads],
      [...reads, ...batch("bash", 1)], [...reads, ...batch("list_files", 6)], batch("glob_files", 7),
      [...update, ...moves, { ...moves[0], input: { overwrite: true } }], [{ ...update[0], via: "call_tool" as const }, ...reads],
    ]) expect(toolRoundLimit(calls, budget)).toBe(5);
    for (const extra of [update, listing]) {
      expect(toolRoundLimit([...extra, ...reads], { ...budget, builtin: name => name === "read_file" })).toBe(5);
    }
  });

  it("admits bounded sheet windows from one workbook within the file result budget", () => {
    const sheets = batch("read_document", 6).map((call, i) => ({
      ...call, input: { path: "book.xlsx", selection: {
        kind: "sheet", sheet: Math.floor(i / 2), rowOffset: i % 2 ? 40 : 20, rowCount: i % 2 ? 1 : 20, columnCount: 5,
      } },
    }));
    expect(toolRoundLimit(sheets, budget)).toBe(32);
    expect(toolRoundLimit([...batch("session_tasks", 1), ...sheets], budget)).toBe(32);
    expect(toolRoundLimit(sheets, { ...budget, preflight: 12_000 })).toBe(5);
    expect(toolRoundLimit(sheets, { ...budget, usage: undefined })).toBe(5);
    expect(toolRoundLimit(sheets, { ...budget, builtin: () => false })).toBe(5);
    const first = sheets[0];
    const other = (input: Record<string, unknown>): ToolCallBlock => ({ ...first, input });
    for (const extra of [
      other({ ...first.input, path: "other.xlsx" }),
      other({ path: "book.xlsx" }),
      other({ path: "book.xlsx", selection: { kind: "page", page: 1, includeImage: true } }),
      other({ path: "book.xlsx", selection: { kind: "info" } }),
      other({ path: "book.xlsx", selection: { kind: "sheet", columnCount: 50, rowCount: 100 } }),
      { ...first, via: "call_tool" as const }, { ...first, invalidInput: { raw: "{", rawChars: 1, reason: "unparsable-json" as const } },
      ...["read_file", "move_file", "list_files", "session_tasks", "bash"].map(name => batch(name, 1)[0]),
    ]) expect(toolRoundLimit([...sheets, extra], budget)).toBe(5);
  });

  it("does not enlarge indirect or unadvertised file batches or spend missing headroom", () => {
    const reads = batch("read_file", 24);
    expect(toolRoundLimit(reads, { ...budget, preflight: 12_000 })).toBe(5);
    expect(toolRoundLimit(reads, { ...budget, builtin: () => false })).toBe(5);
    expect(toolRoundLimit(reads, { ...budget, usage: { inputTokens: 0, outputTokens: 1 } })).toBe(5);
    reads[12].via = "call_tool";
    expect(toolRoundLimit(reads, budget)).toBe(5);
  });
});
