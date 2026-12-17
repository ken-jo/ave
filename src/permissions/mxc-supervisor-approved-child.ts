import type * as Ffi from "koffi";
import type { MxcApprovedReadHandleSource } from "./mxc-start-authorization.js";
import { adoptDirectoryHandles } from "./mxc-supervisor-cwd-hold.js";
import { PluginDirectoryReadGrantError } from "./plugin-directory-read-grant-types.js";

const STATUS_NO_MORE_FILES = 0x80000006;
const FILE_NAMES_INFORMATION = 12;
const FILE_ATTRIBUTE_TAG_INFO = 9;
const FILE_ID_INFO = 18;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const ID_QUERY_UNSUPPORTED = [1, 50, 87, 120]; // INVALID_FUNCTION, NOT_SUPPORTED, INVALID_PARAMETER, CALL_NOT_IMPLEMENTED
const DIRECTORY_OPEN_FLAGS = 0x02000000 | 0x00200000; // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
const CHILD_ACCESS = 0x100081; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA
const CHILD_SHARE = 0x3; // FILE_SHARE_READ | FILE_SHARE_WRITE
const CHILD_OPTIONS = 0x204020; // FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT
const OBJ_DONT_REPARSE = 0x1000;

export interface MxcApprovedReadHold {
  assertCurrent(): void;
  release(): void;
}

export function adoptMxcApprovedReadHold(
  kernel: Ffi.LibraryHandle,
  source: MxcApprovedReadHandleSource,
  holdChild: (leaf: bigint) => (() => void) | undefined,
): MxcApprovedReadHold {
  const unverified = () => new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  let releaseDirectories: (() => void) | undefined;
  let releaseChild: (() => void) | undefined;
  try {
    const attributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
    const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const lastError = kernel.func("uint32_t __stdcall GetLastError()");
    const { handles, release } = adoptDirectoryHandles(kernel, source);
    releaseDirectories = release;
    const leaf = handles.at(-1);
    if (leaf === undefined) throw unverified();
    const assertOrdinaryDirectory = (handle: number | bigint) => {
      const info = Buffer.alloc(8);
      if (!attributes(handle, FILE_ATTRIBUTE_TAG_INFO, info, info.length)) throw unverified();
      const flags = info.readUInt32LE();
      if ((flags & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 || info.readUInt32LE(4) !== 0) {
        throw new PluginDirectoryReadGrantError("plugin-read-root-reparse");
      }
      if ((flags & 0x10) === 0) throw unverified();
    };
    const readIdentity = (handle: number | bigint): Buffer | undefined => {
      const identity = Buffer.alloc(24); // 64-bit volume serial and 128-bit file ID
      if (attributes(handle, FILE_ID_INFO, identity, identity.length)) return identity;
      if (!ID_QUERY_UNSUPPORTED.includes(lastError())) throw unverified();
    };
    handles.forEach(assertOrdinaryDirectory);
    releaseChild = holdChild(leaf);
    handles.forEach(assertOrdinaryDirectory);
    return {
      assertCurrent() {
        if (handles.length === 0) throw unverified();
        handles.forEach(assertOrdinaryDirectory);
        // Reopen the approved name with attribute access, all sharing, and no following of the leaf.
        const reopened = open(source.canonicalPath, 0x80, 7, null, 3, DIRECTORY_OPEN_FLAGS, null);
        if (!reopened || reopened === -1 || reopened === -1n) throw unverified();
        try {
          const heldIdentity = readIdentity(leaf);
          const reopenedIdentity = readIdentity(reopened);
          if (heldIdentity !== undefined && reopenedIdentity !== undefined && !heldIdentity.equals(reopenedIdentity)) {
            throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
          }
          assertOrdinaryDirectory(reopened);
        } finally {
          close(reopened);
        }
      },
      release() {
        try { releaseChild?.(); } finally { releaseChild = undefined; release(); }
      },
    };
  } catch (error) {
    try { releaseChild?.(); } finally { releaseDirectories?.(); }
    if (error instanceof PluginDirectoryReadGrantError) throw error;
    throw new PluginDirectoryReadGrantError("plugin-read-root-unverified", { cause: error });
  }
}

export function holdMxcApprovedReadChild(ffi: typeof Ffi, kernel: Ffi.LibraryHandle, leaf: bigint): (() => void) | undefined {
  const ntdll = ffi.load("ntdll.dll");
  const UnicodeString = ffi.struct({ length: "uint16_t", maximumLength: "uint16_t", buffer: "void *" });
  const ObjectAttributes = ffi.struct({
    length: "uint32_t", root: "intptr_t", name: ffi.pointer(UnicodeString), flags: "uint32_t",
    securityDescriptor: "void *", securityQualityOfService: "void *",
  });
  const queryDirectory = ntdll.func(
    "int32_t __stdcall NtQueryDirectoryFile(intptr_t, void *, void *, void *, void *, void *, uint32_t, int, bool, void *, bool)",
  );
  const openChild = ntdll.func("__stdcall", "NtOpenFile", "int32_t", [
    "void *", "uint32_t", ffi.pointer(ObjectAttributes), "void *", "uint32_t", "uint32_t",
  ]);
  const readAttributes = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const entry = Buffer.alloc(4096);
  const ioStatus = Buffer.alloc(2 * ffi.sizeof("intptr_t"));
  const result = Buffer.alloc(ffi.sizeof("intptr_t"));
  const attributes = Buffer.alloc(8);

  let sawEntry = false;
  for (let restart = true; ; restart = false) {
    const status = queryDirectory(leaf, null, null, null, ioStatus, entry, entry.length, FILE_NAMES_INFORMATION, true, null, restart);
    if ((status >>> 0) === STATUS_NO_MORE_FILES) {
      if (sawEntry) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
      return undefined;
    }
    if (status !== 0) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    const length = entry.readUInt32LE(8);
    const bytesRead = result.length === 8 ? Number(ioStatus.readBigUInt64LE(8)) : ioStatus.readUInt32LE(4);
    if (length === 0 || length % 2 !== 0 || length > Math.min(bytesRead, entry.length) - 12) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    }
    const name = entry.subarray(12, 12 + length);
    const text = name.toString("utf16le");
    if (text === "." || text === "..") continue;
    sawEntry = true;
    if (/[\\/:]/u.test(text) || text.includes("\0")) continue;
    // Resolve one component from the held leaf so a pathname change cannot redirect this open.
    const object = {
      length: ffi.sizeof(ObjectAttributes), root: leaf, name: { length, maximumLength: length, buffer: name },
      flags: OBJ_DONT_REPARSE, securityDescriptor: null, securityQualityOfService: null,
    };
    if (openChild(result, CHILD_ACCESS, object, ioStatus, CHILD_SHARE, CHILD_OPTIONS) !== 0) continue;
    const handle = result.length === 8 ? result.readBigInt64LE() : BigInt(result.readInt32LE());
    let eligible = false;
    try {
      eligible = readAttributes(handle, FILE_ATTRIBUTE_TAG_INFO, attributes, attributes.length) !== 0
        && (attributes.readUInt32LE() & FILE_ATTRIBUTE_REPARSE_POINT) === 0 && attributes.readUInt32LE(4) === 0;
      // The NTFS approved-read hold test verifies that this share mask blocks replacement,
      // including FileRenameInfoEx with POSIX semantics. A held child keeps the leaf non-empty.
      // FSCTL_SET_REPARSE_POINT rejects non-empty directories.
      // https://learn.microsoft.com/en-us/windows-hardware/drivers/ifs/fsctl-set-reparse-point
      if (eligible) return () => { close(handle); };
    } finally {
      if (!eligible) close(handle);
    }
  }
}
