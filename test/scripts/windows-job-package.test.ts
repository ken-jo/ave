import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentHash } from "../../src/__tests__/support/content-hash.js";
import { assertPackagedWindowsJob, pinWindowsJob, recordWindowsJobPackageBuild, WINDOWS_CONTAINED_JOB_LAUNCHER, windowsJobBundlePinDeclaration } from "../../scripts/lib/windows-job-package.mjs";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
}));

describe("Windows job helper package pin", () => {
  let root: string;
  const bytes = "job helper bytes";
  const sha256 = contentHash(bytes);
  const sources = { "native/windows-job/launcher.cpp": "launcher source", "scripts/build-windows-job.ps1": "compiler recipe" };
  const sourceHashes = Object.fromEntries(Object.entries(sources).map(([file, text]) => [file, contentHash(text)]));
  const sourceSha256 = contentHash(JSON.stringify(Object.entries(sourceHashes)));

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ave-job-pin-")); });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function writeHelper(path: string, contents: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    writeFileSync(`${path}.build.json`, JSON.stringify({ arch: "x64", sha256: contentHash(contents), sources: sourceHashes }));
  }

  function launcherPath(): string {
    for (const [file, text] of Object.entries(sources)) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    return join(root, "resources", "windows-job", "x64", "ave-job.exe");
  }

  it("pins the restored launcher in a contained build when its native fingerprint matches", () => {
    const launcher = launcherPath();
    writeHelper(launcher, bytes);

    expect(pinWindowsJob(root, "x64", { containedLauncher: launcher })).toEqual({ sha256, sourceSha256 });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("rebuilds a present launcher for normal installer bundling", () => {
    vi.stubEnv(WINDOWS_CONTAINED_JOB_LAUNCHER, undefined);
    const launcher = launcherPath();
    writeHelper(launcher, "old helper");
    vi.mocked(execFileSync).mockImplementation((_file, args) => {
      const list = args as string[];
      expect(list).toContain("-OutputDirectory");
      const output = list[list.indexOf("-OutputDirectory") + 1];
      expect(output).not.toBe(dirname(launcher));
      writeHelper(join(output, "ave-job.exe"), bytes);
      return Buffer.alloc(0);
    });

    expect(pinWindowsJob(root, "x64")).toEqual({ sha256, sourceSha256 });
    expect(execFileSync).toHaveBeenCalledOnce();
    expect(pinWindowsJob(root, "x64", { containedLauncher: launcher })).toEqual({ sha256, sourceSha256 });
  });

  it("refuses to relink a contained launcher with a stale native-source fingerprint", () => {
    const launcher = launcherPath();
    writeHelper(launcher, bytes);
    writeFileSync(join(root, "native", "windows-job", "launcher.cpp"), "updated source");

    expect(() => pinWindowsJob(root, "x64", { containedLauncher: launcher })).toThrow(/native-source fingerprint/u);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("checks the staged and packaged bytes against the bundle pin", () => {
    const launcher = launcherPath();
    const appOutDir = join(root, "install");
    const packagedHelper = join(appOutDir, "resources", "windows-job", "x64", "ave-job.exe");
    writeHelper(launcher, bytes);
    expect(windowsJobBundlePinDeclaration(sha256)).toContain(JSON.stringify(sha256));
    recordWindowsJobPackageBuild({ root, appOutDir, arch: "x64", sha256, sourceSha256 });
    writeHelper(packagedHelper, bytes);
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).not.toThrow();
    expect(() => assertPackagedWindowsJob(appOutDir, "arm64")).toThrow(/arm64 main bundle pin/u);
    writeHelper(packagedHelper, "changed during signing");
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).toThrow(/packaged Windows job helper/u);
  });

  it("rejects a staged helper with different bytes from the producing build", () => {
    const launcher = launcherPath();
    writeHelper(launcher, "different job helper");
    expect(() => recordWindowsJobPackageBuild({
      root, appOutDir: join(root, "install"), arch: "x64", sha256, sourceSha256,
    })).toThrow(/staged Windows job helper/u);
  });

  it("refuses a package from an existing bundle when its producing fingerprint is stale", () => {
    const launcher = launcherPath();
    writeHelper(launcher, bytes);
    expect(() => recordWindowsJobPackageBuild({
      root, appOutDir: join(root, "install"), arch: "x64", sha256, sourceSha256: contentHash("older sources"),
    })).toThrow(/native-source fingerprint/u);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
