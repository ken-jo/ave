import type * as Ffi from "koffi";
import type { WindowsDacl } from "./decode.js";

export type HeldDacl = Pick<WindowsDacl, "owner" | "group" | "nullDacl" | "aces">;

/** Read the owner and DACL from the exact object the caller is holding. */
export function createHeldDaclReader(ffi: Pick<typeof Ffi, "address" | "decode">, kernel: Ffi.LibraryHandle, security: Ffi.LibraryHandle, mode: "home" | "image"): (handle: number | bigint) => HeldDacl | undefined {
  const getSecurity = security.func(`uint32_t __stdcall GetSecurityInfo(intptr_t, int, uint32_t, _Out_ void **, ${mode === "home" ? "_Out_ void **" : "void *"}, _Out_ void **, void *, _Out_ void **)`);
  const control = mode === "home" ? security.func("int __stdcall GetSecurityDescriptorControl(void *, void *, void *)") : undefined;
  const getDescriptorLength = security.func("uint32_t __stdcall GetSecurityDescriptorLength(void *)");
  const isValidAcl = security.func("bool __stdcall IsValidAcl(void *)");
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
    const owner = [null], group = mode === "home" ? [null] : null, dacl = [null], descriptor = [null];
    // SE_FILE_OBJECT, OWNER | DACL, plus GROUP for home-boundary comparisons.
    try {
      if (getSecurity(handle, 1, group ? 7 : 5, owner, group, dacl, null, descriptor) !== 0 || !descriptor[0]) return undefined;
      if (control) {
        const flags = Buffer.alloc(2);
        if (!control(descriptor[0], flags, Buffer.alloc(4)) || (flags.readUInt16LE() & 0x1004) !== 0x1004) return undefined;
      }
      const ownerSid = sid(owner[0]);
      if (ownerSid === null) return undefined;
      const groupSid = group ? sid(group[0]) : null;
      if (group && !groupSid) return undefined;
      const principal = { owner: ownerSid, ...(groupSid && { group: groupSid }) };
      const aces: HeldDacl["aces"][number][] = [];
      if (!dacl[0]) return { ...principal, nullDacl: true, aces };
      const descriptorStart = ffi.address(descriptor[0]);
      const descriptorEnd = descriptorStart + BigInt(getDescriptorLength(descriptor[0]));
      const aclStart = ffi.address(dacl[0]);
      if (aclStart < descriptorStart || aclStart + 8n > descriptorEnd) return undefined;
      const aclHeader = Buffer.from(ffi.decode(dacl[0], "uint8_t", 8));
      const aclSize = aclHeader.readUInt16LE(2);
      if (aclSize < 8 || aclStart + BigInt(aclSize) > descriptorEnd || !isValidAcl(dacl[0])) return undefined;
      const sizeInfo = Buffer.alloc(12);
      if (!getAclInfo(dacl[0], sizeInfo, sizeInfo.length, 2)) return undefined; // AclSizeInformation
      const count = sizeInfo.readUInt32LE();
      const used = sizeInfo.readUInt32LE(4);
      if (used < 8 || used > aclSize || count !== aclHeader.readUInt16LE(4) || count > (used - 8) / 4) return undefined;
      const aclEnd = aclStart + BigInt(used);
      let expectedAce = aclStart + 8n;
      for (let index = 0; index < count; index++) {
        const ace = [null];
        if (!getAce(dacl[0], index, ace) || !ace[0]) return undefined;
        const aceStart = ffi.address(ace[0]);
        if (aceStart !== expectedAce || aceStart + 4n > aclEnd) return undefined;
        const header = Buffer.from(ffi.decode(ace[0], "uint8_t", 4));
        const type = header.readUInt8(0), flags = header.readUInt8(1), size = header.readUInt16LE(2);
        if (size < 4 || size % 4 !== 0 || aceStart + BigInt(size) > aclEnd) return undefined;
        expectedAce = aceStart + BigInt(size);
        if (type !== 0 && !(mode === "home" && type === 1) && type !== 5) {
          aces.push({ type, flags, mask: 0, sid: null });
          continue;
        }
        if (size < (type === 5 ? 20 : 16)) return undefined;
        const bytes = Buffer.from(ffi.decode(ace[0], "uint8_t", size));
        const objectFlags = type === 5 ? bytes.readUInt32LE(8) : 0;
        const offset = type !== 5 ? 8 : 12 + ((objectFlags & 1) ? 16 : 0) + ((objectFlags & 2) ? 16 : 0);
        if ((objectFlags & ~3) || size < offset + 8 || size < offset + 8 + 4 * bytes.readUInt8(offset + 1)) return undefined;
        const trustee = sid(bytes.subarray(offset));
        if (trustee === null) return undefined;
        aces.push({ type, flags, mask: bytes.readUInt32LE(4), sid: trustee });
      }
      if (expectedAce !== aclEnd) return undefined;
      return { ...principal, nullDacl: false, aces };
    } catch {
      return undefined;
    } finally { if (descriptor[0]) free(descriptor[0]); }
  };
}
