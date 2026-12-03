/** All folder access uses this interface so reads can be fenced before touching paths. */
import { constants, type BigIntStats } from "node:fs";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { lstat, open, readdir, readlink, type FileHandle } from "node:fs/promises";
import { readWindowsFolderFile, listWindowsFolder } from "../../main/windows-path-kind-launcher.js";

type FolderEntryKind = "file" | "directory" | "link" | "special";

export interface FolderIdentity {
  /** Volume and file identity. Some filesystems report zero. */
  dev: bigint;
  ino: bigint;
}

export interface FolderStat extends FolderIdentity {
  kind: FolderEntryKind;
  size: number;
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

export function createNodeFolderFs(options: { platform: NodeJS.Platform; proveWindowsKind?: boolean; queryDosDevice: (drive: string) => Promise<string | null> }): FolderFs {
  const guardedWindows = options.platform === "win32" && options.proveWindowsKind === true;
  const executable = (mode: bigint) => options.platform !== "win32" && (mode & 0o111n) !== 0n;
  const stat = (info: BigIntStats): FolderStat => ({
    kind: kindOf(info),
    dev: info.dev,
    ino: info.ino,
    size: Number(info.size),
    executable: executable(info.mode),
  });
  return {
    ...(guardedWindows && { proveWindowsVolume: true }),
    async lstat(path) {
      if (!guardedWindows) return stat(await lstat(path, { bigint: true }));
      const [facts] = pinWindowsPaths([path]);
      if (!facts) throw new Error("Windows folder entry has no path evidence");
      if (facts.exists === false) throw Object.assign(new Error("Folder entry does not exist"), { code: "ENOENT" });
      if (facts.exists !== true || facts.volumeSerialNumber === null || facts.fileIndex === null
        || facts.ancestors.some((ancestor) => !admitWindowsReparse({ ...ancestor, ancestors: [] }))) {
        throw new Error("Windows folder entry cannot be verified without following a reparse point");
      }
      const dev = BigInt(facts.volumeSerialNumber);
      const ino = BigInt(facts.fileIndex);
      if (!admitWindowsReparse({ ...facts, ancestors: [] })) {
        return { kind: "link", dev, ino, size: 0, executable: false };
      }
      const entry = stat(await lstat(path, { bigint: true }));
      if (entry.dev !== dev || entry.ino !== ino || entry.kind !== (facts.directory ? "directory" : "file")) {
        throw new Error("Windows folder entry changed before its kind could be verified");
      }
      return entry;
    },
    readlink: (path) => readlink(path),
    async readdir(path, expected) {
      if (!guardedWindows) return readdir(path);
      if (!expected) throw new Error("Windows directory listing requires a pinned identity");
      return listWindowsFolder(path, expected);
    },
    ...(guardedWindows ? { readPinnedFile: readWindowsFolderFile } : {}),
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
