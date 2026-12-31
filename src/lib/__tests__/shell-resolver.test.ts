import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
}));

vi.mock("../../shared/host-program-path.js", () => ({
  findHostProgram: vi.fn(),
}));

import { execFileSync } from "node:child_process";
import { findHostProgram } from "../../shared/host-program-path.js";
import { runBoundedProbe } from "../bounded-probe.js";
import { getCachedBashInterpreter, getBootBashCapabilities, prepareWindowsBashAtBoot, resolveShell, ShellMismatchError, __resetShellResolverCache } from "../shell-resolver.js";

const boot = vi.hoisted(() => ({ inode: 1n }));
vi.mock("../bounded-probe.js", () => ({ runBoundedProbe: vi.fn() }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => String(args[0]).endsWith("bash.exe")
      ? { isFile: () => true, ino: boot.inode, dev: 1n, size: 2n, mtimeNs: 3n, ctimeNs: 4n }
      : fs.statSync(...args),
  };
});

const onPath = (programs: Record<string, string>) => {
  vi.mocked(findHostProgram).mockImplementation((name) => programs[name] ?? null);
};

beforeEach(() => {
  vi.stubEnv("SystemRoot", "C:\\Windows");
  onPath({ sh: "/usr/bin/sh" });
});

afterEach(() => {
  __resetShellResolverCache();
  boot.inode = 1n;
  vi.mocked(runBoundedProbe).mockReset();
  vi.mocked(execFileSync).mockReset();
  vi.mocked(findHostProgram).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("shell-resolver", () => {
  it.each(["success", "route lost", "aborted", "reset", "replaced", "no facts"])(
    "only publishes current Windows Bash results after asynchronous checks (%s)", async (event) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const controller = new AbortController();
      let current = true;
      vi.mocked(runBoundedProbe).mockImplementationOnce(async () => {
        expect(getCachedBashInterpreter()).toBeUndefined();
        if (event === "reset") __resetShellResolverCache();
        if (event === "route lost") current = false;
        if (event === "aborted") controller.abort();
        if (event === "replaced") boot.inode++;
        return event === "no facts" ? "__ave_shell_ok__\0truncated" : "__ave_shell_ok__\0parent\0AB가😀\0";
      });
      await prepareWindowsBashAtBoot(controller.signal, () => current);
      expect(execFileSync).not.toHaveBeenCalled();
      expect(runBoundedProbe).toHaveBeenCalledOnce();
      const shell = getCachedBashInterpreter();
      if (event !== "success" && event !== "no facts") {
        expect(shell).toBeUndefined();
        return;
      }
      expect(shell?.windowsFlavor).toBe("msys");
      const [command, args, options] = vi.mocked(runBoundedProbe).mock.calls[0];
      expect(command).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
      expect(args[1]).toContain('test -n "$BASH_VERSION"');
      expect(args[1]).toContain("|| exit 1; AVE_PROBE_VALUE=parent");
      expect(args[0]).toBe("-c");
      expect(options).toMatchObject({ maxBytes: 4096, timeout: 20_000, windowsHide: true });
      expect(options.env?.PWD).toBeUndefined();
      const env = options.env as Record<string, string>;
      expect(getBootBashCapabilities(command, shell?.fileStamp, env)).toEqual(
        event === "success" ? { unicodeEscapes: true, prefixAssignmentRhs: "incoming" } : undefined);
      expect(getBootBashCapabilities(command, shell?.fileStamp, { ...env, LANG: "other-locale" })).toBeUndefined();
    },
  );
  it.each([
    ["finds a shell", "during"], ["fails", "during"], ["fails", "before"],
  ])("publishes the checked Bash when another lookup %s %s the boot check", async (outcome, when) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(execFileSync).mockImplementation((_command, args) => {
      if (outcome === "fails") throw new Error("timed out");
      return Buffer.from(String(args?.[1]).includes("__ave_shell_ok__") ? "__ave_shell_ok__" : "MINGW64_NT");
    });
    const lookup = () => {
      if (outcome === "fails") expect(() => resolveShell("bash")).toThrow(ShellMismatchError);
      else resolveShell("bash");
      expect(getCachedBashInterpreter()).toBeUndefined();
    };
    if (when === "before") lookup();
    vi.mocked(runBoundedProbe).mockImplementationOnce(async () => {
      if (when === "during") lookup();
      return "__ave_shell_ok__\0parent\0AB가😀\0";
    });
    await prepareWindowsBashAtBoot();
    const checked = getCachedBashInterpreter();
    expect(checked).toMatchObject({ windowsFlavor: "msys", fileStamp: expect.any(String) });
    expect(resolveShell("bash").cmd).toBe(checked?.cmd);
  });

  it("keeps a failed boot check final", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(runBoundedProbe).mockRejectedValue(new Error("timed out"));
    await prepareWindowsBashAtBoot();
    const checks = vi.mocked(runBoundedProbe).mock.calls.length;
    await prepareWindowsBashAtBoot();
    expect(runBoundedProbe).toHaveBeenCalledTimes(checks);
    expect(getCachedBashInterpreter()).toBeUndefined();
    expect(() => resolveShell("bash")).toThrow(ShellMismatchError);
  });

  it("does not start a boot probe when startup is already cancelled", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    await prepareWindowsBashAtBoot(AbortSignal.abort());
    expect(runBoundedProbe).not.toHaveBeenCalled();
    expect(getCachedBashInterpreter()).toBeUndefined();
  });

  it("does not prequalify a PATH Bash or accept facts without the exact qualification marker", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const executable = "C:\\alt\\bin\\bash.exe";
    onPath({ bash: executable });
    vi.mocked(runBoundedProbe)
      .mockResolvedValueOnce("__ave_shell_ok__wrong\0parent\0AB가😀\0")
      .mockRejectedValueOnce(new Error("not installed"))
      .mockResolvedValueOnce("__ave_shell_ok__")
      .mockResolvedValueOnce("MSYS_NT")
      .mockResolvedValueOnce("child\0AB가😀\0");
    await prepareWindowsBashAtBoot();
    const calls = vi.mocked(runBoundedProbe).mock.calls;
    expect(calls).toHaveLength(5);
    expect(calls[2][0]).toBe(executable);
    expect(calls[2][1][1]).not.toContain("AVE_PROBE_RHS");
    expect(calls[3][1]).toEqual(["-c", "uname -s"]);
    expect(calls[4][1][1]).toContain("AVE_PROBE_RHS");
    const shell = getCachedBashInterpreter();
    expect(shell?.cmd).toBe(executable);
    expect(getBootBashCapabilities(executable, shell?.fileStamp, calls[4][2].env as Record<string, string>))
      .toEqual({ unicodeEscapes: true, prefixAssignmentRhs: "sequential" });
  });

  it("looks up sh and bash on PATH only, never through a command-line lookup or a bare name", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    onPath({});
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("unavailable"); });
    expect(() => resolveShell()).toThrow(ShellMismatchError);
    expect(findHostProgram).toHaveBeenCalledWith("sh");
    expect(findHostProgram).toHaveBeenCalledWith("bash");
    expect(vi.mocked(execFileSync).mock.calls.every(([cmd]) => /^[A-Za-z]:\\/u.test(String(cmd)) && !/where/iu.test(String(cmd)))).toBe(true);
  });
  it("returns the absolute sh found on PATH on Windows", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32" as NodeJS.Platform);
    onPath({ sh: "D:\\Runtime\\sh.exe" });
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      if (String(cmd).includes("C:\\Program Files\\Git\\")) {
        throw new Error("not installed");
      }
      if (cmd === "D:\\Runtime\\sh.exe" && args[1] === "printf __ave_shell_ok__") {
        return "__ave_shell_ok__";
      }
      if (cmd === "D:\\Runtime\\sh.exe" && args[1] === "uname -s") {
        return "MSYS_NT";
      }
      throw new Error("unexpected command");
    });

    const shell = resolveShell();
    expect(shell.cmd).toBe("D:\\Runtime\\sh.exe");
    expect(shell.shellArgs("echo hi")).toEqual(["-c", "echo hi"]);
    expect(shell.windowsFlavor).toBe("msys");
  });

  it("prefers Git for Windows sh over the WSL bash launcher", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32" as NodeJS.Platform);
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      if (cmd === "C:\\Program Files\\Git\\usr\\bin\\sh.exe" && args[1] === "printf __ave_shell_ok__") {
        return "__ave_shell_ok__";
      }
      if (cmd === "C:\\Program Files\\Git\\usr\\bin\\sh.exe" && args[1] === "uname -s") {
        return "MINGW64_NT";
      }
      throw new Error("unexpected command");
    });

    const shell = resolveShell();

    expect(shell.cmd).toBe("C:\\Program Files\\Git\\usr\\bin\\sh.exe");
    expect(shell.shellArgs("echo hi")).toEqual(["-c", "echo hi"]);
    expect(shell.windowsFlavor).toBe("msys");
  });

  it("falls back to bash on Windows when sh is missing", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32" as NodeJS.Platform);
    onPath({ bash: "D:\\Runtime\\bash.exe" });
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      if (String(cmd).includes("C:\\Program Files\\Git\\")) {
        throw new Error("not installed");
      }
      if (cmd === "D:\\Runtime\\bash.exe" && args[1] === "printf __ave_shell_ok__") {
        return "__ave_shell_ok__";
      }
      if (cmd === "D:\\Runtime\\bash.exe" && args[1] === "uname -s") {
        return "MINGW64_NT";
      }
      throw new Error("unexpected command");
    });

    const shell = resolveShell();
    expect(shell.cmd).toBe("D:\\Runtime\\bash.exe");
    expect(shell.shellArgs("echo hi")).toEqual(["-lc", "echo hi"]);
    expect(shell.windowsFlavor).toBe("msys");
  });

  it("ignores an env-redirected Program Files root; a drive root is user-writable by default", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    // A non-admin can set these process-env vars and create a folder at a drive root (Authenticated
    // Users may create subdirectories at C:\ by default), so an env-derived root would be attacker
    // controllable. The shell roots stay hardcoded and admin-owned by construction: no D:\evil candidate.
    for (const key of ["ProgramW6432", "ProgramFiles"]) vi.stubEnv(key, "D:\\evil");
    vi.stubEnv("ProgramFiles(x86)", "D:\\evil (x86)");
    vi.mocked(execFileSync).mockImplementation((cmd) => {
      if (cmd === "C:\\Program Files\\Git\\bin\\bash.exe") return "__ave_shell_ok__";
      throw new Error("not installed");
    });

    const shell = resolveShell("bash");

    expect(shell.cmd).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(vi.mocked(execFileSync).mock.calls.every(([cmd]) => !/^d:\\evil/i.test(String(cmd)))).toBe(true);
  });

  it("returns the absolute sh found on PATH on POSIX", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux" as NodeJS.Platform);

    const shell = resolveShell();

    expect(shell.cmd).toBe("/usr/bin/sh");
    expect(findHostProgram).toHaveBeenCalledWith("sh");
    expect(shell.shellArgs("echo hi")).toEqual(["-c", "echo hi"]);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("refuses POSIX sh missing from PATH instead of returning the bare name", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux" as NodeJS.Platform);
    onPath({});
    expect(() => resolveShell()).toThrow(ShellMismatchError);
  });

  it("resolves Bash separately from the generic POSIX dialect", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(execFileSync).mockReturnValue("__ave_shell_ok__");
    expect(resolveShell().cmd).toBe("/usr/bin/sh");
    const bash = resolveShell("bash");
    expect(bash.cmd).toBe("/bin/bash");
    expect(bash.shellArgs("echo hi")).toEqual(["-c", "echo hi"]);
    expect(resolveShell("bash")).toBe(bash);
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(resolveShell().cmd).toBe("/usr/bin/sh");
  });

  it("reports missing Bash without falling back to sh or poisoning POSIX resolution", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("missing executable"); });
    expect(() => resolveShell("bash")).toThrow(/requires Bash/);
    expect(() => resolveShell("bash")).toThrow(ShellMismatchError);
    expect(execFileSync).toHaveBeenCalledTimes(2);
    expect(resolveShell().cmd).toBe("/usr/bin/sh");
  });

  it("rejects executables that do not prove the Bash dialect", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(execFileSync).mockReturnValue("");
    expect(() => resolveShell("bash")).toThrow(/requires Bash/);
  });

  it("selects a Windows Bash executable even when generic sh is available", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(execFileSync).mockReturnValue("__ave_shell_ok__");
    expect(resolveShell().cmd).toMatch(/sh\.exe$/);
    const bash = resolveShell("bash");
    expect(bash.cmd).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(bash.windowsFlavor).toBe("msys");
    expect(bash.shellArgs("echo hi")).toEqual(["-c", "echo hi"]);
    expect(execFileSync).toHaveBeenLastCalledWith(bash.cmd,
      ["-c", expect.stringContaining("<<<")], expect.any(Object));
  });

  it("pins and probes the absolute Bash path found on PATH", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const executable = "D:\\Shell Runtime\\bash.exe";
    onPath({ bash: executable });
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      if (cmd !== executable) throw new Error("not installed");
      return Array.isArray(args) && args[1] === "uname -s" ? "MSYS_NT" : "__ave_shell_ok__";
    });

    const shell = resolveShell("bash");
    expect(shell.cmd).toBe(executable);
    expect(shell.windowsFlavor).toBe("msys");
    expect(execFileSync).toHaveBeenCalledWith(executable,
      ["-c", expect.stringContaining("<<<")], expect.any(Object));
    expect(execFileSync).toHaveBeenCalledWith(executable,
      ["-c", "uname -s"], expect.any(Object));
    expect(vi.mocked(execFileSync).mock.calls.some(([cmd]) => cmd === "bash")).toBe(false);
    expect(resolveShell("bash")).toBe(shell);
  });

  it("refuses Windows Bash missing from PATH without probing a bare command", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    onPath({});
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("not installed"); });
    expect(() => resolveShell("bash")).toThrow(/bash was not found on PATH/);
    expect(vi.mocked(execFileSync).mock.calls.some(([cmd]) => cmd === "bash" || cmd === "sh")).toBe(false);
  });

  it.each([
    { platform: "linux", dialect: "bash", executable: "/bin/bash", lookup: "bash" },
    { platform: "win32", dialect: "bash", executable: "D:\\Runtime\\bash.exe", lookup: "bash" },
    { platform: "win32", dialect: "posix", executable: "D:\\Runtime\\sh.exe", lookup: "sh" },
  ] as const)("filters every $platform $dialect probe environment", ({ platform, dialect, executable, lookup }) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.stubEnv("OPENAI_API_KEY", "sentinel-provider-secret");
    vi.stubEnv("AVE_INTERNAL_SECRET", "sentinel-host-secret");
    vi.stubEnv("BASH_ENV", "/sentinel-startup-script");
    vi.stubEnv("PATH", "sentinel-runtime-path");
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("USERPROFILE", "sentinel-user-profile");
    vi.stubEnv("LANG", "sentinel-locale");
    onPath({ [lookup]: executable });
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      if (cmd !== executable) throw new Error("not installed");
      return Array.isArray(args) && args[1] === "uname -s" ? "MSYS_NT" : "__ave_shell_ok__";
    });

    expect(resolveShell(dialect).cmd).toBe(executable);
    if (platform === "win32") {
      expect(findHostProgram).toHaveBeenCalledWith(lookup);
      expect(execFileSync).toHaveBeenCalledWith(executable, ["-c", "uname -s"], expect.any(Object));
    }
    for (const [, , options] of vi.mocked(execFileSync).mock.calls) {
      const env = (options as { env?: NodeJS.ProcessEnv }).env;
      expect(env).toBeDefined();
      expect(env?.OPENAI_API_KEY).toBeUndefined();
      expect(env?.AVE_INTERNAL_SECRET).toBeUndefined();
      expect(env?.BASH_ENV).toBeUndefined();
      expect(env?.PATH).toBe("sentinel-runtime-path");
      expect(env?.SystemRoot).toBe("C:\\Windows");
      expect(env?.USERPROFILE).toBe("sentinel-user-profile");
      expect(env?.LANG).toBe("sentinel-locale");
    }
  });

  it("ShellMismatchError exposes a stable code", () => {
    expect(new ShellMismatchError("x").code).toBe("SHELL_MISMATCH");
  });
});
