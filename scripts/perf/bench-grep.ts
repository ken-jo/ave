/**
 * grep_files wall time and search-process count on a fixed synthetic tree.
 *
 *   bun scripts/perf/bench-grep.ts [--json] [--files=5000] [--iterations=7]
 *
 * Builds 50 folders of 100 files (deterministic contents from a fixed seed), then runs `searchWithRipgrep` attended and
 * scheduled (every candidate authorized) with a rare pattern (one matching file) and a common pattern (every file).
 * Wall time uses the bundled ripgrep directly. The process count uses a wrapper executable that records each start and
 * then runs the same ripgrep, in separate runs so the wrapper's cost never enters the timings.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { GrepFilesInputSchema, resolveBundledRipgrep, searchWithRipgrep } from "../../src/tools/grep-search.js";

const args = process.argv.slice(2);
const option = (name: string, fallback: number): number => {
  const raw = args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  return raw === undefined ? fallback : Number(raw);
};
const json = args.includes("--json");
const FILES = option("files", 5_000);
const ITERATIONS = option("iterations", 7);
const WARMUP = 1;
const FOLDERS = 50;
const SEED = 0x5eed;

if (process.platform === "win32") throw new Error("bench-grep counts processes with a POSIX shell wrapper; run it on macOS or Linux.");

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function buildTree(root: string): void {
  const random = mulberry32(SEED);
  const perFolder = Math.ceil(FILES / FOLDERS);
  let written = 0;
  for (let folder = 0; folder < FOLDERS && written < FILES; folder += 1) {
    const dir = join(root, `pkg${String(folder).padStart(2, "0")}`);
    mkdirSync(dir);
    for (let file = 0; file < perFolder && written < FILES; file += 1) {
      const lines: string[] = [];
      const count = 10 + Math.floor(random() * 30);
      for (let line = 0; line < count; line += 1) {
        lines.push(`export const value${line} = ${Math.floor(random() * 1_000_000)}; // commonToken filler`);
      }
      if (written === Math.floor(FILES / 2)) lines.push("export const rareNeedle = true;");
      writeFileSync(join(dir, `mod${String(file).padStart(3, "0")}.ts`), `${lines.join("\n")}\n`);
      written += 1;
    }
  }
}

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => {
    const value = sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
    if (value === undefined) throw new Error("bench-grep: no measured iterations");
    return value;
  };
  return { median: at(0.5), p90: at(0.9) };
}

const work = mkdtempSync(join(tmpdir(), "ave-bench-grep-"));
try {
  const tree = join(work, "tree");
  mkdirSync(tree);
  buildTree(tree);
  const ripgrep = resolveBundledRipgrep();
  const counter = join(work, "spawns.log");
  const wrapper = join(work, "rg-counting.sh");
  writeFileSync(wrapper, `#!/bin/sh\necho x >> '${counter}'\nexec '${ripgrep}' "$@"\n`);
  chmodSync(wrapper, 0o755);

  const cases = [
    { name: "rare", pattern: "rareNeedle" },
    { name: "common", pattern: "commonToken" },
  ] as const;
  const modes = ["attended", "scheduled"] as const;
  const rows: Record<string, unknown>[] = [];
  for (const { name, pattern } of cases) {
    for (const mode of modes) {
      const input = GrepFilesInputSchema.parse({ pattern, outputMode: "files_with_matches" });
      const authorize = mode === "scheduled" ? () => true : undefined;
      const run = async (executable: string): Promise<void> => {
        const result = await searchWithRipgrep(tree, input, undefined, () => executable, undefined, authorize);
        if (result.isError || result.metadata?.matchCount === 0) throw new Error(`${name}/${mode} search failed: ${result.output}`);
      };
      for (let index = 0; index < WARMUP; index += 1) await run(ripgrep);
      const times: number[] = [];
      for (let index = 0; index < ITERATIONS; index += 1) {
        const start = performance.now();
        await run(ripgrep);
        times.push(performance.now() - start);
      }
      writeFileSync(counter, "");
      await run(wrapper);
      const spawns = readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
      const { median, p90 } = stats(times);
      rows.push({ pattern: name, mode, files: FILES, iterations: ITERATIONS, medianMs: Math.round(median), p90Ms: Math.round(p90), spawns });
    }
  }
  if (json) console.log(JSON.stringify({ files: FILES, seed: SEED, warmup: WARMUP, iterations: ITERATIONS, rows }, null, 2));
  else for (const row of rows) console.log(`${row.pattern}/${row.mode}: median ${row.medianMs} ms, p90 ${row.p90Ms} ms, spawns ${row.spawns}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
