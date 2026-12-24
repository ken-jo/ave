import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, existsSync, mkdtempSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, parse, win32 } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { gitProbeChild } from "../../__tests__/support/git-probe-child.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireFixtureGit } from "../../__tests__/support/fixture-git-executable.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: vi.fn(),
  spawn: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  accessSync: vi.fn(),
  existsSync: vi.fn(),
  statSync: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  async access(path: string, mode?: number) {
    if (mode !== undefined) return accessSync(path, mode);
    if (!existsSync(path)) throw new Error("missing");
  },
  stat: async (path: string) => statSync(path, { bigint: true }),
}));

const root = parse(process.execPath).root;
const host = join(root, "host-bin");
const binary = process.platform === "win32" ? "git.exe" : "git";
const platform = process.platform;

function systemDirectoryReply(directory: string): ReturnType<typeof spawnSync> {
  const stdout = Buffer.from(`${directory}\r\n`);
  const stderr = Buffer.alloc(0);
  return { pid: 1, status: 0, signal: null, stdout, stderr, output: [null, stdout, stderr] };
}

describe("systemGitCandidates", () => {
  it("keeps semicolons inside quoted Windows PATH entries", async () => {
    const { systemGitCandidates } = await import("../host-git-executable.js");
    expect(systemGitCandidates("win32", `"D:\\Tools;Git\\cmd";'D:\\More;Tools\\Git';;D:\\Last`)).toEqual([
      "D:\\Tools;Git\\cmd\\git.exe",
      "D:\\More;Tools\\Git\\git.exe",
      "D:\\Last\\git.exe",
      "C:\\Program Files\\Git\\cmd\\git.exe",
    ]);
  });

  it("handles whitespace before a quoted entry and discards malformed entries intact", async () => {
    const { systemGitCandidates } = await import("../host-git-executable.js");
    expect(systemGitCandidates("win32", 'D:\\First;  "D:\\Tools;Git\\cmd" ; "D:\\Invalid;D:\\Partial"junk;D:\\Last; "D:\\Open;D:\\Partial')).toEqual([
      "D:\\First\\git.exe", "D:\\Tools;Git\\cmd\\git.exe", "D:\\Last\\git.exe", "C:\\Program Files\\Git\\cmd\\git.exe",
    ]);
  });

  it("never takes an empty or relative POSIX PATH entry, which would be read against the folder a call runs in", async () => {
    const { systemGitCandidates } = await import("../host-git-executable.js");
    expect(systemGitCandidates("linux", ":.:./bin:bin:/usr/local/bin:")).toEqual(["/usr/local/bin/git", "/usr/bin/git"]);
    expect(systemGitCandidates("darwin", ".::/opt/git/bin")).toEqual(["/opt/git/bin/git", "/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"]);
  });
});

describe("resolveHostGit", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.mocked(execFileSync).mockReturnValue("git version 2.56.0");
    vi.stubEnv("PATHEXT", ".CMD;.EXE;.BAT");
    const { configureHostResources } = await import("../../main/host-resources.js");
    configureHostResources({ resourcePath: join(root, "host-resources"), isPackaged: true });
    vi.mocked(spawnSync).mockReturnValue(systemDirectoryReply("C:\\Windows\\System32"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setProcessPlatform(platform);
  });

  it("caches the selected executable, skipping a directory named like the binary", async () => {
    const other = join(root, "other-bin");
    const searchPath = [other, host].join(delimiter);
    vi.stubEnv("PATH", searchPath);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync).mockImplementation((path) => ({ isFile: () => path === join(host, binary) }) as ReturnType<typeof statSync>);
    const { resolveHostGit } = await import("../host-git-executable.js");

    expect(resolveHostGit({ packaged: false })?.path).toBe(join(host, binary));
    vi.stubEnv("PATH", join(root, "changed-bin"));
    expect(resolveHostGit({ packaged: false })?.path).toBe(join(host, binary));
    expect(vi.mocked(accessSync).mock.calls.map(([path]) => path)).toEqual([join(other, binary), join(host, binary), join(host, binary), join(host, binary)]);
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(join(host, binary), ["--no-lazy-fetch", "--version"], expect.anything());
    const runnerGate = new URL("../../../.github/scripts/require-validated-git.mjs", import.meta.url);
    const { firstPathGit } = await import(runnerGate.href) as { firstPathGit(searchPath: string): string | null };
    expect(firstPathGit(searchPath)).toBe(join(host, binary));
  });

  it("ignores relative and empty PATH entries and discovers an executable after a miss", async () => {
    vi.stubEnv("PATH", ["", ".", "project/bin", "", " "].join(delimiter));
    vi.mocked(accessSync).mockImplementation(() => { throw new Error("missing"); });
    const { resolveHostGit, systemGitCandidates } = await import("../host-git-executable.js");

    expect(resolveHostGit({ packaged: false })).toBeNull();
    const fallbacks = systemGitCandidates(process.platform, undefined);
    expect(vi.mocked(accessSync).mock.calls.map(([path]) => path)).toEqual(fallbacks);
    vi.stubEnv("PATH", host);
    expect(resolveHostGit({ packaged: false })).toBeNull();
    expect(execFileSync).not.toHaveBeenCalled();
    vi.mocked(accessSync).mockReset();
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    expect(resolveHostGit({ packaged: false })?.path).toBe(join(host, binary));
  });

  it("skips an executable that cannot start or rejects the required option", async () => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const missing = join(root, "unlaunchable");
    const old = join(root, "unsupported");
    const selected = join(host, binary);
    vi.stubEnv("PATH", [missing, old, host].join(delimiter));
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === join(missing, binary)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      if (file === join(old, binary)) {
        if (Array.isArray(args) && args.includes("--no-lazy-fetch")) throw Object.assign(new Error("unknown option"), { status: 129 });
        return "git version 2.44.0";
      }
      return "git version 2.56.0";
    });
    expect(resolveHostGit({ packaged: false })?.path).toBe(selected);
  });

  it("discovers another executable when the cached executable disappears", async () => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const replacement = join(root, "replacement");
    const selected = join(host, binary);
    vi.stubEnv("PATH", [host, replacement].join(delimiter));
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    expect(resolveHostGit({ packaged: false })?.path).toBe(selected);
    vi.mocked(accessSync).mockImplementation((file) => {
      if (file === selected) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    expect(resolveHostGit({ packaged: false })?.path).toBe(join(replacement, binary));
  });

  it.each(["cannot start", "rejects the required option"])("rediscovers when a cached file is replaced and %s", async (failure) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { resolveHostGit } = await import("../host-git-executable.js");
    const fixture = mkdtempSync(join(tmpdir(), "ave-replaced-git-"));
    try {
      const first = fs.mkdtempSync(join(fixture, "first-"));
      const second = fs.mkdtempSync(join(fixture, "second-"));
      const selected = join(first, binary);
      const fallback = join(second, binary);
      const staged = join(first, "replacement");
      writeFileSync(selected, "first fixture", { mode: 0o755 });
      writeFileSync(fallback, "second fixture", { mode: 0o755 });
      vi.stubEnv("PATH", [first, second].join(delimiter));
      vi.mocked(statSync).mockImplementation((file) => fs.statSync(file, { bigint: true }));
      expect(resolveHostGit({ packaged: false })?.path).toBe(selected);

      writeFileSync(staged, "replacement fixture with different size", { mode: 0o755 });
      renameSync(staged, selected);
      vi.mocked(execFileSync).mockImplementation((file, args) => {
        if (file !== selected) return "git version 2.56.0";
        if (failure === "cannot start") throw Object.assign(new Error("cannot start"), { code: "ENOEXEC" });
        if (Array.isArray(args) && args.includes("--no-lazy-fetch")) {
          throw Object.assign(new Error("unknown option"), { status: 129 });
        }
        return "git version 2.56.0";
      });
      expect(resolveHostGit({ packaged: false })?.path).toBe(fallback);
      expect(vi.mocked(execFileSync).mock.calls.map(([file]) => file)).toEqual(
        failure === "cannot start" ? [selected, selected, fallback] : [selected, selected, selected, fallback],
      );
    } finally {
      await cleanupTmpDir(fixture);
    }
  });

  it("changes executable identity after a same-size overwrite with the original mtime restored", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { executableIdentitySync } = await import("../host-git-executable.js");
    const fixture = mkdtempSync(join(tmpdir(), "ave-overwritten-git-"));
    const path = join(fixture, binary);
    const timestamp = new Date("2020-01-01T00:00:00Z");
    try {
      vi.mocked(statSync).mockImplementation((file) => fs.statSync(file, { bigint: true }));
      writeFileSync(path, "original", { mode: 0o755 });
      fs.utimesSync(path, timestamp, timestamp);
      const before = fs.statSync(path, { bigint: true });
      const identity = executableIdentitySync(path);
      expect(identity).not.toBeNull();

      // Retry if the filesystem records both writes in the same clock tick.
      await vi.waitFor(() => {
        writeFileSync(path, "modified");
        fs.utimesSync(path, timestamp, timestamp);
        expect(fs.statSync(path, { bigint: true }).ctimeNs).not.toBe(before.ctimeNs);
      });
      const after = fs.statSync(path, { bigint: true });
      expect(after).toMatchObject({ dev: before.dev, ino: before.ino, size: before.size, mtimeNs: before.mtimeNs });
      const overwrittenIdentity = executableIdentitySync(path);
      expect(overwrittenIdentity).not.toBeNull();
      expect(overwrittenIdentity).not.toBe(identity);
    } finally {
      await cleanupTmpDir(fixture);
    }
  });

  it("advances to the next candidate when a probe's stdout stays open past the deadline", async () => {
    const { discoverHostGitAsync } = await import("../host-git-executable.js");
    const { TOOL_TIMEOUT_POLICY } = await import("../tool-timeout-policy.js");
    const held = join(root, "held");
    const selected = join(host, binary);
    vi.stubEnv("PATH", [held, host].join(delimiter));
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    const heldChild = gitProbeChild(() => {});
    const heldSpawned = deferred<void>();
    vi.mocked(spawn).mockImplementationOnce(() => {
      heldSpawned.resolve();
      return heldChild;
    }).mockImplementationOnce(() => gitProbeChild((complete) => complete("git version 2.56.0")));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const discovery = discoverHostGitAsync(null);
      // Candidate checks before the spawn may need real I/O (darwin compares each candidate with the /usr/bin/git shim
      // through realpath), so advance the clock only once the probe deadline is armed.
      await heldSpawned.promise;
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.projectGitQueryMs);
      await expect(discovery).resolves.toMatchObject({ git: { path: selected } });
      expect(vi.mocked(spawn).mock.calls.map(([file]) => file)).toEqual([join(held, binary), selected]);
      expect(heldChild.stdout?.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 5_000);

  it("stops discovery when a check finishes after the deadline, before the next check starts", async () => {
    const { withHostGitRecovery } = await import("../host-git-executable.js");
    vi.stubEnv("PATH", host);
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const deadline = now + 5_000;
    let statsAtProbe = -1;
    vi.mocked(spawn).mockImplementation(() => gitProbeChild((complete) => {
      statsAtProbe = vi.mocked(statSync).mock.calls.length;
      now = deadline + 1;
      complete("git version 2.56.0");
    }));
    const use = vi.fn(async () => "used");
    try {
      await expect(withHostGitRecovery(null, use, deadline)).rejects.toMatchObject({ name: "TimeoutError", message: "Git discovery timed out" });
      expect(spawn).toHaveBeenCalledOnce();
      // The identity recheck that follows the probe never starts.
      expect(vi.mocked(statSync).mock.calls.length).toBe(statsAtProbe);
      expect(use).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])("rechecks identity across an awaited probe (second replacement: %s)", async (replaceAgain) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { discoverHostGitAsync } = await import("../host-git-executable.js");
    const fixture = mkdtempSync(join(tmpdir(), "ave-pending-git-"));
    const path = join(fixture, binary);
    const staged = join(fixture, "replacement");
    const started = deferred<() => void>();
    try {
      writeFileSync(path, "original", { mode: 0o755 });
      writeFileSync(staged, "replaced with a different identity", { mode: 0o755 });
      vi.stubEnv("PATH", fixture);
      vi.mocked(statSync).mockImplementation((file) => fs.statSync(file, { bigint: true }));
      vi.mocked(accessSync).mockImplementation((file) => {
        if (file !== path) throw new Error("missing fixture");
      });
      vi.mocked(spawn).mockImplementationOnce(() => gitProbeChild((complete) => {
        started.resolve(() => complete("git version 2.55.0"));
      })).mockImplementationOnce(() => gitProbeChild((complete) => {
        if (replaceAgain) {
          writeFileSync(staged, "third identity", { mode: 0o755 });
          renameSync(staged, path);
        }
        complete("git version 2.56.0");
      }));

      const first = discoverHostGitAsync(null);
      const second = discoverHostGitAsync(null);
      const finishProbe = await started.promise;
      renameSync(staged, path);
      finishProbe();
      const expected = replaceAgain ? null : { path, version: { text: "2.56.0" } };
      await expect(first).resolves.toMatchObject({ git: expected });
      await expect(second).resolves.toMatchObject({ git: expected });
      expect(vi.mocked(spawn).mock.calls.map(([file]) => file)).toEqual([path, path]);
    } finally {
      await cleanupTmpDir(fixture);
    }
  });

  it.each([
    { reason: "failed directory proof", layout: true, onPath: false },
    { reason: "failed directory proof with bundle and aliases on PATH", layout: true, onPath: true },
    { reason: "missing bundle layout with bundle and aliases on PATH", layout: false, onPath: true },
  ])("both callers select the same system executable after $reason", async ({ layout, onPath }) => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const { detectGitRuntime } = await import("../../marketplace/git/detect.js");
    const originalExecPath = process.execPath;
    const installer = join("C:/Ave", "git");
    const systemExecutable = "D:\\SystemGit\\git.exe";
    try {
      setProcessPlatform("win32");
      Object.defineProperty(process, "execPath", { value: join("C:/Ave", "Ave.exe") });
      vi.stubEnv("PATH", onPath ? "D:\\Hardlink;D:\\Junction;c:/ave/git/cmd;D:\\SystemGit" : "D:\\SystemGit");
      vi.mocked(existsSync).mockReturnValue(layout);
      vi.mocked(statSync).mockImplementation((file) => ({
        isFile: () => true, dev: 1n, ino: file === systemExecutable ? 2n : 1n,
      }) as ReturnType<typeof statSync>);
      const nativeReply = Buffer.from("relative");
      vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
        callback?.(null, nativeReply, Buffer.alloc(0));
        return {} as ReturnType<typeof execFile>;
      });
      vi.mocked(spawn).mockImplementation(() => gitProbeChild((complete) => complete("git version 2.56.0")));

      expect.soft(await detectGitRuntime(installer)).toMatchObject({ state: "ready", git: { kind: "system", path: systemExecutable } });
      expect.soft(resolveHostGit({ packaged: true })?.path).toBe(systemExecutable);
      expect(spawnSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      const asyncProbes = [...vi.mocked(execFile).mock.calls, ...vi.mocked(spawn).mock.calls].map(([file, args]) => [file, args]);
      const helper = join(root, "host-resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
      expect(asyncProbes).toEqual([
        ...(layout ? [[helper, ["--system-directory"]]] : []),
        [systemExecutable, ["--no-lazy-fetch", "--version"]],
      ]);
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath });
      setProcessPlatform(platform);
    }
  });

  it("uses system Git when the bundle fails qualification and keeps the bundle for ordinary discovery", async () => {
    const { discoverHostGitAsync, withHostGitRecovery } = await import("../host-git-executable.js");
    const installer = join("C:/Ave", "git");
    const bundled = join(installer, "cmd", "git.exe");
    const system = "D:\\SystemGit\\git.exe";
    setProcessPlatform("win32");
    vi.stubEnv("PATH", "D:\\SystemGit");
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync).mockImplementation((file) => ({
      isFile: () => file === bundled || file === system, dev: 1n, ino: file === system ? 2n : 1n,
    }) as ReturnType<typeof statSync>);
    vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
      callback?.(null, systemDirectoryReply("C:\\Windows\\System32").stdout, Buffer.alloc(0));
      return {} as ReturnType<typeof execFile>;
    });
    vi.mocked(spawn).mockImplementation(() => gitProbeChild((complete) => complete("git version 2.56.0")));
    const acceptsFloor = vi.fn(async ({ path }: { path: string }) => path === system);

    await expect(withHostGitRecovery(installer, async ({ git }) => git?.path, undefined, acceptsFloor)).resolves.toBe(system);
    expect(acceptsFloor.mock.calls.map(([git]) => git.path)).toEqual([bundled, system]);
    await expect(discoverHostGitAsync(installer)).resolves.toMatchObject({ git: { path: bundled } });
  });

  it("rejects a semicolon in the bundle directory before calling the helper", async () => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const originalExecPath = process.execPath;
    const install = join("C:/Ave;Test", "Ave.exe");
    Object.defineProperty(process, "execPath", { value: install });
    try {
      setProcessPlatform("win32");
      vi.stubEnv("PATH", "D:\\system");
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
      vi.mocked(accessSync).mockImplementation((file) => {
        if (file !== join("C:/Ave;Test", "git", "cmd", "git.exe")) throw new Error("missing");
      });
      expect(resolveHostGit({ packaged: true })).toBeNull();
      expect(resolveHostGit({ packaged: true })).toBeNull();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(vi.mocked(accessSync).mock.calls.filter(([path]) => path === "D:\\system\\git.exe")).toHaveLength(2);
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath });
    }
  });

  it("does not launch a macOS shim alias without the command line tools", async () => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    setProcessPlatform("darwin");
    vi.stubEnv("PATH", "/alias::.:/toolchain:bin");
    vi.mocked(statSync).mockImplementation((file) => ({
      isFile: () => true, dev: 1n, ino: file === "/toolchain/git" ? 2n : 1n,
    }) as ReturnType<typeof statSync>);
    vi.mocked(execFileSync).mockImplementation((file) => {
      if (file === "/usr/bin/xcode-select") throw new Error("missing tools");
      return "git version 2.56.0";
    });
    expect(resolveHostGit({ packaged: false })?.path).toBe("/toolchain/git");
    expect(vi.mocked(execFileSync).mock.calls.map(([file]) => file)).toEqual(["/usr/bin/xcode-select", "/toolchain/git"]);
    // An empty or relative entry would be read against the folder git runs in.
    expect(resolveHostGit({ packaged: false })?.options.env?.PATH).toBe("/alias:/toolchain");
  });

  it("rediscovers after the cached macOS shim guard fails", async () => {
    const { detectGitRuntime } = await import("../../marketplace/git/detect.js");
    setProcessPlatform("darwin");
    vi.stubEnv("PATH", "/alias:/toolchain");
    let installed = true;
    vi.mocked(statSync).mockImplementation((file) => {
      if (file === "/developer" && !installed) throw new Error("missing developer directory");
      return {
        isFile: () => file !== "/developer",
        isDirectory: () => file === "/developer",
        dev: 1n, ino: file === "/toolchain/git" ? 2n : 1n,
      } as ReturnType<typeof statSync>;
    });
    vi.mocked(spawn).mockImplementation((file) => gitProbeChild((complete) => {
      if (file === "/usr/bin/xcode-select") complete(installed ? "/developer\n" : "", installed ? 0 : 1);
      else complete("git version 2.56.0");
    }));

    await expect(detectGitRuntime(null)).resolves.toMatchObject({ git: { path: "/alias/git" } });
    await expect(detectGitRuntime(null)).resolves.toMatchObject({ git: { path: "/alias/git" } });
    expect(spawn).toHaveBeenCalledTimes(2);
    installed = false;
    await expect(detectGitRuntime(null)).resolves.toMatchObject({ git: { path: "/toolchain/git" } });
    expect(vi.mocked(spawn).mock.calls.map(([path]) => path)).toEqual([
      "/usr/bin/xcode-select", "/alias/git", "/usr/bin/xcode-select", "/toolchain/git",
    ]);
  });

  it("rejects Windows UNC and device PATH entries before filesystem probes", async () => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    setProcessPlatform("win32");
    vi.stubEnv("PATH", '\\\\example\\share;"//example/share;tools";\\\\?\\D:\\Tools;D:\\Tools');
    vi.mocked(accessSync).mockImplementation(() => { throw new Error("missing"); });
    expect(resolveHostGit({ packaged: false })).toBeNull();
    expect(vi.mocked(accessSync).mock.calls.map(([path]) => path)).toEqual([
      "D:\\Tools\\git.exe", "C:\\Program Files\\Git\\cmd\\git.exe",
    ]);
    expect(statSync).not.toHaveBeenCalled();
    expect(existsSync).not.toHaveBeenCalled();
  });

  it.each(["available", "unlaunchable", "unverified"])("selects Windows Git when the bundle is %s", async (bundle) => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const originalExecPath = process.execPath;
    Object.defineProperty(process, "execPath", { value: join("C:/Ave", "Ave.exe") });
    setProcessPlatform("win32");
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("PATH", "D:\\Tools\\Git\\cmd");
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    if (bundle === "unverified") vi.mocked(spawnSync).mockReturnValue(systemDirectoryReply("relative"));
    const bundled = join("C:/Ave", "git", "cmd", "git.exe");
    const system = "D:\\Tools\\Git\\cmd\\git.exe";
    vi.mocked(execFileSync).mockImplementation((file) => {
      if (file === bundled && bundle === "unlaunchable") throw new Error("unlaunchable");
      return "git version 2.56.0";
    });
    try {
      const expected = bundle === "available" ? bundled : system;
      expect.soft(resolveHostGit({ packaged: true })?.path).toBe(expected);
      expect.soft(resolveHostGit({ packaged: true })?.path).toBe(expected);
      expect(vi.mocked(execFileSync).mock.calls.map(([file]) => file)).toEqual(
        bundle === "unverified" ? [system] : bundle === "unlaunchable" ? [bundled, system] : [bundled],
      );
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath });
    }
  });

  it.each([
    { failure: "invalid helper reply", recovery: "the bundle" },
    { failure: "invalid helper reply", recovery: "system Git" },
    { failure: "probe timeout", recovery: "the bundle" },
    { failure: "unexpected version reply", recovery: "the bundle" },
  ])("bounds retries after $failure and discovers $recovery", async ({ failure, recovery }) => {
    const { resolveHostGit } = await import("../host-git-executable.js");
    const originalExecPath = process.execPath;
    Object.defineProperty(process, "execPath", { value: join("C:/Ave", "Ave.exe") });
    setProcessPlatform("win32");
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    const bundled = join("C:/Ave", "git", "cmd", "git.exe");
    const system = "D:\\Tools\\Git\\cmd\\git.exe";
    vi.stubEnv("PATH", "D:\\Tools\\Git\\cmd");
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync).mockImplementation((path) => ({ isFile: () => path === bundled }) as ReturnType<typeof statSync>);
    const helperFailed = failure === "invalid helper reply";
    const expectedProbes = helperFailed ? 0 : 1;
    if (helperFailed) vi.mocked(spawnSync).mockReturnValue(systemDirectoryReply("relative"));
    if (failure === "probe timeout") {
      vi.mocked(execFileSync).mockImplementation(() => {
        throw Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" });
      });
    } else {
      vi.mocked(execFileSync).mockReturnValue("unexpected output");
    }
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        expect(resolveHostGit({ packaged: true })).toBeNull();
      }
      expect.soft(spawnSync).toHaveBeenCalledTimes(1);
      expect.soft(execFileSync).toHaveBeenCalledTimes(expectedProbes);
      expect(vi.mocked(accessSync).mock.calls.filter(([candidate]) => candidate === system)).toHaveLength(4);
      if (recovery === "the bundle") {
        now.mockReturnValue(10_099);
        expect(resolveHostGit({ packaged: true })).toBeNull();
        expect.soft(spawnSync).toHaveBeenCalledTimes(1);
        expect.soft(execFileSync).toHaveBeenCalledTimes(expectedProbes);
        vi.mocked(spawnSync).mockReturnValue(systemDirectoryReply("C:\\Windows\\System32"));
        vi.mocked(execFileSync).mockReturnValue("git version 2.56.0");
        now.mockReturnValue(10_100);
        expect(resolveHostGit({ packaged: true })?.path).toBe(bundled);
        expect.soft(spawnSync).toHaveBeenCalledTimes(2);
        expect(execFileSync).toHaveBeenCalledTimes(expectedProbes + 1);
      } else {
        vi.mocked(statSync).mockImplementation((path) => ({ isFile: () => path === bundled || path === system }) as ReturnType<typeof statSync>);
        vi.mocked(execFileSync).mockReturnValue("git version 2.56.0");
        expect(resolveHostGit({ packaged: true })?.path).toBe(system);
        expect(spawnSync).toHaveBeenCalledTimes(1);
        expect(execFileSync).toHaveBeenCalledExactlyOnceWith(system, ["--no-lazy-fetch", "--version"], expect.anything());
      }
    } finally {
      now.mockRestore();
      Object.defineProperty(process, "execPath", { value: originalExecPath });
    }
  });

  it("uses the verified OS directory for both the bundled probe and project query", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { setIsPackaged } = await import("../../boot/dev-flags.js");
    const { discoverDirectoryInstructions } = await import("../../memory/project-agents-md.js");
    const { detectGitRuntime } = await import("../../marketplace/git/detect.js");
    const project = mkdtempSync(join(tmpdir(), "ave-git-query-"));
    const originalExecPath = process.execPath;
    const installRoot = join("C:/Ave", "git");
    const cwd = join(installRoot, "cmd");
    const bundled = join(cwd, "git.exe");
    const helper = join(root, "host-resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
    const systemRoot = "D:\\OperatingSystem";
    const systemDirectory = win32.join(systemRoot, "System32");
    try {
      actual.mkdirSync(join(project, ".git"));
      actual.mkdirSync(join(project, "src"));
      actual.writeFileSync(join(project, "src", "AGENTS.md"), "project instructions");
      setIsPackaged(true);
      setProcessPlatform("win32");
      Object.defineProperty(process, "execPath", { value: join("C:/Ave", "Ave.exe") });
      vi.stubEnv("SystemRoot", "X:\\UntrustedRoot");
      vi.stubEnv("windir", "Y:\\UntrustedWindows");
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", "1");
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockImplementation((path) => path === bundled
        ? { isFile: () => true } as ReturnType<typeof statSync>
        : path === cwd ? { isDirectory: () => true } as ReturnType<typeof statSync> : actual.statSync(path));
      vi.mocked(execFile).mockImplementation((_file, args, _options, callback) => {
        if (Array.isArray(args) && args.includes("--system-directory")) {
          callback?.(null, systemDirectoryReply(systemDirectory).stdout, Buffer.alloc(0));
        } else {
          callback?.(null, "", "");
        }
        return {} as ReturnType<typeof execFile>;
      });
      vi.mocked(spawn).mockImplementation(() => gitProbeChild((complete) => complete("git version 2.56.0")));

      await expect(discoverDirectoryInstructions(project, join("src", "file.ts"), new Set(), { homeDir: project })).resolves.toEqual([]);
      expect(await detectGitRuntime(installRoot)).toMatchObject({
        state: "ready", git: { kind: "installer", path: bundled, installer: { systemDirectory, systemRoot } },
      });
      const expectedOptions = {
        cwd,
        env: {
          PATH: [cwd, join(installRoot, "ucrt64", "bin"), join(installRoot, "usr", "bin"),
            systemDirectory, systemRoot].join(";"),
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          NoDefaultCurrentDirectoryInExePath: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "NUL",
          GIT_ALLOW_PROTOCOL: "",
        },
      };
      expect(execFileSync).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn).toHaveBeenNthCalledWith(1, bundled, ["--no-lazy-fetch", "--version"], expect.objectContaining(expectedOptions));
      expect.soft(spawn).toHaveBeenNthCalledWith(2, bundled, expect.arrayContaining(["check-ignore"]), expect.objectContaining(expectedOptions));
      expect(execFile).toHaveBeenCalledExactlyOnceWith(helper, ["--system-directory"], expect.objectContaining({
        shell: false,
        env: {
          HOMEDRIVE: "", HOMEPATH: "", LOGONSERVER: "", PATH: "", SYSTEMDRIVE: "", SYSTEMROOT: "",
          TEMP: "", USERDOMAIN: "", USERNAME: "", USERPROFILE: "", WINDIR: "", NODE_V8_COVERAGE: "",
        },
      }), expect.any(Function));
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath });
      setProcessPlatform(platform);
      await cleanupTmpDir(project);
    }
  });

  it("runs the bundled probe with a host-owned environment and no trace output", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const childProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const systemGit = requireFixtureGit(childProcess.spawnSync);

    const install = mkdtempSync(join(tmpdir(), "ave-git-probe-"));
    const trace = join(install, "trace.jsonl");
    const originalExecPath = process.execPath;
    const installRoot = join("C:/Ave", "git");
    const cwd = join(installRoot, "cmd");
    const safePath = process.env.PATH;
    try {
      const bundled = join(cwd, "git.exe");
      vi.mocked(accessSync).mockReset();
      vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
      vi.mocked(existsSync).mockReturnValue(true);
      setProcessPlatform("win32");
      Object.defineProperty(process, "execPath", { value: join("C:/Ave", "Ave.exe") });
      vi.stubEnv("SystemRoot", "C:\\Windows");
      vi.stubEnv("PATH", "D:\\untrusted;\\\\example\\share");
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", "1");
      vi.stubEnv("GIT_TRACE2_EVENT", trace);
      vi.stubEnv("GIT_TRACE", trace);
      vi.stubEnv("Git_Exec_Path", join(install, "other"));
      vi.mocked(execFileSync).mockImplementation((_file, _args, options) => {
        return childProcess.execFileSync(systemGit.path, ["--no-lazy-fetch", "--version"], {
          ...options,
          cwd: install,
          env: options?.env ?? { ...process.env, PATH: safePath },
          encoding: "utf8",
        });
      });
      const { resolveHostGit: discover } = await import("../host-git-executable.js");
      const selected = discover({ packaged: true });
      expect.soft(actual.existsSync(trace)).toBe(false);
      const expectedOptions = {
        cwd,
        env: {
          PATH: [cwd, join(installRoot, "ucrt64", "bin"), join(installRoot, "usr", "bin"),
            win32.join("C:\\Windows", "System32"), "C:\\Windows"].join(";"),
          SystemRoot: "C:\\Windows",
          WINDIR: "C:\\Windows",
          NoDefaultCurrentDirectoryInExePath: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "NUL",
          GIT_ALLOW_PROTOCOL: "",
        },
      };
      expect(selected?.path).toBe(bundled);
      expect(Object.keys(selected?.options.env ?? {}).sort()).toEqual(Object.keys(expectedOptions.env).sort());
      expect(selected?.options).toEqual(expectedOptions);
      expect(execFileSync).toHaveBeenCalledWith(bundled, ["--no-lazy-fetch", "--version"], expect.objectContaining(expectedOptions));
    } finally {
      Object.defineProperty(process, "execPath", { value: originalExecPath });
      setProcessPlatform(platform);
      await cleanupTmpDir(install);
    }
  });
});
