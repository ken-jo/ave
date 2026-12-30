import { execFile, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";
import { heldFileOperations } from "../browser/browser-download-files.js";
import { configureHostResources } from "../host-resources.js";
import {
  _releaseWindowsHelperPinsForTest,
  queryWindowsSystemDirectory,
  queryWindowsSystemDirectorySync,
  windowsPathKindHelperIn,
  windowsSystemDirectorySpawnOptions,
  withWindowsPathKindHelper,
} from "../windows-paths/path-kind-launcher.js";

const digests = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../scripts/lib/windows-path-kind-image-digest.mjs", async original => {
  const actual = await original<typeof import("../../../scripts/lib/windows-path-kind-image-digest.mjs")>();
  return { ...actual, windowsPeImageDigest: (bytes: Buffer) => { digests.count += 1; return actual.windowsPeImageDigest(bytes); } };
});

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), spawnSync: vi.fn(actual.spawnSync) };
});

const resourcePath = fileURLToPath(new URL("../../../resources/", import.meta.url));
it.skipIf(process.platform !== "win32" || !existsSync(windowsPathKindHelperIn(resourcePath)))("retries a failed system directory probe and reuses only its verified answer", () => {
  configureHostResources({ resourcePath, isPackaged: true });
  vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(windowsPathKindHelperIn(resourcePath))));
  try {
    vi.mocked(spawnSync).mockClear().mockImplementationOnce(() => { throw new Error("probe failed"); });
    expect(queryWindowsSystemDirectorySync).toThrow("probe failed");
    const directory = queryWindowsSystemDirectorySync();
    expect(queryWindowsSystemDirectorySync()).toBe(directory);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(spawnSync).mockReset();
    _releaseWindowsHelperPinsForTest();
    vi.unstubAllGlobals();
  }
});

it.skipIf(process.platform !== "win32" || !existsSync(windowsPathKindHelperIn(resourcePath))).each(["retargeted", "missing"])(
  "retires the classifier and its directory answer when the resource alias is %s",
  async (change) => {
    const root = mkdtempSync(join(tmpdir(), "ave-helper-binding-"));
    const alias = join(root, "resources");
    const first = join(root, "first");
    const second = join(root, "second");
    const source = windowsPathKindHelperIn(resourcePath);
    try {
      for (const target of [first, second]) {
        const binary = windowsPathKindHelperIn(target);
        mkdirSync(dirname(binary), { recursive: true });
        copyFileSync(source, binary);
      }
      symlinkSync(first, alias, "junction");
      configureHostResources({ resourcePath: alias, isPackaged: true });
      vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(source)));
      vi.mocked(spawnSync).mockClear();
      digests.count = 0;
      const expected = queryWindowsSystemDirectorySync();
      removeLinkOnly(alias);
      if (change === "missing") {
        expect(queryWindowsSystemDirectorySync).toThrow("classifier is missing");
        copyFileSync(source, windowsPathKindHelperIn(first));
        symlinkSync(first, alias, "junction");
      } else {
        symlinkSync(second, alias, "junction");
      }
      expect(queryWindowsSystemDirectorySync()).toBe(expected);
      expect(queryWindowsSystemDirectorySync()).toBe(expected);
      expect.soft(spawnSync).toHaveBeenCalledTimes(2);
      expect.soft(digests.count).toBe(2);
      if (change === "retargeted") copyFileSync(source, windowsPathKindHelperIn(first));
    } finally {
      _releaseWindowsHelperPinsForTest();
      vi.unstubAllGlobals();
      configureHostResources({ resourcePath, isPackaged: true });
      removeLinkOnly(alias);
      await cleanupTmpDir(root);
    }
  },
);

const parentKeys = [
  "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT",
  "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR", "NODE_V8_COVERAGE", "AVE_PARENT_ONLY",
];

it.skipIf(process.platform !== "win32")("distinguishes a missing pinned executable from a failed open", async () => {
  const resources = mkdtempSync(join(tmpdir(), "ave-missing-helper-"));
  const helper = windowsPathKindHelperIn(resources);
  configureHostResources({ resourcePath: resources, isPackaged: true });
  vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", null);
  try {
    mkdirSync(dirname(helper), { recursive: true });
    expect(() => heldFileOperations(resources)).toThrow(/cannot be used: it is missing\. Reinstall/u);
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("classifier is missing");

    mkdirSync(helper);
    expect(() => heldFileOperations(resources)).toThrow(/Could not hold the Windows executable path \(Windows error \d+\)\. Restart Ave; if it persists, reinstall Ave\. Reinstall/u);
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("classifier could not be opened");
  } finally {
    vi.unstubAllGlobals();
    configureHostResources({ resourcePath, isPackaged: true });
    rmSync(resources, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32" || !existsSync(windowsPathKindHelperIn(resourcePath)))(
  "keeps parent values out of a real child and still queries the OS directory",
  async () => {
    configureHostResources({ resourcePath, isPackaged: true });
    const directory = await queryWindowsSystemDirectory();
    const diagnostic = join(directory, "cmd.exe");
    try {
      for (const key of parentKeys) vi.stubEnv(key, `hostile-parent-${key}`);
      const result = spawnSync(diagnostic, ["/d", "/c", "set"], windowsSystemDirectorySpawnOptions(diagnostic));
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const output = result.stdout.toString();
      for (const key of parentKeys) expect.soft(output).not.toContain(`hostile-parent-${key}`);
      expect(queryWindowsSystemDirectorySync()).toBe(directory);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(process.platform !== "win32" || !existsSync(windowsPathKindHelperIn(resourcePath))).each([
  ["file", "sync"], ["directory", "async"],
])("protects the verified helper %s until %s process creation", async (entry, launch) => {
  const root = mkdtempSync(join(tmpdir(), "ave-verified-helper-"));
  const resources = join(root, "resources");
  const candidate = windowsPathKindHelperIn(resources);
  const source = windowsPathKindHelperIn(resourcePath);
  const bytes = readFileSync(source);
  const target = entry === "file" ? candidate : resources;
  const retired = join(root, "retired");
  configureHostResources({ resourcePath, isPackaged: true });
  const expected = queryWindowsSystemDirectorySync();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  function replaceBeforeSpawn(): void {
    try {
      renameSync(target, retired);
    } catch (error) {
      expect(error).toHaveProperty("code", expect.stringMatching(/^(EACCES|EBUSY|EPERM)$/u));
      return;
    }
    mkdirSync(dirname(candidate), { recursive: true });
    writeFileSync(candidate, "replacement fixture");
  }
  try {
    mkdirSync(dirname(candidate), { recursive: true });
    copyFileSync(source, candidate);
    configureHostResources({ resourcePath: resources, isPackaged: true });
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(bytes));
    if (launch === "sync") {
      vi.mocked(spawnSync).mockImplementationOnce((file, args, options) => {
        replaceBeforeSpawn();
        return actual.spawnSync(file, args, options);
      });
      expect(queryWindowsSystemDirectorySync()).toBe(expected);
    } else {
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        replaceBeforeSpawn();
        return Reflect.apply(actual.execFile, undefined, args);
      });
      await expect(queryWindowsSystemDirectory()).resolves.toBe(expected);
    }
    expect(readFileSync(candidate)).toEqual(bytes);
    expect(existsSync(retired)).toBe(false);
    _releaseWindowsHelperPinsForTest();
    renameSync(target, retired);
  } finally {
    vi.mocked(spawnSync).mockReset();
    _releaseWindowsHelperPinsForTest();
    vi.mocked(execFile).mockReset();
    vi.unstubAllGlobals();
    configureHostResources({ resourcePath, isPackaged: true });
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32" || !existsSync(windowsPathKindHelperIn(resourcePath)))(
  "keeps the outer dispatch locked across nested checks and rehashes after pin release",
  () => {
    const root = mkdtempSync(join(tmpdir(), "ave-helper-image-hash-"));
    const resources = join(root, "resources");
    const candidate = windowsPathKindHelperIn(resources);
    const bytes = readFileSync(windowsPathKindHelperIn(resourcePath));
    const altered = Buffer.from(bytes);
    // A byte inside the image body, outside the checksum and certificate fields the digest skips.
    altered[Math.floor(altered.length / 2)] ^= 0xff;
    const hold = () => withWindowsPathKindHelper(helper => helper, resources);
    try {
      mkdirSync(dirname(candidate), { recursive: true });
      copyFileSync(windowsPathKindHelperIn(resourcePath), candidate);
      vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(bytes));
      digests.count = 0;
      const sibling = join(resources, "settings.json");
      writeFileSync(sibling, "one");
      writeFileSync(`${sibling}.tmp`, "two");
      const replaceSibling = () => renameSync(`${sibling}.tmp`, sibling);
      withWindowsPathKindHelper((helper, identify) => {
        const identity = identify?.();
        expect(identity).toBeDefined();
        // A pre-spawn admission check can dispatch the same classifier again.
        expect(hold()).toBe(helper);
        expect(replaceSibling).toThrow();
        expect(identify?.()).toBe(identity);
      }, resources);
      // A classifier parent can also be a workspace. Atomic publication must resume after dispatch.
      replaceSibling();
      expect(readFileSync(sibling, "utf8")).toBe("two");
      hold();
      expect(digests.count).toBe(1);
      expect(() => writeFileSync(candidate, altered)).toThrow();
      _releaseWindowsHelperPinsForTest();
      // Same file ID and size, rewritten in place with the times put back: only the hash can tell.
      const { atime, mtime } = statSync(candidate);
      writeFileSync(candidate, altered);
      utimesSync(candidate, atime, mtime);
      expect(hold).toThrow(/does not match this build of Ave/u);
      expect(digests.count).toBe(2);
    } finally {
      _releaseWindowsHelperPinsForTest();
      vi.unstubAllGlobals();
      configureHostResources({ resourcePath, isPackaged: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
);
