#!/usr/bin/env node
// Plan test selection once; shards consume that exact file list.
// Pull requests use affected tests; untrusted selections and every other event run the full suite.

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { matchesSchedulingPlan, schedulingPlan } from "./lib/ci-scheduling.mjs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseGitRawDiff } from "./hooks/pre-push-ref-updates.mjs";
import { isCanonicalGitPath } from "./hooks/pre-push-markdown-policy.mjs";
import {
  getRelatedCoverageFullReason,
  isCollectedVitestFile,
  isPlaywrightSpec,
  isTestHelperModule,
  isTestOnlyDiff,
  isTestSupportFile,
  selectFastSourceChecks,
  selectMessageCatalogChecks,
  selectTriggeredLockSuites,
} from "./hooks/pre-push-source-policy.mjs";
import { expandMustRunTests, MUST_RUN_TESTS_PATH } from "./lib/ci-must-run-tests.mjs";
import { includeUnicodeHeadChunks, TEST_ONLY_REASON, testOnlyFilesForDiff, testOnlyLinuxTests } from "./lib/ci-test-only-selection.mjs";
import { ciShardCount, readPlanFile, runsCoverage } from "./verify-ci-shard-count.mjs";

export { expandMustRunTests, MUST_RUN_TESTS_PATH, readPlanFile, testOnlyFilesForDiff };

// A change that reaches more tests than this uses the full suite on non-integration bases.
export const AFFECTED_TEST_LIMIT = 600;

// Computed imports escape the module graph and require full checks on non-integration bases.
const COMPUTED_IMPORT = /\bimport\.meta\.glob\b|\brequire\.context\b|\b(?:import|require)\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*(?!["'\s)/]|`[^`$]*`)/u;

export function loadsComputedImport(text) {
  return COMPUTED_IMPORT.test(text);
}

const REPO_PATH_LITERAL = /["'`]((?:src|test|scripts|config|resources|docs)\/[^"'`\s$]*)["'`]/gu;
const RELATIVE_PATH_LITERAL = /["'`](\.{1,2}\/[^"'`\s$]+)["'`]/gu;
// Retain fixture-directory readers when split path joins hide the complete changed path.
const FIXTURE_DIRECTORY_LITERAL = /["'`](?:[^"'`$\r\n]*\/)?fixtures(?:\/[^"'`$\r\n]*)?["'`]/u;
// A root-level directory join names every path below that directory.
const ROOTED_DIRECTORY_LITERAL = /\b(?:resolve|join)\(\s*[\w.]*(?:root|ROOT|Root|REPO|cwd\(\)|__dirname|dirname)[^)]*?["'`](src|test|scripts|config|resources|docs)\/?["'`]/gu;
// So does a bare directory passed to a walker or listed beside another one: walk("test"), ["src", "test"].
const WALKED_DIRECTORY_LITERAL = /\b\w*(?:walk|readdir|glob|files)\w*\(\s*["'`](src|test|scripts|config|resources|docs)\/?["'`]/giu;
const STRING_LIST = /\[(?:\s*["'`][^"'`\s$]+["'`]\s*,?)+\s*\]/gu;
const DIRECTORY_ITEM = /["'`](src|test|scripts|config|resources|docs)\/?["'`]/gu;
// Going up from the test's own directory reaches a tree too: join(__dirname, "..", "..").
const PARENT_DIRECTORY_JOIN = /(?:\b__dirname|\bimport\.meta\.dirname|\bimport\.meta\.url\s*\)\s*\))((?:\s*,\s*["'`]\.\.["'`])+(?:\s*,\s*["'`][^"'`\s$]+["'`])*)/gu;
const MODULE_EXTENSION = /\.(?:tsx?|mts|cts|mjs|cjs|jsx?)$/u;

// Literal file reads and tree scans reach inputs outside the import graph.
export function namedRepositoryPaths(testPath, text) {
  const paths = new Set();
  for (const [, literal] of text.matchAll(REPO_PATH_LITERAL)) paths.add(literal);
  for (const [, directory] of text.matchAll(ROOTED_DIRECTORY_LITERAL)) paths.add(`${directory}/`);
  for (const [, directory] of text.matchAll(WALKED_DIRECTORY_LITERAL)) paths.add(`${directory}/`);
  for (const [list] of text.matchAll(STRING_LIST)) {
    const directories = [...list.matchAll(DIRECTORY_ITEM)];
    if (directories.length > 1) for (const [, directory] of directories) paths.add(`${directory}/`);
  }
  for (const [, segments] of text.matchAll(PARENT_DIRECTORY_JOIN)) {
    paths.add(posix.join(posix.dirname(testPath), ...[...segments.matchAll(/[^"'`\s,]+/gu)].map(([segment]) => segment)));
  }
  for (const [, literal] of text.matchAll(RELATIVE_PATH_LITERAL)) {
    paths.add(posix.normalize(posix.join(posix.dirname(testPath), literal)));
  }
  return [...paths];
}

export function namesChangedPath(named, changedPath) {
  if (named === changedPath) return true;
  if (named.replace(MODULE_EXTENSION, "") === changedPath.replace(MODULE_EXTENSION, "")) return true;
  const directory = named.endsWith("/") ? named : `${named}/`;
  return changedPath.startsWith(directory);
}

// Tests executing repository code in children or bundles belong in the must-run set.
const OUT_OF_PROCESS_CODE = /["'`]--import["'`]\s*,\s*["'`]tsx["'`]|--import[= ]tsx\b|\btsx\/(?:esm|cjs)\b|require\.resolve\(\s*["'`]tsx["'`]|\bentryPoints\s*:/u;

export function runsRepoCodeOutOfProcess(text) {
  return OUT_OF_PROCESS_CODE.test(text);
}

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual)\s*(?:<[^>]*>)?\(\s*)["'](\.{1,2}\/[^"']+)["']/gu;
const HELPER_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx", ".json"];

// Follow helper imports too: they can bundle or spawn code absent from the test body.
export function testRunsRepoCodeOutOfProcess(testPath, readText) {
  const seen = new Set();
  const pending = [testPath];
  while (pending.length > 0) {
    const path = pending.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readText(path);
    if (typeof text !== "string") continue;
    if (runsRepoCodeOutOfProcess(text)) return true;
    for (const [, specifier] of text.matchAll(RELATIVE_IMPORT)) {
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (!target.includes("/__tests__/") || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(target)) continue;
      const base = target.replace(/\.[cm]?js$/u, "");
      for (const extension of HELPER_EXTENSIONS) {
        const candidate = `${extension === "" ? target : base}${extension}`;
        if (typeof readText(candidate) === "string") {
          pending.push(candidate);
          break;
        }
      }
    }
  }
  return false;
}

// Reject malformed shard values so the aggregate cannot misreport coverage.
export function parseCiShard(value) {
  if (value === undefined || value === "") return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  if (!match || Number(match[1]) > Number(match[2])) {
    throw new Error(`AVE_CI_SHARD must be <index>/<count> with 1 <= index <= count, got ${JSON.stringify(value)}`);
  }
  return Number(match[2]) === 1 ? null : `${match[1]}/${match[2]}`;
}

function full(reason) {
  return { mode: "full", reason, tests: [] };
}

function traceableInputs(changes, trackedTests) {
  const testFiles = new Set();
  const relatedFiles = new Set();
  for (const change of changes) {
    const single = selectFastSourceChecks([change]);
    for (const test of single.testFiles) testFiles.add(test);
    for (const source of single.relatedFiles) relatedFiles.add(source);
    const { path, status } = change;
    if (status === "D" || !isCanonicalGitPath(path)) continue;
    if (trackedTests.includes(path)) testFiles.add(path);
    else if (MODULE_EXTENSION.test(path)) relatedFiles.add(path);
  }
  return { testFiles: [...testFiles].sort(), relatedFiles: [...relatedFiles].sort() };
}

// Follow helper readers and match paths before opening them to retain deleted or renamed targets.
function testReaches(test, readText, matches) {
  const seen = new Set();
  const pending = [test];
  while (pending.length > 0) {
    const path = pending.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readText(path);
    if (typeof text !== "string") continue;
    const named = namedRepositoryPaths(path, text);
    if (matches(text, named)) return true;
    for (const name of named) {
      const base = name.replace(MODULE_EXTENSION, "");
      for (const candidate of [name, ...HELPER_EXTENSIONS.flatMap((ext) => [`${base}${ext}`, `${base}/index${ext}`])]) {
        if (isTestSupportFile(candidate) && typeof readText(candidate) === "string") {
          pending.push(candidate);
        }
      }
    }
  }
  return false;
}

function testNamesChangedPath(test, changedPaths, readText) {
  const fixtureChanged = changedPaths.some((path) => path.includes("/fixtures/"));
  return testReaches(test, readText, (text, named) => (fixtureChanged && FIXTURE_DIRECTORY_LITERAL.test(text)) ||
    changedPaths.some((changed) => named.some((name) => namesChangedPath(name, changed))));
}

/**
 * Benchmarks run by hand. Nothing outside the directory imports them except the suites that name it, so a pull request
 * runs those suites for a benchmark instead of the full suite. test/scripts/run-ci-suite.test.ts fails on any other importer.
 */
export const BENCHMARK_DIRECTORY = "scripts/perf/";

const isBenchmarkEdit = ({ path, status, oldMode, newMode }) => path.startsWith(BENCHMARK_DIRECTORY) && isCanonicalGitPath(path) &&
  newMode === "100644" && (status === "A" || (status === "M" && oldMode === newMode));

// The benchmarks import each other, so a suite that names any of them runs for all of them.
export function testNamesBenchmarks(test, readText) {
  return testReaches(test, readText, (text, named) => text.includes(BENCHMARK_DIRECTORY.slice(0, -1)) ||
    named.some((name) => namesChangedPath(name, BENCHMARK_DIRECTORY)));
}

// Related-test discovery returns null on failure, not an empty successful result.
// Integration bases retain the best traced selection when coverage is uncertain.
export function selectCiTests({ changes: allChanges, trackedTests, mustRunTests, readText, discoverRelated, selectCatalog, baseRef }) {
  const changes = allChanges.filter((change) => !isBenchmarkEdit(change));
  const benchmarks = allChanges.length - changes.length;
  const integrationBase = typeof baseRef === "string" && baseRef.startsWith("integration/");
  const testOnly = isTestOnlyDiff(changes);
  const scoped = integrationBase || testOnly;
  const fullReasons = [];
  let fast = changes.length === 0 && benchmarks > 0
    ? { eligible: true, testFiles: [], relatedFiles: [], messageCatalogEntries: [] }
    : selectFastSourceChecks(changes);
  if (!fast.eligible) {
    if (!scoped) return full(fast.reason);
    if (!testOnly) fullReasons.push(fast.reason);
  }
  // Helpers reach tests outside import and literal-reader graphs, so their changes are not test-only.
  const helper = changes.find(({ path }) => isTestHelperModule(path));
  if (helper) {
    const reason = `${helper.path} is a test helper or setup module, which runs the full suite`;
    if (!integrationBase) return full(reason);
    fullReasons.push(`${reason} at the category merge`);
  }
  if (scoped) fast = { ...fast, ...traceableInputs(changes, trackedTests) };
  if (fast.messageCatalogEntries.length > 0) {
    const catalog = selectCatalog?.(fast.messageCatalogEntries);
    const reason = catalog?.reason ?? (!catalog ? `${fast.messageCatalogEntries[0].path} is message catalog data` : null);
    if (reason) {
      if (!integrationBase) return full(reason);
      fullReasons.push(reason);
    } else {
      const catalogPaths = new Set(fast.messageCatalogEntries.map(({ path }) => path));
      fast = { ...fast,
        testFiles: [...new Set([...fast.testFiles, ...catalog.testFiles])],
        relatedFiles: [...new Set([...fast.relatedFiles.filter((path) => !catalogPaths.has(path)), ...catalog.consumerModules])],
      };
    }
  }
  for (const path of fast.relatedFiles) {
    const text = readText(path);
    const reason = typeof text !== "string" ? `${path} could not be read`
      : loadsComputedImport(text) ? `${path} loads code through a computed import` : null;
    if (reason) {
      if (testOnly) throw new Error(`test-only selection cannot trace ${path}: ${reason}`);
      if (!scoped) return full(reason);
      fullReasons.push(reason);
    }
  }

  const mayLackImporters = (path) => testOnly || isPlaywrightSpec(path);
  let related = [];
  if (fast.relatedFiles.length > 0) {
    const coverage = discoverRelated(fast.relatedFiles);
    const reason = coverage === null ? "related test discovery failed"
      // Unused helpers and Playwright specs may have no importers; report records and returned paths must still validate.
      : getRelatedCoverageFullReason(fast.relatedFiles.filter((path) => !mayLackImporters(path)), coverage,
        fast.relatedFiles.filter(mayLackImporters));
    if (reason) {
      if (testOnly) throw new Error(`test-only selection cannot resolve importers: ${reason}`);
      if (!scoped) return full(reason);
      fullReasons.push(reason);
    }
    related = Array.isArray(coverage) ? coverage.flatMap((record) => Array.isArray(record?.tests) ? record.tests : []) : [];
  }

  const changedPaths = changes.map(({ path }) => path);
  const spec = changedPaths.some(isPlaywrightSpec);
  const textReaders = [];
  for (const test of trackedTests) {
    const text = readText(test);
    if (typeof text !== "string") {
      const reason = `${test} could not be read`;
      if (testOnly) throw new Error(`test-only selection cannot trace readers: ${reason}`);
      if (!scoped) return full(reason);
      fullReasons.push(reason);
      continue;
    }
    const namesChange = testOnly || helper || spec
      ? testNamesChangedPath(test, changedPaths, readText)
      : changedPaths.some((changed) => namedRepositoryPaths(test, text).some((path) => namesChangedPath(path, changed)));
    if (namesChange || (benchmarks > 0 && testNamesBenchmarks(test, readText))) textReaders.push(test);
  }

  const traced = new Set([...fast.testFiles, ...related, ...textReaders]);
  // Suites that scan a whole top-level directory run for every change there, so they say nothing about how far this one reaches.
  const scansChangedRoot = (test) => namedRepositoryPaths(test, readText(test) ?? "")
    .some((name) => /^[^/]+\/?$/u.test(name) && changedPaths.some((path) => namesChangedPath(name, path)));
  const reached = new Set([...fast.testFiles, ...related, ...textReaders.filter((test) => !scansChangedRoot(test))]);
  if (reached.size > AFFECTED_TEST_LIMIT) {
    const reason = `${reached.size} changed and related test files exceed ${AFFECTED_TEST_LIMIT}`;
    if (!scoped) return full(reason);
    fullReasons.push(reason);
  }

  const lockSuites = selectTriggeredLockSuites(changes.map(({ path }) => path)).flatMap(({ suite }) => {
    const matches = trackedTests.filter((test) => test === suite || test.startsWith(`${suite}/`));
    if (matches.length === 0) throw new Error(`lock suite ${suite} selects no collected test file`);
    return matches;
  });

  let tests = [...new Set([...traced, ...lockSuites, ...mustRunTests])].sort();
  const missing = tests.filter((test) => !trackedTests.includes(test));
  if (missing.length > 0) {
    if (testOnly) throw new Error(`test-only selection names an uncollected test: ${missing[0]}`);
    if (!scoped) return full(`${missing[0]} is not a collected test file of this tree`);
    fullReasons.push(...missing.map((test) => `${test} dropped: not a collected test file of this tree`));
    tests = tests.filter((test) => trackedTests.includes(test));
  }
  if (scoped && (mustRunTests.length === 0 || mustRunTests.some((test) => !tests.includes(test)))) {
    throw new Error(`${testOnly ? "test-only diff" : "integration base"} requires a nonempty collected must-run set`);
  }
  tests = [...includeUnicodeHeadChunks(tests, trackedTests)].sort();
  const warnings = [...new Set(fullReasons)].map((reason) => `${reason}; `).join("");
  const selectionRule = testOnly ? "test-only diff: affected tests on every base; " : integrationBase
    ? "integration base: traced selection, strict fallback at the main boundary; " : "";
  return {
    mode: "affected",
    reason:
      warnings + selectionRule +
      `${fast.relatedFiles.length} changed module(s) reach ${related.length === 0 ? 0 : new Set(related).size} test file(s); ` +
      `${fast.testFiles.length} changed test file(s); ${textReaders.length} test file(s) name a changed path; ` +
      `${lockSuites.length} lock suite file(s); ` +
      `${mustRunTests.length} must-run file(s)`,
    tests,
    traced: fullReasons.length === 0,
  };
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

function trackedVitestFiles() {
  return git(["ls-files", "-z", "--", "src", "test"]).split("\0").filter((path) => path && isCollectedVitestFile(path)).sort();
}

function pullRequestChanges() {
  const parents = git(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").slice(1);
  if (parents.length !== 2) return { reason: `HEAD has ${parents.length} parent(s), not a pull request merge commit` };
  const entries = parseGitRawDiff(git(["diff", "--find-renames", "--find-copies-harder", "-l0", "--raw", "-z", parents[0], "HEAD", "--"]));
  return entries === null ? { reason: "the merge commit's diff could not be parsed" } : { entries, base: parents[0] };
}

function discoverRelatedTests(paths) {
  const result = spawnSync(process.execPath, [join("scripts", "hooks", "pre-push-related-tests.mjs"), ...paths], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

// Category refs are reported separately; they use the same trusted affected selection as other PRs.
export function isCategoryMergeToMain(headRef, baseRef) {
  return baseRef === "main" && typeof headRef === "string" && headRef.startsWith("integration/");
}

export function planCiSuite(eventName, { headRef, baseRef } = {}) {
  if (typeof eventName !== "string" || eventName.length === 0) {
    throw new Error("GITHUB_EVENT_NAME is unset: the CI suite needs the triggering event");
  }
  if (eventName !== "pull_request") return full(`${eventName} runs the full suite`);
  if (typeof headRef !== "string" || headRef.length === 0 || typeof baseRef !== "string" || baseRef.length === 0) {
    throw new Error("GITHUB_HEAD_REF and GITHUB_BASE_REF must be set for a pull_request run");
  }
  let changes;
  try {
    changes = pullRequestChanges();
  } catch (error) {
    changes = { reason: error instanceof Error ? error.message : String(error) };
  }
  if (changes.reason) {
    return full(changes.reason);
  }
  const changedPaths = [...new Set(changes.entries.map(({ path }) => path))];
  if (changes.entries.some(({ status }) => /^[RC]/u.test(status))) {
    return { ...full("the pull request renames or copies files"), changedPaths };
  }
  const testOnlyFiles = testOnlyFilesForDiff(changes.entries);
  const trackedTests = trackedVitestFiles();
  const mustRunDocument = JSON.parse(readFileSync(MUST_RUN_TESTS_PATH, "utf8"));
  if (testOnlyFiles !== null) {
    const guards = expandMustRunTests(mustRunDocument, trackedTests, []);
    return {
      mode: "affected",
      reason: TEST_ONLY_REASON,
      tests: testOnlyLinuxTests(testOnlyFiles, guards, trackedTests),
      testOnlyFiles,
      testOnlyChanges: changes.entries,
    };
  }
  const mustRunTests = expandMustRunTests(mustRunDocument, trackedTests, changes.entries.map(({ path }) => path));
  const scheduling = schedulingPlan({
    baseRef, changes: changes.entries, trackedTests, mustRunTests,
    readConfig: path => [git(["show", `${changes.base}:${path}`]), git(["show", `HEAD:${path}`])],
  });
  if (scheduling) return scheduling;
  const textCache = new Map();
  const { traced, ...plan } = selectCiTests({
    changes: changes.entries,
    baseRef,
    trackedTests,
    mustRunTests,
    readText: (path) => {
      if (textCache.has(path)) return textCache.get(path);
      let text = null;
      try {
        text = readFileSync(path, "utf8");
      } catch { /* Deleted helpers have no current source to read. */ }
      textCache.set(path, text);
      return text;
    },
    discoverRelated: discoverRelatedTests,
    selectCatalog: (entries) => selectMessageCatalogChecks(entries.map((entry) => ({ ...entry, baseSha: changes.base, localSha: "HEAD" })), {
      allowKeyChanges: true,
      includeUnresolvedConsumers: true,
      trackedFiles: git(["ls-files", "-z", "--", "src", "test"]).split("\0").filter(Boolean),
      readTrackedFile: (path) => {
        try { return readFileSync(path, "utf8"); } catch { return null; }
      },
      readBlob: (sha, path) => {
        try { return git(["show", `${sha}:${path}`]); } catch { return null; }
      },
    }),
  });
  const rule = isCategoryMergeToMain(headRef, baseRef)
    ? (isTestOnlyDiff(changes.entries) ? "test-only category merge" : "category merge: affected checks") : `pull request into ${baseRef}`;
  return { ...plan, reason: `${rule}; ${plan.reason}`, ...(traced && { tracedEvent: eventName }), changedPaths };
}

const RENDERER_DIRECTORIES = ["src/ui/renderer/", "src/components/", "src/i18n/messages/"];

/** Whether every path is renderer code or message text, which no native test runs. */
export function isRendererOnly(paths) {
  return paths.length > 0 && paths.every((path) => path !== "src/ui/renderer/types.ts" && RENDERER_DIRECTORIES.some((prefix) => path.startsWith(prefix)));
}

// Only proven renderer-only or CI scheduling changes can omit native regressions on main PRs.
export function platformChecksRequired(eventName, plan, changes, baseRef) {
  if (eventName !== "pull_request" || !Array.isArray(changes) || changes.some(({ status }) => /^[RC]/u.test(status))) return true;
  // A selected suite may require a platform job outside the integration shortcut.
  if (baseRef?.startsWith("integration/")) return plan.testOnlyFiles !== undefined;
  const paths = changes.map(({ path }) => path);
  return !isRendererOnly(paths) && !matchesSchedulingPlan(plan, paths, baseRef);
}

function describeRun(plan, coverage) {
  if (plan.mode === "affected") return `${plan.tests.length} affected test files`;
  return coverage ? "full suite with coverage gate" : "full suite";
}

function writeSummary(plan, coverage) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [`### Vitest: ${describeRun(plan, coverage)}`, "", plan.reason];
  if (!coverage) lines.push("", "Coverage thresholds are enforced on the nightly and manually dispatched runs.");
  appendFileSync(summaryPath, `${lines.join("\n")}\n`);
}

export function ciSuiteArguments(plan, coverage, shard = null) {
  if (coverage && shard !== null) throw new Error("a coverage run cannot be sharded: its thresholds describe the whole suite");
  if (coverage) return [join("scripts", "run-test-coverage-gate.mjs")];
  if (plan.mode === "affected" && plan.tests.length === 0) throw new Error("affected CI selection must not be empty");
  const tests = plan.mode === "full" ? [] : plan.tests.map((test) => `./${test}`);
  const split = shard === null ? [] : [`--shard=${shard}`];
  return [join("scripts", "run-vitest-under-electron.mjs"), "run", "--silent=true", ...split, ...tests];
}

function runPlan(plan, coverage, shard) {
  // This plan already includes the unconditional guards, alongside the changed suites.
  return spawnSync(process.execPath, ciSuiteArguments(plan, coverage, shard), {
    stdio: "inherit",
    env: { ...process.env, AVE_CI_TEST_ONLY_PLAN: "", AVE_CI_WEIGHTED_SHARDS: shard && process.platform === "linux" ? "1" : "" },
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    // Write the plan once; shards read it without replanning.
    const writePlanAt = process.argv[2] === "--write-plan" ? process.argv[3] : undefined;
    if (process.argv[2] === "--write-plan" && !writePlanAt) throw new Error("--write-plan needs a file path");
    const planFile = process.env.AVE_CI_PLAN_FILE;
    const plan = planFile && !writePlanAt
      ? readPlanFile(readFileSync(planFile, "utf8"), process.cwd())
      : planCiSuite(process.env.GITHUB_EVENT_NAME, {
        headRef: process.env.GITHUB_HEAD_REF,
        baseRef: process.env.GITHUB_BASE_REF,
      });
    const eventName = process.env.GITHUB_EVENT_NAME;
    const coverage = runsCoverage(eventName, plan);
    if (writePlanAt) {
      writeFileSync(writePlanAt, `${JSON.stringify(plan)}\n`, "utf8");
      let changes;
      try { if (eventName === "pull_request") changes = pullRequestChanges().entries; } catch { /* Unknown impact retains platforms. */ }
      const platforms = platformChecksRequired(eventName, plan, changes, process.env.GITHUB_BASE_REF);
      const shardCount = ciShardCount(plan, coverage, platforms);
      const shards = Array.from({ length: shardCount }, (_, index) => index + 1);
      console.log(`[ci-suite] planned ${describeRun(plan, coverage)} in ${shardCount} shard(s): ${plan.reason}`);
      writeSummary(plan, coverage);
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(shards)}\nshard_count=${shardCount}\nplatform_checks=${platforms}\n`);
        if (plan.testOnlyFiles !== undefined) appendFileSync(process.env.GITHUB_OUTPUT, "test_only=true\n");
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\nNative platform checks: ${platforms ? "required" : "not selected (renderer-only diff)"}.\n`);
      }
      process.exit(0);
    }
    const shard = parseCiShard(process.env.AVE_CI_SHARD);
    console.log(`[ci-suite] ${describeRun(plan, coverage)}${shard ? `, shard ${shard}` : ""}: ${plan.reason}`);
    if (!planFile) writeSummary(plan, coverage);
    if (process.env.AVE_CI_TEST_ONLY_PLAN && plan.testOnlyFiles === undefined) {
      throw new Error("The test-only CI plan has no selection");
    }
    const result = runPlan(plan, coverage, shard);
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(`[ci-suite] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
