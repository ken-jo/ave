import { guardWindowsHomeEffect } from "./windows-home-proof.js";
import { chmodSync, constants, copyFileSync, createReadStream, fchmodSync, mkdirSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, opendir, rename, rm, rmdir, statfs, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createRequire } from "node:module";
import { createUtf8FileAtomicSyncIf, isCommittedAtomicStageCleanupError, replaceUtf8FileAtomicSyncIf, withBoundAtomicWrite, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { renameDirectory, renameFileOnceSync, retryOnTransientFsLock } from "../lib/transient-fs-lock-retry.js";
import { withFileLock, type FileLockOptions } from "../lib/with-file-lock.js";
import { assertAveHomeAuthorityEffect, aveHome } from "./ave-home.js";

/** A host-issued effect bound to its logical authority destination. */
const EFFECT_ROOT = Symbol("Ave home authority root");
const MAX_WRITE_SUBMISSION_BYTES = 1024 * 1024;

export type AveHomeAuthorityEffect = (() => void) & { readonly [EFFECT_ROOT]?: string };

export function bindAveHomeAuthority(path?: string, home?: string): AveHomeAuthorityEffect {
  if (process.platform !== "win32") return () => {};
  const root = home ?? aveHome();
  return Object.assign(() => assertAveHomeAuthorityEffect(root, path ?? root), { [EFFECT_ROOT]: resolve(root).toLowerCase() });
}

let publicationRoot: string | undefined;

/** Share admission across the assignments of one synchronous publication. */
export function publishAveHomeAuthority<T>(admit: AveHomeAuthorityEffect, publish: () => T): T {
  if (process.platform !== "win32") return publish();
  const previous = publicationRoot;
  if (previous === undefined || previous !== admit[EFFECT_ROOT]) admit();
  publicationRoot = admit[EFFECT_ROOT];
  try {
    return guardWindowsHomeEffect(publish);
  } finally {
    publicationRoot = previous;
  }
}

export function writeAveHomeAuthorityFile(path: string, content: string, mode?: number): void {
  withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => writeUtf8FileAtomicSync(path, content, mode));
}

export function replaceAveHomeAuthorityFileIf(...args: Parameters<typeof replaceUtf8FileAtomicSyncIf>): boolean {
  const [path] = args;
  return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => replaceUtf8FileAtomicSyncIf(...args));
}

export function createAveHomeAuthorityFileIf(...args: Parameters<typeof createUtf8FileAtomicSyncIf>): "written" | "skipped" | "cleanup-warning" {
  const [path] = args;
  try {
    return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () => createUtf8FileAtomicSyncIf(...args) ? "written" : "skipped");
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

export function bindAveHomeMove(from: string, to: string, roots?: AveHomeMoveRoots): () => void {
  const source = bindAveHomeAuthority(from, roots?.sourceHome);
  const destination = bindAveHomeAuthority(to, roots?.destinationHome);
  if (source[EFFECT_ROOT] === destination[EFFECT_ROOT]) return destination;
  return () => {
    source();
    destination();
  };
}

export function bindAveHomeFiles(destination: string, home?: string) {
  const admit = bindAveHomeAuthority(destination, home);
  return {
    mkdir: (path: string, options?: Parameters<typeof mkdir>[1]) => {
      admit();
      return guardWindowsHomeEffect(() => mkdir(path, options));
    },
    mkdtemp: (prefix: string) => {
      admit();
      return guardWindowsHomeEffect(() => mkdtemp(prefix));
    },
    remove: (path: string, options: Parameters<typeof rm>[1]) => {
      admit();
      return guardWindowsHomeEffect(() => rm(path, options));
    },
    chmod: (path: string, mode: number) => {
      admit();
      return guardWindowsHomeEffect(() => chmod(path, mode));
    },
    copyFile: (...args: Parameters<typeof copyFile>) => {
      admit();
      return guardWindowsHomeEffect(() => copyFile(...args));
    },
    utimes: (...args: Parameters<typeof utimes>) => {
      admit();
      return guardWindowsHomeEffect(() => utimes(...args));
    },
    rmdir: (path: string) => {
      admit();
      return guardWindowsHomeEffect(() => rmdir(path));
    },
    unlink: (path: string) => {
      admit();
      return guardWindowsHomeEffect(() => unlink(path));
    },
    symlink: (target: string, path: string) => {
      admit();
      return guardWindowsHomeEffect(() => symlink(target, path));
    },
    createExclusive: async (path: string, mode: number) => {
      admit();
      const handle = await guardWindowsHomeEffect(() => open(path, "wx", mode));
      return {
        stat: () => guardWindowsHomeEffect(() => handle.stat({ bigint: true })),
        write: async (bytes: Uint8Array) => {
          // Admit each bounded submission, including short-write retries; oversized buffers stay within the write length limit.
          const size = bytes.byteLength;
          if (size === 0) return admit();
          let offset = 0;
          while (offset < size) {
            admit();
            const { bytesWritten } = await guardWindowsHomeEffect(async () => {
              const result = await handle.write(bytes, offset, Math.min(MAX_WRITE_SUBMISSION_BYTES, size - offset));
              if (result.bytesWritten === 0) throw new Error("File write made no progress");
              return result;
            });
            offset += bytesWritten;
          }
        },
        close: () => guardWindowsHomeEffect(() => handle.close()),
      };
    },
    write: (path: string, bytes: Uint8Array, options?: Parameters<typeof writeFile>[2]) => {
      admit();
      return guardWindowsHomeEffect(() => writeFile(path, bytes, options));
    },
    writeUtf8: async (path: string, content: string, mode: number): Promise<void> => {
      admit();
      const handle = await guardWindowsHomeEffect(() => open(path, "w", mode));
      try {
        admit();
        await guardWindowsHomeEffect(() => handle.writeFile(content, "utf-8"));
      } finally {
        await guardWindowsHomeEffect(() => handle.close());
      }
    },
    rename: (from: string, to: string, move: typeof rename = rename, roots?: AveHomeMoveRoots) => {
      bindAveHomeMove(from, to, roots)();
      return guardWindowsHomeEffect(() => move(from, to));
    },
  };
}

export function retryAveHomeRename(from: string, to: string, move: typeof rename = rename, retry?: Parameters<typeof retryOnTransientFsLock>[1], roots?: AveHomeMoveRoots): Promise<void> {
  const admit = bindAveHomeMove(from, to, roots);
  return retryOnTransientFsLock(() => {
    admit();
    return guardWindowsHomeEffect(() => move(from, to));
  }, retry);
}

export function renameAveHomeDirectory(from: string, to: string, onRetry?: Parameters<typeof renameDirectory>[2], roots?: AveHomeMoveRoots): Promise<void> {
  return renameDirectory(from, to, onRetry, bindAveHomeMove(from, to, roots));
}

export function bindAveHomeFilesSync(destination: string) {
  const admit = bindAveHomeAuthority(destination);
  return {
    mkdir: (path: string, options: Parameters<typeof mkdirSync>[1]) => {
      admit();
      return guardWindowsHomeEffect(() => mkdirSync(path, options));
    },
    chmod: (path: string, mode: number) => {
      admit();
      guardWindowsHomeEffect(() => chmodSync(path, mode));
    },
    chmodDescriptor: (fd: number, mode: number) => {
      admit();
      guardWindowsHomeEffect(() => fchmodSync(fd, mode));
    },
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
      bindAveHomeMove(from, to, roots)();
      guardWindowsHomeEffect(() => renameFileOnceSync(from, to));
    },
    remove: (path: string, options: Parameters<typeof rmSync>[1]) => {
      admit();
      guardWindowsHomeEffect(() => rmSync(path, options));
    },
    unlink: (path: string) => {
      admit();
      guardWindowsHomeEffect(() => unlinkSync(path));
    },
    write: (path: string, content: string | Uint8Array, options?: Parameters<typeof writeFileSync>[2]) => {
      admit();
      guardWindowsHomeEffect(() => writeFileSync(path, content, options));
    },
    /** Never replaces an existing target. */
    copy: (source: string, target: string) => {
      admit();
      guardWindowsHomeEffect(() => copyFileSync(source, target, constants.COPYFILE_EXCL));
    },
  };
}

export function withAveHomeAuthorityLock<T>(path: string, work: () => Promise<T>, options?: Omit<FileLockOptions, "beforeCoordination">): Promise<T> {
  return guardWindowsHomeEffect(() => withFileLock(path, work, process.platform === "win32"
    ? { ...options, createTarget: false, beforeCoordination: bindAveHomeAuthority(path) }
    : options));
}

/** Preserve eager directory creation on POSIX. Windows prepares it at the admitted write. */
export function prepareAppSettingsDirectory(path: string): void {
  if (process.platform !== "win32") mkdirSync(path, { recursive: true });
}
