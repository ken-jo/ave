/** Run with bun scripts/perf/bench-usage-index.ts --json [--baseline-dir <base source tree>]. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const seed = 0;
const sessionCount = 50;
const turns = 100;
const iterations = 9;
const now = new Date(2026, 11, 22, 12);
const ranges = [
  { dateFrom: "2026-12-22", dateTo: "2026-12-22" },
  { dateFrom: "2026-12-01", dateTo: "2026-12-31" },
  { dateFrom: "2026-01-01", dateTo: "2026-12-31" },
];
const home = fs.mkdtempSync(join(tmpdir(), "usage-index-"));
process.env.AVE_HOME = home;
const sessionId = (i: number) => `aaaaaaaa-1111-4222-8333-${String(seed + i).padStart(12, "0")}`;
const path = (i: number) => join(home, "sessions", `${sessionId(i)}.jsonl`);

function writeFixture() {
  let bytes = 0;
  for (let i = 0; i < sessionCount; i++) {
    const rows: unknown[] = [];
    for (let j = 0; j < turns; j++) {
      const id = `${sessionId(i)}-${j}`;
      const meta = (k: number) => ({ createdAt: now.getTime() - (j % 60) * 86_400_000, messageId: `${id}-${k}` });
      rows.push(
        { role: "user", content: `Check the module ${j}`, meta: meta(0) },
        { role: "assistant", content: "Reading", toolCalls: [{ name: "read_file", id, input: { path: "a.ts" } }], meta: meta(1) },
        { role: "tool_result", toolUseId: id, toolName: "read_file", content: "export const value = 42;\n".repeat(600), meta: meta(2) },
        { role: "assistant", content: "This module exports one value.", meta: {
          ...meta(3), turnSummary: { freshInputTokens: 3000 + j, tokensOut: 112, usageReported: true },
        } },
      );
    }
    fs.writeFileSync(path(i), `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
    bytes += fs.statSync(path(i)).size;
    fs.writeFileSync(join(home, "sessions", `${sessionId(i)}.meta.json`), JSON.stringify({ sessionKind: "main", title: `Title ${i}` }));
  }
  return bytes;
}

let reads = 0;
const transcriptFiles = new Set<number>();
const isTranscript = (path: unknown) => typeof path === "string" && path.startsWith(home) && path.endsWith(".jsonl");
const originalOpen = fs.openSync;
const originalClose = fs.closeSync;
const originalRead = fs.readFileSync;
fs.openSync = new Proxy(originalOpen, {
  apply(target, receiver, args) {
    const fd = Reflect.apply(target, receiver, args);
    if (isTranscript(args[0])) transcriptFiles.add(fd);
    return fd;
  },
});
fs.closeSync = new Proxy(originalClose, {
  apply(target, receiver, args) {
    transcriptFiles.delete(args[0]);
    return Reflect.apply(target, receiver, args);
  },
});
fs.readFileSync = new Proxy(originalRead, {
  apply(target, receiver, args) {
    if (isTranscript(args[0]) || transcriptFiles.has(args[0])) reads++;
    return Reflect.apply(target, receiver, args);
  },
});
syncBuiltinESMExports();

async function variant(root: string) {
  const source = (file: string) => pathToFileURL(resolve(root, "src", file)).href;
  const { SessionRepository }: typeof import("../../src/memory/session-repository.js") =
    await import(source("memory/session-repository.ts"));
  const { getUsageRange }: typeof import("../../src/engine/usage-stats.js") =
    await import(source("engine/usage-stats.ts"));
  const sessions = new SessionRepository({ aveDir: home });
  return {
    close: () => sessions.closeSearchIndex(),
    samples: [] as { ms: number; reads: number }[],
    async query() {
      reads = 0;
      const start = performance.now();
      const replies = await Promise.all(ranges.map(range => getUsageRange(sessions, range, now)));
      const ms = performance.now() - start;
      return { replies, sample: { ms, reads } };
    },
  };
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
}

const variants: Awaited<ReturnType<typeof variant>>[] = [];
try {
  const index = process.argv.indexOf("--baseline-dir");
  if (index >= 0) variants.push(await variant(process.argv[index + 1]));
  variants.push(await variant(resolve(import.meta.dirname, "../..")));
  const bytes = writeFixture();
  const cold = await variants[0].query();
  assert(cold.sample.reads >= sessionCount);
  assert(cold.replies[0].today.totalTokens > 0);
  for (const other of variants.slice(1)) assert.deepEqual((await other.query()).replies, cold.replies);
  for (let i = 0; i < iterations; i++) {
    for (const item of i % 2 ? variants.toReversed() : variants) {
      const { replies, sample } = await item.query();
      assert.deepEqual(replies, cold.replies);
      item.samples.push(sample);
    }
  }
  fs.appendFileSync(path(0), `${JSON.stringify({ role: "assistant", content: "updated", meta: {
    messageId: "changed", createdAt: now.getTime(), turnSummary: {
      freshInputTokens: 200, tokensOut: 12, usageReported: true, vendorProvider: "openai", vendorModel: "model",
      modelSettings: { pricing: { source: "user", rates: { inputPer1M: 10, outputPer1M: 20 } } },
    },
  } })}\n`);
  const appended = await variants[0].query();
  for (const [i, reply] of appended.replies.entries()) {
    assert.equal(reply.today.totalTokens, cold.replies[i].today.totalTokens + 212);
    assert(Math.abs(reply.today.cost - 0.00224) < 1e-12);
  }
  const results = [];
  for (const item of variants) {
    const update = item === variants[0] ? appended : await item.query();
    assert.deepEqual(update.replies, appended.replies);
    results.push({
      ms: stats(item.samples.map(sample => sample.ms)), reads: stats(item.samples.map(sample => sample.reads)),
      samples: item.samples, append: update.sample,
    });
  }
  console.log(JSON.stringify({
    host: [platform(), arch(), cpus()[0].model, process.version], seed, sessionCount, turns, bytes,
    warmups: 1, iterations, trendDays: cold.replies.map(reply => reply.trend.length), results,
  }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  fs.openSync = originalOpen;
  fs.closeSync = originalClose;
  fs.readFileSync = originalRead;
  syncBuiltinESMExports();
  for (const item of variants) item.close();
  fs.rmSync(home, { recursive: true, force: true });
}
