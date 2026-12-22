import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { helperImage } from "../../__tests__/support/windows-helper-image.js";
import { configureHostResources } from "../host-resources.js";
import { _releaseWindowsHelperPinsForTest, queryWindowsSystemDirectory, queryWindowsSystemDirectorySync } from "../windows-path-kind-launcher.js";

const probe = vi.hoisted(() => ({ lock: vi.fn(), execFile: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), execFile: probe.execFile, spawnSync: probe.spawnSync,
}));
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", async original => ({
  ...await original<typeof import("../../../scripts/lib/windows-locked-executable.mjs")>(),
  lockWindowsExecutable: probe.lock, lockWindowsExecutableAsync: async (path: string) => probe.lock(path),
}));

it("shares successful directory answers across verified image reads and probes again on file replacement", async () => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: true });
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  let bytes = helperImage("verified");
  vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(bytes));
  let file = "first";
  probe.lock.mockImplementation((path: string) => ({ path, bytes, identity: () => file, close: vi.fn(), releaseParents: vi.fn() }));
  const directory = "D:\\OperatingSystem\\System32";
  const stdout = Buffer.from(directory);
  const stderr = Buffer.alloc(0);
  probe.execFile.mockImplementation((_path, _args, _options, done) => done(null, stdout, stderr))
    .mockImplementationOnce((_path, _args, _options, done) => done(null, Buffer.from("invalid"), stderr));
  probe.spawnSync.mockReturnValue({ status: 0, stdout, stderr });
  try {
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("invalid path");
    await expect(queryWindowsSystemDirectory()).resolves.toBe(directory);
    expect(queryWindowsSystemDirectorySync()).toBe(directory);
    await expect(queryWindowsSystemDirectory()).resolves.toBe(directory);
    expect(probe.execFile).toHaveBeenCalledTimes(2);
    expect(probe.spawnSync).not.toHaveBeenCalled();

    file = "replacement";
    expect(queryWindowsSystemDirectorySync()).toBe(directory);
    expect(queryWindowsSystemDirectorySync()).toBe(directory);
    await expect(queryWindowsSystemDirectory()).resolves.toBe(directory);
    expect(probe.spawnSync).toHaveBeenCalledOnce();
    bytes = helperImage("changed");
    await expect(queryWindowsSystemDirectory()).rejects.toThrow("does not match");
    expect(queryWindowsSystemDirectorySync).toThrow("does not match");
    expect(probe.execFile).toHaveBeenCalledTimes(2);
    expect(probe.spawnSync).toHaveBeenCalledOnce();
  } finally {
    _releaseWindowsHelperPinsForTest();
    vi.unstubAllGlobals();
  }
});
