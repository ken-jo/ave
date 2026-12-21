/**
 * bun scripts/perf/bench-core-a4.ts --json
 * Time contained bash setup and an echo under the generated shell profile.
 * The native profile runner excludes the app, supervisor and live proxy.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";

if (process.platform !== "darwin") throw new Error("This benchmark requires the native Seatbelt profile runner");
const run = promisify(execFile);
const SEED = 0x5eedc0de;
const root = realpathSync(mkdtempSync(join(tmpdir(), "shell-bench-")));
const project = join(root, "project");
const home = join(root, "home");
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AVE_HOME = join(home, ".ave");
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_SYSTEM = join(home, "system-config");
process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");

function fixture() {
  mkdirSync(home);
  mkdirSync(join(project, ".git", "objects"), { recursive: true });
  mkdirSync(join(project, ".git", "refs"));
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  let state = SEED;
  for (let i = 0; i < 100; i++) {
    const folder = join(project, "src", "packages", `p${i}`, "lib");
    mkdirSync(folder, { recursive: true });
    for (let j = 0; j < 500; j++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      writeFileSync(join(folder, `f${j}.ts`), `export const value = ${state};\n`);
    }
  }
}

function spread(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const at = (q: number) => {
    const value = sorted[Math.ceil(q * sorted.length) - 1];
    if (value === undefined) throw new Error("Missing benchmark sample");
    return Number(value.toFixed(3));
  };
  return { median: at(0.5), p90: at(0.9) };
}

try {
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const { createSandboxProcessHome } = await import("../../src/permissions/sandbox-process-home.js");
  const { buildSeatbeltSandboxWritePolicy } = await import("../../src/permissions/sandbox-write-policy.js");
  const { buildSeatbeltShellRequest } = await import("../../src/permissions/mxc-macos.js");
  const { buildPolicyModel, policyGrantRow } = await import("../../src/permissions/policy-model.js");
  const { posixPolicyLookups } = await import("../../src/permissions/mxc-posix.js");

  fixture();
  async function sample() {
    const start = performance.now();
    // Sample the gaps between event-loop turns, including both edges of setup.
    // A fully synchronous setup has one gap even when no immediate runs.
    let previous = start;
    let maxSyncBlockMs = 0;
    const recordGap = (now: number) => {
      maxSyncBlockMs = Math.max(maxSyncBlockMs, now - previous);
      previous = now;
    };
    const tick = () => {
      recordGap(performance.now());
      immediate = setImmediate(tick);
    };
    const sandbox = createSandboxProcessHome();
    let immediate = setImmediate(tick);
    let setupMs: number;
    let bytes: number;
    try {
      const policy = await buildSeatbeltSandboxWritePolicy([project, sandbox.path]);
      if (!policy.narrowedWriteRoots.some(row => row.root === project && row.reason === "entry-budget")
        || !policy.allowWrite.includes(sandbox.path)) throw new Error("Unexpected write grants for the fixture");
      const model = buildPolicyModel({
        floors: [...policy.literalRows, ...policy.patternRows], userGrants: [], extensionManifests: [],
        launchGrants: [policyGrantRow(project, "ro", "launch-grant", true),
          ...policy.allowWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true))],
      });
      const env = { ...sandbox.env, PATH: "/usr/bin:/bin" };
      const command = "echo ready";
      const timeout = TOOL_TIMEOUT_POLICY.shellDefaultMs;
      const { request } = buildSeatbeltShellRequest({
        cwd: project, commandLine: command, model, timeoutMs: timeout, proxyUrl: "http://127.0.0.1:9",
        env, routingPins: policy.routingPins, lookups: posixPolicyLookups(home, true),
      });
      const profile = request.seatbelt.profileOverride;
      const ready = performance.now();
      clearImmediate(immediate);
      recordGap(ready);
      setupMs = ready - start;
      bytes = Buffer.byteLength(profile);
      const { stdout } = await run("/usr/bin/sandbox-exec",
        ["-p", profile, "/bin/bash", "--noprofile", "--norc", "-c", command], { cwd: project, env, timeout });
      if (stdout.trim() !== "ready") throw new Error("Unexpected contained shell output");
    } finally {
      clearImmediate(immediate);
      await sandbox.cleanup({ waitForRemoval: true });
    }
    return { maxSyncBlockMs, setupMs, wallMs: performance.now() - start, bytes };
  }

  await sample();
  const samples = [];
  for (let i = 0; i < 7; i++) samples.push(await sample());
  const result = {
    host: `${process.platform}-${process.arch}`, seed: SEED, files: 50_000, warmup: 1, iterations: samples.length,
    maxSyncBlockMs: spread(samples.map(s => s.maxSyncBlockMs)),
    setupMs: spread(samples.map(s => s.setupMs)), wallMs: spread(samples.map(s => s.wallMs)),
    profileBytes: spread(samples.map(s => s.bytes)),
    samples,
  };
  console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
} finally {
  rmSync(root, { recursive: true, force: true });
}
