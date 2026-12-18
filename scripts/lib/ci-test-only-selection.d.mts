import type { GitRawDiffEntry } from "../hooks/pre-push-ref-updates.mjs";

export const EMPTY_TEST_ONLY_NOTICE: string;
export const TEST_ONLY_REASON: string;
export function includeUnicodeHeadChunks(files: readonly string[], inventory: readonly string[]): Set<string>;
export function testOnlyFilesForDiff(changes: readonly GitRawDiffEntry[]): string[] | null;
export function testOnlyLinuxTests(files: readonly string[], guards: readonly string[], inventory?: readonly string[]): string[];
export function testOnlyFilesFromPlan(plan: unknown, root?: string): string[] | null;
export function readTestOnlyFiles(planPath?: string): string[] | null;
export function intersectTestOnlyFiles(inventory: readonly string[], selection: readonly string[] | null): readonly string[];
export function testOnlyVitestArgs(args: readonly string[], selection: readonly string[] | null, tiers?: string): readonly string[] | null;
