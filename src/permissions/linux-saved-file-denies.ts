import { existsSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { t } from "../i18n/index.js";
import { foldersAbove, type ClosedPath, type LockedFolders } from "./closed-file-folders.js";
import { lookUpPattern, newLookUpRound } from "./kept-pattern-look-up.js";
import { atOrUnder, canonicalPath, type PosixPolicyLookups } from "./mxc-posix.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { denyCovers, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";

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
  for (const deny of denies) {
    let paths: readonly string[];
    try { paths = deny.path === "/" ? readdirSync("/").map(name => `/${name}`) : deny.pattern ? await lookUpPattern(deny.path, searched, input.signal, round) : [deny.path]; }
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
  const found = await Promise.all(denies.filter(deny => deny.pattern).map(deny => lookUpPattern(deny.path, [project], signal, round).catch(() => [])));
  return found.reduce((sum, paths) => sum + paths.length, 0);
}
