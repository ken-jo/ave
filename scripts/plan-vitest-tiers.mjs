// Select the opt-in Vitest tiers for one CI run. Unresolved inputs select every tier.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { matchesSchedulingPlan } from "./lib/ci-scheduling.mjs";
import { pathToFileURL } from "node:url";
import { testOnlyFilesFromPlan } from "./lib/ci-test-only-selection.mjs";
import { NATIVE_TIER_TESTS } from "./lib/vitest-tiers.mjs";
import { isRendererOnly, readPlanFile } from "./run-ci-suite.mjs";

// Changes to these select every tier.
export const TIER_INFRASTRUCTURE = [
  ".github/scripts/check-windows-workflow.mjs",
  ".github/workflows/ci.yml",
  "config/vitest.analysis.config.ts",
  "package.json",
  "scripts/lib/vitest-collection.mjs",
  "scripts/lib/vitest-tiers.mjs",
  "scripts/plan-vitest-tiers.mjs",
  "scripts/plan-windows-tests.ts",
  "scripts/run-ci-suite.mjs",
  "scripts/run-windows-test-list.mjs",
  "vitest.config.ts",
];
export const NATIVE_TRIGGERS = [
  "bun.lock",
  "native/",
  "patches/",
  "src/permissions/",
  "src/plugins/isolation/",
  "src/sandbox/",
  "tools/mxc-probes/",
];
// Paths naming the MXC, sandbox or Windows native helper runtimes anywhere in the tree.
const NATIVE_TRIGGER_NAME = /mxc|sandbox|windows-job|path-kind/iu;

const startsWithAny = (path, prefixes) => prefixes.some(prefix => path === prefix || path.startsWith(prefix));

/** The plan through the suite's own decoder, or null when it is not a plan. */
function decodePlan(plan) {
  try {
    return readPlanFile(JSON.stringify(plan));
  } catch {
    return null;
  }
}

/**
 * eventName and baseRef describe the GitHub event; plan is the written CI suite plan; changedPaths is null when the diff is unresolved.
 * Pull requests select the native tier from the diff and a fully traced affected plan. Full, empty or best-effort plans
 * and every other event select the native tier.
 */
export function planVitestTiers({ eventName, baseRef, plan, changedPaths }) {
  const all = reason => ({ native: true, reason });
  if (eventName !== "pull_request") return all(`${eventName} runs every tier`);
  const selected = testOnlyFilesFromPlan(plan);
  if (selected !== null) {
    const changed = new Set(Array.isArray(changedPaths) ? changedPaths : []);
    if (!Array.isArray(changedPaths) || changed.size !== plan.testOnlyChanges.length
      || plan.testOnlyChanges.some(({ path }) => !changed.has(path))) {
      throw new Error("Invalid test-only CI plan: tier diff does not match");
    }
    if (baseRef?.startsWith("integration/")) return all("an integration-base test-only PR schedules every tier");
    return {
      native: selected.some(path => NATIVE_TIER_TESTS.includes(path)),
      reason: "test-only diff: changed files in each tier",
    };
  }
  if (!Array.isArray(changedPaths)) return all("the diff is unresolved");
  const decoded = decodePlan(plan);
  if (decoded === null) return all("the suite plan is unreadable");
  if (decoded.mode === "full") {
    return isRendererOnly(changedPaths) ? { native: false, reason: "a renderer-only change reaches no native test" } : all("the full plan runs every tier");
  }
  if (decoded.tracedEvent !== eventName) return all("the affected plan is best-effort");
  if (decoded.schedulingOnly) {
    return matchesSchedulingPlan(decoded, changedPaths, baseRef)
      ? { native: false, reason: decoded.reason } : all("the scheduling plan does not match the diff");
  }
  const infrastructure = changedPaths.find(path => TIER_INFRASTRUCTURE.includes(path));
  if (infrastructure) return all(`${infrastructure} defines the tiers`);
  const planned = tests => decoded.tests.find(test => tests.includes(test));
  const nativeTrigger = changedPaths.find(path => startsWithAny(path, NATIVE_TRIGGERS) || NATIVE_TRIGGER_NAME.test(path) || NATIVE_TIER_TESTS.includes(path));
  const nativeTest = planned(NATIVE_TIER_TESTS);
  const native = nativeTrigger ? `${nativeTrigger} changes a native boundary` : nativeTest ? `the plan selects ${nativeTest}` : undefined;
  return {
    native: native !== undefined,
    reason: `native: ${native ?? "no native boundary change"}`,
  };
}

/** The tiers the default Vitest shards, the tier job and the Windows tier shards run for one selection. */
export function vitestTierOutputs(eventName, ref, tiers) {
  const everyTier = eventName !== "pull_request" && !(eventName === "push" && ref === "refs/heads/main");
  // Coverage runs only on events that select every tier; the default shards keep the native tier there.
  const defaultTiers = everyTier ? "default,native" : "default";
  const tierJobNative = tiers.native && !everyTier;
  return {
    native_tier: String(tiers.native),
    default_vitest_tiers: defaultTiers,
    tier_job_native: String(tierJobNative),
    vitest_tier_job: String(tierJobNative),
    windows_tiers: tiers.native ? "native" : "",
  };
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return result.stdout;
}

/** The paths a pull request changes: its merge commit against the first parent, or null when HEAD is not one. */
export function pullRequestChangedPaths(run = git) {
  try {
    const parents = run(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").slice(1);
    if (parents.length !== 2) return null;
    return run(["diff", "--no-renames", "--name-only", "-z", parents[0], "HEAD", "--"]).split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [planFile] = process.argv.slice(2);
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!planFile || !eventName) throw new Error("Usage: GITHUB_EVENT_NAME=<event> node scripts/plan-vitest-tiers.mjs <ci-plan.json>");
  const plan = readPlanFile(readFileSync(planFile, "utf8"), process.cwd());
  const tiers = planVitestTiers({
    eventName,
    baseRef: process.env.GITHUB_BASE_REF,
    plan,
    changedPaths: eventName === "pull_request" ? pullRequestChangedPaths() : [],
  });
  const outputs = vitestTierOutputs(eventName, process.env.GITHUB_REF, tiers);
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  console.log(`[vitest-tiers] ${lines.join(" ")}: ${tiers.reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Vitest tiers\n\n${lines.map(line => `- ${line}`).join("\n")}\n\n${tiers.reason}.\n`);
}
