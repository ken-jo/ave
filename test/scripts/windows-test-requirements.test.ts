import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertWindowsExclusionsPortable, readWindowsCiPlan, windowsDefaultSelection, windowsRequiredSuites } from "../../scripts/lib/windows-test-requirements.mjs";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS } from "../../scripts/lib/vitest-tiers.mjs";
import { planWindowsTests, windowsTestDurations, WINDOWS_TEST_TIMES } from "../../scripts/plan-windows-tests.js";
import { expandMustRunTests, MUST_RUN_TESTS_PATH, selectCiTests } from "../../scripts/run-ci-suite.mjs";
import { defaultWindowsSuites, WINDOWS_TEST_SHARDS, windowsShardFiles } from "../../scripts/run-windows-test-list.mjs";
import type { CiSuitePlan } from "../../scripts/verify-ci-shard-count.mjs";
import { affectedPlan as traced, readRepoText } from "./fixtures/ci-suite-plan.js";

const root = resolve(import.meta.dirname, "../..");
const collected = collectedVitestFiles(root);
const defaultSuites = defaultWindowsSuites(collected);
const required = windowsRequiredSuites(root, defaultSuites);
const times = JSON.parse(readFileSync(resolve(root, WINDOWS_TEST_TIMES), "utf8"));
const PORTABLE = "src/ui/renderer/components/__tests__/ToolbarStatusPill.test.tsx";
const CHANGED = "src/ui/renderer/components/ToolbarStatusPill.tsx";
const SENSITIVE = "src/permissions/os-sandbox.ts";
const PORTABLE_TOO = "src/ui/renderer/components/__tests__/TruncatedText.test.tsx";
const tmp = mkdtempSync(join(process.env.AVE_TEST_TMP_ROOT ?? tmpdir(), "windows-requirements-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const write = (base: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
};

describe("Windows-required suites", () => {
  it("selects Windows-named suites and suites gated to Windows directly or through test support", () => {
    const base = join(tmp, "required");
    const files: Record<string, string> = {
      "src/a/__tests__/gated.test.ts": "import { hostOnly } from \"./support/host\";\n",
      "src/a/__tests__/nested.test.ts": "import \"../../../test/outer.ts\";\n",
      "src/a/__tests__/windows-acl.test.ts": "// no marker\n",
      "src/a/__tests__/path.win32.test.ts": "// no marker\n",
      "src/a/__tests__/direct.test.ts": "it.runIf(process.platform === \"win32\")(\"x\", () => {});\n",
      "src/a/__tests__/ternary.test.ts": "const itWin = process.platform === \"win32\" ? it : it.skip;\n",
      "src/a/__tests__/alias.test.ts": "const windows = process.platform === \"win32\";\nit.runIf(windows && ready)(\"x\", () => {});\n",
      "src/a/__tests__/alias-win32.test.ts": "const win = isWin32;\nit.runIf(win)(\"x\", () => {});\n",
      "src/a/__tests__/called.test.ts": "it.runIf(platform() === \"win32\")(\"x\", () => {});\n",
    };
    write(base, {
      ...files,
      "src/a/__tests__/support/host.ts": "export const hostOnly = it.runIf(process.platform === \"win32\");\n",
      "test/outer.ts": "import \"./inner\";\n",
      "test/inner.ts": "describe.skipIf(process.platform !== \"win32\")(\"x\", () => {});\n",
    });
    expect(windowsRequiredSuites(base, Object.keys(files))).toEqual(Object.keys(files));
  });

  it("requires a default suite for its Windows name or a Windows-only test, and leaves out none that holds one", () => {
    const named = /(?:^|[/._-])(?:windows|win32)(?:[/._-]|$)/iu;
    for (const file of required.filter(suite => !named.test(suite))) {
      expect(() => assertWindowsExclusionsPortable(root, defaultSuites, defaultSuites.filter(suite => suite !== file))).toThrow(file);
    }
    expect(() => assertWindowsExclusionsPortable(root, defaultSuites, required)).not.toThrow();
  });

  it.each([
    ["a multi-line gate", "it.runIf(\n  process.platform === \"win32\",\n)(\"x\", () => {});\n"],
    ["an early return in the test body", "it(\"x\", () => {\n  if (process.platform !== \"win32\") return;\n  expect(1).toBe(1);\n});\n"],
    ["a negated ternary", "const itWin = process.platform !== \"win32\" ? it.skip : it;\n"],
    ["a Windows-named helper", "itIfWindows(\"x\", () => {});\n"],
    ["a multi-line gate on a Windows binding", "const windows = process.platform === \"win32\";\nit.runIf(\n  ready &&\n  windows,\n)(\"x\", () => {});\n"],
    ["a Windows-only block that registers a test", "if (process.platform === \"win32\") {\n  // why\n  it(\"x\", () => {});\n}\n"],
    ["a Windows-only row spread into a table", "it.each([\n  [1],\n  ...(process.platform === \"win32\" ? [[2]] : []),\n])(\"x %s\", () => {});\n"],
    ["an isWin32 guard", "it.runIf(isWin32)(\"x\", () => {});\n"],
    ["a gate in imported test support", "import \"./support/gate\";\n"],
  ])("refuses to leave out a suite with %s", (_name, text) => {
    const base = join(tmp, "signals", _name.replaceAll(" ", "-"));
    const suite = "src/a/__tests__/hidden.test.ts";
    write(base, {
      [suite]: text,
      "src/a/__tests__/other.test.ts": "expect(1).toBe(1);\n",
      "src/a/__tests__/support/gate.ts": "it.runIf(\n  isWindows,\n)(\"x\", () => {});\n" });
    expect(windowsRequiredSuites(base, [suite])).toEqual([]);
    expect(() => assertWindowsExclusionsPortable(base, [suite], [])).toThrow(suite);
    expect(() => windowsDefaultSelection(base, [suite, "src/a/__tests__/other.test.ts"], "pull_request", { ...traced(["src/a/__tests__/other.test.ts"]), changedPaths: [SENSITIVE] }))
      .toThrow("leaves out suites with Windows-only tests");
  });
});

describe("Windows pull request selection", () => {
  it.each([
    ["no affected default suite", [NATIVE_TIER_TESTS[0] ?? ""]],
    ["an unrelated affected suite", [PORTABLE]],
    ["two affected suites", [PORTABLE, PORTABLE_TOO]],
    ["a required affected suite", [required[0] ?? ""]],
  ])("adds every Windows-required suite to the affected ones only for Windows-sensitive code (%s)", (_name, tests) => {
    const select = (path: string) => windowsDefaultSelection(root, defaultSuites, "pull_request", { ...traced(tests), changedPaths: [CHANGED, path] });
    for (const path of [SENSITIVE, "src/sandbox/engine.ts", "native/windows-job/src/main.rs", "src/shared/windows-boot-path-facts.ts", "src/tools/powershell-command.ts", "build/installer.nsis.nsh"]) {
      expect(select(path), path).toEqual(defaultSuites.filter(file => required.includes(file) || tests.includes(file)));
    }
    expect(select("src/engine/auto-compact.ts")).toEqual(defaultSuites.filter(file => tests.includes(file)));
  });

  it("adds only direct consumers of Windows-sensitive changes in full plans", () => {
    const base = join(tmp, "direct");
    const suite = "src/a/__tests__/direct.test.ts";
    const other = "src/a/__tests__/other.test.ts";
    const sensitive = "src/permissions/feature.ts";
    write(base, {
      [suite]: 'import "../../permissions/feature.js";',
      [other]: 'import "../portable.js";',
      [sensitive]: 'import "./inner.js";',
      "src/permissions/inner.ts": "export {};",
      "src/a/portable.ts": "export {};",
    });
    const select = (path: string) => windowsDefaultSelection(base, [suite, other], "pull_request", { mode: "full", reason: "many suites", tests: [], changedPaths: [path] });
    expect(select(sensitive)).toEqual([suite]);
    expect(select("src/a/portable.ts")).toEqual([]);
    expect(select("src/permissions/inner.ts")).toEqual([]);
  });

  it("runs the Windows-required and the changed suites when the reach of a change is unknown", () => {
    const plan: CiSuitePlan = { mode: "full", reason: "too many", tests: [], changedPaths: ["src/shared/ids.ts", PORTABLE] };
    expect(windowsDefaultSelection(root, defaultSuites, "pull_request", plan)).toEqual(defaultSuites.filter(file => required.includes(file) || file === PORTABLE));
  });

  it.each(["src/hooks/hook-discovery.ts", "src/boot/steps/hook-system-wiring.ts"])("keeps profile-backed hook checks on Windows for %s", path => {
    const regressions = ["src/engine/__tests__/conversation-loop-resume.test.ts", "src/engine/turn/__tests__/hook-list.test.ts"];
    const changedPaths = [path];
    const affected = windowsDefaultSelection(root, defaultSuites, "pull_request", { ...traced([PORTABLE]), changedPaths });
    expect([...affected].sort()).toEqual([PORTABLE, ...regressions].sort());
    const full = windowsDefaultSelection(root, defaultSuites, "pull_request", { mode: "full", reason: "many suites", tests: [], changedPaths });
    expect(full).toEqual(expect.arrayContaining(regressions));
    expect(full.length).toBeLessThan(defaultSuites.length);
  });

  it("selects through test-only and integration plans", () => {
    const testOnly = { mode: "affected", reason: "test-only diff: changed test files", tests: [PORTABLE], testOnlyFiles: [PORTABLE] } as CiSuitePlan;
    const integration = { ...traced([PORTABLE], "pull_request", "pull request into integration/core; integration base: traced selection, strict fallback at the main boundary; traced"), changedPaths: [SENSITIVE] };
    for (const plan of [testOnly, integration]) {
      const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", plan);
      expect(selection).toHaveLength(required.length + 1);
      expect(selection).toContain(PORTABLE);
    }
  });

  it.each([
    ["a main push", "push", traced([PORTABLE])],
    ["a scheduled run", "schedule", traced([PORTABLE])],
    ["a manual run", "workflow_dispatch", traced([PORTABLE])],
    ["an unset event", undefined, traced([PORTABLE])],
    ["a missing suite plan", "pull_request", null],
    ["a traced plan without its diff", "pull_request", traced([PORTABLE])],
    ["a full plan without its diff", "pull_request", { mode: "full", reason: "the pull request renames or copies files", tests: [] }],
    ["a best-effort plan", "pull_request", traced([PORTABLE], null, "pull request into main; related test discovery failed")],
    ["a plan traced for another event", "pull_request", { ...traced([PORTABLE]), tracedEvent: "push" }],
    ["an empty affected set", "pull_request", { ...traced([]), changedPaths: [CHANGED] }],
    ["a repeated affected suite", "pull_request", { ...traced([PORTABLE, PORTABLE]), changedPaths: [CHANGED] }],
  ] as const)("runs every default suite for %s", (_name, event, plan) => {
    expect(windowsDefaultSelection(root, defaultSuites, event, plan as CiSuitePlan | null)).toEqual(defaultSuites);
  });

  describe("through the suite planner's own impact decision", () => {
    const mustRun = JSON.parse(readFileSync(resolve(root, MUST_RUN_TESTS_PATH), "utf8"));
    const readText = readRepoText(root);
    const plan = (paths: string[]) => {
      const { traced: isTraced, ...selected } = selectCiTests({
        changes: paths.map(path => ({ oldMode: "100644", newMode: "100644", status: "M", path })),
        trackedTests: collected, mustRunTests: expandMustRunTests(mustRun, collected, paths), readText, baseRef: "main",
        discoverRelated: files => files.map(source => ({ source, tests: [PORTABLE] })),
      });
      return { ...selected, reason: `pull request into main; ${selected.reason}`, ...(isTraced && { tracedEvent: "pull_request" as const }), changedPaths: paths };
    };

    it.each([
      ["package.json"], ["bun.lock"], ["vitest.config.ts"], ["config/vitest.globalSetup.ts"], ["tsconfig.tests.json"],
      ["src/__tests__/vitest-ave-home.ts"],
      ["scripts/lib/windows-test-requirements.mjs"], [".github/workflows/ci.yml"],
    ])("runs every default suite when %s changes", (path) => {
      const suitePlan = plan([path]);
      expect(suitePlan.mode).toBe("full");
      expect(windowsDefaultSelection(root, defaultSuites, "pull_request", suitePlan)).toEqual(defaultSuites);
    });

    it("keeps direct importers on Windows when a global input prevents tracing", () => {
      const mixed = plan(["config/ci-must-run-tests.json", "src/permissions/sensitive-paths.ts"]);
      expect(mixed.mode).toBe("full");
      const selected = windowsDefaultSelection(root, defaultSuites, "pull_request", mixed);
      expect(selected).toContain("src/main/__tests__/editor-command.test.ts");
      expect(selected).not.toContain(PORTABLE);
    });

    it.each(["src/__tests__/support/fixture-owner.ts", "test/renderer/setup.ts", "scripts/lib/packaged-boot-timeout.d.mts"])("keeps to the Windows-required suites when %s changes, which Linux runs in full", (path) => {
      const suitePlan = plan([path]);
      expect(suitePlan.mode).toBe("full");
      expect(windowsDefaultSelection(root, defaultSuites, "pull_request", suitePlan)).toEqual(required);
    });

    it("narrows a traced source change to the affected suites", () => {
      const suitePlan = plan([CHANGED]);
      expect(suitePlan.mode).toBe("affected");
      const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", suitePlan);
      expect(selection).toContain(PORTABLE);
      expect(selection).toEqual(defaultSuites.filter(file => suitePlan.tests.includes(file)));
    });
  });

  it("reads the suite plan only when it parses and names collected suites", () => {
    const write = (name: string, text: string) => {
      const path = join(tmp, name);
      writeFileSync(path, text);
      return path;
    };
    const plan = { ...traced([PORTABLE]), changedPaths: [CHANGED] };
    expect(readWindowsCiPlan(root, collected, write("valid.json", JSON.stringify(plan)))).toEqual(plan);
    expect(readWindowsCiPlan(root, collected, "")).toBeNull();
    expect(readWindowsCiPlan(root, collected, join(tmp, "absent.json"))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("broken.json", "{"))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("shape.json", JSON.stringify({ mode: "affected", tests: [PORTABLE] })))).toBeNull();
    expect(readWindowsCiPlan(root, collected, write("uncollected.json", JSON.stringify(traced(["src/x/__tests__/missing.test.ts"]))))).toBeNull();
  });

  it("schedules the narrowed selection once and refuses a plan the shard cannot re-derive", () => {
    const path = join(tmp, "ci-plan.json");
    writeFileSync(path, JSON.stringify({ ...traced([PORTABLE]), changedPaths: [SENSITIVE] }));
    const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", readWindowsCiPlan(root, collected, path));
    const plan = planWindowsTests(collected, windowsTestDurations(times), [], selection, true);
    expect(plan.shards.length).toBeLessThan(WINDOWS_TEST_SHARDS.length / 2);
    const longest = (shards: typeof plan.shards) => Math.max(...shards.map(({ elapsedMs }) => elapsedMs));
    expect(longest(plan.shards)).toBeLessThanOrEqual(longest(planWindowsTests(collected, windowsTestDurations(times), [], selection).shards));
    const scheduled = plan.shards.map(({ id }) => id).flatMap(shard => windowsShardFiles(plan, shard, root, [], "default", "pull_request", path));
    expect(scheduled.sort()).toEqual([...required, PORTABLE].sort());
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "pull_request", join(tmp, "absent.json"))).toThrow("must have non-empty shards");
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "push", path)).toThrow("must have non-empty shards");
    expect(() => windowsShardFiles(plan, 1, root, [], "default", "schedule", path)).toThrow("must have non-empty shards");
    const full = planWindowsTests(collected, windowsTestDurations(times), []);
    expect(() => windowsShardFiles(full, 1, root, [], "default", "pull_request", path)).toThrow("names an uncollected suite");
  });
});
