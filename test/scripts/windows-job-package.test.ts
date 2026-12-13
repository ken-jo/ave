import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertPackagedWindowsJob, pinWindowsJob, recordWindowsJobPackageBuild, windowsJobBundlePinDeclaration } from "../../scripts/lib/windows-job-package.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

describe("Windows job helper package pin", () => {
  let root: string;
  const bytes = "job helper bytes";
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ave-job-pin-")); });
  afterEach(() => {
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function writeHelper(resources: string, contents: string): void {
    const path = join(resources, "windows-job", "x64", "ave-job.exe");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }

  it("pins a staged helper without invoking the builder", () => {
    writeHelper(join(root, "resources"), bytes);

    expect(pinWindowsJob(root, "x64")).toBe(sha256);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("builds a missing helper before pinning its bytes", () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      writeHelper(join(root, "resources"), bytes);
      return Buffer.alloc(0);
    });

    expect(pinWindowsJob(root, "x64")).toBe(sha256);
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "scripts", "build-windows-job.ps1"), "-Arch", "x64",
    ], expect.objectContaining({ cwd: root }));
  });

  it("checks the staged and packaged bytes against the bundle pin", () => {
    const resources = join(root, "staging", "resources");
    const appOutDir = join(root, "install");
    const packagedResources = join(appOutDir, "resources");
    writeHelper(resources, bytes);
    expect(windowsJobBundlePinDeclaration(sha256)).toContain(JSON.stringify(sha256));
    recordWindowsJobPackageBuild({ resources, appOutDir, arch: "x64", sha256 });
    writeHelper(packagedResources, bytes);
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).not.toThrow();
    expect(() => assertPackagedWindowsJob(appOutDir, "arm64")).toThrow(/arm64 main bundle pin/u);
    writeHelper(packagedResources, "changed during signing");
    expect(() => assertPackagedWindowsJob(appOutDir, "x64")).toThrow(/packaged Windows job helper/u);
  });

  it("rejects a staged helper with different bytes from the producing build", () => {
    const resources = join(root, "staging", "resources");
    writeHelper(resources, "different job helper");
    expect(() => recordWindowsJobPackageBuild({
      resources, appOutDir: join(root, "install"), arch: "x64", sha256,
    })).toThrow(/staged Windows job helper/u);
  });
});
