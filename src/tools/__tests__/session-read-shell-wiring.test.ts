vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import "../../__tests__/support/trusted-powershell.js";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getBuiltinShellSessionReadPolicy, getDefaultSensitiveReadDenyPaths, getDefaultSensitiveWriteDenyPaths } from "../../permissions/os-sandbox.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  getHostShellExecutionPlan,
  setContainerShellSubstrate,
  setActiveSandboxCapability,
  setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { getConfiguredSessionReadPolicy } from "../../permissions/sensitive-paths.js";
import { sessionStorePath } from "../../shared/session-store-path.js";
import { prepareMxcPosixShellLaunch } from "../mxc-posix-shell-launch.js";
import { PowerShellTool, spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";

vi.mock("../mxc-posix-shell-launch.js", () => ({
  prepareMxcPosixShellLaunch: vi.fn(async () => { throw new Error("fixture container boundary"); }),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...await importOriginal<typeof import("node:child_process")>(),
    spawn: vi.fn((executable: string) => {
      if (executable !== "/opt/microsoft/powershell/7/pwsh") throw new Error("Unexpected fixture subprocess");
      const parser = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      parser.stdin.on("finish", () => {
        parser.stdout.end(Buffer.from(JSON.stringify({
          errors: [], redirections: [], unsupported: [], members: [],
          commands: [{ name: "Write-Output", text: "Write-Output fixture", arguments: [
            { kind: "literal", value: "Write-Output", text: "Write-Output" },
            { kind: "literal", value: "fixture", text: "fixture" },
          ] }],
        })));
        parser.emit("close", 0);
      });
      return parser;
    }),
  };
});

const hostPlatform = process.platform;
let root: string;
let cwd: string;
let profile: string;
let sessions: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "session-shell-wiring-")));
  cwd = join(root, "workspace");
  profile = join(root, "configured-profile");
  sessions = sessionStorePath(profile);
  mkdirSync(cwd); mkdirSync(sessions, { recursive: true });
  vi.stubEnv("HOME", root);
  vi.stubEnv("AVE_HOME", profile);
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({
    kind: "os-sandbox", confidence: "verified", platform: process.platform,
    reason: "Controlled holder fixture",
    confines: { filesystem: true, process: true, network: true },
  });
  setShellSandboxRequestedAtBoot(true);
  vi.clearAllMocks();
});
afterEach(async () => {
  setProcessPlatform(hostPlatform);
  if (hostPlatform === "darwin" || hostPlatform === "linux") {
    setContainerShellSubstrate("linux", { state: "unavailable", reason: "shell-start-failed" });
    setContainerShellSubstrate("darwin", { state: "unavailable", reason: "shell-start-failed" });
  }
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

async function invoke(dialect: "bash" | "powershell", extraAllowedDirectories: readonly string[] = []) {
  if (dialect === "bash") {
    const command = "printf fixture";
    const platform = process.platform;
    if (platform !== "linux" && platform !== "darwin") throw new Error("Expected a POSIX holder");
    setContainerShellSubstrate(platform, { state: "available" });
    return spawnWithSandbox(command, cwd, [cwd, ...extraAllowedDirectories], 5, prepareSandboxFixture(command, cwd), undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, getHostShellExecutionPlan());
  }
  return new PowerShellTool().execute({ command: "Write-Output fixture", timeoutSeconds: 5 }, {
    cwd, extraAllowedDirectories, blockReadsOutsideWorkingDirectories: true, metadata: {},
    hostShellExecutionPlan: getHostShellExecutionPlan("default", "hook"),
  });
}

function lastHolderInput() {
  const input = vi.mocked(prepareMxcPosixShellLaunch).mock.lastCall?.[0];
  if (input === undefined) throw new Error("Expected a prepared holder");
  return input;
}

describe.skipIf(process.platform === "win32")("saved-session native shell policy wiring", () => {
  it("keeps ancestor write scope and broad HOME reads", async () => {
    const ancestor = dirname(root);
    const alias = join(root, "ancestor-link");
    symlinkSync(ancestor, alias);
    await invoke("bash", [ancestor, alias]);
    const filesystem = lastHolderInput();
    expect(filesystem.allowWrite).toContain(ancestor);
    expect(filesystem.allowRead).toContain(ancestor);
    expect(filesystem.allowRead.some((path) => realpathSync(path) === realpathSync(alias))).toBe(true);
    expect(filesystem.allowRead).toContain(cwd);
    expect(filesystem.allowRead).toContain(sessions);
    expect(filesystem.denyRead).not.toContain(root);
    expect(getDefaultSensitiveWriteDenyPaths()).toContain(sessions);
  });

  it.each(["linux", "darwin"] as const)("keeps protected reads denied on %s even with a write request", async (platform) => {
    const protectedRoot = join(root, ".ssh", "work"); mkdirSync(protectedRoot, { recursive: true });
    const ordinary = join(root, "ordinary"); mkdirSync(ordinary);
    setProcessPlatform(platform);
    await invoke("bash", [protectedRoot, ordinary]);
    const filesystem = lastHolderInput();
    expect(filesystem.denyRead).toContain(join(root, ".ssh"));
    expect(filesystem.allowRead).not.toContain(protectedRoot);
    expect(filesystem.allowWrite).toEqual(expect.arrayContaining([cwd, ordinary]));
  });

  it("pairs the configured read grant with nested exclusions and write protection", async () => {
    const result = await invoke("bash");
    expect(result.output).toContain("fixture container boundary");
    expect(prepareMxcPosixShellLaunch).toHaveBeenCalledTimes(1);
    const filesystem = lastHolderInput();
    expect(filesystem.allowRead).toContain(sessions);
    expect(filesystem.allowRead).not.toContain(profile);
    expect(filesystem.floorPierces).toEqual([sessions]);
    expect(filesystem.allowWrite).not.toContain(sessions);
    expect(getDefaultSensitiveWriteDenyPaths()).toContain(sessions);
    expect(filesystem.denyRead).not.toContain(sessions);
    expect(getDefaultSensitiveReadDenyPaths()).toContain(sessions);
    expect(filesystem.denyRead).toEqual(expect.arrayContaining([
      join(profile, "secrets"), join(profile, "audit"), join(profile, "routine"),
      `${sessions}/**/.ssh`, `${sessions}/**/.env`,
    ]));
    const policy = getBuiltinShellSessionReadPolicy();
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.allowRead)).toBe(true);
    expect(Object.isFrozen(policy.denyRead)).toBe(true);
    expect(filesystem.denyRead).toEqual(expect.arrayContaining([...policy.denyRead]));
    const sandboxHome = filesystem.allowWrite?.find((path) => path.includes("ave-sandbox-home-"));
    if (sandboxHome === undefined) throw new Error("The holder did not receive its isolated HOME");
    expect(existsSync(sandboxHome)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("grants nothing when the sessions directory escapes through a link", async () => {
    const outside = join(root, "ungranted"); mkdirSync(outside);
    rmdirSync(sessions); symlinkSync(outside, sessions);
    expect(getConfiguredSessionReadPolicy()).toEqual({ allowRead: [], denyRead: [] });
    const result = await invoke("bash");
    expect(result.output).toContain("fixture container boundary");
    const filesystem = lastHolderInput();
    expect(filesystem.allowRead).not.toContain(sessions);
    expect(filesystem.allowRead).not.toContain(outside);
    expect(filesystem.floorPierces).toEqual([]);
    expect(filesystem.allowRead).not.toContain(profile);
    expect(getDefaultSensitiveWriteDenyPaths()).toContain(sessions);
  });

  it("refuses PowerShell with a macOS hook plan and no shell permit", async () => {
    setProcessPlatform("darwin");
    const result = await invoke("powershell");
    expect(result.output).toContain("one-shot host approval permit");
    expect(prepareMxcPosixShellLaunch).not.toHaveBeenCalled();
  });

  it("chooses the proved macOS container for a PowerShell shell tool", async () => {
    setProcessPlatform("darwin");
    setContainerShellSubstrate("darwin", { state: "available" });
    const result = await new PowerShellTool().execute({ command: "Write-Output fixture", timeoutSeconds: 5 }, {
      cwd, extraAllowedDirectories: [], blockReadsOutsideWorkingDirectories: true, metadata: {},
    });
    expect(result.output).toContain("fixture container boundary");
    expect(prepareMxcPosixShellLaunch).toHaveBeenCalledWith(expect.objectContaining({
      cwd, allowRead: expect.arrayContaining([cwd, sessions]), floorPierces: [sessions],
      commandLine: expect.stringContaining("Write-Output fixture"),
    }), expect.anything());
  });

  it("keeps a protected alias of the session root outside the builtin exception", () => {
    const protectedAlias = join(profile, "certs");
    symlinkSync(sessions, protectedAlias);
    const policy = getBuiltinShellSessionReadPolicy();
    expect(policy.allowRead).toEqual([]);
    expect(policy.denyRead).toContain(sessions);
    expect(policy.denyRead).toContain(protectedAlias);
  });

  it("preserves both runtime-key spellings while granting ordinary saved-history reads", () => {
    const key = join(sessions, "key-material"); writeFileSync(key, "synthetic-key-fixture");
    const alias = join(root, "runtime-key"); symlinkSync(key, alias);
    vi.stubEnv("AVE_SECRET_KEY_FILE", alias);
    const policy = getBuiltinShellSessionReadPolicy();
    expect(policy.allowRead).toContain(sessions);
    expect(policy.denyRead).toEqual(expect.arrayContaining([key, alias]));
  });
});
