import { existsSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../i18n/index.js";
import { closedPathsBelow, foldersAbove, type ClosedPath, type LockedFolders } from "./closed-file-folders.js";
import { lookUpPattern, newLookUpRound, type LookUpRound } from "./kept-pattern-look-up.js";
import { atOrUnder, canonicalPath, type PosixPolicyLookups } from "./mxc-posix.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { denyCovers, denyNames, denyReaches, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";

/** What a program needs to start, and what the container mounts itself. A rule on a folder above leaves these open. */
const SYSTEM_FOLDERS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/dev", "/proc", "/sys", "/run"];
/** The container itself stops near 2,900. Each mount makes the next one slower: 200 add 0.1 seconds to a start, 1,000 add 1.1 seconds. */
export const MAX_RULE_MOUNTS = 1_000;

/**
 * The closed places that exist when the rules are ranked; an absent one is held by a placeholder. Call the result right before the start:
 * the launcher cannot mount over a file that was deleted since.
 */
export function closedPlacesRemain(rows: readonly PolicyFloorRow[]): () => void {
  const present = rows.map(row => row.path).filter(path => existsSync(path));
  return () => {
    const gone = present.find(path => !existsSync(path));
    if (gone !== undefined) throw new Error(t("sandboxPolicy.closedFileGone", { path: gone }));
  };
}

/** The container has its own of these, so of this computer only a granted folder in them is reached. */
const CONTAINER_FOLDERS = ["/dev", "/proc"];

const ASCII = /^[\0-\x7f]*$/u;

/** The paths on this disk that are one with this path but for the Unicode form of their names. Walked along the path; in a folder that cannot be listed the name is taken as written. */
function otherForms(path: string): readonly string[] {
  if (ASCII.test(path)) return [];
  let found = ["/"];
  for (const name of path.split("/").filter(part => part !== "")) {
    found = found.flatMap(folder => {
      if (ASCII.test(name)) return [posix.join(folder, name)];
      try { return readdirSync(folder).filter(entry => entry.normalize("NFC") === name.normalize("NFC")).map(entry => posix.join(folder, entry)); } catch { return [posix.join(folder, name)]; }
    });
  }
  return found.filter(each => each !== path && existsSync(each));
}

/** Where the files a rule names really are. */
async function placesOf(
  deny: IsolatedFileDeny, writes: readonly string[], signal: AbortSignal, round: LookUpRound, physical: (path: string) => string,
): Promise<readonly string[]> {
  // The names directly below the root, without links that lead nowhere; the walk of a pattern cannot begin there.
  if (posix.dirname(deny.path) === "/" && (deny.path === "/" || deny.pattern)) {
    const names = denyNames(deny);
    return readdirSync("/").map(name => `/${name}`).filter(path => (deny.path === "/" || names(path)) && existsSync(path));
  }
  const places = deny.pattern ? await lookUpPattern(deny.path, writes, signal, round) : { found: [deny.path], unlistable: [] };
  // The container cannot close a link, only its target. A target that the pattern does not name itself stays as open as it is by its own name.
  const found = deny.pattern ? places.found.filter(path => denyCovers(deny, path)) : places.found;
  // A name can be kept in another form than the rule spells it. The file tools read both as one.
  const spelled: string[] = [];
  const wildcard = deny.path.search(/[*?]/u), fixed = deny.pattern ? deny.path.slice(0, deny.path.lastIndexOf("/", wildcard)) : deny.path;
  const rest = deny.path.slice(fixed.length);
  if (!deny.pattern) spelled.push(...otherForms(fixed));
  else if (ASCII.test(rest)) for (const folder of otherForms(fixed)) {
    // A linked folder in the fixed part is the folder it leads to, as where the rule spells its name as it is kept.
    const there = { ...deny, path: `${physical(folder)}${rest}` }, others = await lookUpPattern(there.path, writes, signal, round);
    spelled.push(...others.found.filter(path => denyCovers(there, path)), ...others.unlistable);
  }
  else for (const root of writes) if (denyReaches(deny, root)) {
    for (const { path } of await closedPathsBelow(root, [deny], signal, round)) if (physical(path) === path) spelled.push(path);
  }
  return [...found, ...places.unlistable, ...spelled];
}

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
}): Promise<{ allowRead: readonly string[]; allowWrite: readonly string[]; floorPierces: readonly string[]; rows: readonly PolicyFloorRow[]; unheld: readonly string[]; mounts: number; held: LockedFolders | undefined }> {
  const { denies, lookups } = input;
  if (denies.length === 0) return { allowRead: input.allowRead, allowWrite: input.allowWrite, floorPierces: input.floorPierces, rows: [], unheld: [], mounts: 0, held: undefined };
  const physical = (path: string) => canonicalPath(path, true, lookups);
  const own = input.own.map(physical);
  const isOwn = (path: string) => own.some(root => atOrUnder(path, root, false));
  const closes = (access: IsolatedFileDeny["access"], path: string) => !isOwn(physical(path))
    && denies.some(deny => deny.access === access && denyCovers(deny, physical(path)));
  const readable = (paths: readonly string[]) => paths.filter(path => !closes("read", path));
  const writes = readable(input.allowWrite);
  const rows: PolicyFloorRow[] = [];
  const unheld: string[] = [], closed: ClosedPath[] = [];
  const mounts = new Set<string>();
  const round = newLookUpRound();
  // The run's own folders are new at every start, and no rule is about them.
  const searched = writes.filter(path => !isOwn(physical(path)));
  const roots = new Set(writes.map(physical));
  const granted = [...input.allowRead, ...input.allowWrite, ...input.floorPierces].filter(path => !isOwn(physical(path))).map(physical).filter(path => path !== "/");
  const inGranted = (path: string) => granted.some(folder => atOrUnder(path, folder, false));
  const writable = writes.filter(path => !closes("edit", path)).map(physical);
  for (const deny of denies) {
    let paths: readonly string[];
    try { paths = await placesOf(deny, searched.map(physical), input.signal, round, physical); }
    catch {
      input.signal.throwIfAborted();
      unheld.push(deny.rule);
      continue;
    }
    const real = [...new Set(paths.map(physical))].filter(path => path !== "/" && !isOwn(path) && (inGranted(path) || !CONTAINER_FOLDERS.some(folder => atOrUnder(path, folder, false)))
      && (path === deny.path || !SYSTEM_FOLDERS.some(folder => atOrUnder(path, physical(folder), false) && denyCovers(deny, folder))));
    const inReal = new Set(real);
    const topmost = real.filter(path => {
      // What lies in no folder that can be written cannot be changed, and a row there would close the run's own folders too.
      if (deny.access === "edit" && !writable.some(root => atOrUnder(path, root, false))) return false;
      for (let above = posix.dirname(path); above !== "/"; above = posix.dirname(above)) if (inReal.has(above)) return false;
      return true;
    });
    // A masked path, and each folder above it up to the write folder, which the container holds in its place.
    const needed = new Set(mounts);
    for (const path of topmost) {
      needed.add(path);
      for (const root of roots) if (atOrUnder(path, root, false)) closed.push({ root, path, rule: deny.rule });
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
    floorPierces: readable(input.floorPierces), rows, unheld, mounts: mounts.size, held: foldersAbove(closed, []),
  };
}

/** How many places a rule finds in a project now, when that is more than a start can hold. */
export async function placesBeyondLinuxLimit(denies: readonly IsolatedFileDeny[], project: string, lookups: PosixPolicyLookups): Promise<number | undefined> {
  const signal = new AbortController().signal;
  const held = await heldLinuxFileDenies({ denies, own: [], allowRead: [project], allowWrite: [project], floorPierces: [], lookups, signal });
  if (held.unheld.length === 0) return undefined;
  const round = newLookUpRound();
  const found = await Promise.all(denies.filter(deny => deny.pattern).map(deny => lookUpPattern(deny.path, [project], signal, round).then(({ found, unlistable }) => found.length + unlistable.length, () => 0)));
  return found.reduce((sum, count) => sum + count, 0);
}
