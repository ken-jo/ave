import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
import type * as Ffi from "koffi";

export function verifiedFileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(":");
}

let windowsOrdinaryHandle: ((fd: number) => boolean) | undefined;

export function bindWindowsFileHandle(ffi: typeof Ffi): (fd: number) => number | bigint {
  return ffi.load(null).func("intptr_t uv_get_osfhandle(int)");
}

function bindWindowsOrdinaryHandle(): (fd: number) => boolean {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const getHandle = bindWindowsFileHandle(ffi);
  const query = ffi.load("kernel32.dll").func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  return fd => {
    const attributes = Buffer.alloc(8); // FILE_ATTRIBUTE_TAG_INFO
    return Boolean(query(getHandle(fd), 9, attributes, attributes.length)) && (attributes.readUInt32LE(0) & 0x400) === 0;
  };
}

export interface WindowsHandleMetadata {
  /** FILE_ID_INFO, as the path-kind helper renders object identity. */
  readonly volumeSerial: string;
  readonly fileId: string;
  /** BY_HANDLE_FILE_INFORMATION, as Node's bigint stat renders dev, ino, nlink and size. */
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly attributes: number;
  readonly changeTime?: string;
}

let windowsHandleMetadataReader: ((path: string, clock: boolean) => WindowsHandleMetadata | undefined) | undefined;

function bindWindowsHandleMetadata(): (path: string, clock: boolean) => WindowsHandleMetadata | undefined {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)");
  const legacy = kernel.func("int __stdcall GetFileInformationByHandle(intptr_t, void *)");
  const query = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  return (path, clock) => {
    // FILE_READ_ATTRIBUTES only, OPEN_EXISTING, no-follow and directory-capable: the object is never opened for its data.
    const handle = open(path, 0x80, 0x07, null, 3, 0x00200000 | 0x02000000, 0);
    if (BigInt(handle) === -1n) return undefined;
    let observed: WindowsHandleMetadata | undefined;
    try {
      const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
      const id = Buffer.alloc(24); // FILE_ID_INFO
      if (!legacy(handle, info) || !query(handle, 18, id, id.length)) return undefined;
      const basic = clock ? Buffer.alloc(40) : undefined; // FILE_BASIC_INFO
      if (basic && !query(handle, 0, basic, basic.length)) return undefined;
      observed = {
        ...(basic && { changeTime: `0x${basic.readBigUInt64LE(24).toString(16).padStart(16, "0")}` }),
        volumeSerial: `0x${id.readBigUInt64LE(0).toString(16).padStart(16, "0")}`,
        fileId: `0x${Buffer.from(id.subarray(8)).reverse().toString("hex")}`,
        dev: BigInt(info.readUInt32LE(28)),
        ino: (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)),
        nlink: BigInt(info.readUInt32LE(40)),
        size: (BigInt(info.readUInt32LE(32)) << 32n) | BigInt(info.readUInt32LE(36)),
        attributes: info.readUInt32LE(0),
      };
    } finally {
      // A failed close fails the observation closed.
      if (!close(handle)) observed = undefined;
    }
    return observed;
  };
}

/** One no-follow, metadata-only handle observation of a Windows path; undefined when it cannot be taken. */
export function windowsHandleMetadata(path: string, clock = false): WindowsHandleMetadata | undefined {
  try {
    windowsHandleMetadataReader ??= bindWindowsHandleMetadata();
    return windowsHandleMetadataReader(toNamespacedPath(path), clock);
  } catch {
    return undefined;
  }
}

export function isOrdinaryFileHandle(fd: number, stat: BigIntStats): boolean {
  if (!stat.isFile() || stat.nlink !== 1n) return false;
  if (process.platform !== "win32") return true;
  return isWindowsReparseFreeHandle(fd);
}

export function isWindowsReparseFreeHandle(fd: number): boolean {
  try {
    windowsOrdinaryHandle ??= bindWindowsOrdinaryHandle();
    return windowsOrdinaryHandle(fd);
  } catch {
    return false;
  }
}
