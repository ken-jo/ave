/** Private feature storage; Windows boundary creation belongs to boot. */
import { randomBytes } from "node:crypto";
import { constants, lstatSync, promises as fs } from "node:fs";
import { basename, join, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { platform } from "node:process";
import { aveHome, defaultAveHome, AVE_HOME_PROTECTED_DIRECTORIES } from "../../shared/ave-home.js";
import { readAveHomeInputSync, type AveHomeInput } from "../../shared/ave-home-trust.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { createLogger } from "../../lib/logger.js";
import { preserveRecoveryCopy, removeRecoveryCopies, type RecoveryCopyWriter } from "../../lib/recovery-copy.js";
import { assertAtomicWritePhase, commitStagedFile, writeFileAtomic, guardAtomicWritePhase, isCommittedAtomicWriteError, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, replaceStagedFileAsync, replaceUtf8FileAtomicIf, withBoundAtomicWrite, writeUtf8FileAtomicSync, type AtomicFileIdentity } from "../../lib/atomic-file.js";
import { bindAveHomeAuthority, bindAveHomeFiles, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { renameWindowsFileThrough } from "../../lib/windows-write-through-rename.js";
import { platformFor } from "../../shared/platform.js";

const log = createLogger("feature-namespace");
const authorityNamespaces = new WeakSet<FeatureNamespaceHandle>();

function assertProtectedBoundary(dir: string): string | undefined {
  if (platform !== "win32") return undefined;
  const home = aveHome();
  const segment = relative(home, resolve(dir)).split(sep)[0];
  const boundaryName = AVE_HOME_PROTECTED_DIRECTORIES.find((name) => name.toLowerCase() === segment.toLowerCase());
  if (!boundaryName) return undefined;
  const boundary = join(home, boundaryName);
  try {
    const entry = pinWindowsPaths([resolve(boundary)])[0]!;
    if (!entry.exists || !entry.directory || !admitWindowsReparse(entry, "evidence")) throw new Error("Invalid boundary");
  } catch {
    throw new Error(`Protected boundary directory "${boundary}" is missing or invalid; boot must create it`);
  }
  return boundary;
}

/** Never let recursive creation recreate a missing protected boundary. */
async function ensureDir(dir: string, assertStillValid?: () => void, mutationPath = dir): Promise<void> {
  const boundary = assertProtectedBoundary(dir);
  if (boundary) {
    let current = boundary;
    const remainder = relative(boundary, resolve(dir));
    if (!remainder) return;
    for (const segment of remainder.split(sep)) {
      current = join(current, segment);
      assertStillValid?.();
      try { await guardAtomicWritePhase(mutationPath, () => fs.mkdir(current, { mode: PRIVATE_DIR_MODE })); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    return;
  }
  assertStillValid?.();
  await guardAtomicWritePhase(mutationPath, () => fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE }));
  assertStillValid?.();
  assertAtomicWritePhase(mutationPath);
  try {
    await fs.chmod(dir, PRIVATE_DIR_MODE);
  } catch {
    /* best effort; pre-existing dir may already be 0o755 on some hosts */
  }
}

/** Exclusive slots never chmod a path that another process can replace. */
async function createExclusiveChild(parent: string, name: string, assertStillValid?: () => void): Promise<void> {
  await ensureDir(parent, assertStillValid);
  const child = resolve(parent, name);
  const boundary = assertProtectedBoundary(child);
  if (boundary && child.toLowerCase() === boundary.toLowerCase()) {
    throw Object.assign(new Error(`Protected boundary directory "${boundary}" already exists`), { code: "EEXIST" });
  }
  if (platform === "win32") {
    assertStillValid?.();
    await guardAtomicWritePhase(child, () => fs.mkdir(child, { mode: PRIVATE_DIR_MODE }));
    return;
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const parentHandle = await fs.open(parent, flags);
  try {
    assertStillValid?.();
    await parentHandle.chmod(PRIVATE_DIR_MODE);
    const child = platform === "linux" ? `/proc/self/fd/${parentHandle.fd}/${name}` : join(parent, name);
    assertStillValid?.();
    await fs.mkdir(child, { mode: PRIVATE_DIR_MODE });
    // mkdir already grants at most 0700. Opening without following a link verifies the slot without a path-based chmod after its creation.
    const childHandle = await fs.open(child, flags);
    await childHandle.close();
  } finally {
    await parentHandle.close();
  }
}

const savedFeatures = ["alerts", "work-board", "subagent-messaging", "telegram-bridge",
  "local-models", "permissions", "plugins", "a2a-remote"] as const;
/** Stores that stop rather than start new. Each has two notices: the file cannot be read now, or its content is damaged. */
const stoppedStores = {
  routines: ["routine", "routines.json"],
  skills: ["skills", "approvals.json"],
  replay: ["a2a-remote", "exact-send-replay.json"],
  remote: ["a2a-remote", "client-state.json"],
  device: ["tailnet", "own-device-admission.json"],
} as const;
type StoppedStore = keyof typeof stoppedStores;
type StorageNotice = StoppedStore | `${StoppedStore}Damaged` | "blocked" | "saved"
  | "transcript" | "boardEmpty" | "boardPartial" | "stars" | typeof savedFeatures[number];

// Only fixed product names may appear in the relative recovery hint. Keep
// arbitrary account, conversation, plugin and workspace names out of logs.
const recoveryFolders = new Set([
  ...savedFeatures, "sessions", "subagent", "routine", "tailnet-sharing", "skill-memory",
]);

function logRecoveryCopy(path: string) {
  const parts = relative(aveHome(), path).split(sep);
  const file = parts.pop() ?? "";
  const suffix = /(?:original\.damaged-jsonl|\.damaged\.bak)(?:\.[23])?$/.exec(file)?.[0];
  const location = parts.includes("..") || !suffix ? "**/*.damaged*" : [
    ...parts.map(part => recoveryFolders.has(part) ? part : "*"),
    suffix.startsWith(".") ? `*${suffix}` : suffix,
  ].join("/");
  log.warn({ recoveryCopy: location }, "Saved recovery copy under the data folder");
  return savedFeatures.find(name => name === parts[0]);
}

export function reportRoutineReadFailure(): void {
  onStorageNotice?.("routines");
}

export function reportTranscriptRecovery(path: string): void {
  logRecoveryCopy(path);
  onStorageNotice?.("transcript", path);
}

/** For a store that kept the copy itself, such as an encrypted one: there is no file a person could open. */
export function reportDamagedCopy(): void {
  onStorageNotice?.("saved");
}

function isSavedFeature(notice: StorageNotice): notice is typeof savedFeatures[number] {
  return savedFeatures.some(name => name === notice);
}

export function storageNoticeBody(notice: StorageNotice) {
  return isSavedFeature(notice) ? "saved" : notice;
}

/** Where a person finds the damaged file, in the form the system's own file window takes. The file name is fixed and the account is not named. */
export function storageNoticeFile(notice: StorageNotice): string {
  const store = (Object.keys(stoppedStores) as StoppedStore[]).find(name => notice === `${name}Damaged`);
  if (!store) return "";
  const home = aveHome();
  const windows = platform === "win32";
  const folder = home === defaultAveHome() ? [windows ? "%USERPROFILE%" : "~", basename(home)] : [basename(home)];
  return [...folder, ...stoppedStores[store]].join(windows ? "\\" : "/");
}

let onStorageNotice: ((notice: StorageNotice, file?: string) => void) | undefined;

/** Only a category may leave the store in words: never an account ID or a payload. `file` is the kept copy, for the button that shows it in
 * its folder; it goes into no text and no log. */
export function observeStorageNotices(deliver: (notice: StorageNotice, file?: string) => void): () => void {
  const shown = new Set<StorageNotice>();
  const receive = (notice: StorageNotice, file?: string) => {
    if (shown.has(notice)) return;
    shown.add(notice);
    try { deliver(notice, file); } catch { log.warn("Storage notification unavailable"); }
  };
  onStorageNotice = receive;
  return () => { if (onStorageNotice === receive) onStorageNotice = undefined; };
}

export interface StoredJsonOptions {
  /** Optional read ceiling for stored data outside the home trust manifest. */
  uncoveredMaxBytes?: number;
  blockedNotice?: StoppedStore;
  savedNotice?: "stars";
  policy?: "preserve" | "block" | "cache";
  authority?: boolean;
  validate?: (raw: unknown) => boolean;
  /** Judge the bytes the caller already holds, so that what it read is what it compares later. */
  from?: SeenFile;
}

type StoredJson =
  | { state: "missing" | "untrusted" }
  | { state: "intact"; value: unknown }
  | { state: "damaged"; bytes: Buffer; value?: unknown };

function readInput(path: string, options: StoredJsonOptions): AveHomeInput {
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true, uncoveredMaxBytes: options.uncoveredMaxBytes ?? Infinity });
    if (input.status !== "untrusted" || input.reason !== "unreadable") return input;
  } catch (error) {
    reportUnreadable(options);
    throw error;
  }
  reportUnreadable(options);
  throw new Error("Stored data cannot be read");
}

/** The file is there and cannot be read now. Each of these stores reads it again on its next use. */
function reportUnreadable({ blockedNotice }: StoredJsonOptions): void {
  if (blockedNotice) onStorageNotice?.(blockedNotice);
}

async function inspectJson(path: string, options: StoredJsonOptions): Promise<StoredJson> {
  const input = options.from?.input ?? readInput(path, options);
  if (input.status === "untrusted" && input.reason === "unreadable") throw new Error("Stored data cannot be read");
  if (input.status === "absent") return { state: "missing" };
  if (input.status === "untrusted") return { state: "untrusted" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input.bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    return { state: "damaged", bytes: input.bytes };
  }
  // Unsupported versions and authorization failures throw rather than being repaired.
  if (options.validate && !options.validate(value)) return { state: "damaged", bytes: input.bytes, value };
  return { state: "intact", value };
}

export function fileStamp(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1n) throw new Error("Invalid storage entry");
  return [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size].join(":");
}

const fileIdentity = (stamp: string): string => stamp.split(":", 2).join(":");

/**
 * A file as a store last read or wrote it. A backup, a virus scan or a changed attribute moves the stamp and leaves the file as it was,
 * so a moved stamp is settled by reading again: the same file with the same bytes is unchanged. A file put in its place is not,
 * whatever it holds.
 */
export class SeenFile {
  private constructor(private readonly path: string, private stamp: string | undefined, readonly input: AveHomeInput) {}

  static read(path: string, options: StoredJsonOptions = {}): SeenFile {
    const stamp = fileStamp(path);
    const input = readInput(path, options);
    if (fileStamp(path) !== stamp) throw new Error("Stored data changed during read");
    return new SeenFile(path, stamp, input);
  }

  /** What this process has just written, without reading it back. */
  static written(path: string, text: string): SeenFile {
    return new SeenFile(path, fileStamp(path), { status: "trusted", bytes: Buffer.from(text) });
  }

  get present(): boolean {
    return this.stamp !== undefined;
  }

  unchanged(): boolean {
    const now = fileStamp(this.path);
    if (now === this.stamp) return true;
    if (!now || !this.stamp || fileIdentity(now) !== fileIdentity(this.stamp) || this.input.status !== "trusted") return false;
    const again = readAveHomeInputSync(this.path, { requireRegularFile: true, uncoveredMaxBytes: Infinity });
    if (again.status !== "trusted" || !again.bytes.equals(this.input.bytes) || fileStamp(this.path) !== now) return false;
    this.stamp = now;
    return true;
  }
}

export async function preserveDamagedFile(
  filePath: string, original: Uint8Array, notice: StorageNotice | null = "saved", publish?: RecoveryCopyWriter,
): Promise<string> {
  const backup = `${filePath}.damaged.bak`;
  const created = await preserveRecoveryCopy(backup, original, preparePrivateFileDirectory, bindAveHomeAuthority(filePath), publish);
  if (created) {
    const feature = logRecoveryCopy(created);
    if (notice) onStorageNotice?.(notice === "saved" && feature ? feature : notice, created);
  }
  return created ?? backup;
}

export async function removeDamageCopy(filePath: string): Promise<void> {
  const files = bindAveHomeFiles(dirname(filePath));
  await removeRecoveryCopies(`${filePath}.damaged.bak`, path => files.remove(path, { force: true }), bindAveHomeAuthority(filePath));
}

export class DamagedStoreError extends Error {}

async function blockedJson(path: string, input: StoredJson, options: StoredJsonOptions): Promise<void> {
  if (options.policy !== "block") return;
  if (input.state === "untrusted") throw new Error("Stored data is not trusted");
  if (input.state === "damaged") {
    let notice: StorageNotice = "blocked";
    let copy: string | undefined;
    try {
      copy = await preserveDamagedFile(path, input.bytes, null);
      // This notice says that there is a copy.
      if (options.blockedNotice) notice = `${options.blockedNotice}Damaged`;
    } finally {
      onStorageNotice?.(notice, copy);
    }
    throw new DamagedStoreError("Stored data is damaged and requires recovery");
  }
}

export async function readStoredJson<T>(
  path: string, empty: (reason: "missing" | "damaged" | "untrusted") => T, hydrate: (parsed: unknown) => T, options: StoredJsonOptions = {},
): Promise<T> {
  const input = await inspectJson(path, options);
  await blockedJson(path, input, options);
  return "value" in input ? hydrate(input.value) : empty(input.state);
}

// Inspect the actual destination inside the caller's write queue. A missing
// path is the only state in which creation can proceed without an old value.
export async function prepareJsonWrite(path: string, options: StoredJsonOptions = {}): Promise<() => boolean> {
  const file = SeenFile.read(path, options);
  const input = await inspectJson(path, { ...options, from: file });
  if (input.state === "untrusted") throw new Error("Stored data is not trusted");
  if (input.state === "damaged" && options.policy !== "cache") {
    await blockedJson(path, input, options);
    await preserveDamagedFile(path, input.bytes, options.savedNotice);
  }
  if ((input.state === "missing") === file.present || !file.unchanged()) {
    throw new Error("Stored data changed during read");
  }
  return () => file.unchanged();
}

/** Move a damaged JSON file aside to `<file>.corrupt-<ms>-<hex>.bak`. False when the move failed, which is logged: the file is still there. */
async function quarantineCorruptJson(filePath: string, authority = false): Promise<boolean> {
  const backup = `${filePath}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}.bak`;
  try {
    if (authority) bindAveHomeAuthority(filePath)();
    await fs.rename(filePath, backup);
    log.warn(`corrupt JSON in ${filePath}; moved to ${backup}`);
    return true;
  } catch (err) {
    log.warn(`corrupt JSON in ${filePath}; could not move it to ${backup} (${(err as Error).message})`);
    return false;
  }
}

/** @authorityBoundary */
export function quarantineAuthorityJson(filePath: string): Promise<boolean> {
  return quarantineCorruptJson(filePath, true);
}

function stagedName(name: string): string {
  return `${name}.${randomBytes(16).toString("hex")}.tmp`;
}

/** Random exclusive staging prevents planted symlinks and shared-writer splices; fsync bytes before rename and the parent afterward.
 * Clean up failures and retry transient Windows locks; Windows privacy comes from the owning directory's DACL. */
export async function writeFileAtomicAtPath(
  filePath: string,
  body: string | Uint8Array,
): Promise<void> {
  return writeFileAtomic(filePath, body, preparePrivateFileDirectory, stagedName);
}

/** @authorityBoundary */
export function writeAuthorityFileAtomicAtPath(filePath: string, body: string | Uint8Array, selection?: {
  validate(): void;
  publish(): void;
  writeThrough?: boolean;
}): Promise<void> {
  const admit = bindAveHomeAuthority(filePath);
  return withBoundAtomicWrite(filePath, admit, () => selection
    ? writeFileAtomic(filePath, body, preparePrivateFileDirectory, stagedName, (staged) =>
      replaceStagedFileAsync(staged, filePath, {
        platform,
        ...(process.platform === "win32" && selection.writeThrough && { rename: renameWindowsFileThrough }),
        withRenameAdmission: (rename) => publishAveHomeAuthority(admit, () => {
          selection.validate();
          rename();
          selection.publish();
        }),
      }))
    : writeFileAtomicAtPath(filePath, body));
}

export const storedJsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Atomically write `value` (serialized as pretty JSON + trailing newline) to `<dir>/<name>`, under the contract {@link writeFileAtomicAtPath} states. */
export async function writeJsonAtomic<T>(dir: string, name: string, value: T, options: StoredJsonOptions = {}): Promise<void> {
  const path = join(dir, name);
  const current = await prepareJsonWrite(path, options);
  const body = storedJsonText(value);
  // Stage, sync and close off the main thread. Keep only the final freshness
  // check and rename together, including on each transient Windows retry.
  const validate = () => {
    if (!current()) throw new Error("Stored data changed before commit");
  };
  if (options.authority) {
    await writeAuthorityFileAtomicAtPath(path, body, { validate, publish: () => {} });
  } else {
    await writeFileAtomic(path, body, preparePrivateFileDirectory, stagedName, staged =>
      replaceStagedFileAsync(staged, path, undefined, validate));
  }
}

/** Prepare a private parent directory before the caller's guarded commit. */
/** @authorityBoundary */
export function prepareAuthorityFileDirectory(filePath: string, assertStillValid?: () => void): Promise<void> {
  return withBoundAtomicWrite(filePath, bindAveHomeAuthority(filePath), () => preparePrivateFileDirectory(filePath, assertStillValid));
}

export function preparePrivateFileDirectory(filePath: string, assertStillValid?: () => void): Promise<void> {
  return ensureDir(dirname(filePath), assertStillValid, filePath);
}

const ATOMIC_COMMIT_REFUSED = Symbol("atomic commit refused");

/** Finish directory preparation, then check authority, commit and report the staged file's identity without yielding. */
export async function writeFileAtomicAtPathIf(
  filePath: string,
  body: string,
  canCommit: () => boolean,
  didCommit?: (identity: AtomicFileIdentity) => void,
  requireDirectoryAdmission = false,
): Promise<boolean> {
  const assertCanCommit = requireDirectoryAdmission ? () => {
    if (!canCommit()) throw ATOMIC_COMMIT_REFUSED;
  } : undefined;
  try {
    await preparePrivateFileDirectory(filePath, assertCanCommit);
    assertCanCommit?.();
  } catch (error) {
    if (error === ATOMIC_COMMIT_REFUSED) return false;
    throw error;
  }
  let identity: AtomicFileIdentity | undefined;
  const notifyCommit = (): void => {
    if (!didCommit) return;
    if (!identity) throw new Error("Committed file identity is unavailable");
    const published = identity;
    identity = undefined;
    didCommit(published);
  };
  try {
    return await replaceUtf8FileAtomicIf(filePath, body, canCommit, PRIVATE_FILE_MODE,
      didCommit && (staged => { identity = staged; }), didCommit && notifyCommit);
  } catch (error) {
    if (identity && isCommittedAtomicWriteError(error)) notifyCommit();
    throw error;
  }
}

/** @authorityBoundary */
export function writeAuthorityFileAtomicAtPathIf(filePath: string, body: string, canCommit: () => boolean, didCommit?: () => void): Promise<boolean> {
  return withBoundAtomicWrite(filePath, bindAveHomeAuthority(filePath), () => writeFileAtomicAtPathIf(filePath, body, canCommit, didCommit));
}

/** Require admission for directory writes and atomic staging as well as the final replacement. */
export function writeFileAtomicAtPathAdmitted(filePath: string, body: string, canCommit: () => boolean, onCommitted?: () => void): Promise<boolean> {
  return writeFileAtomicAtPathIf(filePath, body, canCommit, onCommitted, true);
}

export interface FeatureNamespaceHandle {
  /** Absolute path to the feature's `~/.ave/<feature>/` directory. Resolved lazily on every access through {@link aveHome}, so the
   * `AVE_HOME` env override (set per-test by e2e fixtures) is always honoured even when the handle is created once at module load. */
  readonly dir: string;
  /** Read + parse `<dir>/<name>`; return the fallback only for missing, untrusted or recoverable data. */
  readJson<T>(name: string, fallback: T, options?: StoredJsonOptions): Promise<T>;
  /** Atomically write `<dir>/<name>` (0o700 dir, 0o600 file). */
  writeJson<T>(name: string, value: T, options?: StoredJsonOptions): Promise<void>;
  /** Create a 0o700 subdirectory; exclusive creation rejects an existing entry. */
  childDir(name: string, options?: { exclusive?: boolean; assertStillValid?: () => void }): Promise<string>;
  /** Create an exclusive 0o600 file below existing non-linked namespace directories. The caller owns streaming, sync and close. */
  createFile(name: string, assertStillValid?: () => void): Promise<FileHandle>;
}

/** Create and sync a fresh file through the namespace's exclusive parent-checked path. */
export async function writeNewNamespaceFile(namespace: FeatureNamespaceHandle, name: string, body: Uint8Array): Promise<void> {
  const handle = await namespace.createFile(name);
  try {
    await handle.writeFile(body);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replace `<namespace>/<name>` with `body`. The bytes are staged as `<name>.<32 hex>.tmp`, created through the namespace's own {@link
 * FeatureNamespaceHandle.createFile} (exclusive, 0o600, under plain directories, no link followed), so a staging name nobody could have prepared;
 * they are synced, moved over the name (which replaces whatever is there, a link included), and the directory entry is synced. A failure removes
 * the staged file. Windows privacy comes from the owning directory's DACL.
 */
export async function replaceNamespaceFile(namespace: FeatureNamespaceHandle, name: string, body: string | Uint8Array): Promise<void> {
  if (authorityNamespaces.has(namespace)) {
    const path = join(namespace.dir, name);
    return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => replaceNamespaceFileInternal(namespace, name, body));
  }
  return replaceNamespaceFileInternal(namespace, name, body);
}

async function replaceNamespaceFileInternal(namespace: FeatureNamespaceHandle, name: string, body: string | Uint8Array): Promise<void> {
  const staged = stagedName(name);
  const handle = await namespace.createFile(staged);
  const dir = namespace.dir;
  return commitStagedFile(join(dir, name), body, join(dir, staged), handle);
}

async function createNamespaceFile(root: string, name: string, assertStillValid?: () => void): Promise<FileHandle> {
  if (!name || isAbsolute(name) || name.includes("\\") || name.includes("\0") || name.includes(":")
    || name.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid namespace file name");
  }
  const path = resolve(root, name);
  if (relative(root, path).startsWith("..")) throw new Error("Namespace file is outside its root");
  const parent = dirname(path);
  const components = [root];
  for (const part of relative(root, parent).split(/[\\/]/).filter(Boolean)) components.push(join(components.at(-1)!, part));
  for (const component of components) {
    const info = await fs.lstat(component);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Namespace file parent is not a plain directory");
  }
  const flags = constants.O_RDONLY | platformFor(platform).posixOpenFlags(constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const directory = platform === "win32" ? undefined : await fs.open(parent, flags);
  try {
    const before = directory ? await directory.stat({ bigint: true }) : await fs.lstat(parent, { bigint: true });
    const target = platform === "linux" ? `/proc/self/fd/${directory!.fd}/${name.split("/").at(-1)!}` : path;
    assertStillValid?.();
    const handle = await guardAtomicWritePhase(path, () => fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | platformFor(platform).posixOpenFlags(constants.O_NOFOLLOW), PRIVATE_FILE_MODE));
    try {
      const current = await fs.lstat(parent, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino) {
        throw new Error("Namespace file parent changed during creation");
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  } finally { await directory?.close(); }
}

interface ExistingFileNamespace extends FeatureNamespaceHandle {
  writeExistingJsonSync(name: string, value: unknown): void;
  writeExistingJson(name: string, value: unknown, current?: () => boolean, onCommitted?: () => void): Promise<boolean>;
}

function existingNamespaceTarget(dir: string, name: string) {
  if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name)) throw new Error("Invalid namespace file name");
  assertProtectedBoundary(dir);
  const parent = lstatSync(dir, { bigint: true });
  if (!parent.isDirectory()) throw new Error("Namespace directory is not a plain directory");
  return { path: join(dir, name), parent };
}

/** Open a handle to the `~/.ave/<featureId>/` namespace. Ordinary directories materialize on first write; Windows boundaries must already exist. `featureId` is a single path segment
 * (the domain name or plugin id). The directory path is resolved through {@link aveHome} on every operation (never cached) so a module-level handle still respects a later `AVE_HOME` override; matching the lazy-resolution contract documented on `aveHome`.
 * @authorityNamespace */
export function openFeatureNamespace(featureId: string, root: string | undefined, options: { role: "ordinary" | "authority" }): ExistingFileNamespace {
  if (!featureId || featureId.includes("/") || featureId.includes("\\") || featureId.includes("..")) {
    throw new Error(`openFeatureNamespace: invalid featureId "${featureId}"`);
  }
  const resolveDir = (): string => join(root ?? aveHome(), featureId);
  if (options?.role !== "ordinary" && options?.role !== "authority") throw new Error("Feature namespace storage role is required");
  const authority = platform === "win32" && options.role === "authority";
  const withEffect = <T>(path: string, work: () => T): T =>
    authority ? withBoundAtomicWrite(path, bindAveHomeAuthority(path), work) : work();
  const namespace: ExistingFileNamespace = {
    get dir(): string {
      return resolveDir();
    },
    readJson: <T>(name: string, fallback: T, policy?: StoredJsonOptions) =>
      readStoredJson(join(resolveDir(), name), () => fallback, value => value as T, { ...policy, authority }),
    writeJson: <T>(name: string, value: T, policy?: StoredJsonOptions) =>
      writeJsonAtomic(resolveDir(), name, value, { ...policy, authority }),
    writeExistingJsonSync: (name, value) => {
      const { path } = existingNamespaceTarget(resolveDir(), name);
      withEffect(path, () => writeUtf8FileAtomicSync(path, `${JSON.stringify(value)}\n`));
    },
    writeExistingJson: (name, value, canCommit, onCommitted) => {
      const dir = resolveDir();
      const { path, parent } = existingNamespaceTarget(dir, name);
      return withEffect(path, () => replaceUtf8FileAtomicIf(path, `${JSON.stringify(value)}\n`, () => {
        // A suspended rename may resume in a different directory even at the same path.
        if (resolveDir() !== dir) return false;
        const current = existingNamespaceTarget(dir, name).parent;
        return current.dev === parent.dev && current.ino === parent.ino
          && (platform !== "win32" || current.birthtimeNs === parent.birthtimeNs)
          && (canCommit?.() ?? true);
      }, PRIVATE_FILE_MODE, undefined, onCommitted));
    },
    childDir: async (name: string, options) => {
      const child = join(resolveDir(), name);
      const admit = authority ? bindAveHomeAuthority(child) : undefined;
      const assertStillValid = admit ? () => { options?.assertStillValid?.(); admit(); } : options?.assertStillValid;
      if (options?.exclusive) await createExclusiveChild(resolveDir(), name, assertStillValid);
      else await ensureDir(child, assertStillValid);
      return child;
    },
    createFile: authority ? async (name, assertStillValid) => {
      const dir = resolveDir();
      const path = join(dir, name);
      return withEffect(path, () => createNamespaceFile(dir, name, assertStillValid));
    } : (name, assertStillValid) => createNamespaceFile(resolveDir(), name, assertStillValid),
  };
  if (authority) authorityNamespaces.add(namespace);
  return namespace;
}
