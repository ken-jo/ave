/** All folder access uses this interface so reads can be fenced before touching paths. */
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, type FileHandle } from "node:fs/promises";
import { MarketplaceError } from "../errors.js";
import { platformFor } from "../../shared/platform.js";

type FolderEntryKind = "file" | "directory" | "link" | "special";

export interface FolderIdentity {
  /** Volume and file identity. Some filesystems report zero. */
  dev: bigint;
  ino: bigint;
}

export interface FolderStat extends FolderIdentity {
  kind: FolderEntryKind;
  size: number;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
  nlink?: bigint;
  /** An execute bit is set (macOS and Linux; never on Windows). */
  executable: boolean;
}

export interface FolderFileHandle {
  readonly path: string;
}

export interface FolderFs {
  /** The native capture checks the mounted volume behind this DOS device. */
  proveWindowsVolume?: boolean;
  lstat(path: string): Promise<FolderStat>;
  readlink(path: string): Promise<string>;
  readdir(path: string, expected?: FolderIdentity): Promise<string[]>;
  /** Directory-entry kinds come from the parent listing, without a lookup through the entry. */
  readdirKinds?(path: string): Promise<Map<string, FolderEntryKind>>;
  /** Where available, open without following links and read only if the handle matches the expected object. */
  readPinnedFile?(path: string, expected: FolderIdentity, maxBytes: number): Promise<Buffer>;
  /** Open for reading; refuses a final component that is a link where the OS can. */
  open(path: string): Promise<FolderFileHandle>;
  fstat(handle: FolderFileHandle): Promise<FolderStat>;
  /** The file's bytes, at most `maxBytes + 1` of them, so a caller sees a file larger than its limit. */
  read(handle: FolderFileHandle, maxBytes: number): Promise<Buffer>;
  close(handle: FolderFileHandle): Promise<void>;
  /** Query drive mappings without opening the drive; missing mappings are null, helper failures throw. */
  queryDosDevice(drive: string): Promise<string | null>;
}

function kindOf(stats: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): FolderEntryKind {
  if (stats.isSymbolicLink()) return "link";
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  return "special";
}

interface NodeHandle extends FolderFileHandle {
  readonly file: FileHandle;
}

function nodeHandle(handle: FolderFileHandle): FileHandle {
  const file = (handle as Partial<NodeHandle>).file;
  if (!file) throw new TypeError(`${handle.path} was not opened by this filesystem`);
  return file;
}

/** `O_NOFOLLOW` where the platform has it; Windows has none, and Node's open there follows reparse points. */
const NO_FOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const READ_CHUNK = 64 * 1024;

export function createNodeFolderFs(options: { platform: NodeJS.Platform; proveWindowsKind?: boolean; studioWindows?: boolean; queryDosDevice: (drive: string) => Promise<string | null>; windowsBindings?: () => readonly string[] }): FolderFs {
  const guardedWindows = options.platform === "win32" && options.proveWindowsKind === true;
  const executable = (mode: bigint) => platformFor(options.platform).mode.executable(mode);
  const stat = (info: BigIntStats): FolderStat => ({
    kind: kindOf(info),
    dev: info.dev,
    ino: info.ino,
    size: Number(info.size),
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    nlink: info.nlink,
    executable: executable(info.mode),
  });
  const bindings = () => options.windowsBindings?.() ?? [];
  return {
    ...(guardedWindows && { proveWindowsVolume: true }),
    async lstat(path) {
      if (!guardedWindows) return stat(await lstat(path, { bigint: true }));
      const { statWindowsFolderEntry } = await import("../../main/windows-folder-capture.js");
      return statWindowsFolderEntry(path, bindings());
    },
    async readlink(path) {
      // Package walks omit an unproved link; other reads refuse it.
      if (guardedWindows) {
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path}: Windows folder capture does not follow reparse points`, {
          detail: { reason: "unproved-link", path },
        });
      }
      return readlink(path);
    },
    async readdir(path, expected) {
      if (!guardedWindows) return readdir(path);
      if (!expected) throw new Error("Windows directory listing requires a pinned identity");
      const { listWindowsFolder } = await import("../../main/windows-folder-capture.js");
      return listWindowsFolder(path, expected, bindings());
    },
    ...(options.studioWindows && {
      async readdirKinds(path: string) {
        const entries = await readdir(path, { withFileTypes: true });
        return new Map(entries.map(entry => [entry.name, kindOf(entry)]));
      },
    }),
    ...(guardedWindows && {
      async readPinnedFile(path, expected, maxBytes) {
        const { readWindowsFolderFile } = await import("../../main/windows-folder-capture.js");
        return readWindowsFolderFile(path, expected, maxBytes, bindings());
      },
    }),
    async open(path) {
      if (guardedWindows) throw new Error("Windows file read requires a pinned identity");
      const file = await open(path, constants.O_RDONLY | NO_FOLLOW);
      const handle: NodeHandle = { path, file };
      return handle;
    },
    async fstat(handle) {
      return stat(await nodeHandle(handle).stat({ bigint: true }));
    },
    async read(handle, maxBytes) {
      const file = nodeHandle(handle);
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK, maxBytes + 1 - total));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        chunks.push(buffer.subarray(0, bytesRead));
        total += bytesRead;
        if (total > maxBytes) break;
      }
      return Buffer.concat(chunks, total);
    },
    async close(handle) {
      await nodeHandle(handle).close();
    },
    queryDosDevice: (drive) => options.queryDosDevice(drive),
  };
}
