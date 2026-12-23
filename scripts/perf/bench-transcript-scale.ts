/** bun scripts/perf/bench-transcript-scale.ts --sizes 10M,100M,1G,3G [--compare <ref>] [--json] */
import { execFileSync } from "node:child_process";
import { existsSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { createBenchmarkRoot, runChild, withBenchmarkCleanup } from "./transcript-scale/cleanup.js";
import { MIB, STRIDE } from "./transcript-scale/fixture.js";
import { repositoryTable, compareTable, ITERATIONS, parseOptions, type SizeRow, type Stage } from "./transcript-scale/results.js";
import type { Job } from "./transcript-scale/worker.js";
import { pageTable, type PageResult } from "./transcript-scale/page-results.js";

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
    pages: [] as PageResult[],
    indexTrials: options.trials,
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
      if (options.pages) {
        try {
          const supported = existsSync(join(cwd, "src/ipc/transcript-page-service.ts"));
          console.error(sha.slice(0, 10), sizeMiB, "MiB pages", supported ? "measuring" : "unavailable");
          await runChild(signal, supported ? cwd : repo, "node", ["--expose-gc", "--import", "tsx",
            join(supported ? scripts : harness, "page-worker.ts"), home, String(sizeMiB), String(options.trials),
            supported ? "measure" : "fixture"], { ...process.env, AVE_HOME: home, HOME: home, NODE_ENV: "production" });
          report.pages.push(JSON.parse(readFileSync(join(home, "pages.json"), "utf8")));
        } catch (error) {
          signal.throwIfAborted();
          failure(error, "pages");
          report.pages.push({ sizeMiB, status: "failed" });
          process.exitCode = 1;
        }
        return;
      }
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
        const row: SizeRow = { sizeMiB, scan };
        if (existsSync(join(cwd, "src/memory/transcript-index.ts"))) {
          const indexHome = mkdtempSync(join(home, "progress-"));
          try {
            // Keep the writer's retained ID array and process high-water mark out of recovery.
            row.index = {};
            for (const phase of ["index", "recover"]) {
              console.error(`${sha.slice(0, 10)} ${sizeMiB} MiB ${phase}`);
              await runChild(signal, cwd, "node", ["--expose-gc", "--import", "tsx",
                join(scripts, "../transcript-index-scenarios.ts"), indexHome, String(sizeMiB), String(options.trials), phase],
              { ...process.env, AVE_HOME: indexHome, HOME: indexHome, NODE_ENV: "production" });
              Object.assign(row.index, JSON.parse(readFileSync(join(indexHome, `${phase}.json`), "utf8")));
            }
          } catch (error) {
            signal.throwIfAborted();
            row.index = { ...row.index, [row.index?.["index-cold"] ? "index-recover" : "index-cold"]: failure(error, "index") };
          }
        }
        const failed = scan.status === "failed" || Object.values(row.index ?? {}).some(stage => stage.status === "failed");
        rows.push({ ...row, status: failed ? "failed" : "ok" });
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
  if (options.pages && !existsSync(join(checkout, "src/ipc/transcript-page-service.ts"))) {
    return target(checkout, sha, harness);
  }
  await runChild(signal, checkout, "bun", ["install", "--frozen-lockfile"]);
  // Use the caller's probes even when the historical checkout predates the benchmark.
  const perf = join(checkout, "scripts/perf");
  mkdirSync(perf, { recursive: true });
  const scripts = mkdtempSync(join(perf, "transcript-scale-"));
  cpSync(harness, scripts, { recursive: true });
  if (options.repositoryOnly && existsSync(join(checkout, "src/memory/transcript-index.ts"))) {
    cpSync(join(harness, "../transcript-index-scenarios.ts"), join(perf, "transcript-index-scenarios.ts"));
  }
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
  if (options.repositoryOnly && (head.report.rows.some(row => row.status === "failed" || !row.index)
    || base?.report.rows.some(row => row.status === "failed"))) process.exitCode = 1;
  if (base) {
    const markdown = options.pages ? pageTable(base.report.pages, head.report.pages)
      : options.repositoryOnly ? repositoryTable(base.report, head.report) : compareTable(base.report, head.report);
    if (options.json) {
      console.error(markdown);
      console.log(JSON.stringify({ base: base.report, head: head.report, markdown }, null, 2));
    } else console.log(markdown);
  } else console.log(JSON.stringify(head.report, null, 2));
});
