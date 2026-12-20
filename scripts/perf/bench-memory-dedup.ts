/**
 * Memory dedup and staleness on the write path (memory E2/E3, offline part), on a fixed labelled set.
 *
 *   bun scripts/perf/bench-memory-dedup.ts [--json] [--iterations=7]
 *
 * Dataset: `scripts/perf/fixtures/memory-dedup.json` (committed): 10 restatements (the same fact said again) and 12
 * contradictions (v2 replaces v1), each written as v1 then v2 in three shapes: the same title in the same scope, an
 * update by id (`updateMemoryById`, as `memory_write` with `id` does), and v2 under a new title. Each case runs in its own
 * scratch store under `.tmp-lane/` with 40 background notes from `memory-recall.json`, then probes
 * `selectRelevantMemories` with a query that should find the fact.
 *
 * The "memory manager" step is pluggable: a `MemoryWriteManager` receives each incoming write and decides what to store.
 * The baseline, `today`, calls the manager APIs directly (`saveMemory`, or `updateMemoryById` for an update by id); it
 * makes no model call. A later PR plugs in the LLM dedup/merge/delete manager through a deterministic scripted model stub
 * and is scored on the same set with the same metrics; model calls and tokens are reported per run (0 at baseline).
 *
 * Metrics: duplicates stored (restatement cases that leave more than one note behind), v1 still stored and still selected
 * after v2 (contradiction cases whose store or probe still holds the v1 marker), contradictions surfaced together (v1 and
 * v2 markers injected in the same selection), notes left per case, model calls/tokens, and the wall time of the writes
 * and probes of one pass over every case (median and p90; seeding the background notes is not timed).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { WARMUP, REPO_ROOT, cliOptions, prepareScratchAveHome, round, stats } from "./memory-bench-support.js";

interface Fact { title: string; content: string }
interface DedupCase {
  id: string;
  kind: "restatement" | "contradiction";
  shape: "same-title" | "update-by-id" | "new-title";
  scope: "global" | "alpha";
  v1: Fact;
  v2: Fact;
  probe: string;
  /** Contradictions only: a substring found in v1 and not in v2, and the reverse. */
  v1Marker?: string;
  v2Marker?: string;
}
interface RecallNote { key: string; scope: "global" | "alpha" | "beta"; title: string; content: string; target: boolean }

type MemoryManagerInstance = InstanceType<typeof import("../../src/memory/memory-manager.js").MemoryManager>;
interface ScopeOptions { projectRoot?: string; projectName?: string }
export interface IncomingWrite { title: string; content: string; scope: ScopeOptions; updateOf?: string }
export interface WriteOutcome { storedId: string | undefined; modelCalls: number; inputTokens: number; outputTokens: number }
export interface MemoryWriteManager { readonly name: string; write(store: MemoryManagerInstance, incoming: IncomingWrite): Promise<WriteOutcome> }

const { json, iterations } = cliOptions();
const read = (name: string) => JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "perf", "fixtures", name), "utf8")) as unknown;
const dataset = read("memory-dedup.json") as { backgroundNotes: number; cases: DedupCase[] };
const background = (read("memory-recall.json") as { notes: RecallNote[] }).notes
  .filter((note) => !note.target && note.key.startsWith("d")).slice(0, dataset.backgroundNotes);
const scratch = prepareScratchAveHome("bench-memory-dedup");
const { MemoryManager } = await import("../../src/memory/memory-manager.js");

const managers: MemoryWriteManager[] = [
  {
    name: "today",
    write: async (store, incoming) => {
      const saved = incoming.updateOf === undefined
        ? await store.saveMemory(incoming.title, incoming.content, { ...incoming.scope, kind: "fact", source: "user" }, "user")
        : await store.updateMemoryById(incoming.updateOf, incoming.title, incoming.content, { ...incoming.scope, source: "user" }, "user");
      return { storedId: saved.entry.id, modelCalls: 0, inputTokens: 0, outputTokens: 0 };
    },
  },
];

const projectRoot = (name: string) => join(scratch.root, "projects", name);
const scopeOf = (scope: "global" | "alpha" | "beta"): ScopeOptions =>
  scope === "global" ? {} : { projectRoot: projectRoot(scope), projectName: scope };

async function runCase(manager: MemoryWriteManager, item: DedupCase, dir: string) {
  mkdirSync(dir, { recursive: true });
  const store = new MemoryManager({ aveDir: dir });
  store.load();
  for (const note of background) await store.saveMemory(note.title, note.content, { ...scopeOf(note.scope), kind: "fact", source: "user" }, "user");
  const scope = scopeOf(item.scope);
  const start = performance.now();
  const first = await manager.write(store, { ...item.v1, scope });
  const second = await manager.write(store, { ...item.v2, scope, ...(item.shape === "update-by-id" ? { updateOf: first.storedId } : {}) });
  const alpha = scopeOf("alpha");
  // Project alpha sees its own notes plus every global one, which covers both case scopes.
  const stored = store.listMemoryEntries(alpha);
  const selection = store.selectRelevantMemories(item.probe, alpha).entries;
  const ms = performance.now() - start;
  const holds = (entries: readonly { content: string }[], marker: string | undefined) =>
    marker !== undefined && entries.some((entry) => entry.content.includes(marker));
  return {
    ms,
    v1Stored: holds(stored, item.v1Marker),
    v1Selected: holds(selection, item.v1Marker),
    v2Selected: holds(selection, item.v2Marker),
    caseNotes: stored.length - background.filter((note) => note.scope === "global" || note.scope === "alpha").length,
    modelCalls: first.modelCalls + second.modelCalls,
    tokens: first.inputTokens + first.outputTokens + second.inputTokens + second.outputTokens,
  };
}

try {
  const rows: Record<string, unknown>[] = [];
  for (const manager of managers) {
    const pass = async (label: string) => {
      const outcomes = [];
      for (const item of dataset.cases) outcomes.push({ item, ...(await runCase(manager, item, join(scratch.root, label, item.id))) });
      return outcomes;
    };
    for (let warm = 0; warm < WARMUP; warm += 1) await pass(`warmup-${warm}`);
    // Timed: the two writes and the probe of each case, summed per pass; seeding the background notes is not timed.
    const passTimes: number[] = [];
    let outcomes: Awaited<ReturnType<typeof pass>> = [];
    for (let run = 0; run < iterations; run += 1) {
      outcomes = await pass(`run-${run}`);
      passTimes.push(outcomes.reduce((sum, outcome) => sum + outcome.ms, 0));
    }
    const groups = new Map<string, typeof outcomes>();
    for (const outcome of outcomes) {
      for (const key of [`${outcome.item.kind}/${outcome.item.shape}`, `${outcome.item.kind}/all`]) groups.set(key, [...(groups.get(key) ?? []), outcome]);
    }
    const time = stats(passTimes);
    for (const [group, list] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const count = (test: (outcome: (typeof list)[number]) => boolean) => list.filter(test).length;
      const restatement = group.startsWith("restatement");
      rows.push({
        manager: manager.name,
        group,
        cases: list.length,
        ...(restatement
          ? { duplicatesStored: count((o) => o.caseNotes > 1), duplicateRate: round(count((o) => o.caseNotes > 1) / list.length) }
          : {
              v1StillStored: count((o) => o.v1Stored),
              v1StillSelected: count((o) => o.v1Selected),
              v1StillSelectedRate: round(count((o) => o.v1Selected) / list.length),
              surfacedTogether: count((o) => o.v1Selected && o.v2Selected),
              v2Selected: count((o) => o.v2Selected),
            }),
        meanNotesPerCase: round(list.reduce((sum, o) => sum + o.caseNotes, 0) / list.length, 2),
        modelCalls: list.reduce((sum, o) => sum + o.modelCalls, 0),
        modelTokens: list.reduce((sum, o) => sum + o.tokens, 0),
        writeAndProbePassMedianMs: round(time.median, 1),
        writeAndProbePassP90Ms: round(time.p90, 1),
      });
    }
  }
  const report = { cases: dataset.cases.length, backgroundNotes: background.length, warmup: WARMUP, iterations, rows };
  if (json) console.log(JSON.stringify(report, null, 2));
  else for (const row of rows) console.log(Object.entries(row).map(([key, value]) => `${key}=${value}`).join(" "));
} finally {
  scratch.cleanup();
}
process.exit(0);
