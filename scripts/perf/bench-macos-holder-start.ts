// bun scripts/perf/bench-macos-holder-start.ts --json after test:prepare.
// Use the host's native module loader and process pipes for the real launch gate.
import { spawnSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Requires macOS arm64");

mkdirSync(".tmp-lane", { recursive: true });
const root = realpathSync.native(mkdtempSync(resolve(".tmp-lane/holder-bench-")));
process.env.AVE_HOME = root;
try {
  const { composeSeatbeltHolderLaunch, measureSeatbeltHolderLaunchers, startSeatbeltHolderNow } = await import("../../src/permissions/seatbelt-holder-launch.js");
  const { newHolderLabels, verifyHolderSweepHelper } = await import("../../src/permissions/holder-label-sweep.js");
  const { posixPolicyLookups } = await import("../../src/permissions/mxc-posix.js");
  const helper = verifyHolderSweepHelper(resolve("resources"));
  const launchers = measureSeatbeltHolderLaunchers();
  const lookups = { ...posixPolicyLookups(root, true), foldsCase: true };
  const times: number[] = [];
  let spawns = 0;
  let launchSpawns = 0;
  let unverified = 0;
  subscribe("child_process", () => { spawns++; });
  for (let i = 0; i <= 50; i++) {
    // Fixed workload. Labels must remain fresh for every start.
    const launch = composeSeatbeltHolderLaunch({
      command: "/bin/cat", args: [], cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root },
      readRoots: [], writeRoots: [root], network: "offline", labels: newHolderLabels(root),
    }, { floors: [], allowWrite: [root], lookups, fileDenies: { rules: [], own: [root], locked: { folders: [], wholly: [], unfinished: [], closed: [], heldBy: () => undefined } } });
    spawns = 0;
    const start = performance.now();
    const holder = await startSeatbeltHolderNow(launch, {
      label: "bench:holder", helper, launchers, admittedDigest: launch.digest, assertStillValid: () => {},
    });
    if (i > 0) {
      times.push(performance.now() - start);
      launchSpawns += spawns;
    }
    holder.process.stdin.end();
    if ((await holder.process.completion).code !== 0) throw new Error("Holder did not exit cleanly");
    try { await holder.dispose(); } catch (error) {
      if (!(error instanceof Error && error.message.endsWith("the sweep was unclean (exit 3)"))) throw error;
      if (i > 0) unverified++;
    }
  }
  times.sort((a, b) => a - b);
  const result = { starts: times.length, medianMs: (Number(times[24]) + Number(times[25])) / 2, p90Ms: times[44], launchSpawns, unverified };
  console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
} finally {
  rmSync(root, { recursive: true, force: true });
}
