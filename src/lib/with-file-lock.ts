/** Serialize local holders and acquire the sibling cross-process lock. */
import lockfile from "proper-lockfile";
import { mkdir as createLockDirectory, realpath, rmdir, rmdirSync, stat, type Stats, utimes } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errorMessage } from "../shared/error-message.js";

interface FileQueue {
  run: SerialQueue;
  pending: number;
}

const inProcessFileQueues = new Map<string, FileQueue>();
// Callers can already hold an in-process transaction queue for the same path.
const fileLockQueues = new Map<string, FileQueue>();

/**
 * This queue orders only one module instance in one process; use withFileLock for cross-process writers. Return failures to their callers without poisoning later work.
 * Not re-entrant: awaiting a same-key call from inside `fn` waits on itself forever. Same-key work started inside `fn` must not be awaited before `fn` returns.
 * Callers must use a single spelling per file: the key is the lexically resolved path only, so filesystem aliases of one file get separate queues.
 */
export async function withInProcessFileQueue<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withQueuedFileWork(inProcessFileQueues, resolve(filePath), fn);
}

async function withQueuedFileWork<T>(
  queues: Map<string, FileQueue>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let queue = queues.get(key);
  if (!queue) {
    queue = { run: createSerialQueue(), pending: 0 };
    queues.set(key, queue);
  }
  queue.pending++;
  try {
    return await queue.run(fn);
  } finally {
    queue.pending--;
    if (queue.pending === 0) queues.delete(key);
  }
}

export type SerialQueue = <T>(work: () => Promise<T>) => Promise<T>;

/** Keep FIFO order within one module instance; a rejected task must not wedge later tasks. */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => work());
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}


export interface FileLockOptions {
  stale?: number;
  retries?: number;
  createTarget?: boolean;
  classifyContention?: boolean;
  beforeCoordination?: () => void;
}

/** The callback completed but release is unconfirmed; durable writers may reconcile their exact output. */
export class FileLockReleaseError<T> extends Error {
  readonly callbackCompleted = true;

  constructor(
    readonly result: T,
    readonly releaseError: unknown,
  ) {
    super(`file lock callback completed but release failed: ${errorMessage(releaseError)}`);
    this.name = "FileLockReleaseError";
    this.cause = releaseError;
  }
}

export class FileLockContentionError extends Error {}

function classifiedLockFilesystem(stale: number) {
  let failure: NodeJS.ErrnoException | undefined;
  let checkedHolder = false;
  let existingLock: NodeJS.ErrnoException | undefined;
  let recovery: "vanished" | "reclaimed" | undefined;

  // Retries vote by error message, so keep the first hard failure ourselves.
  const record = (error: NodeJS.ErrnoException | null) => { failure ??= error ?? undefined; };
  return {
    fs: {
      rmdirSync,
      mkdir(path: string, done: (error: NodeJS.ErrnoException | null) => void) {
        const retry = recovery;
        createLockDirectory(path, (error) => {
          existingLock = !retry && error?.code === "EEXIST" ? error : undefined;
          if (retry === "vanished" && error?.code === "EEXIST") {
            // The immediate retry skips the library's age check.
            stat(path, (statError, stats) => {
              if (statError) record(statError.code === "ENOENT" ? error : statError);
              else if (stats.isDirectory() && stats.mtime.getTime() >= Date.now() - stale) checkedHolder = true;
              else record(error);
              done(error);
            });
            return;
          }
          if (!existingLock) record(error);
          done(error);
        });
      },
      stat(path: string, done: (error: NodeJS.ErrnoException | null, stats: Stats) => void) {
        stat(path, (error, stats) => {
          const vanished = existingLock && error?.code === "ENOENT";
          if (!vanished) record(error);
          if (existingLock && !error) {
            if (stats.isDirectory()) checkedHolder = true;
            else record(existingLock);
          }
          if (vanished) recovery = "vanished";
          done(error, stats);
          recovery = undefined;
        });
      },
      rmdir(path: string, done: (error: NodeJS.ErrnoException | null) => void) {
        rmdir(path, (error) => {
          if (existingLock && error?.code === "ENOENT") recovery = "vanished";
          else {
            record(error);
            recovery = "reclaimed";
          }
          done(error);
          recovery = undefined;
        });
      },
      utimes(path: string, atime: Date, mtime: Date, done: (error: NodeJS.ErrnoException | null) => void) {
        utimes(path, atime, mtime, (error) => {
          record(error);
          done(error);
        });
      },
    },
    failure: () => failure,
    classify(error: unknown): unknown {
      if (failure) return failure;
      if (checkedHolder && error instanceof Error && "code" in error && error.code === "ELOCKED") {
        return new FileLockContentionError(error.message, { cause: error });
      }
      return error;
    },
  };
}

function admittedLockFilesystem(admit: () => void) {
  type Callback = (error: NodeJS.ErrnoException | null) => void;
  let ownedDirectory = false;
  let acquired = false;
  let refusal: { error: unknown } | undefined;
  const mutate = (operation: () => void, done: Callback) => {
    try {
      if (refusal) throw refusal.error;
      admit();
    } catch (error) {
      if (!acquired) refusal = { error };
      done(error as NodeJS.ErrnoException);
      return;
    }
    operation();
  };
  return {
    fs: {
      stat,
      mkdir(path: string, done: Callback) {
        mutate(() => createLockDirectory(path, (error) => {
          if (!error) ownedDirectory = true;
          done(error);
        }), done);
      },
      utimes(path: string, atime: Date, mtime: Date, done: Callback) {
        mutate(() => utimes(path, atime, mtime, done), done);
      },
      rmdir(path: string, done: Callback) {
        const remove = () => rmdir(path, (error) => {
          if (!error || error.code === "ENOENT") ownedDirectory = false;
          done(error);
        });
        // Release and failed-probe cleanup may remove only the lock directory this caller created.
        if (ownedDirectory) remove();
        else mutate(remove, done);
      },
      rmdirSync(path: string) {
        // Process-exit cleanup is release of this caller's lock.
        if (ownedDirectory) rmdirSync(path);
      },
    },
    acquired: () => { acquired = true; },
    refusedWith: () => refusal,
  };
}

/**
 * Queue through release so a stale-looking local holder cannot be replaced and release its successor.
 * Callers must use a single spelling per file. The queue converges lexical forms, parent symlinks, junctions and
 * 8.3 names (native parent realpath), and leaf case plus NFC on `darwin` and `win32`; distinct names can then share
 * a queue on case-sensitive or normalization-sensitive volumes. Other filesystem name aliases, such as full Unicode
 * case folding (ß/ẞ), are unsupported and may bypass same-process serialization.
 * Not re-entrant: awaiting a same-key withFileLock from inside `fn` waits on itself forever. Same-key work started inside `fn` must not be awaited before `fn` returns.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const lockPath = resolve(targetPath);
  const parent = dirname(lockPath);
  opts.beforeCoordination?.();
  await mkdir(parent, { recursive: true });
  const canonicalParent = await new Promise<string>((resolve, reject) => {
    realpath.native(parent, (error, canonicalPath) => {
      if (error) reject(error);
      else resolve(canonicalPath);
    });
  });
  const leaf = basename(lockPath);
  const platform = process.platform;
  const queueLeaf = platform === "darwin" || platform === "win32"
    ? leaf.normalize("NFC").toUpperCase().toLowerCase()
    : leaf;
  const queueParent = platform === "win32" ? canonicalParent.toLowerCase() : canonicalParent;
  const key = join(queueParent, queueLeaf);
  return withQueuedFileWork(fileLockQueues, key, () => withCrossProcessFileLock(lockPath, fn, opts));
}

async function withCrossProcessFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  opts: FileLockOptions,
): Promise<T> {
  const { stale = 10_000, retries = 5 } = opts;

  // Ignore compromise only after release starts; loss of exclusion during the callback must reject its caller, never crash from a filesystem callback.
  let releasing = false;
  let compromised: { readonly error: unknown } | undefined;
  opts.beforeCoordination?.();
  const authority = opts.beforeCoordination && admittedLockFilesystem(opts.beforeCoordination);
  // Match the minimum age applied by the lock library when classifying a replacement holder.
  const contention = !authority && opts.classifyContention
    ? classifiedLockFilesystem(Math.max(stale || 0, 2000))
    : undefined;
  const filesystem = authority?.fs ?? contention?.fs;
  const release = await lockfile.lock(targetPath, {
    ...(filesystem ? { fs: filesystem } : {}),
    stale,
    retries: {
      retries,
      minTimeout: 50,
      maxTimeout: 500,
      factor: 2,
    },
    realpath: false,
    onCompromised: (error) => {
      if (!releasing) compromised = { error };
    },
  }).catch((error: unknown) => { throw authority?.refusedWith()?.error ?? contention?.classify(error) ?? error; });
  authority?.acquired();
  const releaseLock = async (): Promise<void> => {
    releasing = true;
    if (compromised !== undefined) throw compromised.error;
    await release();
  };

  let result: T;
  try {
    const acquisitionFailure = contention?.failure();
    if (acquisitionFailure) throw acquisitionFailure;
    // Opening an unlocked target in append mode can block replacement on Windows.
    if (opts.createTarget !== false) {
      opts.beforeCoordination?.();
      const handle = await open(targetPath, "a", 0o600);
      await handle.close();
    }
    result = await fn();
  } catch (callbackError) {
    try {
      await releaseLock();
    } catch (releaseError) {
      throw new AggregateError(
        [callbackError, releaseError],
        "file lock callback and release both failed",
      );
    }
    throw callbackError;
  }

  try {
    await releaseLock();
  } catch (releaseError) {
    throw new FileLockReleaseError(result, releaseError);
  }
  return result;
}
