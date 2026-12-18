import { readFileSync, writeFileSync } from "node:fs";
import { vitestLogTimes } from "./lib/vitest-log-times.mjs";
import { WINDOWS_TEST_SHARDS } from "./run-windows-test-list.mjs";

const [output] = process.argv.slice(2);
const log = readFileSync(0, "utf8");
const shardLogs = new Map(WINDOWS_TEST_SHARDS.map(shard => [shard, []]));
for (const [, shard, line] of log.matchAll(/^Windows tests \((\d+)\)\tRun Windows regressions\t([^\r\n]*)/gm)) {
  shardLogs.get(Number(shard))?.push(line);
}

const files = new Map();
for (const [shard, lines] of shardLogs) {
  const timings = vitestLogTimes(lines.join("\n"));
  if (timings.size === 0) throw new Error(`Missing Windows timings for shard ${shard}`);
  for (const [file, ms] of timings) files.set(file, Math.max(files.get(file) ?? 0, ms));
}
writeFileSync(output, JSON.stringify(Object.fromEntries(files)));
