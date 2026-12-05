// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { createLogger } from "../lib/logger.js";
import { globPositions, removeTrailingGlobSuffix } from "./linux-read-deny-glob-pattern.js";
import {
  containsGlobChars,
  expandWindowsEnvRefs,
  globPatternBaseDir,
  isUncPath,
  normalizePathForSandbox,
  stripExtendedPathPrefix,
  toForwardSlashes,
} from "./sandbox-path-spelling.js";
import { realPathOf } from "./sandbox-real-path.js";

const log = createLogger("windows-glob-walk");

export interface WindowsAclWork {
  readonly error: Error;
  visit(): void;
  match(path: string): void;
}

type GlobWalkEntry = Pick<fs.Dirent, "name" | "isDirectory" | "isSymbolicLink">;
type GlobWalkFrame = { dir: string; real: string; short: string; positions: number[] };
type LiteralReading = { glob: false; path: string } | { glob: true; path: string; anchor: string };

export function isAtOrUnder(p: string, dir: string) {
  return p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);
}

function isAbsenceErrno(err: unknown) {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG";
}

export function markedLiteralPath(entry: unknown): string {
  const candidate = entry as { path?: unknown; literal?: unknown };
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    typeof candidate.path !== "string" ||
    candidate.path === "" ||
    candidate.literal !== true
  ) {
    throw new TypeError(
      "A filesystem path entry must be a path, or { path, literal: true }; " +
        `got ${JSON.stringify(entry) ?? String(entry)}`,
    );
  }
  return candidate.path;
}
function expandTilde(p: string) {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) {
    return homedir() + p.slice(1);
  }
  return p;
}

function spelledAbsolute(spelling: string) {
  const onWindows = process.platform === "win32";
  let spelled = spelling;
  if (onWindows) {
    spelled = stripExtendedPathPrefix(expandWindowsEnvRefs(spelled));
    if (isUncPath(spelled)) return undefined;
  }
  const expanded = expandTilde(spelled);
  const absolute =
    expanded === spelled && !path.isAbsolute(spelled) ? path.resolve(process.cwd(), spelled) : expanded;
  return onWindows ? toForwardSlashes(absolute) : absolute.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "");
}

function mayBeThere(p: string) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    return !isAbsenceErrno(err);
  }
}
/**
 * Whether `p` is there and is not a symbolic link, for an allow. Whoever can
 * write the directory that holds `p` can plant a link of that name, and the
 * allow would open what it points at. What cannot be looked at is not there.
 */
function isThereUnlinked(p: string) {
  try {
    return !fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
/** Whether a pattern can be walked beneath `p`, under the rule of `kind`. */
function isDirectoryFor(kind: "allow" | "deny", p: string) {
  try {
    return kind === "allow" ? fs.lstatSync(p).isDirectory() : fs.statSync(p).isDirectory();
  } catch (err) {
    return kind === "deny" && !isAbsenceErrno(err);
  }
}

export function literalReadings(
  spelling: string,
  kind: "allow" | "deny",
  opts: { isPattern: (path: string) => boolean },
): LiteralReading[] {
  const isPattern = opts.isPattern;
  let stripped = removeTrailingGlobSuffix(spelling);
  if (!isPattern(stripped)) {
    // Where `[` and `]` are no pattern syntax (Windows), `<dir>/**` is a
    // pattern by its `/**` alone, and the walk still reads the brackets as a
    // class: the `/**` stays on, as a pattern beneath the directory.
    if (stripped === spelling || !containsGlobChars(stripped)) return [];
    stripped = spelling;
  }
  const spelled = spelledAbsolute(stripped);
  if (spelled === undefined) return [];
  const parts = spelled.split("/");
  const globAt = parts.flatMap((part, i) => (containsGlobChars(part) ? [i] : []));
  const first = globAt[0];
  const last = globAt[globAt.length - 1];
  if (first === undefined || last === undefined) return [];
  const prefix = (i: number) => parts.slice(0, i + 1).join("/") || "/";
  const isThere = kind === "deny" ? mayBeThere : isThereUnlinked;
  let reach = first - 1;
  while (reach < last && isThere(prefix(reach + 1))) reach++;
  if (reach < first) return [];
  const readings: LiteralReading[] = [];
  if (reach === last && (kind === "deny" || restIsUnlinked(last, parts.length - 1, prefix))) {
    readings.push({
      glob: false,
      path: normalizePathForSandbox(stripped, { literal: true }),
    });
  }
  // The tail keeps a trailing separator, which makes a pattern match nothing
  // (`/x/*/`): stripped, an allow spelled so would match every child. The
  // `/**` set aside above goes back on, for the walk's directory form.
  const setAside = stripped === spelling ? "" : "/**";
  for (let n = globAt.length - 2; n >= 0; n--) {
    const at = globAt[n];
    if (at > reach) continue;
    // As far as the directory's own name goes on: up to the next component
    // with glob characters, or to where the disk ends.
    const next = globAt[n + 1];
    let end = Math.min(next - 1, reach);
    while (end >= at && !isDirectoryFor(kind, prefix(end))) end--;
    if (end < at) continue;
    // The walk resolves what the tail spells before its first pattern
    // component: a link there would have an allow list what it points at.
    if (kind === "allow" && !restIsUnlinked(end, next - 1, prefix)) continue;
    const anchor = normalizePathForSandbox(prefix(end), { literal: true });
    readings.push({
      glob: true,
      anchor,
      path: anchor + spelled.slice(prefix(end).length) + setAside,
    });
  }
  return readings;
}
/**
 * Whether no component after `from`, up to `to`, is a symbolic link or
 * beyond looking at. What is not there yet is neither.
 */
function restIsUnlinked(from: number, to: number, prefix: (index: number) => string) {
  for (let i = from + 1; i <= to; i++) {
    try {
      if (fs.lstatSync(prefix(i)).isSymbolicLink()) return false;
    } catch (err) {
      return isAbsenceErrno(err);
    }
  }
  return true;
}

/** List matching paths without descending through junctions or other linked directories. */
export function expandGlobPattern(
  globPath: string,
  opts: { caseInsensitive?: boolean; anchor?: string | undefined; windowsAclWork?: WindowsAclWork | undefined },
): string[] {
  const matches: string[] = [];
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
  const baseDir = anchor === undefined ? patternBaseDir : anchor + baseDirBelowAnchor;
  if (baseDir === "" || baseDir === "/") {
    log.debug(`Glob pattern has no literal directory below the root: ${globPath}`);
    return matches;
  }
  // `s`: a name may hold a line terminator, which `.` alone does not match.
  const flags = opts.caseInsensitive ? "is" : "s";
  const positions = globPositions(normalizedPattern, flags);
  const records = new Map<string, Set<number>>();
  const listings = new Map<string, GlobWalkEntry[] | Error>();
  const pending: GlobWalkFrame[] = [];
  const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
  const work = opts.windowsAclWork;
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
  const listEntries = (spelling: string, real: string): GlobWalkEntry[] => {
    if (!work)
      return fs.readdirSync(spelling, { withFileTypes: true }).map((entry) => withType(entry, spelling, real));
    const directory = fs.opendirSync(spelling);
    try {
      const entries: GlobWalkEntry[] = [];
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        work.visit();
        entries.push(withType(entry, spelling, real));
      }
      return entries;
    } finally {
      directory.closeSync();
    }
  };
  // The base as the filesystem is asked about it: a drive root gets back its
  // separator, since 'C:' on its own names the drive's current directory.
  // The positions are still reached from the base without one.
  const baseSpelling = /^[A-Za-z]:$/.test(baseDir) ? `${baseDir}/` : baseDir;
  let baseReal = baseSpelling;
  try {
    baseReal = realPathOf(baseSpelling);
  } catch {
    // Not there, or a component of it cannot be resolved: list the spelling.
  }
  pending.push({
    dir: baseSpelling,
    real: baseReal,
    short: baseSpelling.length < baseReal.length ? baseSpelling : baseReal,
    positions: (anchor === undefined ? baseDir : baseDirBelowAnchor)
      .split("/")
      .reduce(positions.next, positions.start),
  });
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    const { dir, real, short } = frame;
    const listedFor = records.get(real) ?? new Set<number>();
    records.set(real, listedFor);
    const fresh = frame.positions.filter((position) => !listedFor.has(position));
    if (fresh.length === 0) continue;
    work?.visit();
    let entries: GlobWalkEntry[];
    try {
      const known = listings.get(real);
      if (known instanceof Error) throw known;
      if (known) {
        entries = known;
      } else {
        try {
          entries = listEntries(real, real);
        } catch (first) {
          if (short === real || (work && first === work.error)) throw first;
          try {
            entries = listEntries(short, real);
          } catch (second) {
            if (work && second === work.error) throw second;
            throw codeOf(first) === "ENOENT" && codeOf(second) !== "ENOENT" ? second : first;
          }
        }
        listings.set(real, entries);
      }
    } catch (error) {
      if (work && error === work.error) throw error;
      log.debug(`Error listing ${dir} for glob pattern ${globPath}: ${error}`);
      continue;
    }
    for (const position of fresh) listedFor.add(position);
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
      const candidate =
        anchor !== undefined && spelled.startsWith(anchor) ? spelled.slice(anchor.length) : spelled;
      const isMatch = positions.matches(fresh, entry.name, candidate);
      if (isMatch) {
        work?.match(fullPath);
        matches.push(fullPath);
      }
      if (entry.isDirectory()) {
        const beneath = positions.next(fresh, entry.name);
        if (beneath.length > 0)
          pending.push({
            dir: fullPath,
            real: realPath,
            short: path.join(short, entry.name),
            positions: beneath,
          });
      }
    }
  }
  return matches;
}
