import { existsSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { COMMAND_LINE_BUDGET_CHARS, commandLineLength, runCommand } from "./hooks/spawn-command.mjs";
import { EMPTY_TEST_ONLY_NOTICE, intersectTestOnlyFiles, readTestOnlyFiles } from "./lib/ci-test-only-selection.mjs";
import { isNarrowedPlan, readWindowsCiPlan, windowsShardSuites } from "./lib/windows-test-requirements.mjs";
import { collectedVitestFiles } from "./lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS } from "./lib/vitest-tiers.mjs";

// The planner assigns each selected suite to exactly one shard and splits each
// shard into the command batches the runner executes. Shard IDs are fixed; a
// narrowed pull request plan uses only as many of them as its suites need.
export const WINDOWS_TEST_SHARDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28];
export const WINDOWS_TEST_WORKERS = 2;
export const WINDOWS_TIER_TEST_SHARDS = [1, 2];
const TEST_ARGS = ["run", "test:vitest", "--", "run"];
// The coverage gate reads what these suites reach in code that only runs on Windows.
const COVERAGE_SUITES = "src/permissions/";
const COVERAGE_DIRECTORY = "coverage/platform";
const coverageArgs = (id) => ["--coverage", "--coverage.include=src/permissions/**/*.ts", "--coverage.reporter=json", `--coverage.reportsDirectory=${COVERAGE_DIRECTORY}/${id}`];
// Reserve the longest command prefix, so a plan holds with and without coverage.
const LONGEST_TEST_ARGS = [...TEST_ARGS, ...coverageArgs("batch-00")];
export const WINDOWS_BATCH_FILE_BUDGET = COMMAND_LINE_BUDGET_CHARS - commandLineLength("bun.exe", LONGEST_TEST_ARGS);
const WINDOWS_PLAN_TIERS = ["native"];

/** AVE_WINDOWS_TEST_TIERS names the tiers the build job selected, comma-separated. */
export function windowsPlanTiers(value) {
  if (value === undefined) {
    throw new Error("AVE_WINDOWS_TEST_TIERS is unset. For local replay, set AVE_WINDOWS_TEST_TIERS= for a plan with no tiers or set AVE_WINDOWS_TEST_TIERS to the build's comma-separated tier list.");
  }
  const tiers = value.split(",").map(tier => tier.trim()).filter(Boolean);
  for (const tier of tiers) if (!WINDOWS_PLAN_TIERS.includes(tier)) throw new Error(`Unknown Windows test tier: ${tier}`);
  if (new Set(tiers).size !== tiers.length) throw new Error("AVE_WINDOWS_TEST_TIERS repeats a tier");
  return tiers;
}

/** The collected suites the default shards run. */
export function defaultWindowsSuites(collected) {
  return collected.filter(file => !NATIVE_TIER_TESTS.includes(file));
}

/** The collected suites the tier shards run for the selected tiers. */
export function tierWindowsSuites(collected, tiers) {
  return collected.filter(file => tiers.includes("native") && NATIVE_TIER_TESTS.includes(file));
}

/**
 * Check that a plan assigns every selected suite to exactly one fixed,
 * non-empty shard. The reference is the caller's own checkout, not the plan.
 * Only a narrowed pull request plan has fewer shards, and one empty shard when
 * none of its suites runs there.
 */
export function assertWindowsPlan(plan, collected, expectedTiers, defaultSuites = defaultWindowsSuites(collected), narrowed = false) {
  const planned = Array.isArray(plan?.shards) ? plan.shards.length : 0;
  const ids = narrowed ? WINDOWS_TEST_SHARDS.slice(0, Math.max(1, planned)) : WINDOWS_TEST_SHARDS;
  assertShardAssignment(plan?.shards, ids, defaultSuites, "Windows plan", narrowed && defaultSuites.length === 0);
  const tiers = plan?.tiers;
  if (!Array.isArray(tiers) || tiers.some(tier => !WINDOWS_PLAN_TIERS.includes(tier)) || new Set(tiers).size !== tiers.length) {
    throw new Error(`Windows plan tiers must be a subset of ${WINDOWS_PLAN_TIERS.join(", ")}`);
  }
  if (tiers.length !== expectedTiers.length || expectedTiers.some(tier => !tiers.includes(tier))) {
    throw new Error("Windows plan tiers differ from the build selection");
  }
  if (tiers.length === 0) {
    if (!Array.isArray(plan.tierShards) || plan.tierShards.length !== 0) throw new Error("Windows plan without tiers must have no tier shards");
  } else {
    assertShardAssignment(plan.tierShards, WINDOWS_TIER_TEST_SHARDS, tierWindowsSuites(collected, tiers), "Windows tier plan");
  }
}

function assertShardAssignment(shards, ids, collected, what, mayBeEmpty = false) {
  if (!Array.isArray(shards) || shards.length !== ids.length
    || !shards.every((shard, index) => shard?.id === ids[index] && Array.isArray(shard.files) && (mayBeEmpty || shard.files.length > 0))) {
    throw new Error(`${what} must have non-empty shards ${ids.join(", ")} in order`);
  }
  const expected = new Set(collected);
  if (expected.size !== collected.length) throw new Error("Collected Windows suites repeat a path");
  const seen = new Set();
  for (const file of shards.flatMap(shard => shard.files)) {
    if (seen.has(file)) throw new Error(`${what} assigns a suite twice: ${file}`);
    if (!expected.has(file)) throw new Error(`${what} names an uncollected suite: ${file}`);
    seen.add(file);
  }
  const missing = collected.filter(file => !seen.has(file));
  if (missing.length) throw new Error(`${what} omits ${missing.length} collected suite(s), first ${missing[0]}`);
  for (const shard of shards) {
    if (!Array.isArray(shard.batches) || shard.batches.some(batch => !Array.isArray(batch) || batch.length === 0
      || commandLineLength("bun.exe", [...LONGEST_TEST_ARGS, ...batch.map(file => `./${file}`)]) > COMMAND_LINE_BUDGET_CHARS)
      || JSON.stringify(shard.batches.flat()) !== JSON.stringify(shard.files)) {
      throw new Error(`${what} shard ${shard.id} has invalid batches`);
    }
  }
}

/** The files of one default or tier shard after the plan is checked against the checkout at root. */
function windowsShard(plan, shard, root, expectedTiers, tier = "default", eventName, ciPlanPath, jobs) {
  if (tier !== "default" && tier !== "tiers") throw new Error(`Invalid Windows test tier: ${tier}`);
  const ids = tier === "default" ? WINDOWS_TEST_SHARDS : WINDOWS_TIER_TEST_SHARDS;
  if (!ids.includes(shard)) throw new Error(`Invalid Windows test shard: ${shard}`);
  const collected = collectedVitestFiles(root);
  const impact = eventName === "pull_request" ? readWindowsCiPlan(root, collected, ciPlanPath) : null;
  const defaults = defaultWindowsSuites(collected);
  const suites = windowsShardSuites(root, defaults, eventName, impact);
  assertWindowsPlan(plan, collected, expectedTiers, suites, isNarrowedPlan(defaults, suites, impact));
  if (tier === "tiers" && plan.tiers.length === 0) throw new Error("The Windows plan selects no tier");
  const planned = tier === "default" ? plan.shards : plan.tierShards;
  const bucket = planned.find(({ id }) => id === shard);
  if (!bucket) throw new Error(`The Windows plan has no shard ${shard}`);
  if (jobs !== undefined && jobs !== planned.length) throw new Error(`The Windows matrix has ${jobs} shard(s), its plan ${planned.length}`);
  return bucket;
}

export function windowsShardFiles(plan, shard, root, expectedTiers, tier = "default", eventName, ciPlanPath) {
  return windowsShard(plan, shard, root, expectedTiers, tier, eventName, ciPlanPath).files;
}

/** The vitest commands of a shard. With coverage, the permission suites run apart so only they are instrumented. */
export function windowsTestCommands(batches, coverage) {
  const command = (files, extra = []) => ({ files, args: [...TEST_ARGS, ...extra, ...files.map(file => `./${file}`)] });
  if (!coverage) return batches.map(files => command(files));
  return batches.flatMap((files, index) => {
    const measured = files.filter(file => file.startsWith(COVERAGE_SUITES));
    const rest = files.filter(file => !file.startsWith(COVERAGE_SUITES));
    return [
      ...measured.length > 0 ? [{ ...command(measured, coverageArgs(`batch-${index + 1}`)), report: `${COVERAGE_DIRECTORY}/batch-${index + 1}/coverage-final.json` }] : [],
      ...rest.length > 0 ? [command(rest)] : [],
    ];
  });
}

function runWindowsTests(commands) {
  const bun = process.platform === "win32" ? "bun.exe" : "bun";
  runCommand(bun, ["run", "test:prepare"], { cwd: process.cwd(), label: "windows-tests" });
  if (commands.some(({ report }) => report)) rmSync(COVERAGE_DIRECTORY, { recursive: true, force: true });
  let failures = 0;
  for (const [index, { files, args, report }] of commands.entries()) {
    const start = performance.now();
    try {
      runCommand(bun, args, { cwd: process.cwd(), label: "windows-tests" });
      if (report && !existsSync(report)) throw new Error(`no coverage report at ${report}`);
    }
    catch (error) { failures++; console.error(error.message); }
    finally { console.log(`[windows-tests] batch ${index + 1}/${commands.length}: ${files.length} files, ${Math.round(performance.now() - start)} ms`); }
  }
  if (failures > 0) throw new Error(`${failures} Windows test batch(es) failed`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) throw new Error("The Windows shard runner takes its plan and shard from the environment");
  const { AVE_WINDOWS_TEST_PLAN: planPath, AVE_WINDOWS_TEST_SHARD: shard, AVE_WINDOWS_TEST_SHARDS: jobs, AVE_WINDOWS_TEST_TIER: tier = "default" } = process.env;
  if (!planPath || !/^[1-9]\d*$/u.test(shard ?? "")) throw new Error("A Windows test shard requires AVE_WINDOWS_TEST_PLAN and AVE_WINDOWS_TEST_SHARD");
  const selection = readTestOnlyFiles();
  const expectedTiers = windowsPlanTiers(process.env.AVE_WINDOWS_TEST_TIERS);
  const inventory = windowsShard(JSON.parse(readFileSync(planPath, "utf8")), Number(shard), process.cwd(), expectedTiers, tier, process.env.GITHUB_EVENT_NAME,
    undefined, jobs === undefined ? undefined : Number(jobs));
  const batches = inventory.batches.map(batch => intersectTestOnlyFiles(batch, selection)).filter(batch => batch.length > 0);
  if (batches.length === 0) {
    console.log(EMPTY_TEST_ONLY_NOTICE);
    process.exit(0);
  }
  const files = batches.flat();
  console.log(`Windows ${tier} shard ${shard}: ${files.length} suite(s), ${availableParallelism()} logical CPU(s)`);
  if (tier === "default") console.log(`[windows-tests] planned files: ${JSON.stringify(files)}`);
  runWindowsTests(windowsTestCommands(batches, process.env.AVE_PLATFORM_COVERAGE === "1"));
}
