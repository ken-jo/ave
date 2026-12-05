vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { EventEmitter, once } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { liveEgressInvocationCount } from "../egress-invocations.js";
import { installProgramsOnPath, withPlantedProgram } from "../../__tests__/support/planted-program.js";

const spawnMock = vi.fn();
const trackMock = vi.fn();
const admissionMock = vi.fn();
const consentMock = vi.fn<(options?: Parameters<typeof import("../asrt-sandbox.js").assertExtensionStartAllowed>[0]) => void>();
const sandboxActiveMock = vi.fn<() => boolean>();
const EGRESS_OWNER = { kind: "worker", role: "worker", pluginId: "x", instanceId: "main" } as const;

vi.mock("../asrt-sandbox.js", () => ({
  assertExtensionStartAllowed: (options?: Parameters<typeof import("../asrt-sandbox.js").assertExtensionStartAllowed>[0]) => consentMock(options),
  isPluginWorkerConfinementActive: () => sandboxActiveMock(),
}));
vi.mock("../../main/managed-child-processes.js", () => ({
  assertManagedChildProcessAdmissionOpen: (label: string) => admissionMock(label),
  trackManagedChildProcess: (child: unknown, opts: unknown) => trackMock(child, opts),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const { spawnConfinedChild, spawnMxcConfinedChild } = await import("../confined-child.js");

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  return child;
}

beforeEach(async () => {
  const sandbox = await vi.importActual<typeof import("../asrt-sandbox.js")>("../asrt-sandbox.js");
  consentMock.mockReset().mockImplementation(sandbox.assertExtensionStartAllowed);
  sandboxActiveMock.mockReset();
  sandboxActiveMock.mockReturnValue(true);
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => fakeChild());
  trackMock.mockReset();
  admissionMock.mockReset();
});

const hostPlatform = process.platform;
afterEach(() => setProcessPlatform(hostPlatform));

it.each(["darwin", "linux", "win32", "freebsd"] as const)("refuses to claim confinement for an ordinary launch on %s", async platform => {
  setProcessPlatform(platform);
  await expect(spawnConfinedChild({
    command: process.execPath, args: [], label: "worker:x:main",
    grantMode: "allow-list", egressOwner: EGRESS_OWNER, baseEnv: {},
  })).rejects.toMatchObject({ code: "native-entry-required" });
  expect(spawnMock).not.toHaveBeenCalled();
});

it("refuses to start the retired helper in a Windows container", async () => {
  setProcessPlatform("win32");
  await expect(spawnMxcConfinedChild({
    command: "C:/fixture/SRT-WIN.EXE", args: [], label: "worker:x:main",
    egressOwner: EGRESS_OWNER, baseEnv: {}, cwd: "C:/fixture", home: "C:/fixture/home", temp: "C:/fixture/temp",
    filesystemOwnership: { readRoots: [], writeRoots: [], hostStorageRoots: [] }, holder: {},
  })).rejects.toMatchObject({ code: "srt-win-integrity-mismatch" });
  expect(consentMock).not.toHaveBeenCalled();
  expect(spawnMock).not.toHaveBeenCalled();
});

describe("Windows ordinary child admission", () => {
  it("refuses a confined start even with the legacy shell options present", async () => {
    setProcessPlatform("win32");
    await expect(spawnConfinedChild({
      command: process.execPath, args: [], label: "worker:x:main",
      grantMode: "deny-only", egressOwner: EGRESS_OWNER, baseEnv: {},
      windowsShell: "cmd", windowsCommandLineEnv: { FIXTURE: "value" },
    })).rejects.toMatchObject({ code: "native-entry-required" });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("ordinary child launch admission", () => {
  const spec = () => ({
    egressOwner: EGRESS_OWNER, command: process.execPath, args: ["--version"],
    label: "worker:x:main", grantMode: "deny-only" as const, baseEnv: {},
  });

  it("validates at entry and again after the asynchronous authority refresh", async () => {
    sandboxActiveMock.mockReturnValue(false);
    const refreshed = deferred<void>();
    const assertStillValid = vi.fn();
    const starting = spawnConfinedChild({ ...spec(), assertStillValid, refreshStillValid: () => refreshed.promise });
    expect(assertStillValid).toHaveBeenCalledOnce();
    expect(spawnMock).not.toHaveBeenCalled();
    refreshed.resolve();
    await expect(starting).resolves.toMatchObject({ confinement: "unconfined" });
    expect(assertStillValid).toHaveBeenCalledTimes(2);
    expect(admissionMock).toHaveBeenCalledWith("worker:x:main");
    expect(trackMock).toHaveBeenCalledWith(expect.anything(), { label: "worker:x:main" });
  });

  it("does not start after refresh invalidates the launch", async () => {
    sandboxActiveMock.mockReturnValue(false);
    const refresh = deferred<void>();
    let current = true;
    const starting = spawnConfinedChild({
      ...spec(), refreshStillValid: () => refresh.promise,
      assertStillValid: () => { if (!current) throw new Error("Launch permission revoked"); },
    });
    current = false;
    refresh.resolve();
    await expect(starting).rejects.toThrow("Launch permission revoked");
    expect(spawnMock).not.toHaveBeenCalled();
    expect(trackMock).not.toHaveBeenCalled();
  });

  it("refuses a rejected authority refresh before process admission", async () => {
    sandboxActiveMock.mockReturnValue(false);
    const refreshStillValid = vi.fn(async () => { throw new Error("Authority lookup rejected"); });
    await expect(spawnConfinedChild({ ...spec(), refreshStillValid })).rejects.toThrow("Authority lookup rejected");
    expect(refreshStillValid).toHaveBeenCalledOnce();
    expect(admissionMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("spends extension consent only at process creation and refuses if it was withdrawn after refresh", async () => {
    sandboxActiveMock.mockReturnValue(false);
    const grant = { key: "worker:x:main", identity: "fixture", authority: undefined };
    const refreshStillValid = vi.fn(async () => {});
    consentMock.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Consent withdrawn"); });
    await expect(spawnConfinedChild({ ...spec(), extensionStart: grant, refreshStillValid })).rejects.toThrow("Consent withdrawn");
    expect(consentMock).toHaveBeenNthCalledWith(1, { start: { ...grant, spend: false } });
    expect(consentMock).toHaveBeenNthCalledWith(2, { start: { ...grant, spend: true } });
    expect(refreshStillValid.mock.invocationCallOrder[0]).toBeLessThan(consentMock.mock.invocationCallOrder[1] ?? 0);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(trackMock).not.toHaveBeenCalled();
  });

  it.each(["darwin", "linux", "win32"] as const)("passes arguments and streams directly on %s", async platform => {
    setProcessPlatform(platform);
    sandboxActiveMock.mockReturnValue(false);
    const child = Object.assign(fakeChild(), { stdin: new PassThrough(), stdout: new PassThrough() });
    spawnMock.mockReturnValueOnce(child);
    const command = platform === "win32" ? "C:/fixture/node.exe" : "/fixture/node";
    const argv = ["a path with spaces", 'say "hello"', "%PATH%"];
    const cwd = tmpdir();
    const onSpawn = vi.fn();
    const started = await spawnConfinedChild({
      ...spec(), command, args: argv, cwd, stdio: ["pipe", "pipe", "pipe"], windowsStdio: "relay", onSpawn,
      baseEnv: { HOME: "prior-home", KEEP: "yes" }, extraEnv: { HOME: "child-home" },
    });
    expect(spawnMock).toHaveBeenCalledExactlyOnceWith(command, argv, {
      cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      env: { HOME: "child-home", KEEP: "yes" },
    });
    expect(started.confinement).toBe("unconfined");
    expect(onSpawn).toHaveBeenCalledExactlyOnceWith(child);
    expect(trackMock).toHaveBeenCalledWith(child, { label: "worker:x:main" });
    const input = once(child.stdin, "data");
    started.stdin?.write("request");
    const output = started.stdout && once(started.stdout, "data");
    child.stdout.write("reply");
    expect(await input).toEqual([Buffer.from("request")]);
    expect(await output).toEqual([Buffer.from("reply")]);
  });

  it.each(["offline", "holder", "group reaper", "worker confinement"] as const)("refuses %s requirements before a host spawn", async requirement => {
    sandboxActiveMock.mockReturnValue(requirement === "worker confinement");
    const ordinary = spec();
    const before = liveEgressInvocationCount();
    await expect(spawnConfinedChild({
      ...ordinary,
      egressOwner: requirement === "offline" ? { ...ordinary.egressOwner, network: "offline" } : ordinary.egressOwner,
      requireWrap: requirement === "holder",
      requireProcessGroupReaper: requirement === "group reaper",
    })).rejects.toMatchObject({ code: "native-entry-required" });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(trackMock).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before);
  });
});

describe("spawnConfinedChild unconfined program lookup", () => {
  const spec = (command: string) => ({ egressOwner: EGRESS_OWNER, command, args: [], label: "worker:x:main", grantMode: "deny-only" as const, baseEnv: { PATH: process.env.PATH } });

  it("spawns a bare name found on PATH by its absolute path", async () => {
    sandboxActiveMock.mockReturnValue(false);
    const programs = installProgramsOnPath(["ave-child-on-path"]);
    try {
      await spawnConfinedChild(spec("ave-child-on-path"));
      expect(spawnMock.mock.calls[0]?.[0]).toBe(programs.program("ave-child-on-path"));
    } finally {
      await programs.restore();
    }
  });

  it("never spawns a bare name planted in the cwd or reached through an empty or relative PATH entry", async () => {
    sandboxActiveMock.mockReturnValue(false);
    await withPlantedProgram(["ave-planted-child"], async () => {
      await expect(spawnConfinedChild(spec("ave-planted-child"))).rejects.toThrow(/'ave-planted-child' was not found on PATH/u);
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
