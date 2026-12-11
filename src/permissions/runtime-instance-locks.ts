/**
 * The lock adapters for per-process runtime roots (`runtime-instance-root.ts`). Node has no `flock` or `fcntl`:
 *
 * - macOS: `open` with `O_EXLOCK` from `<sys/fcntl.h>` takes an exclusive `flock` in the same call. Node does not
 *   export the constant.
 * - Linux: no `open` flag takes a lock. SQLite's Unix VFS takes POSIX record locks (`fcntl`), and an exclusive
 *   transaction holds one until the connection closes or the process exits, the same kernel-backed lifetime lock the
 *   host instance lock uses (`main/host-instance-lock.ts`), through the same dependency, synchronously.
 *
 * Either lock is dropped by the kernel when the process exits, however it exits.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { posix as posixPath } from "node:path";
import type Database from "better-sqlite3";
import { MxcRuntimeRootUnsupportedFilesystemError } from "./mxc-runtime-floor.js";
import type { HeldInstanceLock, InstanceLockAdapter } from "./runtime-instance-root.js";

interface FileIdentity { readonly dev: number; readonly ino: number }

const sameFileAt = (path: string, identity: FileIdentity): boolean => {
  try {
    const named = lstatSync(path, { throwIfNoEntry: false });
    return named?.isFile() === true && named.dev === identity.dev && named.ino === identity.ino;
  } catch {
    return false;
  }
};

const unlinkIfPresent = (path: string): void => {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

/** This account's plain file with one name, undefined once it left the name, or a refusal: a lock is never followed
 * through a link. */
function plainFileOfIfPresent(path: string, uid: number): FileIdentity | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1) throw new Error("the lock is not this account's plain file");
  return { dev: entry.dev, ino: entry.ino };
}

/** `O_EXLOCK` from macOS `<sys/fcntl.h>`. */
const O_EXLOCK = 0x20;
const FLOCK_FLAGS = fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | O_EXLOCK;

function flockOpen(path: string, uid: number, create: boolean): HeldInstanceLock | undefined {
  let fd: number;
  try {
    fd = openSync(path, FLOCK_FLAGS | (create ? fsConstants.O_CREAT | fsConstants.O_EXCL : 0), 0o600);
  } catch (error) {
    const { code, errno } = error as NodeJS.ErrnoException;
    if (code === "EAGAIN" || (create && code === "EEXIST")) return undefined;
    // Node names errno 102 (`EOPNOTSUPP`) on macOS only "Unknown system error -102", so the number is compared too.
    if (code === "ENOTSUP" || code === "EOPNOTSUPP" || errno === -osConstants.errno.EOPNOTSUPP) throw new MxcRuntimeRootUnsupportedFilesystemError(undefined, { cause: error });
    throw error;
  }
  const entry = fstatSync(fd);
  // The file exists before its lock is taken: a sweep can lock and remove it first. Nothing at the name is then held.
  if (entry.nlink === 0 || !sameFileAt(path, entry)) {
    closeSync(fd);
    return undefined;
  }
  if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1) {
    closeSync(fd);
    throw new Error("the lock is not this account's plain file");
  }
  let open = true;
  const release = (): void => {
    if (!open) return;
    open = false;
    closeSync(fd);
  };
  return {
    path,
    isAtPath: () => open && sameFileAt(path, entry),
    remove: () => {
      try { if (open) unlinkSync(path); } finally { release(); }
    },
    release,
  };
}

/** macOS: `flock` taken by `open`, for the account `uid`. */
export function flockInstanceLocks(uid: number): InstanceLockAdapter {
  return {
    create: (path) => flockOpen(path, uid, true),
    claim: (path) => flockOpen(path, uid, false),
  };
}

/** Opens a SQLite connection on an existing file. */
export type OpenLockDatabase = (path: string) => Database.Database;

/** better-sqlite3, loaded only when a Linux lock is first taken: bundles that never take one (the macOS shell
 * supervisor) do not load the native module. */
const openLockDatabase: OpenLockDatabase = (path) => {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const Sqlite = requireNative("better-sqlite3") as typeof Database;
  return new Sqlite(path, { timeout: 0, fileMustExist: true });
};

/** A SQLite error that says the filesystem cannot take the lock at all, rather than that another process holds it. */
const lockUnsupported = (code: unknown): boolean =>
  typeof code === "string" && (code === "SQLITE_NOLFS" || (code.startsWith("SQLITE_IOERR_") && code.includes("LOCK")));

/** Busy, or the file left the name before it was opened (another start-up's sweep claimed and removed it). */
const BUSY = Symbol("busy");

/** Hold `path`'s exclusive transaction, BUSY while another process holds it, or undefined once the file left the name. */
function sqliteHold(open: OpenLockDatabase, path: string, identity: FileIdentity): HeldInstanceLock | typeof BUSY | undefined {
  let database: Database.Database | undefined;
  try {
    database = open(path);
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database?.close();
    const code = (error as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return BUSY;
    if (code === "SQLITE_CANTOPEN" && !sameFileAt(path, identity)) return undefined;
    if (lockUnsupported(code)) throw new MxcRuntimeRootUnsupportedFilesystemError(undefined, { cause: error });
    throw error;
  }
  const held = database;
  if (!sameFileAt(path, identity)) {
    held.close();
    return undefined;
  }
  return {
    path,
    isAtPath: () => held.open && sameFileAt(path, identity),
    remove: () => {
      try {
        if (held.open) {
          unlinkIfPresent(`${path}-journal`);
          unlinkSync(path);
        }
      } finally {
        if (held.open) held.close();
      }
    },
    release: () => { if (held.open) held.close(); },
  };
}

/**
 * Whether this filesystem takes SQLite's locks at all: a busy lock on a file only this call knows of (its name is no
 * instance's, so no sweep opens it) means the lock cannot be taken here, as on an NFS mount whose server refuses locks
 * (`ENOLCK`, which SQLite reports as busy).
 */
function sqliteLocksWork(open: OpenLockDatabase, parent: string): boolean {
  const probe = posixPath.join(parent, `.lock-probe-${randomBytes(6).toString("hex")}`);
  const fd = openSync(probe, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const identity = fstatSync(fd);
    closeSync(fd);
    const held = sqliteHold(open, probe, identity);
    if (held === BUSY || held === undefined) return false;
    held.release();
    return true;
  } finally {
    unlinkIfPresent(`${probe}-journal`);
    unlinkIfPresent(probe);
  }
}

/**
 * Linux: a SQLite exclusive transaction, held on a file created empty and exclusively, for the account `uid`. `open`
 * is the connection factory (better-sqlite3, loaded on first use).
 */
export function sqliteInstanceLocks(uid: number, open: OpenLockDatabase = openLockDatabase): InstanceLockAdapter {
  return {
    create: (path) => {
      let fd: number;
      try {
        fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
        throw error;
      }
      let identity: FileIdentity;
      try {
        identity = fstatSync(fd);
      } catch (error) {
        closeSync(fd);
        unlinkIfPresent(path);
        throw error;
      }
      // No lock is held on the file yet, so closing this descriptor drops nothing.
      closeSync(fd);
      // A file this call made and could not hold goes with every failure: no start leaves an orphan behind.
      const discard = (): void => {
        if (!sameFileAt(path, identity)) return;
        unlinkIfPresent(`${path}-journal`);
        unlinkIfPresent(path);
      };
      let held: ReturnType<typeof sqliteHold>;
      try {
        held = sqliteHold(open, path, identity);
        if (held !== BUSY) return held;
        // Busy on a file this call just made: another start-up's sweep holds it for a moment, or locks do not work here.
        if (!sameFileAt(path, identity) || sqliteLocksWork(open, posixPath.dirname(path))) return undefined;
      } catch (error) {
        discard();
        throw error;
      }
      discard();
      throw new MxcRuntimeRootUnsupportedFilesystemError();
    },
    claim: (path) => {
      const identity = plainFileOfIfPresent(path, uid);
      if (identity === undefined) return undefined;
      const held = sqliteHold(open, path, identity);
      return held === BUSY ? undefined : held;
    },
  };
}
