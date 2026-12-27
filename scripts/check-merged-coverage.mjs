#!/usr/bin/env node
// Applies the coverage gates to the reports of every platform that ran the suite. Code that only one platform can
// run counts as covered when that platform ran it; the gates and their thresholds stay in check-test-coverage.mjs.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { runCoverageCli } from "./check-test-coverage.mjs";

/** Platforms whose reports must all be present: a missing one would read as uncovered code or hide a skipped upload. */
export const COVERAGE_PLATFORMS = ["linux", "windows", "macos"];
const REPORT = "coverage-final.json";

/** The report files under a folder of `coverage-<platform>-<shard>` artifacts, by platform. */
export function platformReports(directory) {
  const entries = readdirSync(directory, { recursive: true }).map((entry) => String(entry).replaceAll("\\", "/"));
  const artifacts = readdirSync(directory).sort();
  const reports = new Map(COVERAGE_PLATFORMS.map((platform) => [platform, []]));
  for (const artifact of artifacts) {
    const files = reports.get(/^coverage-([a-z]+)(?:-|$)/u.exec(artifact)?.[1]);
    if (!files) throw new Error(`coverage artifact names no known platform: ${artifact}`);
    const found = entries.filter((entry) => entry.startsWith(`${artifact}/`) && entry.endsWith(`/${REPORT}`)).sort();
    if (found.length === 0) throw new Error(`coverage artifact has no ${REPORT}: ${artifact}`);
    files.push(...found.map((entry) => join(directory, entry)));
  }
  for (const [platform, files] of reports) if (files.length === 0) throw new Error(`no ${platform} coverage report`);
  return reports;
}

/** Each platform checks the repository out elsewhere, so files are matched by their path from the repository. */
function repositoryPath(file) {
  const normalized = file.replaceAll("\\", "/");
  const start = normalized.indexOf("/src/");
  if (start < 0) throw new Error(`coverage report names a file outside src: ${file}`);
  return normalized.slice(start + 1);
}

const locations = ({ statementMap, fnMap, branchMap }) => ({ statementMap, fnMap, branchMap });

function addHits(target, source) {
  for (const [id, hits] of Object.entries(source.s)) target.s[id] += hits;
  for (const [id, hits] of Object.entries(source.f)) target.f[id] += hits;
  for (const [id, arms] of Object.entries(source.b)) arms.forEach((hits, arm) => { target.b[id][arm] += hits; });
}

/** Adds one report's hit counts to the merged files. Counts only add up when every platform measured the same source. */
export function mergeCoverageReport(merged, report, root) {
  for (const [name, entry] of Object.entries(report)) {
    const file = repositoryPath(name);
    const known = merged.get(file);
    if (!known) {
      if (!existsSync(join(root, file))) throw new Error(`coverage report names a file missing from this checkout: ${file}`);
      merged.set(file, structuredClone(entry));
    } else {
      if (!isDeepStrictEqual(locations(known), locations(entry))) throw new Error(`platforms measured different sources for ${file}`);
      addHits(known, entry);
    }
  }
  return merged;
}

const metric = (hits) => {
  const covered = hits.filter((count) => count > 0).length;
  return { total: hits.length, covered, skipped: 0, pct: hits.length === 0 ? 100 : Number(((covered / hits.length) * 100).toFixed(2)) };
};

function fileMetrics({ statementMap, s, f, b }) {
  // A line counts as covered when any statement that starts on it ran.
  const lines = new Map();
  for (const [id, { start }] of Object.entries(statementMap)) lines.set(start.line, Math.max(lines.get(start.line) ?? 0, s[id]));
  return { lines: metric([...lines.values()]), statements: metric(Object.values(s)), functions: metric(Object.values(f)), branches: metric(Object.values(b).flat()) };
}

/** The coverage-summary.json shape the gates read, with repository paths. */
export function coverageSummary(merged) {
  const files = Object.fromEntries([...merged].map(([file, entry]) => [file, fileMetrics(entry)]));
  const total = Object.fromEntries(["lines", "statements", "functions", "branches"].map((name) => {
    const sum = (field) => Object.values(files).reduce((count, metrics) => count + metrics[name][field], 0);
    const [all, covered] = [sum("total"), sum("covered")];
    return [name, { total: all, covered, skipped: 0, pct: all === 0 ? 100 : Number(((covered / all) * 100).toFixed(2)) }];
  }));
  return { total, ...files };
}

export function checkMergedCoverage(directory, { root = process.cwd(), ...output } = {}) {
  const merged = new Map();
  for (const file of [...platformReports(resolve(directory)).values()].flat()) {
    mergeCoverageReport(merged, JSON.parse(readFileSync(file, "utf8")), root);
  }
  const scratch = mkdtempSync(join(tmpdir(), "ave-merged-coverage-"));
  try {
    const summary = join(scratch, "coverage-summary.json");
    writeFileSync(summary, JSON.stringify(coverageSummary(merged)));
    return runCoverageCli([summary], { cwd: root, ...output });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error("usage: check-merged-coverage.mjs <folder of platform coverage artifacts>");
  process.exitCode = checkMergedCoverage(process.argv[2]);
}
