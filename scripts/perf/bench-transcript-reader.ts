/** bun scripts/perf/bench-transcript-reader.ts --json [--full] [--fixture=<synthetic home>] */
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createBenchmarkRoot, runChild, withBenchmarkCleanup } from "./transcript-scale/cleanup.js";
import { generate } from "./transcript-scale/fixture.js";
import { measureReader } from "./transcript-scale/reader.js";
import { type Sample, summarize } from "./transcript-scale/results.js";

const fixture = process.argv.find((arg) => arg.startsWith("--fixture="))?.slice("--fixture=".length);
const full = process.argv.includes("--full");

async function read(home: string, signal: AbortSignal) {
  if (process.versions.bun) {
    return runChild(signal, process.cwd(), "node", [
      "--expose-gc", "--import", "tsx", process.argv[1], `--fixture=${home}`, ...(full ? ["--full"] : []),
    ], process.env, "inherit");
  }

  process.env.AVE_HOME = home;
  const run = await measureReader(home, full);
  // Let signals queued during the synchronous scans settle before publishing timings.
  await setImmediate();
  signal.throwIfAborted();
  const result = summarize(run.samples.map(({ failure, ms }): Sample => failure ? { error: failure } : { ms }));
  console.log(JSON.stringify({ ...run, ...(result.status === "ok" ? result.metrics.ms : result) }));
}

if (fixture) {
  await read(resolve(fixture), new AbortController().signal);
} else {
  const home = createBenchmarkRoot(tmpdir());
  await withBenchmarkCleanup(home, () => {}, async signal => {
    generate(home, 100);
    await read(home, signal);
  });
}
