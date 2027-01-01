// Hook hashes require explicit acceptance; new or changed hooks stay quarantined in .disabled. Fresh installs ship an empty protected directory without bootstrapping trust (docs/architecture/permission-policy-design.md).
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve as pathResolve } from "node:path";
import { createLogger } from "../lib/logger.js";
import { bindAveHomeFilesSync, withAveHomeAuthorityLock, writeAveHomeAuthorityFileAsync } from "../shared/ave-home-authority.js";
import type { ScriptHookType } from "./script-hook-types.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { HookSourceKind } from "./hook-source-policy.js";
import { clearHookDisableCause, disabledHookOriginalName, readHookDisableCause, writeHookDisableCause, type HookDisableCause } from "./hook-disable-state.js";

const log = createLogger("hook-discovery");

export interface DiscoveredHook {
  validateTrust?: () => boolean;
  hookSource?: HookSourceKind;
  sourceId?: string;
  path: string;
  fileName: string;
  hookType: ScriptHookType;
  sha256: string;
  size: number;
  // Optional header matcher restricts tool names; absence matches all.
  matcher?: string;
  // Set while nobody can tell whether this hook was accepted: it never runs, and a call it would judge is refused with this text.
  unconfirmed?: string;
}

export type LockfileTrustState = "new" | "changed" | "trusted" | "removed" | "unconfirmed";

export interface LockfileEntry {
  sourceId?: string;
  fileName: string;
  sha256: string;
  // ISO timestamp when first accepted by user.
  acceptedAt: string;
}

export interface LockfileShape {
  trustedProjects?: string[];
  // Bump when the persisted shape changes.
  schemaVersion: 1;
  updatedAt: string;
  hooks: LockfileEntry[];
  // When a damaged list was replaced. A hook that is older than this and has no entry may have been accepted before.
  lostAt?: string;
}

export interface HookList {
  // The accepted hooks; null when nothing was ever accepted, and while `lost`.
  lockfile: LockfileShape | null;
  // The file is there, but its entries are not known: it cannot be read now, or it is damaged.
  lost?: "unreadable" | "damaged";
}

export class HookListUnreadableError extends Error {
  constructor(path: string) {
    super(`The list of accepted hooks cannot be read now: ${path}`);
    this.name = "HookListUnreadableError";
  }
}

export type HookTrustEvent = { kind: "list-damaged" } | { kind: "switched-off"; fileName: string };
let trustListener: ((event: HookTrustEvent) => void) | undefined;

/** What the person is told: hooks also change while the app runs, so the start alone cannot tell it. */
export function setHookTrustListener(listener: ((event: HookTrustEvent) => void) | undefined): void {
  trustListener = listener;
}

export interface HookDiff {
  hook: DiscoveredHook;
  state: LockfileTrustState;
  // Last-known hash from lockfile (only set for `changed` / `removed`).
  previousSha256?: string;
}

// Keep hooks outside the app home so a compromised app cannot mutate its own trust root.
export function defaultHooksDir(): string {
  return pathResolve(homedir(), ".config", "ave", "hooks");
}

export function defaultLockfilePath(): string {
  return pathResolve(defaultHooksDir(), ".lockfile.json");
}

// Rejected hooks remain inspectable in .disabled and cannot run.
export function defaultDisabledDir(): string {
  return pathResolve(defaultHooksDir(), ".disabled");
}

// Discovery requires the supply-chain root to exist with mode 0o700.
export function ensureHooksDirectory(dir: string = defaultHooksDir()): void {
  bindAveHomeFilesSync(dir).mkdir(dir, { recursive: true, mode: 0o700 });
}

function hookTypeFromName(fileName: string): ScriptHookType | null {
  const lower = fileName.toLowerCase();
  if (extname(lower) !== ".sh") return null;
  if (lower.startsWith("pre-")) return "pre";
  if (lower.startsWith("post-")) return "post";
  if (lower.startsWith("perm-")) return "perm";
  return null;
}

function parseMatcher(buf: Buffer): string | undefined {
  // Only scan the first 1KB (the directive must be in the header comment block).
  const head = buf.subarray(0, 1024).toString("utf-8");
  const m = head.match(/^#[\t ]*ave-hook-matcher:[\t ]*([^\r\n]*)/m);
  return m ? m[1].trim() : undefined;
}

function sha256OfFile(path: string): { sha256: string; size: number; matcher?: string } {
  const buf = readFileSync(path);
  return {
    sha256: sha256Hex(buf),
    size: buf.byteLength,
    matcher: parseMatcher(buf),
  };
}

// Matchers made only of these characters are exact names, split on `|` or `,`.
const EXACT_MATCHER = /^[A-Za-z0-9_\- ,|]+$/u;

const HOOK_MATCHER_PATTERN_MAX = 256;
const HOOK_MATCHER_SUBJECT_MAX = 256;

export class HookMatcherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HookMatcherError";
  }
}

// Bound backtracking without changing the regular expression engine.
function validateMatcherRepetition(pattern: string): void {
  let inClass = false;
  let groupDepth = 0;
  let choicePoints = 0;
  let topLevelAlternation = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "\\") {
      if (!inClass && /[1-9k]/u.test(pattern[i + 1] ?? "")) {
        throw new HookMatcherError("matcher backreferences are not supported");
      }
      i += 1;
      continue;
    }
    if (char === "[") inClass = true;
    if (char === "]") inClass = false;
    if (inClass) continue;
    if (char === "(") groupDepth += 1;
    if (char === ")") groupDepth -= 1;
    if (char === "|") {
      if (groupDepth > 0) choicePoints += 1;
      else topLevelAlternation = true;
    }
    const counted = char === "{" ? /^\{\d+(?:,\d*)?\}/u.exec(pattern.slice(i))?.[0] : undefined;
    const quantified = char === "*" || char === "+" || (char === "?" && pattern[i - 1] !== "(") || counted !== undefined;
    if (!quantified) continue;
    if (pattern[i - 1] === ")") {
      throw new HookMatcherError("matcher quantified groups are not supported");
    }
    choicePoints += 1;
    if (counted) {
      if (counted.match(/\d+/gu)!.some((value) => Number(value) > HOOK_MATCHER_SUBJECT_MAX)) {
        throw new HookMatcherError("matcher repetition exceeds subject limit");
      }
      i += counted.length - 1;
    }
    if (pattern[i + 1] === "?") i += 1;
  }
  const limit = pattern.startsWith("^") && !topLevelAlternation ? 3 : 2;
  if (choicePoints > limit) {
    throw new HookMatcherError(`matcher supports at most ${limit} quantified atoms or grouped alternatives`);
  }
}

// Reject invalid matchers instead of silently matching nothing; exact name lists and regular expressions share this contract.
export function hookMatcherError(matcher: string | undefined): string | undefined {
  try {
    compileHookMatcher(matcher);
    return undefined;
  } catch (err) {
    if (!(err instanceof HookMatcherError)) throw err;
    return err.message;
  }
}

// Absent, empty or * matchers match all; simple name lists match exactly, other patterns are unanchored regex. Enforce length and repetition bounds before dispatch and compile once per registry.
export function compileHookMatcher(matcher: string | undefined): (subject: string) => boolean {
  if (matcher !== undefined && matcher.length > HOOK_MATCHER_PATTERN_MAX) {
    throw new HookMatcherError(`matcher exceeds ${HOOK_MATCHER_PATTERN_MAX} characters`);
  }
  let matches: (subject: string) => boolean;
  if (!matcher || matcher === "*") matches = () => true;
  else if (EXACT_MATCHER.test(matcher)) {
    const names = new Set(matcher.split(/[|,]/u).map((name) => name.trim()));
    matches = (subject) => names.has(subject);
  } else {
    validateMatcherRepetition(matcher);
    let regex: RegExp;
    try {
      regex = new RegExp(matcher);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new HookMatcherError(error.message);
    }
    matches = (subject) => regex.test(subject);
  }
  return (subject) => {
    if (subject.length > HOOK_MATCHER_SUBJECT_MAX) {
      throw new HookMatcherError(`matcher subject exceeds ${HOOK_MATCHER_SUBJECT_MAX} characters`);
    }
    return matches(subject);
  };
}

// Ignore non-hook filenames and never walk .disabled. `unreadable` collects the names of hooks that are there but cannot be read.
export function discoverHooks(dir: string = defaultHooksDir(), includeDisabledCopies = false, unreadable?: Set<string>): DiscoveredHook[] {
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    log.warn("hook-discovery: failed to read dir %s: %s", dir, (err as Error).message);
    return [];
  }
  const out: DiscoveredHook[] = [];
  for (const fileName of entries) {
    if (fileName.startsWith(".")) continue; // skip dotfiles + .disabled/.lockfile
    const path = join(dir, fileName);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const hookType = hookTypeFromName(includeDisabledCopies ? disabledHookOriginalName(fileName) ?? "" : fileName);
    if (!hookType) continue;
    let h: { sha256: string; size: number; matcher?: string };
    try {
      h = sha256OfFile(path);
    } catch (err) {
      log.warn("hook-discovery: hash failed for %s: %s", path, (err as Error).message);
      if (!isMissingPathError(err)) unreadable?.add(fileName);
      continue;
    }
    const matcherError = hookMatcherError(h.matcher);
    if (matcherError !== undefined) {
      // Retained for review and for a denial guard on blocking tool events.
      log.warn("hook-discovery: %s matcher %s is invalid (%s)", path, JSON.stringify(h.matcher), matcherError);
    }
    out.push({ path, fileName, hookType, sha256: h.sha256, size: h.size, matcher: h.matcher });
  }
  // Alphabetical discovery keeps review order stable.
  out.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return out;
}

// The last list each path gave in this run. It stands in only while the file cannot be read; every good read replaces it.
const lastRead = new Map<string, LockfileShape>();
const damageReported = new Set<string>();

function parseLockfile(raw: string): LockfileShape | undefined {
  let parsed: Partial<LockfileShape> | null;
  try { parsed = JSON.parse(raw) as Partial<LockfileShape> | null; } catch { return undefined; }
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.hooks)) return undefined;
  if (!parsed.hooks.every((entry) => typeof entry?.fileName === "string" && typeof entry.sha256 === "string")) return undefined;
  if (parsed.trustedProjects !== undefined && !Array.isArray(parsed.trustedProjects)) return undefined;
  return parsed as LockfileShape;
}

// The damaged bytes stay beside the list under a name of their content, so one damage makes one copy.
function setDamagedListAside(path: string, bytes: Buffer): void {
  if (bytes.length > 0) {
    const copy = `${path}.damaged-${sha256Hex(bytes).slice(0, 12)}.bak`;
    try {
      bindAveHomeFilesSync(copy).write(copy, bytes, { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") log.warn("hook-discovery: damaged hook list not copied to %s: %s", copy, (err as Error).message);
    }
  }
}

/** Tell the person once per damage, and only when a hook waits for an answer. */
export function reportDamagedHookList(path: string): void {
  if (damageReported.has(path)) return;
  damageReported.add(path);
  log.warn("hook-discovery: the list of accepted hooks is damaged: %s", path);
  trustListener?.({ kind: "list-damaged" });
}

/** A file that is there but gives no list is never taken for an empty list: no hook may be dropped because of it. */
export function readHookList(path: string = defaultLockfilePath()): HookList {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if (isMissingPathError(err)) {
      lastRead.delete(path);
      damageReported.delete(path);
      return { lockfile: null };
    }
    log.warn("hook-discovery: lockfile read failed %s: %s", path, (err as Error).message);
    const last = lastRead.get(path);
    return last === undefined ? { lockfile: null, lost: "unreadable" } : { lockfile: structuredClone(last) };
  }
  const lockfile = parseLockfile(bytes.toString("utf-8"));
  if (lockfile === undefined) {
    lastRead.delete(path);
    setDamagedListAside(path, bytes);
    return { lockfile: null, lost: "damaged" };
  }
  lastRead.set(path, structuredClone(lockfile));
  damageReported.delete(path);
  return { lockfile };
}

const UNREADABLE_RETRY_MS = [50, 100, 200];

/** Read the list a few times while it cannot be read, so that a short lock decides nothing. */
export async function settleHookList(path: string = defaultLockfilePath()): Promise<HookList> {
  let list = readHookList(path);
  for (const delay of UNREADABLE_RETRY_MS) {
    if (list.lost !== "unreadable") break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    list = readHookList(path);
  }
  return list;
}

/** The list a change starts from. A list that cannot be read now is not replaced; a damaged one begins anew and says so. */
export async function readHookListForChange(path: string): Promise<LockfileShape> {
  // The last list of this run does not stand in here: the file may hold newer entries.
  const last = lastRead.get(path);
  lastRead.delete(path);
  const { lockfile, lost } = await settleHookList(path);
  if (lost === "unreadable") {
    if (last !== undefined) lastRead.set(path, last);
    throw new HookListUnreadableError(path);
  }
  const now = new Date().toISOString();
  return lockfile ?? { schemaVersion: 1, updatedAt: now, hooks: [], ...(lost === "damaged" ? { lostAt: now } : {}) };
}

export function readLockfile(path: string = defaultLockfilePath()): LockfileShape | null {
  return readHookList(path).lockfile;
}

function isOlderThan(path: string, time: string | undefined): boolean {
  if (time === undefined) return false;
  // Unlike the other times, a program cannot set this one back.
  try { return statSync(path).ctimeMs <= Date.parse(time); } catch { return false; }
}

// Removed hooks are informational and require no user action.
export function diffAgainstLockfile(
  discovered: DiscoveredHook[],
  lockfile: LockfileShape | null,
  sourceId?: string,
  { listLost = false, unreadable }: { listLost?: boolean; unreadable?: ReadonlySet<string> } = {},
): HookDiff[] {
  const out: HookDiff[] = [];
  const known = new Map<string, LockfileEntry>();
  if (lockfile) {
    for (const e of lockfile.hooks) if (e.sourceId === sourceId) known.set(e.fileName, e);
  }
  for (const hook of discovered) {
    const prev = known.get(hook.fileName);
    if (!prev) {
      out.push({ hook, state: listLost || isOlderThan(hook.path, lockfile?.lostAt) ? "unconfirmed" : "new" });
      continue;
    }
    if (prev.sha256 !== hook.sha256) {
      out.push({ hook, state: "changed", previousSha256: prev.sha256 });
      continue;
    }
    out.push({ hook, state: "trusted" });
  }
  const seen = new Set(discovered.map((d) => d.fileName));
  if (lockfile) {
    for (const e of lockfile.hooks) {
      if (e.sourceId !== sourceId) continue;
      if (!seen.has(e.fileName)) {
        out.push({
          hook: {
            path: "",
            fileName: e.fileName,
            hookType: hookTypeFromName(e.fileName) ?? "pre",
            sha256: e.sha256,
            size: 0,
          },
          state: unreadable?.has(e.fileName) ? "unconfirmed" : "removed",
          previousSha256: e.sha256,
        });
      }
    }
  }
  return out;
}

// Persist only explicitly trusted hooks; quarantine others first. Atomic writes under withFileLock prevent concurrent boot corruption.
export async function persistLockfile(
  acceptedHooks: DiscoveredHook[],
  lockfilePath: string = defaultLockfilePath(),
  previousAcceptedAt?: Map<string, string>,
  sourceId?: string,
): Promise<LockfileShape> {
  const now = new Date().toISOString();
  const next: LockfileShape = {
    schemaVersion: 1,
    updatedAt: now,
    hooks: acceptedHooks.map((h) => ({
      ...(sourceId === undefined ? {} : { sourceId }),
      fileName: h.fileName,
      sha256: h.sha256,
      acceptedAt: previousAcceptedAt?.get(h.fileName) ?? now,
    })),
  };
  await withAveHomeAuthorityLock(lockfilePath, async () => {
    const current = await readHookListForChange(lockfilePath);
    if (current.trustedProjects) next.trustedProjects = current.trustedProjects;
    if (current.lostAt) next.lostAt = current.lostAt;
    next.hooks.push(...current.hooks.filter((entry) => entry.sourceId !== sourceId));
    bindAveHomeFilesSync(lockfilePath).mkdir(dirname(lockfilePath), { recursive: true, mode: 0o700 });
    await writeAveHomeAuthorityFileAsync(lockfilePath, JSON.stringify(next, null, 2), 0o600);
    // From here on the new list is the last one this run read.
    readHookList(lockfilePath);
    // An empty file is a damaged list, so the lock must not leave one.
  }, { createTarget: false });
  return next;
}

// Move a hook into `.disabled/`, recording why it must not run. Collisions keep separate copies and separate cause records; only explicit user disables may clear matcher guards. A failed cause write leaves an unmarked, fail-closed file.
export async function disableHook(
  hook: DiscoveredHook,
  disabledDir: string = defaultDisabledDir(),
  cause: HookDisableCause,
): Promise<string> {
  const effects = bindAveHomeFilesSync(disabledDir);
  effects.mkdir(disabledDir, { recursive: true, mode: 0o700 });
  let dest = join(disabledDir, hook.fileName);
  if (existsSync(dest)) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    dest = join(disabledDir, `${hook.fileName}.${ts}`);
  }
  // A stale record from an earlier manual move must not survive a crash before the write.
  clearHookDisableCause(dest);
  effects.rename(hook.path, dest);
  if (cause === "system-quarantine") trustListener?.({ kind: "switched-off", fileName: hook.fileName });
  try {
    await writeHookDisableCause(dest, cause);
  } catch (err) {
    log.warn("hook-discovery: disable cause not recorded for %s (%s); resulting cause: %s", dest, (err as Error).message, readHookDisableCause(dest));
  }
  return dest;
}

// Preserve original acceptedAt timestamps when rewriting trust records.
export function buildAcceptedAtMap(lockfile: LockfileShape | null): Map<string, string> {
  const out = new Map<string, string>();
  if (lockfile) {
    for (const e of lockfile.hooks) out.set(e.fileName, e.acceptedAt);
  }
  return out;
}
