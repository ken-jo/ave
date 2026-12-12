import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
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
}

let windowsFileHandles: ReturnType<typeof bindWindowsFileHandles> | undefined;

function bindWindowsFileHandles() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)");
  const legacy = kernel.func("int __stdcall GetFileInformationByHandle(intptr_t, void *)");
  const query = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  return {
    open: (path: string, access: number, share: number): number | bigint | undefined => {
      // OPEN_EXISTING, OPEN_REPARSE_POINT and BACKUP_SEMANTICS.
      const handle = open(toNamespacedPath(path), access, share, null, 3, 0x00200000 | 0x02000000, 0) as number | bigint;
      return BigInt(handle) === -1n ? undefined : handle;
    },
    metadata(handle: number | bigint): WindowsHandleMetadata | undefined {
      const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
      const id = Buffer.alloc(24); // FILE_ID_INFO
      if (!legacy(handle, info) || !query(handle, 18, id, id.length)) return undefined;
      return {
        volumeSerial: `0x${id.readBigUInt64LE(0).toString(16).padStart(16, "0")}`,
        fileId: `0x${Buffer.from(id.subarray(8)).reverse().toString("hex")}`,
        dev: BigInt(info.readUInt32LE(28)),
        ino: (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)),
        nlink: BigInt(info.readUInt32LE(40)),
        size: (BigInt(info.readUInt32LE(32)) << 32n) | BigInt(info.readUInt32LE(36)),
        attributes: info.readUInt32LE(0),
      };
    },
    close,
  };
}

/** One no-follow, metadata-only handle observation of a Windows path; undefined when it cannot be taken. */
export function windowsHandleMetadata(path: string): WindowsHandleMetadata | undefined {
  try {
    windowsFileHandles ??= bindWindowsFileHandles();
    const handles = windowsFileHandles;
    const handle = handles.open(path, 0x80, 0x07);
    if (handle === undefined) return undefined;
    let observed: WindowsHandleMetadata | undefined;
    try {
      observed = handles.metadata(handle);
    } finally {
      if (!handles.close(handle)) observed = undefined;
    }
    return observed;
  } catch {
    return undefined;
  }
}

let readWindowsHandleOwner: ReturnType<typeof bindWindowsHandleOwner> | undefined;

function bindWindowsHandleOwner() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const security = ffi.load("advapi32.dll");
  const getSecurity = security.func("uint32_t __stdcall GetSecurityInfo(intptr_t, int, uint32_t, _Out_ void **, void *, void *, void *, _Out_ void **)");
  const stringify = security.func("bool __stdcall ConvertSidToStringSidW(const void *, _Out_ void **)");
  const free = ffi.load("kernel32.dll").func("void * __stdcall LocalFree(void *)");
  return (handle: number | bigint): string | undefined => {
    const owner = [null];
    const descriptor = [null];
    if (getSecurity(handle, 1, 1, owner, null, null, null, descriptor) !== 0) return undefined;
    try {
      const text = [null];
      if (owner[0] === null || !stringify(owner[0], text)) return undefined;
      try { return ffi.decode.string16(text[0]); } finally { free(text[0]); }
    } finally {
      free(descriptor[0]);
    }
  };
}

let directoryPins: WeakMap<HeldWindowsOwnedDirectory, number | bigint> | undefined;
let copyDirectoryPins: ReturnType<typeof bindCopyDirectoryPins> | undefined;

function bindCopyDirectoryPins() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
  const times = kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
  const current = kernel.func("intptr_t __stdcall GetCurrentProcess()");
  const duplicate = kernel.func("int __stdcall DuplicateHandle(intptr_t, intptr_t, intptr_t, void *, uint32_t, int, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  return (pid: number, creationTime: string, handles: readonly (number | bigint)[]): boolean => {
    const helper = open(0x101040, 0, pid); // Synchronize, limited query and duplicate handle.
    if (!helper) return false;
    try {
      const creation = Buffer.alloc(8);
      if (!times(helper, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))
        || creation.readBigUInt64LE().toString() !== creationTime) return false;
      const parent = current();
      const result = Buffer.alloc(8);
      // The helper owns the copies from here. Even partial copies last until it exits.
      return handles.every(handle => duplicate(parent, handle, helper, result, 0, 0, 2) !== 0)
        && wait(helper, 0) === 258;
    } finally {
      close(helper);
    }
  };
}

export function retainWindowsDirectoryPinsInJobKeeper(pid: number, creationTime: string, pins: readonly HeldWindowsOwnedDirectory[]): boolean {
  const handles = pins.map(pin => directoryPins?.get(pin));
  if (handles.length === 0 || handles.some(handle => handle === undefined)) return false;
  try {
    copyDirectoryPins ??= bindCopyDirectoryPins();
    return copyDirectoryPins(pid, creationTime, handles.filter(handle => handle !== undefined));
  } catch {
    return false;
  }
}

export interface HeldWindowsOwnedDirectory {
  /** The held object identity, when it is an ordinary directory. */
  identity(): Pick<WindowsHandleMetadata, "volumeSerial" | "fileId"> | undefined;
  matches(identity: Pick<WindowsHandleMetadata, "volumeSerial" | "fileId">, owner: string): boolean;
  release(): void;
}

/** Pin an ordinary directory against rename and delete while allowing traversal and writes. */
export function holdWindowsOwnedDirectory(path: string): HeldWindowsOwnedDirectory | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    windowsFileHandles ??= bindWindowsFileHandles();
    const handles = windowsFileHandles;
    readWindowsHandleOwner ??= bindWindowsHandleOwner();
    const readOwner = readWindowsHandleOwner;
    // The retained shell directory hold: traverse, attributes and owner reads; no delete sharing.
    const handle = handles.open(path, 0x200a0, 0x03);
    if (handle === undefined) return undefined;
    let released = false;
    const held: HeldWindowsOwnedDirectory = {
      identity() {
        if (released) return undefined;
        try {
          const facts = handles.metadata(handle);
          return facts !== undefined && (facts.attributes & (0x10 | 0x400)) === 0x10 ? facts : undefined;
        } catch {
          return undefined;
        }
      },
      matches(identity, owner) {
        if (released) return false;
        try {
          const facts = handles.metadata(handle);
          return facts !== undefined && (facts.attributes & (0x10 | 0x400)) === 0x10
            && facts.volumeSerial === identity.volumeSerial && facts.fileId === identity.fileId && readOwner(handle) === owner;
        } catch {
          return false;
        }
      },
      release() {
        if (released) return;
        released = true;
        directoryPins?.delete(held);
        if (!handles.close(handle)) throw new Error("Could not release the directory handle");
      },
    };
    directoryPins ??= new WeakMap();
    directoryPins.set(held, handle);
    return held;
  } catch {
    return undefined;
  }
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
