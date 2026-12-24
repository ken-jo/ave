export const WINDOWS_TEST_SHARDS: readonly [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28];
export const WINDOWS_BATCH_FILE_BUDGET: number;
export const WINDOWS_TEST_WORKERS: 2;
export const WINDOWS_TIER_TEST_SHARDS: readonly [1, 2];
export type WindowsPlanTier = "native";
export interface WindowsPlanShard { id: number; files: string[]; batches: string[][]; weightMs: number; elapsedMs: number }
export interface WindowsTestPlan {
  suites: number;
  shards: WindowsPlanShard[];
  tiers: WindowsPlanTier[];
  tierShards: WindowsPlanShard[];
}
export function defaultWindowsSuites(collected: readonly string[]): string[];
export function tierWindowsSuites(collected: readonly string[], tiers: readonly WindowsPlanTier[]): string[];
export function windowsPlanTiers(value: string | undefined): WindowsPlanTier[];
export function assertWindowsPlan(plan: unknown, collected: readonly string[], expectedTiers: readonly WindowsPlanTier[], defaultSuites?: readonly string[], testOnly?: boolean): asserts plan is WindowsTestPlan;
export function windowsShardFiles(plan: unknown, shard: number, root: string, expectedTiers: readonly WindowsPlanTier[], tier?: "default" | "tiers", eventName?: string, ciPlanPath?: string): string[];
export function windowsTestCommands(batches: readonly (readonly string[])[], coverage: boolean): { files: string[]; args: string[]; report?: string }[];
