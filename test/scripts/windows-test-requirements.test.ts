import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readWindowsCiPlan, windowsDefaultSelection, windowsRequiredSuites } from "../../scripts/lib/windows-test-requirements.mjs";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS } from "../../scripts/lib/vitest-tiers.mjs";
import { planWindowsTests, windowsTestDurations, WINDOWS_TEST_TIMES } from "../../scripts/plan-windows-tests.js";
import { expandMustRunTests, MUST_RUN_TESTS_PATH, selectCiTests } from "../../scripts/run-ci-suite.mjs";
import { defaultWindowsSuites, WINDOWS_TEST_SHARDS, windowsShardFiles } from "../../scripts/run-windows-test-list.mjs";
import type { CiSuitePlan } from "../../scripts/verify-ci-shard-count.mjs";

const root = resolve(import.meta.dirname, "../..");
const collected = collectedVitestFiles(root);
const defaultSuites = defaultWindowsSuites(collected);
const required = windowsRequiredSuites(root, defaultSuites);
const times = JSON.parse(readFileSync(resolve(root, WINDOWS_TEST_TIMES), "utf8"));
const TRACED = "1 changed module(s) reach 1 test file(s); 0 changed test file(s); 0 test file(s) name a changed path; 0 lock suite file(s); 0 must-run file(s)";
const traced = (tests: string[], reason = `pull request into main; ${TRACED}`): CiSuitePlan => ({ mode: "affected", reason, tests });
const PORTABLE = "src/ui/renderer/components/__tests__/ToolbarStatusPill.test.tsx";
const PORTABLE_TOO = "src/ui/renderer/components/__tests__/MarqueeText.test.tsx";
const tmp = mkdtempSync(join(process.env.AVE_TEST_TMP_ROOT ?? tmpdir(), "windows-requirements-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("Windows-required suites", () => {
  it("derives the requirement from each suite's path, source and test-support imports", () => {
    const files: Record<string, string> = {
      "src/a/__tests__/gated.test.ts": "import { hostOnly } from \"./support/host\";\n",
      "src/a/__tests__/nested.test.ts": "import \"../../../test/outer.ts\";\n",
      "src/a/__tests__/windows-acl.test.ts": "// no marker\n",
      "src/a/__tests__/path.win32.test.ts": "// no marker\n",
      "src/a/__tests__/hold.test.ts": "it.runIf(process.platform === \"darwin\")(\"x\", () => {});\n",
      "src/a/__tests__/shell.test.ts": "const shell = \"PowerShell\";\n",
      "src/a/__tests__/owner.test.ts": "expect(acl).toContain(\"DACL\");\n",
      "src/a/__tests__/view.test.ts": "expect(1).toBe(1);\n",
      "src/a/__tests__/windowsill.test.ts": "expect(1).toBe(1);\n",
      "src/a/__tests__/product.test.ts": "import { x } from \"../helper\";\n",
    };
    const support: Record<string, string> = {
      "src/a/__tests__/support/host.ts": "export const hostOnly = process.platform === \"win32\";\n",
      "test/outer.ts": "import \"./inner\";\n",
      "test/inner.ts": "const shell = \"powershell.exe\";\n",
      "src/a/helper.ts": "export const x = process.platform;\n",
    };
    for (const [path, text] of Object.entries({ ...files, ...support })) {
      mkdirSync(dirname(join(tmp, path)), { recursive: true });
      writeFileSync(join(tmp, path), text);
    }
    expect(windowsRequiredSuites(tmp, Object.keys(files))).toEqual(Object.keys(files).slice(0, 7));
  });

  it("covers a substantial, collected default inventory without the native tier", () => {
    expect(required.length).toBeGreaterThan(500);
    expect(required.length).toBeLessThan(defaultSuites.length);
    for (const file of NATIVE_TIER_TESTS) expect(required).not.toContain(file);
    expect(required).toContain("src/tools/__tests__/windows-device-path-aliases.test.ts");
    expect(required).toContain("src/permissions/__tests__/powershell-encoded-unicode/bash-head-first.test.ts");
    expect(required).not.toContain(PORTABLE);
    expect(required).not.toContain(PORTABLE_TOO);
  });
});

describe("Windows pull request selection", () => {
  it.each([
    ["no affected default suite", [NATIVE_TIER_TESTS[0] ?? ""]],
    ["an unrelated affected suite", [PORTABLE]],
    ["two affected suites", [PORTABLE, PORTABLE_TOO]],
    ["a required affected suite", [required[0] ?? ""]],
  ])("always selects every Windows-required suite plus the affected suites (%s)", (_name, tests) => {
    const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", traced(tests));
    const expected = defaultSuites.filter(file => required.includes(file) || tests.includes(file));
    expect(selection).toEqual(expected);
    expect(required.filter(file => !selection.includes(file))).toEqual([]);
  });

  it("selects through test-only and integration plans", () => {
    const testOnly = { mode: "affected", reason: "test-only diff: changed test files", tests: [PORTABLE], testOnlyFiles: [PORTABLE] } as CiSuitePlan;
    const integration = traced([PORTABLE], `pull request into integration/core; integration base: traced selection, strict fallback at the main boundary; ${TRACED}`);
    for (const plan of [testOnly, integration]) {
      const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", plan);
      expect(selection).toHaveLength(required.length + 1);
      expect(selection).toContain(PORTABLE);
    }
  });

  it.each([
    ["a main push", "push", traced([PORTABLE], `main push: trusted selection over before..HEAD; ${TRACED}`)],
    ["a scheduled run", "schedule", traced([PORTABLE])],
    ["a manual run", "workflow_dispatch", traced([PORTABLE])],
    ["an unset event", undefined, traced([PORTABLE])],
    ["a missing suite plan", "pull_request", null],
    ["a full plan", "pull_request", { mode: "full", reason: "the pull request renames or copies files", tests: [] }],
    ["a best-effort plan", "pull_request", traced([PORTABLE], `pull request into main; related test discovery failed; ${TRACED}`)],
    ["an unknown rule", "pull_request", traced([PORTABLE], `merge queue; ${TRACED}`)],
    ["an empty affected set", "pull_request", traced([])],
    ["a repeated affected suite", "pull_request", traced([PORTABLE, PORTABLE])],
  ] as const)("runs every default suite for %s", (_name, event, plan) => {
    expect(windowsDefaultSelection(root, defaultSuites, event, plan as CiSuitePlan | null)).toEqual(defaultSuites);
  });

  describe("through the suite planner's own impact decision", () => {
    const mustRun = JSON.parse(readFileSync(resolve(root, MUST_RUN_TESTS_PATH), "utf8"));
    const readText = (path: string) => { try { return readFileSync(resolve(root, path), "utf8"); } catch { return null; } };
    const plan = (paths: string[]) => {
      const selected = selectCiTests({
        changes: paths.map(path => ({ oldMode: "100644", newMode: "100644", status: "M", path })),
        trackedTests: collected, mustRunTests: expandMustRunTests(mustRun, collected, paths), readText, baseRef: "main",
        discoverRelated: files => files.map(source => ({ source, tests: [PORTABLE] })),
      });
      return { ...selected, reason: `pull request into main; ${selected.reason}` };
    };

    it.each([
      ["package.json"], ["bun.lock"], ["vitest.config.ts"], ["config/vitest.globalSetup.ts"], ["tsconfig.tests.json"],
      ["src/__tests__/vitest-ave-home.ts"], ["src/__tests__/support/fixture-owner.ts"], ["test/renderer/setup.ts"], ["test/renderer/render-app.tsx"],
      ["scripts/lib/windows-test-requirements.mjs"], [".github/workflows/ci.yml"],
    ])("runs every default suite when %s changes", (path) => {
      const suitePlan = plan([path]);
      expect(suitePlan.mode).toBe("full");
      expect(windowsDefaultSelection(root, defaultSuites, "pull_request", suitePlan)).toEqual(defaultSuites);
    });

    it("narrows a traced source change to the required and affected suites", () => {
      const suitePlan = plan(["src/ui/renderer/components/ToolbarStatusPill.tsx"]);
      expect(suitePlan.mode).toBe("affected");
      const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", suitePlan);
      expect(selection).toContain(PORTABLE);
      expect(required.filter(file => !selection.includes(file))).toEqual([]);
      expect(selection.length).toBeLessThan(defaultSuites.length);
    });
  });

  it("reads the suite plan only when it parses and names collected suites", () => {
    const write = (name: string, text: string) => {
      const path = join(tmp, name);
      writeFileSync(path, text);
      return path;
    };
    const plan = traced([PORTABLE]);
    expect(readWindowsCiPlan(root, collected, write("valid.json", JSON.stringify(plan)))).toEqual(plan);
    expect(readWindowsCiPlan(root, collected, "")).toBeNull();
    expect(readWindowsCiPlan(root, collected, join(tmp, "absent.json"))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("broken.json", "{"))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("shape.json", JSON.stringify({ mode: "affected", tests: [PORTABLE] })))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("uncollected.json", JSON.stringify(traced(["src/x/__tests__/missing.test.ts"]))))).toBeNull();
  });

  it("schedules the narrowed selection once and refuses a plan the shard cannot re-derive", () => {
    const path = join(tmp, "ci-plan.json");
    writeFileSync(path, JSON.stringify(traced([PORTABLE])));
    const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", readWindowsCiPlan(root, collected, path));
    const plan = planWindowsTests(collected, windowsTestDurations(times), [], selection);
    const scheduled = WINDOWS_TEST_SHARDS.flatMap(shard => windowsShardFiles(plan, shard, root, [], "default", "pull_request", path));
    expect(scheduled.sort()).toEqual([...required, PORTABLE].sort());
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "pull_request", join(tmp, "absent.json"))).toThrow("omits");
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "push", path)).toThrow("omits");
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "schedule", path)).toThrow("omits");
    const full = planWindowsTests(collected, windowsTestDurations(times), []);
    expect(() => windowsShardFiles(full, 1, root, [], "default", "pull_request", path)).toThrow("names an uncollected suite");
  });
});
