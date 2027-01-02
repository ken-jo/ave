// Hook hashes require explicit acceptance; new or changed hooks stay quarantined in .disabled. Fresh installs ship an empty protected directory without bootstrapping trust (docs/architecture/permission-policy-design.md).
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, resolve as pathResolve } from "node:path";
import { createLogger } from "../lib/logger.js";
import { aveHome } from "../shared/ave-home.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { bindAveHomeFilesSync, withAveHomeAuthorityLock, writeAveHomeAuthorityFileAsync } from "../shared/ave-home-authority.js";
import { readEntryState } from "../lib/entry-state.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { HookSourceKind } from "./hook-source-policy.js";
import { EVERY_TOOL_CALL, judgedCalls, type HookEvent, type JudgedCalls, type ScriptHookType } from "./script-hook-types.js";
import { clearHookDisableCause, disabledHookOriginalName, readHookDisableCause, writeHookDisableCause, type HookDisableCause } from "./hook-disable-state.js";

const log = createLogger("hook-discovery");

export interface DiscoveredHook {
  validateTrust?: () => boolean;
  // See `RunnableHook.changedText`.
  changedText?: () => string | undefined;
  // See `RunnableHook.unreviewedFile`.
  unreviewedFile?: () => string | undefined;
  hookSource?: HookSourceKind;
  sourceId?: string;
  path: string;
  fileName: string;
  hookType: ScriptHookType;
  sha256: string;
  size: number;
  // Optional header matcher restricts tool names; absence matches all.
  matcher?: string;
  // Only for hooks.json, whose entries are not in this record: what they judge.
  judges?: readonly JudgedCalls[];
  // Only for hooks.json: it switches off every hook that is not the administrator's.
  disablesAll?: boolean;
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
  // What the accepted hook judges. Lists from before this was written down do not have it.
  judges?: readonly JudgedCalls[];
  // The accepted hooks.json switched all hooks off. This answer holds until the person confirms another text.
  disablesAll?: boolean;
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

/** What is in a hooks folder but cannot be used. */
export interface UnusableHooks {
  // The folder itself: which hooks it holds is not known.
  folder: boolean;
  names: Set<string>;
}

// Stands for the hash of a hook whose bytes were never read.
export const UNREAD_HOOK_SHA256 = "0".repeat(64);

export type HookTrustEvent = { kind: "unconfirmed" } | { kind: "switched-off"; fileName: string } | ({ kind: "extension-switched-off" } & ExtensionHooksOff);

/** `name` is absent for a hook that its package only numbers; the event then names it. */
export interface ExtensionHooksOff {
  extension: string;
  /** The version that changed them. */
  version: string;
  hooks: Array<{ name?: string; event: HookEvent }>;
}

let trustListener: ((event: HookTrustEvent) => void) | undefined;

/** What the person is told: hooks also change while the app runs, so the start alone cannot tell it. */
export function setHookTrustListener(listener: ((event: HookTrustEvent) => void) | undefined): void {
  trustListener = listener;
}

const toldExtensions = new Set<string>();

/** An extension came with changed hooks. They check nothing until the person answers on its page; each version is told once while the app runs. */
export function reportExtensionHooksOff(pluginId: string, generationId: string, off: ExtensionHooksOff): void {
  const key = JSON.stringify([pluginId, generationId]);
  if (!trustListener || toldExtensions.has(key)) return;
  toldExtensions.add(key);
  trustListener({ kind: "extension-switched-off", ...off });
}

export interface HookDiff {
  hook: DiscoveredHook;
  state: LockfileTrustState;
  // Last-known hash from lockfile (only set for `changed` / `removed`).
  previousSha256?: string;
  // Its file, or the folder that holds it, cannot be used.
  unusable?: true;
  // The accepted hook judged these calls, and its file changed since. Empty for a hooks.json that had only switched all hooks off.
  judged?: readonly JudgedCalls[];
}

// No tool may change this folder (its row in `sensitive-paths.ts`), and a changed hook waits for the person's review.
export function defaultHooksDir(): string {
  return pathResolve(aveHome(), "hooks");
}

/** Whether two spellings name one folder on this disk. */
export function isSameHooksDir(path: string, hooksDir: string = defaultHooksDir()): boolean {
  const physical = (folder: string) => caseFoldForMatch(canonicalizePathForMatch(folder));
  return physical(path) === physical(hooksDir);
}

/** Ave's own entries of a hooks folder; its list of accepted hooks and the copies of a damaged one begin with the list's name. The list is written through a temporary file beside it. */
export const ACCEPTED_TEXT_DIR = ".accepted-text";
const LIST_NAME = ".lockfile.json";
const isAvesOwn = (name: string): boolean => name === ".disabled" || name === ACCEPTED_TEXT_DIR || name.startsWith(LIST_NAME)
  || name.startsWith(`.${LIST_NAME}.`) && name.endsWith(".tmp");

/** What a file manager leaves in a folder that somebody opens: no script, and nobody put it there. */
const FOLDER_VIEW_FILES: ReadonlySet<string> = new Set([".DS_Store", "desktop.ini", "Thumbs.db"]);

/** Looks for a file of the hooks folder that no hook the person reviewed names. A reviewed script may load such a file without anybody having read it. */
export function unreviewedHookFile(hooksDir: string, reviewedFiles: readonly string[]): () => string | undefined {
  return () => withLocalityDecision(() => {
    const physical = (path: string) => caseFoldForMatch(canonicalizePathForMatch(path));
    const reviewed = new Set(reviewedFiles.map(physical));
    const first = (folder: string, prefix: string): string | undefined => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (prefix === "" && isAvesOwn(entry.name) || entry.isFile() && FOLDER_VIEW_FILES.has(entry.name)) continue;
        const path = pathResolve(folder, entry.name);
        const inside = entry.isDirectory() ? first(path, `${prefix}${entry.name}/`) : reviewed.has(physical(path)) ? undefined : prefix + entry.name;
        if (inside !== undefined) return inside;
      }
      return undefined;
    };
    return first(hooksDir, "");
  });
}

export function defaultLockfilePath(): string {
  return pathResolve(defaultHooksDir(), LIST_NAME);
}

// Rejected hooks remain inspectable in .disabled and cannot run.
export function defaultDisabledDir(): string {
  return pathResolve(defaultHooksDir(), ".disabled");
}

// Discovery wants the supply-chain root to exist with mode 0o700. Something unusable in its place stays for the person to settle,
// and a folder that cannot be made holds no hooks: neither stops the app or its Settings.
export function ensureHooksDirectory(dir: string = defaultHooksDir()): void {
  if (readHooksFolder(dir).state === "unusable") return;
  try {
    bindAveHomeFilesSync(dir).mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    log.warn("hook-discovery: hooks folder not made %s: %s", dir, (error as Error).message);
  }
}

export function readHooksFolder(dir: string) {
  return readEntryState(dir, (path) => readdirSync(path));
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

// Ignore non-hook filenames and never walk .disabled.
export function discoverHooks(dir: string = defaultHooksDir(), includeDisabledCopies = false, unusable?: UnusableHooks): DiscoveredHook[] {
  const folder = readHooksFolder(dir);
  if (folder.state === "unusable") {
    log.warn("hook-discovery: failed to read dir %s: %s", dir, (folder.error as Error).message);
    if (unusable) unusable.folder = true;
  }
  if (folder.state !== "good") return [];
  const out: DiscoveredHook[] = [];
  for (const fileName of folder.value) {
    if (fileName.startsWith(".")) continue; // skip dotfiles + .disabled/.lockfile
    const path = join(dir, fileName);
    const hookType = hookTypeFromName(includeDisabledCopies ? disabledHookOriginalName(fileName) ?? "" : fileName);
    if (!hookType) continue;
    const read = readEntryState(path, sha256OfFile);
    if (read.state === "unusable") {
      log.warn("hook-discovery: hash failed for %s: %s", path, (read.error as Error).message);
      unusable?.names.add(fileName);
    }
    if (read.state !== "good") continue;
    const h = read.value;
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
const waiting = new Set<string>();
const offProjects = new Set<string>();

/** Tell the person once when hooks of a source begin to wait for an answer, and again only after none did. */
export function reportUnconfirmedHooks(lockfilePath: string, sourceId: string, first: { fileName: string; blocking: boolean } | undefined): void {
  const key = JSON.stringify([lockfilePath, sourceId]);
  if (!first) waiting.delete(key);
  else if (!waiting.has(key)) {
    waiting.add(key);
    log.warn("hook-discovery: hooks of %s wait for the person's answer", sourceId);
    trustListener?.(first.blocking ? { kind: "unconfirmed" } : { kind: "switched-off", fileName: first.fileName });
  }
}

/** A project that may have been trusted in a lost list: its hooks are off and refuse nothing, so the person hears it once per run. */
export function reportProjectHooksOff(projectRoot: string, fileName: string): void {
  if (offProjects.has(projectRoot)) return;
  offProjects.add(projectRoot);
  trustListener?.({ kind: "switched-off", fileName });
}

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

/** A list that gives no entries is never taken for an empty one: no hook may be dropped because of it. */
export function readHookList(path: string = defaultLockfilePath()): HookList {
  const read = readEntryState(path, (file) => readFileSync(file));
  if (read.state === "missing") {
    lastRead.delete(path);
    return { lockfile: null };
  }
  if (read.state === "unusable") {
    log.warn("hook-discovery: lockfile read failed %s: %s", path, (read.error as Error).message);
    const last = lastRead.get(path);
    return last === undefined ? { lockfile: null, lost: "unreadable" } : { lockfile: structuredClone(last) };
  }
  const lockfile = parseLockfile(read.value.toString("utf-8"));
  if (lockfile === undefined) {
    lastRead.delete(path);
    setDamagedListAside(path, read.value);
    return { lockfile: null, lost: "damaged" };
  }
  lastRead.set(path, structuredClone(lockfile));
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

export function isOlderThan(path: string, time: string | undefined): boolean {
  if (time === undefined) return false;
  // Unlike the other times, a program cannot set this one back.
  try { return lstatSync(path).ctimeMs <= Date.parse(time); } catch { return false; }
}

function callsJudgedBy(hook: DiscoveredHook): readonly JudgedCalls[] {
  return hook.judges ?? judgedCalls([{ event: hook.hookType, matcher: hook.matcher }]);
}

/** What the accepted hook judged. The changed file does not say it: whoever changed it may have taken calls out. */
function callsJudgedBefore({ fileName, judges }: LockfileEntry): readonly JudgedCalls[] {
  if (Array.isArray(judges) && judges.every((call) => EVERY_TOOL_CALL.some(({ event }) => event === call?.event) && ["undefined", "string"].includes(typeof call.matcher))) return judges;
  const event = hookTypeFromName(fileName);
  return event === null ? EVERY_TOOL_CALL : judgedCalls([{ event }]);
}

// Removed hooks are informational and require no user action.
export function diffAgainstLockfile(
  discovered: DiscoveredHook[],
  lockfile: LockfileShape | null,
  sourceId?: string,
  { listLost = false, dir = "", unusable }: { listLost?: boolean; dir?: string; unusable?: UnusableHooks } = {},
): HookDiff[] {
  const out: HookDiff[] = [];
  const known = new Map<string, LockfileEntry>();
  for (const entry of lockfile?.hooks ?? []) if (entry.sourceId === sourceId) known.set(entry.fileName, entry);
  const mayHaveBeenAccepted = (path: string) => listLost || isOlderThan(path, lockfile?.lostAt);
  for (const hook of discovered) {
    const prev = known.get(hook.fileName);
    const damaged = unusable?.names.has(hook.fileName) ? { unusable: true as const } : {};
    if (!prev) {
      out.push(mayHaveBeenAccepted(hook.path) ? { hook, state: "unconfirmed", ...damaged } : { hook, state: "new" });
    } else if (prev.sha256 === hook.sha256) {
      out.push({ hook, state: "trusted" });
    } else {
      // A damaged file is not a changed hook. A changed one that judged tool calls waits for the person in its place,
      // and so does a hooks.json whose confirmed text switched all hooks off; any other is skipped.
      const judged = damaged.unusable ? [] : callsJudgedBefore(prev);
      const waits = judged.length > 0 || !damaged.unusable && prev.disablesAll === true;
      out.push({ hook, state: damaged.unusable || waits ? "unconfirmed" : "changed", previousSha256: prev.sha256, ...damaged, ...(waits ? { judged } : {}) });
    }
  }
  const seen = new Set(discovered.map((d) => d.fileName));
  const absent = (fileName: string, sha256: string): DiscoveredHook => ({ path: "", fileName, hookType: hookTypeFromName(fileName) ?? "pre", sha256, size: 0 });
  for (const entry of known.values()) {
    if (seen.has(entry.fileName)) continue;
    const held = unusable?.folder || unusable?.names.has(entry.fileName);
    out.push({
      hook: { ...absent(entry.fileName, entry.sha256), ...(held ? { path: join(dir, entry.fileName) } : {}) },
      state: held ? "unconfirmed" : "removed",
      previousSha256: entry.sha256,
      ...(held ? { unusable: true as const } : {}),
    });
  }
  for (const fileName of unusable?.names ?? []) {
    const path = join(dir, fileName);
    if (seen.has(fileName) || known.has(fileName) || !mayHaveBeenAccepted(path)) continue;
    out.push({ hook: { ...absent(fileName, UNREAD_HOOK_SHA256), path }, state: "unconfirmed", unusable: true });
  }
  return out;
}

/**
 * Change the entries of one source. `decide` looks at the hooks again under the lock and names the hooks to accept and the entries
 * whose file is gone; every other entry stays as it is in the file now. Nothing is written when there is nothing to change, except that a
 * damaged list gives way to a new one.
 */
export async function changeHookList(
  lockfilePath: string,
  sourceId: string | undefined,
  decide: (current: LockfileShape) => { accept?: readonly DiscoveredHook[]; gone?: ReadonlySet<string>; written?: () => void } | undefined,
  // Keeps the text of what is accepted, to show later what changed. It decides nothing: the hash below does.
  texts?: { keep(hook: DiscoveredHook): Promise<void>; drop(fileName: string): void },
): Promise<LockfileShape | undefined> {
  return withAveHomeAuthorityLock(lockfilePath, async () => {
    const current = await readHookListForChange(lockfilePath);
    const damaged = readHookList(lockfilePath).lost !== undefined;
    const change = decide(structuredClone(current));
    if (change === undefined) return undefined;
    const { accept = [], gone = new Set<string>(), written } = change;
    const accepted = new Map(accept.map((hook) => [hook.fileName, hook]));
    const previous = new Map(current.hooks.filter((entry) => entry.sourceId === sourceId).map((entry) => [entry.fileName, entry]));
    if (!damaged && accepted.size === 0 && ![...gone].some((name) => previous.has(name))) return current;
    const now = new Date().toISOString();
    const next: LockfileShape = { ...current, updatedAt: now, hooks: [
      ...current.hooks.filter((entry) => entry.sourceId !== sourceId || !gone.has(entry.fileName) && !accepted.has(entry.fileName)),
      ...[...accepted.values()].map((hook) => ({
        ...(sourceId === undefined ? {} : { sourceId }),
        fileName: hook.fileName,
        sha256: hook.sha256,
        acceptedAt: previous.get(hook.fileName)?.acceptedAt ?? now,
        judges: callsJudgedBy(hook),
        ...(hook.disablesAll ? { disablesAll: true } : {}),
      })),
    ] };
    bindAveHomeFilesSync(lockfilePath).mkdir(dirname(lockfilePath), { recursive: true, mode: 0o700 });
    // The accepted text goes in the same step as its hash, and an entry that leaves takes its text with it.
    for (const hook of accepted.values()) await texts?.keep(hook);
    for (const name of gone) if (previous.has(name) && !accepted.has(name)) texts?.drop(name);
    await writeAveHomeAuthorityFileAsync(lockfilePath, JSON.stringify(next, null, 2), 0o600);
    // From here on the new list is the last one this run read.
    readHookList(lockfilePath);
    written?.();
    return next;
    // An empty file is a damaged list, so the lock must not leave one.
  }, { createTarget: false });
}

/** Where something that cannot be read goes: beside its old place, under a name of its own. */
export function asidePath(path: string): string {
  return `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
}

/** Rename a list that cannot be read and begin a new one that says so: every hook then waits for the person's answer. */
export async function setHookListAside(lockfilePath: string): Promise<void> {
  await withAveHomeAuthorityLock(lockfilePath, async () => {
    const effects = bindAveHomeFilesSync(lockfilePath);
    const aside = asidePath(lockfilePath);
    effects.rename(lockfilePath, aside);
    const now = new Date().toISOString();
    try {
      await writeAveHomeAuthorityFileAsync(lockfilePath, JSON.stringify({ schemaVersion: 1, updatedAt: now, hooks: [], lostAt: now } satisfies LockfileShape, null, 2), 0o600);
    } catch (error) {
      // Without the new list the place would read as missing, and every hook as never accepted.
      effects.rename(aside, lockfilePath);
      throw error;
    }
    lastRead.delete(lockfilePath);
  }, { createTarget: false });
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
