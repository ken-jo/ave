import { describe, expect, it } from "vitest";
import {
  compareTable,
  parseOptions,
  summarize,
} from "../../scripts/perf/transcript-scale/results.js";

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
