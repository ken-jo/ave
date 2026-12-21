/**
 * Memory dedup and staleness on the write path (memory E2/E3, offline part), on a fixed labelled set.
 *
 *   bun scripts/perf/bench-memory-dedup.ts [--json] [--iterations=7] [--live-model=<vendor>/<model>]
 *
 * Dataset: `scripts/perf/fixtures/memory-dedup.json` (committed): 10 restatements (the same fact said again) and 12
 * contradictions (v2 replaces v1), each written as v1 then v2 in three shapes: the same title in the same scope, an
 * update by id (`updateMemoryById`, as `memory_write` with `id` does), and v2 under a new title. Each case runs in its own
 * scratch store under `.tmp-lane/` with 40 background notes from `memory-recall.json`, then probes
 * `selectRelevantMemories` with a query that should find the fact.
 *
 * The "memory manager" step is pluggable: a `MemoryWriteManager` receives each incoming write and decides what to store.
 * The baseline, `today`, calls the manager APIs directly (`saveMemory`, or `updateMemoryById` for an update by id); it
 * makes no model call. `llm-manager` (present once `src/memory/managed-memory-writer.ts` exists) sends each new write
 * through the host's real decision step (related-note lookup, the reviewer request, strict validation, apply) with a
 * deterministic scripted model: `fixtures/memory-dedup-decisions.json` holds the answer for each candidate, and the
 * stub finds its target id among the related notes the host actually sent, answering ADD when the target is missing.
 * So the score measures the host pipeline, not model judgement. An update by id goes to the store directly on both.
 * Tokens are estimated from request and reply text (the one-shot transport returns no provider usage).
 *
 * `--live-model=<vendor>/<model>` replaces the scripted stub with that provider model (API key from AVE_BENCH_API_KEY,
 * optional AVE_BENCH_BASE_URL) for a live measurement on the same set.
 *
 * Metrics: duplicates stored (restatement cases that leave more than one note behind), v1 still stored and still selected
 * after v2 (contradiction cases whose store or probe still holds the v1 marker), contradictions surfaced together (v1 and
 * v2 markers injected in the same selection), notes left per case, model calls/tokens, and the wall time of the writes
 * and probes of one pass over every case (median and p90; seeding the background notes is not timed).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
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
const liveModel = process.argv.slice(2).find((arg) => arg.startsWith("--live-model="))?.slice("--live-model=".length);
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
const llmManager = await createLlmManager();
if (llmManager) managers.push(llmManager);

type OneShot = (prompt: string, options: { systemPrompt?: string; maxTokens?: number; signal?: AbortSignal }) => Promise<string>;

/** The scripted model: the recorded answer for the candidate, aimed at whichever related note holds the recorded target. */
function scriptedOneShot(): OneShot {
  const recorded = (read("memory-dedup-decisions.json") as {
    decisions: Array<{ candidateContent: string; action: string; targetContent: string; title?: string; content?: string; reason: string }>;
  }).decisions;
  return async (prompt) => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)) as {
      candidate: { title: string; content: string };
      existing: Array<{ id: string; content: string }>;
    };
    const answer = (action: string, ids: string[], title = "", content = "", reason = "new information") =>
      JSON.stringify({ v: 1, action, ids, title, content, expiresAt: "", reason });
    const entry = recorded.find((item) => item.candidateContent === data.candidate.content);
    const target = entry ? data.existing.find((note) => note.content === entry.targetContent) : undefined;
    if (!entry || !target) return answer("ADD", []);
    return answer(entry.action, [target.id], entry.title, entry.content, entry.reason);
  };
}

async function liveOneShot(spec: string): Promise<OneShot> {
  const slash = spec.indexOf("/");
  const vendor = spec.slice(0, slash);
  const model = spec.slice(slash + 1);
  const { isLLMVendor } = await import("../../src/shared/llm-vendor-defaults.js");
  if (slash <= 0 || !model || !isLLMVendor(vendor)) throw new Error(`--live-model must be <vendor>/<model>, got ${spec}`);
  const { createProvider } = await import("../../src/engine/llm/provider-factory.js");
  const provider = createProvider({
    // A one-off bench call has no model listing to retire against.
    vendor, model, apiKey: process.env.AVE_BENCH_API_KEY ?? "", getRetiredModelId: () => undefined,
    ...(process.env.AVE_BENCH_BASE_URL ? { baseUrl: process.env.AVE_BENCH_BASE_URL } : {}),
  });
  return async (prompt, options) => {
    let text = "";
    for await (const event of provider.streamTurn({
      systemPrompt: options.systemPrompt ?? "", messages: [{ role: "user", content: prompt }], tools: [], model,
      ...(options.maxTokens ? { outputTokenLimit: options.maxTokens } : {}),
    })) {
      if (event.type === "text_delta" && event.text) text += event.text;
      if (event.type === "error") throw new Error(`live model error: ${event.error}`);
      if (event.type === "message_complete") break;
    }
    return text;
  };
}

/** The head's LLM-managed writer, when this checkout has one (the base does not). */
async function createLlmManager(): Promise<MemoryWriteManager | undefined> {
  if (!existsSync(join(REPO_ROOT, "src", "memory", "managed-memory-writer.ts"))) return undefined;
  const { ManagedMemoryWriter } = await import("../../src/memory/managed-memory-writer.js");
  const { MemoryReviewerService } = await import("../../src/memory/memory-reviewer-service.js");
  const oneShot = liveModel ? await liveOneShot(liveModel) : scriptedOneShot();
  const reviewer = new MemoryReviewerService({ resolveActiveChatOneShot: () => oneShot });
  return {
    name: liveModel ? `llm-manager(live:${liveModel})` : "llm-manager(scripted)",
    write: async (store, incoming) => {
      if (incoming.updateOf !== undefined) {
        const saved = await store.updateMemoryById(incoming.updateOf, incoming.title, incoming.content, { ...incoming.scope, source: "user" }, "user");
        return { storedId: saved.entry.id, modelCalls: 0, inputTokens: 0, outputTokens: 0 };
      }
      const writer = new ManagedMemoryWriter({ store, reviewer });
      const outcome = await writer.write({ title: incoming.title, content: incoming.content },
        { ...incoming.scope, kind: "fact", source: "user" }, "user");
      return {
        storedId: outcome.status === "saved" ? outcome.saved.entry.id : outcome.entry.id,
        modelCalls: outcome.usage.modelCalls,
        inputTokens: outcome.usage.estimatedInputTokens,
        outputTokens: outcome.usage.estimatedOutputTokens,
      };
    },
  };
}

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
      // Each manager gets its own scratch stores: a second manager must never start from the first one's notes.
      for (const item of dataset.cases) {
        outcomes.push({ item, ...(await runCase(manager, item, join(scratch.root, manager.name.replace(/[^a-z0-9-]/gi, "_"), label, item.id))) });
      }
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
