import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertSealedWorkerHomeAncestors } from "../../__tests__/support/sealed-worker-home.js";
import { readWindowsDacls, type WindowsDacl, type WindowsDaclFacts } from "../../shared/windows-path-facts.js";
import { MxcInstallAclWeakError } from "../mxc-extension-errors.js";
import { assertMxcInstallAcl } from "../mxc-install-acl.js";

vi.mock("../../shared/windows-path-facts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/windows-path-facts.js")>(),
  readWindowsDacls: vi.fn(),
}));

const EXE = "C:\\Program Files\\Ave\\Ave.exe";
const RESOURCES = "C:\\Program Files\\Ave\\resources";
const ADMINISTRATORS = "S-1-5-32-544";
const USERS = "S-1-5-32-545";
const INHERITED = 0x10;
const FILE_IDENTITY = { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001" };
const TRUSTED: WindowsDacl = {
  identity: FILE_IDENTITY, owner: ADMINISTRATORS, protected: false, nullDacl: false,
  aces: [
    { type: 0, flags: INHERITED, mask: 0x1f01ff, sid: ADMINISTRATORS },
    { type: 0, flags: INHERITED, mask: 0x1f01ff, sid: "S-1-5-18" },
    { type: 0, flags: INHERITED, mask: 0x1f01ff, sid: "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" },
    { type: 0, flags: INHERITED, mask: 0x1200a9, sid: USERS },
    { type: 0, flags: 0x1b, mask: 0x10000000, sid: "S-1-3-0" },
  ],
};

function facts(path: string, directory: boolean): WindowsDaclFacts {
  return {
    exists: true, canonical: path, ...FILE_IDENTITY, volumeSerialNumber: null, fileIndex: null,
    changeTime: null, attributes: 0, reparseTag: 0, directory, reparseTarget: null, ancestors: [],
    currentUserSid: "S-1-5-21-1", elevated: false, dacl: TRUSTED, ...(directory ? { parent: TRUSTED } : {}),
  };
}

const read = vi.mocked(readWindowsDacls);

describe("sealed worker fixture location", () => {
  const home = "D:\\scratch\\run\\home";

  it("reports the first parent granting inherited modify access above the private home", () => {
    const parent = facts("D:\\scratch", true);
    const modify = { type: 0, flags: INHERITED, mask: 0x1301bf, sid: "S-1-5-11" };
    read.mockReturnValueOnce([{ ...parent, dacl: { ...TRUSTED, aces: [modify] } }, facts("D:\\scratch\\run", true)]);
    expect(() => assertSealedWorkerHomeAncestors(home)).toThrow(/D:\\scratch\. Set AVE_TEST_TMP_ROOT/);
  });

  it("accepts user-owned parents with only trusted writers", () => {
    read.mockImplementationOnce(paths => paths.map(path => {
      const row = facts(path, true);
      const grant = { type: 0, flags: INHERITED, mask: 0x1f01ff, sid: row.currentUserSid };
      return { ...row, dacl: { ...TRUSTED, owner: row.currentUserSid, aces: [grant] } };
    }));
    expect(() => assertSealedWorkerHomeAncestors(home)).not.toThrow();
    expect(read).toHaveBeenLastCalledWith(["D:\\scratch", "D:\\scratch\\run"], { batch: true });
  });
});

describe("protected holder installation ACL", () => {
  beforeEach(() => { read.mockReset(); });

  it("accepts trusted inherited writers and reads the resources directory's parent", () => {
    read.mockReturnValueOnce([facts(EXE, false)]).mockReturnValueOnce([facts(RESOURCES, true)]);
    expect(() => assertMxcInstallAcl(EXE, RESOURCES)).not.toThrow();
    expect(read.mock.calls).toEqual([[[EXE], { access: true }], [[RESOURCES], { parent: true, access: true }]]);
  });

  it.each(["executable", "resources", "parent"] as const)("refuses a foreign inherited writer on the %s", (target) => {
    const weak = { ...TRUSTED, aces: [...TRUSTED.aces, { type: 0, flags: INHERITED, mask: 0x40000000, sid: USERS }] };
    read.mockReturnValueOnce([{ ...facts(EXE, false), dacl: target === "executable" ? weak : TRUSTED }])
      .mockReturnValueOnce([{ ...facts(RESOURCES, true), dacl: target === "resources" ? weak : TRUSTED, parent: target === "parent" ? weak : TRUSTED }]);
    expect(() => assertMxcInstallAcl(EXE, RESOURCES)).toThrow(MxcInstallAclWeakError);
  });

  it.each(["executable", "resources", "parent"] as const)("refuses a missing security descriptor on the %s", (target) => {
    read.mockReturnValueOnce([{ ...facts(EXE, false), dacl: target === "executable" ? null : TRUSTED }])
      .mockReturnValueOnce([{ ...facts(RESOURCES, true), dacl: target === "resources" ? null : TRUSTED, parent: target === "parent" ? null : TRUSTED }]);
    expect(() => assertMxcInstallAcl(EXE, RESOURCES)).toThrow(MxcInstallAclWeakError);
  });

  it("refuses an unreadable descriptor", () => {
    read.mockReturnValueOnce([facts(EXE, false)]).mockImplementationOnce(() => { throw new Error("Security descriptor is unreadable"); });
    expect(() => assertMxcInstallAcl(EXE, RESOURCES)).toThrow("Security descriptor is unreadable");
  });
});
