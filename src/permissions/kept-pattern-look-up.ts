import { lstatSync, type BigIntStats } from "node:fs";
import { posix } from "node:path";
import { expandReadDenyGlobLinuxSteps, finishInTurns, type GlobWalkListings } from "./linux-read-deny-glob.js";

/** A look-up that takes longer fails, and its caller says what follows. */
export const LOOK_UP_MS = 10_000;

/** The closed files' one spelling: `/` between names on every system, as saved rules are written. Windows opens it too. */
export const withSlashes = (path: string): string => process.platform === "win32" ? path.replaceAll("\\", "/") : path;

interface KeptLookUp { readonly folders: ReadonlyMap<string, string>; readonly result: unknown }
const keptLookUps = new Map<string, KeptLookUp>();
const MAX_KEPT_LOOK_UPS = 32;
/** What each folder held, so that after a change only the changed folders are listed again. */
const keptListings = new Map<string, { readonly stamp: string; readonly listing: Listing }>();
const MAX_KEPT_LISTINGS = 200_000;
/** A change so close to the look-up could carry the same time as the state it read. */
const SETTLED_NS = 50_000_000n;

type Listing = NonNullable<ReturnType<GlobWalkListings["get"]>>;

interface Walked { readonly folders: ReadonlySet<string>; readonly stamps: ReadonlyMap<string, string> | undefined }

/** What one start has read, so that its patterns look at each folder once. */
export interface LookUpRound {
  /** From before the first folder was listed: what changed since is looked up again next time. */
  readonly started: bigint;
  readonly stamps: Map<string, string | undefined>;
  readonly listings: Map<string, Listing>;
  /** The folders at and below a root, once all were listed, and their times if the result may be kept. */
  readonly walked: Map<string, Walked>;
  /** When all look-ups of the round end together. Without it each has the full time. */
  readonly limit: AbortSignal | undefined;
}
export const newLookUpRound = (limit?: AbortSignal): LookUpRound => ({ started: BigInt(Date.now()) * 1_000_000n, stamps: new Map(), listings: new Map(), walked: new Map(), limit });

/** The time of the last change of a folder's entries. On macOS and Linux no program can set it back, on Windows one of the same user can. None for a folder that cannot be looked at: it is listed anew, and held when that fails too. */
function folderStamp(path: string): { text: string; changed: bigint } | undefined {
  let info: BigIntStats | undefined;
  try { info = lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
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

/** Notes what was listed, also when the time ran out: the next look-up goes on from there. Returns the folders, or nothing when one changed just now. */
function* keepListings(listings: WalkListings, round: LookUpRound): Generator<undefined, ReadonlyMap<string, string> | undefined, undefined> {
  const folders = new Map<string, string>();
  let settled = true, seen = 0, pruned = false;
  for (const path of listings.folders) {
    if (++seen % 256 === 0) yield;
    const stamp = folderStamp(path), listing = round.listings.get(path);
    if (stamp === undefined || stamp.changed > round.started - SETTLED_NS) { settled = false; continue; }
    folders.set(path, stamp.text);
    if (listing === undefined || keptListings.get(path)?.stamp === stamp.text) continue;
    if (keptListings.size >= MAX_KEPT_LISTINGS) {
      if (!pruned) for (const other of keptListings.keys()) if (!listings.folders.has(other)) keptListings.delete(other);
      pruned = true;
      if (keptListings.size >= MAX_KEPT_LISTINGS) continue;
    }
    keptListings.set(path, { stamp: stamp.text, listing });
  }
  return settled && folders.size > 0 ? folders : undefined;
}

/** One walk, or its kept result as long as no folder it was read from has changed. */
async function look<T>(
  key: string, signal: AbortSignal, round: LookUpRound, walk: (listings: WalkListings) => Generator<undefined, T, undefined>, onWalked?: (walked: Walked) => void,
): Promise<T> {
  const limit = AbortSignal.any([signal, round.limit ?? AbortSignal.timeout(LOOK_UP_MS)]);
  const kept = keptLookUps.get(key);
  if (kept !== undefined && await finishInTurns(unchanged(kept, round), limit)) return kept.result as T;
  keptLookUps.delete(key);
  const listings = new WalkListings(round);
  let result: T;
  try { result = await finishInTurns(walk(listings), limit); }
  catch (error) {
    if (!signal.aborted) await finishInTurns(keepListings(listings, round), signal);
    throw error;
  }
  const folders = await finishInTurns(keepListings(listings, round), signal);
  onWalked?.({ folders: listings.folders, stamps: folders });
  keepResult(key, folders, result);
  return result;
}

function keepResult(key: string, folders: ReadonlyMap<string, string> | undefined, result: unknown): void {
  if (folders === undefined) return;
  if (keptLookUps.size >= MAX_KEPT_LOOK_UPS) keptLookUps.delete(keptLookUps.keys().next().value ?? "");
  keptLookUps.set(key, { folders, result });
}

/** The names in each folder at and below `root`, read by `read`, each folder in the spelling of `withSlashes`. A folder whose names could not be read has none to give. `key` stands for what `read` does. */
export async function lookThrough<T>(
  root: string, key: string, signal: AbortSignal, round: LookUpRound,
  read: (folders: Iterable<readonly [folder: string, names: readonly string[] | undefined]>) => Generator<undefined, T, undefined>,
): Promise<T> {
  const top = withSlashes(root), name = JSON.stringify(["through", top, key]), walked = round.walked.get(top);
  if (walked !== undefined) {
    const kept = keptLookUps.get(name);
    if (kept !== undefined && kept.folders === walked.stamps) return kept.result as T;
    const result = await finishInTurns(read(listedIn(round, walked.folders)), AbortSignal.any([signal, round.limit ?? AbortSignal.timeout(LOOK_UP_MS)]));
    keepResult(name, walked.stamps, result);
    return result;
  }
  return look(name, signal, round, function* (listings) {
    // A pattern that no name can match: the walk is wanted, not its result.
    yield* expandReadDenyGlobLinuxSteps(`${top}/**/*.`, [top], new Set(), { anchor: top, listings });
    return yield* read(listedIn(round, listings.folders));
  }, done => round.walked.set(top, done));
}

function* listedIn(round: LookUpRound, folders: Iterable<string>): Generator<readonly [folder: string, names: readonly string[] | undefined]> {
  for (const folder of folders) {
    const listing = round.listings.get(folder);
    if (listing !== undefined) yield [withSlashes(folder), Array.isArray(listing) ? listing.map(entry => entry.name) : undefined];
  }
}

/** What the round has listed so far, for a look-up that ran out of time. */
export const listedSoFar = (round: LookUpRound) => listedIn(round, round.listings.keys());

/** Where the paths a saved pattern names now really are, and the folders that could not be listed and may hold one. */
export async function lookUpPattern(
  pattern: string, grants: readonly string[], signal: AbortSignal, round: LookUpRound,
): Promise<{ readonly found: readonly string[]; readonly unlistable: readonly string[] }> {
  // Everything at any depth is closed with the entries of the first folder. The lookup reads `[` as a class of characters; in a
  // saved rule it is part of a name.
  const literal = pattern.replace(/\/\*\*\/\*$/u, "/*").replaceAll("[", "[[]");
  const walkFromRoot = posix.dirname(`${pattern.slice(0, pattern.search(/[*?]/u))}x`) === "/";
  return look(JSON.stringify([literal, grants]), signal, round, function* (listings) {
    const unlistable = new Set<string>();
    const found = yield* expandReadDenyGlobLinuxSteps(literal, grants, unlistable, { walkFromRoot, listings });
    return { found, unlistable: [...unlistable] };
  });
}
