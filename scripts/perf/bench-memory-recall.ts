/**
 * Memory recall quality and selection cost (memory E1) on a fixed labelled set.
 *
 *   bun scripts/perf/bench-memory-recall.ts [--json] [--iterations=7] [--model=<folder>] [--floors=0.84,0.86]
 *
 * Dataset: `scripts/perf/fixtures/memory-recall.json` (committed, seed 20261221): 200 notes in Korean and English, global
 * and project scoped, including same-text copies in a second project and seeded distractors, and 96 labelled queries (4 per
 * target note): the exact wording, a paraphrase, a Korean particle/inflection form or an English inflection, and a short
 * follow-up that only makes sense with the previous 2 turns, which the fixture carries as `previousTurns`.
 *
 * The notes are saved through the real `MemoryManager.saveMemory` into a scratch Ave home under `.tmp-lane/`; file times
 * are pinned so tie-breaks are identical between runs.
 *
 * Retrieval is pluggable: a `MemoryRetriever` takes `{ query, previousTurns, scope }` and returns the selected note ids.
 * Later PRs add retrievers (FTS5 with a multilingual normalizer, a 3-turn query, vector or embedding search) to
 * `RETRIEVERS` and are scored on the same fixture with the same metrics. Retrievers today:
 *   - `today`: `MemoryManager.selectRelevantMemories(query)`, the per-turn selection; it ignores `previousTurns`, as the
 *     turn path does (`run-turn.ts` passes the current input only).
 *   - `today-3turn-query`: the same selector given the previous 2 turns and the query joined, to show what the query
 *     input alone changes. No src change.
 *   - `turn-3turn`: the selector as the turn path calls it after the retrieval overhaul, with `previousTurns` passed as
 *     a selection option (the selector keeps the current message and the 3-turn text as separate rankings).
 *   - `turn-3turn-e5` (with `--model=<folder>` holding the verified multilingual-e5-small files): the same turn path with
 *     embeddings on. The notes are embedded once before measuring, and each query runs `prepareMemoryQuery` (one query
 *     embedding) and then the selector, so its time includes the query embedding. The bench runs the model in-process
 *     with the same embedding code the app's confined inference child runs; the app adds the child start and model
 *     delivery per request, which this does not measure. `--floors=` adds one `turn-3turn-e5@<floor>` row per cosine floor,
 *     for calibrating `LOCAL_MODEL_MIN_SIMILARITY`.
 *
 * Metrics per query type: Recall@6 (target among the selected notes; selection holds at most 6), MRR over the selection,
 * the share of injected notes that are irrelevant (neither the target nor its `alsoRelevant` other-language twin, which is
 * counted apart), cross-project leaks (notes of project beta selected for a project-alpha query; expected 0), the share of queries that inject nothing, injected tokens
 * (`MemorySelection.usedTokens`), note-file opens per selection, and selection wall time (median and p90 over every
 * selection of the measured iterations, after 1 warm-up pass). The `all` row adds the fixture's off-topic `controls`,
 * queries no note answers: the mean notes injected for them and the share that inject anything (ideally 0).
 */
import { readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { WARMUP, REPO_ROOT, cliOptions, installReadCounter, prepareScratchAveHome, round, stats } from "./memory-bench-support.js";

interface FixtureNote { key: string; scope: "global" | "alpha" | "beta"; title: string; content: string; target: boolean }
interface FixtureQuery { id: string; type: string; lang: string; text: string; target: string; alsoRelevant: string[]; previousTurns?: string[] }
interface FixtureControl { id: string; lang: string; text: string }
interface Fixture { seed: number; queryScope: "alpha"; notes: FixtureNote[]; queries: FixtureQuery[]; controls: FixtureControl[] }

interface ScopeOptions { projectRoot?: string; projectName?: string }
export interface RecallInput { query: string; previousTurns: readonly string[]; scope: ScopeOptions }
export interface RecallSelection { ids: string[]; usedTokens: number }
export interface MemoryRetriever { readonly name: string; select(input: RecallInput): RecallSelection | Promise<RecallSelection> }

const { json, iterations } = cliOptions();
const modelFolder = process.argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length);
const floors = (process.argv.find((arg) => arg.startsWith("--floors="))?.slice("--floors=".length).split(",") ?? []).map((raw) => {
  const floor = Number(raw);
  if (!Number.isFinite(floor) || floor < -1 || floor > 1) throw new Error(`--floors takes cosine values in [-1, 1], got ${raw}`);
  return floor;
});
if (floors.length > 0 && modelFolder === undefined) throw new Error("--floors needs --model=<folder>");
const fixture = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "perf", "fixtures", "memory-recall.json"), "utf8")) as Fixture;
const scratch = prepareScratchAveHome("bench-memory-recall");
const reads = await installReadCounter();
const { MemoryManager } = await import("../../src/memory/memory-manager.js");

try {
  const manager = new MemoryManager({ aveDir: scratch.aveHome });
  manager.load();
  const projectRoot = (name: string) => join(scratch.root, "projects", name);
  const scopeOf = (scope: FixtureNote["scope"]): ScopeOptions =>
    scope === "global" ? {} : { projectRoot: projectRoot(scope), projectName: scope };

  const keyById = new Map<string, string>();
  const pinnedBase = Date.UTC(2026, 0, 1) / 1000;
  for (const [index, note] of fixture.notes.entries()) {
    const saved = await manager.saveMemory(note.title, note.content, { ...scopeOf(note.scope), kind: "fact", source: "user" }, "user");
    if (saved.op !== "created" || saved.entry.id === undefined) throw new Error(`seeding ${note.key}: expected a new note, got ${saved.op}`);
    keyById.set(saved.entry.id, note.key);
    const at = pinnedBase + index * 60;
    utimesSync(join(scratch.aveHome, "memories", saved.entry.filename), at, at);
  }
  const stored = manager.listMemoryEntries(scopeOf(fixture.queryScope)).length;
  const allStored = keyById.size;
  if (allStored !== fixture.notes.length) throw new Error(`seeded ${allStored} notes, fixture has ${fixture.notes.length}`);

  const querySelectionScope = scopeOf(fixture.queryScope);
  const retrievers: MemoryRetriever[] = [
    {
      name: "today",
      select: ({ query, scope }) => {
        const selection = manager.selectRelevantMemories(query, scope);
        return { ids: selection.entries.flatMap((entry) => entry.id ?? []), usedTokens: selection.usedTokens };
      },
    },
    {
      name: "today-3turn-query",
      select: ({ query, previousTurns, scope }) => {
        const selection = manager.selectRelevantMemories([...previousTurns.slice(-2), query].join("\n"), scope);
        return { ids: selection.entries.flatMap((entry) => entry.id ?? []), usedTokens: selection.usedTokens };
      },
    },
    {
      // The turn path since the retrieval overhaul: the query plus `previousTurns` as a selection option, which the
      // selector fuses (BM25 over the query, BM25 over the 3-turn text). A selector without the option ignores it, so on
      // an older base this row equals `today`.
      name: "turn-3turn",
      select: ({ query, previousTurns, scope }) => {
        const selection = manager.selectRelevantMemories(query, { ...scope, previousTurns });
        return { ids: selection.entries.flatMap((entry) => entry.id ?? []), usedTokens: selection.usedTokens };
      },
    },
  ];

  if (modelFolder !== undefined) {
    const { createLocalEmbedder } = await import("../../src/main/memory-map/embedding.js");
    const { localModelProvider } = await import("../../src/ipc/domains/memory-retrieval-provider.js");
    const embedder = await createLocalEmbedder({
      model: readFileSync(join(modelFolder, "model_qint8_avx512_vnni.onnx")),
      tokenizer: readFileSync(join(modelFolder, "tokenizer.json")),
      tokenizerConfig: readFileSync(join(modelFolder, "tokenizer_config.json")),
    });
    const inProcess = async (texts: string[]) => {
      const vectors: number[][] = [];
      for (const text of texts) vectors.push(await embedder.embed(text));
      return vectors;
    };
    const base = localModelProvider(inProcess);
    for (const floor of [undefined, ...floors]) {
      const provider = floor === undefined ? base : { ...base, minSimilarity: floor };
      const embedded = new MemoryManager({ aveDir: scratch.aveHome, retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
      embedded.load();
      await embedded.startMemoryEmbeddingBackfill();
      retrievers.push({
        name: floor === undefined ? "turn-3turn-e5" : `turn-3turn-e5@${floor}`,
        select: async ({ query, previousTurns, scope }) => {
          await embedded.prepareMemoryQuery(query, { previousTurns });
          const selection = embedded.selectRelevantMemories(query, { ...scope, previousTurns });
          return { ids: selection.entries.flatMap((entry) => entry.id ?? []), usedTokens: selection.usedTokens };
        },
      });
    }
  }

  const types = [...new Set(fixture.queries.map((query) => query.type))];
  const results: Record<string, unknown>[] = [];
  for (const retriever of retrievers) {
    const run = async (query: FixtureQuery) => {
      const start = performance.now();
      const selection = await retriever.select({ query: query.text, previousTurns: query.previousTurns ?? [], scope: querySelectionScope });
      return { ms: performance.now() - start, selection };
    };
    for (let pass = 0; pass < WARMUP; pass += 1) for (const query of fixture.queries) await run(query);
    const timesByType = new Map<string, number[]>(types.map((type) => [type, []]));
    const passTimes: number[] = [];
    for (let pass = 0; pass < iterations; pass += 1) {
      const passStart = performance.now();
      for (const query of fixture.queries) timesByType.get(query.type)?.push((await run(query)).ms);
      passTimes.push(performance.now() - passStart);
    }
    // Quality and read counts come from one further pass; selection is deterministic, so every pass selects the same notes.
    const byType = new Map<string, { n: number; hits: number; rr: number; injected: number; irrelevant: number; twins: number; leaks: number; empty: number; tokens: number; opens: number }>();
    for (const query of fixture.queries) {
      reads.reset();
      const { selection } = await run(query);
      const opens = reads.count();
      const keys = selection.ids.map((id) => keyById.get(id) ?? `unknown:${id}`);
      const rank = keys.indexOf(query.target) + 1;
      const row = byType.get(query.type) ?? { n: 0, hits: 0, rr: 0, injected: 0, irrelevant: 0, twins: 0, leaks: 0, empty: 0, tokens: 0, opens: 0 };
      row.n += 1;
      row.hits += rank > 0 ? 1 : 0;
      row.rr += rank > 0 ? 1 / rank : 0;
      row.injected += keys.length;
      row.irrelevant += keys.filter((key) => key !== query.target && !query.alsoRelevant.includes(key)).length;
      row.twins += keys.filter((key) => query.alsoRelevant.includes(key)).length;
      row.leaks += keys.filter((key) => key.endsWith("-beta")).length;
      row.empty += keys.length === 0 ? 1 : 0;
      row.tokens += selection.usedTokens;
      row.opens += opens;
      byType.set(query.type, row);
    }
    const rowFor = (type: string, row: NonNullable<ReturnType<typeof byType.get>>, times: number[]) => {
      const time = stats(times);
      return {
        retriever: retriever.name,
        type,
        queries: row.n,
        recallAt6: round(row.hits / row.n),
        mrr: round(row.rr / row.n),
        irrelevantInjectedRate: row.injected === 0 ? 0 : round(row.irrelevant / row.injected),
        otherLanguageTwinInjected: row.twins,
        crossProjectLeaks: row.leaks,
        emptySelectionRate: round(row.empty / row.n),
        meanInjectedNotes: round(row.injected / row.n, 2),
        meanTokensInjected: round(row.tokens / row.n, 1),
        fileOpensPerSelection: round(row.opens / row.n, 1),
        selectionMedianMs: round(time.median),
        selectionP90Ms: round(time.p90),
      };
    };
    for (const type of types) {
      const row = byType.get(type);
      if (row) results.push(rowFor(type, row, timesByType.get(type) ?? []));
    }
    const all = [...byType.values()].reduce((sum, row) => ({
      n: sum.n + row.n, hits: sum.hits + row.hits, rr: sum.rr + row.rr, injected: sum.injected + row.injected,
      irrelevant: sum.irrelevant + row.irrelevant, twins: sum.twins + row.twins, leaks: sum.leaks + row.leaks, empty: sum.empty + row.empty, tokens: sum.tokens + row.tokens, opens: sum.opens + row.opens,
    }));
    let controlInjected = 0;
    let controlNonEmpty = 0;
    for (const control of fixture.controls) {
      const { selection } = await run({ id: control.id, type: "control", lang: control.lang, text: control.text, target: "", alsoRelevant: [] });
      controlInjected += selection.ids.length;
      controlNonEmpty += selection.ids.length > 0 ? 1 : 0;
    }
    const controls = {
      offTopicMeanInjected: round(controlInjected / fixture.controls.length, 2),
      offTopicNonEmptyRate: round(controlNonEmpty / fixture.controls.length),
    };
    results.push({ ...rowFor("all", all, [...timesByType.values()].flat()), ...controls, passMedianMs: round(stats(passTimes).median), passP90Ms: round(stats(passTimes).p90) });
  }

  const report = { seed: fixture.seed, notes: allStored, visibleToQueryScope: stored, queries: fixture.queries.length, warmup: WARMUP, iterations, results };
  if (json) console.log(JSON.stringify(report, null, 2));
  else for (const row of results) console.log(Object.entries(row).map(([key, value]) => `${key}=${value}`).join(" "));
} finally {
  scratch.cleanup();
}
process.exit(0);
