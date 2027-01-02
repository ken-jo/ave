import { posix } from "node:path";
import { baseAllowedDirectories } from "./base-allowed-directories.js";
import { listedSoFar, lookThrough, newLookUpRound, withSlashes, type LookUpRound } from "./kept-pattern-look-up.js";
import { finishInTurns } from "./linux-read-deny-glob.js";
import { atOrUnder as pathAtOrUnder } from "./mxc-posix.js";
import { denyCovers, denyNames, denyReaches, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";
import { resolvePathForPolicy } from "./sensitive-paths.js";
import { withLocalityDecision } from "../shared/local-path-io.js";

/** Paths in the spelling of `withSlashes`. Windows has one file under both cases of a name; elsewhere paths are given as the disk keeps them. */
export const atOrUnder = (path: string, root: string): boolean => pathAtOrUnder(path, root, process.platform === "win32");

/** One key for every spelling of a path that the disk takes for the same file. */
const keyOf = (path: string): string => process.platform === "win32" ? withSlashes(path).toLowerCase() : path;
const strictlyUnder = (path: string, root: string): boolean => keyOf(path) !== keyOf(root) && atOrUnder(path, root);

/** More folders than this would outgrow the profile. */
const MAX_LOCKED_FOLDERS = 400;

/** What keeps a folder in its place: a saved rule, or none for a secret file with nobody there, and the closed path, which is a folder where not every closed file below is known. */
export interface HeldBy { readonly rule?: string; readonly path: string }

/** Folders that must keep their name while a command runs, since a closed file is known by its path. */
export interface LockedFolders {
  readonly folders: readonly string[];
  /** Folders in which every folder keeps its name, as too many hold a closed file or they could not all be looked at. */
  readonly wholly: readonly string[];
  /** Write folders that could not be looked through in time, each with a rule that asks for it. */
  readonly unfinished: readonly HeldBy[];
  /** The closed paths that were found or that a rule names. */
  readonly closed: readonly HeldBy[];
  /** What holds this folder, if something does: a closed path holds itself. */
  readonly heldBy: (folder: string) => HeldBy | undefined;
}

export interface ClosedPath extends HeldBy { readonly root: string }

/** The write folders to look through: the shared temporary folders hold what all programs of this computer leave there. */
export function withoutSharedTemporaryFolders(writes: Iterable<string>): readonly string[] {
  const shared = withLocalityDecision(() => new Set(baseAllowedDirectories().map(path => keyOf(resolvePathForPolicy(path)))));
  return [...new Set(writes)].filter(path => !shared.has(keyOf(path))).map(withSlashes);
}

/** The folders above these closed paths, up to the write folder each was found in. */
export function foldersAbove(closed: readonly ClosedPath[], unfinished: readonly HeldBy[], named: readonly ClosedPath[] = []): LockedFolders {
  const above = ({ root, path }: ClosedPath) => {
    const folders: string[] = [];
    for (let folder = posix.dirname(path); strictlyUnder(folder, root); folder = posix.dirname(folder)) folders.push(folder);
    return folders;
  };
  const reasons = new Map<string, HeldBy>(), wholes = new Map(unfinished.map(each => [each.path, each]));
  const reasonFor = (folders: readonly string[], { rule, path }: HeldBy) => {
    for (const folder of folders) if (!reasons.has(keyOf(folder))) reasons.set(keyOf(folder), rule === undefined ? { path } : { rule, path });
  };
  // By the entry of a write folder they lie in, which is given up as a whole when there are too many.
  const entries = new Map<string, Set<string>>();
  for (const each of closed) {
    const folders = above(each), entry = folders.at(-1);
    reasonFor([each.path, ...folders], each);
    if (entry === undefined) continue;
    const inside = entries.get(entry) ?? new Set<string>();
    for (const folder of folders) inside.add(folder);
    entries.set(entry, inside);
  }
  // The profile has the folders of these from the rule's own words.
  for (const each of named) reasonFor([each.path, ...above(each)], each);
  let count = 0;
  const folders: string[] = [];
  for (const [entry, inside] of [...entries].sort(([, a], [, b]) => a.size - b.size)) {
    count += inside.size;
    if (count <= MAX_LOCKED_FOLDERS) folders.push(...inside);
    else {
      folders.push(entry);
      wholes.set(entry, { ...reasons.get(keyOf(entry)), path: entry });
    }
  }
  return {
    folders: folders.sort(), wholly: [...wholes.keys()], unfinished, closed: [...closed, ...named],
    heldBy: folder => reasons.get(keyOf(folder)) ?? [...wholes].find(([whole]) => strictlyUnder(withSlashes(folder), whole))?.[1],
  };
}

/** Every path in these folders that a rule closes by its own name, as the file tools judge it. What lies in a closed folder is closed with it. */
function* closedIn(
  folders: Iterable<readonly [folder: string, names: readonly string[] | undefined]>, denies: readonly IsolatedFileDeny[], root: string,
): Generator<undefined, readonly ClosedPath[], undefined> {
  const found: ClosedPath[] = [];
  const closedFolders = denies.map(deny => ({ deny, closes: denyNames(deny), closed: new Map<string, boolean>() }));
  let seen = 0;
  for (const [folder, names] of folders) {
    for (const { deny, closes, closed } of closedFolders) {
      const isClosed = (at: string): boolean => {
        if (!strictlyUnder(at, root)) return false;
        const known = closed.get(at) ?? (isClosed(posix.dirname(at)) || closes(at));
        closed.set(at, known);
        return known;
      };
      if (isClosed(folder)) continue;
      // A folder that cannot be listed may hold a closed file, and who knows its name can open it.
      if (names === undefined) found.push({ root, rule: deny.rule, path: posix.join(folder, "*") });
      for (const name of names ?? []) {
        if (closes(posix.join(folder, name))) found.push({ root, rule: deny.rule, path: posix.join(folder, name) });
        if (++seen % 256 === 0) yield;
      }
    }
  }
  return found;
}

/** The paths below a folder that these rules name. */
export async function closedPathsBelow(root: string, denies: readonly IsolatedFileDeny[], signal: AbortSignal, round: LookUpRound): Promise<readonly ClosedPath[]> {
  return lookThrough(root, JSON.stringify(denies.map(({ rule, path }) => [rule, path])), signal, round, folders => closedIn(folders, denies, root));
}

/** The same of what the round has listed until now, after its time ran out. */
export async function closedPathsListed(root: string, denies: readonly IsolatedFileDeny[], signal: AbortSignal, round: LookUpRound): Promise<readonly ClosedPath[]> {
  const top = withSlashes(root);
  return finishInTurns(closedIn([...listedSoFar(round)].filter(([folder]) => atOrUnder(folder, top)), denies, top), signal);
}

/**
 * The folders above every path that is closed now, up to each write folder. Which paths those are is asked of the rule itself, name by name,
 * so that no form of a rule is read in two ways. All paths are given as the disk keeps them.
 */
export async function foldersOfClosedFiles(denies: readonly IsolatedFileDeny[], writes: readonly string[], signal: AbortSignal): Promise<LockedFolders> {
  const closed: ClosedPath[] = [], unfinished: HeldBy[] = [], round = newLookUpRound();
  const roots = [...new Set(writes)].map(withSlashes);
  for (const root of withoutSharedTemporaryFolders(roots)) {
    // A rule that closes the whole write folder leaves no name in it open.
    const patterns = denies.filter(deny => deny.pattern && denyReaches(deny, root) && !denyCovers(deny, root));
    if (patterns.length === 0) continue;
    try {
      closed.push(...await closedPathsBelow(root, patterns, signal, round));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
      unfinished.push({ rule: patterns[0]?.rule ?? "", path: root });
    }
  }
  const named = roots.flatMap(root => denies.filter(deny => !deny.pattern && atOrUnder(deny.path, root)).map(({ rule, path }) => ({ root, rule, path })));
  return foldersAbove(closed, unfinished, named);
}
