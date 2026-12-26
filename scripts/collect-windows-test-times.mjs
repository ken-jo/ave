import { readFileSync, writeFileSync } from "node:fs";
import { vitestLogResults } from "./lib/vitest-log-times.mjs";
import { WINDOWS_TEST_SHARDS } from "./run-windows-test-list.mjs";

const [output] = process.argv.slice(2);
const log = readFileSync(0, "utf8");
const shardLogs = new Map(WINDOWS_TEST_SHARDS.map(shard => [shard, []]));
// GitHub no longer names the step of every log line, so each shard's whole job log is read.
for (const [, shard, line] of log.matchAll(/^Windows tests \((\d+)\)\t[^\t\r\n]*\t([^\r\n]*)/gm)) {
  shardLogs.get(Number(shard))?.push(line);
}

const files = new Map();
const seen = new Set();
for (const [shard, lines] of shardLogs) {
  const shardLog = lines.join("\n");
  const headers = [...shardLog.matchAll(/Windows default shard (\d+): (\d+) suite\(s\), \d+ logical CPU\(s\)$/gm)];
  if (headers.length !== 1 || Number(headers[0][1]) !== shard) {
    throw new Error(`Missing Windows timings for shard ${shard}: expected one suite count`);
  }
  const expected = Number(headers[0][2]);
  const inventories = [...shardLog.matchAll(/\[windows-tests\] planned files: ([^\r\n]+)$/gm)];
  if (inventories.length !== 1) {
    throw new Error(`Missing Windows timings for shard ${shard}: expected one planned file inventory`);
  }
  const inventory = JSON.parse(inventories[0][1]);
  if (!Array.isArray(inventory) || inventory.length !== expected
    || inventory.some(file => typeof file !== "string") || new Set(inventory).size !== expected) {
    throw new Error(`Invalid Windows planned file inventory for shard ${shard}`);
  }
  const missing = new Set(inventory);
  const batches = [...shardLog.matchAll(/\[windows-tests\] batch (\d+)\/(\d+): (\d+) files, (\d+) ms$/gm)];
  let batchFiles = 0;
  let wallMs = 0;
  for (const [index, [, batch, total, count, ms]] of batches.entries()) {
    if (Number(batch) !== index + 1 || Number(total) !== batches.length) {
      throw new Error(`Incomplete Windows timings for shard ${shard}: missing or repeated batch`);
    }
    batchFiles += Number(count);
    wallMs += Number(ms);
  }
  if (expected <= 0 || batchFiles !== expected || !Number.isFinite(wallMs) || wallMs <= 0) {
    throw new Error(`Incomplete Windows timings for shard ${shard}: missing batch totals`);
  }

  for (const { file, ms } of vitestLogResults(shardLog)) {
    if (seen.has(file)) throw new Error(`Repeated Windows result for ${file} in shard ${shard}`);
    if (!missing.delete(file)) throw new Error(`Unexpected Windows result for ${file} in shard ${shard}`);
    seen.add(file);
    if (ms === null) continue; // Fully skipped suites count toward coverage.
    if (!Number.isFinite(ms) || ms < 0 || ms > wallMs) {
      throw new Error(`Invalid Windows duration for ${file} in shard ${shard}: ${ms} ms (shard wall time ${wallMs} ms)`);
    }
    files.set(file, ms);
  }
  if (missing.size > 0) {
    throw new Error(`Incomplete Windows timings for shard ${shard}: missing ${missing.size} planned suites, including ${missing.values().next().value}`);
  }
}
if (files.size === 0) throw new Error("No timed Windows suites");
writeFileSync(output, JSON.stringify(Object.fromEntries(files)));
