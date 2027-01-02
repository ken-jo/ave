import { isDocumentationPath } from "../hooks/pre-push-markdown-policy.mjs";

// Only scheduling inputs belong here. Changes to the workflow, selection gates,
// test setup or product code must go through the normal impact analysis.
const analysis = "config/vitest.analysis.config.ts";
const inputs = new Set([
  "config/ci-vitest-sequencer.ts",
  "config/linux-test-times.json",
  "config/windows-test-times.json",
  "scripts/plan-windows-tests.ts",
  "scripts/collect-windows-test-times.mjs",
  "scripts/lib/vitest-log-times.mjs",
]);

const checks = [
  "test/scripts/plan-ci-jobs.test.ts",
  "test/scripts/plan-vitest-tiers.test.ts",
  "test/scripts/plan-vitest-tiers-suite-plan.test.ts",
  "test/scripts/plan-windows-tests.test.ts",
  "test/scripts/run-ci-suite.test.ts",
  "test/scripts/run-vitest-under-electron.test.ts",
  "test/scripts/run-windows-test-list.test.ts",
  "test/scripts/windows-test-requirements.test.ts",
];

function schedulingPaths(paths) {
  return paths.some(path => inputs.has(path))
    && paths.every(path => inputs.has(path) || path === analysis || checks.includes(path) || isDocumentationPath(path));
}

// Only the sequencer import and the root choice of Windows ordering may differ.
// Keep include/exclude, project definitions, plugins and every setup byte in the comparison.
function withoutWindowsOrdering(text) {
  return text.replace(/^import \{ CiVitestSequencer, WindowsBatchSequencer \} from "\.\/ci-vitest-sequencer\.js";$/mu,
    'import { CiVitestSequencer } from "./ci-vitest-sequencer.js";')
    .replace(/^ {4}sequence: process\.env\.AVE_WINDOWS_TEST_PLAN && process\.env\.AVE_WINDOWS_TEST_SHARD\s*\? \{ sequencer: WindowsBatchSequencer \}\s*: process\.env\.AVE_CI_WEIGHTED_SHARDS/mu,
      "    sequence: process.env.AVE_CI_WEIGHTED_SHARDS");
}

export function schedulingPlan({ baseRef, changes, trackedTests, mustRunTests, readConfig }) {
  if (baseRef !== "main" || !changes.every(entry => entry.status === "M" && entry.oldMode === "100644" && entry.newMode === "100644")) return null;
  const paths = changes.map(entry => entry.path);
  if (!schedulingPaths(paths) || checks.some(test => !trackedTests.includes(test))) return null;
  if (paths.includes(analysis)) {
    try {
      const [before, after] = readConfig(analysis);
      if (!before || !after || before === after || withoutWindowsOrdering(before) !== withoutWindowsOrdering(after)) return null;
    } catch { return null; }
  }
  return {
    mode: "affected", tracedEvent: "pull_request", schedulingOnly: true,
    reason: "CI scheduling only, with scheduler tests and mandatory checks",
    changedPaths: paths, tests: [...new Set([...mustRunTests, ...checks])].sort(),
  };
}

// The jobs planner and tier planner independently read the merge diff.
export function matchesSchedulingPlan(plan, paths, baseRef) {
  return baseRef === "main" && plan.mode === "affected" && plan.tracedEvent === "pull_request" && plan.schedulingOnly === true
    && Array.isArray(paths) && schedulingPaths(paths) && plan.changedPaths?.length === paths.length
    && new Set(paths).size === paths.length && paths.every(path => plan.changedPaths.includes(path))
    && checks.every(test => plan.tests.includes(test));
}
