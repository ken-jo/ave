/** bun scripts/perf/bench-transcript-reader.ts --json [--full] [--fixture=<synthetic home>] */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generate } from "./transcript-scale/fixture.js";
import { measureReader } from "./transcript-scale/reader.js";
import { type Sample, summarize } from "./transcript-scale/results.js";

if (process.versions.bun) {
  const child = spawnSync("node", ["--expose-gc", "--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const fixture = process.argv.find((arg) => arg.startsWith("--fixture="))?.slice("--fixture=".length);
const home = fixture ? resolve(fixture) : fs.mkdtempSync(join(tmpdir(), "transcript-reader-"));
process.env.AVE_HOME = home;

try {
  if (!fixture) generate(home, 100);
  const run = await measureReader(home, process.argv.includes("--full"));
  const result = summarize(run.samples.map(({ failure, ms }): Sample => failure ? { error: failure } : { ms }));
  console.log(JSON.stringify({ ...run, ...(result.status === "ok" ? result.metrics.ms : result) }));
} finally {
  if (!fixture) fs.rmSync(home, { recursive: true, force: true });
}
