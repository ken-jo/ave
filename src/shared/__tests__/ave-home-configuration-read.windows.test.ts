import { configureHostResources } from "../../main/host-resources.js";
import * as pathKind from "../../main/windows-paths/path-kind-launcher.js";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { readAveHomeConfigurationFile, withAveHomeConfigurationWrite } from "../ave-home-configuration-access.js";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import { AveHomeConfigurationUntrustedError, ensureAveHomePrivate, getAveHomePrivacyDiagnostic, isAveHomeConfigurationRefused, setAveHomePrivacyAtBoot, win32SystemBinary, _resetAveHomePrivacyForTest } from "../ave-home.js";
import { pinWindowsPaths, readWindowsDacls, windowsObjectKey } from "../windows-path-facts.js";
import * as windowsNative from "../windows-native-host.js";
import { addAllowedDirectoryPersist, readJudgeStoredModels, writePermissionSettings } from "../../permissions/permission-settings-store.js";

const CHILD_PROCESS_METHODS = ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"] as const;

beforeAll(() => { configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }); });

beforeEach(() => {
  // Helper modules loaded before this suite can already hold the real built-in exports.
  const spies = CHILD_PROCESS_METHODS.map(name => {
    const original = childProcess[name];
    return vi.spyOn(childProcess, name).mockImplementation(original);
  });
  syncBuiltinESMExports();
  return () => {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  };
});

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fstatSync: vi.fn(actual.fstatSync) };
});

useConfigurationOwner();
const paths = useTempPaths("configuration-read-", ".ave");
afterEach(() => { vi.unstubAllEnvs(); _resetAveHomePrivacyForTest(); });

function fixture(): { home: string; path: string } {
  const home = paths();
  setFixtureOwner(dirname(home));
  vi.stubEnv("AVE_HOME", home);
  expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
  migrateAveHomeConfiguration(home);
  // A commit writes defaults and never imports root bytes, so the owner's later save is what these reads observe.
  writeFileSync(join(home, "config", "settings.json"), '{"permissions":{}}');
  return { home, path: join(home, "settings.json") };
}

function expectOnlyNativePins(): void {
  for (const name of CHILD_PROCESS_METHODS) {
    if (name !== "execFileSync") expect(childProcess[name], name).not.toHaveBeenCalled();
  }
  for (const [executable, args] of vi.mocked(childProcess.execFileSync).mock.calls) {
    expect(String(executable)).toMatch(/ave-path-kind\.exe$/);
    expect(args?.[0]).toBe("--pin");
  }
}

function expectNoChildProcesses(): void {
  for (const name of CHILD_PROCESS_METHODS) {
    expect(childProcess[name], name).not.toHaveBeenCalled();
  }
}

function weaken(path: string, rights = "(OI)(CI)W"): void {
  childProcess.execFileSync(win32SystemBinary("icacls"), [path, "/grant", `*S-1-1-0:${rights}`, "/q"], { windowsHide: true, stdio: "pipe" });
}

function rewritePathFactsReply(output: Buffer | string, rewrite: (json: string) => string): Buffer<ArrayBuffer> {
  if (typeof output === "string") throw new TypeError("Configuration helper fixture expected byte output");
  return Buffer.from(rewrite(windowsNative.decodeWindowsNativeReply(output)), "utf8");
}

it.each(["--pin", "--dacl"])("revalidates through an edited configuration helper %s reply", mode => {
  const path = resolve("configuration", "settings.json");
  const volumeSerial = "0x0000000000000001";
  const fileId = "0x00000000000000000000000000000001";
  const owner = "S-1-5-21-1-2-3-1001";
  const row = {
    exists: true, canonical: path, volumeSerial, fileId, volumeSerialNumber: volumeSerial, fileIndex: volumeSerial,
    changeTime: volumeSerial, attributes: 0, reparseTag: 0, directory: false, reparseTarget: null, ancestors: [],
    fileSystemName: "NTFS", currentUserSid: owner, elevated: false, identity: { volumeSerial, fileId },
    owner, protected: true, nullDacl: false, aces: [{ type: 0, flags: 0, mask: 1, sid: owner, account: "alice" }],
  };
  const native = vi.spyOn(windowsNative, "runWindowsNative").mockImplementation(operation => operation());
  const helper = vi.spyOn(pathKind, "withWindowsPathKindHelper").mockImplementation(launch => launch("ave-path-kind.exe"));
  const execute = vi.mocked(childProcess.execFileSync);
  const original = execute.getMockImplementation();
  if (original === undefined) throw new Error("Configuration helper fixture is missing");
  execute.mockImplementation((_file, args) => {
    expect(args).toEqual([mode, path]);
    return rewritePathFactsReply(Buffer.from(JSON.stringify([row])), json =>
      json.replace('"fileSystemName":"NTFS"', '"fileSystemName":"ReFS"').replace('"account":"alice"', '"account":"bob"'));
  });
  try {
    if (mode === "--pin") expect(pinWindowsPaths([path])).toMatchObject([{ fileSystemName: "ReFS" }]);
    else expect(readWindowsDacls([path])).toMatchObject([{ fileSystemName: "ReFS", dacl: { aces: [{ sid: owner, account: "bob" }] } }]);
    expect(execute).toHaveBeenCalledExactlyOnceWith("ave-path-kind.exe", [mode, path], expect.any(Object));
  } finally {
    execute.mockImplementation(original);
    helper.mockRestore();
    native.mockRestore();
  }
});

describe.runIf(process.platform === "win32")("configuration handle reads", () => {
  it("classifies home drift at the configuration write boundary before adding a project", async () => {
    const { home, path } = fixture();
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(home));
    const committedPath = join(home, "config", "settings.json");
    const before = readFileSync(committedPath);
    const project = join(dirname(home), "settings-project");
    mkdirSync(project);

    const add = addAllowedDirectoryPersist(project, path);
    weaken(home, "W");
    await expect(add).rejects.toMatchObject({ reason: "permissions" });
    expect(readFileSync(committedPath)).toEqual(before);
    expect(getAveHomePrivacyDiagnostic()).toMatchObject({ category: "extra-principals", failedPath: home });
  });

  it.each(["ReFS", null, undefined])("revalidates with P0 on every read for filesystem %s", (fileSystemName) => {
    const { path } = fixture();
    const execute = vi.mocked(childProcess.execFileSync).getMockImplementation()!;
    vi.mocked(childProcess.execFileSync).mockImplementation((...args) => {
      const result = Reflect.apply(execute, undefined, args);
      if (!Array.isArray(args[1]) || !["--pin", "--dacl"].includes(String(args[1][0]))) return result;
      return rewritePathFactsReply(result, json => {
        const rows = JSON.parse(json);
        for (const row of rows) for (const component of [row, ...row.ancestors]) {
          if (fileSystemName === undefined) delete component.fileSystemName;
          else component.fileSystemName = fileSystemName;
        }
        return JSON.stringify(rows);
      });
    });
    try {
      for (let index = 0; index < 3; index++) {
        vi.clearAllMocks();
        expect(readAveHomeConfigurationFile(path)).toBeDefined();
        expect(vi.mocked(childProcess.execFileSync).mock.calls.filter(([, args]) =>
          Array.isArray(args) && args[0] === "--dacl" && args.includes(dirname(resolve(path))))).toHaveLength(1);
      }
    } finally { vi.mocked(childProcess.execFileSync).mockImplementation(execute); }
  });

  it("keeps a legacy file deleted before its certified handle opens absent", () => {
    const home = paths();
    setFixtureOwner(dirname(home));
    vi.stubEnv("AVE_HOME", home);
    expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
    rmdirSync(join(home, "config"));
    const path = join(home, "settings.json");
    writeFileSync(path, "{}");
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
    fs.unlinkSync(path);
    expect(readAveHomeConfigurationFile(path)).toBeUndefined();
  });

  it.each(["home", "config"])("revalidates every read when the pinned %s ChangeTime is zero", (target) => {
    const { home, path } = fixture();
    const pinned = pinWindowsPaths([target === "home" ? home : join(home, "config")])[0]!;
    const execute = vi.mocked(childProcess.execFileSync).getMockImplementation()!;
    vi.mocked(childProcess.execFileSync).mockImplementation((...args) => {
      const result = Reflect.apply(execute, undefined, args);
      if (!Array.isArray(args[1]) || !["--pin", "--dacl"].includes(String(args[1][0]))) return result;
      return rewritePathFactsReply(result, json => {
        const rows = JSON.parse(json);
        for (const row of rows) {
          for (const component of [row, ...row.ancestors]) {
            if (component.volumeSerial === pinned.volumeSerial && component.fileId === pinned.fileId) component.changeTime = "0x0000000000000000";
          }
        }
        return JSON.stringify(rows);
      });
    });
    try {
      for (let index = 0; index < 2; index++) {
        vi.clearAllMocks();
        expect(readAveHomeConfigurationFile(path)).toBeDefined();
        expect(vi.mocked(childProcess.execFileSync).mock.calls.filter(([, args]) =>
          Array.isArray(args) && args[0] === "--dacl" && args.includes(dirname(resolve(path))))).toHaveLength(1);
      }
    } finally { vi.mocked(childProcess.execFileSync).mockImplementation(execute); }
  });

  it("refuses a recognized non-refused unprotected home for document and stored judge reads", () => {
    const home = paths();
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const path = join(home, "settings.json");
    const raw = '{"permissions":{"judge":{"model":"openai/reviewer"}}}';
    writeFileSync(path, raw);
    expect(isAveHomeConfigurationRefused(home)).toBe(false);
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(AveHomeConfigurationUntrustedError);
    expect(() => readJudgeStoredModels(path)).toThrowError(AveHomeConfigurationUntrustedError);
    expect(existsSync(join(home, "config"))).toBe(false);
  });

  it("surfaces an untrusted admitted boundary when reading stored judge models", () => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    weaken(join(home, "config"));
    expect(() => readJudgeStoredModels(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it("refuses an inherited deletion deny applied during cold verification", () => {
    const home = paths();
    mkdirSync(home);
    setFixtureOwner(dirname(home));
    const path = join(home, "settings.json");
    writeFileSync(path, "{}");
    const before = lstatSync(home, { bigint: true });
    const execute = vi.mocked(childProcess.execFileSync).getMockImplementation()!;
    const principal = "*S-1-1-0";
    let denyApplied = false;
    vi.mocked(childProcess.execFileSync).mockImplementation((...args) => {
      const result = Reflect.apply(execute, undefined, args);
      if (!denyApplied && Array.isArray(args[1]) && args[1][0] === "--dacl") {
        Reflect.apply(execute, undefined, [win32SystemBinary("icacls"),
          [dirname(home), "/deny", `${principal}:(OI)(CI)(DC)`, "/q"], { windowsHide: true, stdio: "pipe" }]);
        denyApplied = true;
      }
      return result;
    });
    try {
      let failure: unknown;
      try { readAveHomeConfigurationFile(path); } catch (error) { failure = error; }
      // This folder asserts no DACL, so its own ChangeTime is not the signal; the inherited deny lands on the file too, and the file's does.
      expect(failure).toMatchObject({
        name: "AveHomeConfigurationUntrustedError", reason: "Configuration identity changed before open",
      });
      const after = lstatSync(home, { bigint: true });
      expect(after.dev).toBe(before.dev);
      expect(after.ino).toBe(before.ino);
      expect(after.ctimeNs).toBeGreaterThan(before.ctimeNs);
      const acl = childProcess.execFileSync(win32SystemBinary("icacls"), [home], { windowsHide: true, encoding: "utf8" });
      expect(acl).toContain("(I)(OI)(CI)(DENY)(DC)");
    } finally {
      vi.mocked(childProcess.execFileSync).mockImplementation(execute);
      if (denyApplied) childProcess.execFileSync(win32SystemBinary("icacls"), [dirname(home), "/remove:d", principal, "/q"], { windowsHide: true, stdio: "pipe" });
    }
  });

  it("starts no child process during steady state reads", () => {
    const { path } = fixture();
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
    vi.clearAllMocks();
    for (let i = 0; i < 20; i++) expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
    expectNoChildProcesses();
  });

  it.each(["legacy", "uncommitted"])("starts no child process for warm %s configuration reads", (layout) => {
    const home = paths();
    setFixtureOwner(dirname(home));
    vi.stubEnv("AVE_HOME", home);
    expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
    if (layout === "legacy") rmdirSync(join(home, "config"));
    const path = join(home, "settings.json");
    writeFileSync(path, "{}");
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
    vi.clearAllMocks();
    for (let i = 0; i < 20; i++) expect(readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
    expectNoChildProcesses();
  });

  it("keeps independent certificates warm when configuration files alternate", () => {
    const { home, path } = fixture();
    writeFileSync(join(home, "config", "policy.json"), "{}");
    writeFileSync(join(home, "config", "ave-secrets.json"), "{}");
    const files = [path, join(home, "policy.json"), join(home, "ave-secrets.json")];
    for (const file of files) expect(readAveHomeConfigurationFile(file)).toBeDefined();
    vi.clearAllMocks();
    for (let i = 0; i < 20; i++) for (const file of files) expect(readAveHomeConfigurationFile(file)).toBeDefined();
    expectNoChildProcesses();
  });

  it.each(["config", "home"])("invalidates a warm boundary after an in place %s DACL weakening", (target) => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    vi.clearAllMocks();
    readAveHomeConfigurationFile(path);
    expectOnlyNativePins();
    expectNoChildProcesses();
    weaken(target === "home" ? home : join(home, "config"));
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it.each(["acl", "rename", "rewrite"])("revalidates a warm file after an in place %s change", (mutation) => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    const target = join(home, "config", "settings.json");
    if (mutation === "acl") childProcess.execFileSync(win32SystemBinary("icacls"), [target, "/grant", "*S-1-1-0:(R)", "/q"], { windowsHide: true, stdio: "pipe" });
    else if (mutation === "rename") {
      const replacement = join(home, "config", "replacement.json");
      writeFileSync(replacement, '{"permissions":{}}');
      renameSync(target, `${target}.old`);
      renameSync(replacement, target);
    } else writeFileSync(target, '{"permissions":{}}');
    vi.clearAllMocks();
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
    expect(vi.mocked(childProcess.execFileSync).mock.calls.some(([, args]) => args?.[0] === "--dacl")).toBe(true);
    vi.clearAllMocks();
    readAveHomeConfigurationFile(path);
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
  });

  it.each(["directory", "file"])("revalidates natively after a warm %s handle stat error", (kind) => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    const inode = lstatSync(join(home, "config", "settings.json"), { bigint: true }).ino;
    vi.clearAllMocks();
    const stat = vi.mocked(fs.fstatSync);
    const execute = stat.getMockImplementation()!;
    let failed = false;
    stat.mockImplementation((...args) => {
      const result = Reflect.apply(execute, undefined, args);
      if (!failed && (kind === "directory" ? result.isDirectory() : BigInt(result.ino) === inode)) {
        failed = true;
        throw new Error("Fixture stat failed");
      }
      return result;
    });
    try {
      expect(readAveHomeConfigurationFile(path)).toBeDefined();
      expect(failed).toBe(true);
      expect(vi.mocked(childProcess.execFileSync).mock.calls.some(([, args]) => args?.[0] === "--dacl")).toBe(true);
    } finally { stat.mockImplementation(execute); }
  });

  it.each(["migrated", "legacy"].flatMap(layout => [1, 2].flatMap(check =>
    ["throw", "mismatch"].map(failure => ({ layout, check, failure })))))
  ("refuses a certified $layout file that disappears at warm fstat $check with $failure", ({ layout, check, failure }) => {
    const home = paths();
    setFixtureOwner(dirname(home));
    vi.stubEnv("AVE_HOME", home);
    expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
    const path = join(home, "settings.json");
    writeFileSync(path, "{}");
    if (layout === "migrated") {
      migrateAveHomeConfiguration(home);
      writeFileSync(join(home, "config", "settings.json"), "{}");
    } else rmdirSync(join(home, "config"));
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
    const file = layout === "migrated" ? join(home, "config", "settings.json") : path;
    const inode = lstatSync(file, { bigint: true }).ino;
    const stat = vi.mocked(fs.fstatSync);
    const execute = stat.getMockImplementation()!;
    // Both the initial certificate check and the subsequent read must retain the observation.
    let matched = 0, moved = false;
    stat.mockImplementation((...args) => {
      const result = Reflect.apply(execute, undefined, args);
      if (!moved && BigInt(result.ino) === inode && ++matched === check) {
        moved = true;
        renameSync(file, `${file}.gone`);
        if (failure === "throw") throw new Error("Fixture file vanished");
        return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { ino: inode + 1n });
      }
      return result;
    });
    try {
      expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
      expect(moved).toBe(true);
    } finally { stat.mockImplementation(execute); }
  });

  it.each(["junction", "directory"])("refuses an intermediate ancestor substituted with a %s", (kind) => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    const ancestor = dirname(home), moved = `${ancestor}-moved`;
    renameSync(ancestor, moved);
    if (kind === "junction") symlinkSync(moved, ancestor, "junction");
    else {
      mkdirSync(ancestor);
      renameSync(join(moved, ".ave"), home);
    }
    try {
      expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
    } finally {
      if (kind === "directory") renameSync(home, join(moved, ".ave"));
      rmdirSync(ancestor);
      renameSync(moved, ancestor);
    }
  });

  it("keeps cold verification and unrelated ancestor entry changes warm", () => {
    const { home, path } = fixture();
    expect(readAveHomeConfigurationFile(path)).toBeDefined();
    writeFileSync(join(dirname(home), "unrelated.log"), "entry");
    vi.clearAllMocks();
    expect(readAveHomeConfigurationFile(path)).toBeDefined();
    expectOnlyNativePins();
    expectNoChildProcesses();
  });

  it("keeps reads immediately after owner settings writes warm and measures the sequence", async () => {
    const bootStart = performance.now();
    const { path } = fixture();
    const bootMs = performance.now() - bootStart;
    vi.clearAllMocks();
    const coldStart = performance.now();
    readAveHomeConfigurationFile(path);
    const coldMs = performance.now() - coldStart;
    const coldSpawns = vi.mocked(childProcess.execFileSync).mock.calls.length;
    vi.clearAllMocks();
    for (let i = 0; i < 20; i++) readAveHomeConfigurationFile(path);
    expectOnlyNativePins();
    expectNoChildProcesses();
    for (let i = 0; i < 3; i++) {
      await writePermissionSettings({ additionalDirectories: [] }, path);
      readAveHomeConfigurationFile(path);
    }
    const samples = Array.from({ length: 20 }, () => {
      const start = performance.now(); readAveHomeConfigurationFile(path); return performance.now() - start;
    }).sort((a, b) => a - b);
    console.log(JSON.stringify({ bootMs, coldMs, coldSpawns, ownerWrites: 3, warmReads: 43,
      warmSpawns: vi.mocked(childProcess.execFileSync).mock.calls.length, warmMedianMs: (samples[9]! + samples[10]!) / 2 }));
    expectOnlyNativePins();
  });

  it.each(["config", "home"])("refuses foreign %s DACL weakening immediately after an owner write", async (target) => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    await writePermissionSettings({ additionalDirectories: [] }, path);
    weaken(target === "home" ? home : join(home, "config"));
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it("never rekeys a foreign DACL change across an awaited owner callback", async () => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    await expect(withAveHomeConfigurationWrite(path, async (target) => {
      await Promise.resolve();
      weaken(join(home, "config"));
      writeUtf8FileAtomicSync(target, "{}");
    })).rejects.toMatchObject({ name: "AveHomeConfigurationUntrustedError" });
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it("verifies configuration reads and owner writes under a sandbox account's deny entries", async () => {
    // A sandbox stamps (D;OICI;FILE_DELETE_CHILD) for its sandbox account on the home root and (D;OICI;<write>) on config/ at init,
    // after the boot has certified configuration reads. Guests stands in for a confined principal.
    const { home, path } = fixture();
    writeFileSync(join(home, "config", "policy.json"), "{}");
    const policy = join(home, "policy.json");
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
    expect(readAveHomeConfigurationFile(policy)?.toString()).toBe("{}");
    childProcess.execFileSync(win32SystemBinary("icacls"), [home, "/deny", "*S-1-5-32-546:(OI)(CI)(DC)", "/q"], { windowsHide: true, stdio: "pipe" });
    childProcess.execFileSync(win32SystemBinary("icacls"), [join(home, "config"), "/deny", "*S-1-5-32-546:(OI)(CI)(WD,AD,WEA,WA,DE,DC)", "/q"], { windowsHide: true, stdio: "pipe" });
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
    await withAveHomeConfigurationWrite(policy, async (target) => { writeUtf8FileAtomicSync(target, '{"saved":true}'); });
    expect(readAveHomeConfigurationFile(policy)?.toString()).toBe('{"saved":true}');
    // A deny never hides a foreign allow: weakening the stamped root is still refused.
    weaken(home);
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it("re-verifies a certificate staled by a new home entry instead of refusing the next owner write (first boot)", async () => {
    // A first boot certifies a configuration read, then creates sibling folders in the home root (logs/, plugins/, ...), which
    // moves the root's ChangeTime. The next owner write into config/ must re-verify that stale certificate, not refuse it.
    const { home } = fixture();
    writeFileSync(join(home, "config", "policy.json"), "{}");
    const policy = join(home, "policy.json");
    expect(readAveHomeConfigurationFile(policy)?.toString()).toBe("{}");
    const before = pinWindowsPaths([home])[0]!;
    mkdirSync(join(home, "first-boot-sibling"));
    const after = pinWindowsPaths([home])[0]!;
    expect(windowsObjectKey(after)).toBe(windowsObjectKey(before));
    expect(after.changeTime).not.toBe(before.changeTime);
    await withAveHomeConfigurationWrite(policy, async (target) => { writeUtf8FileAtomicSync(target, '{"saved":true}'); });
    expect(readAveHomeConfigurationFile(policy)?.toString()).toBe('{"saved":true}');
  });

  it("still refuses an owner write when the root behind a stale certificate was weakened", async () => {
    const { home } = fixture();
    writeFileSync(join(home, "config", "policy.json"), "{}");
    const policy = join(home, "policy.json");
    readAveHomeConfigurationFile(policy);
    await expect(withAveHomeConfigurationWrite(join(home, "settings.json"), async (target) => {
      await Promise.resolve();
      weaken(home);
      writeUtf8FileAtomicSync(target, "{}");
    })).rejects.toMatchObject({ name: "AveHomeConfigurationUntrustedError" });
  });

  it("invalidates a cached certificate when pinned ChangeTime changes with the DACL", () => {
    const { home, path } = fixture();
    const directory = join(home, "config");
    readAveHomeConfigurationFile(path);
    const before = pinWindowsPaths([directory])[0]!;
    expect(lstatSync(directory, { bigint: true }).ctimeNs).toBe((BigInt(before.changeTime!) - 116444736000000000n) * 100n);
    weaken(directory);
    const after = pinWindowsPaths([directory])[0]!;
    expect(windowsObjectKey(after)).toBe(windowsObjectKey(before));
    expect(BigInt(after.changeTime!)).toBeGreaterThan(BigInt(before.changeTime!));
    expect(lstatSync(directory, { bigint: true }).ctimeNs).toBe((BigInt(after.changeTime!) - 116444736000000000n) * 100n);
    vi.clearAllMocks();
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(AveHomeConfigurationUntrustedError);
    expect(vi.mocked(childProcess.execFileSync).mock.calls.filter(([, args]) =>
      Array.isArray(args) && args[0] === "--dacl" && args.includes(home))).toHaveLength(1);
  });

  /** Runs `action` just before the `nth` native pin after cold verification's DACL walk: the first pin is the post-verification
   * boundary check, the second the post-read one. */
  function beforePin(nth: number, action: () => void): () => void {
    const execute = vi.mocked(childProcess.execFileSync).getMockImplementation()!;
    let walked = false, pins = 0;
    vi.mocked(childProcess.execFileSync).mockImplementation((...args) => {
      const mode = Array.isArray(args[1]) ? String(args[1][0]) : "";
      if (mode === "--dacl") walked = true;
      if (mode === "--pin" && walked && ++pins === nth) action();
      return Reflect.apply(execute, undefined, args);
    });
    return () => vi.mocked(childProcess.execFileSync).mockImplementation(execute);
  }

  function userDataFolder(): { folder: string; path: string } {
    const folder = paths();
    mkdirSync(folder);
    setFixtureOwner(dirname(folder));
    const path = join(folder, "ave-secrets.json");
    writeFileSync(path, '{"secret":"fixture"}');
    return { folder, path };
  }

  it.each([1, 2])("reads a userData file while a sibling is created at boundary check %i", (nth) => {
    // Chromium creates entries in userData while boot reads ave-secrets.json; that folder asserts no DACL, so only its object counts.
    const { folder, path } = userDataFolder();
    const restore = beforePin(nth, () => writeFileSync(join(folder, `Local State ${nth}`), "{}"));
    try { expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"secret":"fixture"}'); } finally { restore(); }
    vi.clearAllMocks();
    writeFileSync(join(folder, "Preferences"), "{}");
    expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"secret":"fixture"}');
    expectNoChildProcesses();
  });

  it.each([1, 2])("re-captures the home DACL once when a sibling moves its ChangeTime at boundary check %i", (nth) => {
    const { home, path } = fixture();
    const restore = beforePin(nth, () => mkdirSync(join(home, `sibling-${nth}`)));
    try {
      vi.clearAllMocks();
      expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
      expect(vi.mocked(childProcess.execFileSync).mock.calls.filter(([, args]) => Array.isArray(args) && args[0] === "--dacl")).toHaveLength(2);
    } finally { restore(); }
  });

  it("accepts a re-captured home DACL whose account names alone resolve differently", () => {
    // Only SIDs certify a DACL: a SID-to-name lookup that changes between captures must not fail the read.
    const { home, path } = fixture();
    const restore = beforePin(1, () => mkdirSync(join(home, "sibling")));
    const execute = vi.mocked(childProcess.execFileSync).getMockImplementation()!;
    let walks = 0;
    vi.mocked(childProcess.execFileSync).mockImplementation((...args) => {
      const output = Reflect.apply(execute, undefined, args);
      if (!Array.isArray(args[1]) || args[1][0] !== "--dacl" || ++walks !== 2) return output;
      return rewritePathFactsReply(output, json => {
        expect(json).toContain('"account":"');
        return json.replaceAll('"account":"', '"account":"RENAMED-');
      });
    });
    try {
      vi.clearAllMocks();
      expect(readAveHomeConfigurationFile(path)?.toString()).toBe('{"permissions":{}}');
      expect(walks).toBe(2);
    } finally { vi.mocked(childProcess.execFileSync).mockImplementation(execute); restore(); }
  });

  it("refuses a config/ DACL weakened during cold verification", () => {
    const { home, path } = fixture();
    const directory = join(home, "config");
    const restore = beforePin(1, () => childProcess.execFileSync(win32SystemBinary("icacls"), [directory, "/grant", "*S-1-1-0:W", "/q"],
      { windowsHide: true, stdio: "pipe" }));
    try {
      expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({
        name: "AveHomeConfigurationUntrustedError", reason: "Configuration boundary changed during verification",
      }));
    } finally { restore(); }
  });

  it.each(["replaced", "junction"])("refuses a userData folder %s during cold verification", (swap) => {
    const { folder, path } = userDataFolder();
    const moved = `${folder}-moved`;
    const restore = beforePin(1, () => {
      renameSync(folder, moved);
      if (swap === "junction") symlinkSync(moved, folder, "junction");
      else { mkdirSync(folder); writeFileSync(path, '{"secret":"fixture"}'); }
    });
    try {
      expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
    } finally {
      restore();
      if (lstatSync(folder).isSymbolicLink()) fs.unlinkSync(folder);
    }
  });

  it("refuses a file replaced by a junction between reads", () => {
    const { home, path } = fixture();
    readAveHomeConfigurationFile(path);
    const target = join(dirname(home), "replacement");
    mkdirSync(target);
    const file = join(home, "config", "settings.json");
    renameSync(file, join(home, "config", "original.json"));
    symlinkSync(target, file, "junction");
    expect(() => readAveHomeConfigurationFile(path)).toThrowError(expect.objectContaining({ name: "AveHomeConfigurationUntrustedError" }));
  });

  it("reports cold and median warm fixture read latency", () => {
    const { path } = fixture();
    const coldStart = performance.now();
    readAveHomeConfigurationFile(path);
    const cold = performance.now() - coldStart;
    const samples = Array.from({ length: 20 }, () => {
      const start = performance.now(); readAveHomeConfigurationFile(path); return performance.now() - start;
    }).sort((a, b) => a - b);
    process.stdout.write(`configuration read latency ms: cold=${cold.toFixed(3)} warm-median-20=${((samples[9]! + samples[10]!) / 2).toFixed(3)}\n`);
  });

  it("reports cold and warm medians over twenty fixture reads", () => {
    const cold: number[] = [], warm: number[] = [];
    for (let index = 0; index < 20; index++) {
      const { path } = fixture();
      const start = performance.now();
      readAveHomeConfigurationFile(path);
      cold.push(performance.now() - start);
      const warmed = performance.now();
      readAveHomeConfigurationFile(path);
      warm.push(performance.now() - warmed);
    }
    const median = (samples: number[]) => {
      samples.sort((a, b) => a - b);
      return (samples[9]! + samples[10]!) / 2;
    };
    process.stdout.write(`${JSON.stringify({ coldMedian20Ms: median(cold), warmMedian20Ms: median(warm), cold, warm })}\n`);
  }, 120_000);
});
