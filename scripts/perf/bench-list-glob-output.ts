/**
 * Result tokens of list_files and glob_files (token audit item 4, probe 7).
 *
 *   bun scripts/perf/bench-list-glob-output.ts [--json] [--iterations=7]
 *
 * Builds three fixture trees in a temp dir (flat 100 files, nested 1,000, monorepo 5,000) and runs the
 * real `ListFilesTool` and `GlobFilesTool` (local route) on each, from a session cwd outside the tree so
 * a bare relative path would not resolve. It reports the result tokens (`estimateTokens`, the estimator
 * the engine budgets with), the entries returned and the wall time. It then takes the last listed file
 * of each result, resolves it the way the result tells the model to (absolute `path` in the JSON form,
 * header root + relative path in the text form) and runs `read_file` on it: every follow-up must read.
 * Runs unchanged on a base that still emits JSON.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { GlobFilesTool, ListFilesTool, ReadFileTool } from "../../src/tools/file-tools.js";
import type { ToolExecutionContext } from "../../src/tools/base.js";
import { estimateTokens } from "../../src/shared/token-estimate.js";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const json = args.includes("--json");
const ITERATIONS = Number(option("iterations", "7"));

const scratch = mkdtempSync(join(tmpdir(), "ave-bench-list-glob-"));
const outside = join(scratch, "elsewhere");
mkdirSync(outside);

function file(path: string, size: number): void {
  writeFileSync(path, "x".repeat(size));
}

interface Tree { name: string; root: string; files: number; listDepth: number; glob: string }

function flat(): Tree {
  const root = join(scratch, "flat");
  mkdirSync(root);
  for (let i = 0; i < 100; i += 1) file(join(root, `module_${String(i).padStart(3, "0")}.ts`), 100 + i * 37);
  return { name: "flat 100", root, files: 100, listDepth: 1, glob: "**/*.ts" };
}

function nested(): Tree {
  const root = join(scratch, "nested");
  let count = 0;
  for (let a = 0; a < 10; a += 1) {
    for (let b = 0; b < 10; b += 1) {
      const dir = join(root, `area_${a}`, `feature_${b}`);
      mkdirSync(dir, { recursive: true });
      for (let c = 0; c < 10; c += 1) {
        file(join(dir, c % 3 === 0 ? `component_${c}.test.ts` : `component_${c}.ts`), 200 + count * 13);
        count += 1;
      }
    }
  }
  return { name: "nested 1,000", root, files: count, listDepth: 3, glob: "**/*.test.ts" };
}

function monorepo(): Tree {
  const root = join(scratch, "monorepo");
  let count = 0;
  const kinds = ["src/components", "src/hooks", "src/lib", "test/unit", "test/e2e"];
  for (let p = 0; count < 5_000; p += 1) {
    const pkg = join(root, "packages", `package-${String(p).padStart(2, "0")}`);
    mkdirSync(pkg, { recursive: true });
    file(join(pkg, "package.json"), 400);
    count += 1;
    for (const kind of kinds) {
      const dir = join(pkg, kind);
      mkdirSync(dir, { recursive: true });
      const n = kind.startsWith("src") ? 22 : 16;
      for (let i = 0; i < n && count < 5_000; i += 1) {
        file(join(dir, `${kind.split("/")[1]}-item-${String(i).padStart(2, "0")}.tsx`), 500 + count * 7);
        count += 1;
      }
    }
  }
  return { name: "monorepo 5,000", root, files: count, listDepth: 8, glob: "packages/*/src/**/*.tsx" };
}

const ctx = (): ToolExecutionContext => ({ cwd: outside, extraAllowedDirectories: [scratch], metadata: { sessionId: "bench-list-glob" } });

/** Resolve the last listed file the way the result presents it. */
function lastListedFile(output: string, kind: "list" | "glob"): string | undefined {
  if (output.startsWith("{")) {
    const body = JSON.parse(output) as { entries?: { path: string; type: string }[]; matches?: string[] };
    if (kind === "glob") return body.matches?.at(-1);
    return body.entries?.filter((entry) => entry.type === "file").at(-1)?.path;
  }
  const [header, ...lines] = output.split("\n");
  const root = header.split("\t")[0];
  const rows = lines.filter((line) => line.length > 0 && !line.split("\t")[0].endsWith("/"));
  const relative = rows.at(-1)?.split("\t")[0];
  return relative === undefined ? undefined : join(root, relative);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}
function p90(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
}

interface Row { tree: string; files: number; tool: string; tokens: number; chars: number; entries: number; wallMs: number; wallP90: number; followUpRead: boolean }

async function measure(tree: Tree, kind: "list" | "glob"): Promise<Row> {
  const run = () => kind === "list"
    ? new ListFilesTool().execute({ path: tree.root, depth: tree.listDepth, limit: 1_000 }, ctx())
    : new GlobFilesTool().execute({ path: tree.root, pattern: tree.glob, limit: 1_000 }, ctx());
  await run();
  const walls: number[] = [];
  let output = "";
  for (let i = 0; i < ITERATIONS; i += 1) {
    const started = performance.now();
    const result = await run();
    walls.push(performance.now() - started);
    if (result.isError) throw new Error(`${kind} failed on ${tree.name}: ${result.output}`);
    output = result.output;
  }
  const target = lastListedFile(output, kind);
  const read = target === undefined ? undefined : await new ReadFileTool().execute({ path: target, offset: 0, limit: 1 }, ctx());
  const entries = output.startsWith("{")
    ? ((JSON.parse(output) as { entries?: unknown[]; matches?: unknown[] }).entries ?? (JSON.parse(output) as { matches: unknown[] }).matches).length
    : output.split("\n").slice(1).filter((line) => line.length > 0).length;
  return {
    tree: tree.name,
    files: tree.files,
    tool: kind === "list" ? "list_files" : "glob_files",
    tokens: estimateTokens(output),
    chars: output.length,
    entries,
    wallMs: median(walls),
    wallP90: p90(walls),
    followUpRead: read !== undefined && !read.isError,
  };
}

try {
  const trees = [flat(), nested(), monorepo()];
  const rows: Row[] = [];
  for (const tree of trees) {
    rows.push(await measure(tree, "list"));
    rows.push(await measure(tree, "glob"));
  }
  if (json) console.log(JSON.stringify(rows));
  else {
    console.log("tree\tfiles\ttool\ttokens\tchars\tentries\twall ms median (p90)\tfollow-up read");
    for (const row of rows) {
      console.log(`${row.tree}\t${row.files}\t${row.tool}\t${row.tokens}\t${row.chars}\t${row.entries}\t${row.wallMs.toFixed(1)} (${row.wallP90.toFixed(1)})\t${row.followUpRead ? "ok" : "FAILED"}`);
    }
  }
  if (rows.some((row) => !row.followUpRead)) process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
