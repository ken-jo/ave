import * as fs from "node:fs";
import { vi } from "vitest";
import { captureFixtureAncestorStats, lstatWithFixtureAncestorStats, type FixtureAncestorStats } from "./fixture-ancestor-stat-snapshot.js";

const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");

/** Isolate unrelated workers' temporary-directory churn, retaining real fixture evidence. */
export function stabilizeFixtureAncestorStats(root: string): FixtureAncestorStats {
  const ancestors = captureFixtureAncestorStats(root, nativeFs.lstatSync);
  vi.spyOn(fs, "lstatSync").mockImplementation(lstatWithFixtureAncestorStats(nativeFs.lstatSync, ancestors));
  return ancestors;
}
