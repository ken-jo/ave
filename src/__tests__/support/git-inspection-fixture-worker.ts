import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { getEnvironmentData } from "node:worker_threads";
import { FIXTURE_ANCESTOR_STATS_KEY, lstatWithFixtureAncestorStats, type FixtureAncestorStats } from "./fixture-ancestor-stat-snapshot.js";

// Use the same shared ancestor snapshot as the caller before the real worker imports lstatSync.
const ancestors = getEnvironmentData(FIXTURE_ANCESTOR_STATS_KEY) as FixtureAncestorStats;
fs.lstatSync = lstatWithFixtureAncestorStats(fs.lstatSync, ancestors);
syncBuiltinESMExports();
await import(new URL("./git-repository-inspection-worker.mjs", import.meta.url).href);
