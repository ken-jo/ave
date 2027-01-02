import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { platformChecksRequired, type CiSuitePlan } from "../../scripts/run-ci-suite.mjs";
import { githubExpression } from "../../src/__tests__/test-helpers.js";
import { requiredValue } from "../../src/__tests__/support/required-value.js";
import { modifiedEntry } from "../../src/__tests__/support/git-diff-entry.js";
import { planWindowsTests, WINDOWS_TEST_TIMES, windowsTestDurations } from "../../scripts/plan-windows-tests.js";
import { collectedVitestFiles } from "../../scripts/lib/vitest-collection.mjs";
import { NATIVE_TIER_TESTS } from "../../scripts/lib/vitest-tiers.mjs";
import { assertWindowsPlan, WINDOWS_BATCH_FILE_BUDGET, WINDOWS_TEST_SHARDS, WINDOWS_TIER_TEST_SHARDS, windowsPlanTiers, windowsShardFiles, windowsTestCommands } from "../../scripts/run-windows-test-list.mjs";
import { COMMAND_LINE_BUDGET_CHARS, commandLineLength } from "../../scripts/hooks/spawn-command.mjs";
import { intersectTestOnlyFiles, testOnlyLinuxTests, TEST_ONLY_REASON } from "../../scripts/lib/ci-test-only-selection.mjs";
import { windowsDefaultSelection, windowsShardSuites } from "../../scripts/lib/windows-test-requirements.mjs";

const root = resolve(import.meta.dirname, "../..");
const collected = collectedVitestFiles(root);
const times = JSON.parse(readFileSync(resolve(root, WINDOWS_TEST_TIMES), "utf8"));
const defaultSuites = collected.filter(file => !NATIVE_TIER_TESTS.includes(file));
const committedPlan = () => planWindowsTests(collected, windowsTestDurations(times));
const tieredPlan = () => planWindowsTests(collected, windowsTestDurations(times), ["native"]);

describe("Windows timing refresh", () => {
  // Recorded file results with synthetic batch metadata and additional suites.
  const lines: string[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/windows-timing-job-log.json"), "utf8"));
  const fullLog = (truncatedShards: readonly number[] = []) => lines.flatMap((line, index) => {
    const shard = index + 1;
    const prefix = `Windows tests (${shard})\tRun Windows regressions\t2026-12-18T09:34:00.0000000Z `;
    const recordedFile = line.match(/(?:src|test)\/\S+\.(?:test|spec)\.tsx?/u)?.[0];
    const timedFile = `test/scripts/timing-${shard}.test.ts`;
    const skippedFile = `test/scripts/skipped-${shard}.test.ts`;
    const results = [
      line,
      `${prefix}\u2713 node ${timedFile} (1 test) 25ms`,
      `${prefix}\u2193 node ${skippedFile} (2 tests | 2 skipped)`,
    ];
    return [
      `${prefix}Windows default shard ${shard}: 3 suite(s), 4 logical CPU(s)`,
      `${prefix}[windows-tests] planned files: ${JSON.stringify([recordedFile, timedFile, skippedFile])}`,
      ...results.slice(0, truncatedShards.includes(shard) ? 1 : results.length),
      `${prefix}[windows-tests] batch 1/1: 3 files, 120000 ms`,
    ];
  }).join("\r\n");

  function collectTimings(log: string, verify: (result: SpawnSyncReturns<string>, output: string) => void) {
    const directory = mkdtempSync(resolve(tmpdir(), "ave-windows-timings-"));
    const output = resolve(directory, "timings.json");
    try {
      const zip = new AdmZip();
      const jobs = new Map<string, string[]>();
      for (const line of log.split("\r\n")) {
        const [job, , ...text] = line.split("\t");
        if (!job) throw new Error("Missing recorded job name");
        const rows = jobs.get(job) ?? [];
        rows.push(text.join("\t"));
        jobs.set(job, rows);
      }
      for (const [index, [job, rows]] of [...jobs].entries()) {
        zip.addFile(`${index}_${job}.txt`, Buffer.from(rows.join("\r\n")));
      }
      zip.addFile("Windows tests (1)/1_Run Windows regressions.txt", Buffer.from("Windows default shard 1: 3 suite(s), 4 logical CPU(s)"));
      const archive = resolve(directory, "run.zip");
      zip.writeZip(archive);
      const result = spawnSync(process.execPath, [resolve(root, "scripts/collect-windows-test-times.mjs"), output, archive], {
        encoding: "utf8",
      });
      verify(result, output);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("collects timings from the Windows regression step in the recorded job logs", () => {
    collectTimings(fullLog(), (result, output) => {
      expect(result.status, result.stderr).toBe(0);
      const timings = JSON.parse(readFileSync(output, "utf8"));
      expect(timings["src/ui/renderer/__tests__/ApprovalDock.test.tsx"]).toBe(6411);
      expect(timings["src/ui/renderer/__tests__/settings-search.test.ts"]).toBe(40);
      expect(timings["test/scripts/timing-1.test.ts"]).toBe(25);
      expect(timings["test/scripts/skipped-1.test.ts"]).toBeUndefined();
      expect(Object.keys(timings)).toHaveLength(WINDOWS_TEST_SHARDS.length * 2);
    });
  });

  it.each([
    { label: "every shard", shards: WINDOWS_TEST_SHARDS },
    { label: "one shard", shards: [24] },
  ])("rejects truncated file results from $label", ({ shards }) => {
    collectTimings(fullLog(shards), (result, output) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Incomplete Windows timings for shard ${shards[0]}`);
      expect(existsSync(output)).toBe(false);
    });
  });

  it("rejects a same-count result substitution in a shard", () => {
    const log = fullLog().replace("node test/scripts/timing-1.test.ts", `node ${NATIVE_TIER_TESTS[0]}`);
    collectTimings(log, (result, output) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Unexpected Windows result");
      expect(existsSync(output)).toBe(false);
    });
  });

  it.each([
    ["\u2713", "25 tests | 1 todo"],
    ["\u2713", "25 tests | 1 skipped | 2 todo"],
    ["\u2713", "25 tests | 2 todo | 1 skipped"],
    ["\u00d7", "25 tests | 1 failed | 1 skipped | 2 todo"],
    ["\u00d7", "25 tests | 2 todo | 1 failed | 1 skipped"],
  ])("reads a Vitest result with counts (%s %s)", (mark, counts) => {
    const log = fullLog().replace("\u2713 node test/scripts/timing-1.test.ts (1 test)", `${mark} node test/scripts/timing-1.test.ts (${counts})`);
    collectTimings(log, (result, output) => {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8"))["test/scripts/timing-1.test.ts"]).toBe(25);
    });
  });

  it.each([0, 120000])("accepts a result of %s ms within the shard wall time", duration => {
    collectTimings(fullLog().replace("25ms", `${duration}ms`), (result, output) => {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8"))["test/scripts/timing-1.test.ts"]).toBe(duration);
    });
  });

  it.each(["120001", "-1", "NaN", "Infinity"])("rejects an invalid duration of %s ms", duration => {
    collectTimings(fullLog().replace("25ms", `${duration}ms`), (result, output) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Invalid Windows duration for test/scripts/timing-1.test.ts");
      expect(existsSync(output)).toBe(false);
    });
  });

  it("reads a log whose steps GitHub left unnamed and whose colour codes gh spelled out", () => {
    const log = fullLog().replaceAll("\tRun Windows regressions\t", "\tUNKNOWN STEP\t")
      .replace("\u2713 node test/scripts/timing-1.test.ts (1 test)", "^[[32m\u2713^[[39m ^[[30m^[[43m node ^[[49m^[[39m test/scripts/timing-1.test.ts ^[[2m(^[[22m^[[2m1 test^[[22m^[[2m)^[[22m");
    expect(log).toContain("^[[32m");
    collectTimings(log, (result, output) => {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8"))["test/scripts/timing-1.test.ts"]).toBe(25);
    });
  });

  it("rejects two job logs for the same shard", () => {
    const log = `${fullLog()}\r\nWindows tests (01)\tRun Windows regressions\tduplicate`;
    collectTimings(log, (result, output) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Repeated Windows log for shard 1");
      expect(existsSync(output)).toBe(false);
    });
  });

  it("reports a shard without its regression run and leaves the timing override absent", () => {
    const log = fullLog().replaceAll("Windows tests (24)\tRun Windows regressions", "Windows tests (24, old)\tRun Windows regressions");
    collectTimings(log, (result, output) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Missing Windows timings for shard 24");
      expect(existsSync(output)).toBe(false);
    });
  });
});

describe("Windows shard planning", () => {
  it("runs each moved PowerShell Unicode head chunk once when only its original file changes", () => {
    const stem = "src/permissions/__tests__/powershell-encoded-unicode";
    const original = `${stem}.test.ts`;
    const expected = [original, ...["first", "second", "third", "fourth", "fifth", "sixth"]
      .map(chunk => `${stem}-${chunk}.test.ts`)].sort();
    const changed = [original];
    const tests = testOnlyLinuxTests(changed, [], collected);
    const impact: CiSuitePlan = { mode: "affected", reason: TEST_ONLY_REASON, tests: changed, testOnlyFiles: changed };
    const selection = windowsDefaultSelection(root, defaultSuites, "pull_request", impact);
    const plan = planWindowsTests(collected, windowsTestDurations(times), [], selection);
    const scheduled = plan.shards.flatMap(shard => shard.batches.flatMap(batch => intersectTestOnlyFiles(batch, changed)));
    expect(scheduled.sort()).toEqual(expected);
    expect(tests).toEqual(expected);
  });

  describe("of a test-only pull request", () => {
    const duration = windowsTestDurations(times);
    const longest = (shards: readonly { elapsedMs: number }[]) => Math.max(...shards.map(({ elapsedMs }) => elapsedMs));
    const byDuration = [...defaultSuites].sort((a, b) => duration(b) - duration(a));
    const testOnly = (changed: readonly string[]) => planWindowsTests(collected, duration, [], changed, true);

    it("runs its changed suites and no other in one shard", () => {
      const changed = [requiredValue(defaultSuites.find(file => duration(file) < 10_000))];
      const impact = { mode: "affected", reason: TEST_ONLY_REASON, tests: changed, testOnlyFiles: changed } as CiSuitePlan;
      const suites = windowsShardSuites(root, defaultSuites, "pull_request", impact);
      expect(suites).toEqual(changed);
      expect(testOnly(suites).shards.map(({ id, files }) => [id, files])).toEqual([[1, changed]]);
    });

    it("starts no shard for a few seconds, and ends no later than the full matrix would", () => {
      for (const count of [2, 12, 60, 400]) {
        for (const changed of [byDuration.slice(0, count), byDuration.slice(-count)]) {
          const { shards } = testOnly(changed);
          expect(shards.flatMap(({ files }) => files).sort()).toEqual([...changed].sort());
const slowest = 3_000 + Math.max(...changed.map(file => duration(file)));
          const full = count < WINDOWS_TEST_SHARDS.length ? slowest : longest(planWindowsTests(collected, duration, [], changed).shards);
          expect(longest(shards)).toBeLessThanOrEqual(Math.max(180_000, full));
        }
      }
      expect(testOnly(byDuration.slice(-60)).shards).toHaveLength(1);
      expect(testOnly(byDuration.slice(0, 2)).shards).toHaveLength(1);
    });

    it("keeps one shard, which runs nothing, when no changed suite runs on Windows", () => {
      const plan = testOnly([]);
      expect(plan.shards.map(({ id, files, batches }) => [id, files, batches])).toEqual([[1, [], []]]);
      expect(() => assertWindowsPlan(plan, collected, [], [], false)).toThrow("Windows plan must have non-empty shards");
    });

    it("is the only one with fewer shards, and may not leave out a changed suite", () => {
      const changed = byDuration.slice(0, 3);
      const plan = testOnly(changed);
      expect(() => assertWindowsPlan(plan, collected, [], changed, false)).toThrow("Windows plan must have non-empty shards");
      expect(() => assertWindowsPlan(plan, collected, [], byDuration.slice(0, 4), true)).toThrow("omits 1 collected suite(s)");
      expect(() => assertWindowsPlan({ ...plan, shards: [] }, collected, [], changed, true)).toThrow("Windows plan must have non-empty shards");
    });
  });

  it("keeps recorded suites over 200 seconds on distinct shards", () => {
    const duration = windowsTestDurations(times);
    const heavyFiles = defaultSuites.filter(file => duration(file) > 200_000);
    const assignments = committedPlan().shards.map(shard => shard.files.filter(file => duration(file) > 200_000));
    expect(heavyFiles.length).toBeGreaterThan(1);
    expect(assignments.flat().sort()).toEqual(heavyFiles);
    expect(assignments.every(files => files.length <= 1)).toBe(true);
  });

  it("assigns every collected suite outside the native tier to exactly one of twenty-eight shards", () => {
    const plan = committedPlan();
    expect(plan.shards.map(shard => shard.id)).toEqual([...WINDOWS_TEST_SHARDS]);
    expect(plan.suites).toBe(defaultSuites.length);
    expect(defaultSuites.length).toBe(collected.length - NATIVE_TIER_TESTS.length);
    expect(plan.shards.flatMap(shard => shard.files).sort()).toEqual(defaultSuites);
    for (const shard of plan.shards) expect(shard.files.length).toBeGreaterThan(0);
    expect(plan).toMatchObject({ tiers: [], tierShards: [] });
  });

  it("publishes the exact consecutive IDs the aggregate gate checks, covering each default file once", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "ave-windows-matrix-"));
    try {
      const output = resolve(directory, "plan.json");
      const matrix = resolve(directory, "output.txt");
      const result = spawnSync("bun", ["run", "scripts/plan-windows-tests.ts", output], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: matrix, GITHUB_STEP_SUMMARY: "",
          AVE_WINDOWS_TEST_TIERS: "native", AVE_WINDOWS_TIMES_FILE: "" },
      });
      expect(result.status, result.stderr).toBe(0);
      const plan: ReturnType<typeof planWindowsTests> = JSON.parse(readFileSync(output, "utf8"));
      const ids = Array.from({ length: WINDOWS_TEST_SHARDS.length }, (_, index) => index + 1);
      expect(readFileSync(matrix, "utf8").trim()).toBe(`shards=${JSON.stringify(ids)}`);
      expect(plan.shards.map(shard => shard.id)).toEqual(ids);
      expect(plan.shards.flatMap(shard => shard.batches.flat()).sort()).toEqual(defaultSuites);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("assigns every selected tier suite to exactly one tier shard", () => {
    const plan = tieredPlan();
    expect(plan.tierShards.map(shard => shard.id)).toEqual([...WINDOWS_TIER_TEST_SHARDS]);
    expect(plan.tierShards.flatMap(shard => shard.files).sort()).toEqual([...NATIVE_TIER_TESTS].sort());
    expect(plan.shards).toEqual(committedPlan().shards);
  });

  it("reads the selected tiers from AVE_WINDOWS_TEST_TIERS", () => {
    expect(windowsPlanTiers("")).toEqual([]);
    expect(windowsPlanTiers("native")).toEqual(["native"]);
    expect(() => windowsPlanTiers(undefined)).toThrow("AVE_WINDOWS_TEST_TIERS");
    expect(() => windowsPlanTiers("default")).toThrow("Unknown Windows test tier");
  });

  it("is deterministic for the same checkout and timings", () => {
    expect(JSON.stringify(committedPlan())).toBe(JSON.stringify(planWindowsTests([...collected].reverse(), windowsTestDurations(times))));
  });

  it("balances by duration before file count", () => {
    const [heaviest] = collected;
    if (heaviest === undefined) throw new Error("No collected suites");
    const result = planWindowsTests(collected, file => file === heaviest ? 10_000_000 : 1000);
    const [first] = result.shards;
    expect(first.files).toContain(heaviest);
    expect(first.weightMs).toBe(10_001_000 + (first.files.length - 1) * 2000);
  });

  it("assigns consecutive matrix IDs after balancing, with the longest estimated shards first", () => {
    const files = defaultSuites.slice(0, WINDOWS_TEST_SHARDS.length * 2 + 1);
    const { shards } = planWindowsTests(files, file => files.indexOf(file) === 0 ? 11000 : 10000);
    expect(shards.map(shard => shard.id)).toEqual(WINDOWS_TEST_SHARDS);
    expect(shards.map(shard => shard.elapsedMs)).toEqual(shards.map(shard => shard.elapsedMs).sort((a, b) => b - a));
    expect(shards[0].files).toHaveLength(3);
    expect(shards.flatMap(shard => shard.files).sort()).toEqual([...files].sort());
  });

  it("weighs concurrent regular workers separately", () => {
    const shardCount = WINDOWS_TEST_SHARDS.length;
    const files = defaultSuites.slice(0, shardCount * 2);
    const plan = planWindowsTests(files, file => 10000 - 100 * files.indexOf(file));
    expect(plan.shards.map(shard => shard.files)).toEqual(files.slice(0, shardCount).map((file, index) => [file, files[shardCount * 2 - 1 - index]]));
    for (const shard of plan.shards) expect(shard.elapsedMs).toBe(2000 + 11000 - 100 * (shard.id - 1));
  });

  it("keeps each shard near the shared load or its longest suite on the committed timings", () => {
    const plan = committedPlan();
    const duration = windowsTestDurations(times);
    const lightest = Math.min(...plan.shards.map(shard => shard.elapsedMs));
    for (const shard of plan.shards) {
      const longest = Math.max(...shard.files.map(file => duration(file)));
      expect(shard.elapsedMs).toBeLessThanOrEqual(Math.max(longest + 5000, lightest * 1.1));
    }
  });

  it("plans the command batches the runner executes within the Windows command-line budget", () => {
    for (const plan of [committedPlan(), tieredPlan()]) {
      for (const shard of [...plan.shards, ...plan.tierShards]) {
        expect(shard.batches.flat()).toEqual(shard.files);
        for (const batch of shard.batches) {
          expect(batch.length).toBeGreaterThan(0);
          expect(Math.max(...[true, false].flatMap(coverage => windowsTestCommands([batch], coverage)).map(({ args }) => commandLineLength("bun.exe", args)))).toBeLessThanOrEqual(COMMAND_LINE_BUDGET_CHARS);
          expect(batch.reduce((chars, file) => chars + file.length + 5, 0)).toBeLessThanOrEqual(WINDOWS_BATCH_FILE_BUDGET);
        }
      }
    }
  });

  it("estimates an unsampled heavy fixture family conservatively", () => {
    const duration = windowsTestDurations({ unit: "ms", files: {}, macEstimate: { scale: 1, files: {} } });
    expect(duration("src/marketplace/content/__tests__/package-lifecycle-repair-v2.test.ts")).toBe(60_000);
    expect(duration("src/marketplace/content/__tests__/mutation-admission-x.test.ts")).toBe(60_000);
    expect(duration("src/marketplace/content/__tests__/repair-notes.test.ts")).toBe(1000);
  });

  it("weights native tier suites by their own samples before the default sample", () => {
    const [nativeFile] = NATIVE_TIER_TESTS;
    if (nativeFile === undefined) throw new Error("No native suites");
    const duration = windowsTestDurations({
      unit: "ms", files: { [nativeFile]: 5 }, native: { [nativeFile]: 50 }, macEstimate: { scale: 1, files: {} },
    });
    expect([duration(nativeFile), duration(nativeFile, "native")]).toEqual([5, 50]);
  });

  it("rejects a plan whose batches differ from its files or exceed the command-line budget", () => {
    const plan = structuredClone(committedPlan());
    const shard = plan.shards[1];
    if (shard === undefined) throw new Error("No second shard");
    shard.batches = [shard.batches.flat().reverse()];
    expect(() => assertWindowsPlan(plan, collected, [])).toThrow("shard 2 has invalid batches");
  });

  it("places a new suite without a timing entry in exactly one shard", () => {
    const added = "src/core/__tests__/brand-new-suite.test.ts";
    expect(collected).not.toContain(added);
    const plan = planWindowsTests([...collected, added], windowsTestDurations(times));
    expect(plan.shards.filter(shard => shard.files.includes(added))).toHaveLength(1);
    expect(windowsTestDurations(times)(added)).toBe(1000);
  });

  it("uses Windows samples first, then Mac estimates, and ignores stale timing entries", () => {
    const duration = windowsTestDurations({
      unit: "ms",
      files: { "src/a/__tests__/both.test.ts": 7, "src/a/__tests__/gone.test.ts": 9 },
      macEstimate: { scale: 1.19, files: { "src/a/__tests__/both.test.ts": 99, "src/a/__tests__/mac.test.ts": 5 } },
    });
    expect([duration("src/a/__tests__/both.test.ts"), duration("src/a/__tests__/mac.test.ts"), duration("src/a/__tests__/none.test.ts")])
      .toEqual([7, 5, 1000]);
    const plan = planWindowsTests(["src/a/__tests__/both.test.ts", ...collected.slice(0, WINDOWS_TEST_SHARDS.length + 1)], duration);
    expect(plan.shards.flatMap(shard => shard.files)).not.toContain("src/a/__tests__/gone.test.ts");
  });

  it("refuses a timing file without its Mac estimates", () => {
    expect(() => windowsTestDurations({ unit: "ms", files: {} } as never)).toThrow(WINDOWS_TEST_TIMES);
  });
});

describe("Windows plan check against the checkout", () => {
  const clone = () => structuredClone(committedPlan());
  it.each([
    ["a duplicate assignment", (plan: ReturnType<typeof clone>) => { plan.shards[1]?.files.push(plan.shards[0]?.files[0] ?? ""); }, "assigns a suite twice"],
    ["an omitted suite", (plan: ReturnType<typeof clone>) => { plan.shards[0]?.files.shift(); }, "omits 1 collected suite"],
    ["an uncollected suite", (plan: ReturnType<typeof clone>) => { plan.shards[0]?.files.push("src/x/__tests__/missing.test.ts"); }, "names an uncollected suite"],
    ["an empty shard", (plan: ReturnType<typeof clone>) => {
      const [first, second] = plan.shards;
      second?.files.push(...(first?.files ?? []));
      if (first) first.files = [];
    }, "non-empty shards"],
    ["a dropped shard", (plan: ReturnType<typeof clone>) => { plan.shards.pop(); }, "non-empty shards"],
    ["duplicate shard IDs", (plan: ReturnType<typeof clone>) => { plan.shards.copyWithin(1, 0, 1); }, "non-empty shards"],
    ["reordered shard IDs", (plan: ReturnType<typeof clone>) => { plan.shards.reverse(); }, "non-empty shards"],
  ])("rejects %s", (_name, mutate, message) => {
    const plan = clone();
    mutate(plan);
    expect(() => assertWindowsPlan(plan, collected, [])).toThrow(message);
    expect(() => windowsShardFiles(plan, 1, root, [])).toThrow(message);
  });

  it.each([
    ["a tier suite dropped from the tier shards", (plan: ReturnType<typeof clone>) => { plan.tierShards[0]?.files.shift(); }, "Windows tier plan omits 1 collected suite"],
    ["a native suite in a default shard", (plan: ReturnType<typeof clone>) => { plan.shards[0]?.files.push(NATIVE_TIER_TESTS[0] ?? ""); }, "names an uncollected suite"],
    ["missing build tiers", (plan: ReturnType<typeof clone>) => { plan.tiers = []; }, "tiers differ from the build selection"],
    ["an unknown tier", (plan: ReturnType<typeof clone>) => { (plan.tiers as string[]).push("default"); }, "tiers must be a subset"],
  ])("rejects %s in a tiered plan", (_name, mutate, message) => {
    const plan = structuredClone(tieredPlan());
    mutate(plan);
    expect(() => assertWindowsPlan(plan, collected, ["native"])).toThrow(message);
  });

  it("returns one shard's files and refuses an unknown shard ID", () => {
    const plan = committedPlan();
    expect(windowsShardFiles(plan, 3, root, [])).toEqual(plan.shards[2]?.files);
    const unknown = WINDOWS_TEST_SHARDS.length + 1;
    expect(() => windowsShardFiles(plan, unknown, root, [])).toThrow(`Invalid Windows test shard: ${unknown}`);
    expect(() => windowsShardFiles(plan, 1, root, [], "tiers")).toThrow("selects no tier");
    const tiered = tieredPlan();
    expect(windowsShardFiles(tiered, 2, root, ["native"], "tiers")).toEqual(tiered.tierShards[1]?.files);
    expect(() => windowsShardFiles(tiered, WINDOWS_TIER_TEST_SHARDS.length + 1, root, ["native"], "tiers")).toThrow("Invalid Windows test shard");
  });
});

it.each([
  { event: "pull_request", base: "main", mode: "affected", file: "src/core/route-input.ts", runs: true },
  { event: "pull_request", base: "main", mode: "affected", file: "src/ui/renderer/hooks/use-chat-state.ts", runs: false },
  { event: "pull_request", base: "integration/core", mode: "affected", file: "src/core/route-input.ts", runs: false },
  { event: "pull_request", base: "integration/core", mode: "full", file: "", runs: true },
  { event: "push", base: "", mode: "full", file: "src/ui/renderer/hooks/use-chat-state.ts", runs: true },
  { event: "schedule", base: "main", mode: "full", file: "", runs: true },
  { event: "workflow_dispatch", base: "main", mode: "full", file: "", runs: true },
] as const)("runs every collected suite when native checks run and the native tier is selected ($event, $base, $file)", ({ event, base, mode, file, runs }) => {
  const workflow = parse(readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8"));
  const job = workflow.jobs["windows-permission-tests"];
  expect(workflow.jobs["windows-native-preparation"].if).toBe("needs.build.outputs.platform_checks == 'true' || needs.build.outputs.windows_tier_tests == 'true' || needs.build.outputs.windows_native_capture_ui == 'true'");
  expect(job.if).toBe("needs.build.outputs.platform_checks == 'true' && needs.windows-native-preparation.result == 'success'");
  const plan: CiSuitePlan = { mode, reason: "platform gate", tests: [] };
  const selected = platformChecksRequired(event, plan, file ? [modifiedEntry(file)] : undefined, base);
  expect(selected).toBe(runs);
  if (!selected) return;

  expect(job.strategy.matrix.shard).toBe(githubExpression("fromJSON(needs.build.outputs.windows_shards)"));
  const shards = [...WINDOWS_TEST_SHARDS];
  expect(shards).toHaveLength(28);
  expect(job.env.AVE_VITEST_MAX_WORKERS).toBe("2");
  const tierShards: number[] = workflow.jobs["windows-tier-tests"].strategy.matrix.shard;
  expect(tierShards).toEqual([...WINDOWS_TIER_TEST_SHARDS]);
  const tiers = ["native"] as const;
  const windowsPlan = planWindowsTests(collected, windowsTestDurations(times), tiers);
  const scheduled = [
    ...shards.flatMap(shard => windowsShardFiles(windowsPlan, shard, root, tiers)),
    ...tierShards.flatMap(shard => windowsShardFiles(windowsPlan, shard, root, tiers, "tiers")),
  ];
  expect(scheduled.sort()).toEqual([...collected].sort());
});
