import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { EVIDENCE_ARTIFACT, observationCommand, REPEAT_JOB, ROUNDS, START_MARKER, SUITES, WORKFLOW_FILE } from "../../scripts/repeat-main-journeys.mjs";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);
const workflowText = Object.fromEntries([WORKFLOW_FILE, "ci.yml", "build-installers.yml", "e2e-os-focus.yml"]
  .map((name) => [name, readFileSync(new URL(name, WORKFLOWS), "utf8")]));
const workflow = parse(workflowText[WORKFLOW_FILE]);
const ci = parse(workflowText["ci.yml"]);
const packageLinux = parse(readFileSync(new URL("../actions/package-linux/action.yml", WORKFLOWS), "utf8"));
const CHANGED_DAY_CAP_MINUTES = 70;
const expr = (body, suffix = "") => `\${{ ${body} }}${suffix}`;
const { plan, repeat } = workflow.jobs;
const stepNamed = (job, name) => {
  const matches = job.steps.filter((step) => step.name === name);
  assert.equal(matches.length, 1, name);
  return matches[0];
};
const loop = stepNamed(repeat, "Run three rounds of the four suites");
const report = stepNamed(repeat, "Redact evidence and report the sample");
const upload = stepNamed(repeat, "Upload sample evidence");
const marker = stepNamed(repeat, START_MARKER);

test("runs only on the 18:47 UTC schedule, apart from pull request checks", () => {
  assert.deepEqual(workflow.on, { schedule: [{ cron: "47 18 * * *" }] });
  assert.equal(workflow.on.workflow_call, undefined);
  // No required-check workflow calls or waits for this one.
  for (const name of ["ci.yml", "build-installers.yml", "e2e-os-focus.yml"]) assert.doesNotMatch(workflowText[name], /repeat-main-journeys/u);
});

test("holds contents:read and actions:read only, and writes no issue or repository state", () => {
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.permissions, undefined);
    assert.equal(job.environment, undefined);
    assert.equal(job["continue-on-error"], undefined);
    for (const step of job.steps) {
      assert.equal(step["continue-on-error"], undefined);
      assert.doesNotMatch(JSON.stringify(step), /secrets\.|gh issue|gh api|gh workflow|git push|issues:|--publish always|workflow_run/iu);
      if (!step.uses) continue;
      const [action, ref] = step.uses.split("@");
      if (!action.startsWith("./")) assert.match(ref, /^[0-9a-f]{40}$/u, action);
      if (action === "actions/checkout") assert.equal(step.with["persist-credentials"], false);
    }
  }
});

test("serializes scheduled runs in one main group without cancelling a run in progress", () => {
  assert.deepEqual(workflow.concurrency, { group: "repeat-main-journeys-main", "cancel-in-progress": false });
});

test("uses hosted Linux x64 only", () => {
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job["runs-on"], "ubuntu-24.04");
    assert.equal(job.strategy, undefined);
  }
});

test("keeps the changed-day job timeouts within 70 runner-minutes", () => {
  const jobMinutes = Object.values(workflow.jobs).map((job) => job["timeout-minutes"]);
  assert.ok(jobMinutes.every((minutes) => Number.isInteger(minutes) && minutes > 0));
  assert.ok(jobMinutes.reduce((sum, minutes) => sum + minutes, 0) <= CHANGED_DAY_CAP_MINUTES);
  assert.ok(plan.steps.reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0) <= plan["timeout-minutes"]);
});

test("fits every suite deadline and the report inside the repetition job", () => {
  const args = loop.run.split(/\s+/u);
  const value = (name) => Number(args[args.indexOf(name) + 1]);
  const jobMinutes = value("--job-minutes");
  const reserve = value("--reserve-minutes");
  assert.equal(jobMinutes, repeat["timeout-minutes"]);
  // Reporting always has room after the loop stops starting observations.
  assert.ok(report["timeout-minutes"] + upload["timeout-minutes"] <= reserve);
  assert.ok(loop["timeout-minutes"] + report["timeout-minutes"] + upload["timeout-minutes"] <= repeat["timeout-minutes"]);
  // All three rounds at their deadlines fit the loop step.
  const roundMinutes = SUITES.reduce((sum, suite) => sum + suite.deadlineMinutes, 0);
  assert.ok(ROUNDS * roundMinutes <= loop["timeout-minutes"]);
  // The existing five-minute approval step limit is kept.
  const ciApproval = ci.jobs["background-ui"].steps.find((step) => step.name === "Verify background approvals and keyboard authority");
  assert.equal(SUITES.find((suite) => suite.id === "approval-ui").deadlineMinutes, ciApproval["timeout-minutes"]);
});

test("the planner reads history with the job token and gates the repetition job", () => {
  assert.equal(plan.name, "Plan the main sample");
  const step = stepNamed(plan, "Read this workflow's sampling history");
  assert.equal(step.run, "node scripts/repeat-main-journeys.mjs plan");
  assert.deepEqual(step.env, { GH_TOKEN: expr("github.token") });
  assert.deepEqual(plan.outputs, {
    sample: expr("steps.plan.outputs.sample"), sha: expr("steps.plan.outputs.sha"), attempt: expr("steps.plan.outputs.attempt"),
  });
  assert.equal(repeat.name, REPEAT_JOB);
  assert.equal(repeat.needs, "plan");
  assert.equal(repeat.if, "needs.plan.outputs.sample == 'true'");
  assert.equal(repeat.env.SAMPLE_SHA, expr("needs.plan.outputs.sha"));
  const checkout = repeat.steps.find((entry) => entry.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, expr("needs.plan.outputs.sha"));
  const guard = stepNamed(repeat, "Refuse a plan from another attempt");
  assert.equal(guard.env.PLANNED_ATTEMPT, expr("needs.plan.outputs.attempt"));
  assert.match(guard.run, /"\$PLANNED_ATTEMPT" != "\$GITHUB_RUN_ATTEMPT"/u);
});

test("builds once in build/audit mode, then marks the start right before the loop", () => {
  const index = (predicate) => repeat.steps.findIndex(predicate);
  const packaging = index((step) => step.uses === "./.github/actions/package-linux");
  assert.deepEqual(repeat.steps[packaging].with, { "launch-checks": "false" });
  const markerAt = repeat.steps.indexOf(marker);
  const loopAt = repeat.steps.indexOf(loop);
  assert.ok(packaging < markerAt && markerAt + 1 === loopAt);
  assert.equal(marker.id, "enter");
  assert.equal(marker.if, undefined);
  assert.ok(repeat.steps.slice(0, markerAt).every((step) => step.if === undefined), "setup always precedes the marker");
  assert.equal(loop.if, undefined);
  // The default package mode is unchanged for every other caller.
  assert.equal(packageLinux.inputs["launch-checks"].default, "true");
  const launch = packageLinux.runs.steps.find((step) => step.name === "Run packaged smoke and escape gate");
  assert.equal(launch.if, "steps.host.outputs.arch == 'x86_64' && inputs.launch-checks == 'true'");
  assert.deepEqual(ci.jobs["packaged-smoke-linux"].steps.find((step) => step.uses === "./.github/actions/package-linux"), { uses: "./.github/actions/package-linux" });
});

test("reuses the background UI display, packages and Playwright invocation", () => {
  const ciUi = ci.jobs["background-ui"].steps;
  const packages = (steps) => steps.find((step) => step.name === "Install background UI runtime dependencies").with.packages;
  assert.equal(packages(repeat.steps), packages(ciUi));
  const ciRun = ciUi.find((step) => step.name === "Verify background approvals and keyboard authority").run;
  // Compare with "/" so the expectation holds on any host's path separator.
  const approval = observationCommand(SUITES[0], "test-results/background").map((arg) => arg.split(sep).join("/"));
  const quoted = approval.map((arg) => (arg.includes(" ") ? `'${arg}'` : arg)).join(" ");
  assert.ok(ciRun.includes(quoted), quoted);
  assert.ok(packageLinux.runs.steps.find((step) => step.name === "Run packaged smoke and escape gate").run.includes("xvfb-run -a node"));
});

test("reports and uploads seven-day evidence after any loop outcome once the sample started", () => {
  for (const step of [report, upload]) assert.equal(step.if, "always() && steps.enter.outcome == 'success'");
  assert.equal(report.run, 'node scripts/repeat-main-journeys.mjs report --evidence "$EVIDENCE_DIR"');
  assert.match(loop.run, /^node scripts\/repeat-main-journeys\.mjs run --evidence "\$EVIDENCE_DIR" /u);
  assert.equal(repeat.env.EVIDENCE_DIR, expr("github.workspace", "/repeat-evidence"));
  assert.equal(upload.uses.split("@")[0], "actions/upload-artifact");
  assert.deepEqual(upload.with, {
    name: EVIDENCE_ARTIFACT, path: expr("github.workspace", "/repeat-evidence"), "if-no-files-found": "error", "retention-days": 7,
  });
  assert.ok(repeat.steps.indexOf(report) < repeat.steps.indexOf(upload));
});
