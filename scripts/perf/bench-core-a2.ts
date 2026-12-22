/** Run after build:main on macOS arm64. Count host launches, excluding work inside the native supervisor. */
import childProcess from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const SEED = 0x5eed_c0de;
const WARMUP = process.argv.includes("--one-warmup") ? 1 : 2;
const ITERATIONS = 15;

if (process.versions.bun) {
  // Use the host runtime's child_process implementation and native supervisor transport.
  const result = childProcess.spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Requires a native macOS arm64 shell supervisor");

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "shell-perf-")));
process.env.HOME = home;
process.env.AVE_HOME = join(home, "ave");
mkdirSync(join(home, "Library", "Caches"), { recursive: true });
const work = join(home, "work");
mkdirSync(work);

let launches = 0;
let sync = 0;
let ps = 0;
let pgrep = 0;
for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"] as const) {
  Object.defineProperty(childProcess, method, { value: new Proxy(childProcess[method], {
    apply(target, receiver, args) {
      launches++;
      if (method.endsWith("Sync")) sync++;
      if (basename(args[0]) === "ps") ps++;
      if (basename(args[0]) === "pgrep") pgrep++;
      return Reflect.apply(target, receiver, args);
    },
  }) });
}
syncBuiltinESMExports();

const { establishMxcRuntimeRoot, currentMxcRuntimeHost } = await import("../../src/permissions/mxc-runtime-root.js");
const { recordMxcBackgroundShell, finishMxcBackgroundShell } = await import("../../src/permissions/mxc-background-shell-marker.js");
const { buildSeatbeltShellRequest } = await import("../../src/permissions/mxc-macos.js");
const { posixPolicyLookups } = await import("../../src/permissions/mxc-posix.js");
const { buildPolicyModel, policyGrantRow } = await import("../../src/permissions/policy-model.js");
const { dropMxcShellStandbys, mxcShellSupervisorLocation, stageMxcShellRequest, startMxcShellSupervisor } =
  await import("../../src/permissions/mxc-shell-supervisor-client.js");
const { forceKillManagedChildProcess, spawnManaged } = await import("../../src/main/managed-child-processes.js");
const location = mxcShellSupervisorLocation({ isPackaged: false, resourcePath: resolve("resources") });
const model = buildPolicyModel({
  floors: [], userGrants: [], extensionManifests: [], launchGrants: [policyGrantRow(work, "rw", "launch-grant", true)],
});

async function shell(root: string) {
  launches = sync = ps = 0;
  const start = performance.now();
  const staging = mkdtempSync(join(root, "shell-"));
  const { request } = buildSeatbeltShellRequest({
    model, cwd: work, commandLine: `exec /bin/bash -c 'echo ${SEED}'`, timeoutMs: 30_000,
    lookups: posixPolicyLookups(home, true), env: { HOME: work, PATH: "/usr/bin:/bin" }, proxyUrl: "http://127.0.0.1:1",
  });
  const staged = await stageMxcShellRequest(join(staging, "request.json"), request);
  let markerMs: number | undefined;
  const launch = startMxcShellSupervisor(staged, request.process.timeout, undefined, () => {}, "bench", location, async grant => {
    const pid = launch.child.pid;
    if (!pid) throw new Error("Missing supervisor pid");
    const begin = performance.now();
    await recordMxcBackgroundShell(staging, pid, process.execPath);
    markerMs = performance.now() - begin;
    return grant();
  });
  let stdout = "";
  let stderr = "";
  launch.child.stdout.on("data", data => { stdout += data; });
  launch.child.stderr.on("data", data => { stderr += data; });
  const exit = await launch.completion;
  if (exit.code !== 0 || exit.cleanupUnverified || stdout.trim() !== String(SEED) || markerMs === undefined) {
    throw new Error(JSON.stringify({ exit, stdout, stderr }));
  }
  await finishMxcBackgroundShell(staging, false);
  return { shellMs: performance.now() - start, markerMs, hostSpawns: launches, psSpawns: ps, syncSpawns: sync };
}

async function cancel() {
  const child = spawnManaged("/bin/sh", ["-c", "/bin/sleep 10 & echo ready; wait"], { stdio: ["ignore", "pipe", "ignore"] });
  if (!child.stdout) throw new Error("Missing cancellation readiness pipe");
  const closed = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve(performance.now()));
  });
  await once(child.stdout, "data");
  sync = pgrep = 0;
  const start = performance.now();
  await forceKillManagedChildProcess(child, "bench");
  const cancelToCloseMs = (await closed) - start;
  if (pgrep !== 0) throw new Error(`Unexpected process probes during group cancellation: ${pgrep}`);
  return { cancelToCloseMs, treeProbes: pgrep, syncTreeProbes: sync };
}

try {
  if (currentMxcRuntimeHost().cacheHome !== join(home, "Library", "Caches")) throw new Error("Benchmark cache is not isolated");
  const root = establishMxcRuntimeRoot();
  const samples: Record<string, number[]> = {};
  for (let i = -WARMUP; i < ITERATIONS; i++) {
    const sample = { ...await shell(root), ...await cancel() };
    if (i < 0) continue;
    for (const [key, value] of Object.entries(sample)) {
      samples[key] ??= [];
      samples[key].push(value);
    }
  }
  const metrics = Object.fromEntries(Object.entries(samples).map(([key, values]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const quantile = (q: number) => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(3));
    return [key, { median: quantile(0.5), p90: quantile(0.9) }];
  }));
  console.log(JSON.stringify({ seed: SEED, warmup: WARMUP, iterations: ITERATIONS, metrics, ...(process.argv.includes("--samples") && { samples }) }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  dropMxcShellStandbys();
  rmSync(home, { recursive: true, force: true });
}
