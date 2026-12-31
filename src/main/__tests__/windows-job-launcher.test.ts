import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(), existsSync: vi.fn(), verify: vi.fn(),
  selected: vi.fn<() => { binary: string; digest: string } | undefined>(),
}));
vi.mock("../windows-paths/query-core.js", () => ({ windowsJobCoreImage: mocks.selected }));
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", () => ({ withVerifiedWindowsExecutable: mocks.verify }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({ existsSync: mocks.existsSync }));
vi.mock("../main-paths.js", () => ({ projectRoot: "/trusted/app" }));
import { resolveWindowsJobLauncher, spawnWindowsJobProcess, withWindowsJobImage } from "../windows-job-launcher.js";
import { configureHostResources } from "../host-resources.js";

describe("Windows job launcher", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    configureHostResources({ resourcePath: "/trusted/resources", isPackaged: true });
    vi.restoreAllMocks();
    mocks.spawn.mockReset();
    mocks.selected.mockReset();
    mocks.verify.mockReset();
    mocks.existsSync.mockReset().mockReturnValue(true);
    vi.stubGlobal("process", { ...process, platform: "win32", arch: "x64", resourcesPath: "/trusted/resources", defaultApp: false });
  });
  it("resolves only the packaged asset when packaged", () => {
    expect(resolveWindowsJobLauncher()).toBe(join("/trusted/resources", "windows-job", "x64", "ave-job.exe"));
  });
  it("resolves development assets from the app root", () => {
    configureHostResources({ resourcePath: "/trusted/app/resources", isPackaged: false });
    vi.stubGlobal("process", { ...process, defaultApp: true });
    expect(resolveWindowsJobLauncher()).toBe(join("/trusted/app", "resources", "windows-job", "x64", "ave-job.exe"));
  });
  it("fails clearly without a native asset and never launches the command directly", () => {
    mocks.existsSync.mockReturnValue(false);
    expect(() => spawnWindowsJobProcess("C:\\bin\\bash.exe", ["-c", "echo hi"], { cwd: "C:\\work", env: {} })).toThrow("launcher is missing");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it.each([
    { flags: [], pipes: 3 }, { flags: ["--hold"], pipes: 5 },
    { flags: ["--hold-policy-v1"], pipes: 7 }, { flags: ["--extension-stdio-v2"], pipes: 5 },
  ])(
    "creates a dedicated job under the verified image lock ($flags)", ({ flags, pipes }) => {
      const image = { binary: "C:\\dev\\ave-core.exe", digest: "a".repeat(64) };
      mocks.selected.mockReturnValue(image);
      let locked = false;
      mocks.verify.mockImplementation((file: string, digest: string, start: (path: string) => unknown) => {
        expect({ binary: file, digest }).toEqual(image);
        locked = true;
        try { return start(file); }
        finally { locked = false; }
      });
      const executable = "C:\\bin\\run.exe";
      const stdio = Array<"pipe">(pipes).fill("pipe");
      const args = ["", "한 글", "tail\\", "\"quoted\""];
      mocks.spawn.mockImplementation(() => { expect(locked).toBe(true); });
      const start = () => spawnWindowsJobProcess(executable, args, { cwd: "C:\\work", env: {} }, {
        launcherArgs: flags, stdio,
      });
      start();
      start();
      expect(mocks.verify).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledWith(image.binary, ["--windows-job", ...flags, executable, ...args], expect.objectContaining({
        cwd: "C:\\work", stdio,
      }));
      expect(locked).toBe(false);
    },
  );
  it("never retries through a different launcher after a failed image check", () => {
    mocks.selected.mockReturnValue({ binary: "C:\\dev\\ave-core.exe", digest: "b".repeat(64) });
    mocks.verify.mockImplementation(() => { throw new Error("image changed"); });
    expect(() => spawnWindowsJobProcess("C:\\bin\\app.exe", [], { cwd: "C:\\work", env: {} })).toThrow("image changed");
    expect(() => withWindowsJobImage({ executable: "C:\\old\\ave-job.exe", args: [] }, true, mocks.spawn)).toThrow("launcher changed");
    expect(mocks.existsSync).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("rejects PATH lookup and preserves args, environment, cwd, and private lifetime pipe", () => {
    expect(() => spawnWindowsJobProcess("bash", [], { cwd: "C:\\work", env: {} })).toThrow("absolute executable path");
    const args = ["-c", 'printf "%s" "space value"'];
    const env = { PATH: "safe" };
    spawnWindowsJobProcess("C:\\Program Files\\Git\\bin\\bash.exe", args, { cwd: "C:\\work", env });
    expect(mocks.spawn).toHaveBeenCalledWith(join("/trusted/resources", "windows-job", "x64", "ave-job.exe"), ["C:\\Program Files\\Git\\bin\\bash.exe", ...args], {
      cwd: "C:\\work", env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  });
});
