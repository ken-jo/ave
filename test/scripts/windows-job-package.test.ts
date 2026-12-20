import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildWindowsJob } from "../../scripts/build-windows-job.mjs";
import { assertPackagedWindowsJob, pinWindowsJob, recordWindowsJobPackageBuild, WINDOWS_CONTAINED_JOB_LAUNCHER, windowsJobBundlePinDeclaration } from "../../scripts/lib/windows-job-package.mjs";
import { contentHash } from "../../src/__tests__/support/content-hash.js";
import { stageWindowsJobCheckout, windowsJobPe } from "../../src/__tests__/support/windows-job-package-fixture.mjs";

vi.mock("../../scripts/build-windows-job.mjs", () => ({ buildWindowsJob: vi.fn() }));

describe("Windows job helper package pin", () => {
  let root: string;

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ave-job-pin-")); });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("pins the restored launcher in a contained build when its audited receipt matches", () => {
    const { launcher, sha256, sourceSha256 } = stageWindowsJobCheckout(root);

    expect(pinWindowsJob(root, "x64", { containedLauncher: launcher })).toEqual({ sha256, sourceSha256 });
    expect(buildWindowsJob).not.toHaveBeenCalled();
  });

  it("rebuilds a present launcher into a private directory for normal installer bundling", () => {
    vi.stubEnv(WINDOWS_CONTAINED_JOB_LAUNCHER, undefined);
    const { launcher, sha256, sourceSha256, receipt } = stageWindowsJobCheckout(root);
    writeFileSync(launcher, "old helper");
    vi.mocked(buildWindowsJob).mockImplementation(({ root: buildRoot, arch, outDir = "" } = {}) => {
      expect([buildRoot, arch]).toEqual([root, "x64"]);
      expect(outDir).not.toBe(dirname(launcher));
      writeFileSync(join(outDir, "ave-job.exe"), windowsJobPe());
      writeFileSync(join(outDir, "ave-job.exe.build.json"), JSON.stringify(receipt));
      return { sha256, sourceSha256, receiptSha256: "", launcher: join(outDir, "ave-job.exe") };
    });

    expect(pinWindowsJob(root, "x64")).toEqual({ sha256, sourceSha256 });
    expect(buildWindowsJob).toHaveBeenCalledOnce();
    expect(pinWindowsJob(root, "x64", { containedLauncher: launcher })).toEqual({ sha256, sourceSha256 });
  });

  it("refuses a rebuilt launcher that imports an unapproved DLL", () => {
    vi.stubEnv(WINDOWS_CONTAINED_JOB_LAUNCHER, undefined);
    const { receipt } = stageWindowsJobCheckout(root);
    const linked = windowsJobPe("x64", "ucrtbase.dll");
    vi.mocked(buildWindowsJob).mockImplementation(({ outDir = "" } = {}) => {
      writeFileSync(join(outDir, "ave-job.exe"), linked);
      writeFileSync(join(outDir, "ave-job.exe.build.json"), JSON.stringify({ ...receipt, sha256: contentHash(linked) }));
      return { sha256: "", sourceSha256: "", receiptSha256: "", launcher: "" };
    });

    expect(() => pinWindowsJob(root, "x64")).toThrow(/unapproved DLL: ucrtbase\.dll/u);
  });

  it("refuses to relink a contained launcher with a stale native-source fingerprint", () => {
    const { launcher } = stageWindowsJobCheckout(root);
    writeFileSync(join(root, "native", "windows-job", "src", "main.rs"), "updated source");

    expect(() => pinWindowsJob(root, "x64", { containedLauncher: launcher })).toThrow(/native-source fingerprint/u);
    expect(buildWindowsJob).not.toHaveBeenCalled();
  });

  it("checks the staged and packaged bytes against the bundle pin", () => {
    const { sha256, sourceSha256 } = stageWindowsJobCheckout(root);
    const appOutDir = join(root, "install");
    const packagedHelper = join(appOutDir, "resources", "windows-job", "x64", "ave-job.exe");
    expect(windowsJobBundlePinDeclaration(sha256)).toContain(JSON.stringify(sha256));
    recordWindowsJobPackageBuild({ root, appOutDir, arch: "x64", sha256, sourceSha256 });
    mkdirSync(dirname(packagedHelper), { recursive: true });
    writeFileSync(packagedHelper, windowsJobPe());
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).not.toThrow();
    expect(() => assertPackagedWindowsJob(appOutDir, "arm64")).toThrow(/arm64 main bundle pin/u);
    writeFileSync(packagedHelper, "changed during signing");
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).toThrow(/packaged Windows job helper/u);
  });

  it("rejects a staged helper with different bytes from the producing build", () => {
    const { launcher, sha256, sourceSha256 } = stageWindowsJobCheckout(root);
    writeFileSync(launcher, Buffer.concat([windowsJobPe(), Buffer.from("different")]));
    expect(() => recordWindowsJobPackageBuild({
      root, appOutDir: join(root, "install"), arch: "x64", sha256, sourceSha256,
    })).toThrow(/staged Windows job helper/u);
  });

  it("refuses a package from an existing bundle when its producing fingerprint is stale", () => {
    const { sha256 } = stageWindowsJobCheckout(root);
    expect(() => recordWindowsJobPackageBuild({
      root, appOutDir: join(root, "install"), arch: "x64", sha256, sourceSha256: contentHash("older sources"),
    })).toThrow(/native-source fingerprint/u);
    expect(buildWindowsJob).not.toHaveBeenCalled();
  });
});
