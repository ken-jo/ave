import { accessSync, type BigIntStats, constants, type Dir, type Dirent, existsSync, lstatSync, opendirSync, openSync, readdirSync, readlinkSync, realpathSync, type Stats, statSync } from "node:fs";
import { resolve, sep, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type DriveIdentity, type DriveOperation, inspectLocalWindowsDrive, inspectWindowsDriveIdentity, queryDriveIdentity } from "./windows-drive-locality.js";
import { windowsPathKindHelperTimeoutIn } from "./windows-paths/path-kind-errors.js";
import { classifyWindowsSpelling, normalizeWindowsPathSpelling, windowsVolumeRoot } from "./windows-paths/spelling.js";

/*
 * The one place the path boundary looks anything up. A lookup takes a verdict, and a verdict comes only from
 * `classifyWindowsSpelling` and, for a drive, a mapping read in the current decision:
 *   - an entry verdict (`admitLocalPath`) admits a lookup that does not follow the last name (lstat, readlink);
 *   - a route verdict (`admitLocalRoute`) walks the path from its volume root, re-admitting every link target and every
 *     parent a lookup answers with, and admits any lookup of the path or an ancestor (`admitRouteAncestor`).
 * A share, device, ambiguous or unproven spelling is refused (`ENETWORKSHAREPATH`) before anything is opened, and so is a
 * walk that cannot finish. A verdict serves only the decision that issued it.
 *
 * A decision computes and returns what it found; authority-bearing live state (grants, allow-lists, revocations) is
 * changed after it returns, so a failed drive query, which fails the whole decision at its exit, never leaves a
 * half-applied change behind. A failed drive query poisons its decision: a catch that turns lookup errors into "no
 * answer" calls `rethrowLocalityFailure` first, and nothing filesystem-backed runs on the poisoned decision afterwards.
 * Windows filesystem facts are never memoized across decisions.
 */

class Decision {
  readonly drives = new Map<string, DriveIdentity>();
  failure?: { error: unknown; drive: string };
  readonly memos = new Map<object, Map<string, unknown>>();
  /** What `withSharedLookups` read in this decision, by lookup and exact path. "Nothing there" is an answer too. */
  readings = new Map<string, { value: unknown } | { error: unknown }>();
  sharesLookups = false;
  /** How many shared lookups got no answer. */
  unanswered = 0;
  // A decision opened by a single lookup outside any running decision; it serves only the synchronous run that opened it.
  open = true;
  constructor(readonly detached = false, readonly resourcePath?: string, readonly inspectedDrive?: string) {}

  close(): void {
    this.open = false;
    this.drives.clear();
    for (const memo of this.memos.values()) memo.clear();
    this.memos.clear();
    this.readings.clear();
  }

  assertUsable(): void {
    if (this.failure !== undefined) throw this.failure.error;
  }
}

let active: Decision | undefined;
const driveQueryFailures = new WeakMap<object, string>();
const ownerMemos = new WeakMap<object, Map<string, unknown>>();

/** Whether `error` is a failed drive query: no fallback, default or provider path may stand in for its decision. */
export function isLocalityFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && driveQueryFailures.has(error);
}

export function localityFailureAffectsPath(error: unknown, path: string): boolean {
  const spelling = classifyWindowsSpelling(path, "win32");
  return spelling.kind === "local-drive" && typeof error === "object" && error !== null &&
    driveQueryFailures.get(error) === spelling.drive;
}

/** For a catch that maps lookup errors to "no answer": a failed drive query, or any error inside a failed decision, propagates. */
export function rethrowLocalityFailure(error: unknown): void {
  if (isLocalityFailure(error)) throw error;
  active?.assertUsable();
}

/** A single synchronous judgment with an explicit helper resource path. */
export type LocalityDecision = object;

export function openLocalityDecision(resourcePath?: string): LocalityDecision {
  return new Decision(false, resourcePath);
}

/** The drive whose failed probe poisoned this decision, for diagnostics only. */
export function failedLocalityDrive(decision: LocalityDecision): string | undefined {
  if (!(decision instanceof Decision)) throw new TypeError("Unknown locality decision");
  return decision.failure?.drive;
}

/**
 * A yes/no judgment for a caller that has no decision of its own (a timer, an event callback): a failed drive query
 * answers no. Inside a running decision the failure propagates to that decision instead.
 */
export function judgeOrRefuse(judge: () => boolean): boolean {
  if (active !== undefined) return withLocalityDecision(judge);
  try {
    return withLocalityDecision(judge);
  } catch (error) {
    if (isLocalityFailure(error)) return false;
    throw error;
  }
}

/** Propagate a failed drive query before continuing with native filesystem work. */
export function assertLocalityDecisionUsable(): void {
  active?.assertUsable();
}

/** Reuse an enclosing synchronous judgment or open a fresh one. */
export function withLocalityDecision<T>(fn: () => T, decision?: LocalityDecision): T {
  const chosen = decision ?? active ?? new Decision();
  if (process.platform !== "win32") {
    if (!(chosen instanceof Decision)) throw new TypeError("Unknown locality decision");
    if (chosen === active) return fn();
    const previous = active;
    active = chosen;
    try {
      const result = fn();
      if (typeof (result as { then?: unknown } | null)?.then === "function") throw new Error("A locality decision cannot span an await");
      return result;
    } finally {
      active = previous;
      if (previous === undefined) chosen.readings.clear();
    }
  }
  if (!(chosen instanceof Decision) || chosen.detached || !chosen.open || (active !== undefined && chosen !== active)) {
    throw new TypeError("Invalid locality decision");
  }
  chosen.assertUsable();
  const previous = active;
  active = chosen;
  try {
    const result = fn();
    chosen.assertUsable();
    if (typeof (result as { then?: unknown } | null)?.then === "function") throw new Error("A locality decision cannot span an await");
    return result;
  } catch (error) {
    // Whatever a failed decision throws carries its failure, however a lookup wrapped it.
    if (chosen.failure !== undefined && typeof error === "object" && error !== null) driveQueryFailures.set(error, chosen.failure.drive);
    throw error;
  } finally {
    active = previous;
    if (previous === undefined) chosen.close();
  }
}

function withLookupSharing<T>(shares: boolean, fn: () => T): T {
  return withLocalityDecision(() => {
    const decision = currentDecision();
    const previous = decision.sharesLookups;
    decision.sharesLookups = shares;
    try { return fn(); }
    finally { decision.sharesLookups = previous; }
  });
}

/**
 * Runs `fn` with each lstat, readlink, realpath and existence lookup of a path made once: a repeat within the same decision
 * gets the first answer, or that nothing is there. A lookup that failed otherwise is made again by the next asker. Every
 * rule still runs in full, and nothing read here outlives the decision.
 */
export function withSharedLookups<T>(fn: () => T): T {
  return withLookupSharing(true, fn);
}

/**
 * `withSharedLookups` for `fn` alone: it starts with nothing read, and what it read is forgotten when it returns. Inside
 * `withSharedLookups` it is part of that.
 */
export function withLookupsSharedOnce<T>(fn: () => T): T {
  return withLocalityDecision(() => {
    const decision = currentDecision();
    if (decision.sharesLookups) return fn();
    const previous = decision.readings;
    decision.readings = new Map();
    try { return withSharedLookups(fn); }
    finally { decision.readings = previous; }
  });
}

/**
 * What `make` works out from shared lookups, made once and kept beside the readings it came from, so it ends with them. It
 * is not kept when a lookup in it got no answer. Without sharing, each call makes it anew.
 */
export function keptWithSharedLookups<T>(name: string, make: () => T): T {
  return withLocalityDecision(() => {
    const decision = currentDecision();
    if (!decision.sharesLookups) return withLookupsSharedOnce(make);
    const key = `kept\0${name}`;
    const earlier = decision.readings.get(key);
    if (earlier !== undefined && "value" in earlier) return earlier.value as T;
    const { unanswered } = decision;
    const value = make();
    if (decision.unanswered === unanswered) decision.readings.set(key, { value });
    return value;
  });
}

/** Runs `fn` on live lookups inside `withSharedLookups`: for opening a file, and for a value kept beyond the decision. */
export function withLiveLookups<T>(fn: () => T): T {
  return withLookupSharing(false, fn);
}

function lookup<T>(name: string, verdict: LocalPathVerdict, route: boolean, read: (path: string) => T): T {
  const path = use(verdict, route);
  const decision = verdict.decision as Decision;
  return decision.sharesLookups ? sharedReading(decision, name, path, read) : read(path);
}

/** POSIX only: the reading that found a folder above `path` absent, which is the answer for everything below it too. */
function absentAbove(decision: Decision, path: string): { error: unknown } | undefined {
  if (process.platform === "win32") return undefined;
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
    const above = decision.readings.get(`realpath\0${path.slice(0, end)}`);
    if (above !== undefined) return "error" in above && (above.error as NodeJS.ErrnoException).code === "ENOENT" ? above : undefined;
  }
  return undefined;
}

function sharedReading<T>(decision: Decision, name: string, path: string, read: (path: string) => T): T {
  const key = `${name}\0${path}`;
  let reading = decision.readings.get(key);
  if (reading === undefined) {
    reading = name === "realpath" ? absentAbove(decision, path) : undefined;
    if (reading === undefined) {
      try { reading = { value: read(path) }; }
      catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // A circle of links proves that nothing is behind it, as a missing entry does.
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
          decision.unanswered++;
          throw error;
        }
        reading = { error };
      }
    }
    decision.readings.set(key, reading);
  }
  if ("error" in reading) throw reading.error;
  return reading.value as T;
}

/**
 * The native realpath of a POSIX path, for the container policy builders that hold no verdict. Inside `withSharedLookups`
 * it is the same one reading that `localFs.realpathNative` gives for the path.
 */
export function posixRealpath(path: string): string {
  return active?.sharesLookups ? sharedReading(active, "realpath", path, (spelled) => realpathSync.native(spelled)) : realpathSync.native(path);
}

function currentDecision(): Decision {
  if (active !== undefined) {
    active.assertUsable();
    return active;
  }
  const decision = new Decision(true);
  queueMicrotask(() => { decision.close(); });
  return decision;
}

/** A memo owned by `owner` that lives as long as the current decision; outside a running decision every call gets a fresh one. */
export function decisionMemo<V>(owner: object): Map<string, V> {
  const decision = currentDecision();
  let memo = decision.memos.get(owner);
  if (memo === undefined) {
    memo = new Map();
    decision.memos.set(owner, memo);
  }
  return memo as Map<string, V>;
}

/** Matcher facts live for one Windows decision or for the lifetime of their owner on other hosts. */
export function matcherMemo<V>(owner: object): Map<string, V> {
  if (process.platform === "win32") return decisionMemo<V>(owner);
  let memo = ownerMemos.get(owner);
  if (memo === undefined) {
    memo = new Map();
    ownerMemos.set(owner, memo);
  }
  return memo as Map<string, V>;
}

/** Leave to look up `path` within one decision; only this module issues one. */
export class LocalPathVerdict {
  private constructor(readonly path: string, readonly route: boolean, readonly decision: Decision) {}
  static issue(path: string, route: boolean, decision: Decision): LocalPathVerdict {
    const verdict = new LocalPathVerdict(path, route, decision);
    issued.add(verdict);
    return verdict;
  }
}
const issued = new WeakSet<LocalPathVerdict>();

export interface LocalRoute {
  verdict: LocalPathVerdict;
  /** The physical path the walk reached; undefined when it found a missing name. */
  physical: string | undefined;
  /** The last existing physical component when projecting a missing suffix. */
  existingAncestor?: string;
  /** Whether the walk followed a symbolic link or junction to reach the physical path. */
  followedLink: boolean;
}

function use(verdict: LocalPathVerdict, route: boolean): string {
  const own = active === undefined ? verdict.decision.detached && verdict.decision.open : verdict.decision === active;
  if (!issued.has(verdict) || !own) throw new Error("Filesystem lookup without a verdict of this decision");
  verdict.decision.assertUsable();
  if (route && !verdict.route) throw new Error("Filesystem lookup follows a name its verdict did not walk");
  return verdict.path;
}

function refused(path: string, reached?: string): Error {
  return Object.assign(new Error(`Shell path requires network or device authority: ${path}`), {
    code: "ENETWORKSHAREPATH", path, ...(reached === undefined ? {} : { reached }),
  });
}

/** A lookup that cannot finish proves nothing: its path takes the opaque spelling, as an unproven drive does. */
export function unprovenLookup(at: string, rest: readonly string[], error: unknown): Error {
  const marker = `\\\\?\\GLOBALROOT\\??\\${at.replace(/^\\\\\?\\/u, "")}`;
  return Object.assign(refused(marker, [marker.replace(/[\\/]+$/u, ""), ...rest].join("\\")), { cause: error, incomplete: true });
}

/** Refuses a spelling that names no local drive path; returns its drive when it names one. */
function refuseSpelling(path: string): string | undefined {
  const spelling = classifyWindowsSpelling(path, "win32");
  if (spelling.kind === "local-drive") return spelling.drive;
  // A host-path simulation of Windows keeps its own roots; on Windows an unanchored path would borrow the current one.
  if (spelling.kind === "unanchored" && sep !== "\\") return undefined;
  throw refused(path);
}

function driveIdentity(drive: string, decision: Decision): DriveIdentity {
  decision.assertUsable();
  let identity = decision.drives.get(drive);
  if (identity === undefined) {
    if (decision.inspectedDrive !== undefined && drive !== decision.inspectedDrive) throw refused(drive);
    try {
      identity = decision.resourcePath === undefined
        ? queryDriveIdentity(drive)
        : queryDriveIdentity(drive, decision.resourcePath);
      if (!identity.local && identity.unavailable !== undefined) {
        const inTime = windowsPathKindHelperTimeoutIn(identity.unavailable) ? " in time" : "";
        throw Object.assign(refused(identity.root), {
          message: `Ave could not check${inTime} whether drive ${drive} is on this computer, so it did not use it.`,
          cause: identity.unavailable,
        });
      }
    } catch (error) {
      if (typeof error === "object" && error !== null) driveQueryFailures.set(error, drive);
      decision.failure = { error, drive };
      throw error;
    }
    decision.drives.set(drive, identity);
  }
  return identity;
}

/** Capture every drive used by the scan, including drives first reached through a link or a candidate path. */
export function captureDriveLocality(): () => boolean {
  const scanned = currentDecision();
  const snapshot = [...scanned.drives];
  return () => {
    const fresh = currentDecision();
    if (fresh === scanned || fresh.detached) throw new Error("Drive locality recheck requires a fresh decision");
    // Observe every drive even after a mismatch, so query failures still propagate.
    const observed = snapshot.map(([drive]) => driveIdentity(drive, fresh));
    return snapshot.every(([, identity], index) => isDeepStrictEqual(identity, observed[index]));
  };
}

/**
 * Refuses `path` unless it names a local drive path. The refusal reaches the spelling and then `rest`; a mapped drive's
 * spelling is what it maps to.
 */
function proveSpelling(path: string, decision: Decision, rest: readonly string[] = []): void {
  let drive: string | undefined;
  try { drive = refuseSpelling(path); }
  catch (error) { throw Object.assign(error as Error, { reached: [path.replace(/[\\/]+$/u, ""), ...rest].join("\\") }); }
  if (drive === undefined || sep !== "\\") return;
  const identity = driveIdentity(drive, decision);
  if (identity.local) return;
  const components = path.replace(/^[\\/]{2}\?[\\/]/u, "").slice(3).split(/[\\/]+/u).filter(Boolean);
  throw refused(identity.root, [identity.root.replace(/[\\/]+$/u, ""), ...components, ...rest].join("\\"));
}

/** Whether drive `drive` (`X:`) exists in this decision: a local volume, or a mapping nothing has proved local. */
export function localDriveExists(drive: string): boolean {
  const identity = driveIdentity(drive.toUpperCase(), currentDecision());
  return identity.local || !identity.absent;
}

/** An entry verdict: `path` may be inspected without following its last name. Its parents are the caller's to prove. */
export function admitLocalPath(path: string): LocalPathVerdict {
  const decision = currentDecision();
  if (process.platform === "win32") proveSpelling(path, decision);
  return LocalPathVerdict.issue(path, false, decision);
}

/** A share spelling or a direct drive mapping, established without opening any path. */
export function windowsSharePath(path: string): string | undefined {
  const spelling = classifyWindowsSpelling(path, "win32");
  if (spelling.kind === "share") {
    const share = win32.normalize(spelling.extended ? `\\\\${path.slice(8)}` : path);
    return !spelling.loopback && /^\\\\[^\\]+\\[^\\]+/u.test(share) ? share : undefined;
  }
  if (spelling.kind !== "local-drive" || spelling.drive === undefined) return undefined;
  const identity = driveIdentity(spelling.drive, currentDecision());
  if (identity.local || classifyWindowsSpelling(identity.root, "win32").kind !== "share") return undefined;
  return win32.join(identity.root, win32.normalize(spelling.driveAlias ?? path).slice(3));
}

function shareContains(root: string, path: string): boolean {
  const relative = win32.relative(root, path);
  return relative === "" || (relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative));
}

/** Walk only toward the authorized share root or within it, rechecking every link before following its target. */
export function admitShareHop(path: string, root: string): string | undefined {
  if (windowsSharePath(path) !== path || windowsSharePath(root) !== root || !shareContains(root, path)) return undefined;
  const decision = currentDecision();
  const base = win32.parse(root).root;
  const walk = (target: string, depth: number): string | undefined => {
    if (depth > MAX_FILESYSTEM_SYMLINK_HOPS || !shareContains(root, target)) return undefined;
    const pieces = target.slice(base.length).split("\\").filter(Boolean);
    let parent = base;
    for (const [index, piece] of pieces.entries()) {
      const candidate = win32.join(parent, piece);
      const verdict = LocalPathVerdict.issue(candidate, false, decision);
      const found = localFs.lstat(verdict);
      if (found === undefined) return win32.join(candidate, ...pieces.slice(index + 1));
      if (found.isSymbolicLink()) {
        const link = localFs.readlink(verdict);
        const classified = classifyWindowsSpelling(link, "win32");
        const relative = classified.kind === "unanchored" && !/^(?:[\\/]|[A-Za-z]:)/u.test(link);
        const next = windowsSharePath(relative ? win32.resolve(parent, link) : link);
        if (next === undefined || !shareContains(root, next)) return undefined;
        return walk(win32.join(next, ...pieces.slice(index + 1)), depth + 1);
      }
      if (!found.isDirectory() && index + 1 < pieces.length) return undefined;
      parent = candidate;
    }
    return parent;
  };
  return walk(path, 0);
}

export interface LocalFilesystemFacts {
  knownPath: (path: string) => { canonical: string; missing: boolean } | undefined;
  onLocalPath: (path: string, canonical: string, missing: boolean, followedLink: boolean) => void;
}

export const MAX_FILESYSTEM_SYMLINK_HOPS = 64;

/**
 * A route verdict for `path` after a walk from its volume root. `projectMissing` continues a missing name lexically and
 * reports the projected physical path.
 */
export function admitLocalRoute(path: string, options: {
  platform?: NodeJS.Platform; maxSymlinkHops?: number; facts?: LocalFilesystemFacts; projectMissing?: boolean; rejectDanglingLink?: boolean;
} = {}): LocalRoute {
  const decision = currentDecision();
  const route = (options.platform ?? process.platform) === "win32"
    ? walkWindowsRoute(path, decision, options.maxSymlinkHops ?? MAX_FILESYSTEM_SYMLINK_HOPS, options.facts, options.projectMissing === true, options.rejectDanglingLink === true)
    : { physical: path, followedLink: false };
  return { verdict: LocalPathVerdict.issue(path, true, decision), ...route };
}

/**
 * A route verdict for an ancestor of a walked path. An ancestor the walk passed through, as Windows normalizes it, is
 * admitted as walked; any other spelling, such as a lexical parent above a `..`, is walked first.
 */
export function admitRouteAncestor(route: LocalRoute, ancestor: string): LocalPathVerdict {
  use(route.verdict, true);
  const decision = route.verdict.decision as Decision;
  if (process.platform === "win32") {
    const fold = (value: string) => resolve(value).toLowerCase().replace(/[\\/]+$/u, "");
    const walked = fold(route.verdict.path);
    const prefix = fold(ancestor);
    if (walked !== prefix && !walked.startsWith(`${prefix}${sep}`)) walkWindowsRoute(ancestor, decision, MAX_FILESYSTEM_SYMLINK_HOPS, undefined, false);
  }
  return LocalPathVerdict.issue(ancestor, true, decision);
}

function walkWindowsRoute(
  path: string, decision: Decision, maxSymlinkHops: number, facts: LocalFilesystemFacts | undefined, projectMissing: boolean,
  rejectDanglingLink = false,
): Pick<LocalRoute, "physical" | "followedLink" | "existingAncestor"> {
  let hops = 0;
  let projectedMissing = false;
  let existingAncestor: string | undefined;
  const entry = (candidate: string) => LocalPathVerdict.issue(candidate, false, decision);
  const routed = (candidate: string) => LocalPathVerdict.issue(candidate, true, decision);
  const reachedPastLink = (error: unknown, rest: readonly string[]): unknown => {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENETWORKSHAREPATH" || !("path" in error)) return error;
    const reached = String("reached" in error ? error.reached : error.path);
    return Object.assign(error, { reached: rest.length === 0 ? reached : [reached.replace(/[\\/]+$/u, ""), ...rest].join("\\") });
  };
  const unproven = unprovenLookup;
  const walk = (absolute: string): string | undefined => {
    refuseSpelling(absolute);
    // Normalize the accepted device spelling before deriving or slicing its root.
    const normalized = (sep === "\\" ? normalizeWindowsPathSpelling(absolute) : win32.normalize(absolute))
      .replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "");
    const root = sep === "\\" ? windowsVolumeRoot(normalized) : win32.parse(normalized).root;
    const components = normalized.slice(root.length).split(/[\\/]+/u).filter(Boolean);
    // A drive letter can name a share. Its mapping, read without opening the drive, decides before any lookup.
    proveSpelling(root, decision, components);
    const complete = facts?.knownPath(normalized);
    if (complete !== undefined) {
      if (complete.missing) return undefined;
      // A recorded identity is a spelling like any other: its drive is proven in this decision before it serves.
      proveSpelling(complete.canonical, decision);
      return complete.canonical;
    }
    let lexicalParent = root;
    let remaining = 0;
    let known = facts?.knownPath(root);
    while (known !== undefined && !known.missing && remaining < components.length) {
      const prefix = win32.join(lexicalParent, components[remaining] as string);
      const next = facts?.knownPath(prefix);
      if (next === undefined) break;
      lexicalParent = prefix;
      known = next;
      remaining++;
    }
    if (known?.missing) return undefined;
    let physicalParent: string;
    if (known !== undefined) physicalParent = known.canonical;
    else {
      try { physicalParent = localFs.realpathNative(routed(root)); }
      catch (error) {
        if (missingEntry(error) && !projectMissing) return undefined;
        throw unproven(root, components, error);
      }
    }
    const pending = components.slice(remaining);
    // A lookup that answers with another spelling re-enters the boundary: a share, a device or another drive.
    proveSpelling(physicalParent, decision, pending);
    if (projectMissing) existingAncestor = physicalParent;
    facts?.onLocalPath(lexicalParent, physicalParent, false, hops !== 0);
    for (const [index, component] of pending.entries()) {
      if (component === ".") continue;
      if (component === "..") { physicalParent = win32.dirname(physicalParent); continue; }
      const candidate = win32.join(physicalParent, component);
      const rest = pending.slice(index + 1);
      lexicalParent = win32.join(lexicalParent, component);
      let found: Stats | undefined;
      try { found = localFs.lstat(entry(candidate)); }
      catch (error) {
        if (!missingEntry(error)) throw unproven(candidate, rest, error);
      }
      if (found === undefined) {
        facts?.onLocalPath(lexicalParent, candidate, true, hops !== 0);
        projectedMissing = true;
        return projectMissing ? win32.join(candidate, ...rest) : undefined;
      }
      if (found.isSymbolicLink()) {
        let target: string;
        try { target = localFs.readlink(entry(candidate)); }
        catch (error) { throw unproven(candidate, rest, error); }
        let resolvedTarget: string | undefined;
        try {
          // Only a plain drive or relative target is followed; any share or device target stops the walk at its spelling.
          if (/^[\\/]{2}|^[\\/]\?\?[\\/]/u.test(target)) throw refused(target);
          const effectiveTarget = win32.resolve(physicalParent, target);
          if (++hops > maxSymlinkHops) throw unproven(candidate, [], new Error("Filesystem path exceeds the component limit"));
          // A local spelling can itself contain links. Inspect that entire chain before a lookup may follow this entry.
          resolvedTarget = walk(effectiveTarget);
        } catch (error) {
          throw reachedPastLink(error, rest);
        }
        if (resolvedTarget === undefined || (rejectDanglingLink && projectedMissing)) return undefined;
        if (projectMissing) physicalParent = resolvedTarget;
        else {
          try { physicalParent = localFs.realpathNative(routed(candidate)); }
          catch (error) { throw unproven(candidate, rest, error); }
        }
      } else if (projectMissing || facts) {
        // The physical parent and this non-link entry establish the next parent. Facts consumers match on the
        // canonical spelling, so expand 8.3 aliases and casing; other callers keep the input spelling.
        // A step that cannot be canonicalized proves no identity; it is never recorded as one.
        try { physicalParent = localFs.realpathNative(routed(candidate)); }
        catch (error) { throw unproven(candidate, rest, error); }
      } else physicalParent = candidate;
      proveSpelling(physicalParent, decision, rest);
      if (projectMissing && !projectedMissing) existingAncestor = physicalParent;
      facts?.onLocalPath(lexicalParent, physicalParent, false, hops !== 0);
    }
    return physicalParent;
  };
  const physical = walk(path);
  return { physical, followedLink: hops !== 0, ...(existingAncestor === undefined ? {} : { existingAncestor }) };
}

function missingEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export type LocalEntry = Dirent;

/** Lookups, each of the path its verdict names. */
export const localFs = {
  access(verdict: LocalPathVerdict, mode: number): void {
    accessSync(use(verdict, true), mode);
  },
  requireSearchAccess(verdict: LocalPathVerdict): void {
    localFs.access(verdict, constants.X_OK);
  },
  lstat(verdict: LocalPathVerdict): Stats | undefined {
    return lookup("lstat", verdict, false, path => lstatSync(path, { throwIfNoEntry: false }));
  },
  lstatBigint(verdict: LocalPathVerdict): BigIntStats | undefined {
    return lstatSync(use(verdict, false), { bigint: true, throwIfNoEntry: false });
  },
  readlink(verdict: LocalPathVerdict): string {
    return lookup("readlink", verdict, false, path => readlinkSync(path));
  },
  realpath(verdict: LocalPathVerdict): string {
    return realpathSync(use(verdict, true));
  },
  realpathNative(verdict: LocalPathVerdict): string {
    return lookup("realpath", verdict, true, path => realpathSync.native(path));
  },
  stat(verdict: LocalPathVerdict): Stats {
    return statSync(use(verdict, true));
  },
  statBigint(verdict: LocalPathVerdict): BigIntStats {
    return statSync(use(verdict, true), { bigint: true });
  },
  exists(verdict: LocalPathVerdict): boolean {
    return lookup("exists", verdict, true, path => existsSync(path));
  },
  readdir(verdict: LocalPathVerdict): string[] {
    return readdirSync(use(verdict, true));
  },
  entries(verdict: LocalPathVerdict): Dirent[] {
    return readdirSync(use(verdict, true), { withFileTypes: true });
  },
  opendir(verdict: LocalPathVerdict): Dir {
    return opendirSync(use(verdict, true));
  },
  open(verdict: LocalPathVerdict, flags: number): number {
    return openSync(use(verdict, true), flags);
  },
};

/**
 * How the walk of `path` from its volume root ends: `local`, `refused` at a share, device, ambiguous or non-local drive
 * spelling, or `incomplete` at an entry it could not read, which proves neither.
 */
export function routeLocality(path: string): "local" | "refused" | "incomplete" {
  try {
    withLocalityDecision(() => admitLocalRoute(path));
    return "local";
  } catch (error) {
    assertLocalityDecisionUsable();
    const { code, incomplete } = error as { code?: unknown; incomplete?: unknown };
    return code === "ENETWORKSHAREPATH" && incomplete !== true ? "refused" : "incomplete";
  }
}

/** Inspect only the listing's lexical drive asynchronously. Judge the whole batch
 * in one fresh decision (including policy roots and any link targets), close that
 * decision and dispatch the IO in the same turn. No verdict crosses an await. */
export async function dispatchFileListing<T, U>(
  path: string, signal: AbortSignal | undefined, withDrive: DriveOperation, judge: () => T, dispatch: (result: T) => U | Promise<U>,
): Promise<U> {
  signal?.throwIfAborted();
  const spelling = process.platform === "win32" && sep === "\\" ? classifyWindowsSpelling(path) : undefined;
  let decision: Decision | undefined;
  if (spelling?.kind === "local-drive" && spelling.drive) {
    const { drive } = spelling;
    let identity: DriveIdentity;
    try {
      identity = await inspectWindowsDriveIdentity(drive, signal, withDrive);
      if (!identity.local && identity.unavailable) throw identity.unavailable;
    } catch (error) {
      signal?.throwIfAborted();
      if (typeof error === "object" && error !== null) driveQueryFailures.set(error, drive);
      throw error;
    }
    signal?.throwIfAborted();
    decision = new Decision();
    decision.drives.set(drive, identity);
  }
  const result = withDrive(() => withLocalityDecision(judge, decision));
  signal?.throwIfAborted();
  return dispatch(result);
}

/** Inspect one read-only root. The asynchronous mapping check belongs to the
 * lexical drive only. Links to other volumes still require their own live
 * admission in this walk. No verdict survives dispatch or a second await. */
export async function withInspectedLocalRoute<T>(path: string, inspect: () => T): Promise<T> {
  if (process.platform !== "win32") return inspect();
  const drive = refuseSpelling(path);
  if (!drive || !await inspectLocalWindowsDrive(drive)) throw refused(path);
  const decision = new Decision();
  decision.drives.set(drive, { local: true });
  return withLocalityDecision(() => {
    admitLocalRoute(path);
    return inspect();
  }, decision);
}

/**
 * Read-only preflight for paths whose consumer rejects links. A drive check belongs to a
 * single synchronous walk of that drive. Never carry a decision across the next await or
 * fall back to a blocking lookup when a physical spelling points at a different volume.
 * Unproven paths stay undefined. The caller still needs a fresh check at dispatch.
 */
export async function inspectUnlinkedLocalPaths<T>(
  paths: readonly string[], inspect: (path: string, index: number) => T,
): Promise<(T | undefined)[]> {
  if (process.platform !== "win32") return paths.map(inspect);
  const groups = new Map<string, [number, string][]>();
  const result = new Array<T | undefined>(paths.length).fill(undefined);
  for (const [index, path] of paths.entries()) {
    const spelling = classifyWindowsSpelling(path);
    if (spelling.kind !== "local-drive" || !spelling.drive) continue;
    const group = groups.get(spelling.drive);
    if (group) group.push([index, path]);
    else groups.set(spelling.drive, [[index, path]]);
  }
  for (const [drive, group] of groups) {
    if (!await inspectLocalWindowsDrive(drive).catch(() => false)) continue;
    const decision = new Decision(false, undefined, drive);
    decision.drives.set(drive, { local: true });
    withLocalityDecision(() => {
      for (const [index, path] of group) {
        try { admitLocalRoute(path, { maxSymlinkHops: 0 }); }
        catch { continue; }
        result[index] = withLocalityDecision(() => inspect(path, index));
      }
    }, decision);
  }
  return result;
}
