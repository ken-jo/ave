/** Private feature storage; Windows boundary creation belongs to boot. */
import { randomBytes } from "node:crypto";
import { constants, lstatSync, promises as fs } from "node:fs";
import { join, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { platform } from "node:process";
import { aveHome, AVE_HOME_PROTECTED_DIRECTORIES } from "../../shared/ave-home.js";
import { readAveHomeInput } from "../../shared/ave-home-trust.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { createLogger } from "../../lib/logger.js";
import {
  RENAME_FILE_LOCK_CODES,
  BACKGROUND_ATTEMPTS,
  transientFsLockDelayMs,
} from "../../lib/transient-fs-lock-retry.js";
import { sleep } from "../../shared/abortable-deadline.js";
import { assertAtomicWritePhase, committedDirectorySyncError, guardAtomicWrite, guardAtomicWritePhase, isCommittedAtomicWriteError, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, replaceStagedFile, replaceUtf8FileAtomicSyncIf, withBoundAtomicWrite, writeUtf8FileAtomicSync, type AtomicFileIdentity } from "../../lib/atomic-file.js";
import { bindAveHomeAuthority, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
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

/** Read + JSON-parse `filePath`. Any failure (missing file, permission denied, corrupt JSON) returns `fallback`; this mirrors the pre-existing
 * "read-never-throws" contract every namespace store relied on. Callers that need a security boundary must layer their own validation on top. */
export async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    // A covered input pending review in the home content trust manifest reads as absent.
    const input = await readAveHomeInput(filePath);
    if (input.status !== "trusted") return fallback;
    return JSON.parse(input.bytes.toString("utf-8")) as T;
  } catch {
    return fallback;
  }
}

/** Missing files return empty; damaged JSON is quarantined before returning empty, and a failed quarantine is logged.
 * Other read errors propagate; hydrate owns validation of unknown parsed data. */
export async function readJsonFileOrEmpty<T>(
  filePath: string,
  empty: () => T,
  hydrate: (parsed: unknown) => T,
  options?: { quarantineCorrupt?: boolean; authority?: boolean },
): Promise<T> {
  // One verified buffer: a covered input pending review in the home content trust manifest reads as empty and is left in place
  // (never quarantined), and a later write over it is refused.
  const input = await readAveHomeInput(filePath);
  if (input.status !== "trusted") return empty();
  const raw = input.bytes.toString("utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (options?.quarantineCorrupt !== false) await quarantineCorruptJson(filePath, options?.authority);
    return empty();
  }
  return hydrate(parsed);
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

/** fsync the directory that now holds the renamed entry. `rename` orders the replacement but does not make the new directory entry durable; without this the file survives a process crash and not a power cut, which is the half of the promise the docstring
 * below used to make and the code did not keep. Skipped entirely on Windows, where a directory cannot be opened for fsync at all; the same line {@link ../../lib/atomic-file} draws, rather than opening it and sorting the resulting errno into "expected" and "not". */
async function syncDirectoryEntry(dir: string): Promise<void> {
  if (platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Retry only shared transient Windows lock codes under the background budget.
 * EEXIST must not trigger deletion or recovery; file replacement already overwrites regular-file targets. */
async function renameStagedFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await guardAtomicWritePhase(to, () => fs.rename(from, to));
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable =
        platform === "win32" &&
        code !== undefined &&
        RENAME_FILE_LOCK_CODES.has(code) &&
        attempt < BACKGROUND_ATTEMPTS;
      if (!retryable) throw err;
      await sleep(transientFsLockDelayMs(attempt));
    }
  }
}

/** Random exclusive staging prevents planted symlinks and shared-writer splices; fsync bytes before rename and the parent afterward.
 * Clean up failures and retry transient Windows locks; Windows privacy comes from the owning directory's DACL. */
export async function writeFileAtomicAtPath(
  filePath: string,
  body: string | Uint8Array,
): Promise<void> {
  return guardAtomicWrite(filePath, body, () => writeFileAtomicAtPathUnguarded(filePath, body));
}

/** @authorityBoundary */
export function writeAuthorityFileAtomicAtPath(filePath: string, body: string | Uint8Array, selection?: {
  validate(): void;
  publish(): void;
  writeThrough?: boolean;
}): Promise<void> {
  const admit = bindAveHomeAuthority(filePath);
  return withBoundAtomicWrite(filePath, admit, () => selection
    ? guardAtomicWrite(filePath, body, () => writeFileAtomicAtPathUnguarded(filePath, body, (staged) => {
      replaceStagedFile(staged, filePath, {
        platform,
        ...(process.platform === "win32" && selection.writeThrough && { rename: renameWindowsFileThrough }),
        withRenameAdmission: (rename) => publishAveHomeAuthority(admit, () => {
          selection.validate();
          rename();
          selection.publish();
        }),
      });
    }))
    : writeFileAtomicAtPath(filePath, body));
}

async function writeFileAtomicAtPathUnguarded(filePath: string, body: string | Uint8Array, select?: (staged: string) => void): Promise<void> {
  const dir = dirname(filePath);
  await ensureDir(dir, undefined, filePath);
  const tmp = `${filePath}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    const handle = await guardAtomicWritePhase(filePath, () => fs.open(
      tmp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      PRIVATE_FILE_MODE,
    ));
    try {
      await guardAtomicWritePhase(filePath, () => handle.writeFile(body));
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (select) select(tmp);
    else await renameStagedFile(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  // The rename has landed: a sync failure now is a committed write, so the trust record keeps the new bytes.
  try { await syncDirectoryEntry(dir); }
  catch (err) { throw committedDirectorySyncError(err); }
}

/** Atomically write `value` (serialized as pretty JSON + trailing newline) to `<dir>/<name>`, under the contract {@link writeFileAtomicAtPath} states. */
export async function writeJsonAtomic<T>(dir: string, name: string, value: T): Promise<void> {
  await writeFileAtomicAtPath(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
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
  let committed: boolean;
  let identity: AtomicFileIdentity | undefined;
  const notifyCommit = (): void => {
    if (!didCommit) return;
    if (!identity) throw new Error("Committed file identity is unavailable");
    didCommit(identity);
  };
  try {
    committed = replaceUtf8FileAtomicSyncIf(filePath, body, canCommit, PRIVATE_FILE_MODE,
      didCommit && (staged => { identity = staged; }));
  } catch (error) {
    if (isCommittedAtomicWriteError(error)) notifyCommit();
    throw error;
  }
  if (committed) notifyCommit();
  return committed;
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
  /** Read + parse `<dir>/<name>`; returns `fallback` on any failure. */
  readJson<T>(name: string, fallback: T): Promise<T>;
  /** Atomically write `<dir>/<name>` (0o700 dir, 0o600 file). */
  writeJson<T>(name: string, value: T): Promise<void>;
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

/** Replace a file through a registered authority namespace on Windows. @authorityBoundary */
export async function replaceAuthorityNamespaceFile(namespace: FeatureNamespaceHandle, name: string, body: string | Uint8Array): Promise<void> {
  if (platform === "win32" && !authorityNamespaces.has(namespace)) {
    throw new Error("Registered authority namespace required");
  }
  return replaceNamespaceFile(namespace, name, body);
}

async function replaceNamespaceFileInternal(namespace: FeatureNamespaceHandle, name: string, body: string | Uint8Array): Promise<void> {
  const staged = `${name}.${randomBytes(16).toString("hex")}.tmp`;
  const handle = await namespace.createFile(staged);
  const dir = namespace.dir;
  try {
    try {
      await guardAtomicWritePhase(join(dir, name), () => handle.writeFile(body));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameStagedFile(join(dir, staged), join(dir, name));
  } catch (err) {
    await fs.rm(join(dir, staged), { force: true }).catch(() => undefined);
    throw err;
  }
  await syncDirectoryEntry(dirname(join(dir, name)));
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

/** Open a handle to the `~/.ave/<featureId>/` namespace. Ordinary directories materialize on first write; Windows boundaries must already exist. `featureId` is a single path segment
 * (the domain name or plugin id). The directory path is resolved through {@link aveHome} on every operation (never cached) so a module-level handle still respects a later `AVE_HOME` override; matching the lazy-resolution contract documented on `aveHome`.
 * @authorityNamespace */
export function openFeatureNamespace(featureId: string, root: string | undefined, options: { role: "ordinary" | "authority" }): FeatureNamespaceHandle & {
  writeExistingJsonSync(name: string, value: unknown): void;
} {
  if (!featureId || featureId.includes("/") || featureId.includes("\\") || featureId.includes("..")) {
    throw new Error(`openFeatureNamespace: invalid featureId "${featureId}"`);
  }
  const resolveDir = (): string => join(root ?? aveHome(), featureId);
  if (options?.role !== "ordinary" && options?.role !== "authority") throw new Error("Feature namespace storage role is required");
  const authority = platform === "win32" && options.role === "authority";
  const withEffect = <T>(path: string, work: () => T): T =>
    authority ? withBoundAtomicWrite(path, bindAveHomeAuthority(path), work) : work();
  const namespace: FeatureNamespaceHandle & { writeExistingJsonSync(name: string, value: unknown): void } = {
    get dir(): string {
      return resolveDir();
    },
    readJson: <T>(name: string, fallback: T) => readJsonFile(join(resolveDir(), name), fallback),
    writeJson: async <T>(name: string, value: T) => {
      const dir = resolveDir();
      if (authority) await writeAuthorityFileAtomicAtPath(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
      else await writeJsonAtomic(dir, name, value);
    },
    writeExistingJsonSync: (name, value) => {
      const dir = resolveDir();
      if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name)) throw new Error("Invalid namespace file name");
      assertProtectedBoundary(dir);
      if (!lstatSync(dir).isDirectory()) throw new Error("Namespace directory is not a plain directory");
      const path = join(dir, name);
      withEffect(path, () => writeUtf8FileAtomicSync(path, `${JSON.stringify(value)}\n`));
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
