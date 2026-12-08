import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";

export function verifiedFileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(":");
}

let windowsOrdinaryHandle: ((fd: number) => boolean) | undefined;

function bindWindowsOrdinaryHandle(): (fd: number) => boolean {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const getHandle = ffi.load(null).func("intptr_t uv_get_osfhandle(int)");
  const query = ffi.load("kernel32.dll").func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  return fd => {
    const attributes = Buffer.alloc(8); // FILE_ATTRIBUTE_TAG_INFO
    return Boolean(query(getHandle(fd), 9, attributes, attributes.length)) && (attributes.readUInt32LE(0) & 0x400) === 0;
  };
}

export function isOrdinaryFileHandle(fd: number, stat: BigIntStats): boolean {
  if (!stat.isFile() || stat.nlink !== 1n) return false;
  if (process.platform !== "win32") return true;
  try {
    windowsOrdinaryHandle ??= bindWindowsOrdinaryHandle();
    return windowsOrdinaryHandle(fd);
  } catch {
    return false;
  }
}
