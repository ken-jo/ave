import { INVALID_WINDOWS_PATH_FACTS_RESPONSE, isWindowsDaclAccessFlag } from "./protocol.js";

export interface WindowsPathComponentFacts {
  readonly exists: boolean | null;
  readonly canonical: string | null;
  readonly volumeSerial: string | null;
  readonly fileId: string | null;
  /** The 32-bit volume serial exposed as Node's bigint dev. */
  readonly volumeSerialNumber: string | null;
  /** The legacy 64-bit file index exposed as Node's bigint ino. */
  readonly fileIndex: string | null;
  /** Filesystem reported by the retained native handle; absent in older helper output. */
  readonly fileSystemName?: string | null;
  /** FILE_BASIC_INFO.ChangeTime from the pinned handle; changes on content, metadata or ACL change. */
  readonly changeTime: string | null;
  readonly attributes: number;
  readonly reparseTag: number;
  readonly directory: boolean;
  /** Substitute name read from the retained link handle; null for other objects. */
  readonly reparseTarget: string | null;
}

export interface WindowsPathFacts extends WindowsPathComponentFacts {
  readonly ancestors: readonly WindowsPathComponentFacts[];
}

interface WindowsAce {
  readonly type: number;
  readonly flags: number;
  readonly mask: number;
  readonly sid: string | null;
  readonly account?: string;
}

export interface WindowsDacl {
  readonly identity: { readonly volumeSerial: string; readonly fileId: string };
  readonly owner: string;
  readonly group?: string;
  readonly protected: boolean;
  readonly nullDacl: boolean;
  readonly aces: readonly WindowsAce[];
  readonly sacl?: {
    readonly integrityLabel: WindowsIntegrityLabel | null;
    readonly dynamicAccessControl: boolean;
  };
}

export interface WindowsDaclFacts extends WindowsPathFacts {
  readonly currentUserSid: string;
  readonly elevated: boolean;
  readonly defaultOwnerIsUser?: boolean;
  readonly dacl: WindowsDacl | null;
  readonly parent?: WindowsDacl | null;
  readonly contentHex?: string | null;
}

const SID_PATTERN = /^S-1-[0-9-]+$/;
const HEX_64_PATTERN = /^0x[0-9a-f]{16}$/;
const HEX_128_PATTERN = /^0x[0-9a-f]{32}$/;

function isUint(value: unknown, maximum = 0xffffffff): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum;
}

function isComponent(value: unknown): value is WindowsPathComponentFacts {
  if (value === null || typeof value !== "object") return false;
  const row = value as WindowsPathComponentFacts;
  if (row.fileSystemName !== undefined && row.fileSystemName !== null
    && (typeof row.fileSystemName !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(row.fileSystemName))) return false;
  if (row.reparseTarget !== null && (typeof row.reparseTarget !== "string" || !row.reparseTarget || row.reparseTarget.includes("\0"))) return false;
  if (![true, false, null].includes(row.exists) || !isUint(row.attributes) || !isUint(row.reparseTag) || typeof row.directory !== "boolean") return false;
  if (row.exists === true ? typeof row.changeTime !== "string" || !HEX_64_PATTERN.test(row.changeTime) : row.changeTime !== null) {
    throw new Error("Invalid Windows path pin changeTime");
  }
  if (row.exists !== true) return [row.canonical, row.volumeSerial, row.fileId, row.volumeSerialNumber, row.fileIndex].every(field => field === null)
    && row.attributes === 0 && row.reparseTag === 0 && !row.directory;
  return typeof row.canonical === "string" && row.canonical.length > 0
    && typeof row.volumeSerial === "string" && HEX_64_PATTERN.test(row.volumeSerial)
    && typeof row.fileId === "string" && HEX_128_PATTERN.test(row.fileId)
    && typeof row.volumeSerialNumber === "string" && HEX_64_PATTERN.test(row.volumeSerialNumber)
    && BigInt(row.volumeSerialNumber) <= 0xffffffffn
    && typeof row.fileIndex === "string" && HEX_64_PATTERN.test(row.fileIndex);
}

function isDescriptor(value: unknown): value is WindowsDacl {
  if (value === null || typeof value !== "object") return false;
  const row = value as WindowsDacl;
  return typeof row.owner === "string" && SID_PATTERN.test(row.owner) && (row.group === undefined || (typeof row.group === "string" && SID_PATTERN.test(row.group)))
    && typeof row.protected === "boolean" && typeof row.nullDacl === "boolean"
    && row.identity !== null && typeof row.identity === "object"
    && typeof row.identity.volumeSerial === "string" && HEX_64_PATTERN.test(row.identity.volumeSerial)
    && typeof row.identity.fileId === "string" && HEX_128_PATTERN.test(row.identity.fileId)
    && Array.isArray(row.aces) && (!row.nullDacl || row.aces.length === 0)
    && row.aces.every(ace => ace !== null && typeof ace === "object" && isUint(ace.type, 255) && isUint(ace.flags, 255)
      && isUint(ace.mask) && (ace.sid === null || (typeof ace.sid === "string" && SID_PATTERN.test(ace.sid)))
      && (ace.account === undefined || typeof ace.account === "string"));
}

interface WindowsIntegrityLabel {
  readonly sid: string;
  readonly policy: number;
  readonly flags: number;
}

export interface WindowsFileDacl {
  readonly volumeSerialNumber: string;
  readonly fileIndex: string;
  readonly changeTime: string;
  readonly ownerSid: string;
  readonly control: number;
  readonly aceCount: number;
  readonly aclHex: string | null;
  readonly integrityLabel: WindowsIntegrityLabel | null;
  readonly dynamicAccessControl: boolean;
}

const DACL_PRESENT = 0x0004;
const FILE_DACL_CONTROL_MASK = 0x1500 | DACL_PRESENT;

const ACL_HEADER_BYTES = 8;
const ACE_HEADER_BYTES = 4;
const SID_HEADER_BYTES = 8;
const SID_MAX_SUB_AUTHORITIES = 15;

// SID offset in each ACE layout NTFS keeps in a file DACL. Mask then SID: allow, deny, audit, alarm and their callback
// forms. Mask, flags, optional GUIDs then SID: the object forms, which need ACL revision 4. Other types never qualify.
// Like the native validator, a SID only has to fit; callback data may follow it.
function aceSidOffset(ace: Buffer, revision: number): number | undefined {
  switch (ace[0]) {
    case 0x00: case 0x01: case 0x02: case 0x03: case 0x09: case 0x0a: case 0x0d: case 0x0e: return 8;
    case 0x05: case 0x06: case 0x07: case 0x08: case 0x0b: case 0x0c: case 0x0f: case 0x10: {
      if (revision !== 4 || ace.length < 12) return undefined;
      const flags = ace.readUInt32LE(8);
      if ((flags & ~3) !== 0) return undefined;
      return 12 + (flags & 1 ? 16 : 0) + (flags & 2 ? 16 : 0);
    }
    default: return undefined;
  }
}

function isCompleteAce(ace: Buffer, revision: number): boolean {
  const sid = aceSidOffset(ace, revision);
  if (sid === undefined || sid + SID_HEADER_BYTES > ace.length || ace[sid] !== 1) return false;
  const subAuthorities = ace.readUInt8(sid + 1);
  return subAuthorities <= SID_MAX_SUB_AUTHORITIES && sid + SID_HEADER_BYTES + 4 * subAuthorities <= ace.length;
}

function isCompleteFileAcl(aclHex: unknown, aceCount: number): boolean {
  if (aclHex === null) return aceCount === 0;
  // The wire form drops the 8-byte native ACL header, which the 16-bit native size still has to cover.
  if (typeof aclHex !== "string" || aclHex.length > 2 * (1 + 0xffff - ACL_HEADER_BYTES) || aclHex.length % 2 !== 0
    || !/^[0-9a-f]+$/u.test(aclHex)) return false;
  const bytes = Buffer.from(aclHex, "hex");
  const revision = bytes[0];
  if (revision !== 2 && revision !== 3 && revision !== 4) return false;

  let offset = 1;
  for (let index = 0; index < aceCount; index++) {
    if (offset + ACE_HEADER_BYTES > bytes.length) return false;
    const size = bytes.readUInt16LE(offset + 2);
    if (size < ACE_HEADER_BYTES || size % 4 !== 0 || size > bytes.length - offset
      || !isCompleteAce(bytes.subarray(offset, offset + size), revision)) return false;
    offset += size;
  }
  return offset === bytes.length;
}

function isFileOwnerSid(value: unknown): value is string {
  if (typeof value !== "string" || !/^S-1-(?:[0-9]{1,15}|0x[0-9a-fA-F]{12})(?:-[0-9]{1,10}){0,15}$/u.test(value)) return false;
  const [, , authority, ...parts] = value.split("-");
  return authority !== undefined && BigInt(authority) <= 0xffffffffffffn && parts.every(part => Number(part) <= 0xffffffff);
}

function isIntegrityLabel(value: unknown): value is WindowsIntegrityLabel | null {
  if (value === null) return true;
  if (typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const { sid, policy, flags } = value as WindowsIntegrityLabel;
  return typeof sid === "string" && /^S-1-16-(?:0|[1-9][0-9]{0,9})$/u.test(sid)
    && Number(sid.slice("S-1-16-".length)) <= 0xffffffff
    && isUint(policy, 0x07) && isUint(flags, 0x1f);
}

function isAccessSacl(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const { integrityLabel, dynamicAccessControl } = value as NonNullable<WindowsDacl["sacl"]>;
  return isIntegrityLabel(integrityLabel) && typeof dynamicAccessControl === "boolean";
}

export function isFileDacl(value: unknown): value is WindowsFileDacl {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 9) return false;
  const row = value as WindowsFileDacl;
  return typeof row.volumeSerialNumber === "string" && HEX_64_PATTERN.test(row.volumeSerialNumber)
    && BigInt(row.volumeSerialNumber) <= 0xffffffffn
    && typeof row.fileIndex === "string" && HEX_64_PATTERN.test(row.fileIndex)
    && typeof row.changeTime === "string" && HEX_64_PATTERN.test(row.changeTime)
    && isFileOwnerSid(row.ownerSid)
    && isIntegrityLabel(row.integrityLabel)
    && typeof row.dynamicAccessControl === "boolean"
    && isUint(row.control, FILE_DACL_CONTROL_MASK) && (row.control & ~FILE_DACL_CONTROL_MASK) === 0 && (row.control & DACL_PRESENT) !== 0
    && isUint(row.aceCount, 0xffff) && isCompleteFileAcl(row.aclHex, row.aceCount);
}

export function decodeWindowsPathFacts(output: string, expectedRows: number, mode: "--pin" | "--dacl", flags: readonly string[] = [], expectedPaths?: readonly string[]): WindowsPathFacts[] {
  const response: unknown = JSON.parse(output);
  if (!Array.isArray(response) || response.length !== expectedRows) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
  // The wire descriptor is flat; the typed view distinguishes an absent DACL
  // snapshot from a present descriptor whose ACL is unrestricted.
  const rows = response.map((row: unknown, index) => {
    if (mode !== "--dacl" || row === null || typeof row !== "object") return row;
    const { requestPath, identity, owner, group, protected: protectedDacl, nullDacl, aces, sacl, ...facts } = row as Record<string, unknown>;
    if (expectedPaths !== undefined && requestPath !== expectedPaths[index]) throw new Error("Windows DACL request path mismatch");
    return { ...facts, dacl: identity === null ? null : {
      identity, owner, ...(group === undefined ? {} : { group }), protected: protectedDacl,
      nullDacl, aces, ...(sacl === undefined ? {} : { sacl }),
    } };
  });
  for (const row of rows as WindowsDaclFacts[]) {
    if (!isComponent(row) || !Array.isArray(row.ancestors) || !row.ancestors.every(isComponent)) throw new Error("Invalid Windows path pin");
    if (mode !== "--dacl") continue;
    if (typeof row.currentUserSid !== "string" || !SID_PATTERN.test(row.currentUserSid) || typeof row.elevated !== "boolean"
      || (row.defaultOwnerIsUser !== undefined && typeof row.defaultOwnerIsUser !== "boolean")) {
      throw new Error("Invalid Windows DACL identity");
    }
    if (row.exists === true ? !isDescriptor(row.dacl) : row.dacl !== null) throw new Error("Invalid Windows DACL descriptor");
    if (row.dacl !== null && (row.dacl.identity.volumeSerial !== row.volumeSerial || row.dacl.identity.fileId !== row.fileId)) throw new Error("Windows DACL identity mismatch");
    if (flags.includes("--parent")) {
      const parent = row.ancestors.at(-1);
      if (parent?.exists === true ? !isDescriptor(row.parent) : row.parent !== null) throw new Error("Invalid Windows parent DACL");
      if (row.parent && (row.parent.identity.volumeSerial !== parent?.volumeSerial || row.parent.identity.fileId !== parent.fileId)) throw new Error("Windows parent DACL identity mismatch");
    }
    if (flags.some(isWindowsDaclAccessFlag) && [row.dacl, row.parent].some(descriptor => descriptor && !isAccessSacl(descriptor.sacl))) {
      throw new Error("Invalid Windows access SACL");
    }
    if (flags.includes("--content") && row.contentHex !== null
      && (typeof row.contentHex !== "string" || row.contentHex.length > 2097152 || !/^(?:[0-9a-f]{2})*$/.test(row.contentHex))) throw new Error("Invalid Windows file content");
  }
  return rows as WindowsPathFacts[];
}
