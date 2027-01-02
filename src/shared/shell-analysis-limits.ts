/** What is left to spend on judging one command. Everything it contains, nested commands included, spends from the same amount. */
export interface AnalysisWork { left: number }
/**
 * The one bound on judging a command. A unit is about one character compared or written; the other costs are set against it by time.
 * It is about half a second of work on one pass; a plain install script of 1,000 lines stays within it.
 */
const ANALYSIS_WORK_LIMIT = 30_000_000;
/** Parsing one grammar word or value and comparing it with the protected places. */
export const RECORD_WORK = 3_000;
/** Setting up the reading of one nested command or PowerShell statement. */
export const NESTED_READING_WORK = 10_000;
/** The parser stops here: more records than the whole amount pays for. */
export const MAX_SHELL_ANALYSIS_TOKENS = ANALYSIS_WORK_LIMIT / RECORD_WORK;
export const newAnalysisWork = (): AnalysisWork => ({ left: ANALYSIS_WORK_LIMIT });
/** Whether the amount was enough. */
export function spendAnalysisWork(work: AnalysisWork, amount: number): boolean {
  work.left -= amount;
  return work.left >= 0;
}
