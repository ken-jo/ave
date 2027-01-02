import { isDocumentationPath } from "../hooks/pre-push-markdown-policy.mjs";

// Only scheduling inputs belong here. Changes to the workflow, selection gates,
// test setup or product code must go through the normal impact analysis.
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
    && paths.every(path => inputs.has(path) || checks.includes(path) || isDocumentationPath(path));
}

export function schedulingPlan({ baseRef, changes, trackedTests, mustRunTests }) {
  if (baseRef !== "main" || !changes.every(entry => entry.status === "M" && entry.oldMode === "100644" && entry.newMode === "100644")) return null;
  const paths = changes.map(entry => entry.path);
  if (!schedulingPaths(paths) || checks.some(test => !trackedTests.includes(test))) return null;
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
