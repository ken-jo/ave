/**
 * Per-turn cost of the memory note provenance check (owner decision 2026-12-21) on the prompt injection path.
 *
 *   bun scripts/perf/bench-memory-provenance.ts [--json] [--notes=50,200] [--iterations=7] [--calls=20]
 *
 * Boots a temporary Ave home with its content trust manifest active, saves N notes through MemoryManager (fixed seed), then
 * times `selectRelevantMemories` (what a turn's prompt assembly calls) and the full note listing. Every listing must see all N
 * notes, so a build that held notes out could not read as faster; the selection size is reported and must match across builds. The counted proxy is the note bytes hashed per call: the
 * provenance check hashes each note it reads; a build without the check hashes none. Runs unchanged on the base and the head.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { configureHostResources } from "../../src/main/host-resources.js";
import { ensureAveHomePrivate } from "../../src/shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../src/shared/ave-home-configuration-access.js";
import { migrateAveHomeConfiguration } from "../../src/shared/ave-home-configuration.js";
import * as trust from "../../src/shared/ave-home-trust.js";
import { MemoryManager } from "../../src/memory/memory-manager.js";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const json = args.includes("--json");
const NOTE_COUNTS = option("notes", "50,200").split(",").map(Number);
const ITERATIONS = Number(option("iterations", "7"));
const CALLS = Number(option("calls", "20"));
const WARMUP = 1;
const SEED = 0x5eed;
const WORDS = ["pnpm", "deploy", "node", "lint", "build", "cache", "review", "branch", "release", "schema", "index", "worker"];
// Present only on a build with the provenance check: decides the hashed-bytes proxy, never the timed code.
const hashesNotes = typeof (trust as Record<string, unknown>).aveHomeMemoryNoteProvenance === "function";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN;
}

function summarize(samples: number[]): { median: number; p90: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: percentile(sorted, 50), p90: percentile(sorted, 90) };
}

async function prepare(notes: number): Promise<{ home: string; manager: MemoryManager; noteBytes: number }> {
  const home = mkdtempSync(join(tmpdir(), "ave-bench-provenance-"));
  trust._resetAveHomeTrustForTest();
  const privacy = ensureAveHomePrivate(home);
  migrateAveHomeConfiguration(home, privacy);
  trust.evaluateAveHomeTrustAtBoot(home);
  const manager = new MemoryManager({ aveDir: home });
  manager.load();
  const random = mulberry32(SEED + notes);
  for (let index = 0; index < notes; index += 1) {
    const words = Array.from({ length: 40 }, () => WORDS[Math.floor(random() * WORDS.length)] ?? "pnpm");
    await manager.saveMemory(`note ${index} ${words[0]}`, `${words.join(" ")}.`, {}, "assistant");
  }
  const dir = join(home, "memories");
  const noteBytes = readdirSync(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md")
    .reduce((sum, file) => sum + statSync(join(dir, file)).size, 0);
  return { home, manager, noteBytes };
}

function time(calls: number, work: () => number, expected: number): number {
  const started = performance.now();
  for (let call = 0; call < calls; call += 1) {
    const seen = work();
    if (seen !== expected) throw new Error(`expected ${expected} notes, saw ${seen}`);
  }
  return (performance.now() - started) / calls;
}

configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });

const results: Array<Record<string, unknown>> = [];
for (const notes of NOTE_COUNTS) {
  const { home, manager, noteBytes } = await prepare(notes);
  try {
    // The injection path: the per-turn selection (budget-capped, so it returns at most 24 notes) and the full listing it ranks.
    const select = () => manager.selectRelevantMemories("pnpm deploy release", { maxEntries: 24 }).entries.length;
    // The selection fills a token budget, so its size is fixed by the seed, not by N; the listing proves every note is visible.
    if (manager.listMemoryEntries().length !== notes) throw new Error(`expected ${notes} visible notes`);
    const expectedSelected = select();
    const list = () => manager.listMemoryEntries().length;
    const selectSamples: number[] = [];
    const listSamples: number[] = [];
    for (let iteration = 0; iteration < WARMUP + ITERATIONS; iteration += 1) {
      const selectMs = time(CALLS, select, expectedSelected);
      const listMs = time(CALLS, list, notes);
      if (iteration >= WARMUP) { selectSamples.push(selectMs); listSamples.push(listMs); }
    }
    // The check alone, on the same note bytes and paths: the share of the per-call time the provenance gate adds.
    let checkMs: { median: number; p90: number } | null = null;
    if (hashesNotes) {
      const provenance = (trust as unknown as { aveHomeMemoryNoteProvenance: (path: string, content: string) => string }).aveHomeMemoryNoteProvenance;
      const dir = join(home, "memories");
      const files = readdirSync(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md")
        .map((file) => ({ path: join(dir, file), content: readFileSync(join(dir, file), "utf8") }));
      const check = () => files.filter((file) => provenance(file.path, file.content) === "verified").length;
      const checkSamples: number[] = [];
      for (let iteration = 0; iteration < WARMUP + ITERATIONS; iteration += 1) {
        const ms = time(CALLS, check, notes);
        if (iteration >= WARMUP) checkSamples.push(ms);
      }
      checkMs = summarize(checkSamples);
    }
    results.push({
      checkMs,
      notes,
      selected: expectedSelected,
      provenanceCheck: hashesNotes,
      selectMs: summarize(selectSamples),
      listMs: summarize(listSamples),
      hashedBytesPerCall: hashesNotes ? noteBytes : 0,
      noteBytes,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (json) {
  console.log(JSON.stringify({ iterations: ITERATIONS, calls: CALLS, warmup: WARMUP, results }, null, 2));
} else {
  for (const row of results) {
    const s = row.selectMs as { median: number; p90: number };
    const l = row.listMs as { median: number; p90: number };
    console.log(`notes=${row.notes} check=${row.provenanceCheck} select ${s.median.toFixed(3)}ms (p90 ${s.p90.toFixed(3)}) list ${l.median.toFixed(3)}ms (p90 ${l.p90.toFixed(3)}) hashed ${row.hashedBytesPerCall}B/call`);
  }
}
