/**
 * Windows PowerShell classification cost on the contained (MXC) route, end to end and by stage.
 *
 *   bun scripts/perf/bench-win-powershell-classify.ts [--json] [--warmup N] [--iterations N] [--classify-only]
 *
 * The body (bench-win-powershell-classify.body.test.ts) runs under the Vitest harness so the container runtime root, the
 * sandbox HOMEs and every profile path stay in the run's isolated test directories; it starts real containers with the
 * installed launcher and never touches the account's own runtime root. Needs the native helpers built
 * (`bun run build:windows-job`, `bun run build:windows-path-kind`) and a host where the container start probe passes.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BenchRow { metric: string; median: number; p90: number; samples: number[] }
export interface BenchResult {
  host: string; warmup: number; iterations: number; firstCallMs: number; pathEntries: number;
  rows: BenchRow[]; stages: Record<string, BenchRow[]>;
  /** How each parser launch's container policy reached the launcher: inline on its command line, or over a named pipe. */
  transports: Record<string, string[]>;
}

if (process.platform !== "win32") throw new Error("bench-win-powershell-classify measures the Windows container route; run it on Windows.");

function argument(name: string, fallback: number): number {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? fallback : Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

const json = process.argv.includes("--json");
const warmup = argument("--warmup", 1);
const iterations = argument("--iterations", 7);
const classifyOnly = process.argv.includes("--classify-only");
const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const scratch = mkdtempSync(join(tmpdir(), "ave-bench-ps-classify-"));
const out = join(scratch, "result.json");
try {
  const run = spawnSync(process.execPath, [
    join(repo, "scripts/run-vitest-under-electron.mjs"), "run",
    "--config", join(repo, "scripts/perf/bench-win-powershell-classify.vitest.config.mjs"),
    "--maxWorkers=1", "--reporter=dot",
  ], {
    cwd: repo, stdio: ["ignore", json ? "pipe" : "inherit", "inherit"], encoding: "utf8",
    env: { ...process.env, AVE_BENCH_OUT: out, AVE_BENCH_WARMUP: String(warmup), AVE_BENCH_ITERATIONS: String(iterations),
      AVE_BENCH_CLASSIFY_ONLY: classifyOnly ? "1" : "0" },
  });
  if (run.status !== 0) {
    if (json && run.stdout) process.stderr.write(run.stdout);
    throw new Error(`bench body exited with ${run.status ?? run.signal}`);
  }
  const result = JSON.parse(readFileSync(out, "utf8")) as BenchResult;
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`host ${result.host}, PATH entries ${result.pathEntries}, warm-up ${result.warmup}, iterations ${result.iterations}`);
    for (const row of result.rows) {
      const transport = result.transports[row.metric]?.join("/") ?? "";
      console.log(`${row.metric.padEnd(66)} median ${row.median.toFixed(1)}  p90 ${row.p90.toFixed(1)}  ${transport}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
