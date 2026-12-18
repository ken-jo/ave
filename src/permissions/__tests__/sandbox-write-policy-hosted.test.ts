const driveFixture = vi.hoisted(() => ({
  enabled: false, backing: "", nativeHost: process.platform,
  caseFile: undefined as { host: string; native: string } | undefined,
  toHost: (path: string): string => path,
  toNative: (path: string): string => path,
}));

vi.mock("node:path", async original => {
  const actual = await original<typeof import("node:path")>();
  const paths = Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === "function"
    ? (...args: unknown[]) => Reflect.apply(driveFixture.enabled ? actual.win32[key as keyof typeof actual.win32] as (...args: unknown[]) => unknown : value, undefined, args)
    : value]));
  Object.defineProperty(paths, "sep", { get: () => driveFixture.enabled ? "\\" : actual.sep });
  Object.defineProperty(paths, "default", { value: paths });
  return paths;
});

vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  const paths = await vi.importActual<typeof import("node:path")>("node:path");
  const existingCase = (path: string): string => {
    if (path !== driveFixture.backing && !path.startsWith(driveFixture.backing + paths.sep)) return path;
    let parent = driveFixture.backing;
    for (const component of paths.relative(driveFixture.backing, path).split(paths.sep).filter(Boolean)) {
      let names: string[];
      try { names = actual.readdirSync(parent); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
      const stored = names.find(name => name === component) ?? names.find(name => name.toLowerCase() === component.toLowerCase());
      parent = paths.join(parent, stored ?? component);
    }
    return parent;
  };
  const toHost = (path: unknown): unknown => {
    if (!driveFixture.enabled || driveFixture.nativeHost === "win32" || typeof path !== "string") return path;
    if (path === driveFixture.caseFile?.native) return driveFixture.caseFile.host;
    if (/^[Dd]:[\\/]/u.test(path)) return existingCase(paths.join(driveFixture.backing, ...path.slice(3).split(/[\\/]/u)));
    if (/^[A-Za-z]:[\\/]/u.test(path)) {
      const drive = path[0];
      if (drive === undefined) throw new Error("Native fixture drive is missing");
      return existingCase(paths.join(driveFixture.backing, "other-drives", drive.toUpperCase(), ...path.slice(3).split(/[\\/]/u)));
    }
    if (/^[\\/]/u.test(path)) return existingCase(paths.join(driveFixture.backing, ...path.slice(1).split(/[\\/]/u)));
    return path;
  };
  const toNative = (path: string): string => {
    if (path === driveFixture.caseFile?.host) return driveFixture.caseFile.native;
    const otherDrive = paths.join(driveFixture.backing, "other-drives") + paths.sep;
    if (path.startsWith(otherDrive)) return paths.win32.join(`${path[otherDrive.length]}:\\`, path.slice(otherDrive.length + 2));
    return path.startsWith(driveFixture.backing) ? paths.win32.join("D:\\", paths.relative(driveFixture.backing, path)) : path;
  };
  driveFixture.toHost = path => toHost(path) as string;
  driveFixture.toNative = toNative;
  const wrap = (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => Reflect.apply(fn, undefined, [toHost(args[0]), ...args.slice(1)]);
  const realpath = (fn: (...args: unknown[]) => string) => (...args: unknown[]) => {
    const value = Reflect.apply(fn, undefined, [toHost(args[0]), ...args.slice(1)]);
    return driveFixture.enabled && driveFixture.nativeHost !== "win32" ? toNative(value) : value;
  };
  const realpathSync = Object.assign(realpath(actual.realpathSync as (...args: unknown[]) => string), {
    native: realpath(actual.realpathSync.native as (...args: unknown[]) => string),
  });
  const methods = ["lstatSync", "statSync", "openSync", "opendirSync", "readFileSync", "readdirSync", "mkdirSync", "writeFileSync"] as const;
  return { ...actual, ...Object.fromEntries(methods.map(key => [key, wrap(actual[key] as (...args: unknown[]) => unknown)])), realpathSync,
    symlinkSync: (target: string, path: string, type?: "dir" | "file" | "junction") => actual.symlinkSync(toHost(target) as string, toHost(path) as string, type),
    readlinkSync: (path: string) => {
      const target = actual.readlinkSync(toHost(path) as string);
      return driveFixture.enabled && driveFixture.nativeHost !== "win32" ? toNative(target) : target;
    },
  };
});

vi.mock("../windows-stamp-targets.js", async original => {
  const actual = await original<typeof import("../windows-stamp-targets.js")>();
  // The drive fixture answers every pin through its native drive, so the shipped pinner admits each grant as Windows does.
  return (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedStampTargets(actual, () => driveFixture.enabled);
});
// The isolation guard resolves with the host's own path and fs, where a drive spelling is a relative name under the checkout. On a
// POSIX host it checks the backing file each drive spelling names, as a Windows host checks the drive path itself.
vi.mock("../../shared/ave-home-test-guard.js", async original => {
  const actual = await original<typeof import("../../shared/ave-home-test-guard.js")>();
  return { ...actual, checkSandboxStampTargets: (paths: readonly string[]) => actual.checkSandboxStampTargets(
    driveFixture.enabled ? paths.map(path => (/^[A-Za-z]:[\\/]/u.test(path) ? driveFixture.toHost(path) : path)) : paths) };
});
// A POSIX host spells the run directory without a drive, so the simulated win32 floor row is put on the simulated drive.
vi.mock("../mxc-runtime-root.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedRuntimeRoot(await original(), driveFixture.nativeHost));
vi.mock("../../shared/windows-configuration-handles.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original(), driveFixture.nativeHost));
vi.mock("../../shared/windows-path-facts.js", async original => {
  const facts = await (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original(), driveFixture.nativeHost);
  return { ...facts, pinWindowsPaths: (paths: readonly string[]) => {
    if (!driveFixture.enabled || process.platform !== "win32") return facts.pinWindowsPaths(paths);
    const native = <T extends { canonical: string | null }>(row: T): T =>
      ({ ...row, canonical: row.canonical === null ? null : driveFixture.toNative(row.canonical) });
    // A native row lists its ancestors from its own volume root, never the host directories above the backing drive.
    return facts.pinWindowsPaths(paths.map(driveFixture.toHost)).map((row, index) => {
      const depth = (paths[index] ?? "").slice(3).split(/[\\/]+/u).filter(Boolean).length;
      return { ...native(row), ancestors: depth === 0 ? [] : row.ancestors.slice(-depth).map(native) };
    });
  } };
});

vi.mock("../../shared/policy-home.js", async original => {
  const actual = await original<typeof import("../../shared/policy-home.js")>();
  const os = await import("node:os");
  return { ...actual, policyHomeAnchors: () => [os.homedir()] };
});

vi.mock("node:os", async original => ({ ...(await original<typeof import("node:os")>()) }));

vi.mock("../sandbox-path-spelling.js", async original => {
  const actual = await original<typeof import("../sandbox-path-spelling.js")>();
  const paths = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual, normalizePathForSandbox: (path: string, ...args: unknown[]) => driveFixture.enabled && /^[A-Za-z]:[\\/]/u.test(path)
    ? paths.win32.normalize(path) : Reflect.apply(actual.normalizePathForSandbox, undefined, [path, ...args]) };
});

import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join, resolve, win32 } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildWindowsCodeSandboxHolderRequest } from "../../main/browser/browser-code-sandbox-process.js";
import { CODE_SANDBOX_CHILD_FILE } from "../../main/browser/browser-code-sandbox-protocol.js";
import type { FilesystemPathEntry } from "../sandbox-config-types.js";
import { expandWindowsFsPaths, rankWindowsFsAccess } from "../windows-fs-policy.js";
import { configureHostResources } from "../../main/host-resources.js";
import { gitFixtureEnv } from "../../__tests__/support/git-fixture-env.mjs";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { localFs } from "../../shared/local-path-io.js";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { rankMxcFilesystem } from "../mxc-windows.js";
import { admitMxcExtensionFilesystem, buildSandboxConfig, getDefaultSensitiveWriteDenyPaths, initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { resetWatchedRows } from "../windows-watched-rows.js";

const hostPlatform = process.platform;
const hostExecPath = process.execPath;
const hostResourcePath = resolve("resources");

// Host resources and the runtime executable are a native checkout of the simulated platform. Under the drive fixture a POSIX spelling
// in a policy built with win32 paths is a rootless native row the policy re-roots under the mocked cwd, a row no real policy carries.
// A case whose rows all take win32 paths puts the resources on the drive for every case platform.
function useNativeCheckout(platform: NodeJS.Platform, resourcesOnDrive = platform === "win32"): void {
  const onDrive = hostPlatform !== "win32";
  configureHostResources({ resourcePath: onDrive && resourcesOnDrive ? String.raw`C:\ave\resources` : hostResourcePath, isPackaged: false });
  if (onDrive && platform === "win32") Object.defineProperty(process, "execPath", { value: String.raw`C:\ave\Ave.exe`, configurable: true });
}

describe("hosted write policy spellings", () => {
  afterEach(async () => {
    await resetOsSandbox();
    resetWatchedRows();
    driveFixture.enabled = false;
    driveFixture.caseFile = undefined;
    setProcessPlatform(hostPlatform);
    Object.defineProperty(process, "execPath", { value: hostExecPath, configurable: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (driveFixture.backing) rmSync(driveFixture.backing, { recursive: true, force: true });
    driveFixture.backing = "";
  });

  it("walks the browser holder install and staging under an unanchored read deny and refuses a System32-sized grant", async () => {
    // The fixture models native enumeration of the archive as a single physical file.
    const noAsar = process.noAsar;
    process.noAsar = true;
    onTestFinished(() => { process.noAsar = noAsar; });
    driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "browser-holder-walk-")));
    if (hostPlatform !== "win32") mkdirSync(join(driveFixture.backing, "other-drives", "C"), { recursive: true });
    const install = join(driveFixture.backing, "Programs", "Ave");
    const resources = join(install, "resources");
    const archive = join(resources, "app.asar");
    const unpacked = join(resources, "app.asar.unpacked");
    const locales = join(install, "locales");
    const staging = join(driveFixture.backing, "holder", "staging");
    const home = join(staging, "home");
    const temp = join(staging, "temp");
    const system = join(driveFixture.backing, "Windows", "System32");
    const bootstrap = join(driveFixture.backing, "holder", "ave-job.exe");
    const profileDir = join(driveFixture.backing, "profile");
    for (const directory of [unpacked, locales, home, temp, system, profileDir]) mkdirSync(directory, { recursive: true });
    const command = join(install, "Ave.exe");
    const denied = join(unpacked, "fixture.pem");
    for (const path of [command, archive, bootstrap, denied, join(install, "runtime.dll"), join(system, "kernel.dll")]) writeFileSync(path, "");
    for (let index = 0; index < 40; index += 1) writeFileSync(join(locales, `locale-${index}.pak`), "");
    for (let index = 0; index < 384; index += 1) writeFileSync(join(unpacked, `resource-${index}.js`), "");

    const request = buildWindowsCodeSandboxHolderRequest(command, join(archive, "dist", "src", "main", CODE_SANDBOX_CHILD_FILE), archive);
    driveFixture.enabled = hostPlatform !== "win32";
    useNativeCheckout("win32");
    setProcessPlatform("win32");
    const native = (path: string) => driveFixture.enabled ? driveFixture.toNative(path) : path;
    const profile = native(profileDir);
    vi.spyOn(os, "homedir").mockReturnValue(profile);
    vi.stubEnv("USERPROFILE", profile);
    for (const [name, value] of Object.entries(gitFixtureEnv(profile, {}))) vi.stubEnv(name, value);
    vi.stubEnv("AVE_HOME", win32.join(profile, ".ave"));
    vi.stubEnv("LOCALAPPDATA", win32.join(profile, "AppData", "Local"));
    vi.stubEnv("ProgramData", win32.join(profile, "machine"));
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", win32.join(profile, "sandbox-cache"));
    const deny = "*.pem";
    await initializeOsSandbox({ denyRead: [deny], windows: { externalConfinement: true } });

    const lstat = localFs.lstat;
    vi.spyOn(localFs, "lstat").mockImplementation(verdict => {
      const stat = lstat(verdict);
      if (stat !== undefined && verdict.path === native(archive)) {
        // Archive-aware lookups present the file as a directory; native admission still pins the file.
        vi.spyOn(stat, "isDirectory").mockReturnValue(true);
        vi.spyOn(stat, "isFile").mockReturnValue(false);
      }
      return stat;
    });
    const open = localFs.opendir;
    let entriesRead = 0;
    const lister = vi.spyOn(localFs, "opendir").mockImplementation(verdict => {
      const opened = open(verdict);
      const read = opened.readSync.bind(opened);
      const systemEntry = verdict.path === native(system) ? read() : null;
      let systemIndex = 0;
      vi.spyOn(opened, "readSync").mockImplementation(() => {
        const entry = systemEntry === null ? read() : systemIndex < 20_001
          ? Object.assign(Object.create(systemEntry), { name: `system-${systemIndex++}.dll` }) as typeof systemEntry : null;
        if (entry !== null) entriesRead += 1;
        return entry;
      });
      return opened;
    });
    const rank = (extraReadRoots: readonly string[]) => rankMxcFilesystem(admitMxcExtensionFilesystem({
      allowRead: [...request.allowRead.map(native), native(bootstrap), ...extraReadRoots],
      allowWrite: [...request.allowWrite, native(staging)],
    }, { readRoots: [...request.ownedReadRoots.map(native), native(bootstrap), ...extraReadRoots],
      writeRoots: [native(staging)], hostStorageRoots: [] }, native(staging)).model);

    const grants = rank([]);
    expect(grants.readonly).toEqual(expect.arrayContaining([install, archive, bootstrap].map(native)));
    expect(grants.denied).toContain(native(denied));
    expect(lister.mock.calls.map(([verdict]) => verdict.path).sort()).toEqual(
      [install, resources, unpacked, locales, staging, home, temp].map(native).sort(),
    );
    expect(entriesRead).toBe(433);

    lister.mockClear();
    expect(() => rank([native(system)])).toThrow(`Windows sandbox policy cannot hold pattern deny: ${deny} (more than 20000 entries to check under ${native(system)})`);
    expect(lister.mock.calls.some(([verdict]) => verdict.path === native(system))).toBe(true);
  });

  it.skipIf(hostPlatform === "win32")("walks a case-distinct directory beside an admitted file grant", () => {
    const root = realpathSync(mkdtempSync(join(os.tmpdir(), "case-distinct-grant-")));
    driveFixture.backing = root;
    const parent = join(root, "project");
    const sibling = join(parent, "payload");
    const file = join(parent, "backing-file");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(file, "");
    writeFileSync(join(sibling, "fixture.pem"), "");
    const nativeSibling = driveFixture.toNative(sibling);
    const nativeFile = win32.join(win32.dirname(nativeSibling), "PAYLOAD");
    // Model distinct objects even on a case-insensitive host filesystem.
    driveFixture.caseFile = { host: file, native: nativeFile };
    driveFixture.enabled = true;
    useNativeCheckout("win32");
    setProcessPlatform("win32");

    const lister = vi.spyOn(localFs, "opendir");
    const grants = rankMxcFilesystem(shellPolicyModel({
      allowRead: [nativeFile, driveFixture.toNative(parent)], allowWrite: [], denyRead: ["*.pem"], denyWrite: [], protectedFloor: [],
    }));

    expect(grants.readonly).toContain(nativeFile);
    expect(lister.mock.calls.map(([verdict]) => verdict.path)).toContain(nativeSibling);
    expect(grants.denied).toContain(win32.join(nativeSibling, "fixture.pem"));
  });

  it.each(["darwin", "linux"] as const)("keeps native drive paths absolute while composing %s policy", async platform => {
    driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "wp-drive-")));
    driveFixture.enabled = hostPlatform !== "win32";
    setProcessPlatform(platform);
    const driveRoot = hostPlatform === "win32" ? driveFixture.backing : "D:\\";
    const nativePath = join(driveRoot, "fixture", "settings.json");
    const { normalizePathForSandbox } = await vi.importActual<typeof import("../sandbox-path-spelling.js")>("../sandbox-path-spelling.js");
    expect(normalizePathForSandbox(nativePath, { literal: true })).toBe(nativePath);
  });

  it.each(["darwin", "win32"] as const)("keeps the browser staging write deny in the %s backend spelling", platform => {
    driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "wp-staging-")));
    if (hostPlatform !== "win32") mkdirSync(join(driveFixture.backing, "other-drives", "C"), { recursive: true });
    driveFixture.enabled = hostPlatform !== "win32";
    useNativeCheckout(platform);
    setProcessPlatform(platform);
    const home = hostPlatform === "win32" ? driveFixture.backing : "D:\\hosted-profile";
    mkdirSync(home, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.spyOn(process, "cwd").mockReturnValue(home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("AVE_HOME", join(home, ".ave"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_SYSTEM", join(home, "etc", "gitconfig"));
    const staging = join(home, ".ave", "browser-downloads");
    const file = join(staging, "staged-file");
    mkdirSync(staging, { recursive: true });
    writeFileSync(file, "fixture");
    const config = buildSandboxConfig({ allowRead: [staging, file], allowWrite: [staging] });
    const paths = (entries: readonly FilesystemPathEntry[]) =>
      entries.map(entry => (typeof entry === "string" ? entry : entry.path).replace(/[\\/]+$/u, ""));
    const allows = paths(config?.filesystem?.allowRead ?? []);
    expect(allows).not.toContain(staging);
    expect(allows).not.toContain(file);
    const stagingDeny = platform === "darwin" ? staging.replaceAll("\\", "/") : staging;
    expect(paths(config?.filesystem?.denyWrite ?? [])).toContain(stagingDeny);
  });

  it.each([
    { platform: "darwin", prefix: "hosted" },
    { platform: "darwin", prefix: "native-temp" },
  ] as const)("keeps long native drive roots within the $platform policy budget under $prefix without reopening the floor", ({ platform, prefix }) => {
    driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "wp-")));
    if (hostPlatform !== "win32") mkdirSync(join(driveFixture.backing, "other-drives", "C"), { recursive: true });
    driveFixture.enabled = hostPlatform !== "win32";
    useNativeCheckout(platform, true);
    setProcessPlatform(platform);
    const tempSegments = prefix === "native-temp" ? [".ave-test-tmp"] : ["a", "_temp"];
    const rootPrefix = hostPlatform === "win32"
      ? join(driveFixture.backing, ...tempSegments, "hosted-checkout-")
      : win32.join("D:\\", ...tempSegments, `native-hosted-runner-${"x".repeat(76)}`, "hosted-checkout-");
    const rootBytes = prefix === "native-temp" ? 179 : 173;
    const paddingBytes = rootBytes - Buffer.byteLength(rootPrefix);
    expect(paddingBytes, `Native fixture prefix exceeds ${rootBytes} bytes: ${rootPrefix}`).toBeGreaterThanOrEqual(0);
    const root = rootPrefix + "x".repeat(paddingBytes);
    expect(Buffer.byteLength(root)).toBe(rootBytes);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("AVE_HOME", join(root, ".ave"));
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "xdg"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_SYSTEM", join(root, "etc", "gitconfig"));
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const xdgRoot = join(root, "xdg", "Ave", "Partitions");
    const protectedRoots = [...[".ave/secrets/work", ".ave/audit", ".ave/routine/work", ".ssh/work"]
      .map(path => join(root, ...path.split("/"))), xdgRoot];
    const literalRoot = join(root, "literal[1]", "temp-directory");
    const deniedParent = join(root, "policy-protected");
    const interveningGrant = join(deniedParent, "workspace");
    const deniedChild = join(interveningGrant, "control");
    const workRoot = join(root, "work");
    const ordinaryRoots = [workRoot, ...[".ave/plugins/p/data", ".ave/mcp/s/sandbox", "temp/owned"]
      .map(path => join(root, ...path.split("/"))), literalRoot, interveningGrant];
    for (const path of [...protectedRoots, ...ordinaryRoots]) mkdirSync(path, { recursive: true });
    mkdirSync(join(root, "pattern-files", "key"), { recursive: true });
    const linkedControl = join(root, ".config", "linked-control");
    const externalControl = join(root, "external-control");
    mkdirSync(join(root, ".config"), { recursive: true });
    mkdirSync(externalControl);
    symlinkSync(externalControl, linkedControl, hostPlatform === "win32" ? "junction" : "dir");
    const protectedDenies = getDefaultSensitiveWriteDenyPaths();
    // A deny pattern is denied on its static base, so this one sits below the home that holds the grants.
    const nonCoveringDenies = ["pattern-files/k*", "pattern-files/key", "CaseRoot", "caseroot/data", "caf\u00e9", "cafe\u0301/data"]
      .map(path => join(root, ...path.split("/")));
    nonCoveringDenies.push(linkedControl, join(literalRoot, ".vscode"));
    const filesystem = buildSandboxConfig({
      allowWrite: [...protectedRoots, ...ordinaryRoots], allowRead: [...protectedRoots, ...ordinaryRoots],
      denyWrite: [...nonCoveringDenies, deniedParent, deniedChild],
    }).filesystem;
    const nativeSpelling = (path: string): string => /^[A-Za-z]:[\\/][^:]*$/u.test(path) ? path.replaceAll("/", "\\") : path;
    const writeDenies = filesystem?.denyWrite?.map(entry => typeof entry === "string"
      ? nativeSpelling(entry) : { ...entry, path: nativeSpelling(entry.path) });
    expect(filesystem?.allowWrite).toEqual([...protectedRoots, ...ordinaryRoots]);
    expect(filesystem?.allowRead).toEqual([xdgRoot, ...ordinaryRoots]);
    for (const path of [...protectedRoots, ...ordinaryRoots]) {
      const target = join(path, ".bash_profile");
      expect(writeDenies?.some(entry => {
        const base = typeof entry === "string" ? entry : entry.path;
        return target === base || target.startsWith(`${base}\\`);
      }), target).toBe(true);
    }
    expect(protectedDenies).toContain(join(root, ".ave", "diff-cache"));
    expect(writeDenies).toContain(join(root, ".ave", "diff-cache"));
    for (const path of nonCoveringDenies) expect(writeDenies).toContain(path);
    if (hostPlatform !== "win32") expect(writeDenies).toContain(String.raw`C:\ave\dist\skill-scripts`);
    // No row is a host path re-rooted under the fixture's cwd.
    for (const entry of writeDenies ?? []) expect((typeof entry === "string" ? entry : entry.path).split("hosted-checkout-").length).toBeLessThanOrEqual(2);
    // These are the rows the POSIX budget (sandbox-write-policy.ts) counts. A fit by a few bytes fails on a longer checkout or the next floor name,
    // so the longest supported root keeps 512 bytes of headroom.
    expect(Buffer.byteLength(JSON.stringify(filesystem?.denyWrite))).toBeLessThanOrEqual(65_536 - 512);
    for (const target of protectedDenies) {
      expect(filesystem?.denyWrite?.some(entry => {
        const base = typeof entry === "string" ? entry : entry.path;
        const relative = win32.relative(base, target);
        return relative === "" || relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
      }), target).toBe(true);
    }
  });

  it("ranks native win32 grants against literal, pattern, normalization and case spellings", () => {
    driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "wp-rank-")));
    if (hostPlatform !== "win32") mkdirSync(join(driveFixture.backing, "other-drives", "C"), { recursive: true });
    driveFixture.enabled = hostPlatform !== "win32";
    useNativeCheckout("win32", true);
    setProcessPlatform("win32");
    const root = hostPlatform === "win32" ? join(driveFixture.backing, "hosted-checkout") : win32.join("D:\\", "hosted-checkout");
    const literalRoot = join(root, "literal[1]", "temp-directory");
    const workRoot = join(root, "mixed", "work");
    mkdirSync(join(root, "MiXeD", "work"), { recursive: true });
    for (const path of [join(literalRoot, ".vscode"), join(root, "literal1", "temp-directory", ".vscode"), join(root, "pattern-files", "key")]) {
      mkdirSync(path, { recursive: true });
    }
    expect(realpathSync.native(workRoot)).toBe(join(root, "MiXeD", "work"));
    const grantedWrites = (target: string, denies: readonly string[]): string[] => rankWindowsFsAccess({
      allowRead: [], allowWrite: [driveFixture.toHost(target)], denyRead: [], denyWrite: denies, credentialDeny: [],
    }).grantWrite;
    // The mocked filesystem translates the drive path when the walker reads it.
    const patternDeny = expandWindowsFsPaths([join(root, "pattern*")], { mode: "deny" }).map(driveFixture.toHost);
    expect(patternDeny).toContain(driveFixture.toHost(join(root, "pattern-files")));
    const patternProbe = join(root, "pattern-files", "key");
    expect(grantedWrites(patternProbe, patternDeny), JSON.stringify({ patternDeny, probe: driveFixture.toHost(patternProbe) })).toEqual([]);
    const literalDeny = expandWindowsFsPaths([{ path: join(literalRoot, ".vscode"), literal: true }], { mode: "deny" }).map(driveFixture.toHost);
    expect(grantedWrites(join(literalRoot, ".vscode"), literalDeny)).toEqual([]);
    const bracketSibling = join(root, "literal1", "temp-directory", ".vscode");
    expect(grantedWrites(bracketSibling, literalDeny)).toEqual([driveFixture.toHost(bracketSibling)]);
    const nfc = join(root, "caf\u00e9");
    const nfd = join(root, "cafe\u0301", "data");
    expect(grantedWrites(nfd, [driveFixture.toHost(nfc)])).toEqual([driveFixture.toHost(nfd)]);
    expect(grantedWrites(nfd, [driveFixture.toHost(nfd)])).toEqual([]);
    const ordinaryFile = join(workRoot, "ordinary.txt");
    expect(grantedWrites(ordinaryFile, [...patternDeny, ...literalDeny])).toEqual([driveFixture.toHost(ordinaryFile)]);
  });
});
