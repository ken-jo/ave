#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const keepCoverage = process.env.AVE_KEEP_COVERAGE_REPORTS === "1";
const reportsDir =
  process.env.AVE_COVERAGE_REPORTS_DIR ??
  mkdtempSync(join(tmpdir(), "ave-vitest-coverage-"));
const ownsReportsDir = !process.env.AVE_COVERAGE_REPORTS_DIR;
const discardsReports = ownsReportsDir && !keepCoverage;
// CI adds the reports of the other platforms before it applies the gates (scripts/check-merged-coverage.mjs).
const defersGate = process.env.AVE_DEFER_COVERAGE_GATE === "1";
if (defersGate && ownsReportsDir) throw new Error("AVE_DEFER_COVERAGE_GATE needs AVE_COVERAGE_REPORTS_DIR to keep the report");
const bunCommand = process.platform === "win32" ? "bun.exe" : "bun";

try {
  const prepare = spawnSync(bunCommand, ["run", "test:prepare"], {
    stdio: "inherit",
  });
  if (prepare.status !== 0) {
    process.exitCode = prepare.status ?? 1;
  } else {
    const coverage = spawnSync(
      process.execPath,
      [
        join("scripts", "run-vitest-under-electron.mjs"),
        "run",
        "--coverage",
        "--silent",
        `--coverage.reportsDirectory=${reportsDir}`,
        // Skip disposable HTML coverage output; caller-owned report directories keep the configured reporters.
        ...(defersGate ? ["--coverage.reporter=json", "--coverage.reporter=text-summary"] : []),
        ...(discardsReports ? ["--coverage.reporter=json-summary", "--coverage.reporter=text-summary"] : []),
      ],
      { stdio: "inherit" },
    );
    if (coverage.status !== 0) {
      process.exitCode = coverage.status ?? 1;
    } else if (defersGate) {
      console.log("coverage gates: left to scripts/check-merged-coverage.mjs");
    } else {
      const summary = join(reportsDir, "coverage-summary.json");
      const gate = spawnSync(
        process.execPath,
        ["scripts/check-test-coverage.mjs", summary],
        { stdio: "inherit" },
      );
      process.exitCode = gate.status ?? 1;
    }
  }
} finally {
  if (discardsReports) {
    rmSync(reportsDir, { recursive: true, force: true });
  }
}
