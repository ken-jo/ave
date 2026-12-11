/**
 * The per-process container runtime root, shared by every platform that gives each Ave process its own root (owner
 * decision 2026-12-11). Each process creates `<parent>/<id>` beside `<parent>/<id>.lock`, which it creates exclusively
 * and holds locked for its life. The kernel drops the lock when the process exits, however it exits, so a lock another
 * process can take proves the root's owner gone. Nothing here decides where the parent lives or proves it private; the
 * platform module does that and hands this module a parent that already passed every check.
 *
 * Platform specifics sit behind `InstanceRootPlatform`: how a lock file is created and held, how another process's lock
 * is claimed (`InstanceLockAdapter`), how paths are joined, and how a directory is made private to this account and
 * proved so (POSIX: mode 0700 and the account's uid; Windows would prove its ACL instead). What has to be reconciled
 * before an exited process's root may go is the caller's: it claims stale roots here, reconciles each, and removes or
 * releases it.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { posix as posixPath } from "node:path";
import { createLogger } from "../lib/logger.js";

const log = createLogger("runtime-instance-root");

/** No owned, private, non-link runtime root outside the Ave home could be established. The start is refused: nothing a
 * container needs is ever placed under the Ave home instead. */
export class MxcRuntimeRootError extends Error {
  readonly code: string = "mxc-runtime-root-unavailable";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcRuntimeRootError";
  }
}

/** The cache directory's filesystem cannot hold the lock a runtime root needs. A restart does not change that. */
export class MxcRuntimeRootUnsupportedFilesystemError extends MxcRuntimeRootError {
  override readonly code = "mxc-runtime-root-unsupported-filesystem";
  constructor(message = "The cache directory's filesystem does not support file locks, so no container runtime root can be held there", options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcRuntimeRootUnsupportedFilesystemError";
  }
}

/** On Linux this process's root was removed while Ave ran (a cache cleaner, a person emptying the cache folder). It is
 * not created again: a bubblewrap holder already running would read the new directory, because removing the folder
 * detached its mask. Ave refuses until it restarts (owner decision 2026-12-11, "거부 유지 + 재시작 안내"). */
export class MxcRuntimeRootRemovedError extends MxcRuntimeRootError {
  override readonly code = "mxc-runtime-root-removed";
  constructor(options?: ErrorOptions) {
    super("Container runtime root was removed while Ave ran; restart Ave to run isolated commands again", options);
    this.name = "MxcRuntimeRootRemovedError";
  }
}

/** The refusal of a directory that is not the one start-up established: kept as it is by every caller that words a refusal. */
export const RUNTIME_ROOT_REPLACED = "Container runtime root is no longer the directory established when the sandbox started";

function refuse(message: string, cause?: unknown): never {
  throw new MxcRuntimeRootError(message, cause === undefined ? undefined : { cause });
}

/** A lock file this process holds. */
export interface HeldInstanceLock {
  readonly path: string;
  /** Whether the name still leads to the file this lock is on. It never opens the file: closing any descriptor of a
   * file can drop a POSIX record lock the process holds on it. */
  isAtPath(): boolean;
  /** Unlink the file while still holding it, so no other process finds it unlocked, then release. */
  remove(): void;
  /** Release the lock; a second call does nothing. */
  release(): void;
}

/** How a platform creates, holds and claims instance locks, for one account. */
export interface InstanceLockAdapter {
  /** Create `path` exclusively and lock it for this process's life. Undefined when the name is taken, the lock is
   * busy, or the file left the name before its lock was taken (another start-up's sweep claimed it first).
   * `MxcRuntimeRootUnsupportedFilesystemError` when the filesystem cannot hold the lock. */
  create(path: string): HeldInstanceLock | undefined;
  /** Take an existing lock without waiting: undefined while another live process holds it, or once the file left the
   * name. Throws for a link, or for anything but this account's plain file. */
  claim(path: string): HeldInstanceLock | undefined;
}

/** Everything platform-specific about per-process roots: locks, path spelling, and the privacy of a directory. */
export interface InstanceRootPlatform {
  readonly locks: InstanceLockAdapter;
  join(parent: string, name: string): string;
  /** Create `path` as a directory open to this account alone, exclusively: `EEXIST` when the name is taken. */
  makePrivateDirectory(path: string): void;
  /** Refuse (`MxcRuntimeRootError`) unless `path` is a directory, not a link, this account's and open to no other. */
  provePrivateDirectory(path: string): void;
  /** Remove the tree a claimed name holds, when it is this account's directory, never following a link or entering
   * another filesystem. Absent is done. */
  removeOwnTree(path: string): void;
}

/** POSIX: mode 0700, owned by `uid`, links refused. */
export function posixInstanceRootPlatform(uid: number, locks: InstanceLockAdapter): InstanceRootPlatform {
  return {
    locks,
    join: (parent, name) => posixPath.join(parent, name),
    makePrivateDirectory: (path) => { mkdirSync(path, { mode: 0o700 }); },
    provePrivateDirectory: (path) => {
      let entry: Stats;
      try {
        entry = lstatSync(path);
      } catch (error) {
        return refuse("Container runtime root could not be inspected", error);
      }
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0) {
        refuse("Container runtime root is a link, not a directory, not this account's, or open to other accounts");
      }
    },
    removeOwnTree: (path) => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry === undefined) return;
      if (!entry.isDirectory() || entry.uid !== uid) throw new Error("the locked name is not this account's directory");
      removeTreeWithoutFollowingLinks(path, entry.dev);
    },
  };
}

const INSTANCE_LOCK_SUFFIX = ".lock";
const INSTANCE_ID = /^[0-9a-f]{8}$/u;
/** Eight hex digits keep socket paths below the root short; a name already taken is skipped, never shared. */
const INSTANCE_ATTEMPTS = 8;

/** A root this process holds the lock of: its own, or an exited process's that a sweep claimed. */
export interface HeldInstanceRoot {
  readonly id: string;
  readonly root: string;
  readonly lock: HeldInstanceLock;
}

/** The instance ids under `parent` that have a lock file beside them; none, with a warning, when it cannot be listed. */
function instanceIdsUnder(parent: string): string[] {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch (error) {
    log.warn(`container runtime roots under ${parent} could not be listed: ${(error as Error).message}`);
    return [];
  }
  return names.filter((name) => name.endsWith(INSTANCE_LOCK_SUFFIX))
    .map((name) => name.slice(0, -INSTANCE_LOCK_SUFFIX.length)).filter((id) => INSTANCE_ID.test(id));
}

/**
 * Create this process's root under `parent`, private to this account. With `own`, re-establish it: this process's root
 * at the same path, never a new name, its lock created again only when the cache was emptied with it. Only creating
 * establishes a root: a directory already at the name is another's. At start-up such a name is given up and another
 * tried; re-establishing refuses it as a replaced root. A refusal releases any lock this call took.
 */
export function createInstanceRoot(parent: string, platform: InstanceRootPlatform, own?: HeldInstanceRoot): HeldInstanceRoot {
  for (let attempt = 0; attempt < INSTANCE_ATTEMPTS; attempt += 1) {
    const id = own?.id ?? randomBytes(4).toString("hex");
    const path = platform.join(parent, `${id}${INSTANCE_LOCK_SUFFIX}`);
    let lock = own?.lock;
    if (lock === undefined || !lock.isAtPath()) {
      let created: HeldInstanceLock | undefined;
      try {
        created = platform.locks.create(path);
      } catch (error) {
        if (error instanceof MxcRuntimeRootError) throw error;
        return refuse("Container runtime root could not be locked as this process's", error);
      }
      if (created === undefined) {
        if (own !== undefined) refuse(RUNTIME_ROOT_REPLACED);
        continue;
      }
      own?.lock.release();
      lock = created;
    }
    const taken = lock;
    const isNew = own === undefined || taken !== own.lock;
    const root = platform.join(parent, id);
    try {
      platform.makePrivateDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        // The name's new lock goes with it; a re-established one's old lock was already released for it.
        if (isNew) taken.remove();
        if (own !== undefined) refuse(RUNTIME_ROOT_REPLACED);
        continue;
      }
      if (isNew) taken.release();
      return refuse("Container runtime root could not be created", error);
    }
    try {
      platform.provePrivateDirectory(root);
    } catch (error) {
      // Kept locked by nobody: a later start-up's sweep removes the name and its lock.
      taken.release();
      throw error;
    }
    return { id, root, lock: taken };
  }
  return refuse("Container runtime root could not be given a free name");
}

/**
 * The roots under `parent` whose owner is provably gone, each with its lock now held by this process. A root with no
 * lock file, or one another process holds, is never returned; nothing else under the parent is touched. `except` is
 * this process's own id: its lock file is never opened. A lock that cannot be read is skipped with `onSkip`.
 */
export function claimStaleInstanceRoots(
  parent: string, platform: InstanceRootPlatform, except: string | undefined, onSkip: (id: string, error: unknown) => void,
): HeldInstanceRoot[] {
  const claimed: HeldInstanceRoot[] = [];
  for (const id of instanceIdsUnder(parent)) {
    if (id === except) continue;
    try {
      const lock = platform.locks.claim(platform.join(parent, `${id}${INSTANCE_LOCK_SUFFIX}`));
      if (lock !== undefined) claimed.push({ id, root: platform.join(parent, id), lock });
    } catch (error) {
      onSkip(id, error);
    }
  }
  return claimed;
}

/**
 * Remove the roots under `parent` whose owner is provably gone: each only while this process holds its lock, and only
 * when `keep` does not keep it (state a later recovery must read). A root that cannot be removed is reported to `warn`
 * and kept, its lock released; nothing ever blocks a start.
 */
export function removeExitedInstanceRoots(
  parent: string, platform: InstanceRootPlatform, except: string | undefined,
  keep: (root: string) => boolean, warn: (id: string, error: unknown) => void,
): void {
  for (const claimed of claimStaleInstanceRoots(parent, platform, except, warn)) {
    try {
      if (lstatSync(claimed.root, { throwIfNoEntry: false }) !== undefined && keep(claimed.root)) continue;
      platform.removeOwnTree(claimed.root);
      claimed.lock.remove();
    } catch (error) {
      warn(claimed.id, error);
    } finally {
      claimed.lock.release();
    }
  }
}

/** Remove a tree without following a link or entering another filesystem; each directory is checked to be the same one
 * after it is listed. */
export function removeTreeWithoutFollowingLinks(path: string, device: number): void {
  const entry = lstatSync(path);
  if (!entry.isDirectory()) {
    unlinkSync(path);
    return;
  }
  if (entry.dev !== device) throw new Error(`another filesystem is mounted at ${path}`);
  if ((entry.mode & 0o700) !== 0o700) chmodSync(path, 0o700);
  const names = readdirSync(path);
  const listed = lstatSync(path);
  if (!listed.isDirectory() || listed.dev !== entry.dev || listed.ino !== entry.ino) throw new Error(`${path} was replaced while it was being removed`);
  for (const name of names) {
    try {
      removeTreeWithoutFollowingLinks(posixPath.join(path, name), device);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  rmdirSync(path);
}
