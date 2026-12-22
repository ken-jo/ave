// bun scripts/perf/bench-macos-holder-census.ts --json
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Requires macOS arm64");

const { captureHolderExitBaseline } = await import("../../src/permissions/holder-exit-baseline.js");
const label = "dev.ave.holder.i0000000000000000.b0000000000000000.h0000000000000000";
const processCount = () => execFileSync("/bin/ps", ["-axo", "pid="], { encoding: "utf8" }).trim().split("\n").length;
const times: number[] = [];
const before = processCount();
captureHolderExitBaseline(label);
let withEvidence = 0;
for (let i = 0; i < 200; i++) {
  const start = performance.now();
  const baseline = captureHolderExitBaseline(label);
  times.push(performance.now() - start);
  if (baseline !== undefined) withEvidence++;
}
const after = processCount();
times.sort((a, b) => a - b);
const result = { calls: times.length, before, after, withEvidence, medianMs: (Number(times[99]) + Number(times[100])) / 2, p90Ms: times[179] };
console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
