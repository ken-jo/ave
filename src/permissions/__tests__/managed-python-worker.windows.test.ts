import { mkdirSync, mkdtempSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { createMxcHolderRequest } from "../../__tests__/support/mxc-supervisor.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { assertOrdinaryManagedPythonPath, managedPythonMarkerMatches, selectManagedPythonWorker } from "../managed-python-worker.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import { holdMxcSupervisorImage } from "../mxc-supervisor-image-hold.js";

describe.runIf(process.platform === "win32")("managed Python worker on NTFS", () => {
  let root: string;
  let image: string;
  let launcher: string;
  let marker: string;
  let script: string;
  const selection = { lockDigest: "a".repeat(64), target: "win32-x64", build: "cpython-3.12.16-windows-x86_64-none" };

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "managed python ")));
    vi.stubEnv("AVE_HOME", join(root, "home"));
    const environment = join(root, "home", "runtime", "python-envs", "environment");
    image = join(environment, "python", selection.build, "python.exe");
    launcher = join(environment, "venv", "Scripts", "python.exe");
    marker = join(environment, "venv", ".ready");
    script = join(root, "payload", "worker.py");
    for (const file of [image, launcher, script]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "fixture");
    }
    writeFileSync(marker, JSON.stringify(selection));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  it("selects the base with a fixed bootstrap and keeps payload arguments separate", () => {
    const worker = { workerId: "indexer", control: "stdio-control-v1", command: launcher,
      args: [script, "one two", "--flag"], allowReadPaths: [dirname(script)] } as const;
    const assertCurrent = () => assertOrdinaryManagedPythonPath(image, false);
    const sitePackages = join(dirname(dirname(launcher)), "Lib", "site-packages");
    const binding = { launcher, image, sitePackages, assertCurrent };
    const effective = selectManagedPythonWorker(worker, binding);
    expect(effective.command).toBe(image);
    expect(effective.args?.slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
    expect(effective.args?.slice(5)).toEqual([sitePackages, dirname(script), script, "one two", "--flag"]);
    const { command } = createMxcHolderRequest(effective.command, effective.args);
    expect(parseMxcHolderCommand(command)?.originalImage).toBe(image);
    for (const command of [launcher, image]) {
      expect(() => selectManagedPythonWorker({ ...worker, command })).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    }
    expect(() => selectManagedPythonWorker({ ...worker, command: image }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    expect(() => selectManagedPythonWorker({ ...worker, allowReadPaths: [] }, binding)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
    const ordinary = { ...worker, command: join(root, "installed", "worker.exe") };
    expect(selectManagedPythonWorker(ordinary)).toBe(ordinary);
  });

  it("requires a parsed marker matching the selected build and full lock digest", () => {
    expect(managedPythonMarkerMatches(marker, selection)).toBe(true);
    for (const contents of ["{}", "{", JSON.stringify({ ...selection, lockDigest: selection.lockDigest.slice(0, 24) })]) {
      writeFileSync(marker, contents);
      expect(managedPythonMarkerMatches(marker, selection)).toBe(false);
    }
  });

  it("refuses an ancestor junction, a leaf reparse point and an outside image", async () => {
    const junction = join(dirname(dirname(image)), "junction");
    symlinkSync(dirname(image), junction, "junction");
    const leaf = join(dirname(image), "linked.exe");
    if (canCreateSymlinks()) symlinkSync(image, leaf, "file");
    else symlinkSync(dirname(image), leaf, "junction");
    const outside = join(root, "python.exe");
    writeFileSync(outside, "fixture");
    const install = join(root, "installed");
    mkdirSync(install);
    const { default: ffi } = await import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const drive = parse(root).root;
    for (const reparse of [join(junction, "python.exe"), leaf]) {
      expect(() => assertOrdinaryManagedPythonPath(reparse, false)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
      expect(() => holdMxcSupervisorImage(kernel, `"${reparse}"`, install, () => undefined, drive, reparse))
        .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    }
    expect(() => assertOrdinaryManagedPythonPath(outside, false)).toThrow(expect.objectContaining({ code: "managed-python-unverified" }));
  });

  it("holds only the selected inner image and refuses a different boot volume", async () => {
    const installRoot = join(root, "installed");
    mkdirSync(installRoot);
    const { default: ffi } = await import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const drive = parse(root).root;
    const command = `"${image}" -I -S -B`;
    const dacl = vi.fn(() => undefined);
    const driveType = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
    const imageDevice = statSync(image).dev;
    const otherVolume = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map(letter => `${letter}:\\`).find(candidate => {
      if (candidate === drive.toUpperCase() || driveType(candidate) !== 3) return false;
      try { return statSync(candidate).dev !== imageDevice; } catch { return false; }
    });
    const otherDrive = otherVolume ?? (drive.toUpperCase() === "C:\\" ? "D:\\" : "C:\\");
    const otherInstallRoot = otherVolume ?? otherDrive + installRoot.slice(drive.length);
    const systemDeviceMap = "\\\\?\\GLOBALROOT\\GLOBAL??\\";
    const volumeProbe = vi.fn((signature: string) => {
      const call = kernel.func(signature);
      if (otherVolume || !signature.includes("CreateFileW")) return call;
      // On one volume, give the other drive spelling the existing install directory's identity.
      return (file: string, ...args: unknown[]) => call(
        file === systemDeviceMap + otherInstallRoot ? systemDeviceMap + installRoot : file,
        ...args,
      );
    });
    const volumeKernel = { func: volumeProbe } as unknown as typeof kernel;
    expect(() => holdMxcSupervisorImage(volumeKernel, command, installRoot, dacl, otherDrive, image).release())
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    expect(() => holdMxcSupervisorImage(volumeKernel, command, otherInstallRoot, dacl, drive, image).release())
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    expect(volumeProbe).not.toHaveBeenCalled();
    expect(() => holdMxcSupervisorImage(kernel, `"${launcher}"`, installRoot, dacl, drive, image))
      .toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    const held = holdMxcSupervisorImage(kernel, command, installRoot, dacl, drive, image);
    const replacement = join(dirname(image), "renamed.exe");
    try {
      expect(held.command).toBe(command);
      expect(held.chain.at(-1)).toMatchObject({ path: image, identity: expect.stringMatching(/^[a-f0-9]{48}$/u) });
      expect(() => renameSync(image, replacement)).toThrow();
      expect(dacl).not.toHaveBeenCalled();
    } finally { held.release(); }
    renameSync(image, replacement);
  });
});
