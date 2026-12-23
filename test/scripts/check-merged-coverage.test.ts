import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer, loadConfigFromFile } from "vite";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { githubExpression, useTempDirs } from "../../src/__tests__/test-helpers.js";
import { checkMergedCoverage, COVERAGE_PLATFORMS, coverageSummary, mergeCoverageReport, platformReports } from "../../scripts/check-merged-coverage.mjs";
import { COVERAGE_GATES } from "../../scripts/check-test-coverage.mjs";
import { windowsTestCommands } from "../../scripts/run-windows-test-list.mjs";

const at = (line: number, column = 0) => ({ start: { line, column }, end: { line, column: column + 5 } });

interface Hits { s: [number, number, number]; f: number; b: [number, number] }

/** Two statements on line 1, one on line 2, one function and one two-way branch. */
function fileEntry(path: string, hits: Hits) {
  return {
    path,
    statementMap: { 0: at(1), 1: at(1, 10), 2: at(2) },
    fnMap: { 0: { name: "run", decl: at(1), loc: at(1), line: 1 } },
    branchMap: { 0: { type: "if", loc: at(2), locations: [at(2), at(2, 10)], line: 2 } },
    s: { 0: hits.s[0], 1: hits.s[1], 2: hits.s[2] }, f: { 0: hits.f }, b: { 0: hits.b },
  };
}
const NONE: Hits = { s: [0, 0, 0], f: 0, b: [0, 0] };
const ALL: Hits = { s: [1, 1, 1], f: 1, b: [1, 1] };

describe("merged platform coverage", () => {
  const makeDir = useTempDirs("ave-merged-coverage-test-");

  function checkout(files: readonly string[]) {
    const root = makeDir();
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    return root;
  }

  function writeReport(directory: string, artifact: string, entries: ReturnType<typeof fileEntry>[]) {
    mkdirSync(join(directory, artifact), { recursive: true });
    writeFileSync(join(directory, artifact, "coverage-final.json"), JSON.stringify(Object.fromEntries(entries.map((entry) => [entry.path, entry]))));
  }

  it("counts code as covered when any platform ran it and leaves the rest uncovered", () => {
    const root = checkout(["src/permissions/a.ts"]);
    const merged: Parameters<typeof mergeCoverageReport>[0] = new Map();
    const linux = fileEntry("/home/runner/work/ave/ave/ave/src/permissions/a.ts", { s: [2, 0, 0], f: 1, b: [0, 0] });
    const windows = fileEntry("D:\\a\\ave\\ave\\ave\\src\\permissions\\a.ts", { s: [0, 0, 3], f: 0, b: [3, 0] });
    mergeCoverageReport(merged, { [linux.path]: linux }, root);
    mergeCoverageReport(merged, { [windows.path]: windows }, root);

    expect(coverageSummary(merged)["src/permissions/a.ts"]).toEqual({
      lines: { total: 2, covered: 2, skipped: 0, pct: 100 },
      statements: { total: 3, covered: 2, skipped: 0, pct: 66.67 },
      functions: { total: 1, covered: 1, skipped: 0, pct: 100 },
      branches: { total: 2, covered: 1, skipped: 0, pct: 50 },
    });
  });

  it("refuses reports whose counts belong to different sources", () => {
    const root = checkout(["src/permissions/a.ts"]);
    const entry = fileEntry("/repo/src/permissions/a.ts", ALL);
    const merged = mergeCoverageReport(new Map(), { [entry.path]: entry }, root);
    const moved = { ...entry, statementMap: { ...entry.statementMap, 2: at(3) } };
    expect(() => mergeCoverageReport(merged, { [entry.path]: moved }, root)).toThrow("platforms measured different sources for src/permissions/a.ts");
    const absent = fileEntry("/repo/src/permissions/absent.ts", ALL);
    expect(() => mergeCoverageReport(merged, { [absent.path]: absent }, root)).toThrow("missing from this checkout: src/permissions/absent.ts");
  });

  it.each(COVERAGE_PLATFORMS)("refuses to judge coverage without the %s report", (missing) => {
    const directory = makeDir();
    for (const platform of COVERAGE_PLATFORMS) if (platform !== missing) writeReport(directory, `coverage-${platform}-1`, []);
    expect(() => platformReports(directory)).toThrow(`no ${missing} coverage report`);
  });

  it("refuses an artifact without a report", () => {
    const directory = makeDir();
    for (const platform of COVERAGE_PLATFORMS) writeReport(directory, `coverage-${platform}`, []);
    mkdirSync(join(directory, "coverage-windows-2", "batch-1"), { recursive: true });
    expect(() => platformReports(directory)).toThrow("coverage artifact has no coverage-final.json: coverage-windows-2");
  });

  it("applies the unchanged gates to the merged counts", () => {
    const files = COVERAGE_GATES.flatMap(({ prefix }) => (prefix ? [`${prefix}a.ts`] : []));
    const root = checkout(files);
    const directory = makeDir();
    const output = { stdout: [] as string[], stderr: [] as string[] };
    const check = () => checkMergedCoverage(directory, { root, stdout: (line) => { output.stdout.push(line); }, stderr: (line) => { output.stderr.push(line); } });
    writeReport(directory, "coverage-linux", files.map((file) => fileEntry(`/repo/${file}`, file.startsWith("src/permissions/") ? NONE : ALL)));
    writeReport(directory, "coverage-macos-1", []);
    writeReport(directory, "coverage-windows-1", [fileEntry("D:\\repo\\src\\permissions\\a.ts", NONE)]);
    expect(check()).toBe(1);
    expect(output.stderr).toContain("  - permissions.lines: 0.00 < 91.00");

    writeReport(directory, "coverage-windows-2", [fileEntry("D:\\repo\\src\\permissions\\a.ts", ALL)]);
    expect(check()).toBe(0);
    expect(output.stdout.at(-1)).toBe("coverage gates passed");
  });
});

describe("coverage sources of the test projects", () => {
  const makeDir = useTempDirs("ave-coverage-source-test-");

  // The jsdom project transforms for the browser, the node project for the host. Reduced from os-sandbox.ts.
  it("gives both environments the same host code around import.meta.url", async () => {
    const root = makeDir();
    const call = 'new URL("../..", import.meta.url)';
    writeFileSync(join(root, "host.ts"), `export const appRoot = (path?: string) => path === undefined ? ${call}\n  : path.length > 1 ? path : undefined;\n`);
    const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, join(process.cwd(), "config/vitest.analysis.config.ts"));
    const server = await createServer({
      root, configFile: false, logLevel: "silent", appType: "custom", cacheDir: join(root, "cache"),
      optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false, watch: null },
      plugins: loaded?.config.plugins,
    });
    try {
      const browser = await server.environments.client.transformRequest("/host.ts");
      const host = await server.environments.ssr.transformRequest("/host.ts");
      expect(browser?.code).toContain(call);
      expect(host?.code).toContain(call.replace("import.meta", "__vite_ssr_import_meta__"));
    } finally {
      await server.close();
    }
  });
});

describe("platform coverage collection", () => {
  const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  type Step = { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
  const steps = (job: string): Step[] => jobs[job].steps;
  const COVERAGE_EVENTS = "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";

  it("instruments only the permission suites and keeps every planned file", () => {
    const batches = [["src/a/x.test.ts", "src/permissions/__tests__/y.test.ts"], ["src/a/z.test.ts"]];
    expect(windowsTestCommands(batches, false).map(({ files }) => files)).toEqual(batches);
    expect(windowsTestCommands(batches, false).flatMap(({ args }) => args)).not.toContain("--coverage");
    const measured = windowsTestCommands(batches, true);
    expect(measured.flatMap(({ files }) => files).sort()).toEqual(batches.flat().sort());
    expect(measured.filter(({ args }) => args.includes("--coverage")).flatMap(({ files }) => files)).toEqual(["src/permissions/__tests__/y.test.ts"]);
  });

  it("uploads a report from every job that measures coverage", () => {
    for (const [job, name] of [
      ["vitest", "coverage-linux"],
      ["windows-permission-tests", `coverage-windows-${githubExpression("matrix.shard")}`],
      ["windows-tier-tests", `coverage-windows-tier-${githubExpression("matrix.shard")}`],
      ["macos-permission-tests", `coverage-macos-${githubExpression("matrix.shard")}`],
    ] as const) {
      const upload = steps(job).find((step) => step.with?.name === name);
      expect(upload?.uses, job).toMatch(/^actions\/upload-artifact@/u);
      expect(upload?.if, job).toContain(COVERAGE_EVENTS);
    }
    for (const job of ["windows-permission-tests", "windows-tier-tests"]) {
      expect(steps(job).find((step) => step.name === "Run Windows regressions")?.env?.AVE_PLATFORM_COVERAGE).toBe(githubExpression(`${COVERAGE_EVENTS} && '1' || ''`));
    }
  });

  it("applies the gates in the required aggregate after every platform succeeded", () => {
    const aggregate = steps("build-and-test");
    const gate = aggregate.findIndex((step) => step.run === 'node scripts/check-merged-coverage.mjs "$COVERAGE_REPORTS"');
    const download = aggregate.findIndex((step) => step.with?.pattern === "coverage-*");
    expect(aggregate[gate]?.if).toBe(COVERAGE_EVENTS);
    expect(aggregate[download]?.if).toBe(COVERAGE_EVENTS);
    expect(download).toBeLessThan(gate);
    expect(download).toBeGreaterThan(0);
    expect(aggregate[gate]).not.toHaveProperty("continue-on-error");
    expect(steps("vitest").find((step) => step.run === "bun run test:ci")?.env).toMatchObject({ AVE_DEFER_COVERAGE_GATE: "1" });
  });
});
