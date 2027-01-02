import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { tmpdir } from "node:os";
import { assertAveHomeAuthorityEffect, assertAveHomeRuntimeBoundary, setAveHomePrivacyAtBoot, AVE_HOME_PROTECTED_DIRECTORIES, createAveHomeIfAbsent, ensureAveHomePrivate, aveHome, aveHomeConfigurationDirectory, setAveHomeConfigurationRefusedAtBoot, win32SystemBinary, readWindowsDirectoryDacls, removeWindowsItemNoFollow, repairWindowsItemAccess, scanWindowsHomeInheritance, _resetAveHomePrivacyForTest, type WindowsDirectoryDacl, type WindowsAccessRule, verifyAveHomeConfiguration, AVE_HOME_CONFIGURATION_MARKER_CONTENT, WindowsAveHomeDaclRefusedError, homeInheritanceDiagnostics } from "../ave-home.js";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { permissionSettingsPath } from "../../permissions/permission-settings-store.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";
import { prepareHostShellIntegration } from "../../main/terminal/host-shell-integration.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as windowsPathKindLauncher from "../../main/windows-paths/path-kind-launcher.js";
import { isWindowsPathKindHelperUnavailable, RESTART, windowsPathKindHelperUnavailable } from "../windows-paths/path-kind-errors.js";
import * as windowsPathFacts from "../windows-path-facts.js";
import * as windowsNativeHost from "../windows-native-host.js";

beforeAll(() => { configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }); });
beforeEach(() => { vi.stubEnv("SystemRoot", "C:\\Windows"); });

function mockDirectoryProtection(rows: readonly unknown[], operation = "protect-directories"): void {
  vi.spyOn(windowsNativeHost, "assertWindowsNativeHost").mockImplementation(() => undefined);
  vi.spyOn(windowsPathKindLauncher, "withWindowsPathKindHelper").mockImplementation(launch => launch("fixture"));
  vi.mocked(spawnSync).mockReturnValueOnce({
    pid: 1, status: 0, signal: null, output: [], stderr: Buffer.alloc(0),
    stdout: Buffer.from(`${JSON.stringify([1, operation, ["directories", rows], "complete"])}\r\n`),
  });
}

const OWNER_SID = "S-1-5-21-1004336348-11-77-1417";
const OWNER_RULE: WindowsAccessRule = { sid: OWNER_SID, accessControlType: 0, fileSystemRights: 2032127,
  inheritanceFlags: 3, propagationFlags: 0, isInherited: false };
function descriptor(path: string): WindowsDirectoryDacl {
  return { path, currentUserSid: OWNER_SID, ownerSid: OWNER_SID, elevated: false, protected: true, rules: [{ ...OWNER_RULE }] };
}


function nativeDescriptor(path: string, owner = OWNER_SID): windowsPathFacts.WindowsDaclFacts {
  const identity = { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001" };
  return { exists: true, canonical: resolve(path), ...identity, volumeSerialNumber: "0x0000000000000001",
    fileIndex: "0x0000000000000001", changeTime: "0x0000000000000001", attributes: 16, reparseTag: 0, reparseTarget: null, directory: true, ancestors: [],
    currentUserSid: OWNER_SID, elevated: false,
    dacl: { identity, owner, group: OWNER_SID, protected: true, nullDacl: false,
      aces: [{ type: 0, flags: 3, mask: 0x1f01ff, sid: OWNER_SID }] } };
}

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync), spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => join(actual.tmpdir(), "example") };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});
afterEach(async () => {
  vi.restoreAllMocks();
  _resetAveHomePrivacyForTest();
  vi.unstubAllEnvs();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(execFileSync).mockReset().mockImplementation(actual.execFileSync);
  vi.mocked(spawnSync).mockReset().mockImplementation(actual.spawnSync);
});

describe("homeInheritanceDiagnostics", () => {
  it("reports re-inherited, left and unfinished counts, and nothing when the boot did not walk", () => {
    expect(homeInheritanceDiagnostics(undefined)).toEqual([]);
    expect(homeInheritanceDiagnostics("0 0 0")).toEqual([]);
    expect(homeInheritanceDiagnostics("3 1 1")).toEqual([
      "Ave folder entries re-inherited from the protected root: 3",
      "Ave folder entries that could not be re-inherited from the protected root: 1",
      "Re-inheriting the Ave folder from the protected root stopped at its time budget",
    ]);
  });
});

describe("configuration marker recovery", () => {
  const hostPlatform = process.platform;
  afterEach(() => { Object.defineProperty(process, "platform", { value: hostPlatform, configurable: true }); });

  function configurationFacts(markerContent: string | null, unsafeDirectory = false): string {
    const home = resolve(tmpdir(), "configuration-marker-home");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    vi.spyOn(windowsNativeHost, "runWindowsNative").mockImplementation(operation => operation());
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(paths => paths.map(path => {
      const row = nativeDescriptor(path);
      if (path.endsWith(".ave-config-migrated")) {
        return markerContent === null ? { ...row, exists: false, directory: false, dacl: null }
          : { ...row, directory: false, attributes: 128, contentHex: Buffer.from(markerContent).toString("hex") };
      }
      if (!row.dacl) throw new Error("Configuration facts need a directory DACL");
      return unsafeDirectory && path.endsWith("config") ? { ...row, dacl: { ...row.dacl, protected: false } } : row;
    }));
    vi.spyOn(windowsNativeHost, "assertWindowsNativeHost").mockImplementation(() => {});
    vi.mocked(spawnSync).mockImplementation(() => { throw new Error("Unexpected configuration recovery subprocess"); });
    return home;
  }

  it("avoids a recovery subprocess for an absent marker", () => {
    const home = configurationFacts(null);
    expect(verifyAveHomeConfiguration(home, true)).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("avoids a recovery subprocess for a valid marker", () => {
    const home = configurationFacts(AVE_HOME_CONFIGURATION_MARKER_CONTENT);
    expect(verifyAveHomeConfiguration(home, true)).toBe(true);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("recovers invalid content through the native writer", () => {
    const home = configurationFacts("invalid marker");
    const helper = "fixture-helper";
    // Simulate helper discovery with the subprocess so this fixture needs no Windows binary.
    vi.spyOn(windowsPathKindLauncher, "withWindowsPathKindHelper").mockImplementation(launch => launch(helper));
    vi.mocked(spawnSync).mockReturnValue({
      status: 0, signal: null, pid: 1, stderr: Buffer.alloc(0), output: [],
      stdout: Buffer.from('{"version":1,"operation":"recover-configuration-marker","rows":["uncommitted","complete"]}\r\n'),
    });
    expect(verifyAveHomeConfiguration(home, true)).toBe(false);
    expect(spawnSync).toHaveBeenCalledWith(helper, ["--home-boot-v1"], expect.objectContaining({
      input: JSON.stringify({ version: 1, operation: "recover-configuration-marker", path: Buffer.from(home, "utf16le").toString("hex") }),
    }));
  });

  it("refuses an unprotected configuration without entering recovery", () => {
    const home = configurationFacts(null, true);
    expect(() => verifyAveHomeConfiguration(home, true)).toThrow(/boundary protection is unverified/);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("keeps read-only verification strict for invalid content", () => {
    const home = configurationFacts("invalid marker");
    expect(() => verifyAveHomeConfiguration(home)).toThrow(/marker content is invalid/);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});

describe("aveHome", () => {
  it("uses the refused boot location without probing a nonexistent configuration path", () => {
    const dir = join(tmpdir(), "missing-boot-home");
    setAveHomeConfigurationRefusedAtBoot(dir);
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("Unexpected subprocess"); });
    expect(aveHomeConfigurationDirectory(dir)).toBe(dir);
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it("resolves the default home without writing it", () => {
    vi.stubEnv("AVE_HOME", undefined);
    expect(aveHome()).toBe(resolve(tmpdir(), "example", ".ave"));
  });
  it("resolves a relative override", () => {
    vi.stubEnv("AVE_HOME", join("relative-state", "..", "ave-state"));
    expect(aveHome()).toBe(resolve("ave-state"));
  });
  it("normalizes an absolute override", () => {
    vi.stubEnv("AVE_HOME", join(tmpdir(), "ave-parent", "..", "ave-state"));
    expect(aveHome()).toBe(resolve(tmpdir(), "ave-state"));
  });
});
describe("win32SystemBinary", () => {
  it("pins the binary to System32 and refuses missing system roots", () => {
    expect(win32SystemBinary("icacls", { SystemRoot: "C:\\Windows" })).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(win32SystemBinary("icacls", { windir: "D:\\Win" })).toBe(win32.join("D:\\Win", "System32", "icacls.exe"));
    expect(() => win32SystemBinary("icacls", {})).toThrow(/system root/i);
  });
});
/** A refused result with the DACL it was refused for: owner, entries and inheritance flags. */
function refusal(result: ReturnType<typeof ensureAveHomePrivate>): string {
  if (result.enforcement !== "none" || result.failedPath === undefined) return JSON.stringify(result);
  return JSON.stringify({ result, dacl: readWindowsDirectoryDacls([result.failedPath]) });
}

function requireRestorePrivilege(context: TestContext): void {
  const privileges = execFileSync(win32SystemBinary("whoami"), ["/priv"], { encoding: "utf-8", windowsHide: true });
  if (!/\bSeRestorePrivilege\b/.test(privileges)) context.skip("SeRestorePrivilege is absent; this token cannot create a foreign-owned directory fixture");
}

describe("ensureAveHomePrivate", () => {
  const home = useTempPaths("ave-home-privacy-", ".ave");
  it("leaves a missing parent untouched when the Windows helper refuses the root", () => {
    const root = join(home(), ".ave");
    const readDacls = vi.fn(() => { throw new Error("Root parent is missing"); });

    expect(ensureAveHomePrivate(root, { platform: "win32", readDacls })).toMatchObject({ enforcement: "none" });
    expect(readDacls).toHaveBeenCalledOnce();
    expect(existsSync(dirname(root))).toBe(false);
  });
  it.runIf(process.platform === "win32")("keeps unconfigured host resources distinct from untrusted configuration", async () => {
    vi.resetModules();
    const resources = await import("../../main/host-resources.js");
    const configuration = await import("../ave-home.js");
    expect(resources.getConfiguredHostResources()).toBeUndefined();
    let failure: unknown;
    try { configuration.aveHomeConfigurationDirectory(resolve(tmpdir(), "unconfigured-home")); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: "host-resources-unavailable" });
    expect(failure).not.toBeInstanceOf(configuration.AveHomeConfigurationUntrustedError);
    resources.configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const root = home();
    mkdirSync(root);
    writeFileSync(join(root, "config"), "not a directory");
    expect(() => configuration.aveHomeConfigurationDirectory(root)).toThrowError(configuration.AveHomeConfigurationUntrustedError);
  });
  it.runIf(process.platform === "win32")("reuses only a verified identity across path owners and case aliases", () => {
    const dir = home();
    setFixtureOwner(dirname(dir));
    expect(ensureAveHomePrivate(dir).enforcement).toBe("win32-dacl");
    writeFileSync(join(dir, "config", ".ave-config-migrated"), "ave-home-boundary-v1");
    const before = vi.mocked(execFileSync).mock.calls.length;
    expect(aveHomeConfigurationDirectory(dir)).toBe(join(dir, "config"));
    expect(permissionSettingsPath(dir)).toBe(join(dir, "config", "settings.json"));
    expect(aveHomeConfigurationDirectory(dir.toUpperCase())).toBe(join(dir.toUpperCase(), "config"));
    const requests = vi.mocked(execFileSync).mock.calls.slice(before);
    expect(requests.filter(([, args]) => args?.[0] === "--dacl")).toHaveLength(2);
    for (const [executable, args] of requests) {
      expect(String(executable)).toMatch(/ave-path-kind\.exe$/);
      expect(["--pin", "--dacl"]).toContain(args?.[0]);
    }
  });
  function check(change: (entry: WindowsDirectoryDacl, index: number) => WindowsDirectoryDacl = (entry) => entry) {
    const dir = home();
    const readDacls = vi.fn((paths: readonly string[], _protect?: boolean) => paths.map((path, index) => change(descriptor(path), index)));
    return { dir, readDacls, result: ensureAveHomePrivate(dir, { platform: "win32", readDacls }) };
  }
  it("accepts alias-free numeric JSON rules and requests protection in one read-back", () => {
    const { dir, result, readDacls } = check();
    expect(result).toEqual({ enforcement: "win32-dacl", home: dir, sid: OWNER_SID });
    expect(readDacls.mock.calls).toEqual([[[dir, join(dir, "secrets"), join(dir, "subscription-runtimes"), join(dir, "keys"), join(dir, "certs"), join(dir, "config"), join(dir, "runtime")], true]]);
  });
  it("protects the default home with only mocked profile and filesystem access", () => {
    vi.stubEnv("AVE_HOME", undefined);
    vi.mocked(mkdirSync).mockClear();
    const dir = resolve(tmpdir(), "example", ".ave");
    expect(ensureAveHomePrivate(undefined, { platform: "win32", readDacls: (paths) => paths.map(descriptor) }))
      .toEqual({ enforcement: "win32-dacl", home: dir, sid: OWNER_SID });
    expect(mkdirSync).not.toHaveBeenCalled();
  });
  it("accepts an elevated group owner while granting access only to the token user", () => {
    expect(check((entry) => ({ ...entry, elevated: true, ownerSid: "S-1-5-32-544" })).result.enforcement).toBe("win32-dacl");
  });
  it("refuses a group owner on a non-elevated token", () => {
    expect(check((entry) => ({ ...entry, ownerSid: "S-1-5-32-544" })).result).toMatchObject({ enforcement: "none", category: "invalid-owner-grant" });
  });
  it("refuses a foreign owner on the subscription runtime root", () => {
    const { result, dir } = check((entry, index) => index === 2 ? { ...entry, ownerSid: "S-1-5-18" } : entry);
    expect(result).toMatchObject({ enforcement: "none", category: "invalid-owner-grant", failedPath: join(dir, "subscription-runtimes") });
  });
  it("reports a failed runtime root ownership claim without downgrading protection", () => {
    const dir = home();
    const runtimeRoot = join(dir, "subscription-runtimes");
    const reason = "Directory ownership claim failed";
    expect(ensureAveHomePrivate(dir, { platform: "win32", readDacls: paths => paths.map(path => path === runtimeRoot
      ? { path, category: "owner-claim-failed", error: reason } : descriptor(path)) }))
      .toEqual({ enforcement: "none", home: dir, failedPath: runtimeRoot, category: "owner-claim-failed", reason });
  });
  it("admits SYSTEM's inheritable full control beside the user's and nothing less", () => {
    expect(check((entry) => ({ ...entry, rules: [OWNER_RULE, { ...OWNER_RULE, sid: "S-1-5-18" }] })).result).toMatchObject({ enforcement: "win32-dacl" });
    const { result, dir } = check((entry) => ({ ...entry, rules: [OWNER_RULE, { ...OWNER_RULE, sid: "S-1-5-18", fileSystemRights: 0x1200a9 }] }));
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals", extraPrincipals: [{ sid: "S-1-5-18" }] });
  });
  it.each(["S-1-5-32-544", "S-1-1-0"])("rejects an extra well-known principal %s", (sid) => {
    const { result, dir } = check((entry) => ({ ...entry, rules: [OWNER_RULE, { ...OWNER_RULE, sid }] }));
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals", extraPrincipals: [{ sid }] });
  });
  it.each(["example\\guest", undefined])("retains optional account resolution %s", (account) => {
    const sid = "S-1-5-21-100-200-300-9999";
    expect(check((entry) => ({ ...entry, rules: [OWNER_RULE, { ...OWNER_RULE, sid, account }] })).result)
      .toMatchObject({ category: "extra-principals", extraPrincipals: [{ sid, ...(account ? { account } : {}) }] });
  });
  it("decides home privacy and foreign principals from SIDs and masks, whatever account names the helper reply carries", () => {
    const dir = home();
    const paths = [dir, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => join(dir, name))];
    const foreign = "S-1-5-21-100-200-300-9999";
    const decide = (sids: readonly string[], account: (sid: string, ace: number) => string | undefined) => {
      // Wire rows as the helper sends them, through the real decoder and validator.
      vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation((requested) => {
        const { dacl, ...row } = nativeDescriptor(requested[0]!);
        const aces = sids.map((sid, ace) => ({ type: 0, flags: 3, mask: 0x1f01ff, sid, ...(account(sid, ace) === undefined ? {} : { account: account(sid, ace) }) }));
        const { identity, owner, group, protected: protectedDacl, nullDacl } = dacl!;
        return windowsPathFacts.decodeWindowsPathFacts(JSON.stringify([{ ...row, identity, owner, group, protected: protectedDacl, nullDacl, aces }]),
          1, "--dacl") as windowsPathFacts.WindowsDaclFacts[];
      });
      const descriptors = readWindowsDirectoryDacls(paths);
      const result = ensureAveHomePrivate(dir, { platform: "win32", readDacls: () => descriptors });
      return { ...result, ...("extraPrincipals" in result ? { extraPrincipals: result.extraPrincipals?.map(({ sid }) => sid) } : {}) };
    };
    const names: ((sid: string, ace: number) => string | undefined)[] = [
      () => undefined, sid => `example\\${sid.slice(-4)}`, (_sid, ace) => (ace % 2 ? undefined : `example\\bob${ace}`),
    ];
    for (const sids of [[OWNER_SID, "S-1-5-18"], [OWNER_SID, foreign, foreign]]) {
      const [first, ...rest] = names.map(account => decide(sids, account));
      expect(first).toMatchObject({ enforcement: sids.includes(foreign) ? "none" : "win32-dacl" });
      for (const other of rest) expect(other).toEqual(first);
    }
  });
  it("refuses an extra principal on the subscription runtime root", () => {
    const sid = "S-1-5-32-545";
    const { result, dir } = check((entry, index) => index === 2
      ? { ...entry, rules: [OWNER_RULE, { ...OWNER_RULE, sid }] }
      : entry);
    expect(result).toMatchObject({ enforcement: "none", category: "extra-principals",
      failedPath: join(dir, "subscription-runtimes"), extraPrincipals: [{ sid }] });
  });
  it.each([
    { protected: false }, { rules: [] }, { rules: [{ ...OWNER_RULE, isInherited: true }] },
    { rules: [{ ...OWNER_RULE, inheritanceFlags: 2 }] }, { rules: [{ ...OWNER_RULE, propagationFlags: 1 }] },
    { rules: [{ ...OWNER_RULE, fileSystemRights: 1179785 }] }, { rules: [{ ...OWNER_RULE, accessControlType: 1 }] },
    { ownerSid: "S-1-5-18" }, { rules: undefined }, { currentUserSid: undefined },
    { rules: [{ ...OWNER_RULE, sid: "SY" }] },
  ])("fails closed for invalid structured evidence %j", (patch) => {
    expect(check((entry) => ({ ...entry, ...patch })).result.enforcement).toBe("none");
  });
  it.each([0, 1])("retains read-back failures for directory %i", (index) => {
    const { result, dir } = check((entry, at) => at === index ? { path: entry.path, error: "read failed" } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: index ? join(dir, "secrets") : dir, category: "read-back-failed" });
  });
  // Lead decision 2026-11-02 (stricter only): the workspace is the cwd and the in-project auto-write scope, so a principal other than
  // the user, SYSTEM or Administrators that can write to it refuses the boot; a foreign read-only entry is reported only.
  describe("the workspace's own entries", () => {
    const rule = (sid: string, fileSystemRights: number, isInherited = false): WindowsAccessRule =>
      ({ sid, accessControlType: 0, fileSystemRights, inheritanceFlags: 3, propagationFlags: 0, isInherited });
    const withWorkspace = (extra: Partial<WindowsDirectoryDacl>) => check((entry, index) => index === 0 ? { ...entry, ...extra } : entry);
    it.each([
      ["explicit Users modify", rule("S-1-5-32-545", 0x1301bf), true],
      ["explicit Everyone write data", rule("S-1-1-0", 0x2), true],
      ["explicit domain group generic write", rule("S-1-5-21-1-2-3-513", 0x40000000), true],
    ])("refuses %s on the workspace, names it and marks it explicit", (_name, foreign, explicit) => {
      const { result, dir } = withWorkspace({ workspaceRules: [rule(OWNER_SID, 2032127, true), foreign] });
      expect(result).toMatchObject({ enforcement: "none", failedPath: join(dir, "workspace"), category: "workspace-extra-principals",
        extraPrincipals: [{ sid: foreign.sid, ...(explicit ? { explicit: true } : {}) }] });
    });
    it("refuses an inherited foreign write on the workspace without marking it explicit", () => {
      const { result } = withWorkspace({ workspaceRules: [rule(OWNER_SID, 2032127, true), rule("S-1-5-11", 0x1301bf, true)] });
      expect(result).toMatchObject({ category: "workspace-extra-principals", extraPrincipals: [{ sid: "S-1-5-11" }] });
      expect((result as { extraPrincipals: unknown[] }).extraPrincipals[0]).not.toHaveProperty("explicit");
    });
    it("accepts SYSTEM and Administrators write entries on the workspace", () => {
      const { result } = withWorkspace({ workspaceRules: [rule(OWNER_SID, 2032127, true), rule("S-1-5-18", 2032127), rule("S-1-5-32-544", 2032127)] });
      expect(result).toMatchObject({ enforcement: "win32-dacl" });
      expect(result).not.toHaveProperty("diagnostics");
    });
    it("reports a foreign read-only workspace entry without refusing", () => {
      const { result } = withWorkspace({ workspaceRules: [rule(OWNER_SID, 2032127, true), rule("S-1-5-32-545", 0x1200a9)] });
      expect(result).toMatchObject({ enforcement: "win32-dacl",
        diagnostics: [expect.stringContaining('Directory "workspace" has foreign read-only access: S-1-5-32-545')] });
    });
    it("reports a workspace rewritten to inherit from the protected root, and a linked workspace", () => {
      expect(withWorkspace({ workspaceState: "rewritten" }).result).toMatchObject({ enforcement: "win32-dacl",
        diagnostics: [expect.stringContaining('"workspace" re-inherited')] });
      // A workspace the check could not open (for example a sharing violation) is reported, never silently treated as clean.
      expect(withWorkspace({ workspaceState: "unavailable" }).result).toMatchObject({ enforcement: "win32-dacl",
        diagnostics: [expect.stringContaining('"workspace" could not be opened')] });
      expect(withWorkspace({ workspaceState: "clean" }).result).not.toHaveProperty("diagnostics");
      expect(withWorkspace({ workspaceLink: true }).result).toMatchObject({ enforcement: "win32-dacl",
        diagnostics: [expect.stringContaining('"workspace" is a link')] });
    });
  });
  // Lead decision 2026-11-02 (stricter only): a foreign read-only root entry is accepted only when it applies to the root alone.
  it.each([
    ["object inherit", 1],
    ["container inherit", 2],
    ["object and container inherit", 3],
  ])("refuses an inheritable (%s) foreign read-only root grant as an explicit extra principal", (_name, inheritanceFlags) => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 0x1200a9, inheritanceFlags }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals",
      extraPrincipals: [{ sid: "S-1-1-0", explicit: true }] });
  });
  it("warns when a foreign root grant contains read data", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 1, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains read extended attributes", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 8, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains execute", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 32, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains read attributes", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 128, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains read control", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 131072, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains synchronize", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 1048576, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("warns when a foreign root grant contains read and execute", () => {
    const { result } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 1179817, inheritanceFlags: 0 }] } : entry);
    expect(result).toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
    expect(result.enforcement).toBe("win32-dacl");
  });
  it("refuses when a foreign root grant contains write data", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 2 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains append data", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 4 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains write extended attributes", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 16 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains delete child", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 64 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains write attributes", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 256 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains delete", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 65536 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains write DAC", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 262144 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains write owner", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 524288 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("refuses when a foreign root grant contains generic all", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 268435456 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("warns when a foreign root grant contains generic read", () => {
    expect(check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: -2147483648, inheritanceFlags: 0 }] } : entry).result)
      .toMatchObject({ enforcement: "win32-dacl", diagnostics: [expect.stringContaining("foreign read-only access")] });
  });
  it("refuses when a foreign root grant contains generic write", () => {
    expect(check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 0x40000000 }] } : entry).result)
      .toMatchObject({ enforcement: "none", category: "extra-principals" });
  });
  it("reports a wrong owner before foreign access entries", () => {
    expect(check((entry) => ({ ...entry, ownerSid: "S-1-5-18", rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0" }] })).result)
      .toMatchObject({ enforcement: "none", category: "invalid-owner-grant", reason: "Directory is owned by another account" });
  });
  it("refuses when a foreign root grant contains an unknown right", () => {
    const { result, dir } = check((entry, index) => index === 0 ? { ...entry, rules: [OWNER_RULE,
      { ...OWNER_RULE, sid: "S-1-1-0", fileSystemRights: 512 }] } : entry);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "extra-principals" });
  });
  it("retains the permission command category", () => {
    expect(check((entry) => ({ path: entry.path, category: "icacls-failed", error: "command failed" })).result)
      .toMatchObject({ enforcement: "none", category: "icacls-failed" });
  });
  it("refuses a missing descriptor", () => {
    expect(ensureAveHomePrivate(home(), { platform: "win32", readDacls: () => [] }).enforcement).toBe("none");
  });
  it("refuses a thrown read-back", () => {
    expect(ensureAveHomePrivate(home(), { platform: "win32", readDacls: () => { throw new Error("read failed"); } }))
      .toMatchObject({ enforcement: "none", category: "read-back-failed" });
  });
  it("does not resolve a privacy executable through PATH without the system root", () => {
    vi.stubEnv("SystemRoot", undefined); vi.stubEnv("windir", undefined);
    const before = vi.mocked(execFileSync).mock.calls.length;
    expect(ensureAveHomePrivate(home(), { platform: "win32", readDacls: readWindowsDirectoryDacls }))
      .toMatchObject({ enforcement: "none", category: "system-root-missing" });
    expect(vi.mocked(execFileSync).mock.calls).toHaveLength(before);
  });
  it("uses owner-only POSIX creation without invoking Windows commands", () => {
    const dir = home();
    expect(ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => { throw new Error("unexpected DACL read"); } }))
      .toEqual({ enforcement: "posix-mode", home: dir });

  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("opens its folders again when the person closed them", () => {
    const dir = home();
    ensureAveHomePrivate(dir);
    writeFileSync(join(dir, "config", "ave-settings.json"), "{}");
    for (const name of ["config", "runtime"]) chmodSync(join(dir, name), 0);
    expect(ensureAveHomePrivate(dir)).toEqual({ enforcement: "posix-mode", home: dir });
    for (const name of ["config", "runtime"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, "config", "ave-settings.json"), "utf8")).toBe("{}");
  });
  it.skipIf(process.platform === "win32")("creates the POSIX home with owner-only mode", () => {
    const dir = home();
    ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => [] });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
  it.skipIf(process.platform === "win32")("re-tightens an existing POSIX runtime directory to 0700 on every boot", () => {
    const dir = home();
    mkdirSync(join(dir, "runtime"), { recursive: true, mode: 0o755 });
    chmodSync(join(dir, "runtime"), 0o755);
    ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => [] });
    expect(statSync(join(dir, "runtime")).mode & 0o777).toBe(0o700);
    chmodSync(join(dir, "runtime"), 0o750);
    ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => [] });
    expect(statSync(join(dir, "runtime")).mode & 0o777).toBe(0o700);
  });
  it.skipIf(process.platform === "win32")("refuses a POSIX runtime link instead of changing its target's mode", () => {
    const dir = home();
    const target = join(dirname(dir), "runtime-target");
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(dir, "runtime"), "dir");
    expect(() => ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => [] }))
      .toThrow(`Ave cannot protect ${join(dir, "runtime")}: it is a link or not a directory. Move it out of ${dir} and restart Ave.`);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });
  it.skipIf(process.platform === "win32")("refuses a POSIX runtime that is a file with the same actionable message", () => {
    const dir = home();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "runtime"), "not a directory");
    expect(() => ensureAveHomePrivate(dir, { platform: "darwin", readDacls: () => [] })).toThrow(/is a link or not a directory/);
  });
  it("retains a per-path read error without losing another descriptor", () => {
    const dir = home();
    const paths = [dir, join(dir, "secrets")];
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(targets => {
      if (targets[0] === resolve(paths[1]!)) throw new Error("read failed");
      return targets.map(path => nativeDescriptor(path));
    });
    expect(readWindowsDirectoryDacls(paths)).toEqual([descriptor(dir),
      { path: paths[1], category: "read-back-failed", error: "read failed" }]);
  });
  it("reads protected directories together while preserving write errors and result order", () => {
    const dir = home();
    const paths = [dir, ...AVE_HOME_PROTECTED_DIRECTORIES.map(name => join(dir, name))];
    const failedIndex = 2;
    const writes = paths.map((path, index) => index === failedIndex
      ? { path, category: "directory-failed", error: `Directory "${path}": Access is denied` }
      : index > failedIndex ? { path, error: "An enclosing directory was refused" } : { path });
    mockDirectoryProtection([[0, "root", "absent", [0, 0, false, []]], [1, "boundary", null, []], [2, "refused", "directory-failed", "Access is denied"],
      ...paths.slice(3).map((_, index) => [index + 3, "enclosed"])]);
    const read = vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(targets => targets.map(path => nativeDescriptor(path)));
    const result = readWindowsDirectoryDacls(paths, true);
    expect(read.mock.calls.map(([targets]) => targets)).toEqual([
      [resolve(dir)], paths.slice(0, failedIndex).map(path => resolve(path)), [join(resolve(dir), "workspace")],
    ]);
    expect(result).toEqual(paths.map((path, index) => index >= failedIndex ? writes[index]
      : { ...descriptor(path), ...(index === 0 ? { workspaceRules: [{ ...OWNER_RULE }], workspaceState: "absent", staleInheritance: "0 0 0" } : { cleanupWarnings: [] }) }));
  });
  it("fails every protected read-back closed when the native batch fails", () => {
    const dir = home();
    const paths = [dir, join(dir, "secrets"), join(dir, "config")];
    mockDirectoryProtection([[0, "root", "absent", [0, 0, false, []]], [1, "refused", "directory-failed", "Write refused"], [2, "enclosed"]]);
    const read = vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementationOnce(targets => targets.map(path => nativeDescriptor(path)))
      .mockImplementation(() => { throw new Error("Invalid native result"); });
    expect(readWindowsDirectoryDacls(paths, true)).toEqual([
      { path: dir, category: "helper-unavailable", error: expect.stringContaining(RESTART) },
      { path: paths[1], category: "directory-failed", error: `Directory "${paths[1]}": Write refused` },
      { path: paths[2], error: "An enclosing directory was refused" },
    ]);
    expect(read.mock.calls.map(([targets]) => targets)).toEqual([[resolve(dir)], [resolve(dir)]]);
  });
  it("classifies a path-facts helper that gave no answer as helper-unavailable, per row, per protected batch and at the root read", () => {
    const dir = home();
    const unavailable = () => windowsPathKindHelperUnavailable("Windows path facts helper did not answer within 15000 ms", "ETIMEDOUT");
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(() => { throw unavailable(); });
    expect(readWindowsDirectoryDacls([dir])).toEqual([{ path: dir, category: "helper-unavailable", error: "Windows path facts helper did not answer within 15000 ms" }]);

    const paths = [dir, join(dir, "secrets")];
    mockDirectoryProtection([[0, "root", "absent", [0, 0, false, []]], [1, "boundary", null, []]]);
    vi.mocked(windowsPathFacts.readWindowsDacls).mockReset().mockImplementationOnce(targets => targets.map(path => nativeDescriptor(path)))
      .mockImplementation(() => { throw unavailable(); });
    expect(readWindowsDirectoryDacls(paths, true).map(row => row.category)).toEqual(["helper-unavailable", "helper-unavailable"]);

    vi.mocked(windowsPathFacts.readWindowsDacls).mockReset().mockImplementation(() => { throw unavailable(); });
    expect(ensureAveHomePrivate(dir, { platform: "win32", readDacls: readWindowsDirectoryDacls }))
      .toMatchObject({ enforcement: "none", category: "helper-unavailable" });
  });
  it.runIf(process.platform === "win32")("keeps the missing helper's install path out of the privacy failure reason", () => {
    const resources = mkdtempSync(join(tmpdir(), "ave-no-helper-resources-"));
    configureHostResources({ resourcePath: resources, isPackaged: false });
    try {
      const failure = ensureAveHomePrivate(home(), { platform: "win32", readDacls: readWindowsDirectoryDacls });
      expect(failure).toMatchObject({ enforcement: "none", category: "helper-unavailable" });
      const reason = (failure as { reason: string }).reason;
      expect(reason).toContain("Restart Ave; if it persists, reinstall Ave.");
      expect(reason).not.toContain(resources);
      expect(reason).not.toContain("ave-path-kind.exe");
      expect(reason).not.toContain("Reinstall Ave;");
    } finally {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      rmSync(resources, { recursive: true, force: true });
    }
  });
  it("keeps any other timed-out read, such as the protection command's, a read-back failure", () => {
    const timedOut = Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "spawnSync powershell.exe" });
    expect(ensureAveHomePrivate(home(), { platform: "win32", readDacls: () => { throw timedOut; } }))
      .toMatchObject({ enforcement: "none", category: "read-back-failed" });
  });
  it("reports a directory the protecting step could not create", () => {
    const dir = home();
    const result = ensureAveHomePrivate(dir, { platform: "win32", readDacls: (paths) => [
      { path: paths[0]!, category: "directory-failed", error: "Access is denied" }, ...paths.slice(1).map(descriptor),
    ] });
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "directory-failed", reason: "Access is denied" });
  });
  it("refuses a foreign-owned home before invoking the protecting step", () => {
    const dir = home();
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(paths => paths.map(path => nativeDescriptor(path, "S-1-5-18")));
    const before = vi.mocked(execFileSync).mock.calls.length;
    expect(readWindowsDirectoryDacls([dir], true)).toEqual([
      { path: dir, category: "invalid-owner-grant", error: "Home protection was refused before writing" },
    ]);
    expect(vi.mocked(execFileSync).mock.calls).toHaveLength(before);
  });
  it("keeps the pre-lock create a no-op off Windows, so a POSIX start cannot fail before bootstrap", () => {
    const refuse = () => { throw new Error("must not run"); };
    expect(createAveHomeIfAbsent(home(), { platform: "darwin", exists: refuse, create: refuse })).toBe("not-applicable");
  });
  it("records the repaired root in repairs and keeps the boot checks unchanged", () => {
    const dir = home();
    const readDacls = vi.fn((paths: readonly string[], _protect?: boolean) => paths.map((path) => ({ ...descriptor(path), ...(path === dir ? { repaired: true, skippedLinks: 0 } : {}) })));
    expect(ensureAveHomePrivate(dir, { platform: "win32", readDacls })).toEqual({ enforcement: "win32-dacl", home: dir, sid: OWNER_SID, repairs: [dir] });
  });
  it("still refuses an explicit extra principal and marks it explicit for the fix command", () => {
    const dir = home();
    const readDacls = vi.fn((paths: readonly string[], _protect?: boolean) => paths.map((path) => path === dir
      ? { ...descriptor(path), rules: [{ ...OWNER_RULE }, { sid: "S-1-1-0", accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: false },
        { sid: "S-1-5-18", accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: true }] }
      : descriptor(path)));
    expect(ensureAveHomePrivate(dir, { platform: "win32", readDacls })).toMatchObject({ enforcement: "none", category: "extra-principals",
      extraPrincipals: [{ sid: "S-1-1-0", explicit: true }, { sid: "S-1-5-18" }] });
  });
  describe("the runtime boundary guard writers call before creating a runtime child", () => {
    const hostPlatform = process.platform;
    afterEach(() => { Object.defineProperty(process, "platform", { value: hostPlatform, configurable: true }); });
    /** `facts` describes the runtime boundary; the home root is the protected owner-only root unless `root` says otherwise. */
    function onWindows(facts: (path: string) => windowsPathFacts.WindowsDaclFacts, root = (path: string) => nativeDescriptor(path)): void {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation((paths) =>
        paths.map((path) => (path.endsWith("runtime") ? facts(path) : root(path))));
    }
    it("admits the owner-only protected boundary boot created", () => {
      onWindows((path) => nativeDescriptor(path));
      expect(() => assertAveHomeRuntimeBoundary(home())).not.toThrow();
    });
    it.each([
      ["missing", (path: string) => ({ ...nativeDescriptor(path), exists: false, directory: false, dacl: null })],
      ["unprotected", (path: string) => { const facts = nativeDescriptor(path); return { ...facts, dacl: { ...facts.dacl!, protected: false } }; }],
      ["shared with another principal", (path: string) => { const facts = nativeDescriptor(path);
        return { ...facts, dacl: { ...facts.dacl!, aces: [...facts.dacl!.aces, { type: 0, flags: 3, mask: 0x1200a9, sid: "S-1-5-32-545" }] } }; }],
      ["owned by another account", (path: string) => nativeDescriptor(path, "S-1-5-21-1-2-3-4")],
      ["a junction", (path: string) => ({ ...nativeDescriptor(path), attributes: 0x410, reparseTag: 0xa0000003, reparseTarget: "C:\\elsewhere" })],
    ] as const)("refuses a Windows runtime boundary that is %s", (_name, facts) => {
      onWindows(facts as (path: string) => windowsPathFacts.WindowsDaclFacts);
      expect(() => assertAveHomeRuntimeBoundary(home())).toThrow(/missing, a link, or not protected; restart Ave to recreate it/);
    });
    const missing = (path: string) => ({ ...nativeDescriptor(path), exists: false, directory: false, dacl: null });
    it("points a missing boundary under a refused home to the folder-permission fix instead of a restart", () => {
      const dir = home();
      onWindows(missing);
      setAveHomePrivacyAtBoot({ enforcement: "none", home: dir, failedPath: dir, category: "extra-principals", reason: "fixture" });
      expect(() => assertAveHomeRuntimeBoundary(dir)).toThrow(
        `AVE_HOME protection is not established (extra-principals, ${dir}). Fix the folder permissions shown in Settings > Permissions, then restart Ave.`);
      expect(() => assertAveHomeRuntimeBoundary(dir)).not.toThrow(/restart Ave to recreate it/);
      // A boundary that is still owner-only is admitted as before: the split changes only what a failure says.
      onWindows((path) => nativeDescriptor(path));
      expect(() => assertAveHomeRuntimeBoundary(dir)).not.toThrow();
    });
    it("tells a user whose path-facts helper gave no answer to restart, not to fix folder permissions", () => {
      const dir = home();
      onWindows(missing);
      setAveHomePrivacyAtBoot({ enforcement: "none", home: dir, failedPath: dir, category: "helper-unavailable", reason: "fixture" });
      expect(() => assertAveHomeRuntimeBoundary(dir)).toThrow(
        `AVE_HOME protection is not established (helper-unavailable, ${dir}). Restart Ave; if it persists, reinstall Ave.`);
      expect(() => assertAveHomeRuntimeBoundary(dir)).not.toThrow(/Fix the folder permissions/);
    });
    it("points a missing boundary under an unprotected home root to the folder-permission fix before boot publishes a refusal", () => {
      const dir = home();
      onWindows(missing, (path) => {
        const facts = nativeDescriptor(path);
        return { ...facts, dacl: { ...facts.dacl!, aces: [...facts.dacl!.aces, { type: 0, flags: 3, mask: 0x1f01ff, sid: "S-1-5-32-545" }] } };
      });
      expect(() => assertAveHomeRuntimeBoundary(dir)).toThrow(/is not protected\)\. Fix the folder permissions shown in Settings > Permissions/);
    });
    it.skipIf(process.platform === "win32")("requires a real POSIX runtime directory and refuses a missing one or a link", () => {
      const dir = home();
      mkdirSync(dir, { recursive: true });
      expect(() => assertAveHomeRuntimeBoundary(dir)).toThrow(/restart Ave to recreate it/);
      symlinkSync(dirname(dir), join(dir, "runtime"), "dir");
      expect(() => assertAveHomeRuntimeBoundary(dir)).toThrow(/restart Ave to recreate it/);
      rmSync(join(dir, "runtime"));
      mkdirSync(join(dir, "runtime"));
      expect(() => assertAveHomeRuntimeBoundary(dir)).not.toThrow();
    });
  });
  it("rejects a malformed native read-back result set", () => {
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(() => windowsPathFacts.decodeWindowsPathFacts("{}", 1, "--dacl") as windowsPathFacts.WindowsDaclFacts[]);
    expect(readWindowsDirectoryDacls([home()])[0]).toMatchObject({ category: "read-back-failed", error: "Invalid Windows path facts response" });
  });
  it.runIf(process.platform === "win32")("blocks later home grants from reaching subscription runtimes and new children", () => {
    const dir = home();
    const runtimeRoot = join(dir, "subscription-runtimes");
    const child = join(runtimeRoot, "runtime");
    const sid = "S-1-5-32-545";
    const first = ensureAveHomePrivate(dir);
    expect(first, refusal(first)).toMatchObject({ enforcement: "win32-dacl" });
    const second = ensureAveHomePrivate(dir);
    expect(second, refusal(second)).toMatchObject({ enforcement: "win32-dacl" });
    execFileSync(win32SystemBinary("icacls"), [dir, "/grant", `*${sid}:(OI)(CI)R`, "/q"], { encoding: "utf-8", windowsHide: true });
    mkdirSync(child, { recursive: true });
    const descriptors = readWindowsDirectoryDacls([dir, join(dir, "secrets"), runtimeRoot, child]);
    expect(descriptors).toMatchObject([
      { path: dir, protected: true, rules: expect.any(Array) },
      { path: join(dir, "secrets"), protected: true, rules: expect.any(Array) },
      { path: runtimeRoot, protected: true, rules: expect.any(Array) },
      { path: child, rules: expect.any(Array) },
    ]);
    expect(descriptors[0].rules).toContainEqual(expect.objectContaining({ sid, inheritanceFlags: 3, isInherited: false }));
    expect(descriptors[2].rules).not.toContainEqual(expect.objectContaining({ sid }));
    expect(descriptors[3].rules).not.toContainEqual(expect.objectContaining({ sid }));
  });
  it("refuses a link and an unaccepted owner before the permission command writes", () => {
    const dir = home();
    for (const row of [{ ...nativeDescriptor(dir), reparseTag: 0x80000042, attributes: 0x410 }, nativeDescriptor(dir, "S-1-5-18")]) {
      const spy = vi.spyOn(windowsPathFacts, "readWindowsDacls").mockReturnValue([row]);
      const before = vi.mocked(execFileSync).mock.calls.length;
      expect(readWindowsDirectoryDacls([dir, join(dir, "secrets")], true)[0]!.category).toMatch(/reparse-point|invalid-owner-grant/);
      expect(vi.mocked(execFileSync).mock.calls).toHaveLength(before);
      spy.mockRestore();
    }
  });
  it("reports the first refused path and touches none inside it", () => {
    const dir = home();
    const result = ensureAveHomePrivate(dir, { platform: "win32", readDacls: (paths) => [
      { path: paths[0]!, category: "reparse-point", error: "Directory is a link or junction" },
      ...paths.slice(1).map((path) => ({ path, category: "reparse-point" as const, error: "An enclosing directory was refused" })),
    ] });
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "reparse-point" });
  });

  /** Owner and access entries of a real directory, read on that directory itself. */
  function sddl(path: string, sections = "Owner, Access"): string {
    return execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), [
      "-NoProfile", "-NonInteractive", "-Command",
      `[System.IO.Directory]::GetAccessControl($env:AVE_TEST_TARGET).GetSecurityDescriptorSddlForm('${sections}')`,
    ], { env: { ...process.env, AVE_TEST_TARGET: path }, encoding: "utf-8", windowsHide: true }).trim();
  }
  function checkJunction(which: "home" | "secrets" | "subscription-runtimes"): void {
    const dir = home();
    const target = join(dirname(dir), "target");
    mkdirSync(target); setFixtureOwner(target);
    const link = which === "home" ? dir : join(dir, which);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    if (which === "home") rmSync(dir, { recursive: true });
    else rmdirSync(link);
    symlinkSync(target, link, "junction");
    try {
      const before = sddl(target);
      const result = ensureAveHomePrivate(dir);
      expect(result).toMatchObject({ enforcement: "none", failedPath: link, category: "reparse-point" });
      expect(sddl(target)).toBe(before);
      expect(existsSync(join(target, "secrets"))).toBe(false);
    } finally {
      rmdirSync(link);
    }
  }
  it.runIf(process.platform === "win32")("refuses a home junction without changing its target", () => { checkJunction("home"); });
  it.runIf(process.platform === "win32")("refuses a secrets junction without changing its target", () => { checkJunction("secrets"); });
  it.runIf(process.platform === "win32")("refuses a subscription-runtimes junction without changing its target", () => { checkJunction("subscription-runtimes"); });
  it.runIf(process.platform === "win32")("refuses an inherited group grant and admits a home created by boot under the same parent", () => {
    const dir = home();
    const parent = dirname(dir);
    setFixtureOwner(parent);
    const authenticatedUsers = "S-1-5-11";
    execFileSync(win32SystemBinary("icacls"), [parent, "/grant:r", `*${authenticatedUsers}:(OI)(CI)M`, "/q"], { windowsHide: true });
    mkdirSync(dir);
    setFixtureOwner(dir);
    const [before] = readWindowsDirectoryDacls([dir]);
    expect(before).toMatchObject({ ownerSid: before.currentUserSid, protected: false });
    expect(before.rules).toContainEqual(expect.objectContaining({ sid: authenticatedUsers, isInherited: true, inheritanceFlags: 3 }));
    const inherited = sddl(dir);
    const refused = ensureAveHomePrivate(dir);
    expect(refused).toMatchObject({ enforcement: "none", category: "extra-principals", extraPrincipals: expect.arrayContaining([expect.objectContaining({ sid: authenticatedUsers })]) });
    setAveHomePrivacyAtBoot(refused);
    expect(() => assertAveHomeAuthorityEffect(dir, dir)).toThrow(WindowsAveHomeDaclRefusedError);
    expect(sddl(dir)).toBe(inherited);
    expect(existsSync(join(dir, "secrets"))).toBe(false);

    const freshHome = join(parent, "fresh-home");
    expect(createAveHomeIfAbsent(freshHome)).toBe("created");
    const sealed = ensureAveHomePrivate(freshHome);
    expect(sealed).toMatchObject({ enforcement: "win32-dacl", rootIdentity: expect.any(String) });
    setAveHomePrivacyAtBoot(sealed);
    expect(() => assertAveHomeAuthorityEffect(freshHome, freshHome)).not.toThrow();
  });
  it.runIf(process.platform === "win32")("refuses an existing home owned by another account and leaves its DACL unchanged", (context) => {
    requireRestorePrivilege(context);
    const dir = home();
    mkdirSync(dir); setFixtureOwner(dir);
    execFileSync(win32SystemBinary("icacls"), [dir, "/setowner", "*S-1-5-18", "/q"], { encoding: "utf-8", windowsHide: true });
    const before = sddl(dir);
    const result = ensureAveHomePrivate(dir);
    expect(result).toMatchObject({ enforcement: "none", failedPath: dir, category: "invalid-owner-grant", reason: "Directory is owned by another account" });
    expect(sddl(dir)).toBe(before);
    expect(existsSync(join(dir, "secrets"))).toBe(false);
  });
  it.runIf(process.platform === "win32")("rechecks the handle owner before claiming and leaves a token-owned fixture unchanged", () => {
    const dir = home();
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    const before = sddl(dir);
    const result = spawnSync(resolve("resources", "windows-path-kind", process.arch, "ave-owner-claim-fixture.exe"), [], {
      env: { ...process.env, AVE_TEST_TARGET: dir }, encoding: "utf-8", windowsHide: true,
      timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    });
    expect(result.status).toBe(4);
    expect(result.stderr).toBe("Owner changed during the claim");
    expect(sddl(dir)).toBe(before);
  });
  it.runIf(process.platform === "win32")("claims an Administrators-owned runtime root with a protected owner-only DACL on an elevated token", (context) => {
    const dir = home();
    execFileSync(win32SystemBinary("icacls"), [dirname(dir), "/grant", "*S-1-5-32-545:(OI)(CI)RX", "/q"], { encoding: "utf-8", windowsHide: true });
    mkdirSync(dir); setFixtureOwner(dir);
    const [token] = readWindowsDirectoryDacls([dir]);
    expect(token.rules).toContainEqual(expect.objectContaining({ sid: "S-1-5-32-545", isInherited: true }));
    if (!token.elevated) context.skip("An elevated token is required to set the fixture owner and exercise the claim directly");
    execFileSync(win32SystemBinary("icacls"), [dir, "/setowner", "*S-1-5-32-544", "/q"], { encoding: "utf-8", windowsHide: true });
    expect(readWindowsDirectoryDacls([dir])[0].ownerSid).toBe("S-1-5-32-544");
    execFileSync(resolve("resources", "windows-path-kind", process.arch, "ave-owner-claim-fixture.exe"), [], {
      env: { ...process.env, AVE_TEST_TARGET: dir }, encoding: "utf-8", windowsHide: true,
      timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
    });
    const [after] = readWindowsDirectoryDacls([dir]);
    expect(after.ownerSid).toBe(token.currentUserSid);
    expect(after.protected).toBe(true);
    expect(after.rules).toEqual([token.currentUserSid, "S-1-5-18"].map((sid) => expect.objectContaining({ ...OWNER_RULE, sid })));
    expect(after.rules?.some(({ sid }) => sid === "S-1-5-32-545")).toBe(false);
    // SetSecurityInfo marks the DACL auto-inherited (AI). The managed reader may list SY first, and the built-in
    // Administrator renders as the LA alias.
    const access = sddl(dir, "Access");
    const sid = token.currentUserSid ?? ""; const user = sid.endsWith("-500") ? ["LA", sid] : [sid];
    const aces = /^D:PAI\(A;OICI;FA;;;([^;)]+)\)\(A;OICI;FA;;;([^;)]+)\)$/.exec(access)?.slice(1) ?? [];
    expect(aces.filter((sid) => sid === "SY")).toHaveLength(1);
    expect(aces.filter((sid) => sid !== "SY").map((sid) => user.includes(sid))).toEqual([true]);
    expect(ensureAveHomePrivate(dir)).toMatchObject({ enforcement: "win32-dacl" });
    expect(sddl(dir, "Access")).toBe(access);
  });
  function checkRelocatedDirectory(name: string): void {
    const dir = join(home(), name);
    mkdirSync(dirname(dir), { recursive: true });
    const result = ensureAveHomePrivate(dir);
    expect(result, refusal(result)).toMatchObject({ enforcement: "win32-dacl" });
    const descriptors = readWindowsDirectoryDacls([dir, join(dir, "secrets"), join(dir, "subscription-runtimes"), join(dir, "keys"), join(dir, "certs")]);
    console.info(`Verified relocated private directory DACL JSON: ${JSON.stringify(descriptors)}`);
    for (const entry of descriptors) {
      expect(entry.path).toContain(dir);
      expect(entry).toMatchObject({ protected: true, rules: [(result as { sid: string }).sid, "S-1-5-18"].map((sid) => expect.objectContaining({ ...OWNER_RULE, sid })) });
      // Creation sets current-user ownership even on an elevated token.
      expect(entry.ownerSid).toBe(entry.currentUserSid);
    }
    writeFileSync(permissionSettingsPath(dir), "{}");
    expect(readFileSync(permissionSettingsPath(dir), "utf-8")).toBe("{}");
  }
  it.runIf(process.platform === "win32")("protects a real directory containing ordinary", () => { checkRelocatedDirectory("ordinary"); });
  it.runIf(process.platform === "win32")("protects a real directory containing curly quote", () => { checkRelocatedDirectory("curly’quote"); });
  it.runIf(process.platform === "win32")("protects a real directory containing script punctuation", () => { checkRelocatedDirectory("' ; Write-Output x; '"); });
});

describe.runIf(process.platform === "win32")("native home operation replies", () => {
  const home = useTempPaths("offpath-protocol-", "home");
  const frame = (operation: string, row: unknown) => JSON.stringify([1, operation, row, "complete"]);

  function helperOutput(stdout: string, status = 0): void {
    vi.spyOn(windowsPathKindLauncher, "withWindowsPathKindHelper").mockImplementation(launch => launch("fixture"));
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 1, signal: null, status, output: [], stderr: Buffer.alloc(0), stdout: Buffer.from(stdout),
    });
  }

  it.each(["lf", "no-completion", "extra-row", "extra-frame", "exit-failure"] as const)("refuses removal on %s", fault => {
    const good = frame("remove-item", ["removed"]);
    const replies = {
      lf: `${good}\n`,
      "no-completion": `${JSON.stringify([1, "remove-item", ["removed"]])}\r\n`,
      "extra-row": `${JSON.stringify([1, "remove-item", ["removed"], "complete", "complete"])}\r\n`,
      "extra-frame": [good, good, ""].join("\r\n"),
      "exit-failure": `${good}\r\n`,
    };
    helperOutput(replies[fault], fault === "exit-failure" ? 2 : 0);
    expect(() => removeWindowsItemNoFollow(home(), ["entry"])).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
  });

  it("preserves a completed native refusal as an operation failure", () => {
    helperOutput(`${frame("repair-item", ["reparse-point", "Item is a link or junction"])}\r\n`);
    expect(() => repairWindowsItemAccess(home(), ["entry"])).toThrow(expect.objectContaining({ cause: { code: "reparse-point" } }));
  });

  it.each(["initial DACL", "protection", "read-back"])("stops terminal preparation after a failed %s reply", stage => {
    const dir = home();
    vi.stubEnv("AVE_HOME", dir);
    const read = vi.spyOn(windowsPathFacts, "readWindowsDacls")
      .mockImplementation(() => { throw new Error("Malformed DACL reply"); });
    if (stage !== "initial DACL") read.mockImplementationOnce(paths => paths.map(path => nativeDescriptor(path)));
    if (stage === "protection") helperOutput("invalid protection reply");
    if (stage === "read-back") mockDirectoryProtection([[0, "root", "absent", [0, 0, false, []]], [1, "boundary", null, []]], "prepare-terminal");
    const spawnCalls = vi.mocked(spawnSync).mock.calls.length;
    const failure = (() => {
      try { prepareHostShellIntegration({ command: "powershell.exe", args: [] }, {}); }
      catch (error) { return error; }
    })();
    expect(isWindowsPathKindHelperUnavailable(failure)).toBe(true);
    expect(failure).toMatchObject({ message: expect.stringContaining(RESTART) });
    expect(read).toHaveBeenCalledTimes(stage === "read-back" ? 2 : 1);
    expect(vi.mocked(spawnSync).mock.calls.slice(spawnCalls)).toHaveLength(stage === "initial DACL" ? 0 : 1);
  });

  it.each([
    ["directory-failed", "Terminal nonce could not be written"],
    ["read-back-failed", "Directory DACL could not be verified"],
  ])("stops terminal preparation after a completed %s refusal", (category, reason) => {
    vi.stubEnv("AVE_HOME", home());
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(paths => paths.map(path => nativeDescriptor(path)));
    helperOutput(`${frame("prepare-terminal", ["directories", [
      [0, "root", "absent", [0, 0, false, []]], [1, "refused", category, reason],
    ]])}\r\n`);
    const failure = (() => {
      try { prepareHostShellIntegration({ command: "powershell.exe", args: [] }, {}); }
      catch (error) { return error; }
    })();
    expect(isWindowsPathKindHelperUnavailable(failure)).toBe(true);
    expect(failure).toMatchObject({ message: `${reason} ${RESTART}` });
  });

  it.each([
    ["dot", ["entry/./child"]],
    ["parent", ["entry/../child"]],
    ["empty", ["entry//child"]],
    ["sibling order", ["Z/child", "a/child"]],
    ["parent follows child", ["entry/child", "entry"]],
    ["reopened subtree", ["a/first", "A/second", "a/third"]],
    ["Unicode ordinal order", ["\u03a9", "\u00b5"]],
    ["valid depth-first order", ["A", "a", "a/Z", "a-b", "B", "\u00b5", "\u03a9"]],
  ] as const)("decodes finish-scan rows in %s", async (scenario, findings) => {
    vi.spyOn(windowsPathKindLauncher, "withWindowsPathKindHelper").mockImplementation(launch => launch(process.execPath));
    const output = `${frame("scan-inheritance", ["scanned", [findings.length, 0, true, findings]])}\r\n`;
    const nativeExecFile = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).execFile;
    vi.spyOn(await import("node:child_process"), "execFile").mockImplementationOnce((file, _args, options, callback) =>
      nativeExecFile(file, ["-e", `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(output)}));`], options, callback));
    const scan = scanWindowsHomeInheritance(home());
    if (scenario === "valid depth-first order") await expect(scan).resolves.toMatchObject({ stale: { paths: findings } });
    else await expect(scan).rejects.toMatchObject({ code: "helper-unavailable" });
  });

  it.each([0, 2])("refuses a terminal batch with a repeated or displaced row index %s", index => {
    const dir = home();
    vi.spyOn(windowsPathFacts, "readWindowsDacls").mockImplementation(paths => paths.map(path => nativeDescriptor(path)));
    helperOutput(`${frame("protect-directories", ["directories", [[0, "root", "absent", [0, 0, false, []]], [index, "boundary", null, []]]])}\r\n`);
    expect(() => readWindowsDirectoryDacls([dir, join(dir, "entry")], true)).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
  });
});
