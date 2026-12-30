import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import fsp from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pid, platform } from "node:process";
import { sleep } from "../shared/abortable-deadline.js";
import { observeDirectoryMutation } from "./directory-mutation-observer.js";
import { RENAME_FILE_LOCK_CODES } from "./file-lock-codes.js";
import {
  SYNC_UI_BLOCKING_ATTEMPTS,
  retryOnFileLock,
  transientFsLockDelayMs,
} from "./transient-fs-lock-retry.js";

/** The modes every user-data file and directory under `~/.ave/` is created with; the storage-namespace rule (dir 0o700, file 0o600). POSIX-only: Win32 maps `mode` onto the read-only attribute, and `ave-home.ts`
 * sets the DACL instead. Declared here because `lib/` is the lowest layer that writes files; the feature-namespace store, the log sink, the session search index and the secret document store all read them from here. */
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;
const STAGE_CLEANUP_ERROR_CODE = "ATOMIC_FILE_STAGE_CLEANUP_FAILED";
const DIRECTORY_SYNC_ERROR_CODE = "ATOMIC_FILE_DIRECTORY_SYNC_FAILED";
const ATOMIC_WRITE_REFUSED = Symbol("Atomic write precondition failed");

interface ParentDirectorySyncRuntime {
  platform: NodeJS.Platform;
  openFile?(filePath: string, flags: "r" | "r+"): number;
  open(parentDir: string): number;
  fsync(fd: number): void;
  close(fd: number): void;
  rename?(from: string, to: string): void;
  withRenameAdmission?(rename: () => void): void;
  wait?(milliseconds: number): void;
}

const DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME: ParentDirectorySyncRuntime = {
  platform,
  open: (parentDir) => openSync(parentDir, "r"),
  fsync: fsyncSync,
  close: closeSync,
};

/** One recorded write: `committed` once the new bytes are in place, `failed` when they are not. */
export interface AtomicWriteTicket {
  committed(): void;
  failed(): void;
}

export type AtomicFileIdentity = Readonly<Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">>;
type OnAtomicFileStaged = (identity: AtomicFileIdentity, path: string, beforeDiscard: (discardEvidence: () => void) => void) => void;

/** Sees every whole-file write before it starts. It may refuse the write by throwing, or return a ticket to settle afterwards. */
export type AtomicWriteGuard = (filePath: string, content: string | Uint8Array) => AtomicWriteTicket | undefined;

let atomicWriteGuard: AtomicWriteGuard | undefined;
let atomicWritePhaseGuard: ((path: string) => void) | undefined;
type BoundAdmission = (() => void) & { readonly runEffect?: <T>(effect: () => T) => T };
const boundAtomicWrite = new AsyncLocalStorage<{ path: string; admit: BoundAdmission }>();

/** Bind the logical destination once so staging paths and retries use the store's admission. */
export function withBoundAtomicWrite<T>(path: string, admit: BoundAdmission, write: () => T): T {
  if (platform !== "win32") return write();
  admit();
  return boundAtomicWrite.run({ path: resolve(path).toLowerCase(), admit }, write);
}

function boundWriteAdmission(path: string): BoundAdmission | undefined {
  const bound = boundAtomicWrite.getStore();
  return bound && bound.path === resolve(path).toLowerCase() ? bound.admit : undefined;
}

export function assertBoundAtomicWrite(path: string): void {
  if (platform === "win32" && boundWriteAdmission(path) === undefined) {
    throw new Error("Atomic authority destination is not bound");
  }
}

/** The home content trust manifest registers here, once boot has evaluated it: `lib/` sits below it and cannot import it. */
export function setAtomicWriteGuard(
  guard: AtomicWriteGuard | undefined,
  phaseGuard?: (path: string) => void,
): void {
  atomicWriteGuard = guard;
  atomicWritePhaseGuard = phaseGuard;
}

/** Check immediately before a filesystem mutation, including each attempt after a retry delay. */
export function assertAtomicWritePhase(path: string): void {
  const admit = boundWriteAdmission(path) ?? atomicWritePhaseGuard;
  admit?.(path);
}

export function guardAtomicWritePhase<T>(path: string, write: () => T): T {
  const admission = boundWriteAdmission(path);
  if (admission?.runEffect) return admission.runEffect(write);
  if (admission) admission();
  else atomicWritePhaseGuard?.(path);
  return write();
}

/** Run one whole-file write under the registered guard. A write whose rename landed but whose directory sync failed counts as committed. */
export function guardAtomicWrite<T>(filePath: string, content: string | Uint8Array, write: () => T): T {
  boundWriteAdmission(filePath)?.();
  const ticket = atomicWriteGuard?.(filePath, content);
  if (ticket === undefined) return write();
  let result: T;
  try {
    result = write();
  } catch (error) {
    if (isCommittedAtomicWriteError(error)) ticket.committed();
    else ticket.failed();
    throw error;
  }
  if (result instanceof Promise) {
    return result.then((value) => { ticket.committed(); return value; }, (error: unknown) => {
      if (isCommittedAtomicWriteError(error)) ticket.committed();
      else ticket.failed();
      throw error;
    }) as T;
  }
  if (result === false) ticket.failed();
  else ticket.committed();
  return result;
}

function waitForFileLockRetry(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

type StagedRenameRuntime = Pick<ParentDirectorySyncRuntime, "platform" | "rename" | "withRenameAdmission">;

/** Bind the operation once. Return a delay only after a failed rename has unwound its
 * observer and admission. Validation, rename and publication stay synchronous. */
function bindStagedRename(from: string, to: string, runtime: StagedRenameRuntime) {
  const rename = runtime.rename ?? renameSync;
  const withRenameAdmission = runtime.withRenameAdmission ?? ((write) => guardAtomicWritePhase(to, write));
  return (attempt: number): number | undefined => {
    let renameFailed = false;
    try {
      observeDirectoryMutation(dirname(to), () => withRenameAdmission(() => {
        try { rename(from, to); }
        catch (error) { renameFailed = true; throw error; }
      }));
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = renameFailed && runtime.platform === "win32"
        && code !== undefined
        && RENAME_FILE_LOCK_CODES.has(code)
        && attempt < SYNC_UI_BLOCKING_ATTEMPTS;
      if (!retryable) throw error;
      return transientFsLockDelayMs(attempt);
    }
  };
}

/** Synchronous callers must know whether the file landed before returning. */
export function replaceStagedFile(
  from: string,
  to: string,
  runtime: StagedRenameRuntime & Pick<ParentDirectorySyncRuntime, "wait"> = DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
  beforeRename?: () => void,
): void {
  const tryRename = bindStagedRename(from, to, runtime);
  const wait = runtime.wait ?? waitForFileLockRetry;
  for (let attempt = 1; ; attempt += 1) {
    beforeRename?.();
    const delay = tryRename(attempt);
    if (delay === undefined) return;
    wait(delay);
  }
}

/** Keep the same bounded retry budget without blocking the event loop between attempts. */
export async function replaceStagedFileAsync(from: string, to: string, runtime: StagedRenameRuntime): Promise<void> {
  const tryRename = bindStagedRename(from, to, runtime);
  for (let attempt = 1; ; attempt += 1) {
    const delay = tryRename(attempt);
    if (delay === undefined) return;
    await sleep(delay);
  }
}

/** For file readers, ENOTDIR is absent just like ENOENT; directory-shape probes must retain their separate ENOENT check. */
export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Confirm existing bytes and their directory entry without rewriting or changing modification time. */
export function syncExistingFileSync(
  filePath: string,
  runtime: ParentDirectorySyncRuntime = DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
): void {
  const fd = (runtime.openFile ?? openSync)(filePath, runtime.platform === "win32" ? "r+" : "r");
  try {
    runtime.fsync(fd);
  } finally {
    runtime.close(fd);
  }
  syncDirectorySync(dirname(filePath), runtime);
}

export function syncDirectorySync(
  directory: string,
  runtime: ParentDirectorySyncRuntime = DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
): void {
  if (runtime.platform === "win32") return;

  let directoryFd: number | undefined;
  let syncError: unknown;
  try {
    directoryFd = runtime.open(directory);
    runtime.fsync(directoryFd);
  } catch (error) {
    syncError = error;
  } finally {
    if (directoryFd !== undefined) {
      try {
        runtime.close(directoryFd);
      } catch (error) {
        syncError = syncError === undefined
          ? error
          : new AggregateError(
              [syncError, error],
              "parent directory sync and close both failed",
            );
      }
    }
  }

  if (syncError !== undefined) throw committedDirectorySyncError(syncError);
}

/** The error a writer throws when its rename landed and only the parent-directory sync failed: the write is committed. */
export function committedDirectorySyncError(cause: unknown): Error & { committed: true } {
  return Object.assign(
    new Error("atomic file rename committed but parent directory sync failed"),
    {
      code: DIRECTORY_SYNC_ERROR_CODE,
      committed: true as const,
      cause,
    },
  );
}

/** The destination was published before an error in directory sync or stage cleanup. */
export function isCommittedAtomicWriteError(error: unknown): error is Error & { committed: true } {
  return error instanceof Error && (error as { committed?: unknown }).committed === true;
}

export function isCommittedAtomicStageCleanupError(error: unknown): boolean {
  return isCommittedAtomicWriteError(error) && (error as NodeJS.ErrnoException).code === STAGE_CLEANUP_ERROR_CODE;
}

function removePublishedStage(filePath: string, stagePath: string, identity: AtomicFileIdentity): void {
  for (let attempt = 1; ; attempt += 1) {
    assertAtomicWritePhase(filePath);
    const entry = lstatSync(stagePath, { bigint: true, throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isFile() || entry.dev !== identity.dev || entry.ino !== identity.ino || entry.birthtimeNs !== identity.birthtimeNs) {
      throw new Error("Atomic file stage changed before cleanup");
    }
    try {
      unlinkSync(stagePath);
      return;
    } catch (error) {
      if (isMissingPathError(error)) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || code === undefined || !RENAME_FILE_LOCK_CODES.has(code) || attempt >= SYNC_UI_BLOCKING_ATTEMPTS) {
        throw error;
      }
      waitForFileLockRetry(transientFsLockDelayMs(attempt));
    }
  }
}

/** Stage exclusively beside the target, fsync before rename, and remove uncommitted staging on failure.
 * POSIX modes do not enforce Windows ACLs; owner-only access there depends on the private home directory's inherited DACL. */
export function writeUtf8FileAtomicSync(
  filePath: string,
  content: string,
  mode?: number,
): void;
export function writeUtf8FileAtomicSync(
  filePath: string,
  content: string,
  mode = PRIVATE_FILE_MODE,
  directorySyncRuntime: ParentDirectorySyncRuntime = DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
): void {
  guardAtomicWrite(filePath, content, () => writeUtf8FileAtomicSyncInternal(
    filePath,
    content,
    mode,
    directorySyncRuntime,
  ));
}

/** Atomically replace a UTF-8 file only while a caller-owned precondition still holds. The candidate is fully written
 * and fsynced before the final check, so a false precondition or any staging failure leaves the destination intact. */
export function replaceUtf8FileAtomicSyncIf(
  filePath: string,
  content: string,
  precondition: () => boolean,
  mode = PRIVATE_FILE_MODE,
  onStaged?: OnAtomicFileStaged,
  onCommitted?: () => void,
): boolean {
  return guardAtomicWrite(filePath, content, () => writeUtf8FileAtomicSyncInternal(
    filePath,
    content,
    mode,
    DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
    precondition,
    onStaged,
    onCommitted,
  ));
}

/** Publish a flushed candidate only when the destination is still absent. */
export function createUtf8FileAtomicSyncIf(filePath: string, content: string, precondition: () => boolean): boolean {
  return guardAtomicWrite(filePath, content, () => writeUtf8FileAtomicSyncInternal(
    filePath,
    content,
    PRIVATE_FILE_MODE,
    DEFAULT_PARENT_DIRECTORY_SYNC_RUNTIME,
    precondition,
    undefined,
    undefined,
    true,
  ));
}

function writeUtf8FileAtomicSyncInternal(
  filePath: string,
  content: string,
  mode: number,
  directorySyncRuntime: ParentDirectorySyncRuntime,
  precondition?: () => boolean,
  onStaged?: OnAtomicFileStaged,
  onCommitted?: () => void,
  createOnly = false,
): boolean {
  const parentDir = dirname(filePath);
  guardAtomicWritePhase(filePath, () => mkdirSync(parentDir, { recursive: true, mode: 0o700 }));
  const tempPath = join(
    parentDir,
    `.${basename(filePath)}.${pid}.${randomUUID()}.tmp`,
  );
  let fd: number | undefined;
  let ownsStage = false;
  let committed = false;
  let operationError: unknown;
  let discardEvidence: (() => void) | undefined;

  try {
    fd = observeDirectoryMutation(parentDir, () => guardAtomicWritePhase(filePath, () => openSync(tempPath, "wx", mode)));
    ownsStage = true;
    const stagedFd = fd;
    guardAtomicWritePhase(filePath, () => writeFileSync(stagedFd, content, { encoding: "utf8" }));
    fsyncSync(fd);
    const stageIdentity = createOnly ? fstatSync(fd, { bigint: true }) : undefined;
    if (onStaged) {
      const { dev, ino, birthtimeNs } = fstatSync(fd, { bigint: true });
      onStaged({ dev, ino, birthtimeNs }, tempPath, (discard) => { discardEvidence = discard; });
    }
    closeSync(fd);
    fd = undefined;
    // The adjacent precondition and rename are not compare-and-swap: another same-user writer may win the whole-file race.
    // Mismatches fail closed; staging still prevents partial files or outside-path writes.
    const validate = () => {
      if (precondition && !precondition()) throw ATOMIC_WRITE_REFUSED;
    };
    if (stageIdentity) {
      observeDirectoryMutation(parentDir, () => guardAtomicWritePhase(filePath, () => {
        validate();
        try {
          linkSync(tempPath, filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw ATOMIC_WRITE_REFUSED;
          throw error;
        }
        committed = true;
        try {
          removePublishedStage(filePath, tempPath, stageIdentity);
        } catch (cause) {
          throw Object.assign(new Error("atomic file committed but stage cleanup failed", { cause }), {
            code: STAGE_CLEANUP_ERROR_CODE,
            committed: true as const,
          });
        }
      }));
    } else if (onCommitted) {
      const admit = directorySyncRuntime.withRenameAdmission ?? ((write: () => void) => guardAtomicWritePhase(filePath, write));
      replaceStagedFile(tempPath, filePath, {
        ...directorySyncRuntime,
        withRenameAdmission: (rename) => admit(() => {
          validate();
          rename();
          committed = true;
          onCommitted();
        }),
      });
    } else {
      replaceStagedFile(tempPath, filePath, directorySyncRuntime, validate);
    }
    committed = true;
    syncDirectorySync(parentDir, directorySyncRuntime);
    return true;
  } catch (error) {
    if (error === ATOMIC_WRITE_REFUSED) return false;
    operationError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (!committed && ownsStage) {
      try {
        // If the evidence cannot be withdrawn, keep the stage so recovery can still recognize it.
        discardEvidence?.();
        unlinkSync(tempPath);
      } catch (error) {
        if (!isMissingPathError(error)) cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, ...cleanupErrors],
          "atomic UTF-8 file write and cleanup both failed",
        );
      }
      throw cleanupErrors[0];
    }
  }
}

async function syncPath(path: string, flags: "r" | "r+"): Promise<void> {
  const handle = await fsp.open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncParent(filePath: string): Promise<void> {
  if (platform !== "win32") await syncPath(dirname(filePath), "r");
}

export async function syncExistingFile(filePath: string): Promise<void> {
  await syncPath(filePath, platform === "win32" ? "r+" : "r");
  await syncParent(filePath);
}

/** The caller owns the exclusive stage and any namespace-specific directory checks. */
export async function commitStagedFile(
  filePath: string,
  content: string | Uint8Array,
  staged: string,
  handle: fsp.FileHandle,
  select?: (staged: string) => void | Promise<void>,
  attempts?: number,
): Promise<void> {
  try {
    try {
      await guardAtomicWritePhase(filePath, () => handle.writeFile(content));
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (select) await select(staged);
    else await retryOnFileLock(() => guardAtomicWritePhase(filePath, () => fsp.rename(staged, filePath)), attempts);
  } catch (error) {
    await fsp.rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await syncParent(filePath);
  } catch (error) {
    throw committedDirectorySyncError(error);
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  prepare: (path: string) => Promise<unknown>,
  stageName: (name: string) => string,
  select?: (staged: string) => void | Promise<void>,
  mode = PRIVATE_FILE_MODE,
  attempts?: number,
): Promise<void> {
  return guardAtomicWrite(filePath, content, async () => {
    await prepare(filePath);
    const staged = join(dirname(filePath), stageName(basename(filePath)));
    const handle = await guardAtomicWritePhase(filePath, () => fsp.open(staged, "wx", mode));
    return commitStagedFile(filePath, content, staged, handle, select, attempts);
  });
}

export function writeUtf8FileAtomic(filePath: string, content: string, mode = PRIVATE_FILE_MODE, attempts?: number): Promise<void> {
  return writeFileAtomic(filePath, content, (path) => guardAtomicWritePhase(path, () =>
    fsp.mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE })),
    (name) => `.${name}.${pid}.${randomUUID()}.tmp`, undefined, mode, attempts);
}
