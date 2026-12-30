import { execFileSync } from "node:child_process";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { removeLinksUnder } from "../../__tests__/support/tmp-dir-teardown.js";
import { isWindowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import { ALIASES, UNPROVEN } from "../../__tests__/support/windows-device-spellings.js";
import { localDriveAlias, isWindowsNetworkOrDevicePath } from "../windows-paths/spelling.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { admitWindowsReparse, decodeWindowsPathFacts, isOwnerOnlyDacl, leadingWindowsDenies, mapWindowsGenericRights, pinWindowsPathForRead, pinWindowsPaths, readWindowsBootDacls, readWindowsDacls, readWindowsFileDacls, windowsObjectKey, windowsOwnerRules, windowsPathKey, type WindowsDacl, type WindowsPathFacts } from "../windows-path-facts.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const SID = "S-1-5-21-100-200-300-1001";
const ORDINARY: WindowsPathFacts = { exists: true, canonical: "\\\\?\\C:\\fixture", volumeSerial: "0x0000000000000001",
  fileId: "0x00000000000000000000000000000001", volumeSerialNumber: "0x0000000000000001", fileIndex: "0x0000000000000001",
  changeTime: "0x0000000000000001", attributes: 16, reparseTag: 0, reparseTarget: null, directory: true, ancestors: [] };

function descriptor(aces: WindowsDacl["aces"]): WindowsDacl {
  return { identity: { volumeSerial: ORDINARY.volumeSerial!, fileId: ORDINARY.fileId! }, owner: SID, group: SID, protected: true, nullDacl: false, aces };
}

describe("Windows path facts admission and evaluation", () => {
  it("keys objects by volume and file ID independently of aliases and case", () => {
    for (const canonical of ["C:\\fixture\\Foo", "C:\\fixture\\foo", "C:\\alias\\FOO~1"]) {
      const alias: WindowsPathFacts = { ...ORDINARY, canonical };
      expect(windowsObjectKey(alias)).toBe(windowsObjectKey(ORDINARY));
    }
    expect(windowsObjectKey({ ...ORDINARY, fileId: "0x00000000000000000000000000000002" })).not.toBe(windowsObjectKey(ORDINARY));
    expect(windowsObjectKey({ ...ORDINARY, volumeSerial: "0x0000000000000002" })).not.toBe(windowsObjectKey(ORDINARY));
    expect(() => windowsObjectKey({ ...ORDINARY, fileId: null })).toThrow(/identity is missing/);
    expect(() => windowsObjectKey({ ...ORDINARY, volumeSerial: null })).toThrow(/identity is missing/);
  });

  it.each([
    ["\\\\?\\D:\\WORK\\allowed\\", "d:/work/allowed"],
    ["\\\\?\\UNC\\SERVER\\Share\\Allowed\\", "\\\\server\\share\\allowed"],
    ["\\\\?\\unc\\server\\Share\\", "//SERVER/share"],
    ["D:\\work\\nested\\..\\allowed\\", "d:\\work\\allowed"],
  ])("normalizes native and requested path spellings %s", (native, requested) => {
    expect(windowsPathKey(native)).toBe(windowsPathKey(requested));
    expect(windowsPathKey(native)).not.toBe(windowsPathKey(`${requested}-sibling`));
  });

  it.each(ALIASES)("maps %s to the same drive path without resolving the namespace", (_label, spell) => {
    const drive = "D:\\fixture\\settings.json";
    const spelling = spell(drive);
    expect(localDriveAlias(spelling, "win32")).toBe(drive);
    expect(isWindowsNetworkOrDevicePath(spelling, "win32")).toBe(true);
  });

  it.each(UNPROVEN)("keeps %s opaque without resolving the namespace", (_label, spell) => {
    const spelling = spell("D:\\fixture\\settings.json");
    expect(localDriveAlias(spelling, "win32")).toBeUndefined();
    expect(isWindowsNetworkOrDevicePath(spelling, "win32")).toBe(true);
  });

  it("admits ordinary grant tags and resolves only supported name surrogates", () => {
    expect(admitWindowsReparse(ORDINARY, "grant")).toBe(true);
    for (const reparseTag of [0x80000015, 0x9000001a, 0x80000042]) {
      const cloud = { ...ORDINARY, reparseTag, attributes: 0x410 };
      expect(admitWindowsReparse(cloud, "grant")).toBe(true);
      expect(admitWindowsReparse(cloud, "evidence")).toBe(false);
    }
    for (const reparseTag of [0xa0000003, 0xa000000c]) {
      const link = { ...ORDINARY, reparseTag, attributes: 0x410 };
      expect(admitWindowsReparse(link, "grant")).toBe("resolve");
      expect(admitWindowsReparse({ ...ORDINARY, exists: null, ancestors: [link] }, "grant")).toBe("resolve");
      expect(admitWindowsReparse(link, "evidence")).toBe(false);
    }
    expect(admitWindowsReparse({ ...ORDINARY, reparseTag: 0xa0000042, attributes: 0x410 }, "grant")).toBe(false);
    expect(admitWindowsReparse({ ...ORDINARY, attributes: 0x410 }, "grant")).toBe(false);
    expect(admitWindowsReparse({ ...ORDINARY, exists: null }, "grant")).toBe(false);
  });

  it("refuses unfamiliar tags and every reparse ancestor through one admission rule", () => {
    expect(admitWindowsReparse(ORDINARY)).toBe(true);
    for (const reparseTag of [0xa0000003, 0xa000000c, 0x80000042]) {
      const link = { ...ORDINARY, reparseTag, attributes: 0x410 };
      expect(admitWindowsReparse(link)).toBe(false);
      expect(admitWindowsReparse({ ...ORDINARY, exists: null, ancestors: [link] })).toBe(false);
    }
    expect(admitWindowsReparse({ ...ORDINARY, attributes: 0x410 })).toBe(false);
  });

  it("admits a proven child below a non-surrogate ancestor only for grants", () => {
    const child = { ...ORDINARY, ancestors: [{ ...ORDINARY, reparseTag: 0x9000001a, attributes: 0x410 }] };
    expect(admitWindowsReparse(child, "grant")).toBe(true);
    expect(admitWindowsReparse(child, "evidence")).toBe(false);
    expect(admitWindowsReparse({ ...child, exists: null }, "grant")).toBe(false);
  });

  it("keeps every migrated consumer on the common reparse admission rule", () => {
    for (const path of ["src/shared/ave-home.ts", "src/shared/windows-admin-policy.ts", "src/permissions/os-sandbox.ts"]) {
      const source = readFileSync(resolve(path), "utf8");
      expect(source).toContain("admitWindowsReparse(");
      expect(source).not.toMatch(/reparseTag|FILE_ATTRIBUTE_REPARSE_POINT|isSymbolicLink|FileAttributes\]::ReparsePoint/);
      expect(source).not.toMatch(/Get-Acl|GetAccessControl|GetSecurityInfo/);
    }
  });

  it("maps generic rights without losing ordinary or standard rights", () => {
    expect(mapWindowsGenericRights(0x80000000)).toBe(0x120089);
    expect(mapWindowsGenericRights(0x40000000)).toBe(0x120116);
    expect(mapWindowsGenericRights(0x20000000)).toBe(0x1200a0);
    expect(mapWindowsGenericRights(0x10000000)).toBe(0x1f01ff);
    expect(mapWindowsGenericRights(0x80040000)).toBe(0x160089);
  });

  it("counts only leading explicit ordinary denies with complete propagation", () => {
    const ace = { type: 1, flags: 3, mask: 0x80000001, sid: SID };
    expect(leadingWindowsDenies(descriptor([ace]), SID)).toEqual({ mask: 0x80000001, inheritable: 0x80000001 });
    for (const flags of [7, 11, 19]) expect(leadingWindowsDenies(descriptor([{ ...ace, flags }]), SID).inheritable).toBe(0);
    for (const first of [{ ...ace, type: 0 }, { ...ace, flags: 16 }, { ...ace, type: 6 }]) {
      expect(leadingWindowsDenies(descriptor([first, ace]), SID)).toEqual({ mask: 0, inheritable: 0 });
    }
    expect(leadingWindowsDenies(descriptor([{ ...ace, sid: "S-1-1-0" }, ace]), SID).mask).toBe(0x80000001);
    expect(leadingWindowsDenies(descriptor([{ ...ace, sid: "S-1-5-18" }]), "S-1-5-00018").mask).toBe(0x80000001);
    for (const sid of ["invalid", "S-1-5-4294967296", "S-1-281474976710656-1"]) {
      expect(() => leadingWindowsDenies(null, sid)).toThrow("Invalid deny DACL SID");
    }
  });

  it("preserves owner-only rules and elevated administrator ownership", () => {
    const dacl = descriptor([{ type: 0, flags: 3, mask: 0x1f01ff, sid: SID }]);
    const value = { ownerSid: SID, rules: windowsOwnerRules(dacl) };
    expect(isOwnerOnlyDacl(value, SID)).toBe(true);
    expect(isOwnerOnlyDacl({ ...value, ownerSid: "S-1-5-18" }, SID)).toBe(false);
    expect(isOwnerOnlyDacl({ ...value, ownerSid: "S-1-5-32-544", elevated: true }, SID)).toBe(true);
    expect(isOwnerOnlyDacl({ ...value, rules: windowsOwnerRules({ ...dacl, aces: [{ ...dacl.aces[0]!, flags: 19 }] }) }, SID)).toBe(false);
  });
});

// Decode wire output without invoking native code.
describe("Windows path facts decoder", () => {
  const decode = (rows: unknown[]): readonly WindowsPathFacts[] => decodeWindowsPathFacts(JSON.stringify(rows), 1, "--pin");

  it("decodes a hex changeTime for targets and ancestors", () => {
    const component = { ...ORDINARY, changeTime: "0x0123456789abcdef" };
    const row = { ...component, ancestors: [component] };
    expect(decode([row])).toEqual([row]);
    const changed = { ...component, changeTime: "0x0000000000000002" };
    expect(windowsObjectKey(component)).toBe(windowsObjectKey(changed));
    const missing = { ...component, exists: false, canonical: null, volumeSerial: null, fileId: null,
      volumeSerialNumber: null, fileIndex: null, changeTime: null, attributes: 0, directory: false, ancestors: [] };
    expect(decode([missing])).toEqual([missing]);
  });

  it.each(["NTFS", "ReFS", null, undefined])("keeps the optional filesystem fact %s for targets and ancestors", fileSystemName => {
    const component = { ...ORDINARY, ...(fileSystemName === undefined ? {} : { fileSystemName }) };
    const row = { ...component, ancestors: [component] };
    expect(decode([row])).toEqual([row]);
  });

  it.each(["target", "ancestor"])("refuses malformed filesystem facts on a %s", position => {
    for (const fileSystemName of [42, "", "NTFS\0", {}, "x".repeat(256)]) {
      const component = { ...ORDINARY, fileSystemName };
      expect(() => decode([position === "target" ? component : { ...ORDINARY, ancestors: [component] }])).toThrow();
    }
  });

  it.each(["target", "ancestor"])("refuses malformed changeTime on a %s and names the field", (position) => {
    const component = { ...ORDINARY, changeTime: "0x0123456789abcdef" };
    const { changeTime: omitted, ...absent } = component;
    expect(omitted).toBeDefined();
    const invalid = [absent, ...["not-hex", "0x1", "0x0123456789ABCDEF", null].map(changeTime => ({ ...component, changeTime })),
      { ...component, exists: false, canonical: null, volumeSerial: null, fileId: null, volumeSerialNumber: null,
        fileIndex: null, attributes: 0, directory: false }];
    for (const value of invalid) {
      expect(() => decode([position === "target" ? { ...value, ancestors: [] } : { ...component, ancestors: [value] }])).toThrow(/changeTime/);
    }
  });
});

describe.runIf(process.platform === "win32")("Windows path facts native boundary", () => {
  let fixture: string;
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    fixture = mkdtempSync(join(tmpdir(), "ave-path-facts-"));
    mkdirSync(join(fixture, "directory"));
    writeFileSync(join(fixture, "directory", "file"), "pinned policy bytes");
    symlinkSync(join(fixture, "directory"), join(fixture, "junction"), "junction");
  });
  afterAll(() => { if (fixture) { removeLinksUnder(fixture); rmSync(fixture, { recursive: true, force: true }); } });

  it("keeps independent inventory walks off the event loop and refuses a junction in either walk", async () => {
    const paths = [join(fixture, "directory"), join(fixture, "junction", "file")];
    const pending = Promise.all(paths.map(pinWindowsPathForRead));
    const first = await Promise.race([pending, new Promise<void>(resolve => setImmediate(resolve))]);
    expect(first).toBeUndefined();
    const rows = await pending;
    expect(rows.map(row => admitWindowsReparse(row))).toEqual([true, false]);
    const sync = pinWindowsPaths(paths);
    expect(rows.map(row => row.fileId)).toEqual(sync.map(row => row.fileId));
    expect(rows.map(row => row.ancestors.map(a => a.reparseTag))).toEqual(sync.map(row => row.ancestors.map(a => a.reparseTag)));
  });

  it("reads the same image, folder and parent ACLs asynchronously and retains reparse evidence", async () => {
    const paths = [join(fixture, "directory", "file"), join(fixture, "directory"), join(fixture, "junction", "file")];
    const options = { parent: true, access: true };
    const pending = readWindowsBootDacls(paths, options);
    expect(await Promise.race([pending, new Promise<void>(resolve => setImmediate(resolve))])).toBeUndefined();
    const rows = await pending;
    expect(rows.map(row => admitWindowsReparse(row, "evidence"))).toEqual([true, true, false]);
    const sync = readWindowsDacls(paths, options);
    for (const [index, row] of rows.entries()) {
      expect(row.dacl).toEqual(sync[index]?.dacl);
      expect(row.parent).toEqual(sync[index]?.parent);
    }
  });

  it("proves Node dev and ino use the legacy serial and file index for files and directories", () => {
    for (const path of [join(fixture, "directory"), join(fixture, "directory", "file")]) {
      const [pin] = pinWindowsPaths([path]);
      const stat = lstatSync(path, { bigint: true });
      expect(BigInt(pin!.volumeSerialNumber!)).toBe(stat.dev);
      expect(BigInt(pin!.fileIndex!)).toBe(stat.ino);
      expect(pin!.fileId).toMatch(/^0x[0-9a-f]{32}$/);
      for (const component of [pin!, ...pin!.ancestors]) expect(component.fileSystemName).toMatch(/^[A-Za-z0-9_-]{1,255}$/);
      const handle = openSync(path, "r");
      try {
        const opened = fstatSync(handle, { bigint: true });
        expect(BigInt(pin!.volumeSerialNumber!)).toBe(opened.dev);
        expect(BigInt(pin!.fileIndex!)).toBe(opened.ino);
      } finally { closeSync(handle); }
    }
  });

  it("reports target tags and never opens a descendant through them", () => {
    const [target, child] = pinWindowsPaths([join(fixture, "junction"), join(fixture, "junction", "file")]);
    expect(target!.reparseTag).toBe(0xa0000003);
    expect(target!.exists).toBe(true);
    expect(child!.exists).toBeNull();
    expect(child!.canonical).toBeNull();
    expect(admitWindowsReparse(target!)).toBe(false);
    expect(admitWindowsReparse(child!)).toBe(false);
  });

  it("reports the grant link target from the pinned handle", () => {
    const [link] = pinWindowsPaths([join(fixture, "junction")]);
    expect(link).toHaveProperty("reparseTarget", join(fixture, "directory"));
  });

  it("reads raw DACL and bounded bytes from one pinned file without writing", () => {
    const file = join(fixture, "directory", "file");
    const icacls = join(process.env.SystemRoot!, "System32", "icacls.exe");
    const before = execFileSync(icacls, [fixture, "/T"], { encoding: "utf8", windowsHide: true });
    const [row] = readWindowsDacls([file], { parent: true, content: true });
    expect(row!.dacl!.identity).toEqual({ volumeSerial: row!.volumeSerial, fileId: row!.fileId });
    expect(Buffer.from(row!.contentHex!, "hex").toString()).toBe("pinned policy bytes");
    expect(row!.parent).toBeTruthy();
    expect(execFileSync(icacls, [fixture, "/T"], { encoding: "utf8", windowsHide: true })).toBe(before);
  });

  it("reads a writable file's DACL with identity, inheritance flags and ordered ACE bytes", () => {
    const file = join(fixture, "directory", "file with spaces [é]");
    writeFileSync(file, "", { flag: "wx" });
    const opened = openSync(file, "r");
    try {
      const expected = fstatSync(opened, { bigint: true });
      const [row] = readWindowsFileDacls([file]);
      if (!row?.aclHex) throw new Error("No file access list was read");
      expect(vi.mocked(execFileSync).mock.lastCall?.[1]).toEqual(["--dacl", "--file-access", file]);
      expect(BigInt(row.volumeSerialNumber)).toBe(expected.dev);
      expect(BigInt(row.fileIndex)).toBe(expected.ino);
      expect((BigInt(row.changeTime) - 116444736000000000n) * 100n).toBe(expected.ctimeNs);
      expect(row.dynamicAccessControl).toBe(false);
      expect(row.control & 0x1000).toBe(0);

      const bytes = Buffer.from(row.aclHex, "hex");
      const aceHeaders = [];
      for (let offset = 1; offset < bytes.length;) {
        aceHeaders.push({ type: bytes.readUInt8(offset), flags: bytes.readUInt8(offset + 1), mask: bytes.readUInt32LE(offset + 4) });
        const size = bytes.readUInt16LE(offset + 2);
        expect(size).toBeGreaterThanOrEqual(8);
        offset += size;
      }
      expect(row.aceCount).toBe(aceHeaders.length);
      const [facts] = readWindowsDacls([file]);
      expect(row.ownerSid).toBe(facts?.dacl?.owner);
      expect(aceHeaders).toEqual(facts?.dacl?.aces.map(({ type, flags, mask }) => ({ type, flags, mask })));
    } finally {
      closeSync(opened);
    }

    const [inherited] = readWindowsFileDacls([file]);
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error("No Windows system directory");
    const icacls = join(systemRoot, "System32", "icacls.exe");
    execFileSync(icacls, [file, "/inheritance:d"], { stdio: "ignore" });
    const [protectedDacl] = readWindowsFileDacls([file]);
    if (!protectedDacl || !inherited) throw new Error("No file access list was read");
    expect(protectedDacl.control & 0x1000).toBe(0x1000);
    expect(protectedDacl.aclHex).not.toBe(inherited.aclHex);
    expect(() => readWindowsFileDacls([file, join(fixture, "missing")])).toThrow(/helper failed/);
    expect(() => readWindowsFileDacls([join(fixture, "junction")])).toThrow(/helper failed/);
  });

  it("refuses to read the descriptor of a file below a junction", () => {
    const throughJunction = join(fixture, "junction", "file");
    const [facts] = readWindowsDacls([throughJunction], { parent: true, access: true });
    expect(facts).toMatchObject({ exists: null, dacl: null });
    expect(() => readWindowsFileDacls([throughJunction])).toThrow(expect.objectContaining({ status: 4 }));
  });

  it("refuses a file DACL batch when a later path is a directory", () => {
    const parent = join(fixture, "directory");
    expect(() => readWindowsFileDacls([join(parent, "file"), parent])).toThrow(expect.objectContaining({ status: 4 }));
  });

  it("reads the mandatory label and policy from the same file as the owner and DACL", () => {
    const file = join(fixture, "directory", "mandatory-label");
    const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const advapi = ffi.load("advapi32.dll");
    const kernel = ffi.load("kernel32.dll");
    const convert = advapi.func("int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, _Out_ void **, void *)");
    const attributes = ffi.struct("FixtureSecurityAttributes", { length: "uint32_t", descriptor: "void *", inherit: "int" });
    const create = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, FixtureSecurityAttributes *, uint32_t, uint32_t, void *)");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const free = kernel.func("void * __stdcall LocalFree(void *)");
    const descriptor = [null];
    expect(convert("S:(ML;;NWNR;;;LW)", 1, descriptor, null)).toBe(1);
    try {
      const handle = create(file, 0x80000000, 7, { length: ffi.sizeof(attributes), descriptor: descriptor[0], inherit: 0 }, 1, 0, null);
      expect(Number(handle)).not.toBe(-1);
      expect(close(handle)).toBe(1);
    } finally {
      free(descriptor[0]);
    }
    const [ordinary, labelled] = readWindowsFileDacls([join(fixture, "directory", "file"), file]);
    const stat = lstatSync(file, { bigint: true });
    expect(ordinary).toHaveProperty("integrityLabel", null);
    expect(labelled).toEqual({
      ...ordinary, fileIndex: `0x${stat.ino.toString(16).padStart(16, "0")}`,
      changeTime: `0x${(stat.ctimeNs / 100n + 116444736000000000n).toString(16).padStart(16, "0")}`,
      integrityLabel: { sid: "S-1-16-4096", policy: 3, flags: 0 },
    });
  });

  it("refuses a file DACL batch when a file has a second hard link", () => {
    const file = join(fixture, "directory", "linked file");
    const alias = join(fixture, "directory", "hard link");
    writeFileSync(file, "file data");
    linkSync(file, alias);
    const paths = [join(fixture, "directory", "file"), file];
    try {
      expect(() => readWindowsFileDacls(paths)).toThrow(expect.objectContaining({ status: 4 }));
    } finally {
      unlinkSync(alias);
    }
    expect(readWindowsFileDacls(paths)).toHaveLength(2);
  });

  it("rejects incomplete or malformed file DACL replies", () => {
    const file = join(fixture, "directory", "file");
    const identity = { volumeSerialNumber: ORDINARY.volumeSerialNumber, fileIndex: ORDINARY.fileIndex, changeTime: ORDINARY.changeTime };
    const row = { ...identity, ownerSid: "S-1-5-18", control: 4, aceCount: 0, aclHex: "02", integrityLabel: null, dynamicAccessControl: false };
    for (const rows of [[], [identity], [{ ...row, changeTime: undefined }], [{ ...row, dynamicAccessControl: "false" }], [{ ...row, aclHex: "abc" }], [{ ...row, control: 2, aclHex: null }],
      [{ ...row, aclHex: "05" }], [{ ...row, aclHex: "0200" }], [{ ...row, aceCount: 1, aclHex: null }],
      [{ ...row, aceCount: 1, aclHex: "0200000000" }], [{ ...row, aceCount: 1, aclHex: "020000050000" }]]) {
      vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify(rows)));
      expect(() => readWindowsFileDacls([file])).toThrow("Invalid Windows file DACL response");
    }
  });

  const mask = "89001200";
  const everyone = "010100000000000100000000";
  const ace = (type: number, body: string) => `${type.toString(16).padStart(2, "0")}00${(4 + body.length / 2).toString(16).padStart(2, "0")}00${body}`;
  const fileDacl = (aclHex: string | null, aceCount = 1) => ({
    volumeSerialNumber: ORDINARY.volumeSerialNumber, fileIndex: ORDINARY.fileIndex,
    changeTime: ORDINARY.changeTime, ownerSid: "S-1-5-18", control: 4, aceCount, aclHex,
    integrityLabel: null, dynamicAccessControl: false,
  });

  it.each([
    ["a header-only ACE", "0200000400"],
    ["a mask without a SID", "020000080089001200"],
    ["a header-only audit ACE", "0202000400"],
    ["an audit mask without a SID", "020200080089001200"],
    ["an object ACE in a revision 3 ACL", `03${ace(0x05, `${mask}01000000${"00".repeat(16)}${everyone}`)}`],
    ["a label ACE", `02${ace(0x11, mask + everyone)}`],
    ["a SID revision other than 1", `02${ace(0x00, `${mask}020100000000000100000000`)}`],
    ["16 SID sub-authorities", `02${ace(0x00, `${mask}0110000000000001${"00000000".repeat(16)}`)}`],
    ["SID sub-authorities beyond the ACE", `02${ace(0x00, `${mask}010200000000000100000000`)}`],
    ["an object ACE without its flags", `04${ace(0x05, mask)}`],
    ["an object ACE in a revision 2 ACL", `02${ace(0x05, `${mask}01000000${"00".repeat(16)}${everyone}`)}`],
    ["an object ACE without its declared GUID", `04${ace(0x05, `${mask}01000000${everyone}`)}`],
    ["an audit object ACE in a revision 3 ACL", `03${ace(0x07, `${mask}01000000${"11".repeat(16)}${everyone}`)}`],
    ["an audit callback object ACE in a revision 2 ACL", `02${ace(0x0f, `${mask}00000000${everyone}`)}`],
    ["an alarm object ACE without its declared GUID", `04${ace(0x08, `${mask}02000000${everyone}`)}`],
    ["an alarm callback object ACE without its flags", `04${ace(0x10, mask)}`],
    ["an audit callback mask without a SID", `02${ace(0x0d, mask)}`],
    ["a header-only alarm ACE", "0203000400"],
    ["a compound ACE", `02${ace(0x04, mask + everyone)}`],
    ["a resource attribute ACE", `04${ace(0x12, mask + everyone)}`],
    ["a scoped policy ACE", `04${ace(0x13, mask + everyone)}`],
  ])("rejects a file DACL reply with %s", (_name, aclHex) => {
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([fileDacl(aclHex)])));
    expect(() => readWindowsFileDacls([join(fixture, "directory", "file")])).toThrow("Invalid Windows file DACL response");
  });

  it.each([
    ["an allow ACE", `02${ace(0x00, mask + everyone)}`],
    ["a revision 3 allow ACE", `03${ace(0x00, mask + everyone)}`],
    ["a revision 3 deny callback ACE", `03${ace(0x0a, `${mask}${everyone}61727478`)}`],
    ["an audit ACE", `02${ace(0x02, mask + everyone)}`],
    ["a deny ACE with 15 sub-authorities", `02${ace(0x01, `${mask}010f000000000005${"00000000".repeat(15)}`)}`],
    ["an allow ACE with slack after its SID", `02${ace(0x00, `${mask}${everyone}00000000`)}`],
    ["an object ACE with one GUID", `04${ace(0x05, `${mask}01000000${"00".repeat(16)}${everyone}`)}`],
    ["a callback ACE with application data", `04${ace(0x09, `${mask}${everyone}61727478`)}`],
    ["an audit object ACE with one GUID", `04${ace(0x07, `${mask}01000000${"11".repeat(16)}${everyone}`)}`],
    ["an audit object ACE without GUIDs", `04${ace(0x07, `${mask}00000000${everyone}`)}`],
    ["a revision 2 audit callback ACE", `02${ace(0x0d, `${mask}${everyone}61727478`)}`],
    ["a revision 3 audit callback ACE", `03${ace(0x0d, `${mask}${everyone}61727478`)}`],
    ["an audit callback object ACE with two GUIDs", `04${ace(0x0f, `${mask}03000000${"11".repeat(16)}${"22".repeat(16)}${everyone}61727478`)}`],
    ["an alarm ACE", `02${ace(0x03, mask + everyone)}`],
    ["an alarm object ACE with its inherited GUID", `04${ace(0x08, `${mask}02000000${"22".repeat(16)}${everyone}`)}`],
    ["a revision 3 alarm callback ACE", `03${ace(0x0e, `${mask}${everyone}61727478`)}`],
    ["an alarm callback object ACE", `04${ace(0x10, `${mask}01000000${"11".repeat(16)}${everyone}61727478`)}`],
  ])("accepts a file DACL reply with %s", (_name, aclHex) => {
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([fileDacl(aclHex)])));
    expect(readWindowsFileDacls([join(fixture, "directory", "file")])).toEqual([fileDacl(aclHex)]);
  });

  it.each([[65524, true], [65528, false], [65532, false]])("bounds ACE bytes by the native ACL size (%i ACE bytes accepted: %s)", (total, accepted) => {
    const sized = (size: number) => `0900${(size & 0xff).toString(16).padStart(2, "0")}${(size >> 8).toString(16).padStart(2, "0")}${mask}${everyone}${"00".repeat(size - 20)}`;
    const reply = fileDacl(`04${sized(total)}`);
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([reply])));
    const read = () => readWindowsFileDacls([join(fixture, "directory", "file")]);
    if (accepted) expect(read()).toEqual([reply]);
    else expect(read).toThrow("Invalid Windows file DACL response");
  });

  it.each([
    ["unknown object flags", fileDacl(`04${ace(0x05, `${mask}05000000${"00".repeat(16)}${everyone}`)}`)],
    ["an extra property", { ...fileDacl("02", 0), extra: true }],
  ])("refuses a file DACL batch when its later row has %s", (_name, invalid) => {
    const file = join(fixture, "directory", "file");
    const paths = [file, join(fixture, "directory", "another")];
    const valid = fileDacl("02", 0);
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([valid, invalid])));
    expect(() => readWindowsFileDacls(paths)).toThrow("Invalid Windows file DACL response");
  });

  it.each([undefined, "", "S-1---", "S-1-5-4294967296"])("refuses invalid file owner SID %s", (ownerSid) => {
    const reply = { ...fileDacl("02", 0), ownerSid };
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([reply])));
    expect(() => readWindowsFileDacls([join(fixture, "directory", "file")])).toThrow("Invalid Windows file DACL response");
  });

  it.each([
    undefined, "null", {}, { sid: "S-1-5-18", policy: 1, flags: 0 },
    { sid: "S-1-16-4294967296", policy: 1, flags: 0 },
    { sid: "S-1-16-08192", policy: 1, flags: 0 },
    { sid: "S-1-16-8192", policy: 8, flags: 0 },
    { sid: "S-1-16-8192", policy: 1 },
    { sid: "S-1-16-8192", policy: 1, flags: 32 },
    { sid: "S-1-16-8192", policy: 1, flags: 0, extra: true },
  ])("refuses a batch with invalid mandatory integrity evidence %j", integrityLabel => {
    const valid = fileDacl("02", 0);
    const reply = [valid, { ...valid, integrityLabel }];
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify(reply)));
    expect(() => readWindowsFileDacls([join(fixture, "directory", "file"), join(fixture, "directory", "another")]))
      .toThrow("Invalid Windows file DACL response");
  });

  it("accepts allow and audit ACEs in one file DACL", () => {
    const reply = fileDacl(`02${ace(0x00, mask + everyone)}${ace(0x02, mask + everyone)}`, 2);
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([reply])));
    expect(readWindowsFileDacls([join(fixture, "directory", "file")])).toEqual([reply]);
  });

  it.each(["02", "03", "04", null])("accepts a zero-ACE file DACL with ACL bytes %s", (aclHex) => {
    const row = fileDacl(aclHex, 0);
    vi.mocked(execFileSync).mockReturnValueOnce(Buffer.from(JSON.stringify([row])));
    expect(readWindowsFileDacls([join(fixture, "directory", "file")])).toEqual([row]);
  });

  it("distinguishes missing paths from native failures and returns no partial batch", () => {
    expect(readWindowsDacls([join(fixture, "missing")])[0]!.exists).toBe(false);
    expect(() => readWindowsDacls([join(fixture, "directory"), join(fixture, "invalid|target")])).toThrow();
    expect(pinWindowsPaths([])).toEqual([]);
    expect(readWindowsDacls([])).toEqual([]);
    expect(() => pinWindowsPaths(["relative"])).toThrow(/absolute/);
  });
  it.each([1048576, 1048577])("bounds pinned content reads of %i bytes with a distinct size error", (size) => {
    const file = join(fixture, `content-${size}`);
    writeFileSync(file, Buffer.alloc(size, 120));
    if (size === 1048576) {
      const [row] = readWindowsDacls([file], { content: true });
      expect(row?.contentHex).toBe(Buffer.alloc(size, 120).toString("hex"));
    } else {
      expect(() => readWindowsDacls([file], { content: true })).toThrowError(expect.objectContaining({
        code: "EFBIG", cause: expect.objectContaining({ status: 5 }),
      }));
    }
  });
  it("reports a helper's non-zero exit by its status alone and a timed-out helper by its cause and code, never its path", () => {
    const leaked = String.raw`D:\example\alice\ave-path-kind.exe`;
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(`Command failed: ${leaked} --dacl\n${leaked}`), { status: 3, signal: null, stderr: Buffer.from(leaked) });
    });
    let failure: unknown;
    try { readWindowsDacls([join(fixture, "directory")]); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("Windows path facts helper failed (exit 3)");
    expect((failure as Error).cause).toBeUndefined();
    expect(Object.values(failure as object).map(String).join("\n")).not.toContain("alice");
    const system = Object.assign(new Error(`spawnSync ${leaked} ETIMEDOUT`), { code: "ETIMEDOUT", syscall: `spawnSync ${leaked}`, status: null });
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw system; });
    let timedOut: unknown;
    try { readWindowsDacls([join(fixture, "directory")]); } catch (error) { timedOut = error; }
    expect(timedOut).toMatchObject({ message: `Windows path facts helper did not answer within ${TOOL_TIMEOUT_POLICY.windowsAclRequestMs} ms`, code: "ETIMEDOUT" });
    expect(isWindowsPathKindHelperUnavailable(timedOut)).toBe(true);
    expect(Object.values(timedOut as object).map(String).join("\n")).not.toContain("alice");
  });
});
