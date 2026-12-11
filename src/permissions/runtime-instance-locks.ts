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
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { constants as osConstants } from "node:os";
import Database from "better-sqlite3";
import { MxcRuntimeRootUnsupportedFilesystemError, type HeldInstanceLock, type InstanceLockAdapter } from "./runtime-instance-root.js";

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

/** This account's plain file with one name, or a refusal: a lock is never followed through a link. */
function plainFileOf(path: string, uid: number): FileIdentity {
  const entry = lstatSync(path);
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

/** macOS: `flock` taken by `open`. */
export const FLOCK_INSTANCE_LOCKS: InstanceLockAdapter = {
  create: (path, uid) => flockOpen(path, uid, true),
  claim: (path, uid) => flockOpen(path, uid, false),
};

/** A SQLite error that says the filesystem cannot take the lock at all, rather than that another process holds it. */
const lockUnsupported = (code: unknown): boolean =>
  typeof code === "string" && (code === "SQLITE_NOLFS" || (code.startsWith("SQLITE_IOERR_") && code.includes("LOCK")));

/** Hold `path`'s exclusive transaction, or undefined while another process holds it or the file left the name. */
function sqliteHold(path: string, identity: FileIdentity): HeldInstanceLock | undefined {
  let database: Database.Database | undefined;
  try {
    database = new Database(path, { timeout: 0, fileMustExist: true });
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database?.close();
    const code = (error as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return undefined;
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

/** Linux: a SQLite exclusive transaction, held on a file created empty and exclusively. */
export const SQLITE_INSTANCE_LOCKS: InstanceLockAdapter = {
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
    } finally {
      // No lock is held on the file yet, so closing this descriptor drops nothing.
      closeSync(fd);
    }
    return sqliteHold(path, identity);
  },
  claim: (path, uid) => sqliteHold(path, plainFileOf(path, uid)),
};
