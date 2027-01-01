/** Run with bun scripts/perf/bench-chat-list-first-read.ts --json [--tree <other checkout>].
 * The first chat list and the first usage page after a start, over 100 made-up chats of one size. A new repository stands
 * for the start. Files are in the disk cache. The longest block is the longest gap between two event loop turns.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const CHATS = 100;
const RUNS = 5;
const at = process.argv.indexOf("--tree");
const tree = resolve(at < 0 ? join(import.meta.dirname, "../..") : process.argv[at + 1] ?? "");
const root = mkdtempSync(join(tmpdir(), "chat-list-first-read-"));
Object.assign(process.env, { HOME: root, USERPROFILE: root, AVE_HOME: root, LOG_LEVEL: "error" });
const load = (path: string) => import(pathToFileURL(join(tree, "src", path)).href);
const { SessionRepository } = await load("memory/session-repository.ts") as typeof import("../../src/memory/session-repository.js");
const { getUsageRange } = await load("engine/usage-stats.ts") as typeof import("../../src/engine/usage-stats.js");

const id = (chat: number) => `aaaaaaaa-1111-4222-8333-${String(chat).padStart(12, "0")}`;
const cases = [
  { name: "21 KB", rows: 52, resultRepeat: 12 },
  { name: "1.4 MB", rows: 500, resultRepeat: 215 },
  { name: "2.2 MB", rows: 5000, resultRepeat: 13 },
];

function transcript(chat: number, rows: number, resultRepeat: number): string {
  return Array.from({ length: rows }, (_, i) => {
    const meta = { messageId: `row-${i}`, createdAt: Date.UTC(2026, 0, 1) + i };
    const turn = i - i % 4;
    switch (i % 4) {
      case 0: return { role: "user", content: `Check module ${turn} of chat ${chat}. ${"Read the configuration. ".repeat(4)}`, meta };
      case 1: return { role: "assistant", content: "Reading.", toolCalls: [{ id: `use-${turn}`, name: "read_file", input: { path: `m${turn}.ts` } }], meta };
      case 2: return { role: "tool_result", toolUseId: `use-${turn}`, toolName: "read_file", content: "export const item = read(config);\n".repeat(resultRepeat) + "\n".repeat(20), meta };
      default: return { role: "assistant", content: `Module ${turn} passed. ${"Keep the interfaces unchanged. ".repeat(8)}`, meta };
    }
  }).map((row) => `${JSON.stringify(row)}\n`).join("");
}

async function timed(work: () => unknown) {
  let block = 0;
  let last = performance.now();
  let running = true;
  const tick = () => {
    const now = performance.now();
    block = Math.max(block, now - last);
    last = now;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  await new Promise((done) => setImmediate(done));
  block = 0;
  const started = performance.now();
  await work();
  const ms = performance.now() - started;
  await new Promise((done) => setImmediate(() => setImmediate(done)));
  running = false;
  return { ms, block };
}

function summary(samples: { ms: number; block: number }[]) {
  const sorted = samples.map(({ ms }) => ms).toSorted((a, b) => a - b);
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    median: round(sorted[Math.floor(RUNS / 2)] ?? Number.NaN), p90: round(sorted[Math.ceil(RUNS * 0.9) - 1] ?? Number.NaN),
    longestBlock: round(Math.max(...samples.map(({ block }) => block))),
  };
}

const results: Record<string, Record<string, ReturnType<typeof summary>>> = {};
try {
  for (const { name, rows, resultRepeat } of cases) {
    const home = join(root, name.replaceAll(/\W/g, ""));
    new SessionRepository({ aveDir: home }).closeSearchIndex();
    for (let chat = 0; chat < CHATS; chat++) writeFileSync(join(home, "sessions", `${id(chat)}.jsonl`), transcript(chat, rows, resultRepeat));
    const samples = { firstList: [], listAgain: [], firstUsage: [] } as Record<"firstList" | "listAgain" | "firstUsage", { ms: number; block: number }[]>;
    for (let run = 0; run <= RUNS; run++) {
      const sessions = new SessionRepository({ aveDir: home });
      let listed = 0;
      const list = () => { listed = sessions.listSessionsPage({ kind: "all", limit: CHATS }).length; };
      const row = { firstList: await timed(list), listAgain: await timed(list), firstUsage: await timed(() => getUsageRange(
        new SessionRepository({ aveDir: home }), { dateFrom: "2026-01-01", dateTo: "2026-01-31" })) };
      if (listed !== CHATS) throw new Error(`listed ${listed} of ${CHATS} chats`);
      if (run === 0) continue;
      samples.firstList.push(row.firstList);
      samples.listAgain.push(row.listAgain);
      samples.firstUsage.push(row.firstUsage);
    }
    results[name] = Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, summary(values)]));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
const report = { bench: "chat-list-first-read", chats: CHATS, warmup: 1, runs: RUNS, host: { platform: platform(), cpu: cpus()[0]?.model, node: process.version }, results };
console.log(JSON.stringify(report, null, process.argv.includes("--json") ? 0 : 2));
