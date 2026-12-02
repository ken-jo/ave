import type { BigIntStats, lstatSync } from "node:fs";
import { dirname } from "node:path";

export const FIXTURE_ANCESTOR_STATS_KEY = "ave.test.fixture-ancestor-stats";

export type FixtureAncestorStats = ReadonlyMap<string, Pick<BigIntStats, "size" | "nlink" | "mtimeNs" | "ctimeNs">>;

export function captureFixtureAncestorStats(root: string, readStat: typeof lstatSync): FixtureAncestorStats {
  const ancestors = new Map();
  for (let path = dirname(root); ; path = dirname(path)) {
    const { size, nlink, mtimeNs, ctimeNs } = readStat(path, { bigint: true });
    ancestors.set(path, { size, nlink, mtimeNs, ctimeNs });
    if (dirname(path) === path) return ancestors;
  }
}

export function lstatWithFixtureAncestorStats(readStat: typeof lstatSync, ancestors: FixtureAncestorStats): typeof lstatSync {
  return ((path, options) => {
    const stat = readStat(path, options);
    const baseline = typeof path === "string" ? ancestors.get(path) : undefined;
    if (options?.bigint === true && stat !== undefined && baseline !== undefined) {
      // Only shared ancestors outside the owned fixture are stabilized. Current
      // identity, type, ownership and permissions still come from the filesystem.
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, baseline);
    }
    return stat;
  }) as typeof lstatSync;
}
