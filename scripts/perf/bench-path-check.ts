/**
 * Attended wall time of one path check and of the file tools around it, on Windows, macOS and Linux.
 *
 *   bun scripts/perf/bench-path-check.ts [--json] [--iterations=5]
 *
 * `path-check` judges one ordinary file, `read-file` and `edit-file` run the whole tool on a small one. Each iteration is
 * the mean of twenty calls. Run it from the repository root.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { configureHostResources } from "../../src/main/host-resources.js";
import { isSensitivePath } from "../../src/permissions/sensitive-paths.js";
import { EditFileTool, ReadFileTool } from "../../src/tools/file-tools.js";

const json = process.argv.includes("--json");
const ITERATIONS = Number(process.argv.find(arg => arg.startsWith("--iterations="))?.split("=")[1] ?? 5);
const WARMUP = 1;
const CALLS = 20;

function at(sorted: readonly number[], quantile: number): number {
  return Math.round((sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)] ?? Number.NaN) * 10) / 10;
}

configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
const work = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-path-check-")));
const rows: { case: string; medianMs: number; p90Ms: number }[] = [];
try {
  const file = join(work, "sample.ts");
  writeFileSync(file, "export const value = 0;\n");
  const context = { cwd: work, extraAllowedDirectories: [], metadata: { sessionId: "bench" } };
  let edits = 0;
  const cases: Record<string, () => unknown> = {
    "path-check": () => { if (isSensitivePath(file) !== null) throw new Error("The sample file was refused"); },
    "read-file": () => new ReadFileTool().execute({ path: file }, context),
    "edit-file": () => new EditFileTool().execute({ path: file, oldText: `= ${edits};`, newText: `= ${++edits};` }, context),
  };
  for (const [name, run] of Object.entries(cases)) {
    const times: number[] = [];
    for (let index = 0; index < WARMUP + ITERATIONS; index += 1) {
      const start = performance.now();
      for (let call = 0; call < CALLS; call += 1) {
        const result = await run() as { isError?: boolean; output: string } | undefined;
        if (result?.isError) throw new Error(`${name}: ${result.output.slice(0, 300)}`);
      }
      if (index >= WARMUP) times.push((performance.now() - start) / CALLS);
    }
    times.sort((left, right) => left - right);
    rows.push({ case: name, medianMs: at(times, 0.5), p90Ms: at(times, 0.9) });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (json) console.log(JSON.stringify({ calls: CALLS, warmup: WARMUP, iterations: ITERATIONS, rows }));
else for (const row of rows) console.log(`${row.case}: median ${row.medianMs} ms, p90 ${row.p90Ms} ms`);
