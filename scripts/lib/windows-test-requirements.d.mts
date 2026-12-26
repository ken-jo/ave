import type { CiSuitePlan } from "../verify-ci-shard-count.mjs";

export function windowsRequiredSuites(root: string, suites: readonly string[]): string[];
export function assertWindowsExclusionsPortable(root: string, suites: readonly string[], selection: readonly string[]): void;
export function windowsDefaultSelection(root: string, defaultSuites: readonly string[], eventName: string | undefined, plan: CiSuitePlan | null): readonly string[];
export function isNarrowedPlan(defaultSuites: readonly string[], suites: readonly string[], plan: CiSuitePlan | null): boolean;
export function windowsShardSuites(root: string, defaultSuites: readonly string[], eventName: string | undefined, plan: CiSuitePlan | null): readonly string[];
export function readWindowsCiPlan(root: string, collected: readonly string[], path?: string): CiSuitePlan | null;
