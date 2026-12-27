import type { CoverageMetrics } from "./check-test-coverage.mjs";

export type CoveragePlatform = "linux" | "windows" | "macos";
export interface CoverageFileEntry {
  path: string;
  statementMap: Record<string, { start: { line: number; column: number }; end: { line: number; column: number } }>;
  fnMap: Record<string, unknown>;
  branchMap: Record<string, unknown>;
  s: Record<string, number>;
  f: Record<string, number>;
  b: Record<string, number[]>;
}
export type CoverageReport = Record<string, CoverageFileEntry>;
export const COVERAGE_PLATFORMS: readonly CoveragePlatform[];
export function platformReports(directory: string): Map<CoveragePlatform, string[]>;
export function mergeCoverageReport(merged: Map<string, CoverageFileEntry>, report: CoverageReport, root: string): Map<string, CoverageFileEntry>;
export function coverageSummary(merged: ReadonlyMap<string, CoverageFileEntry>): Record<string, CoverageMetrics>;
export function checkMergedCoverage(directory: string, options?: { root?: string; stdout?: (line: string) => void; stderr?: (line: string) => void }): number;
