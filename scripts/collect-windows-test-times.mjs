import { writeFileSync } from "node:fs";
import AdmZip from "adm-zip";
import { vitestLogResults } from "./lib/vitest-log-times.mjs";
import { WINDOWS_TEST_SHARDS } from "./run-windows-test-list.mjs";

const [output, archive] = process.argv.slice(2);
// The archive repeats each job as individual steps. Read only the top-level
// Windows job logs, without extracting files or formatting unrelated jobs.
const shardLogs = new Map();
for (const entry of new AdmZip(archive).getEntries()) {
  const match = /^\d+_Windows tests \((\d+)\)\.txt$/.exec(entry.entryName);
  if (!match) continue;
  const shard = Number(match[1]);
  if (shardLogs.has(shard)) throw new Error(`Repeated Windows log for shard ${shard}`);
  shardLogs.set(shard, entry);
}

const files = new Map();
const seen = new Set();
for (const shard of WINDOWS_TEST_SHARDS) {
  const shardLog = shardLogs.get(shard)?.getData().toString("utf8") ?? "";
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
