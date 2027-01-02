import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBenchmarkRoot, withBenchmarkCleanup } from "../../scripts/perf/transcript-scale/cleanup.js";
import {
  compareTable,
  parseOptions,
  repositoryTable,
  summarize,
} from "../../scripts/perf/transcript-scale/results.js";
import { useTempDirs } from "../../src/__tests__/test-helpers.js";

describe("transcript benchmark cleanup", () => {
  const makeDir = useTempDirs("transcript-scale-");

  it("resolves a relative temporary directory before deriving the checkout path", () => {
    const temp = makeDir();
    const root = createBenchmarkRoot(relative(process.cwd(), temp));
    expect(isAbsolute(root)).toBe(true);
    expect(dirname(root)).toBe(temp);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("stops work on %s before removing the checkout and fixtures", async signal => {
    const root = makeDir();
    const before = process.listeners(signal);
    const removeWorktree = vi.fn(() => expect(existsSync(root)).toBe(true));
    await expect(withBenchmarkCleanup(root, removeWorktree, async cancellation => {
      mkdirSync(join(root, "base"));
      writeFileSync(join(root, "fixture"), "transcript");
      const interrupt = process.listeners(signal).find(listener => !before.includes(listener));
      if (!interrupt) throw new Error("Missing interrupt handler");
      interrupt(signal);
      expect(cancellation.aborted).toBe(true);
      expect(removeWorktree).not.toHaveBeenCalled();
    })).rejects.toThrow(signal);
    expect(removeWorktree).toHaveBeenCalledOnce();
    expect(existsSync(root)).toBe(false);
    expect(process.listeners(signal)).toEqual(before);
  });

  it("removes the root and surfaces a failed worktree removal", async () => {
    const root = makeDir();
    await expect(withBenchmarkCleanup(root, () => { throw new Error("worktree removal failed"); }, async () => {
      writeFileSync(join(root, "fixture"), "transcript");
    })).rejects.toThrow("worktree removal failed");
    expect(existsSync(root)).toBe(false);
  });
});

describe("transcript scale benchmark", () => {
  it("parses binary sizes, a comparison ref and machine-readable output together", () => {
    expect(parseOptions(["--sizes", "10M,100M,1G,3G", "--compare", "main~1", "--json"])).toEqual({
      sizes: [10, 100, 1024, 3072], compare: "main~1", json: true,
    });
    expect(parseOptions([]).sizes).toEqual([10]);
  });

  it.each([["--sizes"], ["--sizes", "0M"], ["--sizes", "1G,1024M"], ["--sizes", "10M,"],
    ["--sizes", "1.5G"], ["--compare", ""], ["--other"]])("rejects invalid arguments %s %s", (...args) => {
    expect(() => parseOptions(args)).toThrow();
  });

  it("requires a separate base comparison for paired view trials", () => {
    expect(parseOptions(["--view-state", "--compare", "main", "--sizes", "100M"])).toMatchObject({
      viewState: true, trials: 30, sizes: [100],
    });
    expect(() => parseOptions(["--view-state"])).toThrow();
    expect(() => parseOptions(["--view-state", "--compare", "main", "--repository-only"])).toThrow();
  });

  it("keeps scan iterations fixed and rejects unsupported view sample counts", () => {
    expect(parseOptions(["--repository-only"])).toMatchObject({ repositoryOnly: true });
    expect(() => parseOptions(["--trials", "7"])).toThrow();
    expect(() => parseOptions(["--repository-only", "--trials", "30"])).toThrow();
    expect(() => parseOptions(["--view-state", "--compare", "main", "--trials", "0"])).toThrow();
    expect(summarize(Array(8).fill({ ms: 1 }), 30)).toMatchObject({ status: "failed" });
  });

  it("excludes warmup, pools frame intervals and counts strictly slow frames", () => {
    const stage = summarize([100, 1, 2, 3, 4, 5, 6, 7].map(ms => ({ ms, frameMs: [25, 26] })));
    expect(stage.status).toBe("ok");
    if (stage.status !== "ok") throw new Error("Expected measured samples");
    expect(stage.metrics.ms).toMatchObject({ median: 4, p90: 7 });
    expect(stage.metrics.frameMs).toMatchObject({ n: 14, over25: 7 });
  });

  it("keeps a failed size visible while comparing independent successful stages", () => {
    const failed = summarize(Array(8).fill({ error: "ERR_STRING_TOO_LONG" }));
    const open = summarize(Array(8).fill({ openMs: 12 }));
    const scan = summarize(Array(8).fill({ scanMs: 4 }));
    const faster = summarize(Array(8).fill({ scanMs: 2 }));
    const base = { sha: "base", rows: [{ sizeMiB: 1024, open: failed, scan }] };
    const head = { sha: "head", rows: [{ sizeMiB: 1024, open, scan: faster }] };
    const table = compareTable(base, head);
    expect(failed).toEqual({ status: "failed", error: "ERR_STRING_TOO_LONG" });
    expect(table).toContain("failed (ERR_STRING_TOO_LONG)");
    expect(table).toContain("2.00×");
    expect(table).not.toMatch(/0\.00×|Infinity|NaN/);
  });

  it("never publishes partial, nonfinite or failed measurements as timings", () => {
    expect(summarize([{ ms: 1 }]).status).toBe("failed");
    expect(summarize(Array(8).fill({ ms: Number.NaN })).status).toBe("failed");
    expect(summarize([...Array(7).fill({ ms: 1 }), { error: "ERR_STRING_TOO_LONG" }]).status).toBe("failed");
  });

  it("reports a failed scan without a speedup", () => {
    const scan = summarize(Array(8).fill({ scanMs: 1, peakRssMiB: 42 }));
    const base = { sha: "before", rows: [{ sizeMiB: 3072, scan }] };
    const failed = summarize([{ error: "resource" }]);
    const table = repositoryTable(base, { sha: "after", rows: [{ sizeMiB: 3072, scan: failed }] });
    expect(table).toContain("failed (resource) | —");
    expect(table).toContain("≤4000 ms | FAIL");
  });

  it("rejects missing intervals even when other pages reported frames", () => {
    expect(summarize([...Array(7).fill({ frameMs: [15, 16] }), { frameMs: [] }]).status).toBe("failed");
  });

  it("keeps zero whole-file reads distinct from failed scans on both sides", () => {
    const open = summarize(Array(8).fill({ error: "ERR_STRING_TOO_LONG" }));
    const scan = summarize(Array(8).fill({ wholeReads: 0 }));
    const run = { sha: "same", rows: [{ sizeMiB: 3072, open, scan }] };
    const table = compareTable(run, run);
    expect(table).toContain("failed (ERR_STRING_TOO_LONG) | failed (ERR_STRING_TOO_LONG) | —");
    expect(table).toContain("0 (0) | 0 (0) | —");
  });
});
