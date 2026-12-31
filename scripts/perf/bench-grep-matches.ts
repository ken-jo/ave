/**
 * Attended grep_files wall time by how many files match, on Windows, macOS and Linux.
 *
 *   bun scripts/perf/bench-grep-matches.ts [--json] [--iterations=5]
 *
 * Every tree holds 1,000 small files in folders of 20. `matching` of them hold the pattern; `protected` adds an .env file
 * that holds it too, `deep` puts the folders twelve levels down, `lines` finds thirty lines in each of 100 files,
 * `multiline` asks for a search that cannot join files, and `first-page` asks for 200 lines where the first of sixty large
 * files already holds them. Run it from the repository root.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { configureHostResources } from "../../src/main/host-resources.js";
import { GrepFilesInputSchema, searchWithRipgrep } from "../../src/tools/grep-search.js";

const json = process.argv.includes("--json");
const ITERATIONS = Number(process.argv.find(arg => arg.startsWith("--iterations="))?.split("=")[1] ?? 5);
const WARMUP = 1;
const FILES = 1_000;

interface Case { name: string; matching: number; protectedFile?: true; deep?: true; matchingLines?: number; multiline?: true; firstPage?: true }
const cases: Case[] = [
  { name: "none", matching: 0 },
  { name: "1", matching: 1 },
  { name: "10", matching: 10 },
  { name: "100", matching: 100 },
  { name: "1000", matching: 1_000 },
  { name: "100-protected", matching: 100, protectedFile: true },
  { name: "100-deep", matching: 100, deep: true },
  { name: "100-lines", matching: 100, matchingLines: 30 },
  { name: "100-multiline", matching: 100, multiline: true },
  { name: "first-page", matching: 60, firstPage: true },
];

function buildTree(root: string, { matching, protectedFile, deep, matchingLines = 1, firstPage }: Case): void {
  if (firstPage) {
    for (let index = 0; index < matching; index += 1) writeFileSync(join(root, `log${index}.txt`), "needle and the rest of the line\n".repeat(25_000));
    return;
  }
  const top = deep ? join(root, ...Array.from({ length: 12 }, (_, level) => `level${level}`)) : root;
  for (let index = 0; index < FILES; index += 1) {
    const folder = join(top, `pkg${String(Math.floor(index / 20)).padStart(2, "0")}`);
    if (index % 20 === 0) mkdirSync(folder, { recursive: true });
    // The matching files are spread evenly over the tree.
    const matches = index % (FILES / Math.max(1, matching)) === 0 && matching > 0;
    const lines = Array.from({ length: 40 }, (_, line) => `export const value${line} = ${index * line};`);
    if (matches) for (let line = 0; line < matchingLines; line += 1) lines[line + 5] = `export const needle${line} = true;`;
    writeFileSync(join(folder, `mod${String(index).padStart(4, "0")}.ts`), `${lines.join("\n")}\n`);
  }
  if (protectedFile) writeFileSync(join(top, "pkg00", ".env"), "needle=protected\n");
}

function at(sorted: readonly number[], quantile: number): number {
  return Math.round(sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)] ?? Number.NaN);
}

configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
const work = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-grep-matches-")));
const rows: { case: string; medianMs: number; p90Ms: number }[] = [];
try {
  for (const testCase of cases) {
    const tree = join(work, testCase.name);
    mkdirSync(tree);
    buildTree(tree, testCase);
    const input = GrepFilesInputSchema.parse({ pattern: "needle", limit: testCase.firstPage ? 200 : 1_000, multiline: testCase.multiline ?? false, outputMode: testCase.matchingLines || testCase.firstPage ? "content" : "files_with_matches" });
    const expected = testCase.firstPage ? 200 : Math.min(1_000, testCase.matching * (testCase.matchingLines ?? 1));
    const times: number[] = [];
    for (let index = 0; index < WARMUP + ITERATIONS; index += 1) {
      const start = performance.now();
      const result = await searchWithRipgrep(tree, input, undefined);
      if (index >= WARMUP) times.push(performance.now() - start);
      if (result.isError || result.metadata?.matchCount !== expected) throw new Error(`${testCase.name}: ${result.output.slice(0, 300)}`);
    }
    times.sort((left, right) => left - right);
    rows.push({ case: testCase.name, medianMs: at(times, 0.5), p90Ms: at(times, 0.9) });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (json) console.log(JSON.stringify({ files: FILES, warmup: WARMUP, iterations: ITERATIONS, rows }));
else for (const row of rows) console.log(`${row.case} matching: median ${row.medianMs} ms, p90 ${row.p90Ms} ms`);
process.exit(0);
