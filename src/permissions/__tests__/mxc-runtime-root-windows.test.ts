/**
 * On Windows everything a container needs lives under one per-account runtime root in the account's local application
 * data, outside the Ave home. These cases hold the root to a real NTFS directory that only this account can open,
 * established once at start-up, and its staging parent to that root.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, win32 as winPath } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getLocale, setLocale } from "../../i18n/runtime.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as pathFacts from "../../shared/windows-path-facts.js";
import { windowsGrantingRules, windowsObjectKey, windowsOwnerRules, type WindowsDaclFacts } from "../../shared/windows-path-facts.js";
import { win32SystemBinary } from "../../shared/ave-home.js";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import {
  AVE_APP_ID, currentMxcRuntimeHost, establishMxcRuntimeRoot, establishMxcSandboxHomesParent, initializeWindowsSandboxHomes, _forgetMxcRuntimeRootForTest, MxcRuntimeRootError,
  mxcRuntimeRootFloorPath, mxcSandboxHomesParent, mxcStagingParent, requireMxcRuntimeRoot, type MxcRuntimeHost,
} from "../mxc-runtime-root.js";
import {
  hasPrivateHomesGrants, isLegacyPrivateRoot, needsHomesReinherit, WINDOWS_RUNTIME_HOST, windowsRuntimeRootFailure, type MxcWindowsRuntimeHost,
} from "../mxc-runtime-root-windows.js";
import { isWindowsDrivePath, windowsLocalAppData } from "../mxc-runtime-floor.js";

const windows = process.platform === "win32";
const ACCOUNT = "S-1-5-21-1-2-3-1001";
const FULL_CONTROL = 0x1f01ff;
const SYSTEM = "S-1-5-18";

/** What the OS reports for a root this account created private, on an NTFS volume, under no link. */
function privateFacts(path: string, overrides: Partial<WindowsDaclFacts> = {}): WindowsDaclFacts {
  const identity = { volumeSerial: "0x0000000000000001", fileId: `0x${"0".repeat(31)}2` };
  return {
    exists: true, canonical: `\\\\?\\${path}`, ...identity, volumeSerialNumber: "0x0000000000000001", fileIndex: "0x0000000000000002",
    fileSystemName: "NTFS", changeTime: "0x0000000000000003", attributes: 16, reparseTag: 0, directory: true, reparseTarget: null,
    ancestors: [], currentUserSid: ACCOUNT, elevated: false,
    dacl: { identity, owner: ACCOUNT, protected: true, nullDacl: false, aces: [{ type: 0, flags: 3, mask: FULL_CONTROL, sid: ACCOUNT }] },
    ...overrides,
  };
}

function daclOf(facts: WindowsDaclFacts): NonNullable<WindowsDaclFacts["dacl"]> {
  if (facts.dacl === null) throw new Error("no descriptor");
  return facts.dacl;
}

const PRIVATE_DACL = daclOf(privateFacts("C:\\x"));

function markIn(root: string): string {
  const mark = readdirSync(root).find((name) => name.startsWith(".established-"));
  if (mark === undefined) throw new Error("no mark");
  return mark;
}

describe("the account's local application data directory", () => {
  it("is LOCALAPPDATA when that is a drive path, and the profile's own otherwise", () => {
    expect(windowsLocalAppData({ LOCALAPPDATA: "D:\\Profiles\\example\\Local" }, "C:\\Users\\example")).toBe("D:\\Profiles\\example\\Local");
    expect(windowsLocalAppData({ LOCALAPPDATA: "D:\\Local\\" }, "C:\\Users\\example")).toBe("D:\\Local");
    for (const ignored of [undefined, "", "Local", "\\\\server\\share\\Local", "\\\\?\\C:\\Local", "C:/Users/example/Local", "C:\\a\\..\\Local"]) {
      expect(windowsLocalAppData({ LOCALAPPDATA: ignored }, "C:\\Users\\example")).toBe("C:\\Users\\example\\AppData\\Local");
    }
  });

  it("counts only a normalized drive-letter path as a local one", () => {
    expect(isWindowsDrivePath("C:\\Users\\example")).toBe(true);
    for (const path of ["C:", "C:relative", "\\\\server\\share", "\\\\.\\pipe\\x", "/home/example", "C:\\a\\.\\b", "C:\\a*"]) {
      expect(isWindowsDrivePath(path), path).toBe(false);
    }
  });
});

describe("what makes a directory the runtime root", () => {
  const ROOT = "C:\\Users\\example\\AppData\\Local\\ai.agent-connector.ave\\mxc-runtime";
  const dacl = PRIVATE_DACL;
  const withSystem = { ...dacl, aces: [...dacl.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }] };

  it("accepts a private NTFS directory, whatever case its path is reported in", () => {
    expect(windowsRuntimeRootFailure(privateFacts(ROOT), ROOT)).toBeUndefined();
    expect(windowsRuntimeRootFailure(privateFacts(ROOT, { canonical: `\\\\?\\${ROOT.toUpperCase()}` }), ROOT)).toBeUndefined();
  });

  it("accepts the system account's inheritable full control beside the account's", () => {
    expect(windowsRuntimeRootFailure(privateFacts(ROOT, { dacl: withSystem }), ROOT)).toBeUndefined();
  });

  it("accepts the sandbox account's deny on it: a deny opens nothing", () => {
    const stamped = { ...dacl, aces: [{ type: 1, flags: 3, mask: FULL_CONTROL, sid: "S-1-5-21-1-2-3-2002" }, ...dacl.aces] };
    expect(windowsRuntimeRootFailure(privateFacts(ROOT, { dacl: stamped }), ROOT)).toBeUndefined();
  });

  it("accepts an elevated process's root owned by the administrators group", () => {
    expect(windowsRuntimeRootFailure(privateFacts(ROOT, { elevated: true, dacl: { ...dacl, owner: "S-1-5-32-544" } }), ROOT)).toBeUndefined();
  });

  it("upgrades the older user-only shape an elevated run created, owned by the administrators group", () => {
    const admins = { ...dacl, owner: "S-1-5-32-544" };
    const withSystem = { ...admins, aces: [...admins.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }] };
    const homes = privateFacts(`${ROOT}\\homes`, { dacl: { ...admins, protected: false, aces: [{ type: 0, flags: 0x13, mask: FULL_CONTROL, sid: ACCOUNT }] } });
    expect(isLegacyPrivateRoot(privateFacts(ROOT, { elevated: true, dacl: admins }))).toBe(true);
    expect(needsHomesReinherit(privateFacts(ROOT, { elevated: true, dacl: withSystem }), homes)).toBe(true);
    // A normal run never takes an Administrators-owned root as its own.
    expect(isLegacyPrivateRoot(privateFacts(ROOT, { dacl: admins }))).toBe(false);
    expect(needsHomesReinherit(privateFacts(ROOT, { dacl: withSystem }), homes)).toBe(false);
  });

  it("re-inherits homes only where the re-inherit step would rewrite it, by that step's own stale test", () => {
    const root = privateFacts(ROOT, { dacl: withSystem });
    const inherited = (sid: string, mask = FULL_CONTROL) => ({ type: 0, flags: 0x13, mask, sid });
    const homes = (aces: NonNullable<WindowsDaclFacts["dacl"]>["aces"], extra: Partial<NonNullable<WindowsDaclFacts["dacl"]>> = {}) =>
      privateFacts(`${ROOT}\\homes`, { dacl: { ...dacl, protected: false, aces, ...extra } });
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT)]))).toBe(true);
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT), inherited(SYSTEM), inherited("S-1-5-32-545", 0x1200a9)]))).toBe(true);
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT), inherited(SYSTEM)]))).toBe(false);
    expect(needsHomesReinherit(root, homes([{ type: 1, flags: 0x13, mask: FULL_CONTROL, sid: "S-1-5-21-1-2-3-2002" }, inherited(ACCOUNT), inherited(SYSTEM)]))).toBe(false);
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT)], { protected: true }))).toBe(false);
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT)], { owner: "S-1-5-32-544" }))).toBe(false);
    expect(needsHomesReinherit(root, homes([inherited(ACCOUNT)], { owner: "S-1-5-21-1-2-3-1002" }))).toBe(false);
  });

  it("re-inherits legacy protected homes under a root that already grants SYSTEM access", () => {
    const root = privateFacts(ROOT, { dacl: withSystem });
    const homes = privateFacts(`${ROOT}\\homes`);
    expect(needsHomesReinherit(root, homes)).toBe(true);
    expect(needsHomesReinherit(privateFacts(ROOT, { dacl: { ...withSystem, aces: [...withSystem.aces].reverse() } }), homes)).toBe(true);
    const adminsHomes = privateFacts(`${ROOT}\\homes`, { dacl: { ...dacl, owner: "S-1-5-32-544" } });
    expect(needsHomesReinherit({ ...root, elevated: true }, adminsHomes)).toBe(true);
    expect(needsHomesReinherit(root, adminsHomes)).toBe(false);
    expect(needsHomesReinherit(privateFacts(ROOT, { dacl: { ...withSystem, protected: false } }), homes)).toBe(false);
    expect(needsHomesReinherit(privateFacts(ROOT, { dacl: { ...withSystem, owner: SYSTEM } }), homes)).toBe(false);
  });

  it.each([
    ["the wrong SYSTEM mask", { type: 0, flags: 3, mask: 0x1200a9, sid: SYSTEM }],
    ["the wrong SYSTEM trustee", { type: 0, flags: 3, mask: FULL_CONTROL, sid: "S-1-5-32-545" }],
  ] as const)("leaves a legacy child under a root with %s", (_shape, ace) => {
    const root = privateFacts(ROOT, { dacl: { ...dacl, aces: [...dacl.aces, ace] } });
    expect(needsHomesReinherit(root, privateFacts(`${ROOT}\\homes`))).toBe(false);
  });

  it.each([
    ["an extra allow", [...withSystem.aces, { type: 0, flags: 0, mask: 0x1200a9, sid: "S-1-5-32-545" }]],
    ["a deny", [{ type: 1, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }, ...withSystem.aces]],
  ] as const)("does not use the either-order migration gate for a root with %s", (_shape, aces) => {
    const root = privateFacts(ROOT, { dacl: { ...withSystem, aces: [...aces] } });
    expect(needsHomesReinherit(root, privateFacts(`${ROOT}\\homes`))).toBe(false);
  });

  it.each<[string, Partial<typeof dacl>]>([
    ["an extra grant", { aces: withSystem.aces }],
    ["a foreign owner", { owner: SYSTEM }],
    ["a non-inheritable grant", { aces: [{ type: 0, flags: 0, mask: FULL_CONTROL, sid: ACCOUNT }] }],
    ["a partial grant", { aces: [{ type: 0, flags: 3, mask: 0x1200a9, sid: ACCOUNT }] }],
    ["a grant for a different account", { aces: [{ type: 0, flags: 3, mask: FULL_CONTROL, sid: "S-1-5-21-1-2-3-1002" }] }],
    ["a deny", { aces: [{ type: 1, flags: 3, mask: FULL_CONTROL, sid: ACCOUNT }] }],
  ])("leaves protected homes with %s", (_shape, overrides) => {
    const homes = privateFacts(`${ROOT}\\homes`, { dacl: { ...dacl, ...overrides } });
    expect(needsHomesReinherit(privateFacts(ROOT, { dacl: withSystem }), homes)).toBe(false);
  });

  it("requires both user and SYSTEM inheritable full control to keep protected homes", () => {
    const homes = `${ROOT}\\homes`;
    expect(hasPrivateHomesGrants(privateFacts(homes, { dacl: withSystem }))).toBe(true);
    expect(hasPrivateHomesGrants(privateFacts(homes, { dacl: { ...withSystem, aces: withSystem.aces.slice().reverse() } }))).toBe(true);
    expect(hasPrivateHomesGrants(privateFacts(homes))).toBe(false);
    expect(hasPrivateHomesGrants(privateFacts(homes, { dacl: { ...dacl, aces: [
      ...dacl.aces, { type: 0, flags: 3, mask: 0x1200a9, sid: SYSTEM },
    ] } }))).toBe(false);
  });

  it.each([
    ["SYSTEM", SYSTEM],
    ["the user", ACCOUNT],
    ["an unrelated SID", "S-1-5-21-1-2-3-1002"],
  ])("refuses protected homes with a deny for %s alongside the private grants", (_trustee, sid) => {
    const homes = privateFacts(`${ROOT}\\homes`, { dacl: { ...withSystem, aces: [
      { type: 1, flags: 3, mask: FULL_CONTROL, sid }, ...withSystem.aces,
    ] } });
    expect(hasPrivateHomesGrants(homes)).toBe(false);
  });

  it.each(["en", "ko"] as const)("names the folder and what to do about it when a normal run finds an elevated run's root (%s)", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const failure = windowsRuntimeRootFailure(privateFacts(ROOT, { dacl: { ...dacl, owner: "S-1-5-32-544" } }), ROOT);
      expect(failure).toContain(ROOT);
      expect(failure).toMatch(locale === "en" ? /Delete that folder.*run Ave as administrator again/u : /삭제.*관리자 권한/u);
      expect(failure).not.toMatch(/be_mxcRuntimeRoot|\{path\}/u);
    } finally {
      setLocale(previous);
    }
  });

  it.each<[string, Partial<WindowsDaclFacts>, RegExp]>([
    ["a volume without access control lists", { fileSystemName: "FAT32" }, /NTFS/u],
    ["a volume that reports no filesystem", { fileSystemName: undefined }, /NTFS/u],
    ["a share", { canonical: "\\\\?\\UNC\\server\\share\\ai.agent-connector.ave\\mxc-runtime" }, /share/u],
    ["a mapped drive, which resolves to its share", { canonical: `\\\\?\\UNC\\server\\profiles${ROOT.slice(2)}` }, /mapped drive/u],
    ["a path that resolves elsewhere on the drive", { canonical: "\\\\?\\C:\\Elsewhere\\mxc-runtime" }, /alias/u],
    ["a path with no resolution", { canonical: null }, /alias/u],
    ["a file", { directory: false }, /not a directory/u],
    ["a missing entry", { exists: false, directory: false, dacl: null }, /not a directory/u],
    ["a junction", { reparseTag: 0xa0000003, attributes: 0x410 }, /link or junction/u],
    ["a directory below a junction", { ancestors: [{ ...privateFacts("C:\\Users"), reparseTag: 0xa0000003, attributes: 0x410 }] }, /link or junction/u],
    ["a directory below a component the walk could not open", { ancestors: [{ ...privateFacts("C:\\Users"), exists: null }] }, /link or junction/u],
    ["an unrestricted directory", { dacl: { ...dacl, nullDacl: true } }, /no access control list/u],
    ["a directory with no descriptor", { dacl: null }, /no access control list/u],
    ["inherited access", { dacl: { ...dacl, protected: false } }, /inherits/u],
    ["another account's directory", { dacl: { ...dacl, owner: "S-1-5-21-1-2-3-1002" } }, /another account/u],
    ["a second account let in", { dacl: { ...dacl, aces: [...dacl.aces, { type: 0, flags: 3, mask: 0x1200a9, sid: "S-1-5-32-545" }] } }, /open to other accounts/u],
    ["the system account let in for less than full control", { dacl: { ...dacl, aces: [...dacl.aces, { type: 0, flags: 3, mask: 0x1200a9, sid: SYSTEM }] } }, /open to other accounts/u],
    ["the system account and the administrators let in", { dacl: { ...dacl, aces: [...dacl.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }, { type: 0, flags: 3, mask: FULL_CONTROL, sid: "S-1-5-32-544" }] } }, /open to other accounts/u],
    ["access its children do not inherit", { dacl: { ...dacl, aces: [{ type: 0, flags: 0, mask: FULL_CONTROL, sid: ACCOUNT }] } }, /open to other accounts/u],
    ["less than full control for the account", { dacl: { ...dacl, aces: [{ type: 0, flags: 3, mask: 0x1200a9, sid: ACCOUNT }] } }, /open to other accounts/u],
    ["an entry of an unknown kind", { dacl: { ...dacl, aces: [...dacl.aces, { type: 9, flags: 0, mask: 1, sid: ACCOUNT }] } }, /unknown kind/u],
  ])("refuses %s", (_what, overrides, reason) => {
    expect(windowsRuntimeRootFailure(privateFacts(ROOT, overrides), ROOT)).toMatch(reason);
  });
});

describe.runIf(windows)("Windows runtime root", () => {
  let scratch: string;
  let base: string;
  let home: string;
  let created: string[];
  let facts: (path: string) => WindowsDaclFacts;

  const rootPath = (): string => join(base, AVE_APP_ID, "mxc-runtime");
  /** A host whose directories are real and whose descriptor facts are stated by the test. */
  const hostOf = (overrides: Partial<MxcRuntimeHost> = {}, deps: Partial<MxcWindowsRuntimeHost> = {}): MxcRuntimeHost => ({
    ...currentMxcRuntimeHost(), platform: "win32", cacheHome: base, aveHome: home,
    windows: {
      ...WINDOWS_RUNTIME_HOST,
      createPrivateDirectory: (path) => { created.push(path); if (!existsSync(path)) mkdirSync(path); return "verified"; },
      upgradeLegacyPrivateDirectory: () => "unchanged",
      readFacts: (path) => facts(path),
      ...deps,
    },
    ...overrides,
  });
  /** The production helpers: a descriptor written at creation and read back from the OS. */
  const nativeHost = (overrides: Partial<MxcRuntimeHost> = {}): MxcRuntimeHost => hostOf({ windows: WINDOWS_RUNTIME_HOST, ...overrides });
  const junction = (target: string, path: string): void => {
    mkdirSync(target, { recursive: true });
    symlinkSync(target, path, "junction");
  };

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  beforeEach(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-rtw-")));
    base = join(scratch, "Local");
    home = join(scratch, "example", ".ave");
    mkdirSync(base);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "secret");
    created = [];
    facts = (path) => privateFacts(path);
  });

  afterEach(() => {
    for (const cacheHome of [base, join(scratch, "link"), join(scratch, "absent", "Local"), home]) _forgetMxcRuntimeRootForTest(cacheHome);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("hands the upgrade the elevation its proof read, so both accept the same owner", () => {
    mkdirSync(rootPath(), { recursive: true });
    const admins = { ...PRIVATE_DACL, owner: "S-1-5-32-544" };
    let upgraded = false;
    facts = (path) => privateFacts(path, { elevated: true, dacl: upgraded
      ? { ...admins, aces: [...admins.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }] } : admins });
    const calls: unknown[][] = [];
    establishMxcRuntimeRoot(hostOf({}, { upgradeLegacyPrivateDirectory: (...args) => {
      calls.push(args);
      upgraded = true;
      return "upgraded";
    } }));
    expect(calls).toEqual([[rootPath(), true]]);
  });

  describe("selection", () => {
    it("is <local application data>\\<app id>\\mxc-runtime, the same for every call, with staging inside it", () => {
      expect(mxcRuntimeRootFloorPath(base)).toBe(rootPath());
      // Naming the root creates nothing.
      expect(readdirSync(base)).toEqual([]);
      const root = establishMxcRuntimeRoot(hostOf());
      expect(root).toBe(rootPath());
      expect(created).toEqual([rootPath()]);
      expect(establishMxcRuntimeRoot(hostOf())).toBe(root);
      expect(requireMxcRuntimeRoot(hostOf())).toBe(root);
      const staging = mxcStagingParent("win32", hostOf());
      expect(staging).toBe(join(root, "staging"));
      expect(lstatSync(staging).isDirectory()).toBe(true);
      expect(readdirSync(home)).toEqual(["config.json"]);
    });

    it("resolves a local application data directory reached through a junction, the floor's path included", () => {
      const linked = join(scratch, "link");
      junction(base, linked);
      expect(mxcRuntimeRootFloorPath(linked)).toBe(rootPath());
      expect(establishMxcRuntimeRoot(hostOf({ cacheHome: linked }))).toBe(rootPath());
    });

    it("creates a local application data directory that is not there yet", () => {
      const absent = join(scratch, "absent", "Local");
      expect(mxcRuntimeRootFloorPath(absent)).toBe(join(absent, AVE_APP_ID, "mxc-runtime"));
      expect(establishMxcRuntimeRoot(hostOf({ cacheHome: absent }))).toBe(join(absent, AVE_APP_ID, "mxc-runtime"));
    });

    it("refuses native creation when the verified parent has been replaced", () => {
      const root = rootPath();
      const parent = join(base, AVE_APP_ID);
      mkdirSync(parent);
      const observedParent = WINDOWS_RUNTIME_HOST.readPathFacts(root).ancestors.at(-1);
      if (observedParent?.exists !== true) throw new Error("Fixture parent was not observed");
      const identity = `${observedParent.volumeSerial}:${observedParent.fileId}`;
      renameSync(parent, join(base, "previous-parent"));
      mkdirSync(parent);
      expect(() => WINDOWS_RUNTIME_HOST.createPrivateDirectory(root, identity)).toThrow(/Directory parent identity changed/u);
      expect(existsSync(root)).toBe(false);
    });

    it("creates and proves a missing child under the verified parent", () => {
      const root = rootPath();
      mkdirSync(join(base, AVE_APP_ID));
      const initial = WINDOWS_RUNTIME_HOST.readPathFacts(root);
      expect(initial.exists).toBe(false);
      const parent = initial.ancestors.at(-1);
      if (parent?.exists !== true) throw new Error("Fixture parent was not observed");
      const createPrivateDirectory = vi.fn(WINDOWS_RUNTIME_HOST.createPrivateDirectory);
      const host = nativeHost({ windows: { ...WINDOWS_RUNTIME_HOST, createPrivateDirectory } });

      // OpenHome returns null only on relative STATUS_OBJECT_NAME_NOT_FOUND (0xC0000034). FILE_OPEN_IF creates a missing child.
      expect(establishMxcRuntimeRoot(host)).toBe(root);
      expect(createPrivateDirectory).toHaveBeenCalledExactlyOnceWith(root, windowsObjectKey(parent));
      expect(createPrivateDirectory).toHaveReturnedWith("verified");
      expect(lstatSync(root).isDirectory()).toBe(true);
      const row = WINDOWS_RUNTIME_HOST.readFacts(root);
      const descriptor = daclOf(row);
      expect(descriptor).toMatchObject({ protected: true, nullDacl: false });
      expect(windowsGrantingRules(windowsOwnerRules(descriptor)).map(({ sid }) => sid)).toEqual([row.currentUserSid, SYSTEM]);
      expect(windowsRuntimeRootFailure(row, root)).toBeUndefined();
      expect(requireMxcRuntimeRoot(host)).toBe(root);
    });

    it("names the floor's path as spelled when the directory cannot be resolved", () => {
      const file = join(scratch, "file");
      writeFileSync(file, "");
      expect(mxcRuntimeRootFloorPath(join(file, "Local"))).toBe(join(file, "Local", AVE_APP_ID, "mxc-runtime"));
    });

    it("is only resolved on Windows", () => {
      expect(() => mxcStagingParent("win32", hostOf({ platform: "linux" }))).toThrow(MxcRuntimeRootError);
    });
  });

  describe("created by the OS helpers", () => {
    it("is this account's and SYSTEM's alone: a protected descriptor with their inheritable full control", () => {
      const root = establishMxcRuntimeRoot(nativeHost());
      const row = WINDOWS_RUNTIME_HOST.readFacts(root);
      expect(row.fileSystemName).toBe("NTFS");
      expect(row.dacl?.protected).toBe(true);
      // An elevated run's new objects may be owned by the Administrators group instead.
      expect(row.elevated ? [row.currentUserSid, "S-1-5-32-544"] : [row.currentUserSid]).toContain(row.dacl?.owner);
      expect(windowsGrantingRules(windowsOwnerRules(daclOf(row)))).toEqual([row.currentUserSid, SYSTEM].map((sid) => expect.objectContaining({
        sid, accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: false,
      })));
      expect(windowsRuntimeRootFailure(row, root)).toBeUndefined();
      // The staging parent inherits the same entries and nothing from above the root.
      const staging = WINDOWS_RUNTIME_HOST.readFacts(mxcStagingParent("win32", nativeHost()));
      expect(windowsGrantingRules(windowsOwnerRules(daclOf(staging))).map((rule) => [rule.sid, rule.isInherited])).toEqual([[row.currentUserSid, true], [SYSTEM, true]]);
    });

    /** Rewrites `path`'s access to `dacl`, with `{user}` standing for this account; inheritable entries flow to children. */
    const setDacl = (path: string, dacl: string): void => {
      execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-Command",
        "$u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $s=[System.Security.AccessControl.DirectorySecurity]::new(); " +
        `$s.SetSecurityDescriptorSddlForm('${dacl}'.Replace('{user}',$u), [System.Security.AccessControl.AccessControlSections]::Access); ` +
        "[System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)"],
      { windowsHide: true, stdio: "pipe", env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: path }) });
    };
    const granting = (path: string): Array<[string, boolean]> =>
      windowsGrantingRules(windowsOwnerRules(daclOf(WINDOWS_RUNTIME_HOST.readFacts(path)))).map((rule) => [rule.sid, rule.isInherited]);

    it("gives a root of the older user-only shape SYSTEM's entry once, and its sandbox HOME parent inherits it", () => {
      mkdirSync(rootPath(), { recursive: true });
      setDacl(rootPath(), "D:P(A;OICI;FA;;;{user})");
      const homes = join(rootPath(), "homes");
      mkdirSync(homes);
      const user = WINDOWS_RUNTIME_HOST.readFacts(rootPath()).currentUserSid;
      expect(granting(homes)).toEqual([[user, true]]);
      expect(establishMxcRuntimeRoot(nativeHost())).toBe(rootPath());
      expect(granting(rootPath())).toEqual([[user, false], [SYSTEM, false]]);
      expect(granting(homes)).toEqual([[user, true], [SYSTEM, true]]);
      const upgraded = [rootPath(), homes].map((path) => WINDOWS_RUNTIME_HOST.readFacts(path).dacl);
      _forgetMxcRuntimeRootForTest(base);
      expect(establishMxcRuntimeRoot(nativeHost())).toBe(rootPath());
      expect([rootPath(), homes].map((path) => WINDOWS_RUNTIME_HOST.readFacts(path).dacl)).toEqual(upgraded);
    });

    it("finishes an upgrade that stopped after the root gained SYSTEM: the sandbox HOME parent inherits it on the next start", () => {
      mkdirSync(rootPath(), { recursive: true });
      setDacl(rootPath(), "D:P(A;OICI;FA;;;{user})");
      const homes = join(rootPath(), "homes");
      mkdirSync(homes);
      const retained = join(base, "retained-homes");
      renameSync(homes, retained);
      setDacl(rootPath(), "D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)");
      renameSync(retained, homes);
      const user = WINDOWS_RUNTIME_HOST.readFacts(rootPath()).currentUserSid;
      expect(granting(rootPath())).toEqual([[SYSTEM, false], [user, false]]);
      expect(granting(homes)).toEqual([[user, true]]);
      expect(establishMxcRuntimeRoot(nativeHost())).toBe(rootPath());
      expect(granting(homes)).toEqual([[user, true], [SYSTEM, true]]);
      const finished = [rootPath(), homes].map((path) => WINDOWS_RUNTIME_HOST.readFacts(path).dacl);
      _forgetMxcRuntimeRootForTest(base);
      expect(establishMxcRuntimeRoot(nativeHost())).toBe(rootPath());
      expect([rootPath(), homes].map((path) => WINDOWS_RUNTIME_HOST.readFacts(path).dacl)).toEqual(finished);
    });

    it("migrates legacy homes under the SYSTEM-first root order reported by NTFS", () => {
      const homes = join(rootPath(), "homes");
      mkdirSync(homes, { recursive: true });
      setDacl(rootPath(), "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})");
      setDacl(homes, "D:P(A;OICI;FA;;;{user})");
      const user = WINDOWS_RUNTIME_HOST.readFacts(rootPath()).currentUserSid;
      expect(granting(rootPath())).toEqual([[SYSTEM, false], [user, false]]);
      expect(granting(homes)).toEqual([[user, false]]);
      expect(establishMxcRuntimeRoot(nativeHost())).toBe(rootPath());
      expect(granting(rootPath())).toEqual([[SYSTEM, false], [user, false]]);
      expect(granting(homes)).toEqual([[user, true], [SYSTEM, true]]);
    });

    it.each([
      ["legacy", "D:P(A;OICI;FA;;;{user})"],
      ["user and SYSTEM", "D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)"],
      ["non-inheritable SYSTEM", "D:P(A;OICI;FA;;;{user})(A;;FA;;;SY)"],
      ["SYSTEM deny", "D:P(D;OICI;FA;;;SY)(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)"],
    ] as const)("establishes the runtime according to the protected HOME parent grants (%s)", (shape, sddl) => {
      const root = rootPath();
      const homes = join(root, "homes");
      mkdirSync(homes, { recursive: true });
      setDacl(root, "D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)");
      setDacl(homes, sddl);
      const rootBefore = WINDOWS_RUNTIME_HOST.readFacts(root);
      const homesBefore = WINDOWS_RUNTIME_HOST.readFacts(homes).dacl;
      const upgradeLegacyPrivateDirectory = vi.fn(WINDOWS_RUNTIME_HOST.upgradeLegacyPrivateDirectory);
      const host = nativeHost({ windows: { ...WINDOWS_RUNTIME_HOST, upgradeLegacyPrivateDirectory } });

      if (shape === "legacy") {
        expect(establishMxcSandboxHomesParent(host)).toBe(homes);
        expect(upgradeLegacyPrivateDirectory).toHaveBeenCalledExactlyOnceWith(root, rootBefore.elevated);
        expect(daclOf(WINDOWS_RUNTIME_HOST.readFacts(homes))).toMatchObject({
          protected: false, nullDacl: false,
          aces: [rootBefore.currentUserSid, SYSTEM].map((sid) => expect.objectContaining({ type: 0, flags: 0x13, mask: FULL_CONTROL, sid })),
        });
      } else {
        if (shape === "user and SYSTEM") expect(establishMxcSandboxHomesParent(host)).toBe(homes);
        else expect(() => establishMxcSandboxHomesParent(host)).toThrow(/invalid protected access control list/u);
        expect(upgradeLegacyPrivateDirectory).not.toHaveBeenCalled();
        expect(WINDOWS_RUNTIME_HOST.readFacts(homes).dacl).toEqual(homesBefore);
      }
      expect(WINDOWS_RUNTIME_HOST.readFacts(root).dacl).toEqual(rootBefore.dacl);
    });

    it.each([
      ["user-first private grants", "D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)", ["{user}", SYSTEM]],
      ["SYSTEM-first private grants", "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})", [SYSTEM, "{user}"]],
      ["an extra allow", "D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)(A;;FR;;;WD)", undefined],
      ["a SYSTEM deny", "D:P(D;OICI;FA;;;SY)(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)", undefined],
    ] as const)("upgrades a legacy root with protected homes containing %s", (_shape, sddl, trustees) => {
      const root = rootPath();
      const homes = join(root, "homes");
      mkdirSync(homes, { recursive: true });
      setDacl(root, "D:P(A;OICI;FA;;;{user})");
      setDacl(homes, sddl);
      const homesFacts = WINDOWS_RUNTIME_HOST.readFacts(homes);
      const homesBefore = daclOf(homesFacts);
      const host = nativeHost();
      if (trustees) {
        expect(new Set(homesBefore.aces.map(({ sid }) => sid))).toEqual(
          new Set(trustees.map((sid) => sid === "{user}" ? homesFacts.currentUserSid : sid)),
        );
        expect(establishMxcSandboxHomesParent(host)).toBe(homes);
      } else {
        expect(() => establishMxcSandboxHomesParent(host)).toThrow(
          /Sandbox HOME parent has an invalid protected access control list; restore inheritance from the runtime root/u,
        );
      }
      const rootAfter = WINDOWS_RUNTIME_HOST.readFacts(root);
      expect(daclOf(rootAfter).aces).toHaveLength(2);
      expect(daclOf(rootAfter).aces).toEqual(expect.arrayContaining(
        [rootAfter.currentUserSid, SYSTEM].map((sid) => expect.objectContaining({ type: 0, flags: 3, mask: FULL_CONTROL, sid })),
      ));
      expect(WINDOWS_RUNTIME_HOST.readFacts(homes).dacl).toEqual(homesBefore);
    });

    it("inspects fresh and established Windows HOME roots without a synchronous worker wait", async () => {
      const host = nativeHost();
      const wait = vi.spyOn(Atomics, "wait");
      try {
        const homes = await initializeWindowsSandboxHomes(host);
        expect(homes).toBe(join(rootPath(), "homes"));
        _forgetMxcRuntimeRootForTest(host.cacheHome);
        expect(await initializeWindowsSandboxHomes(host)).toBe(homes);
        expect(mxcSandboxHomesParent(host)).toBe(homes);
        expect(wait).not.toHaveBeenCalled();
      } finally {
        wait.mockRestore();
      }
    });

    it("does not create the runtime root when startup stops during the native parent check", async () => {
      const host = nativeHost();
      const controller = new AbortController();
      const pin = pathFacts.pinWindowsBootPaths;
      const inspect = vi.spyOn(pathFacts, "pinWindowsBootPaths").mockImplementation(async (paths) => {
        const rows = await pin(paths);
        controller.abort();
        return rows;
      });
      try {
        await expect(initializeWindowsSandboxHomes(host, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
        expect(existsSync(rootPath())).toBe(false);
        expect(() => requireMxcRuntimeRoot(host)).toThrow(/not established/u);
      } finally {
        inspect.mockRestore();
      }
    });

    it.each(["root", "homes"])("refuses a changed %s after the asynchronous inspection, before writing a marker", async (target) => {
      const host = nativeHost();
      const homes = establishMxcSandboxHomesParent(host);
      const root = rootPath();
      const marks = () => readdirSync(root).filter((name) => name.startsWith(".established-"));
      const before = marks();
      _forgetMxcRuntimeRootForTest(host.cacheHome);
      const read = pathFacts.readWindowsBootDacls;
      const inspect = vi.spyOn(pathFacts, "readWindowsBootDacls").mockImplementation(async (paths, options) => {
        const rows = await read(paths, options);
        if (paths.includes(homes)) {
          const directory = target === "root" ? root : homes;
          writeFileSync(join(directory, "changed-after-inspection"), "");
        }
        return rows;
      });
      try {
        await expect(initializeWindowsSandboxHomes(host)).rejects.toThrow(/changed during inspection/u);
        expect(() => requireMxcRuntimeRoot(host)).toThrow(/not established/u);
        expect(marks()).toEqual(before);
      } finally {
        inspect.mockRestore();
      }
    });

    it("does not describe a junction HOME parent as an invalid protected access control list", () => {
      mkdirSync(rootPath(), { recursive: true });
      setDacl(rootPath(), "D:P(A;OICI;FA;;;{user})");
      const target = join(scratch, "junction-target");
      mkdirSync(target);
      const targetBefore = WINDOWS_RUNTIME_HOST.readFacts(target).dacl;
      junction(target, join(rootPath(), "homes"));

      let failure: unknown;
      try {
        establishMxcSandboxHomesParent(nativeHost());
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(MxcRuntimeRootError);
      expect((failure as Error).message).toMatch(/could not be inspected/u);
      expect((failure as Error).message).not.toMatch(/invalid protected access control list/u);
      expect(WINDOWS_RUNTIME_HOST.readFacts(target).dacl).toEqual(targetBefore);
      expect(readdirSync(target)).toEqual([]);
    });

    it.each([
      ["a foreign read", "D:P(A;OICI;FA;;;{user})(A;;FR;;;WD)", /open to other accounts/u],
      ["the user's entry on the root only", "D:P(A;;FA;;;{user})", /open to other accounts/u],
    ])("refuses any other user-only variant (%s) and leaves it as it was", (_name, dacl, reason) => {
      mkdirSync(rootPath(), { recursive: true });
      setDacl(rootPath(), dacl);
      const before = WINDOWS_RUNTIME_HOST.readFacts(rootPath()).dacl;
      expect(() => establishMxcRuntimeRoot(nativeHost())).toThrow(reason);
      expect(WINDOWS_RUNTIME_HOST.readFacts(rootPath()).dacl).toEqual(before);
    });

    it("refuses a root that is already there with inherited access, and leaves it as it was", () => {
      mkdirSync(rootPath(), { recursive: true });
      const before = WINDOWS_RUNTIME_HOST.readFacts(rootPath()).dacl;
      expect(() => establishMxcRuntimeRoot(nativeHost())).toThrow(/inherits access/u);
      expect(WINDOWS_RUNTIME_HOST.readFacts(rootPath()).dacl).toEqual(before);
      expect(readdirSync(rootPath())).toEqual([]);
    });

    it("is planned, and proved, at its real location when local application data lies below a junction", () => {
      const target = join(scratch, "elsewhere");
      junction(target, join(scratch, "via"));
      const cacheHome = join(scratch, "via", "Local");
      expect(establishMxcRuntimeRoot(nativeHost({ cacheHome }))).toBe(join(target, "Local", AVE_APP_ID, "mxc-runtime"));
      _forgetMxcRuntimeRootForTest(cacheHome);
    });
  });

  describe("fails closed", () => {
    const refused = (host: MxcRuntimeHost): void => {
      expect(() => establishMxcRuntimeRoot(host)).toThrow(MxcRuntimeRootError);
      expect(() => requireMxcRuntimeRoot(host)).toThrow(MxcRuntimeRootError);
      expect(() => mxcStagingParent("win32", host)).toThrow(MxcRuntimeRootError);
      // Staging never falls back into the Ave home.
      expect(readdirSync(home)).toEqual(["config.json"]);
    };

    it("refuses a junction at the root, and creates nothing behind it", () => {
      const target = join(scratch, "target");
      mkdirSync(join(base, AVE_APP_ID));
      junction(target, rootPath());
      refused(hostOf());
      expect(readdirSync(target)).toEqual([]);
      expect(created).toEqual([]);
    });

    it("refuses a junction at the app directory, and creates nothing behind it", () => {
      const target = join(scratch, "target");
      junction(target, join(base, AVE_APP_ID));
      refused(hostOf());
      expect(readdirSync(target)).toEqual([]);
    });

    it("refuses a file at the app directory or at the root", () => {
      writeFileSync(join(base, AVE_APP_ID), "");
      refused(hostOf());
      rmSync(join(base, AVE_APP_ID));
      _forgetMxcRuntimeRootForTest(base);
      mkdirSync(join(base, AVE_APP_ID));
      writeFileSync(rootPath(), "");
      refused(hostOf());
      expect(created).toEqual([]);
    });

    it.each<[string, Partial<WindowsDaclFacts>]>([
      ["on a volume without access control lists", { fileSystemName: "FAT32" }],
      ["that inherits access from above", { dacl: { ...PRIVATE_DACL, protected: false } }],
      ["that another account owns", { dacl: { ...PRIVATE_DACL, owner: "S-1-5-21-1-2-3-1002" } }],
    ])("refuses a root %s", (_what, overrides) => {
      facts = (path) => privateFacts(path, overrides);
      refused(hostOf());
    });

    it("keeps refusing an elevated run's root, naming the folder to delete at start-up and at every later start", () => {
      facts = (path) => privateFacts(path, { dacl: { ...PRIVATE_DACL, owner: "S-1-5-32-544" } });
      const previous = getLocale();
      setLocale("en");
      try {
        expect(() => establishMxcRuntimeRoot(hostOf())).toThrow(/Delete that folder/u);
        // The facts are not read again: the refusal repeats what start-up found.
        facts = (path) => privateFacts(path);
        for (const start of [() => requireMxcRuntimeRoot(hostOf()), () => mxcStagingParent("win32", hostOf())]) {
          expect(start).toThrow(MxcRuntimeRootError);
          expect(start).toThrow(/not established/u);
          expect(start).toThrow(rootPath());
          expect(start).toThrow(/Delete that folder/u);
        }
      } finally {
        setLocale(previous);
      }
      expect(readdirSync(rootPath())).toEqual([]);
    });

    it("names the folder in every refusal of a root that is already there", () => {
      facts = (path) => privateFacts(path, { fileSystemName: "FAT32" });
      expect(() => establishMxcRuntimeRoot(hostOf())).toThrow(rootPath());
    });

    it("refuses a root that the OS resolves to a share", () => {
      facts = () => privateFacts("UNC\\server\\share\\mxc-runtime");
      refused(hostOf());
    });

    it("refuses a root whose facts cannot be read, or that could not be created", () => {
      refused(hostOf({}, { readFacts: () => { throw new Error("helper unavailable"); } }));
      _forgetMxcRuntimeRootForTest(base);
      rmSync(rootPath(), { recursive: true });
      refused(hostOf({}, { createPrivateDirectory: () => { throw new Error("create refused"); } }));
    });

    it("refuses a local application data directory that is not a local drive path, before creating anything", () => {
      for (const cacheHome of ["Local", "\\\\server\\share\\Local", "/home/example/.cache"]) {
        expect(() => establishMxcRuntimeRoot(hostOf({ cacheHome }))).toThrow(MxcRuntimeRootError);
        _forgetMxcRuntimeRootForTest(cacheHome);
      }
      expect(created).toEqual([]);
    });

    it("refuses a root inside or above the Ave home, before creating anything", () => {
      refused(hostOf({ cacheHome: home }));
      // The home is compared whatever case it is spelled in.
      refused(hostOf({ aveHome: join(rootPath(), "home").toUpperCase() }));
      _forgetMxcRuntimeRootForTest(base);
      refused(hostOf({ aveHome: base.toUpperCase() }));
      expect(created).toEqual([]);
      expect(readdirSync(base)).toEqual([]);
    });

    it("refuses a host without the Windows directory helpers", () => {
      refused(hostOf({ windows: undefined }));
    });
  });

  describe("established at start-up or not at all", () => {
    it("refuses a run when start-up never established the root", () => {
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/not established/u);
      expect(() => mxcStagingParent("win32", hostOf())).toThrow(/not established/u);
      expect(readdirSync(base)).toEqual([]);
    });

    it("keeps refusing after a failed start-up, even once the root could be created", () => {
      facts = (path) => privateFacts(path, { fileSystemName: "exFAT" });
      expect(() => establishMxcRuntimeRoot(hostOf())).toThrow(MxcRuntimeRootError);
      facts = (path) => privateFacts(path);
      expect(() => establishMxcRuntimeRoot(hostOf())).toThrow(/not established/u);
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/not established/u);
    });

    it("refuses a run after the root is removed, replaced by a junction, or replaced by another directory", () => {
      const root = establishMxcRuntimeRoot(hostOf());
      const mark = markIn(root);
      rmSync(root, { recursive: true });
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/no longer there/u);
      junction(join(scratch, "target"), root);
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/no longer the directory/u);
      rmdirSync(root);
      // A new directory at the path, even one holding a copy of the mark's name, is not the established one.
      mkdirSync(root);
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/no longer the directory/u);
      writeFileSync(join(root, mark), "");
      expect(() => mxcStagingParent("win32", hostOf())).toThrow(/no longer the directory/u);
    });

    describe("a directory above the root replaced by a junction", () => {
      const appDirectory = (): string => join(base, AVE_APP_ID);
      const identity = (path: string): bigint => lstatSync(path, { bigint: true }).ino;

      it("refuses a run when the app directory is renamed and a junction to it planted at its name", () => {
        const host = nativeHost();
        const root = establishMxcRuntimeRoot(host);
        const moved = join(base, "moved");
        renameSync(appDirectory(), moved);
        junction(moved, appDirectory());
        // Through the junction the path still names the established directory, mark and all.
        expect(identity(root)).toBe(identity(join(moved, "mxc-runtime")));
        expect(existsSync(join(root, markIn(root)))).toBe(true);
        expect(() => requireMxcRuntimeRoot(host)).toThrow(/no longer reached/u);
        expect(() => mxcStagingParent("win32", host)).toThrow(MxcRuntimeRootError);
        expect(existsSync(join(moved, "mxc-runtime", "staging"))).toBe(false);
      });

      it("refuses a run when the local application data directory is renamed and a junction to it planted", () => {
        const host = nativeHost();
        const root = establishMxcRuntimeRoot(host);
        const moved = join(scratch, "moved-local");
        renameSync(base, moved);
        junction(moved, base);
        expect(identity(root)).toBe(identity(join(moved, AVE_APP_ID, "mxc-runtime")));
        expect(() => mxcStagingParent("win32", host)).toThrow(/no longer reached/u);
        expect(existsSync(join(moved, AVE_APP_ID, "mxc-runtime", "staging"))).toBe(false);
      });

      it("refuses a run when a directory above local application data becomes a junction", () => {
        const deep = join(scratch, "profile", "AppData", "Local");
        mkdirSync(deep, { recursive: true });
        const host = nativeHost({ cacheHome: deep });
        const root = establishMxcRuntimeRoot(host);
        try {
          const moved = join(scratch, "moved-profile");
          renameSync(join(scratch, "profile"), moved);
          junction(moved, join(scratch, "profile"));
          expect(identity(root)).toBe(identity(join(moved, "AppData", "Local", AVE_APP_ID, "mxc-runtime")));
          expect(() => mxcStagingParent("win32", host)).toThrow(/no longer reached/u);
        } finally {
          _forgetMxcRuntimeRootForTest(deep);
        }
      });

      it("hands out no staging parent when the junction is retargeted between the check and the creation", () => {
        const attacker = join(scratch, "attacker");
        mkdirSync(join(attacker, "mxc-runtime"), { recursive: true });
        let armed = false;
        // The Ave home is read after the root's path is checked and before staging is created: the swap happens there.
        const host = Object.defineProperty({ ...nativeHost() }, "aveHome", {
          get: (): string => {
            if (armed) {
              armed = false;
              renameSync(appDirectory(), join(base, "moved"));
              junction(attacker, appDirectory());
            }
            return home;
          },
        }) as MxcRuntimeHost;
        const root = establishMxcRuntimeRoot(host);
        expect(mxcStagingParent("win32", host)).toBe(join(root, "staging"));
        rmdirSync(join(root, "staging"));
        armed = true;
        expect(() => mxcStagingParent("win32", host)).toThrow(/no longer reached/u);
        expect(armed).toBe(false);
        expect(lstatSync(appDirectory()).isSymbolicLink()).toBe(true);
      });

      it("still admits a root whose local application data was reached through a junction at start-up", () => {
        const linked = join(scratch, "link");
        junction(base, linked);
        const host = nativeHost({ cacheHome: linked });
        const root = establishMxcRuntimeRoot(host);
        expect(root).toBe(rootPath());
        expect(mxcStagingParent("win32", host)).toBe(join(root, "staging"));
      });
    });

    it("tells a root whose mark is gone from the one it established", () => {
      const root = establishMxcRuntimeRoot(hostOf());
      const mark = markIn(root);
      expect(mark).toMatch(new RegExp(`^\\.established-${process.pid}-[0-9a-f]{32}$`, "u"));
      rmSync(join(root, mark));
      expect(() => requireMxcRuntimeRoot(hostOf())).toThrow(/no longer the directory/u);
    });

    it("leaves every other process's mark where it is", () => {
      mkdirSync(rootPath(), { recursive: true });
      const others = [".established-999999-0123456789abcdef0123456789abcdef", `.established-${process.ppid}-fedcba9876543210fedcba9876543210`];
      for (const name of others) writeFileSync(join(rootPath(), name), "");
      establishMxcRuntimeRoot(hostOf({ processExists: (pid) => pid !== 999999 }));
      expect(readdirSync(rootPath()).filter((name) => others.includes(name)).sort()).toEqual([...others].sort());
    });

    it("refuses a junction or a file at the staging parent", () => {
      const root = establishMxcRuntimeRoot(hostOf());
      junction(join(scratch, "target"), join(root, "staging"));
      expect(() => mxcStagingParent("win32", hostOf())).toThrow(MxcRuntimeRootError);
      expect(readdirSync(join(scratch, "target"))).toEqual([]);
      rmdirSync(join(root, "staging"));
      writeFileSync(join(root, "staging"), "");
      expect(() => mxcStagingParent("win32", hostOf())).toThrow(MxcRuntimeRootError);
    });

    it("hands out no staging parent once it is moved away and a junction to it is left at its name", () => {
      establishMxcRuntimeRoot(hostOf());
      const staging = mxcStagingParent("win32", hostOf());
      renameSync(staging, `${staging}.moved`);
      junction(`${staging}.moved`, staging);
      expect(() => mxcStagingParent("win32", hostOf())).toThrow(MxcRuntimeRootError);
    });
  });

  describe("the sandbox HOME parent", () => {
    it("re-reads both descriptors after a repair triggered by a legacy protected HOME parent", () => {
      const root = rootPath();
      const homes = join(root, "homes");
      mkdirSync(homes, { recursive: true });
      const withSystem = { ...PRIVATE_DACL, aces: [...PRIVATE_DACL.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }] };
      let child = PRIVATE_DACL;
      const readFacts = vi.fn((path: string) => privateFacts(path, { dacl: path === homes ? child : withSystem }));
      const upgradeLegacyPrivateDirectory = vi.fn((): "upgraded" => {
        child = { ...withSystem, protected: false, aces: withSystem.aces.map(ace => ({ ...ace, flags: 0x13 })) };
        return "upgraded";
      });
      const host = hostOf({}, { readFacts, upgradeLegacyPrivateDirectory });
      expect(establishMxcSandboxHomesParent(host)).toBe(homes);
      expect(upgradeLegacyPrivateDirectory).toHaveBeenCalledExactlyOnceWith(root, false);
      expect(readFacts.mock.calls).toEqual([[root], [homes], [root], [homes]]);
    });

    it("relies on native HOME parent verification when the legacy root triggers the repair", () => {
      const root = rootPath();
      const homes = join(root, "homes");
      mkdirSync(homes, { recursive: true });
      let dacl = PRIVATE_DACL;
      const readFacts = vi.fn((path: string) => {
        if (path === homes) throw new Error("HOME parent ACL probe failed");
        return privateFacts(path, { dacl });
      });
      const upgradeLegacyPrivateDirectory = vi.fn((): "upgraded" => {
        dacl = { ...PRIVATE_DACL, aces: [...PRIVATE_DACL.aces, { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM }] };
        return "upgraded";
      });
      const host = hostOf({}, { readFacts, upgradeLegacyPrivateDirectory });
      expect(establishMxcSandboxHomesParent(host)).toBe(homes);
      expect(upgradeLegacyPrivateDirectory).toHaveBeenCalledExactlyOnceWith(root, false);
      expect(readFacts.mock.calls).toEqual([[root], [root]]);
    });

    it("re-reads a protected HOME parent when native leaves a concurrently changed root unchanged", () => {
      const root = rootPath();
      const homes = join(root, "homes");
      mkdirSync(homes, { recursive: true });
      let rootDacl = PRIVATE_DACL;
      const readFacts = vi.fn((path: string) => privateFacts(path, { dacl: path === homes ? PRIVATE_DACL : rootDacl }));
      const upgradeLegacyPrivateDirectory = vi.fn((): "unchanged" => {
        rootDacl = { ...PRIVATE_DACL, aces: [
          { type: 1, flags: 3, mask: FULL_CONTROL, sid: "S-1-5-21-1-2-3-1002" },
          ...PRIVATE_DACL.aces,
          { type: 0, flags: 3, mask: FULL_CONTROL, sid: SYSTEM },
        ] };
        return "unchanged";
      });
      const host = hostOf({}, { readFacts, upgradeLegacyPrivateDirectory });
      expect(() => establishMxcSandboxHomesParent(host)).toThrow(/invalid protected access control list/u);
      expect(upgradeLegacyPrivateDirectory).toHaveBeenCalledExactlyOnceWith(root, false);
      expect(readFacts.mock.calls).toEqual([[root], [root], [homes]]);
    });

    it("is <root>\\homes beside staging, created by start-up only", () => {
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(/not established/u);
      expect(created).toEqual([]);
      expect(existsSync(rootPath())).toBe(false);
      const homes = establishMxcSandboxHomesParent(hostOf());
      expect(homes).toBe(join(rootPath(), "homes"));
      expect(created).toEqual([rootPath()]);
      expect(lstatSync(homes).isDirectory()).toBe(true);
      expect(requireMxcRuntimeRoot(hostOf())).toBe(rootPath());
      expect(mxcSandboxHomesParent(hostOf())).toBe(homes);
      expect(created).toEqual([rootPath()]);
    });

    it("is refused while start-up proved the root but created no HOME parent, and is not created then", () => {
      establishMxcRuntimeRoot(hostOf());
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(/HOME parent was not established/u);
      expect(existsSync(join(rootPath(), "homes"))).toBe(false);
    });

    it("is refused with the root, at every later call too, and no HOME parent is created", () => {
      facts = (path) => privateFacts(path, { fileSystemName: "exFAT" });
      expect(() => establishMxcSandboxHomesParent(hostOf())).toThrow(MxcRuntimeRootError);
      facts = (path) => privateFacts(path);
      expect(() => establishMxcSandboxHomesParent(hostOf())).toThrow(/not established/u);
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(/not established/u);
      expect(existsSync(join(rootPath(), "homes"))).toBe(false);
    });

    it("is refused once the root is replaced", () => {
      const root = establishMxcRuntimeRoot(hostOf());
      rmSync(root, { recursive: true });
      mkdirSync(root);
      expect(() => establishMxcSandboxHomesParent(hostOf())).toThrow(/no longer the directory/u);
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(/no longer the directory/u);
      expect(readdirSync(root)).toEqual([]);
    });

    it("refuses a junction or a file at its name", () => {
      const root = establishMxcRuntimeRoot(hostOf());
      junction(join(scratch, "target"), join(root, "homes"));
      expect(() => establishMxcSandboxHomesParent(hostOf())).toThrow(MxcRuntimeRootError);
      expect(readdirSync(join(scratch, "target"))).toEqual([]);
      rmdirSync(join(root, "homes"));
      writeFileSync(join(root, "homes"), "");
      expect(() => establishMxcSandboxHomesParent(hostOf())).toThrow(MxcRuntimeRootError);
    });

    it("is refused once the HOME parent itself is replaced", () => {
      const homes = establishMxcSandboxHomesParent(hostOf());
      rmdirSync(homes);
      mkdirSync(homes);
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(/no longer the directory first used/u);
    });

    it("issues no HOME parent once it is moved away and a junction to it is left at its name", () => {
      const homes = establishMxcSandboxHomesParent(hostOf());
      renameSync(homes, `${homes}.moved`);
      junction(`${homes}.moved`, homes);
      expect(() => mxcSandboxHomesParent(hostOf())).toThrow(MxcRuntimeRootError);
    });

    it("is on Windows only", () => {
      expect(() => establishMxcSandboxHomesParent(hostOf({ platform: "linux" }))).toThrow(/Windows only/u);
      expect(() => mxcSandboxHomesParent(hostOf({ platform: "linux" }))).toThrow(/Windows only/u);
      expect(readdirSync(base)).toEqual([]);
    });
  });

  describe("under the test runner", () => {
    const publish = (path: string): void => {
      const proved = lstatSync(path, { bigint: true });
      vi.stubEnv("AVE_TEST_MXC_RUNTIME_ROOT", JSON.stringify([rootPath(), String(proved.dev), String(proved.ino)]));
    };
    let proofs = 0;
    const counting = (): MxcRuntimeHost => hostOf({}, { readFacts: (path) => { proofs += 1; return facts(path); } });
    beforeEach(() => { proofs = 0; });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("takes the root and HOME parent the run's set-up made and published without proving or creating either", () => {
      mkdirSync(join(rootPath(), "homes"), { recursive: true });
      publish(rootPath());
      expect(mxcSandboxHomesParent(counting())).toBe(join(rootPath(), "homes"));
      expect(proofs).toBe(0);
    });

    it("refuses a published root whose HOME parent the set-up did not create, and creates none", () => {
      mkdirSync(rootPath(), { recursive: true });
      publish(rootPath());
      expect(() => mxcSandboxHomesParent(counting())).toThrow(/could not be inspected/u);
      expect(existsSync(join(rootPath(), "homes"))).toBe(false);
    });

    it("proves, at its own start-up, a root the set-up did not publish, and one put in the published root's place", () => {
      mkdirSync(rootPath(), { recursive: true });
      vi.stubEnv("AVE_TEST_MXC_RUNTIME_ROOT", "");
      expect(() => mxcSandboxHomesParent(counting())).toThrow(/not established/u);
      expect(proofs).toBe(0);
      establishMxcSandboxHomesParent(counting());
      expect(proofs).toBeGreaterThan(0);
      _forgetMxcRuntimeRootForTest(base);
      proofs = 0;
      publish(rootPath());
      rmSync(rootPath(), { recursive: true });
      mkdirSync(rootPath());
      establishMxcSandboxHomesParent(counting());
      expect(proofs).toBeGreaterThan(0);
    });

    it("refuses an existing root the set-up refused", () => {
      mkdirSync(rootPath(), { recursive: true });
      vi.stubEnv("AVE_TEST_MXC_RUNTIME_ROOT", "");
      const open = hostOf({}, { readFacts: () => { throw new Error("helper unavailable"); } });
      expect(() => establishMxcSandboxHomesParent(open)).toThrow(MxcRuntimeRootError);
      expect(() => mxcSandboxHomesParent(open)).toThrow(MxcRuntimeRootError);
      expect(existsSync(join(rootPath(), "homes"))).toBe(false);
    });

    it("lives in the run's own directory, never in the account's local application data", () => {
      const current = currentMxcRuntimeHost();
      expect(current.cacheHome).toBe(winPath.join(process.env.AVE_TEST_SANDBOX_BASE ?? tmpdir(), "mxc-cache"));
      expect(current.cacheHome.toLowerCase().startsWith((process.env.LOCALAPPDATA ?? "\0").toLowerCase())).toBe(false);
      expect(current.windows).toBe(WINDOWS_RUNTIME_HOST);
    });
  });
});
