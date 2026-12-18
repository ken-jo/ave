import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vitestLogTimes } from "./lib/vitest-log-times.mjs";
import { WINDOWS_TEST_SHARDS } from "./run-windows-test-list.mjs";

const [root, output] = process.argv.slice(2);
const files = new Map();
for (const shard of WINDOWS_TEST_SHARDS) {
  const directory = join(root, `Windows tests (${shard})`);
  const log = readdirSync(directory).find(name => /^\d+_Run Windows regressions\.txt$/.test(name));
  const timings = log && vitestLogTimes(readFileSync(join(directory, log), "utf8"));
  if (!timings || timings.size === 0) throw new Error(`Missing Windows timings for shard ${shard}`);
  for (const [file, ms] of timings) files.set(file, Math.max(files.get(file) ?? 0, ms));
}
writeFileSync(output, JSON.stringify(Object.fromEntries(files)));
