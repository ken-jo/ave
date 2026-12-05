// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../lib/logger.js";
import {
  globTokenToRegex,
  globToRegex,
  type GlobToken,
  GlobTokenKind,
  parseGlob,
} from "./linux-read-deny-glob-pattern.js";
import { globPatternBaseDir, toForwardSlashes, normalizePathForSandbox } from "./sandbox-path-spelling.js";
import { realPathOf } from "./sandbox-real-path.js";

const log = createLogger("linux-read-deny-glob");

interface ExpandGlobOptions {
  /**
   * A directory the pattern is walked beneath, taken as the name it is: a
   * leading run of `globPath` that exists on disk and may itself hold `[`,
   * `*` or `?`. Only what follows it is pattern. The glob dialect has no
   * escape, so this is the one way to say where such a name ends. A
   * `TypeError` is thrown for one that is empty or the root, or that
   * `globPath` does not start with, up to a separator.
   */
  anchor?: string;
}
/** What the walk reads of a listed entry. */
type GlobWalkEntry = Pick<fs.Dirent, "name" | "isDirectory" | "isSymbolicLink">;
/** What listing a real directory gave, its entries with their types or the
 *  error that has it denied whole: a second position, or a second pattern,
 *  reads the same answer. Entries that only a shorter name could list, after
 *  the real path failed, keep that failure beside them: the directory is
 *  denied whole by every pattern that reads them, and a walk from the root
 *  refuses it, whichever pattern listed it first. */
export type GlobWalkListings = Map<string, GlobWalkEntry[] | Error | UnreadListing>;
/** A listing made through a shorter name after the real path failed. */
interface UnreadListing {
  entries: GlobWalkEntry[];
  realPathError: unknown;
}
type GlobWalkOptions = ExpandGlobOptions & {
  withDirectoryForm?: boolean;
  followSymlinkedDirectories?: boolean;
  walkFromRoot?: boolean;
  /** Handed to every walk of one configuration, so that patterns with a
   *  base in common list each directory once between them. */
  listings?: GlobWalkListings;
};
/** Work that can be left between two steps and taken up again. */
type Steps<T> = Generator<undefined, T, undefined>;
/** What one recursive walk of a glob's base directory found; from the directory traversal. */
interface GlobWalk {
  /** Where the walk started, with symlinks resolved (the spelling itself
   *  when it could not be resolved); '' when the pattern had no literal
   *  directory to start from. */
  baseLocation: string;
  /** Absolute paths matching the pattern, as spelled from the pattern's base.
   *  One found by listing through a symlinked directory is reported where it
   *  really lives instead. */
  matches: string[];
  /** With `withDirectoryForm`: directories (a symlink to one included)
   *  matching the pattern without its trailing `/**`. */
  directoryMatches: string[];
  /** Every visited entry that is a symbolic link, by full path. */
  symlinks: Set<string>;
  /** Symbolic links whose target is there but could not be looked at, so
   *  `realOf` has no entry for them. Unreadable now is not absent: a deny
   *  expansion must cover such a link rather than drop it. */
  uninspectableLinks: Set<string>;
  /** Directories the walk could not list (any error but absence) under a
   *  name it reached them by, each named once, and entries that may be one
   *  for all it could learn. What the pattern matches beneath one can be
   *  missing from `matches`; a deny expansion must cover them whole. */
  unlisted: string[];
  /** Where an entry of `matches`, `directoryMatches` or `unlisted` really
   *  lives, for each one that is a symlink or is spelled through one above
   *  the walk. A symlink that does not resolve has no entry, and neither has
   *  what was found through a symlinked directory, which is reported where
   *  it really lives to begin with. */
  realOf: Map<string, string>;
}
/**
 * `p` is `dir` itself or lies beneath it, by path segment ('/xy' is not under
 * '/x'); root-aware, since '/' + '/' is a prefix of nothing.
 */
function isAtOrUnder(p: string, dir: string) {
  const parent = toForwardSlashes(dir);
  const candidate = toForwardSlashes(p);
  return candidate === parent || candidate.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}
/** The proper ancestors of an absolute path, nearest first. */
function* properAncestors(absolutePath: string) {
  let child = absolutePath;
  for (let parent = path.dirname(child); parent !== child; parent = path.dirname(child)) {
    yield parent;
    child = parent;
  }
}
/**
 * The spellings that name `candidatePath` for a mount comparison: as spelled,
 * plus with every symlink resolved when that differs. A path that cannot be
 * resolved (dangling, vanished) is named by its spelling alone.
 */
function pathSpellings(candidatePath: string) {
  try {
    const resolved = realPathOf(candidatePath);
    if (resolved !== candidatePath) return [candidatePath, resolved];
  } catch {
    // Dangling or vanished: only the spelling names it.
  }
  return [candidatePath];
}
/** An fs error that means the name resolves to no file — it is missing, or
 * the path cannot name one at all — as opposed to one that means a file is
 * there but could not be looked at (EACCES, EPERM, EIO, anything
 * unrecognised). */
function isAbsenceErrno(err: unknown) {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG";
}
function removeTrailingGlobSuffix(pathPattern: string) {
  const stripped = pathPattern.replace(/\/\*\*$/, "");
  return stripped || "/";
}
/** How long {@link finishInTurns} works before it lets others have a turn. */
const TURN_MS = 10;
/**
 * Runs `steps` to the end, letting the event loop have a turn every
 * {@link TURN_MS}: a walk of a large tree takes seconds, and a caller whose
 * thread is held that long can neither draw nor hear that it should stop.
 * Rejects with `signal`'s reason once that is aborted, however far it got.
 */
export async function finishInTurns<T>(steps: Steps<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let since = performance.now();
  for (;;) {
    const step = steps.next();
    if (!step.done && performance.now() - since < TURN_MS) continue;
    if (!step.done) await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    if (step.done) return step.value;
    since = performance.now();
  }
}
function globPositions(normalizedPattern: string, flags: string) {
  const regex = new RegExp(globToRegex(normalizedPattern), flags);
  const directoryForm = removeTrailingGlobSuffix(normalizedPattern);
  const directoryRegex =
    directoryForm !== normalizedPattern ? new RegExp(globToRegex(directoryForm), flags) : undefined;
  const unsplit = {
    splits: false,
    start: [0],
    next: () => [0],
    matches: (_positions: number[], _name: string, spelled: string) => regex.test(spelled),
    matchesDirectoryForm: (_positions: number[], _name: string, spelled: string) =>
      directoryRegex?.test(spelled) === true,
  };
  type GlobState = { nextState: number | undefined } | { edges: { regex: RegExp; to: number | undefined }[] };
  const states: GlobState[] = [];
  const star = globTokenToRegex({ kind: GlobTokenKind.Star });
  /** The automaton of one pattern, as the position it starts at. */
  const build = (pieces: GlobToken[]) => {
    const sources = pieces.map(globTokenToRegex);
    const memo = new Map<string, number>();
    const globstar = (nextState: number | undefined) => states.push({ nextState }) - 1;
    /** The position of a component that starts at `pieces[i]`, after a
     *  `[^/]*` when `lead`. */
    const componentAt = (i: number, lead: boolean): number => {
      const key = `${i}${lead ? "*" : ""}`;
      const known = memo.get(key);
      if (known !== undefined) return known;
      if (!lead && pieces[i]?.kind === GlobTokenKind.GlobstarSlash) {
        const state: { nextState: number | undefined } = { nextState: undefined };
        const id = states.push(state) - 1;
        memo.set(key, id);
        state.nextState = componentAt(i + 1, false);
        return id;
      }
      if (!lead && pieces[i]?.kind === GlobTokenKind.Globstar && i === pieces.length - 1) {
        const id = globstar(undefined);
        memo.set(key, id);
        return id;
      }
      const component: { edges: { regex: RegExp; to: number | undefined }[] } = { edges: [] };
      const id = states.push(component) - 1;
      memo.set(key, id);
      const endsWith = (source: string, to: number | undefined) => {
        component.edges.push({ regex: new RegExp(`^${source}$`, flags), to });
      };
      let source = lead ? star : "";
      for (let j = i; ; j++) {
        const piece = pieces[j];
        if (piece === undefined) {
          endsWith(source, undefined);
          break;
        }
        if (piece.kind === GlobTokenKind.Separator) {
          endsWith(source, componentAt(j + 1, false));
          break;
        }
        if (piece.kind === GlobTokenKind.Globstar) {
          // Spanning separators: `X*` / `**` / `*Y`. Or not: `X*Y`.
          endsWith(source + star, globstar(componentAt(j + 1, true)));
          source += star;
        } else if (piece.kind === GlobTokenKind.GlobstarSlash) {
          // Spanning: `X*` / `**` / what follows. Or X run into it.
          endsWith(source + star, globstar(componentAt(j + 1, false)));
        } else if (piece.kind === GlobTokenKind.Set && piece.matchesSeparator) {
          endsWith(source, componentAt(j + 1, false));
          source += `(?!/)${sources[j]}`;
        } else {
          source += sources[j];
        }
      }
      return id;
    };
    return componentAt(0, false);
  };
  let starts: number[];
  let firstOfDirectoryForm: number;
  try {
    starts = [build(parseGlob(normalizedPattern))];
    firstOfDirectoryForm = states.length;
    if (directoryRegex) starts.push(build(parseGlob(directoryForm)));
  } catch {
    // More components than the build can nest.
    return unsplit;
  }
  const open = (into: Set<number>, position: number) => {
    for (let p: number | undefined = position; p !== undefined && !into.has(p); ) {
      into.add(p);
      const state: GlobState = states[p];
      p = "nextState" in state ? state.nextState : undefined;
    }
  };
  const sorted = (positions: Set<number>) => [...positions].sort((x, y) => x - y);
  const endsAt = (positions: number[], name: string, ofDirectoryForm: boolean) =>
    positions.some((p) => {
      if (p >= firstOfDirectoryForm !== ofDirectoryForm) return false;
      const state = states[p];
      return "nextState" in state
        ? state.nextState === undefined
        : state.edges.some((e) => e.to === undefined && e.regex.test(name));
    });
  const start = new Set<number>();
  for (const p of starts) open(start, p);
  return {
    splits: true,
    start: sorted(start),
    next: (positions: number[], name: string) => {
      const next = new Set<number>();
      for (const p of positions) {
        const state = states[p];
        if ("nextState" in state) open(next, p);
        else {
          for (const edge of state.edges) {
            if (edge.to !== undefined && edge.regex.test(name)) {
              open(next, edge.to);
            }
          }
        }
      }
      return sorted(next);
    },
    matches: (positions: number[], name: string, _spelled: string) => endsAt(positions, name, false),
    matchesDirectoryForm: (positions: number[], name: string, _spelled: string) => endsAt(positions, name, true),
  };
}
function* walkGlobPatternSteps(globPath: string, opts: GlobWalkOptions): Steps<GlobWalk> {
  const walk: GlobWalk = {
    baseLocation: "",
    matches: [],
    directoryMatches: [],
    symlinks: new Set(),
    uninspectableLinks: new Set(),
    unlisted: [],
    realOf: new Map(),
  };
  // Beneath an anchor the pattern is the tail alone, so no character of the
  // anchor is compiled; the walk starts at the anchor plus the tail's base.
  const anchor = opts.anchor === undefined ? undefined : toForwardSlashes(opts.anchor);
  const normalizedPattern =
    anchor === undefined
      ? toForwardSlashes(normalizePathForSandbox(globPath))
      : toForwardSlashes(globPath).slice(anchor.length);
  // The tail is cut by length, so a wrong anchor would walk another directory
  // and hand back its matches. Thrown, not skipped: a skipped deny is lost.
  if (
    anchor !== undefined &&
    (!/[^/]/.test(anchor) ||
      !toForwardSlashes(globPath).startsWith(anchor) ||
      !(anchor.endsWith("/") || /^(\/|$)/.test(normalizedPattern)))
  ) {
    throw new TypeError(`Glob pattern ${globPath} does not lie beneath the anchor ${opts.anchor}`);
  }
  const patternBaseDir = globPatternBaseDir(normalizedPattern);
  const baseDirBelowAnchor = patternBaseDir === "/" ? "" : patternBaseDir;
  const baseDir = anchor === undefined ? patternBaseDir || (opts.walkFromRoot ? "/" : "") : anchor + baseDirBelowAnchor;
  const fromRoot = opts.walkFromRoot === true && baseDir === "/";
  if (baseDir === "" || (baseDir === "/" && !fromRoot)) {
    log.debug(`[Sandbox] Glob pattern has no literal directory below the root to start from, skipping: ${globPath}`);
    return walk;
  }
  // `s`: a name may hold a line terminator, which `.` alone does not match.
  const positions = globPositions(normalizedPattern, "s");
  if (fromRoot && (!positions.splits || new RegExp(globToRegex(removeTrailingGlobSuffix(normalizedPattern)), "s").test("/"))) {
    throw new Error(`Cannot resolve Linux container read deny from /: ${globPath}`);
  }
  if (opts.followSymlinkedDirectories && !positions.splits) {
    log.debug(
      `[Sandbox] Glob pattern ${globPath} cannot be followed one path component at a time, so it is matched against real paths only and not through symlinked directories`,
    );
  }
  const records = new Map<string, { listedFor: Set<number>; unlisted?: boolean }>();
  const listings = opts.listings ?? new Map();
  const pending: { dir: string; real: string; short: string; positions: number[] }[] = [];
  const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;
  /**
   * A filesystem call on a real path and, when that fails, on a shorter name
   * for it. The real path crosses no link, so a long chain of them cannot fail
   * the call (ELOOP) and nothing can lead it elsewhere. It can still fail for
   * a reason that is not the object's: a path too long to name, a busy host,
   * a runtime whose call does not take the name. So the short name is asked
   * after every failure. But it crosses links a sandboxed command can repoint,
   * at an empty directory or at nothing, so what it says is only ever ADDED to
   * what the real path said:
   * - a real path that failed with anything but `absent` or ENAMETOOLONG says
   *   that something is there and was not read. `unread` is called, and the
   *   caller covers that whole whatever the short name answers;
   * - of two failures the one thrown is the one that is not `absent`, so
   *   "could not be read" never comes out as "is not there".
   */
  const onRealPath = <T>(
    real: string,
    short: string,
    call: (name: string) => T,
    absent: (error: unknown) => boolean,
    unread: (error: unknown) => void,
  ): T => {
    try {
      return call(real);
    } catch (first) {
      if (short === real) throw first;
      let answer: T;
      try {
        answer = call(short);
      } catch (second) {
        throw absent(first) && !absent(second) ? second : first;
      }
      if (!absent(first) && codeOf(first) !== "ENAMETOOLONG") {
        log.debug(
          `[Sandbox] ${real} could not be read for glob pattern ${globPath}, so it is covered whole, whatever ${short} leads to: ${first}`,
        );
        unread(first);
      }
      return answer;
    }
  };
  type LinkTarget = { isDirectory: boolean; real: string; unread: boolean } | "absent" | "uninspectable";
  const linkTargets = new Map<string, LinkTarget>();
  const linkTargetOf = (linkPath: string, realLinkPath: string): LinkTarget => {
    const cached = linkTargets.get(realLinkPath);
    if (cached !== undefined) return cached;
    let target: LinkTarget;
    try {
      let unread = false;
      const found = onRealPath(
        realLinkPath,
        linkPath,
        (p) => ({
          isDirectory: fs.statSync(p).isDirectory(),
          real: realPathOf(p),
        }),
        isAbsenceErrno,
        () => (unread = true),
      );
      target = { ...found, unread };
    } catch (err) {
      target = isAbsenceErrno(err) ? "absent" : "uninspectable";
    }
    linkTargets.set(realLinkPath, target);
    return target;
  };
  /** An entry of the directory `real`, listed under the name `listedAs`, with
   *  its type. Some file systems list names without one (some NFS and FUSE
   *  mounts, XFS with ftype=0). Every `is…()` of such an entry answers false,
   *  and taken at its word a directory would be passed over with all the
   *  pattern matches beneath it. So it is asked for, at the cost of one call;
   *  an entry that was listed with a type costs none. */
  const withType = (entry: fs.Dirent, listedAs: string, real: string): GlobWalkEntry => {
    if (
      entry.isFile() ||
      entry.isDirectory() ||
      entry.isSymbolicLink() ||
      entry.isFIFO() ||
      entry.isSocket() ||
      entry.isCharacterDevice() ||
      entry.isBlockDevice()
    ) {
      return entry;
    }
    const { name } = entry;
    const spelled = path.join(listedAs, name);
    let type = "other";
    try {
      const stats = fs.lstatSync(spelled);
      if (stats.isDirectory()) type = "directory";
      else if (stats.isSymbolicLink()) type = "link";
    } catch {
      try {
        // Where it leads can still tell: only a link leads away from its place.
        const isDirectory = fs.statSync(spelled).isDirectory();
        if (realPathOf(spelled) !== path.join(real, name)) type = "link";
        else if (isDirectory) type = "directory";
      } catch (err) {
        // Only links make a circle. One that is not there is gone since it was
        // listed, which leaves its name to be matched: kept, that denies no
        // less than a listing made a moment later. Any other may be a
        // directory, and is taken for one whose listing has failed: it is not
        // gone into, and is denied whole where the pattern reaches beneath it.
        const code = codeOf(err);
        if (code === "ELOOP") type = "link";
        else if (code !== "ENOENT") {
          type = "directory";
          listings.set(path.join(real, name), err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
    return {
      name,
      isDirectory: () => type === "directory",
      isSymbolicLink: () => type === "link",
    };
  };
  const listEntries = (spelling: string, real: string) =>
    fs.readdirSync(spelling, { withFileTypes: true }).map((entry) => withType(entry, spelling, real));
  const baseSpelling = baseDir;
  let baseReal = baseSpelling;
  try {
    baseReal = realPathOf(baseSpelling);
  } catch {
    // Not there, or a component of it cannot be resolved: list the spelling.
  }
  walk.baseLocation = baseReal;
  pending.push({
    dir: baseSpelling,
    real: baseReal,
    short: baseSpelling.length < baseReal.length ? baseSpelling : baseReal,
    positions: (fromRoot ? [""] : (anchor === undefined ? baseDir : baseDirBelowAnchor).split("/")).reduce(positions.next, positions.start),
  });
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    const { dir, real } = frame;
    const record = records.get(real) ?? {
      listedFor: new Set<number>(),
    };
    records.set(real, record);
    // What a position finds beneath a directory does not depend on the
    // others it came with, so only the ones new to this directory are taken.
    const fresh = frame.positions.filter((p) => !record.listedFor.has(p));
    if (fresh.length === 0) continue;
    yield;
    // Once. What one pattern denies is denied for the whole configuration, so
    // what the short name listed is kept for the next pattern, together with
    // the failure of the real path: each pattern that reads it denies the
    // directory whole, and a walk from the root refuses it.
    const denyWhole = () => {
      if (record.unlisted) return;
      record.unlisted = true;
      walk.unlisted.push(dir);
      if (real !== dir) walk.realOf.set(dir, real);
    };
    let entries: GlobWalkEntry[] | undefined;
    try {
      const known = listings.get(real);
      if (known instanceof Error) throw known;
      if (known === undefined) {
        let realPathError: unknown;
        let unread = false;
        entries = onRealPath(
          real,
          frame.short,
          (p) => listEntries(p, real),
          (err) => codeOf(err) === "ENOENT",
          (err) => {
            unread = true;
            realPathError = err;
            denyWhole();
          },
        );
        listings.set(real, unread ? { entries, realPathError } : entries);
      } else if (Array.isArray(known)) {
        entries = known;
      } else {
        log.debug(
          `[Sandbox] ${real} could not be read for glob pattern ${globPath}, so it is covered whole: ${known.realPathError}`,
        );
        denyWhole();
        entries = known.entries;
      }
    } catch (err) {
      const errorCode = codeOf(err);
      log.debug(`[Sandbox] Error listing ${dir} for glob pattern ${globPath}: ${err}`);
      if (errorCode !== "ENOENT") {
        // Kept, or every pattern would try the directory again: one that
        // would have cleared meanwhile hides more. An absence is not kept. It
        // is the one answer that denies nothing, so each pattern asks, under
        // each name. Nor is anything kept in a walk's own map: there a second
        // name for the directory still gets its try (see `listedFor`).
        if (opts.listings !== undefined) {
          listings.set(real, err instanceof Error ? err : new Error(String(err)));
        }
        denyWhole();
      }
    }
    if (fromRoot && record.unlisted) {
      throw new Error(`Cannot resolve Linux container read deny from ${dir}: ${globPath}`);
    }
    if (entries === undefined) continue;
    for (const p of fresh) record.listedFor.add(p);
    for (const entry of entries) {
      // Nearly every entry of a large tree: a plain file the pattern does not
      // match, which nothing below records. A pattern that splits is matched
      // by name, so no path need be spelled to find that out.
      if (
        positions.splits &&
        !entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !positions.matches(fresh, entry.name, "")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      const realPath = path.join(real, entry.name);
      // A pattern that does not split is matched by its whole spelling, and
      // beneath an anchor that is the spelling from the anchor on. It is never
      // listed through a link, so every path it sees starts with the anchor.
      const spelled = toForwardSlashes(fullPath);
      const candidate = anchor !== undefined && spelled.startsWith(anchor) ? spelled.slice(anchor.length) : spelled;
      const isMatch = positions.matches(fresh, entry.name, candidate);
      if (isMatch) {
        walk.matches.push(fullPath);
      }
      if (entry.isDirectory()) {
        const beneath = positions.next(fresh, entry.name);
        const isDirectoryMatch =
          opts.withDirectoryForm === true && positions.matchesDirectoryForm(fresh, entry.name, candidate);
        if (isDirectoryMatch) walk.directoryMatches.push(fullPath);
        if ((isMatch || isDirectoryMatch) && realPath !== fullPath) {
          walk.realOf.set(fullPath, realPath);
        }
        if (beneath.length > 0) {
          pending.push({
            dir: fullPath,
            real: realPath,
            short: path.join(frame.short, entry.name),
            positions: beneath,
          });
        }
        continue;
      }
      if (!entry.isSymbolicLink()) {
        if (isMatch && realPath !== fullPath) {
          walk.realOf.set(fullPath, realPath);
        }
        continue;
      }
      walk.symlinks.add(fullPath);
      // Only the read-deny expansion lists through a symlinked directory: it
      // has to cover what the pattern reaches by every name. The allowRead
      // expansion and the Windows ACL stamp take the link itself and stop
      // there, as the allow bind and the ACL they feed do — Windows does not
      // follow reparse points at all.
      if (!opts.followSymlinkedDirectories) continue;
      const isDirectoryFormCandidate =
        opts.withDirectoryForm === true && positions.matchesDirectoryForm(fresh, entry.name, candidate);
      // A pattern that does not split is not listed through a link: no two
      // names for a directory can be told apart, so none but its own is
      // listed. A link that is itself a match still denies what it leads to.
      const beneath = positions.splits ? positions.next(fresh, entry.name) : [];
      if (!isMatch && !isDirectoryFormCandidate && beneath.length === 0) {
        continue;
      }
      const shortPath = path.join(frame.short, entry.name);
      const target = linkTargetOf(shortPath, realPath);
      if (target === "absent") continue;
      const unread = target === "uninspectable" || target.unread;
      if (fromRoot && (unread || (target.real === "/" && (isMatch || isDirectoryFormCandidate)))) {
        throw new Error(`Cannot resolve Linux container read deny through: ${fullPath}`);
      }
      if (unread) {
        // Where it leads is unknown, or known from the short name alone, so it
        // gets no real location — but it is still a match, and a deny
        // expansion covers it under its own spelling.
        walk.uninspectableLinks.add(fullPath);
        if (isDirectoryFormCandidate) walk.directoryMatches.push(fullPath);
      }
      // Nothing is listed through a link that leads nobody knows where.
      if (target === "uninspectable") continue;
      // Where the short name alone says it leads is denied besides: for the
      // root, as for any link to it, the directory that holds the link.
      if (unread && (isMatch || (isDirectoryFormCandidate && target.isDirectory))) {
        walk.matches.push(target.real === "/" ? real : target.real);
      }
      if (isMatch && !unread) walk.realOf.set(fullPath, target.real);
      if (!target.isDirectory) continue;
      if (isDirectoryFormCandidate && !unread) {
        walk.directoryMatches.push(fullPath);
        walk.realOf.set(fullPath, target.real);
      }
      if (beneath.length === 0) continue;
      // A link that leads up — to this directory or above it, or to the
      // walk's base or above it — is not listed through: beneath it is a tree
      // the pattern was never aimed at (`/`, a home directory).
      // From the root every directory is already in scope. Distinct glob positions may still reach different matches
      // through an ancestor link. The records above visit each real directory and position only once, including cycles.
      if (!fromRoot && (isAtOrUnder(real, target.real) || isAtOrUnder(baseReal, target.real))) {
        log.debug(
          `[Sandbox] Not following symlink ${fullPath} -> ${target.real} for glob pattern ${globPath}: it leads back up the tree`,
        );
        continue;
      }
      // The one line that names the link: matches are reported by real path.
      log.debug(`[Sandbox] Following symlink ${fullPath} -> ${target.real} for glob pattern ${globPath}`);
      pending.push({
        dir: target.real,
        real: target.real,
        short: shortPath.length < target.real.length ? shortPath : target.real,
        positions: beneath,
      });
    }
  }
  return walk;
}
const READ_DENY_GLOB_MOUNT_WARN_THRESHOLD = 256;
/** The directory holding `p`, or empty when it is directly under a root. */
function parentOf(p: string) {
  const parent = path.dirname(p);
  return parent === path.parse(p).root ? "" : parent;
}
/**
 * Reduce the places a read-deny glob's matches really live to the ones whose
 * mount changes what the sandbox can read. A location is dropped only when a
 * kept proper ancestor's tmpfs already hides it and no re-exposer sits at the
 * ancestor or between the two.
 */
function collapseReadDenyLocations({
  locations,
  reExposedPaths,
}: {
  locations: Set<string>;
  reExposedPaths: Set<string>;
}) {
  // A proper ancestor is a proper string prefix, so lexicographic order
  // visits every ancestor before its descendants.
  const sorted = [...new Set(locations)].sort();
  const kept = new Set<string>();
  for (const location of sorted) {
    let reExposedBetween = reExposedPaths.has(location);
    let hidden = false;
    for (const ancestor of properAncestors(location)) {
      // A re-exposer at the kept ancestor counts: the deny loop binds it back
      // over the tmpfs, so everything beneath needs its own mount.
      if (reExposedPaths.has(ancestor)) reExposedBetween = true;
      if (kept.has(ancestor)) {
        hidden = true;
        break;
      }
    }
    if (!hidden || reExposedBetween) kept.add(location);
  }
  return kept;
}
/** Expand read-deny masks without hiding paths that an intervening grant re-exposes. */
export function* expandReadDenyGlobLinuxSteps(
  globPattern: string,
  reExposedPaths: readonly string[],
  unlistableDirs: Set<string>,
  opts: Pick<GlobWalkOptions, "anchor" | "listings" | "walkFromRoot"> = {},
): Steps<string[]> {
  const walk = yield* walkGlobPatternSteps(globPattern, {
    withDirectoryForm: true,
    followSymlinkedDirectories: true,
    anchor: opts.anchor,
    listings: opts.listings,
    walkFromRoot: opts.walkFromRoot,
  });
  // Where a path the walk reported really lives: the denyRead loop mounts an
  // entry there, whatever spelling named it.
  const locationOf = (p: string) => walk.realOf.get(p) ?? p;
  // For walks below a literal base, an unlisted directory hides whatever the pattern matches beneath it.
  const candidates = new Set([...walk.matches, ...walk.unlisted]);
  if (walk.directoryMatches.length > 0) {
    // Everything beneath a directory-form match is itself a match (the
    // pattern ends in /**), so a directory with something to deny holds one.
    // An empty one gets no mount: it has nothing to deny, and as a tmpfs it
    // would swallow later writes. Compared where they live, since one
    // spelling of a directory is walked and the matches found through it are
    // reported at their real locations.
    const holdMatches = new Set(walk.matches.map((m) => parentOf(locationOf(m))));
    for (const dir of walk.directoryMatches) {
      // A directory-form match that is a symlink counts in its own right:
      // one the walk did not list through (a link back up the tree, or a
      // further name for a directory already listed) has no match beneath
      // it, yet denies everything it reaches.
      if (holdMatches.has(locationOf(dir)) || walk.symlinks.has(dir)) {
        candidates.add(dir);
      }
    }
  }
  const locations = new Set<string>();
  /** Links kept under their own spelling, which is not where they lead: a
   *  directory denied above one hides the link and not that place, so they
   *  take no part in the collapse. */
  const spelledLinks: string[] = [];
  /** Which spelling first put a location in the list, for the warning below. */
  const namedBy = new Map<string, string>();
  const addLocation = (location: string, candidate: string) => {
    locations.add(location);
    if (!namedBy.has(location)) namedBy.set(location, candidate);
  };
  for (const candidate of candidates) {
    if (walk.symlinks.has(candidate) && !walk.realOf.has(candidate)) {
      if (!walk.uninspectableLinks.has(candidate)) {
        // A link that resolves to nothing denies nothing, and bwrap cannot
        // mount on the link itself.
        log.debug(`[Sandbox Linux] denyRead glob "${globPattern}": ${candidate} does not resolve, skipping`);
        continue;
      }
      // A link whose target is there but cannot be looked at: kept under its
      // own spelling, where the denyRead loop's stand-in rule hides the
      // nearest directory above it that can be inspected.
      log.debug(
        `[Sandbox Linux] denyRead glob "${globPattern}": ${candidate} leads somewhere that cannot be inspected; denying what holds it`,
      );
      spelledLinks.push(candidate);
      continue;
    }
    const location = locationOf(candidate);
    if (location !== "/") {
      addLocation(location, candidate);
      continue;
    }
    // A link to the root. A tmpfs there would wipe every mount placed before
    // it and the pivot would promote it, booting the command on an empty
    // tree, and bwrap cannot mount on the link itself. The nearest directory
    // above the link stands in for it, as for an entry that cannot be
    // inspected — never the root itself.
    const standIn = locationOf(parentOf(candidate));
    if (standIn === "" || standIn === "/") {
      log.debug(
        `[Sandbox Linux] denyRead glob "${globPattern}": ${candidate} resolves to / and nothing but / holds it, skipping`,
      );
      continue;
    }
    log.debug(
      `[Sandbox Linux] denyRead glob "${globPattern}": ${candidate} resolves to /; denying ${standIn}, which holds it, instead`,
    );
    addLocation(standIn, candidate);
  }
  // Allow paths, which reach this backend as names whatever they hold.
  const reExposed = new Set(
    reExposedPaths.flatMap((p) => pathSpellings(normalizePathForSandbox(p, { literal: true }))),
  );
  const mounts = collapseReadDenyLocations({
    locations,
    reExposedPaths: reExposed,
  });
  // Which mounts stand for something the walk could not enumerate: the
  // unlistable directory itself when it survived the collapse, otherwise the
  // kept ancestor that hides it.
  for (const unlisted of walk.unlisted) {
    const location = locationOf(unlisted);
    if (mounts.has(location)) {
      unlistableDirs?.add(location);
      continue;
    }
    for (const ancestor of properAncestors(location)) {
      if (mounts.has(ancestor)) {
        unlistableDirs?.add(ancestor);
        break;
      }
    }
  }
  log.debug(
    `[Sandbox Linux] Expanded denyRead glob "${globPattern}": ${walk.matches.length} matches -> ${mounts.size} mounts`,
  );
  for (const mount of mounts) {
    // A matched link decides what is hidden for the whole sandbox: a
    // `certs/*` entry pointing at a database directory mounts a tmpfs over
    // that directory, not over anything the pattern names.
    if (walk.baseLocation !== "" && !isAtOrUnder(mount, walk.baseLocation)) {
      log.debug(
        `[Sandbox Linux] denyRead glob "${globPattern}" hides ${mount}, outside ${walk.baseLocation}: reached through ${namedBy.get(mount) === mount ? "a symlinked directory" : namedBy.get(mount)}`,
      );
    }
  }
  if (mounts.size > READ_DENY_GLOB_MOUNT_WARN_THRESHOLD) {
    log.debug(
      `[Sandbox Linux] denyRead glob "${globPattern}" still needs ${mounts.size} mounts after collapsing ` +
        `(threshold ${READ_DENY_GLOB_MOUNT_WARN_THRESHOLD}); each is a separate bwrap mount at sandbox start. ` +
        `Prefer denying the enclosing directories.`,
    );
  }
  return [...mounts, ...spelledLinks].sort();
}
