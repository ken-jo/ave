import { lstatSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { expandReadDenyGlobLinuxSteps, finishInTurns, type GlobWalkListings } from "./linux-read-deny-glob.js";
import { atOrUnder, canonicalPath, type PosixPolicyLookups } from "./mxc-posix.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { denyCovers, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";

/** What a program needs to start, and what the container mounts itself. A rule on a folder above leaves these open. */
const SYSTEM_FOLDERS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/dev", "/proc", "/sys", "/run"];
/** A rule that takes longer to look up, or needs more mounts, is not held and the command is refused. */
const LOOK_UP_MS = 10_000;
/** The container itself stops near 2,900. Each mount makes the next one slower: 200 add 0.1 seconds to a start, 1,000 add 1.1 seconds. */
const MAX_RULE_MOUNTS = 1_000;

/**
 * The person's saved rules as container rows. The container masks real paths, so a pattern is looked up when the command starts: a
 * file that appears later under a matching name is not held. Grants that lie wholly inside a closed folder are taken back.
 */
export async function heldLinuxFileDenies(input: {
  readonly denies: readonly IsolatedFileDeny[];
  /** Folders of this run and the programs that hold it: open under every rule. */
  readonly own: readonly string[];
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly floorPierces: readonly string[];
  readonly lookups: PosixPolicyLookups;
  readonly signal: AbortSignal;
}): Promise<{ allowRead: readonly string[]; allowWrite: readonly string[]; floorPierces: readonly string[]; rows: readonly PolicyFloorRow[]; unheld: readonly string[]; mounts: number }> {
  const { denies, lookups } = input;
  if (denies.length === 0) return { allowRead: input.allowRead, allowWrite: input.allowWrite, floorPierces: input.floorPierces, rows: [], unheld: [], mounts: 0 };
  const physical = (path: string) => canonicalPath(path, true, lookups);
  const own = input.own.map(physical);
  const isOwn = (path: string) => own.some(root => atOrUnder(path, root, false));
  const closes = (access: IsolatedFileDeny["access"], path: string) => !isOwn(physical(path))
    && denies.some(deny => deny.access === access && denyCovers(deny, physical(path)));
  const readable = (paths: readonly string[]) => paths.filter(path => !closes("read", path));
  const writes = readable(input.allowWrite);
  const rows: PolicyFloorRow[] = [];
  const unheld: string[] = [];
  const mounts = new Set<string>();
  // The run's own folders are new at every start, and no rule is about them.
  const searched = writes.filter(path => !isOwn(physical(path)));
  const roots = new Set(writes.map(physical));
  for (const deny of denies) {
    let paths: readonly string[];
    try { paths = deny.path === "/" ? readdirSync("/").map(name => `/${name}`) : deny.pattern ? await matching(deny.path, searched, input.signal) : [deny.path]; }
    catch {
      input.signal.throwIfAborted();
      unheld.push(deny.rule);
      continue;
    }
    const real = [...new Set(paths.map(physical))].filter(path => path !== "/" && !isOwn(path)
      && (path === deny.path || !SYSTEM_FOLDERS.some(folder => atOrUnder(path, physical(folder), false) && denyCovers(deny, folder))));
    const inReal = new Set(real);
    const topmost = real.filter(path => {
      for (let above = posix.dirname(path); above !== "/"; above = posix.dirname(above)) if (inReal.has(above)) return false;
      return true;
    });
    // A masked path, and each folder above it up to the write folder, which the container holds in its place.
    const needed = new Set(mounts);
    for (const path of topmost) {
      needed.add(path);
      for (let above = posix.dirname(path); above !== "/" && !roots.has(above); above = posix.dirname(above)) needed.add(above);
    }
    if (needed.size > MAX_RULE_MOUNTS) {
      unheld.push(deny.rule);
      continue;
    }
    for (const path of needed) mounts.add(path);
    // Nothing may be opened inside a closed folder but what belongs to the run itself.
    rows.push(...topmost.map(path => deny.access === "edit" ? policyFloorRow(path, "ro", "protected-name", true)
      : policyFloorRow(path, "denied", own.some(root => atOrUnder(root, path, false)) ? "read-boundary" : "user-deny", true)));
  }
  const open = own.filter(path => denies.some(deny => denyCovers(deny, path)) && !input.allowWrite.some(root => physical(root) === path));
  return {
    allowRead: [...readable(input.allowRead), ...writes.filter(path => closes("edit", path)), ...open],
    allowWrite: writes.filter(path => !closes("edit", path)),
    floorPierces: readable(input.floorPierces), rows, unheld, mounts: mounts.size,
  };
}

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

function* unchanged(kept: KeptLookUp): Generator<undefined, boolean, undefined> {
  let seen = 0;
  for (const [path, stamp] of kept.folders) {
    if (folderStamp(path)?.text !== stamp) return false;
    if (++seen % 256 === 0) yield;
  }
  return true;
}

/** The paths a pattern names now. The result is kept as long as no folder it was read from has changed. */
async function matching(pattern: string, grants: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
  // Everything at any depth is closed with the entries of the first folder. The lookup reads `[` as a class of characters; in a
  // saved rule it is part of a name.
  const literal = pattern.replace(/\/\*\*\/\*$/u, "/*").replaceAll("[", "[[]");
  const wildcard = pattern.search(/[*?]/u);
  const walkFromRoot = posix.dirname(`${pattern.slice(0, wildcard)}x`) === "/";
  const limit = AbortSignal.any([signal, AbortSignal.timeout(LOOK_UP_MS)]);
  const key = JSON.stringify([literal, grants]);
  const kept = keptLookUps.get(key);
  if (kept !== undefined && await finishInTurns(unchanged(kept), limit)) return kept.paths;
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

/** How many places a rule finds in a project now, when that is more than a start can hold. */
export async function placesBeyondLinuxLimit(denies: readonly IsolatedFileDeny[], project: string, lookups: PosixPolicyLookups): Promise<number | undefined> {
  const signal = new AbortController().signal;
  const held = await heldLinuxFileDenies({ denies, own: [], allowRead: [project], allowWrite: [project], floorPierces: [], lookups, signal });
  if (held.unheld.length === 0) return undefined;
  const found = await Promise.all(denies.filter(deny => deny.pattern).map(deny => matching(deny.path, [project], signal).catch(() => [])));
  return found.reduce((sum, paths) => sum + paths.length, 0);
}
