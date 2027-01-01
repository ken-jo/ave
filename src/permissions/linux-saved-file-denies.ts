import { readdirSync } from "node:fs";
import { posix } from "node:path";
import { expandReadDenyGlobLinuxSteps, finishInTurns } from "./linux-read-deny-glob.js";
import { atOrUnder, canonicalPath, type PosixPolicyLookups } from "./mxc-posix.js";
import { policyFloorRow, type PolicyFloorRow } from "./policy-model.js";
import { denyCovers, type IsolatedFileDeny } from "./rules/scoped-rule-matcher.js";

/** What a program needs to start, and what the container mounts itself. A rule on a folder above leaves these open. */
const SYSTEM_FOLDERS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/dev", "/proc", "/sys", "/run"];
/** A pattern is looked up at every start: this long, and for this many paths, before the command runs without that rule and says so. */
const PATTERN_WALK_MS = 2_000;
const MAX_PATTERN_PATHS = 200;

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
}): Promise<{ allowRead: readonly string[]; allowWrite: readonly string[]; floorPierces: readonly string[]; rows: readonly PolicyFloorRow[]; unheld: readonly string[] }> {
  const { denies, lookups } = input;
  if (denies.length === 0) return { allowRead: input.allowRead, allowWrite: input.allowWrite, floorPierces: input.floorPierces, rows: [], unheld: [] };
  const physical = (path: string) => canonicalPath(path, true, lookups);
  const own = input.own.map(physical);
  const isOwn = (path: string) => own.some(root => atOrUnder(path, root, false));
  const closes = (access: IsolatedFileDeny["access"], path: string) => !isOwn(physical(path))
    && denies.some(deny => deny.access === access && denyCovers(deny, physical(path)));
  const readable = (paths: readonly string[]) => paths.filter(path => !closes("read", path));
  const writes = readable(input.allowWrite);
  const rows: PolicyFloorRow[] = [];
  const unheld: string[] = [];
  for (const deny of denies) {
    let paths: readonly string[];
    try { paths = deny.path === "/" ? readdirSync("/").map(name => `/${name}`) : deny.pattern ? await matching(deny.path, writes, input.signal) : [deny.path]; }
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
    if (topmost.length > MAX_PATTERN_PATHS) {
      unheld.push(deny.rule);
      continue;
    }
    // Nothing may be opened inside a closed folder but what belongs to the run itself.
    rows.push(...topmost.map(path => deny.access === "edit" ? policyFloorRow(path, "ro", "protected-name", true)
      : policyFloorRow(path, "denied", own.some(root => atOrUnder(root, path, false)) ? "read-boundary" : "user-deny", true)));
  }
  const open = own.filter(path => denies.some(deny => denyCovers(deny, path)) && !input.allowWrite.some(root => physical(root) === path));
  return {
    allowRead: [...readable(input.allowRead), ...writes.filter(path => closes("edit", path)), ...open],
    allowWrite: writes.filter(path => !closes("edit", path)),
    floorPierces: readable(input.floorPierces), rows, unheld,
  };
}

async function matching(pattern: string, grants: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
  // Everything at any depth is closed with the entries of the first folder. The lookup reads `[` as a class of characters; in a
  // saved rule it is part of a name.
  const literal = pattern.replace(/\/\*\*\/\*$/u, "/*").replaceAll("[", "[[]");
  const unlistable = new Set<string>();
  const wildcard = pattern.search(/[*?]/u);
  const walkFromRoot = posix.dirname(`${pattern.slice(0, wildcard)}x`) === "/";
  const limit = AbortSignal.any([signal, AbortSignal.timeout(PATTERN_WALK_MS)]);
  return finishInTurns(expandReadDenyGlobLinuxSteps(literal, grants, unlistable, { walkFromRoot }), limit);
}
