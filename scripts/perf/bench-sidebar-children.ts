/** bun scripts/perf/bench-sidebar-children.ts --json [--base=<checkout with src and dependencies>] */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const home = mkdtempSync(join(tmpdir(), "sidebar-children-"));
process.env.AVE_HOME = home;
const seed = 0;
const parents = 100;
const children = 1000;
const iterations = 9;
const id = (i: number) => `aaaaaaaa-1111-4222-8333-${String(seed + i).padStart(12, "0")}`;
const childHome = join(home, "children");
const query = {
  families: ["main", "subagent"], limit: parents,
  sidebar: { rootLimit: parents, expandedParentIds: Array.from({ length: 20 }, (_, i) => id(i)) },
};

function fixture() {
  for (const dir of [home, childHome]) mkdirSync(join(dir, "sessions"), { recursive: true });
  for (let i = 0; i < parents + children; i++) {
    const parent = i < parents;
    const path = join(parent ? home : childHome, "sessions", id(i));
    writeFileSync(`${path}.jsonl`, `${JSON.stringify({ role: "user", content: `test ${i}`, meta: { messageId: `id-${i}` } })}\n`);
    writeFileSync(`${path}.meta.json`, JSON.stringify(parent
      ? { sessionKind: "main", title: `P${i}` }
      : { sessionKind: "subagent", title: `C${i}`, originSessionId: id(i % parents), spawnId: `sp${i}` }));
    const time = 1700000000 + (parent ? 2000 - i : i);
    utimesSync(`${path}.jsonl`, time, time);
  }
}

async function benchmark(root: string) {
  const source = (file: string) => pathToFileURL(join(root, "src", file)).href;
  const { SessionRepository }: typeof import("../../src/memory/session-repository.js") = await import(source("memory/session-repository.ts"));
  const { SubAgentRunner }: typeof import("../../src/engine/subagent-runner.js") = await import(source("engine/subagent-runner.ts"));
  const chat: typeof import("../../src/ipc/handlers/chat.js") = await import(source("ipc/handlers/chat.ts"));
  const sessions = new SessionRepository({ aveDir: home });
  const store = new SessionRepository({ aveDir: childHome });
  const runner = new SubAgentRunner({ subAgentMemoryManager: { sessions: store } } as never);
  const deps = {
    memoryManager: { sessions }, conversationLoop: { getSessionId: () => id(0) }, getSubAgentRunner: () => runner,
  } as unknown as Parameters<typeof chat.handleChatSessions>[0];
  let reads = 0;
  const load = store.readSessionMetadataStrict.bind(store);
  store.readSessionMetadataStrict = (key) => { reads++; return load(key); };
  const samples: { sidebarMs: number; sidebarReads: number; historyMs: number; historyReads: number }[] = [];
  return {
    samples,
    async run(parent: number) {
      reads = 0;
      const start = performance.now();
      const sidebar = await chat.handleChatSessions(deps, query);
      const sidebarMs = performance.now() - start;
      const sidebarReads = reads;
      reads = 0;
      const switching = performance.now();
      const history = chat.handleChatSessionHistory(deps, id(parent));
      const historyMs = performance.now() - switching;
      assert.equal(sidebar.related?.length, 220);
      assert.equal(sidebar.sidebar?.rows.length, 300);
      assert.ok(history.ok);
      assert.equal(history.restoredSubAgents?.length, 10);
      const sample = { sidebarMs, sidebarReads, historyMs, historyReads: reads };
      samples.push(sample);
      return { sidebar, history };
    },
  };
}

function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
}

try {
  fixture();
  const base = process.argv.find((arg) => arg.startsWith("--base="))?.slice("--base=".length);
  const head = await benchmark(process.cwd());
  const runs = base ? [await benchmark(resolve(base)), head] : [head];
  async function runPair(parent: number, headFirst: boolean) {
    const order = headFirst ? runs.toReversed() : runs;
    const first = await order[0].run(parent);
    if (order.length === 2) assert.deepEqual(await order[1].run(parent), first);
    return order.map((run) => run === head ? "head" : "base");
  }
  const warmupOrder = await runPair(0, true);
  const measuredOrder = [];
  for (let i = 0; i < iterations; i++) measuredOrder.push(await runPair(i + 1, i % 2 === 1));
  const results = runs.map(({ samples: [warmup, ...samples] }) => ({
    warmup, samples,
    sidebarMs: stats(samples.map((s) => s.sidebarMs)), sidebarReads: stats(samples.map((s) => s.sidebarReads)),
    historyMs: stats(samples.map((s) => s.historyMs)), historyReads: stats(samples.map((s) => s.historyReads)),
  }));
  console.log(JSON.stringify({
    host: [platform(), arch(), process.version], seed, parents, children, iterations, warmups: 1,
    warmupOrder, measuredOrder, equalPairs: base ? iterations + 1 : 0, results,
  }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
