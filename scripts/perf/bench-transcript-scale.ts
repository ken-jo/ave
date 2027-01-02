/** bun scripts/perf/bench-transcript-scale.ts --sizes 10M,100M,1G,3G [--compare <ref>] [--json] */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { createBenchmarkRoot, runChild, withBenchmarkCleanup } from "./transcript-scale/cleanup.js";
import { MIB, STRIDE } from "./transcript-scale/fixture.js";
import { repositoryTable, compareTable, ITERATIONS, parseOptions, type SizeRow, type Stage } from "./transcript-scale/results.js";
import type { Job } from "./transcript-scale/worker.js";

const repo = resolve(import.meta.dirname, "../..");
const harness = join(import.meta.dirname, "transcript-scale");
if (process.argv.includes("--window")) {
  const { runWindowBench } = await import("./transcript-scale/window-comparison.js");
  await runWindowBench(repo, process.argv.slice(2));
  process.exit(0);
}
const options = parseOptions(process.argv.slice(2));
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const revision = (ref: string) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
const headSha = revision("HEAD");
const baseSha = options.compare && revision(options.compare);
const root = createBenchmarkRoot(tmpdir());
const checkout = join(root, "base");

function failure(error: unknown, operation: string): Stage {
  const cause = error as NodeJS.ErrnoException & { signal?: string };
  console.error(cause.message);
  return { status: "failed", error: cause.signal ?? cause.code ?? `${operation} failed` };
}

function target(cwd: string, sha: string, scripts: string) {
  const dir = mkdtempSync(join(root, "build-"));
  const rows: (SizeRow & { status: Stage["status"] })[] = [];
  const report = {
    workingTree: cwd === repo && !!git("status", "--porcelain"),
    sha,
    host: {
      platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model, memoryMiB: totalmem() / MIB,
      node: execFileSync("node", ["--version"], { encoding: "utf8" }).trim(), bun: process.versions.bun,
    },
    seed: 0, turnBytes: STRIDE, warmups: 1, iterations: ITERATIONS, rows,
  };

  async function measure(sizeMiB: number, signal: AbortSignal) {
    const home = mkdtempSync(join(root, "fixture-"));
    function worker(job: Job | "fixture") {
      return runChild(signal, cwd, "node", [
        "--expose-gc", "--import", "tsx", join(scripts, "worker.ts"), job, dir, String(sizeMiB),
      ], { ...process.env, AVE_HOME: home, HOME: home, NODE_ENV: "production" });
    }
    async function run(job: Job): Promise<Stage> {
      console.error(`${sha.slice(0, 10)} ${sizeMiB} MiB ${job}`);
      try {
        await worker(job);
        return JSON.parse(readFileSync(join(home, `${job}.json`), "utf8"));
      } catch (error) {
        signal.throwIfAborted();
        return failure(error, job);
      }
    }

    try {
      try {
        await worker("fixture");
      } catch (error) {
        signal.throwIfAborted();
        const failed = failure(error, "fixture");
        rows.push({ sizeMiB, status: "failed", open: failed, scan: failed });
        return;
      }
      const scan = await run("scan");
      if (options.repositoryOnly) {
        rows.push({ sizeMiB, scan, status: scan.status });
        return;
      }
      const open = await run("open");
      const row: SizeRow = { sizeMiB, open, scan };
      if (open.status === "ok") {
        row.renderer = await run("renderer");
        if (sizeMiB === 10) row.fourTiles = await run("fourTiles");
      }
      const failed = [open, scan, row.renderer, row.fourTiles].some(stage => stage?.status === "failed");
      rows.push({ ...row, status: failed ? "failed" : "ok" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  return { report, measure };
}

// A frozen install may register repository hooks. Keep the comparison checkout and its git
// configuration in the disposable directory when running repository diagnostics.
const local = join(root, "source.git");
const worktree = (...args: string[]) => options.repositoryOnly
  ? execFileSync("git", ["-C", local, "worktree", ...args])
  : git("worktree", ...args);
let attached = false;
async function installBase(sha: string, signal: AbortSignal) {
  if (options.repositoryOnly) git("clone", "--local", "--bare", "--shared", repo, local);
  worktree("add", "--detach", checkout, sha);
  attached = true;
  await runChild(signal, checkout, "bun", ["install", "--frozen-lockfile"]);
  // Use the caller's probes even when the historical checkout predates the benchmark.
  const perf = join(checkout, "scripts/perf");
  mkdirSync(perf, { recursive: true });
  const scripts = mkdtempSync(join(perf, "transcript-scale-"));
  cpSync(harness, scripts, { recursive: true });
  return target(checkout, sha, scripts);
}

await withBenchmarkCleanup(root, () => {
  if (attached) worktree("remove", "--force", checkout);
}, async signal => {
  if (options.viewState && baseSha) {
    const { compareViews } = await import("./transcript-scale/view-comparison.js");
    return compareViews(signal, repo, root, baseSha, headSha, options.sizes, options.trials ?? 30, options.json);
  }
  const base = baseSha ? await installBase(baseSha, signal) : undefined;
  const head = target(repo, headSha, harness);
  for (const size of options.sizes) {
    await base?.measure(size, signal);
    await head.measure(size, signal);
  }
  if (options.repositoryOnly && (head.report.rows.some(row => row.status === "failed")
    || base?.report.rows.some(row => row.status === "failed"))) process.exitCode = 1;
  if (base) {
    const markdown = options.repositoryOnly ? repositoryTable(base.report, head.report) : compareTable(base.report, head.report);
    if (options.json) {
      console.error(markdown);
      console.log(JSON.stringify({ base: base.report, head: head.report, markdown }, null, 2));
    } else console.log(markdown);
  } else console.log(JSON.stringify(head.report, null, 2));
});
