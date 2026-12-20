import { describe, expect, it } from "vitest";
import { createDynamicTool, type Tool } from "../base.js";
import { ReadFileTool, WriteFileTool } from "../file-tools.js";
import { createWebFetchTool } from "../web-fetch.js";
import {
  isParallelSafeInvocation,
  MAX_PARALLEL_TOOL_INVOCATIONS,
  runOrderedParallelSegment,
  type OrderedDecisionTurn,
} from "../parallel-segment.js";

const CONTEXT = { metadata: {} };
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function readOnly(source: Tool["source"], extra: Partial<Parameters<typeof createDynamicTool>[0]> = {}): Tool {
  return createDynamicTool({
    name: `${source}_reader`,
    description: "reader",
    source,
    category: "read",
    isReadOnly: () => true,
    mcpReadOnlyHint: true,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "", isError: false }),
    ...extra,
  });
}

describe("isParallelSafeInvocation", () => {
  it("follows the builtin's own declaration", () => {
    expect(isParallelSafeInvocation(new ReadFileTool(), CONTEXT)).toBe(true);
    expect(isParallelSafeInvocation(createWebFetchTool(fetch), CONTEXT)).toBe(true);
    expect(isParallelSafeInvocation(new WriteFileTool(), CONTEXT)).toBe(false);
    // A read category alone does not opt in.
    expect(isParallelSafeInvocation(readOnly("builtin"), CONTEXT)).toBe(false);
    expect(isParallelSafeInvocation(undefined, CONTEXT)).toBe(false);
  });

  it("keeps plugin and MCP tools ordered even when they declare read-only or parallelSafe", () => {
    expect(isParallelSafeInvocation(readOnly("plugin"), CONTEXT)).toBe(false);
    expect(isParallelSafeInvocation(readOnly("mcp", { category: "network" }), CONTEXT)).toBe(false);
    expect(isParallelSafeInvocation(readOnly("plugin", { parallelSafe: true }), CONTEXT)).toBe(false);
    expect(isParallelSafeInvocation(readOnly("mcp", { parallelSafe: true }), CONTEXT)).toBe(false);
  });
});

describe("runOrderedParallelSegment", () => {
  function harness(count: number) {
    const turns: OrderedDecisionTurn[] = [];
    const finish: ((value: string) => void)[] = [];
    const fail: ((error: Error) => void)[] = [];
    const startedAt: number[] = [];
    let inFlight = 0;
    let peak = 0;
    const run = runOrderedParallelSegment<string, string>({
      count,
      start: (offset, turn) => {
        turns[offset] = turn;
        startedAt.push(offset);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise<string>((resolve, reject) => {
          finish[offset] = (value) => { inFlight -= 1; resolve(value); };
          fail[offset] = (error) => { inFlight -= 1; reject(error); };
        });
      },
      deliver: async (_offset, started) => await started,
      stopsSegment: (value) => value === "stop",
    });
    return { run, turns, finish, fail, startedAt, peak: () => peak };
  }

  it("starts the next member only after the previous decision is released", async () => {
    const h = harness(3);
    await tick();
    expect(h.startedAt).toEqual([0]);
    h.turns[0].release();
    await tick();
    expect(h.startedAt).toEqual([0, 1]);
    h.turns[1].release();
    await tick();
    expect(h.startedAt).toEqual([0, 1, 2]);
    h.finish[2]("c");
    h.finish[0]("a");
    h.finish[1]("b");
    await expect(h.run).resolves.toEqual(["a", "b", "c"]);
  });

  it(`caps in-flight handlers at ${MAX_PARALLEL_TOOL_INVOCATIONS}`, async () => {
    const count = MAX_PARALLEL_TOOL_INVOCATIONS + 2;
    const finish: (() => void)[] = [];
    let inFlight = 0;
    let peak = 0;
    const run = runOrderedParallelSegment<number, number>({
      count,
      start: (offset, turn) => {
        turn.release();
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise<number>((resolve) => { finish[offset] = () => { inFlight -= 1; resolve(offset); }; });
      },
      deliver: async (_offset, started) => await started,
    });
    await tick();
    expect(finish).toHaveLength(MAX_PARALLEL_TOOL_INVOCATIONS);
    finish[3]();
    await tick();
    expect(finish).toHaveLength(MAX_PARALLEL_TOOL_INVOCATIONS + 1);
    for (let i = 0; i < count; i += 1) {
      if (i !== 3) { await tick(); finish[i](); }
    }
    await expect(run).resolves.toEqual(Array.from({ length: count }, (_, i) => i));
    expect(peak).toBe(MAX_PARALLEL_TOOL_INVOCATIONS);
  });

  it("a member that settles with a stop value before its handler runs stops later members", async () => {
    const h = harness(3);
    await tick();
    h.turns[0].release();
    await tick();
    h.finish[1]("stop");
    h.finish[0]("a");
    await expect(h.run).resolves.toEqual(["a", "stop"]);
    expect(h.startedAt).toEqual([0, 1]);
  });

  it("a member that throws stops later members, lets started ones finish, then rethrows", async () => {
    const h = harness(3);
    await tick();
    h.turns[0].release();
    await tick();
    h.fail[1](new Error("boom"));
    await tick();
    expect(h.startedAt).toEqual([0, 1]);
    let settled = false;
    void h.run.catch(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    h.finish[0]("a");
    await expect(h.run).rejects.toThrow("boom");
  });
});
