export type CoverageMetricName = "lines" | "statements" | "functions" | "branches";
export type CoverageMetrics = Record<CoverageMetricName, { total: number; covered: number; skipped: number; pct: number }>;
export interface CoverageGate {
  name: string;
  source?: "total";
  prefix?: string;
  thresholds: Record<CoverageMetricName, number>;
}
export interface CoverageGateSummary { name: string; fileCount: number; metrics: CoverageMetrics; thresholds: CoverageGate["thresholds"] }
export const COVERAGE_GATES: readonly CoverageGate[];
export function evaluateCoverageSummary(summary: Record<string, CoverageMetrics>, options?: { cwd?: string; gates?: readonly CoverageGate[] }): {
  passed: boolean;
  failures: string[];
  gateSummaries: CoverageGateSummary[];
};
export function topUncoveredFiles(summary: Record<string, CoverageMetrics>, options?: { cwd?: string; limit?: number }): { file: string; uncoveredLines: number; linePct: number }[];
export function runCoverageCli(args?: string[], options?: { cwd?: string; stdout?: (line: string) => void; stderr?: (line: string) => void }): number;
