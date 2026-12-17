import type * as Ffi from "koffi";
import { PluginDirectoryReadGrantError } from "./plugin-directory-read-grant-types.js";

const STATUS_NO_MORE_FILES = 0x80000006;
const FILE_NAMES_INFORMATION = 12;
const FILE_ATTRIBUTE_TAG_INFO = 9;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const CHILD_ACCESS = 0x100081; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA
const CHILD_SHARE = 0x3; // FILE_SHARE_READ | FILE_SHARE_WRITE
const CHILD_OPTIONS = 0x204020; // FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT
const OBJ_DONT_REPARSE = 0x1000;

export function holdMxcApprovedReadChild(ffi: typeof Ffi, kernel: Ffi.LibraryHandle, leaf: bigint): () => void {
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
      throw new PluginDirectoryReadGrantError(sawEntry ? "plugin-read-root-unverified" : "plugin-read-root-empty");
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
