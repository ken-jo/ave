import { configureHostExecutable, hostExecutable } from "../../host-resources.js";
import { createConnection, createServer } from "node:net";
import { afterQueuedCallbacks, deferred } from "../../../__tests__/support/deferred.js";
import { browserCodeHolderFixture } from "../../../__tests__/support/browser-code-holder.js";
import { mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildBrowserCodeSandboxChild } from "../../../__tests__/support/browser-code-sandbox-bundle.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { repositoryRoot } from "../../../plugins/isolation/__tests__/child-entry-bundle.js";
import { MxcBootstrapRefusedError, MxcLaunchRejectedError, MxcProcessCleanupError } from "../../../permissions/mxc-extension-errors.js";
import { posixExecutableReadRoot } from "../../../shared/posix-executable-read-root.js";
import { containerHolderStopMs, TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { CODE_SANDBOX_CHILD_FILE } from "../browser-code-sandbox-protocol.js";

const { runtime, holders, warn, emittedWarnings } = vi.hoisted(() => ({
  warn: vi.fn(),
  emittedWarnings: [] as string[],
  runtime: {
    mainDir: "",
    projectRoot: "",
    virtualArchiveEntry: undefined as { path: string; stat: import("node:fs").Stats } | undefined,
    offlineConfinement: false,
    windowsPlan: undefined as { selectedBackend: string; readiness: string } | undefined,
    windowsRuntimeActive: false,
    homePrivacyVerified: false,
    spawnArgs: [] as string[][],
    holderReadRoots: [] as string[],
    seatbeltCalls: 0,
    linuxCalls: 0,
    linuxHolderPid: undefined as number | undefined,
    mxcCalls: 0,
    mxcInputs: [] as Array<Record<string, unknown>>,
    unconfinedSpawns: [] as Array<{ command: string; args: string[]; pid: number | undefined }>,
  },
  holders: {
    mockSeatbelt: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    mockLinux: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    mockMxc: undefined as ((input: unknown) => Promise<unknown>) | undefined,
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      // Simulate the virtual entry lookup without opening and caching the fixture archive.
      const entry = runtime.virtualArchiveEntry;
      return entry && args[0] === entry.path ? entry.stat : actual.statSync(...args);
    },
  };
});

vi.mock("../../main-paths.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  get mainDir() { return runtime.mainDir; },
  get projectRoot() { return runtime.projectRoot; },
}));

vi.mock("../../../lib/logger.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  const { default: pino } = await import("pino");

  const capture = pino({}, { write: line => emittedWarnings.push(line) }).child({ module: "browser-code-sandbox" });
  const compactCapture = pino({ base: null }, { write: line => emittedWarnings.push(line) }).child({ module: "browser-code-sandbox" });
  warn.mockImplementation((record, message) => capture.warn(record, message));
  return {
    ...actual,
    createCompactLogger: (name: string) => {
      if (name !== "browser-code-sandbox") return actual.createCompactLogger(name);
      warn.mockImplementation(record => compactCapture.warn(record));
      return { warn, debug: vi.fn() };
    },
    createLogger: (name: string, bestEffort?: boolean) =>
      name === "browser-code-sandbox" ? { warn } : actual.createLogger(name, bestEffort),
  };
});

vi.mock("../../../permissions/sandbox-capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/sandbox-capability.js")>();
  return {
    ...actual,
    getWindowsHolderBackendPlan: () => runtime.windowsPlan as ReturnType<typeof actual.getWindowsHolderBackendPlan>,
  };
});

vi.mock("../../../permissions/os-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/os-sandbox.js")>();
  return {
    ...actual,
    isOfflineHolderConfinementActive: () => runtime.offlineConfinement,
    isWindowsBackgroundConfinementRuntimeActive: () => runtime.windowsRuntimeActive,
  };
});

vi.mock("../../../shared/ave-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ave-home.js")>();
  return {
    ...actual,
    isAveHomePrivacyVerifiedAtBoot: () => runtime.homePrivacyVerified,
  };
});

vi.mock("../../managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../managed-child-processes.js")>();
  return {
    ...actual,
    spawnManaged: (...args: Parameters<typeof actual.spawnManaged>) => {
      const child = actual.spawnManaged(...args);
      runtime.unconfinedSpawns.push({ command: args[0], args: [...args[1]], pid: child.pid });
      return child;
    },
  };
});

vi.mock("../../../sandbox/wrap-bundled-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../sandbox/wrap-bundled-command.js")>();
  return {
    ...actual,
    spawnSeatbeltOfflineHolder: async (input: Parameters<typeof actual.spawnSeatbeltOfflineHolder>[0]) => {
      runtime.seatbeltCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.holderReadRoots = [...(input.readRoots ?? [])];
      if (holders.mockSeatbelt) return holders.mockSeatbelt(input) as never;
      return actual.spawnSeatbeltOfflineHolder(input);
    },
    spawnLinuxOfflineHolder: async (input: Parameters<typeof actual.spawnLinuxOfflineHolder>[0]) => {
      runtime.linuxCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.holderReadRoots = [...(input.readRoots ?? [])];
      if (holders.mockLinux) return holders.mockLinux(input) as never;
      const holder = await actual.spawnLinuxOfflineHolder(input);
      runtime.linuxHolderPid = holder.process.id;
      return holder;
    },
    spawnMxcBundledHolder: async (input: Parameters<typeof actual.spawnMxcBundledHolder>[0]) => {
      runtime.mxcCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.mxcInputs.push({
        label: input.label,
        replacementScope: input.replacementScope,
        command: input.command,
        args: [...input.args],
        cwd: input.cwd,
        baseEnv: { ...input.baseEnv },
        holderEnv: { ...input.holderEnv },
        allowRead: [...input.allowRead],
        ownedReadRoots: [...input.ownedReadRoots],
        allowWrite: [...input.allowWrite],
        egressOwner: { ...input.egressOwner },
        workerTransport: input.workerTransport,
      });
      if (holders.mockMxc) return holders.mockMxc(input) as never;
      return actual.spawnMxcBundledHolder(input);
    },
  };
});

import {
  BrowserCodeHostRefusalError,
  BrowserCodeSandboxProcessError,
  buildCodeSandboxNodeArgs,
  buildWindowsCodeSandboxHolderRequest,
  resolveCodeSandboxPosixReadRoots,
  resolveCodeSandboxReadRoots,
} from "../browser-code-sandbox-process.js";
import { runBrowserCodeInChild } from "../../../__tests__/support/browser-code-runner.js";
import { encodeCodeSandboxFrame } from "../browser-code-sandbox-protocol.js";
import { getManagedChildProcessCount } from "../../managed-child-processes.js";
import { releaseBrowserCodeStandbys } from "../browser-code-standby.js";

describe("browser-code-sandbox child process confinement", () => {
  let route: Awaited<ReturnType<typeof browserCodeHolderFixture>>;
  let cacheDir: string;
  let bundleDir: string;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "ave-code-sandbox-proc-"));
    bundleDir = join(cacheDir, "bundle");
    await buildBrowserCodeSandboxChild(bundleDir);
    route = await browserCodeHolderFixture();
    runtime.offlineConfinement = Boolean(route);
    runtime.mainDir = bundleDir;
    runtime.projectRoot = cacheDir;
  }, 60_000);

  afterEach(() => {
    runtime.mainDir = bundleDir;
    runtime.projectRoot = cacheDir;
    runtime.virtualArchiveEntry = undefined;
    warn.mockClear();
    emittedWarnings.length = 0;
    runtime.offlineConfinement = Boolean(route);
    runtime.windowsPlan = undefined;
    runtime.windowsRuntimeActive = false;
    runtime.homePrivacyVerified = false;
    runtime.spawnArgs = [];
    runtime.holderReadRoots = [];
    runtime.seatbeltCalls = 0;
    runtime.linuxCalls = 0;
    runtime.linuxHolderPid = undefined;
    runtime.mxcCalls = 0;
    runtime.mxcInputs = [];
    runtime.unconfinedSpawns = [];
    holders.mockSeatbelt = undefined;
    holders.mockLinux = undefined;
    holders.mockMxc = undefined;
  });

  afterAll(async () => {
    await route?.release();
    await cleanupTmpDir(cacheDir);
  });

  it("runs the interpreter unconfined in a separate child process, never in main, when no offline holder is admissible", async () => {
    runtime.offlineConfinement = false;
    const dispatch = vi.fn(async () => ({
      ok: true as const,
      result: { ok: true, isError: false, header: { tabId: "tab-1" }, body: "listed", raw: "", hasImage: false },
    }));
    const confinements: string[] = [];
    const outcome = await runBrowserCodeInChild({
      code: "const listed = await browser.tabs({}); return { body: listed.body };",
      dispatch,
      onConfinement: (confinement) => confinements.push(confinement),
    });
    expect(outcome).toMatchObject({ value: { body: "listed" }, calls: 1, confinement: "none" });
    expect(confinements).toEqual(["none"]);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(runtime.seatbeltCalls + runtime.linuxCalls + runtime.mxcCalls).toBe(0);
    expect(runtime.unconfinedSpawns).toHaveLength(1);
    const [spawned] = runtime.unconfinedSpawns;
    expect(spawned?.command).toBe(process.execPath);
    expect(spawned?.pid).toEqual(expect.any(Number));
    expect(spawned?.pid).not.toBe(process.pid);
    expect(spawned?.args).toEqual(buildCodeSandboxNodeArgs(join(bundleDir, CODE_SANDBOX_CHILD_FILE)));
    expect(spawned?.args).toEqual(expect.arrayContaining(["--disallow-code-generation-from-strings", "--permission"]));
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      stage: "holder-admission", code: "sandbox-unconfined",
      reason: process.platform === "win32" ? "holder-plan-missing" : "offline-holder-inactive",
    });
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("aborts dispatch immediately but drains in-flight calls before reporting an external stop", async () => {
    runtime.offlineConfinement = false;
    const stop = new AbortController();
    const started = deferred<AbortSignal>();
    const release = deferred<void>();
    const run = runBrowserCodeInChild({
      code: "return await browser.tabs({});",
      signal: stop.signal,
      dispatch: async (_method, _args, signal) => {
        started.resolve(signal);
        await release.promise;
        return { ok: true, result: { ok: true, isError: false, header: null, body: "bytes", raw: "", hasImage: false } };
      },
    });
    const rejected = vi.fn();
    void run.catch(rejected);
    const signal = await started.promise;
    stop.abort();
    await afterQueuedCallbacks();
    expect(signal.aborted).toBe(true);
    expect.soft(rejected).not.toHaveBeenCalled();
    release.resolve();
    await expect(run).rejects.toMatchObject({ code: "sandbox-aborted" });
  });

  it("ends an external stop at the holder deadline even if dispatch never settles", async () => {
    runtime.offlineConfinement = false;
    const stop = new AbortController();
    const started = deferred<void>();
    const run = runBrowserCodeInChild({
      code: "return await browser.tabs({});",
      signal: stop.signal,
      dispatch: () => {
        started.resolve();
        return new Promise<never>(() => {});
      },
    });
    const rejected = vi.fn();
    void run.catch(rejected);
    await started.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    stop.abort();
    await vi.advanceTimersByTimeAsync(containerHolderStopMs());
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "sandbox-aborted" }));
  });

  it("keeps an inner host refusal fatal to an unconfined run", async () => {
    runtime.offlineConfinement = false;
    const dispatch = vi.fn(async () => ({ ok: false as const, error: "denied by the user", hostRefused: true as const }));
    await expect(runBrowserCodeInChild({
      code: "try { await browser.click({ ref: 'e1' }); } catch {} return 'kept going';",
      dispatch,
    })).rejects.toBeInstanceOf(BrowserCodeHostRefusalError);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(runtime.unconfinedSpawns).toHaveLength(1);
  });

  // Linux may listen only inside its private network namespace. macOS and Windows deny listen itself.
  // This fixture launches POSIX holders. The Windows check requires a boot-bound native MXC route.
  it.skipIf(process.platform === "win32")("isolates Linux loopback from the host and external networks, with strict no-listen on macOS and Windows", async () => {
    const hostConnect = (port: number) => new Promise<string>((resolve, reject) => {
      const socket = createConnection(port, "127.0.0.1");
      socket.once("error", error => resolve((error as NodeJS.ErrnoException).code ?? "unknown"));
      socket.once("connect", () => { socket.destroy(); resolve("connected"); });
      socket.setTimeout(2_000, () => { socket.destroy(); reject(new Error("Host loopback probe timed out")); });
    });
    const server = createServer(socket => socket.end());
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing host address");
      expect(await hostConnect(address.port)).toBe("connected");
      const probeDir = mkdtempSync(join(cacheDir, "network-"));
      runtime.mainDir = probeDir;
      writeFileSync(join(probeDir, CODE_SANDBOX_CHILD_FILE), `
        const net = require("node:net");
        function send(msg) {
          const json = Buffer.from(JSON.stringify(msg));
          const prefix = Buffer.alloc(4);
          prefix.writeUInt32BE(json.length);
          process.stdout.write(Buffer.concat([prefix, json]));
        }
        function connect(host, port) {
          return new Promise(resolve => {
            const socket = net.createConnection(port, host);
            socket.once("error", e => resolve(e.code));
            socket.once("connect", () => { socket.destroy(); resolve("connected"); });
            socket.setTimeout(2000, () => { socket.destroy(); resolve("timeout"); });
          });
        }
        process.stdin.once("data", async () => {
          const listener = net.createServer(socket => socket.end());
          const listen = await new Promise(resolve => {
            listener.once("error", e => resolve(e.code));
            function bind() {
              listener.listen(0, "127.0.0.1", () => {
                const port = listener.address().port;
                if (port === ${address.port}) listener.close(bind);
                else resolve(port);
              });
            }
            bind();
          });
          const host = await connect("127.0.0.1", ${address.port});
          if (process.platform !== "linux" || typeof listen !== "number") {
            send({ type: "done", value: { listen, host }, logs: [] });
            return;
          }
          const self = await connect("127.0.0.1", listen);
          process.stdin.once("data", async () => {
            listener.close();
            const [dns, ipv4, ipv6] = await Promise.all([
              require("node:dns").promises.lookup("example.com").then(() => "resolved", e => e.code),
              connect("192.0.2.1", 443),
              connect("2001:db8::1", 443),
            ]);
            const external = Object.values(require("node:os").networkInterfaces()).flat().filter(i => !i.internal).length;
            send({ type: "done", value: { host, self, dns, ipv4, ipv6, external }, logs: [] });
          });
          send({ type: "call", id: 1, method: "snapshot", args: { port: listen } });
        });
        send({ type: "ready" });
      `);
      const result = await runBrowserCodeInChild({
        code: "return 1",
        dispatch: async (_method, args) => {
          // Keep the child's verified listener open until the host has tried that exact port.
          expect(process.platform).toBe("linux");
          expect(Number.isInteger(args.port)).toBe(true);
          const hostNet = readlinkSync("/proc/self/ns/net");
          const childNet = readlinkSync(`/proc/${runtime.linuxHolderPid}/ns/net`);
          expect(hostNet).toMatch(/^net:\[\d+\]$/);
          expect(childNet).toMatch(/^net:\[\d+\]$/);
          expect(childNet).not.toBe(hostNet);
          expect(await hostConnect(Number(args.port))).toBe("ECONNREFUSED");
          return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
        },
      });
      if (process.platform === "linux") {
        expect(result.calls).toBe(1);
        expect(result.value).toEqual({
          host: "ECONNREFUSED", self: "connected", external: 0,
          dns: expect.stringMatching(/^E(?:NOTFOUND|AI_AGAIN|ACCES|PERM)$/),
          ipv4: expect.stringMatching(/^E(?:NETUNREACH|HOSTUNREACH|ACCES|PERM)$/),
          ipv6: expect.stringMatching(/^E(?:NETUNREACH|HOSTUNREACH|ACCES|PERM|AFNOSUPPORT|ADDRNOTAVAIL)$/),
        });
      } else {
        expect(result.value).toEqual({
          listen: expect.stringMatching(/^E(?:ACCES|PERM)$/),
          host: expect.stringMatching(/^E(?:ACCES|PERM|NETUNREACH)$/),
        });
      }
    } finally { server.close(); }
  }, 20_000);

  function stubPlatform(platform: NodeJS.Platform): void {
    const original = process.platform;
    setProcessPlatform(platform);
    onTestFinished(() => setProcessPlatform(original));
  }

  it.each(["darwin", "linux"] as const)("keeps the launch inside the ready deadline on %s", async platform => {
    stubPlatform(platform);
    runtime.offlineConfinement = true;
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    let signal: AbortSignal | undefined;
    holders.mockSeatbelt = holders.mockLinux = (input) => {
      signal = (input as { signal: AbortSignal }).signal;
      return new Promise(() => {});
    };
    const pending = runBrowserCodeInChild({ code: "return 1", dispatch: vi.fn() });
    const rejected = expect(pending).rejects.toMatchObject({ code: "sandbox-startup-timeout" });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.browserCodeStartupMs);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ stage: "ready-timeout", code: "sandbox-startup-timeout", reason: "failed" });
  });

  it.each([
    "slow launch", "ready timeout", "partial stdout", "early exit",
    "bootstrap refusal", "bootstrap refusal after abort", "abort", "launch timeout",
  ] as const)(
    "scopes MXC startup and reports only safe evidence (%s)", async scenario => {
      stubPlatform("win32");
      const systemRoot = process.env.SystemRoot;
      process.env.SystemRoot = String.raw`C:\Windows`;
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
        if (systemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = systemRoot;
      });
      runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
      runtime.windowsRuntimeActive = true;
      runtime.homePrivacyVerified = true;

      const controller = new AbortController();
      const launch = deferred<unknown>();
      const completion = deferred<{ exitCode: number }>();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const release = vi.fn(async () => {});
      const child = { stdin, stdout, stderr, completion: completion.promise, get workerStatus() { return { state: "unknown" }; } };
      let launchSignal: AbortSignal | undefined;
      holders.mockMxc = (input) => {
        const spec = input as { signal: AbortSignal; onWindowsProcessOwned?: (process: typeof child) => void };
        launchSignal = spec.signal;
        spec.onWindowsProcessOwned?.(child);
        return launch.promise;
      };
      const pending = runBrowserCodeInChild({ code: "return 'private-source'", signal: controller.signal, dispatch: vi.fn() });
      void pending.catch(() => {});

      if (scenario === "bootstrap refusal" || scenario === "bootstrap refusal after abort") {
        const error = new MxcBootstrapRefusedError(5);
        await vi.advanceTimersByTimeAsync(25);
        if (scenario === "bootstrap refusal after abort") controller.abort();
        launch.resolve(Promise.reject(error));
        if (scenario === "bootstrap refusal after abort") {
          await expect(pending).rejects.toMatchObject({ code: "sandbox-aborted" });
          await vi.advanceTimersByTimeAsync(0);
          expect(warn).toHaveBeenCalledOnce();
          expect(warn.mock.calls[0]?.[0]).toMatchObject({ stage: "cancelled", holderState: "unknown" });
          return;
        }
        await expect(pending).rejects.toMatchObject({ code: "sandbox-unavailable", cause: error });
        expect(launchSignal?.aborted).toBe(true);
        expect(release).not.toHaveBeenCalled();
        expect(stdin.readableLength).toBe(0);
        expect(warn).toHaveBeenCalledOnce();
        const record = JSON.parse(emittedWarnings[0] ?? "{}");
        expect(record).toMatchObject({
          stage: "holder-launch",
          phase: "launch-pending",
          admissionMs: expect.any(Number),
          launchMs: 25,
          workerReadyWaitMs: null,
          holderState: "unknown",
          win32Status: 5,
          errorName: "MxcBootstrapRefusedError",
          typedCode: "bootstrap-refused",
          stdoutBytes: 0,
          completeFrames: 0,
          stderrTail: "",
        });
        expect(record).not.toHaveProperty("exitCode");
        expect(emittedWarnings[0]).not.toMatch(/private|app\.asar/u);
        return;
      }

      if (scenario === "abort" || scenario === "launch timeout") {
        if (scenario === "abort") controller.abort();
        else {
          await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.browserCodeMxcLaunchMs - 1);
          expect(launchSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        }
        await expect(pending).rejects.toMatchObject({ code: scenario === "abort" ? "sandbox-aborted" : "sandbox-startup-timeout" });
        expect(launchSignal?.aborted).toBe(true);
        launch.resolve({ confinement: "windows-mxc", process: child, release });
        await vi.advanceTimersByTimeAsync(0);
        expect(release).toHaveBeenCalledOnce();
        expect(stdin.readableLength).toBe(0);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]?.[0]).toMatchObject({
          stage: scenario === "abort" ? "cancelled" : "launch-timeout", phase: "launch-pending", holderState: "unknown",
        });
        return;
      }

      if (scenario === "slow launch") {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.browserCodeStartupMs + 1);
        stdin.once("data", () => stdout.write(encodeCodeSandboxFrame({ type: "done", value: 7, logs: [] })));
      }
      if (scenario === "early exit") {
        expect(stderr.listenerCount("data")).toBe(1);
        stderr.write(`MODULE_NOT_FOUND ${"prefix-dropped".repeat(150)}Error [ERR_ACCESS_DENIED]: 'c:/Program Files/Ave/resources/app.asar' token=private-token\u001b[31m\u202e`);
      }
      launch.resolve({ confinement: "windows-mxc", process: child, release });
      await vi.advanceTimersByTimeAsync(0);

      if (scenario === "slow launch") {
        stdout.write(encodeCodeSandboxFrame({ type: "ready" }));
        await expect(pending).resolves.toMatchObject({ value: 7, confinement: "windows-mxc" });
        expect(warn).not.toHaveBeenCalled();
        return;
      }

      const partialStdout = scenario === "partial stdout";
      if (partialStdout) stdout.write(Buffer.alloc(3));
      if (scenario === "early exit") completion.resolve({ exitCode: 23 });
      else await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.browserCodeStartupMs);
      await expect(pending).rejects.toMatchObject({ code: scenario === "early exit" ? "sandbox-exited" : "sandbox-startup-timeout" });
      expect(release).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      const record = JSON.parse(emittedWarnings[0] ?? "{}");
      expect(record).toMatchObject({
        stage: scenario === "early exit" ? "worker-ready" : "ready-timeout",
        phase: partialStdout ? "bytes-seen" : "launched",
        admissionMs: expect.any(Number),
        launchMs: expect.any(Number),
        workerReadyWaitMs: scenario === "early exit" ? expect.any(Number) : TOOL_TIMEOUT_POLICY.browserCodeStartupMs,
        holderState: scenario === "early exit" ? "exited" : "unknown",
        ...(scenario === "early exit" ? { exitCode: 23, stderrTail: expect.stringContaining("ERR_ACCESS_DENIED") } : { stderrTail: "" }),
        stdoutBytes: partialStdout ? 3 : 0,
        completeFrames: 0,
      });
      expect(record.stderrTail).not.toMatch(/MODULE_NOT_FOUND|prefix-dropped|private-token|Program Files|[\p{Cc}\p{Cf}]/u);
      expect(emittedWarnings[0]).not.toContain("private-source");
    },
  );

  it.each(["abort", "timeout"])("releases a holder that becomes ready after startup %s without writing a run frame", async cause => {
    stubPlatform("darwin");
    runtime.offlineConfinement = true;
    const controller = new AbortController();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const release = vi.fn(async () => {});
    const startup = deferred<unknown>();
    let holderSignal: AbortSignal | undefined;
    const spawn = async (input: unknown) => {
      holderSignal = (input as { signal: AbortSignal }).signal;
      return startup.promise;
    };
    holders.mockSeatbelt = spawn;
    holders.mockLinux = spawn;
    holders.mockMxc = spawn;
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    const pending = runBrowserCodeInChild({
      code: "return 1", signal: controller.signal, startupTimeoutMs: cause === "abort" ? 5000 : 10, dispatch: vi.fn(),
    });
    if (cause === "abort") controller.abort();
    await expect(pending).rejects.toMatchObject({ code: cause === "abort" ? "sandbox-aborted" : "sandbox-startup-timeout" });
    expect(holderSignal?.aborted).toBe(true);
    startup.resolve({ confinement: "windows-mxc", process: { stdin, stdout, stderr: new PassThrough(), completion: Promise.resolve({ exitCode: 0 }) }, release });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    stdout.write(encodeCodeSandboxFrame({ type: "ready" }));
    expect(stdin.readableLength).toBe(0);
  });

  it.skipIf(process.platform === "win32")("runs the interpreter only inside the offline holder with bundle-only permissions", async () => {

    const launcherSource = readFileSync(join(repositoryRoot(), "src/main/browser/browser-code-sandbox-process.ts"), "utf8");
    expect(launcherSource).not.toContain("./browser-code-sandbox.js");

    const dispatched: Array<{ method: string; args: Record<string, unknown> }> = [];
    const outcome = await runBrowserCodeInChild({
      code: `
        const snap = await browser.snapshot({ interactive: true });
        print("seen:", snap.body);
        return { tab: snap.header.tabId, ok: snap.ok };
      `,
      dispatch: async (method, args) => {
        dispatched.push({ method, args });
        return {
          ok: true,
          result: { ok: true, isError: false, header: { tabId: "tab-7" }, body: "button Ok", raw: "", hasImage: false },
        };
      },
    });

    expect(outcome.confinement).toBe(process.platform === "darwin" ? "macos-seatbelt" : "linux-container");
    expect(outcome.calls).toBe(1);
    expect(outcome.logs).toEqual(["seen: button Ok"]);
    expect(outcome.value).toEqual({ tab: "tab-7", ok: true });
    expect(dispatched).toEqual([{ method: "snapshot", args: { interactive: true } }]);

    expect(runtime.spawnArgs).toHaveLength(1);
    const args = runtime.spawnArgs[0] ?? [];
    expect(args).toContain("--disallow-code-generation-from-strings");
    expect(args).toContain("--permission");
    expect(args).toContain(`--allow-fs-read=${bundleDir}`);
    expect(args.filter((arg) => arg.startsWith("--allow-fs-write"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--allow-child-process"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--allow-worker"))).toEqual([]);
    expect(args.at(-1)).toBe(join(bundleDir, CODE_SANDBOX_CHILD_FILE));

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it.skipIf(process.platform === "win32")("starts a session's standby in the same offline holder, with the same flags, and runs one script in it", async () => {
    const dispatch = async () => ({
      ok: true as const,
      result: { ok: true, isError: false, header: { tabId: "tab-7" }, body: "button Ok", raw: "", hasImage: false },
    });
    const code = "const snap = await browser.snapshot({ interactive: true }); return snap.body;";
    try {
      const first = await runBrowserCodeInChild({ code, dispatch, standbyKey: "holder-session" });
      expect(first.confinement).toBe(process.platform === "darwin" ? "macos-seatbelt" : "linux-container");
      // The run's own holder and the session's standby, launched by the same holder route with identical arguments.
      await expect.poll(() => runtime.spawnArgs.length, { timeout: 10_000 }).toBe(2);
      expect(runtime.spawnArgs[1]).toEqual(runtime.spawnArgs[0]);
      expect(runtime.unconfinedSpawns).toEqual([]);

      const second = await runBrowserCodeInChild({ code, dispatch, standbyKey: "holder-session" });
      expect(second).toMatchObject({ value: "button Ok", confinement: first.confinement });
      // The second run took the standby: the only new holder is the next standby.
      await expect.poll(() => runtime.spawnArgs.length, { timeout: 10_000 }).toBe(3);
      expect(runtime.seatbeltCalls + runtime.linuxCalls).toBe(3);
    } finally {
      releaseBrowserCodeStandbys(() => true);
    }
    await expect.poll(getManagedChildProcessCount, { timeout: 10_000 }).toBe(0);
  });

  it("runs a development build's Windows container child from the staged copy and grants nothing outside it", async () => {
    const { _resetMxcDevHolderHostForTest, setMxcDevHolderHost } = await import("../../../permissions/mxc-holder-host.js");
    const originalFs = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    const layoutDir = originalFs.mkdtempSync(join(cacheDir, "dev-holder-"));
    onTestFinished(() => originalFs.rmSync(layoutDir, { recursive: true, force: true, maxRetries: 5 }));
    const staged = join(layoutDir, "runtime", "mxc-dev-holder", "0".repeat(32));
    const main = join(staged, "resources", "app.asar.unpacked", "app-0123456789abcdef", "dist", "src", "main");
    originalFs.mkdirSync(main, { recursive: true });
    originalFs.writeFileSync(join(staged, "electron.exe"), "");
    originalFs.writeFileSync(join(main, CODE_SANDBOX_CHILD_FILE), "");
    setProcessPlatform("win32");
    setMxcDevHolderHost({ executable: join(staged, "electron.exe"), resources: join(staged, "resources"), home: layoutDir,
      supervisorEntry: join(main, "mxc-extension-supervisor.js"), entries: { [CODE_SANDBOX_CHILD_FILE]: join(main, CODE_SANDBOX_CHILD_FILE) } });
    onTestFinished(_resetMxcDevHolderHostForTest);
    const checkout = join(layoutDir, "checkout");
    const request = buildWindowsCodeSandboxHolderRequest(process.execPath, join(checkout, "dist", "src", "main", CODE_SANDBOX_CHILD_FILE), checkout);
    const root = originalFs.realpathSync.native(staged);
    const inside = (path: string) => !relative(root, originalFs.realpathSync.native(path)).startsWith("..");
    expect(request.args.at(-1)).toBe(join(main, CODE_SANDBOX_CHILD_FILE));
    const nodeReads = request.args.filter(arg => arg.startsWith("--allow-fs-read=")).map(arg => arg.slice("--allow-fs-read=".length));
    for (const path of [...request.allowRead, ...request.ownedReadRoots, ...nodeReads]) expect(inside(path), path).toBe(true);
    expect(request.allowRead).toEqual([root, main]);
  });

  it("limits the packaged child to its native bundle and archive paths", () => {
    const archive = join(bundleDir, "app.asar");
    const main = join(archive, "dist", "src", "main");
    expect(resolveCodeSandboxReadRoots(join(main, CODE_SANDBOX_CHILD_FILE))).toEqual([main, archive]);
    expect(buildCodeSandboxNodeArgs(join(bundleDir, CODE_SANDBOX_CHILD_FILE))).toEqual([
      "--disallow-code-generation-from-strings",
      "--max-old-space-size=64",
      "--permission",
      `--allow-fs-read=${bundleDir}`,
      join(bundleDir, CODE_SANDBOX_CHILD_FILE),
    ]);
  });

  it.skipIf(process.platform === "win32")("blocks host filesystem and dynamic code generation inside the separate child", async () => {
    runtime.mainDir = bundleDir;
    await expect(runBrowserCodeInChild({
      code: `return process.versions.node;`,
      dispatch: async () => ({ ok: false, error: "unexpected" }),
    })).rejects.toMatchObject({ code: "sandbox-reference-error" });

    // Even if a rogue child script attempts fs.readFileSync or spawnSync, Node --permission inside the child blocks it.
    const { spawnManaged } = await import("../../managed-child-processes.js");
    const probeChild = spawnManaged(process.execPath, [
      ...buildCodeSandboxNodeArgs(join(bundleDir, CODE_SANDBOX_CHILD_FILE)).slice(0, -1),
      "-e",
      "const fs=require('node:fs'); let res=[]; try{fs.readFileSync('/etc/hosts')}catch(e){res.push(e.code)} console.log(res.join(','));",
    ], { env: { ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"] }, { label: "perm-probe" });
    const out = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      (probeChild.stdout as PassThrough).on("data", (c: Buffer) => chunks.push(c));
      probeChild.once("close", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    });
    expect(out).toBe("ERR_ACCESS_DENIED");
    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it.skipIf(process.platform === "win32")("terminates the child immediately without returning to try/catch on hostRefused", async () => {
    runtime.mainDir = bundleDir;
    const dispatched: string[] = [];
    await expect(runBrowserCodeInChild({
      code: `
        try {
          await browser.click({ ref: "e1" });
        } catch (err) {
          await browser.click({ ref: "e2" });
          return "bypassed";
        }
        return "after";
      `,
      dispatch: async (method) => {
        dispatched.push(method);
        return { ok: false, error: "User denied action", hostRefused: true };
      },
    })).rejects.toThrow(BrowserCodeHostRefusalError);

    expect(dispatched).toEqual(["click"]);

    // Fire-and-forget browser calls cannot exit cleanly while host calls are still in flight.
    await expect(runBrowserCodeInChild({
      code: `browser.wait({ timeMs: 10 }); return "early";`,
      dispatch: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
      },
    })).rejects.toMatchObject({ code: "sandbox-protocol", message: "Execution ended with pending browser calls" });

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it.skipIf(process.platform === "win32")("pauses execution budget while awaiting slow host dispatch and enforces timeout on CPU-bound child loops", async () => {
    runtime.mainDir = bundleDir;

    // Dispatch takes 80ms while executionBudgetMs is 40ms -> succeeds because host wait is paused.
    const slowOutcome = await runBrowserCodeInChild({
      code: `const res = await browser.wait({ timeMs: 10 }); return res.ok;`,
      executionBudgetMs: 40,
      dispatch: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
      },
    });
    expect(slowOutcome.value).toBe(true);

    // Expensive string/array work well below maxSteps exhausts executionBudgetMs and terminates child cleanly.
    await expect(runBrowserCodeInChild({
      code: `
        const s = "a".repeat(20000);
        let acc = 0;
        for (let i = 0; i < 4000; i++) {
          acc += s.split("").join("").length;
        }
        return acc;
      `,
      executionBudgetMs: 15,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toMatchObject({ code: "sandbox-timeout" });

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("routes through the OS offline holder confinement path when active", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    runtime.mainDir = bundleDir;
    runtime.offlineConfinement = true;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let releaseResolve!: () => void;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>((r) => {
      releaseResolve = () => r({ exitCode: 0, timedOut: false });
    });
    stdin.on("data", (chunk: Buffer) => {
      // Echo done frame after receiving run command.
      if (chunk.length > 4) {
        stdout.write(encodeCodeSandboxFrame({ type: "done", value: { confined: true }, logs: [] }));
      }
    });
    const fakeHolder = {
      process: { id: 999, stdin, stdout, stderr, completion, dispose: async () => {} },
      release: async () => { releaseResolve(); },
    };
    if (process.platform === "darwin") holders.mockSeatbelt = async () => fakeHolder;
    else holders.mockLinux = async () => fakeHolder;

    queueMicrotask(() => stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
    const outcome = await runBrowserCodeInChild({
      code: `return { confined: true };`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    });
    expect(outcome.confinement).toBe(process.platform === "darwin" ? "macos-seatbelt" : "linux-container");
    expect(outcome.value).toEqual({ confined: true });
    expect(runtime.spawnArgs[0]).toContain("--disallow-code-generation-from-strings");
    expect(runtime.spawnArgs[0]).toContain("--permission");
    expect(runtime.holderReadRoots).toEqual([posixExecutableReadRoot(process.execPath), bundleDir]);

    // When loaded from a dev checkout (even with a relocated Electron wrapper outside node_modules),
    // POSIX offline readRoots include only its package.json file, never the checkout dir itself.
    const checkoutEntry = join(repositoryRoot(), "dist/src/main", CODE_SANDBOX_CHILD_FILE);
    const devRoots = resolveCodeSandboxPosixReadRoots("/tmp/ave-e2e-bg/Electron.app/Contents/MacOS/Electron", checkoutEntry, "darwin");
    expect(devRoots).toContain("/tmp/ave-e2e-bg/Electron.app/Contents");
    expect(devRoots).toContain(join(repositoryRoot(), "package.json"));
    expect(devRoots).not.toContain(repositoryRoot());
  });

  it.each([
    "packaged", "archive outside install", "unpacked", "unpacked under an archive-like ancestor", "unpacked app.asar project",
    "unpacked APP.ASAR project", "unrelated project archive", "virtual entry without a valid archive root",
  ])("admits only physical Windows MXC read roots (%s)", async layout => {
    const originalFs = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    const layoutDir = originalFs.mkdtempSync(join(cacheDir, "layout-"));
    onTestFinished(() => originalFs.rmSync(layoutDir, { recursive: true, force: true, maxRetries: 5 }));
    const archive = join(layoutDir, layout === "virtual entry without a valid archive root" ? "worker.asar" : "app.asar");
    if (["packaged", "archive outside install", "unrelated project archive", "virtual entry without a valid archive root"].includes(layout)) {
      originalFs.writeFileSync(archive, "");
      runtime.projectRoot = archive;
      if (layout !== "unrelated project archive") {
        runtime.mainDir = join(archive, "dist", "src", "main");
        runtime.virtualArchiveEntry = {
          path: join(runtime.mainDir, CODE_SANDBOX_CHILD_FILE),
          stat: originalFs.statSync(archive),
        };
      }
    } else if (layout !== "unpacked") {
      const projectName = layout === "unpacked APP.ASAR project" ? "APP.ASAR" : "app.asar";
      runtime.projectRoot = layout === "unpacked under an archive-like ancestor"
        ? join(layoutDir, "checkout.asar", "project")
        : join(layoutDir, projectName);
      runtime.mainDir = join(runtime.projectRoot, "dist", "src", "main");
      originalFs.mkdirSync(runtime.mainDir, { recursive: true });
      originalFs.writeFileSync(join(runtime.mainDir, CODE_SANDBOX_CHILD_FILE), "");
    }
    const entry = join(runtime.mainDir, CODE_SANDBOX_CHILD_FILE);
    const originalExecPath = hostExecutable();
    const command = layout === "packaged" ? join(layoutDir, "Ave.exe") : originalExecPath;
    if (command !== originalExecPath) originalFs.writeFileSync(command, "");
    const installDir = dirname(originalFs.realpathSync.native(command));
    const expectedMxcRoots = [installDir, layout === "packaged" || layout === "archive outside install" ? archive : runtime.mainDir];
    const args = buildCodeSandboxNodeArgs(entry);
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let releaseResolve!: () => void;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>((r) => {
      releaseResolve = () => r({ exitCode: 0, timedOut: false });
    });
    stdin.on("data", (chunk: Buffer) => {
      if (chunk.length > 4) {
        stdout.write(encodeCodeSandboxFrame({ type: "done", value: { mxcConfined: true }, logs: [] }));
      }
    });
    holders.mockMxc = async () => ({
      confinement: "windows-mxc",
      process: { id: 999, stdin, stdout, stderr, completion, dispose: async () => {} },
      release: async () => { releaseResolve(); },
    });

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const originalSystemRoot = process.env.SystemRoot;
    configureHostExecutable(command);
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.SystemRoot = "C:\\Windows";
    try {
      queueMicrotask(() => stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
      if (layout === "virtual entry without a valid archive root") {
        const failure = await runBrowserCodeInChild({ code: "return 1", dispatch: vi.fn() }).catch(error => error);
        expect(failure).toBeInstanceOf(BrowserCodeSandboxProcessError);
        expect(failure).toMatchObject({ code: "sandbox-entry-boundary-invalid" });
        expect(runtime.mxcCalls).toBe(0);
        return;
      }
      const outcome = await runBrowserCodeInChild({
        code: `return { mxcConfined: true };`,
        dispatch: async () => ({ ok: false, error: "unused" }),
      });

      expect(runtime.mxcCalls).toBe(1);
      expect(runtime.seatbeltCalls).toBe(0);
      expect(runtime.linuxCalls).toBe(0);
      expect(outcome.confinement).toBe("windows-mxc");
      expect(outcome.value).toEqual({ mxcConfined: true });

      const mxcInput = runtime.mxcInputs[0];
      expect(mxcInput).toMatchObject({
        label: "browser-code-sandbox",
        replacementScope: "browser-code-sandbox",
        allowWrite: [],
        egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "browser-code", network: "offline" },
        workerTransport: "stdio-control-v1",
      });
      expect((mxcInput?.baseEnv as Record<string, unknown> | undefined)?.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(mxcInput?.args).toEqual(args);
      expect(args).toContain("--disallow-code-generation-from-strings");
      expect(args).toContain("--max-old-space-size=64");
      expect(args).toContain("--permission");
      expect(args).toContain(`--allow-fs-read=${runtime.mainDir}`);
      if (layout === "packaged" || layout === "archive outside install") expect(args).toContain(`--allow-fs-read=${archive}`);
      expect(mxcInput?.cwd).toBeUndefined(); // The adapter uses its private staging HOME.
      expect(mxcInput?.command).toBe(command);
      expect(mxcInput?.allowRead).toEqual(expectedMxcRoots);
      expect(mxcInput?.ownedReadRoots).toEqual(expectedMxcRoots);
      expect(args.filter((arg) => arg.startsWith("--allow-fs-write"))).toEqual([]);
      expect(args.filter((arg) => arg.startsWith("--allow-child-process"))).toEqual([]);
      expect(args.filter((arg) => arg.startsWith("--allow-worker"))).toEqual([]);
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
      configureHostExecutable(originalExecPath);
      if (originalSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = originalSystemRoot;
    }
  });

  it.each(["immediate", "late", "unrecognized"])("emits a bounded structured record for launch failure (%s)", async scenario => {
    stubPlatform("darwin");
    let rejectStartup!: (error: Error) => void;
    const startup = new Promise<never>((_resolve, reject) => { rejectStartup = reject; });
    const privatePayload = { env: "private-env", source: "private-source", body: "private-body" };
    const error = Object.assign(new Error(JSON.stringify({ ...privatePayload, padding: "x".repeat(1000) })),
      { code: scenario === "unrecognized" ? "PRIVATE_CODE" : "EACCES", name: "PrivateName" });
    runtime.offlineConfinement = true;
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    holders.mockSeatbelt = holders.mockLinux = holders.mockMxc = () => startup;
    const late = scenario === "late";
    const pending = runBrowserCodeInChild({ code: "return 1", startupTimeoutMs: late ? 10 : 5000, dispatch: vi.fn() });
    if (late) await expect(pending).rejects.toMatchObject({ code: "sandbox-startup-timeout" });
    rejectStartup(error);
    if (!late) {
      await expect(pending).rejects.toMatchObject({ code: "sandbox-unavailable", message: "code sandbox unavailable" });
      expect(await pending.catch((failure: BrowserCodeSandboxProcessError) => failure.cause)).toBe(error);
    }
    await vi.waitFor(() => expect(emittedWarnings).toHaveLength(late ? 2 : 1));
    const record = {
      stage: "holder-launch", code: "sandbox-unavailable", reason: "failed",
      ...(scenario === "unrecognized" ? {} : { errno: "EACCES" }),
    };
    const emitted = emittedWarnings.at(-1) ?? "";
    expect(emitted.length).toBeLessThanOrEqual(256);
    expect(JSON.parse(emitted)).toEqual({ level: 40, time: expect.any(Number), module: "browser-code-sandbox", ...record });
    expect(emitted).not.toMatch(/private-env|private-source|private-body|PRIVATE_CODE|PrivateName/u);
    expect(warn).toHaveBeenLastCalledWith(record);
    if (late) expect(JSON.parse(emittedWarnings[0] ?? "{}")).toMatchObject({ stage: "ready-timeout", code: "sandbox-startup-timeout" });
  });

  it.each([
    { wrapped: false, sdkCode: "backend_error", expectedSdkCode: "backend_error" },
    { wrapped: true, sdkCode: "policy_validation", expectedSdkCode: "policy_validation" },
    { wrapped: false, sdkCode: "private-sdk-code", expectedSdkCode: undefined },
  ])("logs only allow-listed native startup tokens ($wrapped, $sdkCode)", async ({ wrapped, sdkCode, expectedSdkCode }) => {
    stubPlatform("win32");
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    const refusal = new MxcLaunchRejectedError("private-message", {
      code: sdkCode, operation: "private-operation", nativeCode: "private-status", ffiStatus: 7,
    });
    const cleanup = () => new Error("private-cleanup");
    const wrap = (error: Error) => new MxcProcessCleanupError("private-wrapper", { cause: new AggregateError([error, cleanup()]) });
    holders.mockMxc = async () => { throw wrapped ? wrap(wrap(refusal)) : refusal; };

    await expect(runBrowserCodeInChild({ code: "return 1", dispatch: vi.fn() })).rejects.toMatchObject({ code: "sandbox-unavailable" });
    expect(warn).toHaveBeenCalledOnce();
    const record = JSON.parse(emittedWarnings[0] ?? "{}");
    expect(record).toMatchObject({
      errorName: wrapped ? "MxcProcessCleanupError" : "MxcLaunchRejectedError",
      typedCode: wrapped ? "cleanup-unverified" : "launch-rejected",
    });
    if (expectedSdkCode === undefined) expect(record).not.toHaveProperty("sdkCode");
    else expect(record.sdkCode).toBe(expectedSdkCode);
    expect(emittedWarnings[0]).not.toContain("private-");
  });

  it.each(["deadline", "cancellation"])("logs a startup %s once when launch rejects with the same signal reason", async scenario => {
    stubPlatform("darwin");
    const controller = new AbortController();
    const launching = deferred<void>();
    const spawn = (input: unknown) => new Promise<never>((_resolve, reject) => {
      const { signal } = input as { signal: AbortSignal };
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      launching.resolve();
    });
    runtime.offlineConfinement = true;
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    holders.mockSeatbelt = holders.mockLinux = holders.mockMxc = spawn;
    const deadline = scenario === "deadline";
    const pending = runBrowserCodeInChild({
      code: "return 1", startupTimeoutMs: deadline ? 10 : 5000, signal: controller.signal, dispatch: vi.fn(),
    });
    await launching.promise;
    if (!deadline) controller.abort(new Error("caller stopped"));
    await expect(pending).rejects.toMatchObject({ code: deadline ? "sandbox-startup-timeout" : "sandbox-aborted" });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(emittedWarnings[0] ?? "{}")).toMatchObject({ stage: deadline ? "ready-timeout" : "cancelled" });
  });

  it("logs a late independent launch rejection after the caller aborts", async () => {
    stubPlatform("darwin");
    const controller = new AbortController();
    let rejectStartup!: (error: Error) => void;
    const startup = new Promise<never>((_resolve, reject) => { rejectStartup = reject; });
    const spawn = vi.fn(() => startup);
    runtime.offlineConfinement = true;
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    holders.mockSeatbelt = holders.mockLinux = holders.mockMxc = spawn;
    const pending = runBrowserCodeInChild({ code: "return 1", signal: controller.signal, dispatch: vi.fn() });
    expect(spawn).toHaveBeenCalledOnce();

    const reason = new Error("caller stopped");
    controller.abort(reason);
    await expect(pending).rejects.toMatchObject({ code: "sandbox-aborted" });
    expect(warn).toHaveBeenCalledExactlyOnceWith({ stage: "cancelled", code: "sandbox-aborted", reason: "failed" });

    rejectStartup(Object.assign(new Error(reason.message), { code: "EACCES" }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(warn).toHaveBeenLastCalledWith({
      stage: "holder-launch", code: "sandbox-unavailable", reason: "failed", errno: "EACCES",
    });
  });

  it.each(["verified", "rejected", "cancelled during release"])("holds the Windows replacement scope until verified cleanup (%s)", async result => {
    // A failed scoped cleanup stays owned for the app lifetime. Isolate the registry per case.
    vi.resetModules();
    const { registerMxcHolderLifetime } = await import("../../../permissions/mxc-holder-lifetime.js");
    const { runBrowserCodeInChild: run } = await import("../../../__tests__/support/browser-code-runner.js");
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;
    const releasing = deferred<void>();
    const stopped = deferred<void>();
    const cleanup = vi.fn(async () => {
      releasing.resolve();
      await stopped.promise;
      if (result === "rejected") throw new Error("native exit not verified");
    });
    let launches = 0;
    let termination: Promise<boolean> | undefined;
    holders.mockMxc = async input => {
      const { label, replacementScope } = input as { label: string; replacementScope: string };
      const lifetime = registerMxcHolderLifetime(label, cleanup, { replacementScope });
      termination = lifetime.termination;
      launches++;
      const stdin = new PassThrough(), stdout = new PassThrough();
      stdin.once("data", () => stdout.write(encodeCodeSandboxFrame({ type: "done", value: 1, logs: [] })));
      queueMicrotask(() => stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
      return { confinement: "windows-mxc", release: lifetime.release,
        process: { stdin, stdout, stderr: new PassThrough(), completion: new Promise(() => {}) } };
    };
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    const root = process.env.SystemRoot;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.SystemRoot = "C:\\Windows";
    try {
      const execute = (signal?: AbortSignal) => run({ code: "return 1", dispatch: vi.fn(), signal });
      const controller = new AbortController();
      const first = execute(controller.signal);
      await releasing.promise;
      if (result === "cancelled during release") {
        controller.abort();
        // Cancellation must win by the next event-loop turn, with cleanup still pending.
        const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
        await expect(Promise.race([first, nextTurn])).rejects.toMatchObject({ code: "sandbox-aborted" });
      }
      await expect(execute()).rejects.toMatchObject({ code: "sandbox-unavailable" });
      expect(launches).toBe(1);
      stopped.resolve();
      if (result === "rejected") {
        await expect(first).rejects.toMatchObject({ code: "sandbox-cleanup-unverified" });
        expect(warn).toHaveBeenLastCalledWith({
          stage: "cleanup", code: "sandbox-cleanup-unverified", reason: "release-rejected",
        });
        await expect(execute()).rejects.toMatchObject({ code: "sandbox-unavailable" });
        expect(launches).toBe(1);
        expect(cleanup).toHaveBeenCalledOnce();
        expect(runtime.mxcCalls).toBe(1);
      } else {
        await expect(termination).resolves.toBe(true);
        expect(cleanup).toHaveBeenCalledOnce();
        if (result === "verified") await expect(first).resolves.toMatchObject({ value: 1 });
        await expect(execute()).resolves.toMatchObject({ value: 1 });
        expect(launches).toBe(2);
      }
    } finally {
      stopped.resolve();
      if (original) Object.defineProperty(process, "platform", original);
      if (root === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = root;
      vi.resetModules();
    }
  });

  it("runs unconfined on Windows whenever MXC requirements are unmet, naming the unmet requirement", async () => {
    runtime.mainDir = bundleDir;
    const scenarios = [
      { windowsPlan: undefined, windowsRuntimeActive: false, homePrivacyVerified: false, reason: "holder-plan-missing" },
      { windowsPlan: { selectedBackend: "mxc", readiness: "checking" }, windowsRuntimeActive: false, homePrivacyVerified: false, reason: "holder-plan-not-ready" },
      { windowsPlan: { selectedBackend: "mxc", readiness: "ready" }, windowsRuntimeActive: false, homePrivacyVerified: true, reason: "runtime-inactive" },
      { windowsPlan: { selectedBackend: "mxc", readiness: "ready" }, windowsRuntimeActive: true, homePrivacyVerified: false, reason: "home-privacy-unverified" },
    ];

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      for (const scenario of scenarios) {
        runtime.windowsPlan = scenario.windowsPlan;
        runtime.windowsRuntimeActive = scenario.windowsRuntimeActive;
        runtime.homePrivacyVerified = scenario.homePrivacyVerified;
        runtime.spawnArgs = [];
        runtime.mxcCalls = 0;
        runtime.unconfinedSpawns = [];
        warn.mockClear();

        await expect(runBrowserCodeInChild({ code: "return 1", dispatch: vi.fn() }))
          .resolves.toMatchObject({ value: 1, confinement: "none" });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          { stage: "holder-admission", code: "sandbox-unconfined", reason: scenario.reason },
        );
        expect(runtime.mxcCalls).toBe(0);
        expect(runtime.spawnArgs).toEqual([]);
        expect(runtime.unconfinedSpawns).toHaveLength(1);
      }
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("fails clearly if the child entry file is missing and never falls back to in-process evaluation", async () => {
    const emptyDir = mkdtempSync(join(cacheDir, "empty-"));
    runtime.mainDir = emptyDir;
    await expect(runBrowserCodeInChild({
      code: `return 1 + 1;`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toThrow(BrowserCodeSandboxProcessError);

    // Malformed child script triggering protocol error also fails cleanly and reaps child.
    const badDir = mkdtempSync(join(cacheDir, "bad-"));
    writeFileSync(join(badDir, CODE_SANDBOX_CHILD_FILE), "process.exit(2);\n");
    runtime.mainDir = badDir;
    await expect(runBrowserCodeInChild({
      code: `return 1;`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toThrow(BrowserCodeSandboxProcessError);
    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("ships browser-code-sandbox-child as a root file in the main bundle manifest", async () => {
    const { MAIN_ENTRY_POINTS } = await import("../../../../scripts/lib/main-entry-points.mjs");
    const budget = createRequire(import.meta.url)("../../../../scripts/lib/main-bundle-budget.mjs") as {
      MAIN_BUNDLE_ROOT_FILES: readonly string[]; isSafeMainBundleManifestPath(path: string): boolean;
    };
    expect(budget.MAIN_BUNDLE_ROOT_FILES).toContain(CODE_SANDBOX_CHILD_FILE);
    expect(budget.isSafeMainBundleManifestPath(CODE_SANDBOX_CHILD_FILE)).toBe(true);
    expect(MAIN_ENTRY_POINTS["browser-code-sandbox-child"]).toBe("src/main/browser/browser-code-sandbox-child-main.ts");
  });
});
