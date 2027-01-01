import { posix } from "node:path";
import { lookUpPattern, type FolderStamps } from "./kept-pattern-look-up.js";
import { atOrUnder } from "./mxc-posix.js";
import { denyCovers, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";

/** More folders than this would outgrow the profile. */
const MAX_LOCKED_FOLDERS = 400;

/** Folders that must keep their name while a command runs, since a closed file is known by its path. */
export interface LockedFolders {
  readonly folders: readonly string[];
  /** Folders in which every folder keeps its name, as too many hold a closed file or they could not all be looked at. */
  readonly wholly: readonly string[];
}

/** The folders above these files, each file with the write folder it was found in. `unknown` are write folders that could not be looked at. */
export function foldersAbove(files: Iterable<readonly [root: string, path: string]>, unknown: readonly string[]): LockedFolders {
  // By the entry of a write folder they lie in, which is given up as a whole when there are too many.
  const entries = new Map<string, Set<string>>();
  for (const [root, path] of files) {
    const above: string[] = [];
    for (let folder = posix.dirname(path); folder !== root && atOrUnder(folder, root, false); folder = posix.dirname(folder)) above.push(folder);
    const entry = above.at(-1);
    if (entry === undefined) continue;
    const inside = entries.get(entry) ?? new Set<string>();
    for (const folder of above) inside.add(folder);
    entries.set(entry, inside);
  }
  let count = 0;
  const folders: string[] = [], wholly = [...unknown];
  for (const [entry, inside] of [...entries].sort(([, a], [, b]) => a.size - b.size)) {
    count += inside.size;
    if (count <= MAX_LOCKED_FOLDERS) folders.push(...inside);
    else { folders.push(entry); wholly.push(entry); }
  }
  return { folders: folders.sort(), wholly };
}

/**
 * The folders above every file that a saved pattern closes now, up to each write folder. A rule that names its path has its folders
 * from its own words. All paths are given as the disk keeps them.
 */
export async function foldersOfClosedFiles(denies: readonly IsolatedFileDeny[], writes: readonly string[], signal: AbortSignal): Promise<LockedFolders> {
  const found: [string, string][] = [], unknown: string[] = [];
  const patterns = denies.filter(deny => deny.pattern), seenNow: FolderStamps = new Map();
  for (const root of patterns.length === 0 ? [] : new Set(writes)) {
    try {
      for (const deny of patterns) {
        for (const path of await lookUpPattern(patternBelow(deny.path, root), [root], signal, seenNow)) if (denyCovers(deny, path)) found.push([root, path]);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
      unknown.push(root);
    }
  }
  return foldersAbove(found, unknown);
}

/** A pattern that begins above a write folder, or elsewhere, is looked up below it by its last name alone. */
function patternBelow(pattern: string, root: string): string {
  const base = posix.dirname(`${pattern.slice(0, pattern.search(/[*?]/u))}x`);
  return atOrUnder(base, root, false) ? pattern : `${root}/**/${posix.basename(pattern)}`;
}
