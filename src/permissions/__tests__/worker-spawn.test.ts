vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));

// Launch admission, direct worker streams and control handshakes use the ordinary adapter. Native lifetime belongs to the holder tests.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("../windows-extension-start-integrity.js", () => ({
  assertWindowsExtensionStartIntegrity: () => {},
  commitWindowsExtensionStart: (spend: () => unknown) => spend(),
}));
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join, sep } from "node:path";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

// Lifecycle fixtures intercept the launch; real image verification has native tests.

// node:fs / node:fs/promises mocks (no real disk touch)
const mkdirMock = vi.fn<(path: unknown, opts?: unknown) => Promise<undefined>>(() =>
  Promise.resolve(undefined),
);
const unlinkSyncMock = vi.fn<(path: unknown) => void>(() => undefined);
const rmdirSyncMock = vi.fn<(path: unknown) => void>(() => undefined);
const chmodSyncMock = vi.fn<(path: unknown, mode: unknown) => void>(() => undefined);
// Default: the control dir is a real dir, NOT a symlink (the security check).
const lstatSyncMock = vi.fn<(path: unknown) => { isSymbolicLink: () => boolean }>(() => ({
  isSymbolicLink: () => false,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  mkdir: (path: unknown, opts?: unknown) => mkdirMock(path, opts),
}));
vi.mock("node:fs", async (importOriginal) => ({
  // The real module underneath: the sandbox module's logger reaches for more of it than the cases below steer.
  ...(await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await importOriginal<typeof import("node:fs")>()),
  unlinkSync: (path: unknown) => unlinkSyncMock(path),
  rmdirSync: (path: unknown) => rmdirSyncMock(path),
  chmodSync: (path: unknown, mode: unknown) => chmodSyncMock(path, mode),
  lstatSync: (path: unknown) => lstatSyncMock(path),
}));

// child_process mock
const spawnMock = vi.fn<
  (cmd: string, args?: readonly string[], opts?: unknown) => unknown
>();
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (cmd: string, args?: readonly string[], opts?: unknown) =>
    spawnMock(cmd, args, opts),
}));

import { __resetManagedChildProcessesForTest, assertProcessGroupReaperAvailable, forceKillManagedChildProcesses } from "../../main/managed-child-processes.js";

// Module imports AFTER the mocks.
import { __resetActiveWrappedWorkersForTest, runWithWindowsMxcWorkerParent, spawnWorker, type SpawnWorkerSpec, withWorkerCommand, WORKER_STATE_DIR_ENV } from "../worker-spawn.js";
import { isMxcExtensionBackendSelected } from "../../sandbox/wrap-bundled-command.js";
import { aveHome } from "../../shared/ave-home.js";
import {
  resolveReviewerSandboxCapability,
  __resetActiveSandboxCapabilityForTest,
  __resetWrappedPluginWorkersForTest,
  __resetWindowsSandboxSubstrateForTest,
  isPluginWorkerWrapped,
  setWindowsSandboxSubstrate,
} from "../sandbox-capability.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { installProgramsOnPath, withPlantedProgram } from "../../__tests__/support/planted-program.js";
import type { MxcConfinedChildSpawn } from "../confined-child.js";
import { registerMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import { HostApiDispatcher, HOSTAPI_DISPATCH_TABLE, defineHostApiPath } from "../../plugins/isolation/host-api-dispatcher.js";
import { hostApiRequest, settleHostApiReply } from "../../__tests__/support/host-protocol-wire.js";

// A minimal child-process double (NOT a shared helper — local to this file).
class StubWorkerChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdio = [this.stdin, this.stdout, this.stderr, null, new PassThrough()];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = 4242;
  killed = false;
  killCalls: Array<string | undefined> = [];
  kill(signal?: string): boolean {
    this.killCalls.push(signal);
    this.killed = true;
    return true;
  }
}

const REAL_PLATFORM = process.platform;

function workerCommand(): string {
  return process.platform === "win32" ? "C:/opt/worker.exe" : "/opt/worker";
}

type OutputOnlySpec = SpawnWorkerSpec & { readonly control: "output-only-v1" };
function workerOptions(overrides: Partial<Omit<SpawnWorkerSpec, "control">> = {}): OutputOnlySpec {
  return { pluginId: "local-indexer", workerId: "embed", command: workerCommand(), control: "output-only-v1", ...overrides };
}

// The control socket lives under the Ave home, and a Unix socket path is limited to 103 bytes on macOS. The per-file test home sits under `$HOME/.ave/test-tmp/<run>/<file>`, so with a HOME of a little over 20 bytes the longest plugin/worker pair here passes the limit and every gate-ON case fails with the length error instead of testing what it names. These cases run in a short Ave home of their own; `/tmp` rather than `os.tmpdir`, which on macOS is itself about 50 bytes. The guard allows it: it is outside the account's `~/.ave`.
const REAL_AVE_HOME = process.env.AVE_HOME;
let shortAveHome: string;
beforeAll(() => {
  shortAveHome = mkdtempSync(join(REAL_PLATFORM === "win32" ? tmpdir() : "/tmp", "ave-ws-"));
  process.env.AVE_HOME = shortAveHome;
});
afterAll(() => {
  if (REAL_AVE_HOME === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = REAL_AVE_HOME;
  rmSync(shortAveHome, { recursive: true, force: true });
});
const REAL_SYSTEM_ROOT = process.env.SystemRoot;
const REAL_WINDIR = process.env.WINDIR;

beforeEach(() => {
  __resetActiveWrappedWorkersForTest();
  process.env.SystemRoot = "C:\\Windows";
  process.env.WINDIR = "C:\\Windows";
  // The faked win32 helper spawn reads the host's state location, which a POSIX host does not have.
  vi.stubEnv("LOCALAPPDATA", "C:\\Users\\alice\\AppData\\Local");
  vi.stubEnv("ProgramData", "C:\\ProgramData");
  spawnMock.mockReset();
  mkdirMock.mockClear();
  unlinkSyncMock.mockClear();
  rmdirSyncMock.mockClear();
  chmodSyncMock.mockClear();
  __resetActiveSandboxCapabilityForTest();
  __resetWrappedPluginWorkersForTest();
});

afterEach(() => {
  __resetManagedChildProcessesForTest();
  __resetActiveWrappedWorkersForTest();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (REAL_SYSTEM_ROOT === undefined) {
    delete process.env.SystemRoot;
  } else {
    process.env.SystemRoot = REAL_SYSTEM_ROOT;
  }
  if (REAL_WINDIR === undefined) {
    delete process.env.WINDIR;
  } else {
    process.env.WINDIR = REAL_WINDIR;
  }
  setProcessPlatform(REAL_PLATFORM);
  __resetActiveSandboxCapabilityForTest();
  __resetWrappedPluginWorkersForTest();
});

describe("spawnWorker — selected container backend", () => {
  afterEach(() => __resetWindowsSandboxSubstrateForTest());

  it("takes a worker to the container holder, which refuses an inadmissible executable", async () => {
    setProcessPlatform("win32");
    const { substrate } = planWindowsSandbox({ shellRequested: false, workerRequested: true,
      mxc: { state: "available" }, extensionMxc: { state: "available" }, windowsBuild: null });
    setWindowsSandboxSubstrate(substrate);
    const start = () => spawnWorker({ pluginId: "sample", workerId: "control", command: "C:/runtime/worker.exe", control: "output-only-v1" as const });
    await expect(start()).rejects.toThrow("refusing a container worker whose plugin has no live container process");
    const withdraw = registerMxcPluginChildHolder("sample", { confinement: "windows-mxc" } as MxcConfinedChildSpawn, () => true);
    try {
      await expect(start()).rejects.toThrow("executable-not-admissible");
      // The refusal frees the identity; a retry is refused for the same reason, never as a running worker.
      await expect(start()).rejects.toThrow("executable-not-admissible");
    } finally { withdraw(); }
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// Gate OFF — plain unwrapped spawn

describe("spawnWorker — gate OFF (default)", () => {
  it("rejects ambiguous path aliases instead of silently normalizing them", async () => {
    await expect(spawnWorker({
      pluginId: "local-indexer",
      workerId: "embed:primary",
      command: workerCommand(), control: "output-only-v1" as const,
    })).rejects.toThrow(/invalid workerId/);
    await expect(spawnWorker({
      pluginId: "local-indexer",
      workerId: "embed?primary",
      command: workerCommand(), control: "output-only-v1" as const,
    })).rejects.toThrow(/invalid workerId/);
    await expect(spawnWorker({
      pluginId: "local-indexer",
      workerId: "Embed",
      command: workerCommand(), control: "output-only-v1" as const,
    })).rejects.toThrow(/invalid workerId/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("spawns a bare worker name from its absolute PATH location, so existing specs keep working", async () => {
    const programs = installProgramsOnPath(["ave-worker-on-path"]);
    try {
      spawnMock.mockReturnValueOnce(new StubWorkerChild());
      const worker = await spawnWorker(workerOptions({ command: "ave-worker-on-path" }));
      expect(spawnMock.mock.calls[0]?.[0]).toBe(programs.program("ave-worker-on-path"));
      worker.stop();
    } finally {
      await programs.restore();
    }
  });

  it("refuses a worker name reachable only through the cwd or empty and relative PATH entries, and a relative path", async () => {
    await withPlantedProgram(["ave-planted-worker"], async () => {
      for (const [command, message] of [
        ["ave-planted-worker", /'ave-planted-worker' was not found on PATH/u],
        ["./ave-planted-worker", /'\.\/ave-planted-worker' is a relative path\. Use an absolute path or a program name on PATH/u],
      ] as const) {
        await expect(spawnWorker(workerOptions({ command }))).rejects.toThrow(message);
      }
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin"] as const)("starts and tracks an ordinary worker group during reaper recovery on %s", async platform => {
    setProcessPlatform(platform);
    vi.useFakeTimers();
    spawnMock.mockImplementationOnce(() => { throw new Error("Cannot start reaper"); });
    expect(() => assertProcessGroupReaperAvailable()).toThrow(/reaper is unavailable/);
    spawnMock.mockClear();
    const child = Object.assign(new StubWorkerChild(), { spawnfile: workerCommand() });
    spawnMock.mockReturnValueOnce(child);
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      await spawnWorker(workerOptions());
      expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ detached: true, shell: false });
      expect(forceKillManagedChildProcesses("emergency")).toBe(1);
      expect(signal).toHaveBeenCalledWith(-child.pid, "SIGKILL");
      expect(child.killCalls).toEqual([]);
    } finally {
      signal.mockRestore();
    }
  });

  it("launches the ordinary worker and reports no confinement", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);

    const worker = await spawnWorker(workerOptions({
      args: ["--serve"],
    }));

    // No wrap, no directory created (no state dir was asked for).
    expect(mkdirMock).not.toHaveBeenCalled();
    // Plain spawn with the EXACT command + args, shell:false. stdin is piped: it is the host's liveness pipe, the one EOF a worker of a crashed or killed host ever gets.
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0] as [string, string[], { shell: boolean; stdio: unknown[] }];
    expect(cmd).toBe(workerCommand());
    expect(args).toEqual(["--serve"]);
    expect(opts.shell).toBe(false);
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(worker.control).toBe("output-only-v1");
    expect(worker.pid).toBe(4242);
    // Worker NOT marked wrapped → reviewer stays none.
    expect(isPluginWorkerWrapped("local-indexer", "embed")).toBe(false);
    const cap = resolveReviewerSandboxCapability("plugin", "index_search", undefined, "embed", "local-indexer");
    expect(cap.kind).toBe("none");
  });

  it("absorbs an 'error' on the worker's stdin so a worker that exits first cannot crash the host", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);

    await spawnWorker(workerOptions());

    // An 'error' with no listener throws out of the emitter — on a real child that is the unhandled event a late EPIPE on the liveness pipe would raise.
    expect(child.stdin.listenerCount("error")).toBeGreaterThan(0);
    expect(() => child.stdin.emit("error", new Error("EPIPE"))).not.toThrow();
  });
});

// Gate ON (macOS) — wrapped spawn + state directory + reviewer; no socket on any platform

describe("spawnWorker — launcher environment", () => {

  it.each(["BASH_ENV", "ENV", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH", "bad=name"])("refuses %s before launch", async name => {
    setProcessPlatform("linux");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    try {
      await expect(spawnWorker(workerOptions({ env: { [name]: "inert-fixture" } }))).rejects.toMatchObject({
        name: "LauncherEnvironmentError",
        code: "launcher-environment-refused",
      });
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      child.emit("exit", 0, null);
    }
  });

  it.each([["linux", "PATH"], ["win32", "PATH"], ["win32", "Path"], ["win32", "SYSTEMROOT"], ["win32", "SystemRoot"]] as const)("refuses on %s a request that names %s before the question", async (platform, name) => {
    setProcessPlatform(platform);
    const { pluginId, ...request } = workerOptions({ env: { [name]: "inert-fixture" } });
    const launch = vi.fn();
    await expect(withWorkerCommand(pluginId, {}, request, launch)).rejects.toMatchObject({
      code: "worker-not-launchable", reason: expect.stringContaining(`"${name}" is reserved`),
    });
    expect(launch).not.toHaveBeenCalled();
    await expect(spawnWorker({ ...request, pluginId })).rejects.toThrow(`"${name}" is reserved`);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("names every variable at fault before the question, and no value", async () => {
    setProcessPlatform("win32");
    expect(isMxcExtensionBackendSelected()).toBe(false);
    const { pluginId, ...request } = workerOptions({ env: { Path: "inert-fixture", TEMP: "inert-fixture", SYSTEMROOT: "inert-fixture" } });
    const launch = vi.fn();
    await expect(withWorkerCommand(pluginId, {}, request, launch)).rejects.toMatchObject({
      code: "worker-not-launchable",
      reason: 'Environment variables "Path", "SYSTEMROOT" are reserved for the launcher or not valid',
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it("lets a request without the launcher's own variables through unchanged", async () => {
    setProcessPlatform("win32");
    const env = { PYTHONDONTWRITEBYTECODE: "1", HF_HUB_DISABLE_TELEMETRY: "1", AVE_INDEX_ALLOWED_ROOTS: "C:\\fixture" };
    const { pluginId, ...request } = workerOptions({ env });
    const launch = vi.fn(async () => "asked");
    await expect(withWorkerCommand(pluginId, {}, request, launch as never)).resolves.toBe("asked");
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ env }));
  });

  it.each(["Path", "systemroot", "WinDir", "systemdrive"])("reserves the Windows launcher key %s regardless of case", async name => {
    setProcessPlatform("win32");
    await expect(spawnWorker(workerOptions({ env: { [name]: "inert-fixture" } }))).rejects.toMatchObject({
      code: "launcher-environment-refused",
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("spawnWorker — executable and state admission", () => {
  it("resolves a POSIX worker from PATH", async () => {
    setProcessPlatform("darwin");
    const command = "ave-worker-on-path";
    const programs = installProgramsOnPath([command], "darwin");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    try {
      vi.stubEnv("PATH", `:.:relative:${programs.dir}`);
      const worker = await spawnWorker(workerOptions({ command }));
      expect(spawnMock.mock.calls[0]?.[0]).toBe(programs.program(command));
      worker.stop();
      child.emit("exit", 0, null);
    } finally {
      vi.unstubAllEnvs();
      await programs.restore();
    }
  });

  it("refuses a POSIX worker found only through relative PATH entries", async () => {
    setProcessPlatform("darwin");
    const command = "ave-planted-worker";
    await withPlantedProgram([command], async () => {
      await expect(spawnWorker(workerOptions({ command })))
        .rejects.toThrow(/was not found on PATH/u);
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses a Windows current-drive-relative command", async () => {
    setProcessPlatform("win32");
    await expect(spawnWorker(workerOptions({ command: "\\Tools\\worker.exe", stateDirectory: true })))
      .rejects.toThrow(/use an absolute path or a program name on PATH/iu);
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses a relative command with guidance before allocating or launching a worker", async () => {
    setProcessPlatform("darwin");
    await expect(spawnWorker(workerOptions({ command: "./worker", stateDirectory: true })))
      .rejects.toThrow(/use an absolute path or a program name on PATH/iu);
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("allocates and supplies state only when requested (%s)", async stateDirectory => {
    setProcessPlatform("darwin");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const worker = await spawnWorker(workerOptions({ stateDirectory, args: ["--serve"] }));
    const stateDir = join(aveHome(), "plugins", "local-indexer", "workers", "embed");
    const env = (spawnMock.mock.lastCall?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
    if (stateDirectory) {
      expect(mkdirMock).toHaveBeenCalledWith(stateDir, { mode: 0o700 });
      expect(chmodSyncMock).toHaveBeenCalledWith(stateDir, 0o700);
      expect(env?.[WORKER_STATE_DIR_ENV]).toBe(stateDir);
    } else {
      expect(mkdirMock).not.toHaveBeenCalled();
      expect(env?.[WORKER_STATE_DIR_ENV]).toBeUndefined();
    }
    expect(spawnMock).toHaveBeenCalledWith(workerCommand(), ["--serve"], expect.objectContaining({
      shell: false, stdio: ["pipe", "pipe", "pipe"],
    }));
    expect(worker.control).toBe("output-only-v1");
    worker.stop();
    child.emit("exit", 0, null);
  });

  it("refuses a spec that sets the state-dir variable itself: the host alone names that directory", async () => {
    await expect(spawnWorker(workerOptions({ env: { [WORKER_STATE_DIR_ENV]: "/forged" }, stateDirectory: true })))
      .rejects.toThrow(/may not set AVE_WORKER_STATE_DIR/);
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses any spelling of the state-dir variable on Windows, whose environment names ignore case", async () => {
    setProcessPlatform("win32");
    await expect(spawnWorker(workerOptions({ env: { [WORKER_STATE_DIR_ENV.toLowerCase()]: "C:\\forged" }, stateDirectory: true })))
      .rejects.toThrow(/may not set AVE_WORKER_STATE_DIR/);
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("spawnWorker — a symlinked state directory", () => {
  it("refuses a symlinked workers directory before creating anything through it", async () => {
    setProcessPlatform("darwin");
    lstatSyncMock.mockImplementation((path) => ({ isSymbolicLink: () => String(path).endsWith(`${sep}workers`) }));
    try {
      await expect(spawnWorker(workerOptions({ stateDirectory: true })))
        .rejects.toThrow(/refusing symlinked worker state directory: .*workers$/);
    } finally {
      lstatSyncMock.mockImplementation(() => ({ isSymbolicLink: () => false }));
    }
    const created = mkdirMock.mock.calls.map(([path]) => String(path));
    expect(created.some((path) => path.endsWith(`${sep}workers`) || path.includes(`${sep}workers${sep}`))).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  // `chmod` follows a link, so the refusal must come before the mode is forced: the other order would change the mode of whatever the link points at.
  it("refuses it before forcing any mode or spawning, so the host never chmods a link target", async () => {
    setProcessPlatform("darwin");
    chmodSyncMock.mockClear();
    lstatSyncMock.mockImplementationOnce(() => ({ isSymbolicLink: () => true }));
    await expect(spawnWorker(workerOptions({ stateDirectory: true })))
      .rejects.toThrow(/refusing symlinked worker state directory/);
    expect(chmodSyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("spawnWorker — control mode", () => {
  it("refuses a missing or unknown control mode before allocating or spawning anything", async () => {
    for (const control of [undefined, "uds", "stdio-control-v2"]) {
      await expect(spawnWorker({ ...workerOptions({ stateDirectory: true }), control } as unknown as SpawnWorkerSpec))
        .rejects.toThrow(/declares control '.*'; expected "stdio-control-v1" or "output-only-v1"/);
    }
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("opens a stdio-control worker only after it answers the hello, and routes stdout to the channel", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const hostFrames: Array<Record<string, unknown>> = [];
    child.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf-8").split("\n").filter(Boolean)) {
        const frame = JSON.parse(line) as Record<string, unknown>;
        hostFrames.push(frame);
        if (frame.method === "$/ai.agent-connector.ave/hello") {
          child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocol: "ave-worker-stdio-control", version: "1" } })}\n`);
        } else if (frame.method === "echo") {
          child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: frame.params })}\n`);
        }
      }
    });

    const worker = await spawnWorker({ ...workerOptions(), control: "stdio-control-v1" });

    expect(worker.control).toBe("stdio-control-v1");
    expect(hostFrames[0]).toMatchObject({ jsonrpc: "2.0", id: 0, method: "$/ai.agent-connector.ave/hello", params: { protocol: "ave-worker-stdio-control", versions: ["1"] } });
    await expect(worker.request("echo", { n: 1 })).resolves.toEqual({ n: 1 });
    expect("onStdout" in worker).toBe(false);
    worker.stop();
    child.emit("exit", 0, "SIGTERM");
  });

  it("stops a stdio-control worker whose first stdout line is not the hello answer, awaits its exit, then rejects", async () => {
    const child = new StubWorkerChild();
    child.kill = (signal?: string): boolean => {
      child.killCalls.push(signal);
      child.killed = true;
      queueMicrotask(() => {
        child.signalCode = "SIGTERM";
        child.emit("exit", null, "SIGTERM");
        child.stdout.end();
        child.stderr.end();
      });
      return true;
    };
    spawnMock.mockReturnValueOnce(child);
    const spawning = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" });
    // A log line on stdout: in this mode stdout carries frames only.
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write("starting up\n");
    await expect(spawning).rejects.toMatchObject({ code: "worker-control-failed" });
    expect(child.killCalls.length).toBeGreaterThan(0);
  });

  it("reports an early exit with a bounded, redacted stderr tail after the pipes drain", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const result = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" }).catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));
    child.stderr.write(`discarded prefix\n${"x".repeat(9 * 1024)}\n`);
    child.stderr.write("Authorization: Bearer diagnostic-");
    child.emit("exit", 78, null);
    child.stdout.end();
    child.stderr.end("secret-canary\n\x1b[31mstartup failure\x1b[0m\nManagedPythonSelfPipeUnavailable stage=wakeup-fd-owned\n");
    const error: unknown = await result;
    expect(error).toMatchObject({ name: "WorkerControlFailedError", code: "worker-control-failed" });
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("exitCode=78");
    expect(message).toContain("[earlier stderr omitted]");
    expect(message).toContain("ManagedPythonSelfPipeUnavailable stage=wakeup-fd-owned");
    expect(message).toContain("REDACTED");
    expect(message).not.toMatch(/discarded prefix|secret-canary/u);
    expect(message).not.toContain("\x1b");
    const [, stderrDetail] = message.split("\nstderr: ");
    if (stderrDetail === undefined) throw new Error("Expected stderr detail in the worker error");
    expect(Buffer.byteLength(stderrDetail)).toBeLessThanOrEqual(4096);
    expect(child.killCalls).toEqual([]);
  });

  it("redacts a password on the next line before clipping stderr for the log and spawn error", async () => {
    const child = new StubWorkerChild();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      spawnMock.mockReturnValueOnce(child);
      const result = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" }).catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      const key = '"password":\n';
      const secret = "multiline password canary";
      const status = "worker stopped during initialization";
      const tail = `"${secret}"\n${status}\n`;
      const stderr = key + " ".repeat(8194 - Buffer.byteLength(key + tail)) + tail;
      expect(Buffer.byteLength(stderr)).toBe(8194);
      child.emit("exit", 78, null);
      child.stdout.end();
      child.stderr.end(stderr);

      const error: unknown = await result;
      expect(error).toMatchObject({ code: "worker-control-failed", message: expect.stringContaining(status) });
      expect((error as Error).message).not.toContain(secret);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(status));
      expect(warn.mock.calls.flat().join("\n")).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it("omits pre-hello stderr one byte over the capture limit and retains the exit status", async () => {
    const child = new StubWorkerChild();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      spawnMock.mockReturnValueOnce(child);
      const result = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" }).catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      const canary = "oversized stderr canary";
      child.stderr.write(Buffer.from(canary.padEnd(16 * 1024)));
      child.emit("exit", 78, null);
      child.stdout.end();
      child.stderr.end("x");

      const diagnostic = /exitCode=78\b[^\n]*\nstderr: \[pre-hello stderr omitted: redaction context exceeded capture limit\]/u;
      const error: unknown = await result;
      expect(error).toMatchObject({ code: "worker-control-failed", message: expect.stringMatching(diagnostic) });
      expect((error as Error).message).not.toContain(canary);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(diagnostic));
      expect(warn.mock.calls.flat().join("\n")).not.toContain(canary);
    } finally {
      warn.mockRestore();
    }
  });

  it("includes the stderr tail and termination signal after a hello timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const child = new StubWorkerChild();
    child.kill = () => {
      queueMicrotask(() => {
        child.emit("exit", null, "SIGTERM");
        child.stdout.end();
        child.stderr.end("drained during shutdown\n");
      });
      return true;
    };
    spawnMock.mockReturnValueOnce(child);
    const result = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" }).catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));
    child.stderr.write("waiting for worker initialization\n");
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.workerControlHelloMs);
    expect(await result).toMatchObject({ code: "worker-control-failed",
      message: expect.stringMatching(/no answer.*signal=SIGTERM stopRequested=true\)\nstderr: waiting for worker initialization\ndrained during shutdown/u),
    });
  });

  it("accepts a final hello frame buffered after process exit", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const spawning = spawnWorker({ ...workerOptions(), control: "stdio-control-v1" });
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("exit", 0, null);
    child.stdout.end('{"jsonrpc":"2.0","id":0,"result":{"protocol":"ave-worker-stdio-control","version":"1"}}\n');
    child.stderr.end();
    const worker = await spawning;
    await expect(new Promise((resolve) => worker.onExit(resolve))).resolves.toMatchObject({ code: 0, reason: "exited" });
  });

  it("rejects a hello-less process as soon as its completion drains with the hello clock frozen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const reject = vi.fn();
    void spawnWorker({ ...workerOptions(), control: "stdio-control-v1" }).catch(reject);
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("exit", 78, null);
    child.stdout.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reject).not.toHaveBeenCalled();

    child.stderr.end("drained startup diagnostic\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(reject).toHaveBeenCalledWith(expect.objectContaining({
      code: "worker-control-failed",
      message: expect.stringMatching(/worker incarnation ended.*exitCode=78\)\nstderr: drained startup diagnostic/u),
    }));
    expect(child.killCalls).toEqual([]);
  });
});

describe("spawnWorker — ordinary output and lifecycle", () => {
  it("onExit forwards the child's exit (code + signal) to the consumer", async () => {
    setProcessPlatform("darwin");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);

    const worker = await spawnWorker(workerOptions());

    // The consumer owns lifecycle via the handle — onExit is how it learns the worker died (a crash with no onExit would leave the consumer's state stuck).
    const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    worker.onExit((info) => exits.push(info));
    child.emit("exit", 3, null);
    child.stdout.emit("end");
    child.stderr.emit("end");
    expect(exits).toEqual([{ code: 3, signal: null, reason: "exited" }]);
  });

  it("replays output and exit that happened before the consumer subscribed", async () => {
    setProcessPlatform("darwin");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);

    const worker = await spawnWorker(workerOptions());
    child.stdout.write("already written");
    child.stderr.write("already warned");
    child.emit("exit", 7, null);
    child.emit("exit", 8, null);
    child.stdout.emit("end");
    child.stderr.emit("end");

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    worker.onStdout((chunk) => stdout.push(chunk));
    worker.onStderr((chunk) => stderr.push(chunk));
    worker.onExit((info) => exits.push(info));
    expect(stdout).toEqual(["already written"]);
    expect(stderr).toEqual(["already warned"]);
    expect(exits).toEqual([{ code: 7, signal: null, reason: "exited" }]);
  });

  it("drains trailing output after process exit before publishing completion", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const worker = await spawnWorker({ pluginId: "local-indexer", workerId: "drain", command: workerCommand(), control: "output-only-v1" as const });
    const events: unknown[] = [];
    worker.onStdout((chunk) => events.push(["stdout", chunk]));
    worker.onStderr((chunk) => events.push(["stderr", chunk]));
    worker.onExit((info) => events.push(["exit", info]));
    child.emit("exit", 7, null);
    worker.stop();
    expect(child.killCalls).toEqual([]);
    expect(events).toEqual([]);
    child.stdout.write("trailing output");
    child.stderr.write("trailing warning");
    child.stdout.end();
    await new Promise<void>((resolve) => child.stdout.once("end", resolve));
    expect(events).toEqual([["stdout", "trailing output"], ["stderr", "trailing warning"]]);
    const stderrEnded = new Promise<void>((resolve) => child.stderr.once("end", resolve));
    child.stderr.end();
    await stderrEnded;
    expect(events).toEqual([["stdout", "trailing output"], ["stderr", "trailing warning"], ["exit", { code: 7, signal: null, reason: "exited" }]]);
    const late = vi.fn();
    worker.onExit(late);
    expect(late).toHaveBeenCalledExactlyOnceWith({ code: 7, signal: null, reason: "exited" });
  });

  it("logs a live output listener that throws, keeps the worker and still delivers to the other listeners", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const worker = await spawnWorker({ pluginId: "local-indexer", workerId: "throwing", command: workerCommand(), control: "output-only-v1" as const });
    const seen: string[] = [];
    worker.onStdout(() => {
      throw new Error("listener bug");
    });
    worker.onStdout((chunk) => seen.push(chunk));
    child.stdout.write("one");
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write("two");
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(["one", "two"]);
    expect(child.killCalls).toEqual([]);
  });

  it("stops and clears both output queues when a replay listener throws", async () => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const worker = await spawnWorker({ pluginId: "local-indexer", workerId: "replay", command: workerCommand(), control: "output-only-v1" as const });
    child.stdout.write("first");
    child.stdout.write("second");
    child.stderr.write("warning");
    const failure = new Error("listener failed");
    const listener = vi.fn(() => { throw failure; });
    expect(() => worker.onStdout(listener)).toThrow(failure);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(child.killCalls).toHaveLength(1);
    expect(() => worker.onStderr(() => {})).toThrow(failure);
    child.stdout.write("late");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each([null, undefined, 0, ""])("retains a falsy replay failure (%s)", async (failure) => {
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);
    const worker = await spawnWorker({ pluginId: "local-indexer", workerId: "falsy-replay", command: workerCommand(), control: "output-only-v1" as const });
    child.stdout.write("captured");
    const caught = (run: () => void) => {
      try {
        run();
        return { thrown: false };
      } catch (error) {
        return { thrown: true, error };
      }
    };
    expect(caught(() => worker.onStdout(() => { throw failure; }))).toEqual({ thrown: true, error: failure });
    child.stderr.write("late");
    expect(caught(() => worker.onStderr(() => {}))).toEqual({ thrown: true, error: failure });
    expect(child.killCalls).toHaveLength(1);
  });

  it.each([
    ["bytes", () => [Buffer.alloc(1024 * 1024 + 1, 0x61)]],
    ["events", () => Array.from({ length: 257 }, () => Buffer.from("x"))],
  ])("refuses a pre-listener stdout backlog past the %s bound", async (_name, chunks) => {
    setProcessPlatform("darwin");
    const child = new StubWorkerChild();
    spawnMock.mockReturnValueOnce(child);

    const worker = await spawnWorker(workerOptions());
    for (const chunk of chunks()) child.stdout.write(chunk);

    expect(() => worker.onStdout(() => {})).toThrow(/pre-listener buffer/);
    expect(child.killCalls).toHaveLength(1);
  });

  it("keeps unclassified worker failures opaque to the plugin", async () => {
    const dispatcher = new HostApiDispatcher({
      pluginId: "local-indexer",
      isActive: () => true,
      notifications: { deliver: () => {} },
      reportUnknownField: () => {},
      table: {
        ...HOSTAPI_DISPATCH_TABLE,
        spawnWorker: defineHostApiPath("spawnWorker", async () => {
          throw new Error("worker local-indexer/embed is already running or stopping");
        }),
      },
    });
    const reply = await dispatcher.handle(hostApiRequest("spawnWorker", [{
      workerId: "embed", command: workerCommand(), control: "output-only-v1",
    }]));
    expect(() => settleHostApiReply(reply)).toThrow(expect.objectContaining({
      code: "host-internal", message: "Host request failed.",
    }));
  });
});


it("refuses a Windows worker delegated by a container plugin after its holder is lost", async () => {
  setProcessPlatform("win32");
  const start = () => spawnWorker(workerOptions());
  await expect(runWithWindowsMxcWorkerParent(undefined, start)).rejects.toThrow(/requires its container entry/);
  expect(spawnMock).not.toHaveBeenCalled();
});
