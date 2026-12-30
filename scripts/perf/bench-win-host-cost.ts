/**
 * Windows per-call host cost of a built-in read_file and a PowerShell classification, measured warm on the shipped helper.
 *
 *   node --import tsx scripts/perf/bench-win-host-cost.ts [--json] [--warmup N] [--iterations N]
 *
 * The driver bundles the measured body and the path-facts worker into dist/ with the helper image pin defined, as the
 * main bundle does, so the helper image check and the warm drive session behave as in a build. The body runs in a child
 * Node process with a fixture project and home under TMPDIR. Build the helper first: bun run build:windows-path-kind.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginBuild } from "esbuild";

const BODY_ENV = "AVE_BENCH_WIN_HOST_COST_BODY";
const SYNC_START_COUNTER = "__aveBenchSyncStart";
const READ_LINES = 200;
const POWERSHELL_COMMAND = "Get-ChildItem -LiteralPath . -Name | Select-Object -First 3";

type Sample = { readMs: number; readSpawns: number };
type Metric = { median: number; p90: number; samples: number[] };
type BodyResult = {
  readFile: { ms: Metric; spawns: Metric };
  powershellClassify: { ms: Metric } | { unmeasured: string };
};

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function metric(samples: number[]): Metric {
  return { median: quantile(samples, 0.5), p90: quantile(samples, 0.9), samples };
}

function argument(name: string, fallback: number): number {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? fallback : Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function body(): Promise<void> {
  const warmup = argument("--warmup", 2);
  const iterations = argument("--iterations", 11);
  const repo = process.env.AVE_BENCH_REPO ?? "";
  const scratch = process.env.AVE_BENCH_SCRATCH ?? "";
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  // The CommonJS exports are writable; syncBuiltinESMExports carries the counters to every ESM importer.
  const childProcess: unknown = createRequire(import.meta.url)("node:child_process");
  let spawns = 0;
  const mutable = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    const original = mutable[name];
    if (original === undefined) continue;
    mutable[name] = (...args: unknown[]) => {
      spawns += 1;
      return original(...args);
    };
  }
  syncBuiltinESMExports();
  // Direct Windows starts do not reach child_process; the build routes them through this counter.
  Object.assign(globalThis, { [SYNC_START_COUNTER]: () => { spawns += 1; } });

  const project = join(scratch, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "fixed.txt"), Array.from({ length: READ_LINES }, (_, index) => `line ${index} of the fixed input`).join("\n"));
  process.env.AVE_HOME = join(scratch, "home");

  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: join(repo, "resources"), isPackaged: false });
  const { windowsDriveSessionStats } = await import("../../src/shared/windows-boot-path-facts.js");
  const { ToolExecutor } = await import("../../src/tools/executor.js");
  const { ToolRegistry } = await import("../../src/tools/registry.js");
  const { ReadFileTool } = await import("../../src/tools/file-tools.js");
  const { PermissionManager } = await import("../../src/permissions/permission-manager.js");
  const { validatePowerShellCommandStructure } = await import("../../src/tools/shell-tools.js");

  const manager = new PermissionManager(join(scratch, "permissions.json"));
  manager.setMode("strict");
  const registry = new ToolRegistry();
  registry.register(new ReadFileTool());
  const gate = { requestAndWait: async () => ({ choice: "deny-once" }) };
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate as never, undefined);
  // The drive session's helper child is created natively; count each start as one spawn.
  const launches = () => spawns + windowsDriveSessionStats.starts;

  const samples: Sample[] = [];
  for (let index = 0; index < warmup + iterations; index += 1) {
    const before = launches();
    const started = performance.now();
    const [result] = await executor.executeAll([{ id: `bench-read-${index}`, name: "read_file", input: { path: "fixed.txt" } }], {
      executionCwd: project, sessionId: "bench-win-host-cost", permissionContext: { trustOrigin: "user-keyboard" },
    } as never);
    const readMs = performance.now() - started;
    if (result === undefined || result.is_error === true || !String(result.content).includes(`line ${READ_LINES - 1} of the fixed input`)) {
      throw new Error(`read_file did not return the fixed input: ${String(result?.content).slice(0, 300)}`);
    }
    if (index >= warmup) samples.push({ readMs, readSpawns: launches() - before });
  }

  // Classification counts only when a parser really ran and returned a summary for the fixed command.
  let powershell: BodyResult["powershellClassify"];
  let parserProbe: string | null;
  try {
    parserProbe = await validatePowerShellCommandStructure(POWERSHELL_COMMAND);
  } catch (error) {
    parserProbe = error instanceof Error ? error.message : String(error);
  }
  if (parserProbe !== null) {
    powershell = { unmeasured: `no PowerShell parser ran on this route: ${parserProbe}` };
  } else {
    const times: number[] = [];
    for (let index = 0; index < warmup + iterations; index += 1) {
      const started = performance.now();
      const reason = await validatePowerShellCommandStructure(POWERSHELL_COMMAND);
      const elapsed = performance.now() - started;
      if (reason !== null) throw new Error(`PowerShell classification changed: ${reason}`);
      if (index >= warmup) times.push(elapsed);
    }
    powershell = { ms: metric(times) };
  }

  const result: BodyResult = {
    readFile: { ms: metric(samples.map(sample => sample.readMs)), spawns: metric(samples.map(sample => sample.readSpawns)) },
    powershellClassify: powershell,
  };
  writeFileSync(process.env.AVE_BENCH_RESULT ?? "", JSON.stringify(result));
  process.exit(0);
}

async function driver(): Promise<void> {
  if (process.platform !== "win32") throw new Error("This benchmark measures Windows host costs");
  const warmup = argument("--warmup", 2);
  const iterations = argument("--iterations", 11);
  if (iterations < 7) throw new Error("--iterations must be at least 7");
  const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const { build } = await import("esbuild");
  const { MAIN_BUNDLE_EXTERNALS } = await import("../lib/main-bundle-externals.mjs");
  const { windowsPeImageDigest } = await import("../lib/windows-path-kind-image-digest.mjs");
  const helperDir = join(repo, "resources", "windows-path-kind", process.arch);
  const pin = (file: string) => JSON.stringify(windowsPeImageDigest(readFileSync(join(helperDir, file))));
  const outdir = join(repo, "dist", "bench-win-host-cost");
  rmSync(outdir, { recursive: true, force: true });
  const common = {
    absWorkingDir: repo, outdir, bundle: true, format: "esm" as const, platform: "node" as const, target: ["node22"],
    external: [...MAIN_BUNDLE_EXTERNALS], logLevel: "warning" as const, charset: "utf8" as const,
    define: {
      __AVE_WINDOWS_PATH_KIND_SHA256__: pin("ave-path-kind.exe"),
      __AVE_WINDOWS_PATH_FACTS_SHA256__: pin("ave_path_facts.dll"),
      __AVE_WINDOWS_OWNER_CLAIM_SHA256__: pin("ave-owner-claim.exe"),
      __AVE_WINDOWS_JOB_SHA256__: "null", __AVE_MACOS_DIR_OPS_SHA256__: "null", __AVE_MACOS_HOLDER_SWEEP_SHA256__: "null",
    },
    banner: { js: `import { createRequire as __aveCreateRequire } from "node:module";\nconst require = __aveCreateRequire(import.meta.url);\n` },
  };
  const countSyncStarts = {
    name: "count-sync-starts",
    setup(builder: PluginBuild) {
      builder.onResolve({ filter: /\/sync-process\.js$/ }, args => args.namespace === "counted"
        ? undefined : { path: join(args.resolveDir, args.path).replace(/\.js$/u, ".ts"), namespace: "counted" });
      builder.onLoad({ filter: /.*/, namespace: "counted" }, args => ({
        resolveDir: dirname(args.path),
        contents: `import * as actual from "./sync-process.js";
          const counted = start => (...args) => { globalThis.${SYNC_START_COUNTER}?.(); return start(...args); };
          export const spawnProcessSync = counted(actual.spawnProcessSync), execProcessSync = counted(actual.execProcessSync);`,
      }));
    },
  };
  await build({ ...common, plugins: [countSyncStarts], entryPoints: { "bench-win-host-cost-body": fileURLToPath(import.meta.url) }, external: [...MAIN_BUNDLE_EXTERNALS, "esbuild"] });
  await build({ ...common, entryPoints: { "windows-boot-path-facts-worker": join(repo, "src", "main", "windows-boot-path-facts-worker-main.ts") } });

  const scratch = mkdtempSync(join(process.env.TMPDIR ?? process.env.TEMP ?? repo, "ave-bench-win-host-cost-"));
  const resultPath = join(scratch, "result.json");
  try {
    const run = spawnSync(process.execPath, [join(outdir, "bench-win-host-cost-body.js"), "--warmup", String(warmup), "--iterations", String(iterations)], {
      cwd: repo, encoding: "utf8", windowsHide: true,
      env: { ...process.env, [BODY_ENV]: "1", AVE_BENCH_REPO: repo, AVE_BENCH_SCRATCH: scratch, AVE_BENCH_RESULT: resultPath, LOG_LEVEL: "silent" },
    });
    if (run.status !== 0) throw new Error(`benchmark body failed (${run.status}): ${run.stderr.slice(-2000)}`);
    const measured = JSON.parse(readFileSync(resultPath, "utf8")) as BodyResult;
    const report = {
      host: `${process.platform}-${process.arch} node ${process.versions.node}`,
      warmup, iterations, readLines: READ_LINES, powershellCommand: POWERSHELL_COMMAND,
      readFileHostMs: measured.readFile.ms,
      spawnsPerReadFile: measured.readFile.spawns,
      powershellClassifyMs: measured.powershellClassify,
    };
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }
    const line = (name: string, value: Metric) => `${name}: median ${value.median.toFixed(2)} p90 ${value.p90.toFixed(2)}`;
    console.log(report.host);
    console.log(line("read_file host ms", report.readFileHostMs));
    console.log(line("spawns per read_file", report.spawnsPerReadFile));
    const ps = report.powershellClassifyMs;
    console.log("ms" in ps ? line("PowerShell classify ms", ps.ms) : `PowerShell classify ms: unmeasured (${ps.unmeasured})`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await (process.env[BODY_ENV] === "1" ? body() : driver());
