import { chmodSync, constants, copyFileSync, createReadStream, fchmodSync, mkdirSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, open, opendir, rename, rm, rmdir, statfs, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { createUtf8FileAtomicIf, isCommittedAtomicStageCleanupError, replaceUtf8FileAtomicIf, replaceUtf8FileAtomicSyncIf, syncExistingFile, syncDirectorySync, withBoundAtomicWrite, writeUtf8FileAtomic, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { renameDirectory, renameFileOnceSync, retryOnFileLock, retryOnTransientFsLock, SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";
import { withFileLock, type FileLockOptions } from "../lib/with-file-lock.js";
import { assertAveHomeAuthorityEffect, aveHome, runAveHomeAuthorityEffect } from "./ave-home.js";

/** A host-issued effect bound to its logical authority destination. */
const EFFECT_ROOT = Symbol("Ave home authority root");
const MAX_WRITE_SUBMISSION_BYTES = 1024 * 1024;

export type AveHomeAuthorityEffect = (() => void) & { readonly [EFFECT_ROOT]?: string; readonly runEffect?: <T>(effect: () => T) => T };

export function bindAveHomeAuthority(path?: string, home?: string, current?: () => void): AveHomeAuthorityEffect {
  if (process.platform !== "win32") return () => {};
  const root = home ?? aveHome();
  return Object.assign(() => {
    current?.();
    assertAveHomeAuthorityEffect(root, path ?? root);
  }, {
    [EFFECT_ROOT]: resolve(root).toLowerCase(),
    runEffect: <T>(effect: () => T) => runAveHomeAuthorityEffect(root, path ?? root, current ? () => {
      current();
      return effect();
    } : effect),
  });
}

let publicationRoot: string | undefined;

/** Share admission across the assignments of one synchronous publication. */
export function publishAveHomeAuthority<T>(admit: AveHomeAuthorityEffect, publish: () => T): T {
  if (process.platform !== "win32") return publish();
  const previous = publicationRoot;
  if (previous !== undefined && previous === admit[EFFECT_ROOT]) return publish();
  return runBound(admit, () => {
    publicationRoot = admit[EFFECT_ROOT];
    try {
      return publish();
    } finally {
      publicationRoot = previous;
    }
  });
}

function runBound<T>(admit: AveHomeAuthorityEffect, effect: () => T): T {
  if (admit.runEffect) return admit.runEffect(effect);
  admit();
  return effect();
}

/** Bind the logical destination once, but acquire and release its authority anew
 * for each synchronous attempt. The caller must recheck its inputs on each attempt. */
export function retryAveHomeAuthorityWrite<T>(path: string, write: () => T): Promise<T> {
  const admit = bindAveHomeAuthority(path);
  return retryOnFileLock(async () => runBound(admit, write));
}

export function writeAveHomeAuthorityFile(path: string, content: string, mode?: number): void {
  withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => writeUtf8FileAtomicSync(path, content, mode));
}

/** Same bound writer and retry budget, yielding between attempts while the caller holds its lock. */
export function writeAveHomeAuthorityFileAsync(path: string, content: string, mode?: number): Promise<void> {
  return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () =>
    writeUtf8FileAtomic(path, content, mode, SYNC_UI_BLOCKING_ATTEMPTS));
}

export function replaceAveHomeAuthorityFileIf(...args: Parameters<typeof replaceUtf8FileAtomicSyncIf>): boolean {
  const [path] = args;
  return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => replaceUtf8FileAtomicSyncIf(...args));
}

export function replaceAveHomeAuthorityFileIfAsync(...args: Parameters<typeof replaceUtf8FileAtomicIf>): Promise<boolean> {
  const [path] = args;
  return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => replaceUtf8FileAtomicIf(...args));
}

export async function createAveHomeAuthorityFileIf(...args: Parameters<typeof createUtf8FileAtomicIf>): Promise<"written" | "skipped" | "cleanup-warning"> {
  const [path] = args;
  try {
    const created = await withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => createUtf8FileAtomicIf(...args));
    return created ? "written" : "skipped";
  } catch (error) {
    if (isCommittedAtomicStageCleanupError(error)) return "cleanup-warning";
    throw error;
  }
}

export function openReadOnlyFileSync(path: string, options?: { noFollow: true }): number {
  return openSync(path, constants.O_RDONLY | (options?.noFollow ? constants.O_NOFOLLOW ?? 0 : 0));
}

export function openNonblockingReadOnlyFileSync(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
}

export function openReadOnlyFile(path: string) {
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW ?? 0;
  return open(path, constants.O_RDONLY | noFollow);
}

export function streamReadOnlyFile(path: string) {
  return createReadStream(path);
}

export function openReadOnlyDirectory(path: string) {
  return opendir(path);
}

export async function availableFileSystemBytes(path: string): Promise<number> {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}

export interface AveHomeMoveRoots {
  readonly sourceHome: string;
  readonly destinationHome: string;
}

export function bindAveHomeMove(from: string, to: string, roots?: AveHomeMoveRoots): AveHomeAuthorityEffect {
  const source = bindAveHomeAuthority(from, roots?.sourceHome);
  const destination = bindAveHomeAuthority(to, roots?.destinationHome);
  if (source[EFFECT_ROOT] === destination[EFFECT_ROOT]) return destination;
  return Object.assign(() => { source(); destination(); }, {
    runEffect: <T>(effect: () => T) => runBound(source, () => runBound(destination, effect)),
  });
}

export function bindAveHomeFiles(destination: string, home?: string) {
  const admit = bindAveHomeAuthority(destination, home);
  const run = <T>(effect: () => T) => runBound(admit, effect);
  return {
    mkdir: (path: string, options?: Parameters<typeof mkdir>[1]) => run(() => mkdir(path, options)),
    mkdtemp: (prefix: string) => run(() => mkdtemp(prefix)),
    remove: (path: string, options: Parameters<typeof rm>[1]) => run(() => rm(path, options)),
    chmod: (path: string, mode: number) => run(() => chmod(path, mode)),
    syncExistingFile: (path: string) => run(() => syncExistingFile(path)),
    unlinkDurable: async (path: string) => {
      await run(() => unlink(path));
      syncDirectorySync(dirname(path));
    },
    link: (source: string, target: string) => run(() => link(source, target)),
    copyFile: (...args: Parameters<typeof copyFile>) => run(() => copyFile(...args)),
    utimes: (...args: Parameters<typeof utimes>) => run(() => utimes(...args)),
    rmdir: (path: string) => run(() => rmdir(path)),
    unlink: (path: string) => run(() => unlink(path)),
    symlink: (target: string, path: string) => run(() => symlink(target, path)),
    createExclusive: async (path: string, mode: number) => {
      const handle = await run(() => open(path, "wx", mode));
      return {
        stat: () => handle.stat({ bigint: true }),
        write: async (bytes: Uint8Array) => {
          // Admit each bounded submission, including short-write retries; oversized buffers stay within the write length limit.
          const size = bytes.byteLength;
          if (size === 0) return admit();
          let offset = 0;
          while (offset < size) {
            const { bytesWritten } = await run(() => handle.write(bytes, offset, Math.min(MAX_WRITE_SUBMISSION_BYTES, size - offset)));
            if (bytesWritten === 0) throw new Error("File write made no progress");
            offset += bytesWritten;
          }
        },
        close: () => handle.close(),
      };
    },
    write: (path: string, bytes: Uint8Array, options?: Parameters<typeof writeFile>[2]) => run(() => writeFile(path, bytes, options)),
    writeUtf8: async (path: string, content: string, mode: number): Promise<void> => {
      const handle = await run(() => open(path, "w", mode));
      try {
        await run(() => handle.writeFile(content, "utf-8"));
      } finally {
        await handle.close();
      }
    },
    rename: (from: string, to: string, move: typeof rename = rename, roots?: AveHomeMoveRoots) => {
      return runBound(bindAveHomeMove(from, to, roots), () => move(from, to));
    },
  };
}

export function retryAveHomeRename(from: string, to: string, move: typeof rename = rename, retry?: Parameters<typeof retryOnTransientFsLock>[1], roots?: AveHomeMoveRoots): Promise<void> {
  const admit = bindAveHomeMove(from, to, roots);
  return retryOnTransientFsLock(() => runBound(admit, () => move(from, to)), retry);
}

export function renameAveHomeDirectory(from: string, to: string, onRetry?: Parameters<typeof renameDirectory>[2], roots?: AveHomeMoveRoots): Promise<void> {
  return renameDirectory(from, to, onRetry, bindAveHomeMove(from, to, roots));
}

export function bindAveHomeFilesSync(destination: string) {
  const admit = bindAveHomeAuthority(destination);
  const run = <T>(effect: () => T) => runBound(admit, effect);
  return {
    mkdir: (path: string, options: Parameters<typeof mkdirSync>[1]) => run(() => mkdirSync(path, options)),
    chmod: (path: string, mode: number) => run(() => chmodSync(path, mode)),
    chmodDescriptor: (fd: number, mode: number) => run(() => fchmodSync(fd, mode)),
    // Publish relative to a held directory even if a child replaces its name during the copy.
    renameIntoDirectory: (from: string, to: string, directory: number) => {
      bindAveHomeMove(from, to)();
      if (process.platform === "linux") return renameFileOnceSync(from, `/proc/self/fd/${directory}/${basename(to)}`);
      if (process.platform !== "darwin") throw new Error("Unsupported directory-relative rename");
      const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
      const ffi: typeof import("koffi") = requireNative("koffi");
      const renameAt = ffi.load(null).func("int renameat(int, const char *, int, const char *)");
      if (renameAt(-2, from, directory, basename(to)) !== 0) throw new Error("Directory-relative rename failed");
    },
    rename: (from: string, to: string, roots?: AveHomeMoveRoots) => {
      runBound(bindAveHomeMove(from, to, roots), () => renameFileOnceSync(from, to));
    },
    remove: (path: string, options: Parameters<typeof rmSync>[1]) => run(() => rmSync(path, options)),
    unlink: (path: string) => run(() => unlinkSync(path)),
    write: (path: string, content: string | Uint8Array, options?: Parameters<typeof writeFileSync>[2]) => run(() => writeFileSync(path, content, options)),
    /** Never replaces an existing target. */
    copy: (source: string, target: string) => run(() => copyFileSync(source, target, constants.COPYFILE_EXCL)),
  };
}

export function withAveHomeAuthorityLock<T>(path: string, work: () => Promise<T>, options?: Omit<FileLockOptions, "beforeCoordination">): Promise<T> {
  return withFileLock(path, work, process.platform === "win32"
    ? { ...options, createTarget: false, beforeCoordination: bindAveHomeAuthority(path) }
    : options);
}

/** Preserve eager directory creation on POSIX. Windows prepares it at the admitted write. */
export function prepareAppSettingsDirectory(path: string): void {
  if (process.platform !== "win32") mkdirSync(path, { recursive: true });
}
