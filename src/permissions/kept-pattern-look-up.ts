import { lstatSync } from "node:fs";
import { posix } from "node:path";
import { expandReadDenyGlobLinuxSteps, finishInTurns, type GlobWalkListings } from "./linux-read-deny-glob.js";

/** A look-up that takes longer fails, and its caller says what follows. */
const LOOK_UP_MS = 10_000;

interface KeptLookUp { readonly folders: ReadonlyMap<string, string>; readonly paths: readonly string[] }
const keptLookUps = new Map<string, KeptLookUp>();
const MAX_KEPT_LOOK_UPS = 32;
/** A change so close to the look-up could carry the same time as the state it read. */
const SETTLED_NS = 50_000_000n;

/** The time of the last change of a folder's entries, which no program can set back. */
function folderStamp(path: string): { text: string; changed: bigint } | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info?.isDirectory() ? { text: `${info.dev}:${info.ino}:${info.ctimeNs}`, changed: info.ctimeNs } : undefined;
}

function* unchanged(kept: KeptLookUp, seenNow: FolderStamps): Generator<undefined, boolean, undefined> {
  let seen = 0;
  for (const [path, stamp] of kept.folders) {
    if (!seenNow.has(path)) seenNow.set(path, folderStamp(path)?.text);
    if (seenNow.get(path) !== stamp) return false;
    if (++seen % 256 === 0) yield;
  }
  return true;
}

/** What one start has read of its folders, so that its patterns look at each folder once. */
export type FolderStamps = Map<string, string | undefined>;

/** The paths a saved pattern names now. The result is kept as long as no folder it was read from has changed. */
export async function lookUpPattern(pattern: string, grants: readonly string[], signal: AbortSignal, seenNow: FolderStamps): Promise<readonly string[]> {
  // Everything at any depth is closed with the entries of the first folder. The lookup reads `[` as a class of characters; in a
  // saved rule it is part of a name.
  const literal = pattern.replace(/\/\*\*\/\*$/u, "/*").replaceAll("[", "[[]");
  const wildcard = pattern.search(/[*?]/u);
  const walkFromRoot = posix.dirname(`${pattern.slice(0, wildcard)}x`) === "/";
  const limit = AbortSignal.any([signal, AbortSignal.timeout(LOOK_UP_MS)]);
  const key = JSON.stringify([literal, grants]);
  const kept = keptLookUps.get(key);
  if (kept !== undefined && await finishInTurns(unchanged(kept, seenNow), limit)) return kept.paths;
  keptLookUps.delete(key);
  const started = BigInt(Date.now()) * 1_000_000n;
  const unlistable = new Set<string>();
  const listings: GlobWalkListings = new Map();
  const found = await finishInTurns(expandReadDenyGlobLinuxSteps(literal, grants, unlistable, { walkFromRoot, listings }), limit);
  // What could not be listed may hold a match: it is closed whole.
  const paths = [...new Set([...found, ...unlistable])];
  const folders = new Map<string, string>();
  for (const path of listings.keys()) {
    const stamp = folderStamp(path);
    if (stamp === undefined || stamp.changed > started - SETTLED_NS) return paths;
    folders.set(path, stamp.text);
  }
  if (folders.size > 0) {
    if (keptLookUps.size >= MAX_KEPT_LOOK_UPS) keptLookUps.delete(keptLookUps.keys().next().value ?? "");
    keptLookUps.set(key, { folders, paths });
  }
  return paths;
}
