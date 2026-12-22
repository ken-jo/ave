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
import { pageTable } from "../../scripts/perf/transcript-scale/page-results.js";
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
    expect(() => parseOptions(["--view-state", "--compare", "main", "--pages"])).toThrow();
  });

  it("compares only matching page fixtures and enforces maxima even outside the p90", () => {
    expect(parseOptions(["--pages", "--trials", "30"])).toMatchObject({ pages: true, repositoryOnly: true, trials: 30 });
    const base = { sizeMiB: 1024, digest: "sample", status: "unavailable" as const };
    const head = { ...base, status: "ok" as const, trials: Array.from({ length: 30 }, (_, i) => ({
      openMs: 3, receiveMs: 11, repeatMs: 2, firstByteMs: 5, verifyMs: 1, reads: i === 29 ? 2 : 1,
      envelope: i === 29 ? 524289 : 524288, heapMiB: 20, externalMiB: 30, postGcMiB: 18, peakMiB: 70,
    })) };
    const report = pageTable([base], [head]);
    expect(report).toContain("structuredClone");
    expect(report).toMatch(/page-receive.*unavailable.*harness pass, IPC gate open/);
    expect(report).toMatch(/page-envelope.*fail/);
    expect(report).toMatch(/page-fan-in.*fail/);
    expect(() => pageTable([base], [{ ...head, digest: "different" }])).toThrow("Fixture mismatch");
  });

  it("isolates repository trials and refuses unsupported sample counts", () => {
    expect(parseOptions(["--repository-only", "--trials", "30"])).toMatchObject({ repositoryOnly: true, trials: 30 });
    expect(() => parseOptions(["--trials", "7"])).toThrow();
    expect(() => parseOptions(["--repository-only", "--trials", "0"])).toThrow();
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

  it("reports an unavailable base and a failed index without a speedup", () => {
    const scan = summarize(Array(8).fill({ scanMs: 1, peakRssMiB: 42 }));
    const base = { sha: "before", rows: [{ sizeMiB: 1024, scan }] };
    const index = { "index-cold": summarize([{ error: "resource" }]) };
    const table = repositoryTable(base, { sha: "after", rows: [{ sizeMiB: 1024, scan, index }] });
    expect(table).toContain("unavailable | failed (resource) | —");
    expect(table).toContain("≤8000 ms | FAIL");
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
