import type * as Ffi from "koffi";
import type { WindowsDacl } from "../shared/windows-path-facts.js";

export type MxcImageDacl = Pick<WindowsDacl, "owner" | "nullDacl" | "aces">;

/** Read the owner and DACL from the exact object the supervisor is holding. */
export function createMxcImageDaclReader(ffi: Pick<typeof Ffi, "decode">, kernel: Ffi.LibraryHandle, security: Ffi.LibraryHandle): (handle: number | bigint) => MxcImageDacl | undefined {
  const getSecurity = security.func("uint32_t __stdcall GetSecurityInfo(intptr_t, int, uint32_t, _Out_ void **, void *, _Out_ void **, void *, _Out_ void **)");
  const getAclInfo = security.func("bool __stdcall GetAclInformation(void *, void *, uint32_t, int)");
  const getAce = security.func("bool __stdcall GetAce(void *, uint32_t, _Out_ void **)");
  const stringifySid = security.func("bool __stdcall ConvertSidToStringSidW(const void *, _Out_ void **)");
  const free = kernel.func("void * __stdcall LocalFree(void *)");

  const sid = (pointer: unknown): string | null => {
    if (!pointer) return null;
    const text = [null];
    if (!stringifySid(pointer, text) || !text[0]) return null;
    try { return ffi.decode.string16(text[0]); } finally { free(text[0]); }
  };

  return handle => {
    const owner = [null], dacl = [null], descriptor = [null];
    // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
    if (getSecurity(handle, 1, 5, owner, null, dacl, null, descriptor) !== 0 || !descriptor[0]) return undefined;
    try {
      const ownerSid = sid(owner[0]);
      if (ownerSid === null) return undefined;
      const aces: MxcImageDacl["aces"][number][] = [];
      if (!dacl[0]) return { owner: ownerSid, nullDacl: true, aces };
      const sizeInfo = Buffer.alloc(12);
      if (!getAclInfo(dacl[0], sizeInfo, sizeInfo.length, 2)) return undefined; // AclSizeInformation
      const count = sizeInfo.readUInt32LE();
      for (let index = 0; index < count; index++) {
        const ace = [null];
        if (!getAce(dacl[0], index, ace) || !ace[0]) return undefined;
        const header = Buffer.from(ffi.decode(ace[0], "uint8_t", 4));
        const type = header.readUInt8(0), flags = header.readUInt8(1), size = header.readUInt16LE(2);
        if (type !== 0 && type !== 5) {
          aces.push({ type, flags, mask: 0, sid: null });
          continue;
        }
        if (size < (type === 0 ? 16 : 20)) return undefined;
        const bytes = Buffer.from(ffi.decode(ace[0], "uint8_t", size));
        const objectFlags = type === 5 ? bytes.readUInt32LE(8) : 0;
        const offset = type === 0 ? 8 : 12 + ((objectFlags & 1) ? 16 : 0) + ((objectFlags & 2) ? 16 : 0);
        if ((objectFlags & ~3) || size < offset + 8 || size < offset + 8 + 4 * bytes.readUInt8(offset + 1)) return undefined;
        const trustee = sid(bytes.subarray(offset));
        if (trustee === null) return undefined;
        aces.push({ type, flags, mask: bytes.readUInt32LE(4), sid: trustee });
      }
      return { owner: ownerSid, nullDacl: false, aces };
    } finally { free(descriptor[0]); }
  };
}
