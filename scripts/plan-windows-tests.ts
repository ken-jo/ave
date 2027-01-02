import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectedVitestFiles } from "./lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS } from "./lib/vitest-tiers.mjs";
import { isNarrowedPlan, readWindowsCiPlan, windowsShardSuites } from "./lib/windows-test-requirements.mjs";
import { assertWindowsPlan, defaultWindowsSuites, tierWindowsSuites, WINDOWS_BATCH_FILE_BUDGET, WINDOWS_TEST_SHARDS, WINDOWS_TEST_WORKERS, WINDOWS_TIER_TEST_SHARDS, windowsPlanTiers, type WindowsPlanTier, type WindowsTestPlan } from "./run-windows-test-list.mjs";

export const WINDOWS_TEST_TIMES = "config/windows-test-times.json";
// A suite without a timing sample still costs collection and startup.
const FALLBACK_MS = 1000;
const BATCH_STARTUP_MS = 2000;
// A shard of a narrowed pull request plan is worth its runner and its set-up of about 1.5 minutes only beyond this.
const NARROWED_SHARD_MS = 180_000;
// Conservative weight estimate for unsampled suites of these fixture families.
const HEAVY_FAMILY = /^(?:package-lifecycle-repair|mutation-admission|stage-workspaces|stage-unknown-replay)(?:[.-])/u;

interface WindowsTestTimes {
  unit: "ms";
  /** Per-file Windows durations with the default workload. */
  files: Record<string, number>;
  native?: Record<string, number>;
  /** Mac full-run durations scaled to Windows, for suites with no Windows sample. */
  macEstimate: { scale: number; files: Record<string, number> };
}

type WindowsTestDuration = (file: string, workload?: "native") => number;

/** Timings only weight the shards: a missing suite falls back and a stale entry is ignored. */
export function windowsTestDurations(times: WindowsTestTimes): WindowsTestDuration {
  if (times?.unit !== "ms" || typeof times.files !== "object" || typeof times.macEstimate?.files !== "object") {
    throw new Error(`${WINDOWS_TEST_TIMES} must hold Windows and Mac-estimated millisecond timings`);
  }
  return (file, workload) => {
    const sample = (samples: Record<string, number> | undefined) => samples && Object.hasOwn(samples, file) ? samples[file] : undefined;
    const ms = (workload ? sample(times[workload]) : undefined) ?? sample(times.files) ?? sample(times.macEstimate.files);
    const fallback = HEAVY_FAMILY.test(file.split("/").at(-1) ?? "") ? 60_000 : FALLBACK_MS;
    return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : fallback;
  };
}

function assignShards(ids: readonly number[], files: readonly string[], weight: (file: string) => number) {
  const newBatch = () => ({ files: [] as string[], chars: 0, loads: Array<number>(WINDOWS_TEST_WORKERS).fill(0) });
  const shards = ids.map(id => ({ id, batches: [newBatch()], elapsedMs: BATCH_STARTUP_MS, weightMs: 0 }));
  const suites = files.map(file => ({ file, weightMs: weight(file) }));
  // Path breaks duration ties so the same checkout and timings give the same plan.
  suites.sort((a, b) => b.weightMs - a.weightMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const [index, { file, weightMs }] of suites.entries()) {
    const chars = file.length + 5;
    if (chars > WINDOWS_BATCH_FILE_BUDGET) throw new Error(`Windows batch cannot fit ${file}`);
    // Seed each shard with a different longest suite before adding smaller work.
    const candidates = index < shards.length ? shards.slice(index, index + 1) : shards;
    const placements = candidates.map(shard => {
      const tail = shard.batches.at(-1);
      if (tail === undefined) throw new Error(`Windows shard ${shard.id} has no batch`);
      const existing = tail.chars + chars <= WINDOWS_BATCH_FILE_BUDGET ? tail : undefined;
      const batch = existing ?? newBatch();
      const worker = batch.loads.indexOf(Math.min(...batch.loads));
      const startMs = existing ? shard.elapsedMs - Math.max(...batch.loads) : shard.elapsedMs + BATCH_STARTUP_MS;
      const finishMs = startMs + batch.loads[worker] + weightMs;
      const elapsedMs = Math.max(shard.elapsedMs, finishMs);
      return { shard, batch, worker, existing, elapsedMs, finishMs };
    });
    const { shard, batch, worker, existing, elapsedMs } = placements.reduce((best, next) =>
      next.finishMs < best.finishMs || (next.finishMs === best.finishMs && next.shard.weightMs < best.shard.weightMs) ? next : best,
    );
    if (!existing) shard.batches.push(batch);
    batch.files.push(file);
    batch.chars += chars;
    batch.loads[worker] += weightMs;
    shard.weightMs += weightMs;
    shard.elapsedMs = elapsedMs;
  }
  return shards.map(({ id, batches, weightMs, elapsedMs }) => ({
    id, batches: batches.map(batch => batch.files).filter(batch => batch.length > 0), files: batches.flatMap(batch => batch.files), weightMs, elapsedMs,
  }));
}

/** The fewest shards that stay within the limit, or that end no later than the full matrix would. */
function assignNarrowedShards(suites: readonly string[], weight: (file: string) => number) {
  const longest = (shards: ReturnType<typeof assignShards>) => Math.max(...shards.map(({ elapsedMs }) => elapsedMs));
  const limit = Math.max(NARROWED_SHARD_MS, longest(assignShards(WINDOWS_TEST_SHARDS, suites, weight)));
  for (let count = 1; ; count++) {
    const shards = assignShards(WINDOWS_TEST_SHARDS.slice(0, count), suites, weight);
    if (longest(shards) <= limit) return shards;
  }
}

export function planWindowsTests(collected: readonly string[], duration: WindowsTestDuration = () => FALLBACK_MS, tiers: readonly WindowsPlanTier[] = [], suites: readonly string[] = defaultWindowsSuites(collected), narrowed = false): WindowsTestPlan {
  const weight = (file: string) => FALLBACK_MS + duration(file);
  const plan = {
    suites: suites.length,
    shards: narrowed ? assignNarrowedShards(suites, weight) : assignShards(WINDOWS_TEST_SHARDS, suites, weight),
    tiers: [...tiers],
    tierShards: tiers.length === 0 ? [] : assignShards(WINDOWS_TIER_TEST_SHARDS, tierWindowsSuites(collected, tiers),
      file => FALLBACK_MS + duration(file, NATIVE_TIER_TESTS.includes(file) ? "native" : undefined)),
  };
  assertWindowsPlan(plan, collected, tiers, suites, narrowed);
  return plan;
}

/** Submit the longest estimates first without renumbering the validated plan. */
export function windowsMatrixOrder(shards: WindowsTestPlan["shards"]): number[] {
  return [...shards].sort((a, b) => b.elapsedMs - a.elapsedMs || a.id - b.id).map(shard => shard.id);
}

export function windowsPlanSummary(plan: WindowsTestPlan): string {
  return [
    "### Windows regression plan", "",
    `${plan.suites} default suites, each in exactly one shard.`, "",
    ...plan.shards.map(({ id, files, batches, elapsedMs }) => `- Shard ${id}: ${files.length} files, ${batches.length} batches, ${(elapsedMs / 1000).toFixed(1)} estimated seconds`), "",
    `Tiers: ${plan.tiers.length === 0 ? "none selected" : plan.tiers.join(", ")}.`, "",
    ...plan.tierShards.map(({ id, files, batches, elapsedMs }) => `- Tier shard ${id}: ${files.length} files, ${batches.length} batches, ${(elapsedMs / 1000).toFixed(1)} estimated seconds`), "",
  ].join("\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [output] = process.argv.slice(2);
  if (!output) throw new Error("Expected a Windows plan output file");
  const root = resolve(import.meta.dirname, "..");
  const times = JSON.parse(readFileSync(resolve(root, WINDOWS_TEST_TIMES), "utf8")) as WindowsTestTimes;
  const latest = process.env.AVE_WINDOWS_TIMES_FILE;
  if (latest && existsSync(latest)) {
    const files = JSON.parse(readFileSync(latest, "utf8")) as WindowsTestTimes["files"];
    times.files = { ...times.files, ...files };
  }
  const collected = collectedVitestFiles(root);
  const eventName = process.env.GITHUB_EVENT_NAME;
  const impact = eventName === "pull_request" ? readWindowsCiPlan(root, collected) : null;
  const defaults = defaultWindowsSuites(collected);
  const suites = windowsShardSuites(root, defaults, eventName, impact);
  const tiers = windowsPlanTiers(process.env.AVE_WINDOWS_TEST_TIERS);
  const plan = planWindowsTests(collected, windowsTestDurations(times), tiers, suites, isNarrowedPlan(defaults, suites, impact));
  const summary = windowsPlanSummary(plan);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(windowsMatrixOrder(plan.shards))}\n`);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(output, `${JSON.stringify(plan, null, 2)}\n`);
}
