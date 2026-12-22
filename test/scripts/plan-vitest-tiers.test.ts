import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfigFromFile } from "vite";
import { describe, expect, it } from "vitest";
import type { ViteUserConfig } from "vitest/config";
import { parse } from "yaml";
import { changedPathsFor, planVitestTiers, vitestTierOutputs } from "../../scripts/plan-vitest-tiers.mjs";
import { expandMustRunTests, MUST_RUN_TESTS_PATH, selectCiTests } from "../../scripts/run-ci-suite.mjs";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS, selectedVitestTiers, vitestTierEnabled } from "../../scripts/lib/vitest-tiers.mjs";
import { readRepoText } from "./fixtures/ci-suite-plan.js";

const root = resolve(import.meta.dirname, "../..");
// A GitHub expression as the workflow spells it.
const gh = (body: string) => `\${{ ${body} }}`;
const UNRELATED_TEST = "src/ui/renderer/hooks/__tests__/use-send-message-resource.test.tsx";
const affected = (tests: string[] = [UNRELATED_TEST], tracedEvent: unknown = "pull_request") => ({ mode: "affected", reason: "traced", tests, tracedEvent });
const full = { mode: "full", reason: "test", tests: [] };
const pr = (changedPaths: string[] | null, plan: unknown = affected()) => planVitestTiers({ eventName: "pull_request", ref: "refs/pull/1/merge", plan, changedPaths });

type Step = { uses?: string; name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; outputs?: Record<string, string>; env?: Record<string, string>; strategy?: { matrix: { shard: number[] } }; steps: Step[] };
const workflow = parse(readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")) as { on: { schedule?: { cron: string }[]; pull_request?: unknown }; jobs: Record<string, Job> };

describe("Vitest tier selection", () => {
  it("names only collected native suites", () => {
    const collected = new Set(collectedVitestFiles(root));
    expect(NATIVE_TIER_TESTS).toHaveLength(21);
    expect(NATIVE_TIER_TESTS).toContain("src/permissions/__tests__/sealed-dependency-worker.native.test.ts");
    expect(NATIVE_TIER_TESTS).toContain("src/sandbox/__tests__/mxc-runtime-grant.windows.test.ts");
    for (const test of NATIVE_TIER_TESTS) expect(collected.has(test), test).toBe(true);
  });

  it("keeps tier suites out of the must-run groups every affected plan retains", () => {
    const mustRun = JSON.parse(readFileSync(resolve(root, "config/ci-must-run-tests.json"), "utf8")) as { groups: Record<string, string[]>; triggers: Record<string, string[]> };
    const retained = Object.entries(mustRun.groups).filter(([group]) => !Object.hasOwn(mustRun.triggers, group)).flatMap(([, entries]) => entries);
    expect(retained.length).toBeGreaterThan(0);
    const selects = (entry: string, test: string) => test === entry || test.startsWith(entry.endsWith("/") ? entry : `${entry}/`);
    expect(NATIVE_TIER_TESTS.filter(test => retained.some(entry => selects(entry, test)))).toEqual([]);
  });

  it("parses AVE_VITEST_TIERS and rejects unknown tiers", () => {
    const ambient = process.env.AVE_VITEST_TIERS;
    delete process.env.AVE_VITEST_TIERS;
    try {
      expect([...selectedVitestTiers()].sort()).toEqual(["default", "native"]);
    } finally {
      if (ambient !== undefined) process.env.AVE_VITEST_TIERS = ambient;
    }
    expect(vitestTierEnabled("native", "default,native")).toBe(true);
    expect(vitestTierEnabled("native", "default")).toBe(false);
    expect(() => selectedVitestTiers("default,unknown")).toThrow(/unknown tier/);
    expect(() => selectedVitestTiers(" , ")).toThrow(/at least one tier/);
  });

  it("selects every tier for nightly, dispatch, tags and main pushes", () => {
    for (const eventName of ["schedule", "workflow_dispatch"]) expect(planVitestTiers({ eventName, ref: "refs/heads/main", plan: null, changedPaths: null })).toMatchObject({ native: true });
    expect(planVitestTiers({ eventName: "push", ref: "refs/tags/v1.0.0", plan: full, changedPaths: [] })).toMatchObject({ native: true });
    expect(planVitestTiers({ eventName: "push", ref: "refs/heads/main", plan: affected([UNRELATED_TEST], "push"), changedPaths: ["src/ui/renderer/app.tsx"] })).toMatchObject({ native: true });
  });

  it("selects the native tier for a pull request that changes permissions, sandbox, native helpers or the container runtime", () => {
    for (const path of ["src/permissions/permission-manager.ts", "src/sandbox/runtime-grant.ts", "src/plugins/isolation/confined-child.ts",
      "native/windows-job/src/main.rs", "tools/mxc-probes/probe.ts", "patches/some-package.patch", "bun.lock", "scripts/build-windows-job.mjs", "scripts/test-windows-path-kind.mjs",
      "src/main/mxc-runtime.ts", "scripts/lib/sandbox-paths.mjs", "src/shared/sandbox-paths.ts", NATIVE_TIER_TESTS[0]]) {
      expect(pr([path]).native, path).toBe(true);
    }
    expect(pr(["src/main/index.ts"], affected([NATIVE_TIER_TESTS[0]])).native).toBe(true);
    expect(pr(["src/__tests__/support/fixture-owner.ts"], full).native).toBe(true);
  });

  it("fails closed on an unresolved diff, an unreadable plan or a tier definition change", () => {
    const every = { native: true };
    expect(pr(null)).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], { mode: "affected" })).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], null)).toMatchObject(every);
    for (const path of ["scripts/lib/vitest-tiers.mjs", "config/vitest.analysis.config.ts", ".github/workflows/ci.yml",
      "scripts/plan-windows-tests.ts", "scripts/run-windows-test-list.mjs", ".github/scripts/check-windows-workflow.mjs"]) expect(pr([path]), path).toMatchObject(every);
  });

  it("selects the native tier for a full, empty, malformed or best-effort plan", () => {
    const every = { native: true };
    expect(pr(["src/__tests__/support/fixture-owner.ts"], full)).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], affected([]))).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], affected([null, 42] as unknown as string[]))).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], { mode: "affected", tests: [UNRELATED_TEST] })).toMatchObject(every);
    expect(pr(["src/ui/renderer/app.tsx"], { mode: "affected", reason: "traced", tests: [UNRELATED_TEST] })).toMatchObject(every);
    for (const evidence of [null, "push", "schedule", true, ""]) {
      expect(pr(["src/ui/renderer/app.tsx"], affected([UNRELATED_TEST], evidence)), String(evidence)).toMatchObject(every);
    }
  });

  it("leaves the native tier out of an unrelated pull request", () => {
    expect(pr(["src/ui/renderer/app.tsx", "docs/README.md"])).toMatchObject({ native: false });
  });

  it("keeps the native tier in the default shards only on events that select every tier", () => {
    const pull = vitestTierOutputs("pull_request", "refs/pull/1/merge", { native: true, reason: "" });
    expect(pull).toEqual({ native_tier: "true", default_vitest_tiers: "default", tier_job_native: "true", vitest_tier_job: "true", windows_tiers: "native" });
    expect(vitestTierOutputs("pull_request", "refs/pull/1/merge", { native: false, reason: "" }))
      .toMatchObject({ default_vitest_tiers: "default", vitest_tier_job: "false", windows_tiers: "" });
    expect(vitestTierOutputs("push", "refs/heads/main", { native: true, reason: "" }))
      .toMatchObject({ default_vitest_tiers: "default", tier_job_native: "true", vitest_tier_job: "true", windows_tiers: "native" });
    expect(vitestTierOutputs("schedule", "refs/heads/main", { native: true, reason: "" }))
      .toMatchObject({ default_vitest_tiers: "default,native", tier_job_native: "false", vitest_tier_job: "false", windows_tiers: "native" });
  });

  it("diffs a pull request against its merge commit's first parent and a push against a resolvable before commit", () => {
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      if (args[0] === "rev-list") return "merge base head\n";
      if (args[0] === "diff") return "a.ts\0b.ts\0";
      return "";
    };
    expect(changedPathsFor("pull_request", undefined, run)).toEqual(["a.ts", "b.ts"]);
    expect(calls.at(-1)).toEqual(["diff", "--no-renames", "--name-only", "-z", "base", "HEAD", "--"]);
    expect(changedPathsFor("push", "0".repeat(40), run)).toBeNull();
    expect(changedPathsFor("push", "not-a-sha", run)).toBeNull();
    expect(changedPathsFor("pull_request", undefined, () => "only-one\n")).toBeNull();
    expect(changedPathsFor("push", "a".repeat(40), () => { throw new Error("not an ancestor"); })).toBeNull();
  });
});

describe("Vitest tiers for real CI suite plans", () => {
  const tracked = collectedVitestFiles(root);
  const mustRun = JSON.parse(readFileSync(resolve(root, MUST_RUN_TESTS_PATH), "utf8"));
  const readText = readRepoText(root);
  const plan = (paths: string[], baseRef: string, discoverRelated: (files: string[]) => { source: string; tests: string[] }[] | null) => selectCiTests({
    changes: paths.map(path => ({ oldMode: "100644", newMode: "100644", status: "M", path })),
    trackedTests: tracked, mustRunTests: expandMustRunTests(mustRun, tracked, paths), readText, discoverRelated, baseRef,
  });
  const tiersFor = (paths: string[], suitePlan: unknown) => planVitestTiers({ eventName: "pull_request", ref: "refs/pull/1/merge", plan: suitePlan, changedPaths: paths });

  it.each([
    [["src/permissions/permission-manager.ts", "tsconfig.tests.json"]],
    [["config/vitest.globalSetup.ts"]],
  ])("selects both tiers for the full plan of %j", (paths) => {
    const suitePlan = plan(paths, "main", () => { throw new Error("a full plan does not discover related tests"); });
    expect(suitePlan.mode).toBe("full");
    expect(tiersFor(paths, suitePlan)).toMatchObject({ native: true });
  });

  it("selects the native tier for the best-effort plan of an integration pull request whose discovery failed", () => {
    const paths = ["src/shared/shell-filesystem-path.ts"];
    const suitePlan = plan(paths, "integration/permissions", () => null);
    expect(suitePlan).toMatchObject({ mode: "affected", reason: expect.stringContaining("related test discovery failed") });
    expect(suitePlan.tests.length).toBeGreaterThan(0);
    expect(tiersFor(paths, suitePlan)).toMatchObject({ native: true });
  }, 60_000);
});

type Project = { test?: { name?: string; include?: string[]; exclude?: string[] } };
async function projectsFor(tiers: string | undefined): Promise<Project["test"][]> {
  const previous = process.env.AVE_VITEST_TIERS;
  if (tiers === undefined) delete process.env.AVE_VITEST_TIERS;
  else process.env.AVE_VITEST_TIERS = tiers;
  try {
    const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, resolve(root, "config/vitest.analysis.config.ts"));
    if (loaded === null) throw new Error("Missing test configuration");
    return (((loaded.config as ViteUserConfig).test?.projects ?? []) as Project[]).map(project => project.test);
  } finally {
    if (previous === undefined) delete process.env.AVE_VITEST_TIERS;
    else process.env.AVE_VITEST_TIERS = previous;
  }
}

describe("Vitest tier projects", () => {
  it("collects the native suites only in the native project", async () => {
    const all = await projectsFor(undefined);
    expect(all.map(project => project?.name)).toEqual(["node", "jsdom", "permission-timing", "native"]);
    expect(all[0]?.exclude).toEqual(expect.arrayContaining([...NATIVE_TIER_TESTS]));
    expect(all[3]?.include).toEqual([...NATIVE_TIER_TESTS]);
    expect((await projectsFor("default")).map(project => project?.name)).toEqual(["node", "jsdom", "permission-timing"]);
    expect((await projectsFor("native")).map(project => project?.name)).toEqual(["native"]);
  }, 60_000);
});

describe("Vitest tier CI wiring", () => {
  const { build, "vitest-tiers": tiers, "build-and-test": gate, vitest, "windows-permission-tests": windows, "windows-tier-tests": windowsTiers } = workflow.jobs;

  it("plans the tiers in the build job from the written suite plan", () => {
    const plan = build.steps.findIndex(step => step.id === "plan");
    const tierStep = build.steps.findIndex(step => step.id === "tiers");
    const windowsPlan = build.steps.findIndex(step => step.name === "Plan Windows regressions");
    expect(tierStep).toBeGreaterThan(plan);
    expect(windowsPlan).toBeGreaterThan(tierStep);
    expect(build.steps[tierStep].run).toBe(`node scripts/plan-vitest-tiers.mjs "$RUNNER_TEMP/ci-plan/ci-plan.json"`);
    expect(build.steps[tierStep].env?.AVE_CI_DIFF_BASE).toBe(gh("github.event.pull_request.base.sha || github.event.before"));
    expect(build.steps[windowsPlan].env?.AVE_WINDOWS_TEST_TIERS).toBe(gh("steps.tiers.outputs.windows_tiers"));
    expect(build.outputs).toMatchObject({
      native_tier: gh("steps.tiers.outputs.native_tier || 'false'"),
      default_vitest_tiers: gh("steps.tiers.outputs.default_vitest_tiers || 'default,native'"),
      tier_job_native: gh("steps.tiers.outputs.tier_job_native || 'false'"),
      vitest_tier_job: gh("steps.tiers.outputs.vitest_tier_job || 'false'"),
      windows_tier_tests: gh("steps.docs-impact.outputs.docs_only != 'true' && steps.tiers.outputs.windows_tiers != ''"),
    });
  });

  it("runs the default shards on the tiers the build job chose for them", () => {
    const suite = vitest.steps.find(step => step.run === "bun run test:ci");
    expect(suite?.env?.AVE_VITEST_TIERS).toBe(gh("needs.build.outputs.default_vitest_tiers"));
  });

  it("runs the native tier nightly and whenever the build job selects it", () => {
    expect(workflow.on.schedule?.map(entry => entry.cron)).toEqual(["0 18 * * *"]);
    expect(workflow.on.pull_request).toBeDefined();
    expect(tiers.needs).toEqual(["build", "compile"]);
    expect(tiers.if).toBe("needs.build.outputs.vitest_tier_job == 'true'");
    const native = tiers.steps.find(step => step.name === "Run the native tier");
    expect(native?.if).toBe("needs.build.outputs.tier_job_native == 'true'");
    expect(native?.env).toMatchObject({ AVE_VITEST_TIERS: "native", AVE_REQUIRE_SANDBOX_CASES: "1" });
    expect(native?.run).toBe("bun run test:vitest -- run --silent=true");
    const sandbox = tiers.steps.findIndex(step => step.uses === "./ave/.github/actions/prepare-vitest-sandbox");
    const dependencies = tiers.steps.findIndex(step => step.uses === "./ave/.github/actions/setup-linux-ci-dependencies");
    expect(sandbox).toBeGreaterThan(0);
    expect(tiers.steps[sandbox].if).toBeUndefined();
    expect(dependencies).toBeGreaterThan(sandbox);
    expect(tiers.steps.indexOf(native as Step)).toBeGreaterThan(dependencies);
  });

  it("runs the Windows tier shards when the build job selects a tier, even without the platform matrix", () => {
    expect(windowsTiers.needs).toEqual(windows.needs);
    expect(windowsTiers.if).toBe("needs.build.outputs.windows_tier_tests == 'true' && needs.windows-native-preparation.result == 'success'");
    expect(workflow.jobs["windows-native-preparation"].if).toContain("|| needs.build.outputs.windows_tier_tests == 'true'");
    const upload = workflow.jobs.build.steps.find(step => step.name === "Upload the Windows regression plan");
    expect(upload?.if).toContain("|| steps.tiers.outputs.windows_tiers != ''");
    expect(windowsTiers.strategy?.matrix.shard).toEqual([1, 2]);
    expect(windowsTiers.env).toMatchObject({ AVE_WINDOWS_TEST_TIER: "tiers", AVE_VITEST_TIERS: "default,native" });
    expect(windows.env?.AVE_WINDOWS_TEST_TIER).toBeUndefined();
  });

  it("requires each tier job in build-and-test when selected", () => {
    expect(gate.needs).toEqual(expect.arrayContaining(["vitest-tiers", "windows-tier-tests"]));
    const check = gate.steps[0];
    expect(check.env).toMatchObject({
      VITEST_TIER_JOB: gh("needs.build.outputs.vitest_tier_job"),
      VITEST_TIERS_RESULT: gh("needs.vitest-tiers.result"),
      WINDOWS_TIER_TESTS: gh("needs.build.outputs.windows_tier_tests"),
      WINDOWS_TIER_RESULT: gh("needs.windows-tier-tests.result"),
    });
    expect(check.run).toContain(`case "$VITEST_TIER_JOB:$VITEST_TIERS_RESULT" in
  true:success|false:skipped) ;;`);
    expect(check.run).toContain(`case "$WINDOWS_TIER_TESTS:$WINDOWS_TIER_RESULT" in
  true:success|false:skipped) ;;`);
  });
});
