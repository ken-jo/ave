import { lstatSync } from "node:fs";
import { posix } from "node:path";
import { expandReadDenyGlobLinuxSteps, finishInTurns, type GlobWalkListings } from "./linux-read-deny-glob.js";

/** A look-up that takes longer fails, and its caller says what follows. */
const LOOK_UP_MS = 10_000;

interface KeptLookUp { readonly folders: ReadonlyMap<string, string>; readonly paths: readonly string[] }
const keptLookUps = new Map<string, KeptLookUp>();
const MAX_KEPT_LOOK_UPS = 32;
/** What each folder held, so that after a change only the changed folders are listed again. */
const keptListings = new Map<string, { readonly stamp: string; readonly listing: Listing }>();
const MAX_KEPT_LISTINGS = 50_000;
/** A change so close to the look-up could carry the same time as the state it read. */
const SETTLED_NS = 50_000_000n;

type Listing = NonNullable<ReturnType<GlobWalkListings["get"]>>;

/** What one start has read, so that its patterns look at each folder once. */
export interface LookUpRound {
  /** From before the first folder was listed: what changed since is looked up again next time. */
  readonly started: bigint;
  readonly stamps: Map<string, string | undefined>;
  readonly listings: Map<string, Listing>;
}
export const newLookUpRound = (): LookUpRound => ({ started: BigInt(Date.now()) * 1_000_000n, stamps: new Map(), listings: new Map() });

/** The time of the last change of a folder's entries. On macOS and Linux no program can set it back. */
function folderStamp(path: string): { text: string; changed: bigint } | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info?.isDirectory() ? { text: `${info.dev}:${info.ino}:${info.ctimeNs}`, changed: info.ctimeNs } : undefined;
}

function stampIn(round: LookUpRound, path: string): string | undefined {
  if (!round.stamps.has(path)) round.stamps.set(path, folderStamp(path)?.text);
  return round.stamps.get(path);
}

function* unchanged(kept: KeptLookUp, round: LookUpRound): Generator<undefined, boolean, undefined> {
  let seen = 0;
  for (const [path, stamp] of kept.folders) {
    if (stampIn(round, path) !== stamp) return false;
    if (++seen % 256 === 0) yield;
  }
  return true;
}

/** The round's listings as one walk sees them: a folder that has not changed is not listed again, and each folder it asks for is noted. */
class WalkListings extends Map<string, Listing> {
  readonly folders = new Set<string>();
  constructor(private readonly round: LookUpRound) { super(); }
  override get(path: string): Listing | undefined {
    this.folders.add(path);
    const known = this.round.listings.get(path);
    if (known !== undefined) return known;
    const kept = keptListings.get(path);
    if (kept === undefined || kept.stamp !== stampIn(this.round, path)) return undefined;
    this.round.listings.set(path, kept.listing);
    return kept.listing;
  }
  override has(path: string): boolean { return this.get(path) !== undefined; }
  override set(path: string, listing: Listing): this {
    this.folders.add(path);
    this.round.listings.set(path, listing);
    return this;
  }
}

/** Every path below a folder whose last name matches, in one walk. */
export async function lookUpNames(root: string, names: RegExp, signal: AbortSignal, round: LookUpRound): Promise<readonly string[]> {
  return lookUpPattern(`${root}/**/*.`, [root], signal, round, names);
}

function* namedIn(round: LookUpRound, folders: Iterable<string>, names: RegExp): Generator<string> {
  for (const folder of folders) {
    const listing = round.listings.get(folder);
    if (listing === undefined || listing instanceof Error) continue;
    for (const entry of Array.isArray(listing) ? listing : listing.entries) if (names.test(entry.name)) yield posix.join(folder, entry.name);
  }
}

/** The paths a saved pattern names now. The result is kept as long as no folder it was read from has changed. */
export async function lookUpPattern(pattern: string, grants: readonly string[], signal: AbortSignal, round: LookUpRound, names?: RegExp): Promise<readonly string[]> {
  // Everything at any depth is closed with the entries of the first folder. The lookup reads `[` as a class of characters; in a
  // saved rule it is part of a name.
  const literal = pattern.replace(/\/\*\*\/\*$/u, "/*").replaceAll("[", "[[]");
  const wildcard = pattern.search(/[*?]/u);
  const walkFromRoot = posix.dirname(`${pattern.slice(0, wildcard)}x`) === "/";
  const limit = AbortSignal.any([signal, AbortSignal.timeout(LOOK_UP_MS)]);
  const key = JSON.stringify([literal, grants, names?.source]);
  const kept = keptLookUps.get(key);
  if (kept !== undefined && await finishInTurns(unchanged(kept, round), limit)) return kept.paths;
  keptLookUps.delete(key);
  const unlistable = new Set<string>();
  const listings = new WalkListings(round);
  const found = await finishInTurns(expandReadDenyGlobLinuxSteps(literal, grants, unlistable, { walkFromRoot, listings }), limit);
  // What could not be listed may hold a match: it is closed whole.
  const paths = [...new Set([...found, ...unlistable, ...names === undefined ? [] : namedIn(round, listings.folders, names)])];
  const folders = new Map<string, string>();
  let settled = true;
  for (const path of listings.folders) {
    const stamp = folderStamp(path), listing = round.listings.get(path);
    if (stamp === undefined || stamp.changed > round.started - SETTLED_NS) { settled = false; continue; }
    folders.set(path, stamp.text);
    if (listing === undefined || keptListings.get(path)?.stamp === stamp.text) continue;
    if (keptListings.size >= MAX_KEPT_LISTINGS) keptListings.clear();
    keptListings.set(path, { stamp: stamp.text, listing });
  }
  if (settled && folders.size > 0) {
    if (keptLookUps.size >= MAX_KEPT_LOOK_UPS) keptLookUps.delete(keptLookUps.keys().next().value ?? "");
    keptLookUps.set(key, { folders, paths });
  }
  return paths;
}
