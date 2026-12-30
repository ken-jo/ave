import type { ChildProcess, ExecFileOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { ListenOptions, Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBirthTimeProbe } from "../../lib/file-identity.js";
import type { PosixFilesystemGrants, PosixPolicyLookups } from "../mxc-posix.js";
import type { ProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { UNIX_SOCKET_PATH_MAX } from "../egress-invocation-listener.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { waitForLinuxLauncher } from "../mxc-linux-holder-launch.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST, _probeLinuxHolderRouteForTest, _runLinuxCanaryForTest, _runLinuxHolderCanaryForTest } from "../mxc-linux.js";

const hooks = vi.hoisted(() => ({
  start: vi.fn(), validate: vi.fn(), recordHolder: vi.fn(), release: vi.fn(), warn: vi.fn(),
  beforeProxyBind: vi.fn<(path: string) => void>(),
  afterProxyClose: vi.fn<() => void>(),
  beforeTranslate: vi.fn<() => void>(),
  dryRunShell: vi.fn<(path: string) => Promise<void>>(), enforceSocketBudget: false,
  checkedCalls: [] as (readonly string[])[],
  connect: vi.fn(), realSockets: false, ipv6Unavailable: false, ipv6: undefined as Server | undefined, ipv6Connections: 0,
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const runFile = promisify(actual.execFile);
  const execFile = Object.assign(actual.execFile.bind(undefined), {
    [promisify.custom]: async (file: string, args: string[], options: ExecFileOptions) => {
      if (file.endsWith("/shell-launcher") && args[0] === "--dry-run") {
        await hooks.dryRunShell(args[2] ?? "");
        return { stdout: "", stderr: "" };
      }
      if (!hooks.realSockets && file === "/bin/bash" && args[2] === "connect") {
        hooks.connect(...args);
        return { stdout: "", stderr: "" };
      }
      return runFile(file, args, options);
    },
  });
  return { ...actual, execFile };
});
vi.mock("node:net", async importOriginal => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    createServer: (...args: Parameters<typeof net.createServer>) => {
      const server = net.createServer(...args);
      const listen = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation((...args: unknown[]) => {
        if (hooks.enforceSocketBudget && typeof args[0] === "string" && Buffer.byteLength(args[0]) > 107) {
          queueMicrotask(() => server.emit("error", new Error("Linux pathname socket exceeds 107 bytes")));
          return server;
        }
        const options = args[0] as ListenOptions;
        const host = options?.host;
        if (host !== "::1" && host !== "127.0.0.1") return Reflect.apply(listen, server, args);
        const ipv6 = host === "::1";
        expect(options.ipv6Only).toBe(ipv6);
        if (ipv6) {
          hooks.ipv6 = server;
          if (hooks.ipv6Unavailable) {
            queueMicrotask(() => server.emit("error", new Error("EADDRNOTAVAIL")));
            return server;
          }
          if (hooks.realSockets) server.on("connection", () => { hooks.ipv6Connections++; });
        }
        if (hooks.realSockets) return Reflect.apply(listen, server, args);

        const address = { address: host, family: ipv6 ? "IPv6" : "IPv4", port: ipv6 ? 41006 : 41004 };
        const reportAddress = vi.spyOn(server, "address").mockReturnValue(address);
        vi.spyOn(server, "close").mockImplementation(() => {
          reportAddress.mockReturnValue(null);
          return server;
        });
        const onListening = args[1] as () => void;
        queueMicrotask(onListening);
        return server;
      });
      return server;
    },
  };
});
vi.mock("../../lib/logger.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (name: string) => name === "mxc-linux" ? { ...actual.createLogger(name), warn: hooks.warn } : actual.createLogger(name),
  };
});
vi.mock("../egress-invocation-listener.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../egress-invocation-listener.js")>();
  return {
    ...actual,
    openInvocationProxySocketListener: async (options: Parameters<typeof actual.openInvocationProxySocketListener>[0]) => {
      hooks.beforeProxyBind(options.socketPath);
      hooks.validate.mockImplementation((script: string) => {
        const host = script.match(/[a-f0-9]{32}-bridge\.localhost/u)?.[0];
        if (host !== undefined) options.onRefused?.(host, "");
      });
      const listener = await actual.openInvocationProxySocketListener(options);
      return { ...listener, close: async () => { await listener.close(); hooks.afterProxyClose(); } };
    },
  };
});
vi.mock("../mxc-linux-raw-ip.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-linux-raw-ip.js")>(),
  openLinuxRawIpHostTargets: async () => undefined,
}));
vi.mock("../mxc-linux-placeholders.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-linux-placeholders.js")>(),
  holdMxcLinuxPlaceholders: async (lookups: PosixPolicyLookups, rank: (lookups: PosixPolicyLookups) => PosixFilesystemGrants) => {
    // Preserve the real holder's precondition for ranking on filesystems that report birth times.
    await prepareBirthTimeProbe();
    return {
      grants: rank(lookups), validate() {}, recordHolder: hooks.recordHolder, async recordLauncher() {}, release: hooks.release,
    };
  },
}));
vi.mock("../mxc-linux-holder-launch.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mxc-linux-holder-launch.js")>();
  type Request = Parameters<typeof actual.checkBwrapCall>[1];
  return {
    ...actual,
    // No launcher runs here. Each leg's request still passes the real recorded-call check, as a call in a flat order:
    // a private /tmp, the read-only rows, the writable rows, then each deny. That order is enough only because a
    // canary's rows reach nothing above the socket directory; how the pinned launcher orders a socket nested in a
    // masked directory is measured by the native suite, not here.
    translateLinuxHolderRequest: async ({ requestPath, request }: { requestPath: string; request: Request }) => {
      hooks.beforeTranslate();
      const { readonlyPaths, readwritePaths, deniedPaths } = request.filesystem;
      const words = [
        "--new-session", "--unshare-user", "--unshare-pid", "--die-with-parent", "--unshare-net", "--tmpfs", "/tmp",
        ...readonlyPaths.flatMap(path => ["--ro-bind", path, path]), ...readwritePaths.flatMap(path => ["--bind", path, path]),
        ...deniedPaths.flatMap(path => ["--tmpfs", path, "--remount-ro", path]),
        "--seccomp", "10", "--", "sh", "-c", request.process.commandLine,
      ];
      hooks.checkedCalls.push(actual.checkBwrapCall({ words, descriptors: new Map([[10, Buffer.from("filter")]]) }, request).options);
      return requestPath;
    },
    linuxHolderLaunchDigest: () => "fixture",
    startLinuxHolder: hooks.start,
  };
});

const route: ProvenLinuxHolderRoute = {
  programs: { helper: "/bin/sh", launcher: "/fixture/launcher", env: {}, validate() {} },
  helperSha256: "filter", captureFolder: "/fixture/capture", bwrap: { path: "/fixture/bwrap", identity: "bwrap" },
};

async function stubCanaryHolder(requestPath: string, { online, cwd }: { online: boolean; cwd: string }) {
  const stdout = new PassThrough();
  if (online) {
    const request = await readFile(requestPath, "utf8");
    hooks.validate(request);
    stdout.end("boundary-control\n");
    await writeFile(join(cwd, "control"), "boundary-control\n");
    await writeFile(join(cwd, "raw-ip.out"), "");
  }
  return {
    process: { pid: process.pid, stdin: new PassThrough(), stdout, stderr: new PassThrough(), completion: Promise.resolve({ code: 0, signal: null }) },
    dispose: vi.fn().mockResolvedValue(undefined),
  };
}

async function canBindIpv6Loopback(): Promise<boolean> {
  const { createServer } = await vi.importActual<typeof import("node:net")>("node:net");
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL" || error.code === "EPROTONOSUPPORT") resolve(false);
      else reject(error);
    });
    server.listen({ port: 0, host: "::1", ipv6Only: true }, () => server.close(error => {
      if (error) reject(error);
      else resolve(true);
    }));
  });
}

describe.runIf(process.platform !== "win32")("Linux offline holder canary lifecycle", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ave-holder-canary-"));
    hooks.start.mockImplementation(stubCanaryHolder);
    hooks.recordHolder.mockImplementation(() => writeFileSync(join(root, "holder-marker"), "owned"));
    hooks.release.mockImplementation(() => rmSync(join(root, "holder-marker"), { force: true }));
    hooks.realSockets = false;
    hooks.checkedCalls = [];
    hooks.ipv6Unavailable = false;
    hooks.ipv6 = undefined;
    hooks.ipv6Connections = 0;
  });
  afterEach(async () => {
    hooks.enforceSocketBudget = false;
    vi.resetAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("proves the shell route with a cache beyond the Unix socket address budget", async () => {
    const runtime = join(root, "é".repeat(65), "mxc-runtime");
    await mkdir(runtime, { recursive: true });
    expect(Buffer.byteLength(runtime)).toBeGreaterThan(107);
    hooks.enforceSocketBudget = true;
    const launcher = join(root, "shell-launcher");
    await writeFile(launcher, '#!/bin/sh\n/bin/cat <&9 >/dev/null\ncd "$CANARY_RUNTIME"/p-*/w || exit 1\nprintf "boundary-control\\n" > control\nprintf "boundary-control\\n"\n: > raw-ip.out\n', { mode: 0o700 });
    let socketDirectory: string | undefined;
    hooks.dryRunShell.mockImplementation(async (path) => {
      const request = JSON.parse(await readFile(path, "utf8"));
      const mounts: string[] = request.filesystem.readonlyPaths;
      const socket = mounts.find(path => path.endsWith("/probe.sock"));
      if (socket === undefined) throw new Error("The shell request did not mount its probe socket");
      socketDirectory = dirname(socket);
      expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(UNIX_SOCKET_PATH_MAX);
      expect((await stat(socket)).isSocket()).toBe(true);
      expect((await stat(socketDirectory)).mode & 0o777).toBe(0o700);
      expect(request.process.commandLine).toContain(socket);
      expect(mounts.filter(path => path.startsWith(`${dirname(dirname(socket))}/`))).toEqual([socket]);
    });
    await expect(_runLinuxCanaryForTest(runtime, {
      helper: "/bin/sh", launcher, env: { CANARY_RUNTIME: runtime }, validate: () => {},
    }, undefined, { hostAddress: "" })).resolves.toMatchObject({ state: "available" });
    expect(hooks.dryRunShell).toHaveBeenCalledOnce();
    expect(socketDirectory).toBeDefined();
    expect(existsSync(socketDirectory ?? "")).toBe(false);
    expect(await readdir(runtime)).toEqual([]);
  });

  it("binds both sockets outside a cache path longer than the address budget", async () => {
    const runtime = join(root, "é".repeat(65), "mxc-runtime");
    await mkdir(runtime, { recursive: true });
    expect(Buffer.byteLength(runtime)).toBeGreaterThan(107);
    let sockets: string[] = [];
    hooks.start.mockImplementation(async (path, options) => {
      const request = JSON.parse(await readFile(path, "utf8"));
      const mounted: string[] = request.filesystem.readonlyPaths;
      expect(path.startsWith(`${runtime}/`)).toBe(true);
      if (options.online) {
        sockets = mounted.filter(path => /\/(?:proxy|probe)\.sock$/u.test(path));
        expect(sockets).toHaveLength(2);
        for (const socket of sockets) {
          expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(UNIX_SOCKET_PATH_MAX);
          expect(request.process.commandLine).toContain(socket);
          expect((await stat(socket)).isSocket()).toBe(true);
          expect((await stat(dirname(socket))).mode & 0o777).toBe(0o700);
        }
      } else {
        const [probe] = sockets.filter(path => path.endsWith("/probe.sock"));
        expect(mounted.filter(path => sockets.includes(path))).toEqual([probe]);
        expect(request.process.commandLine).toContain(probe);
        expect(request.process.commandLine).not.toContain("--proxy-bridge");
      }
      return stubCanaryHolder(path, options);
    });
    await expect(_runLinuxHolderCanaryForTest(runtime, route)).resolves.toMatchObject({ offlineProven: true });
    expect(hooks.start).toHaveBeenCalledTimes(2);
    // V-08: both legs passed the recorded-call check with their own sockets as the only mounts in the socket directory.
    const namespace = dirname(dirname(sockets[0] ?? ""));
    const mountedInside = hooks.checkedCalls.map(options => options.filter((word, index) => options[index - 2] === "--ro-bind" && word.startsWith(`${namespace}/`)));
    expect(mountedInside).toEqual([sockets, sockets.filter(path => path.endsWith("/probe.sock"))]);
    expect(sockets.every(socket => !existsSync(dirname(socket)))).toBe(true);
    expect(await readdir(runtime)).toEqual([]);
  });

  it("publishes a named socket setup failure before starting either holder", async () => {
    hooks.beforeProxyBind.mockImplementation(() => { throw new Error("bind failed"); });
    await expect(_probeLinuxHolderRouteForTest(root, route)).resolves.toEqual({
      support: { state: "unavailable", reason: "holder-socket-unavailable" },
    });
    expect(hooks.start).not.toHaveBeenCalled();
    const socket = hooks.beforeProxyBind.mock.calls[0]?.[0];
    if (socket === undefined) throw new Error("The canary did not attempt to bind its proxy socket");
    expect(existsSync(dirname(socket))).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it.each([false, true])("cleans verified holder staging after a listener close fails (socket removal fails: %s)", async (blockedDirectory) => {
    const closeError = new Error("listener close failed");
    hooks.afterProxyClose.mockImplementation(() => { throw closeError; });
    let socketDirectory: string | undefined;
    hooks.beforeProxyBind.mockImplementation(path => { socketDirectory = dirname(path); });
    const failures: unknown[] = [closeError];
    try {
      await expect(_runLinuxHolderCanaryForTest(root, route, undefined, {
        whileRunning: async () => {
          if (socketDirectory === undefined) throw new Error("Missing bound socket directory");
          if (blockedDirectory) await writeFile(join(socketDirectory, "leftover"), "");
        },
      })).rejects.toMatchObject({
        name: "AggregateError", errors: blockedDirectory ? [...failures, expect.objectContaining({ code: "ENOTEMPTY" })] : failures,
      });
      expect(hooks.release).toHaveBeenCalledOnce();
      expect(await readdir(root)).toEqual([]);
      expect(socketDirectory).toBeDefined();
      expect(existsSync(socketDirectory ?? "")).toBe(blockedDirectory);
    } finally {
      if (socketDirectory !== undefined) rmSync(socketDirectory, { recursive: true, force: true });
    }
  });

  it("requires the IPv6 loopback control before offline start and keeps its port through disposal", async () => {
    hooks.start.mockImplementation(async (path, options) => {
      const holder = await stubCanaryHolder(path, options);
      if (options.online) return holder;
      expect(hooks.connect.mock.calls).toEqual([
        ["-c", _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST, "connect", "127.0.0.1", "41004"],
        ["-c", _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST, "connect", "::1", "41006"],
      ]);
      const { process: { commandLine } } = JSON.parse(await readFile(path, "utf8"));
      expect(commandLine).toContain('blocked ::1 "$3"');
      expect(commandLine).toMatch(/ '41004' '41006' '[^']+\/probe\.sock'$/u);
      holder.dispose.mockImplementation(async () => {
        expect(hooks.ipv6?.address()).toEqual({ address: "::1", family: "IPv6", port: 41006 });
      });
      return holder;
    });
    await expect(_runLinuxHolderCanaryForTest(root, route)).resolves.toMatchObject({ offlineProven: true });
    expect(hooks.ipv6?.address()).toBeNull();
  });

  it("connects to a real IPv6-only listener before the offline launch", async (context) => {
    if (!await canBindIpv6Loopback()) context.skip("The host cannot bind an IPv6-only listener on ::1");
    hooks.realSockets = true;
    hooks.start.mockImplementation(async (path, options) => {
      if (!options.online) {
        expect(hooks.ipv6Connections).toBe(1);
        expect(hooks.ipv6?.listening).toBe(true);
        expect(hooks.ipv6?.address()).toMatchObject({ address: "::1", family: "IPv6" });
      }
      return stubCanaryHolder(path, options);
    });
    await expect(_runLinuxHolderCanaryForTest(root, route)).resolves.toMatchObject({ offlineProven: true });
    expect(hooks.ipv6?.listening).toBe(false);
  });

  it("withholds offline proof with a named reason when IPv6 loopback cannot bind", async () => {
    hooks.ipv6Unavailable = true;
    const result = await _probeLinuxHolderRouteForTest(root, route);
    expect(result.support.state).toBe("available");
    expect(result.route).toBe(route);
    expect(result.route).not.toHaveProperty("offlineProven");
    expect(hooks.start).toHaveBeenCalledOnce();
    expect(hooks.warn).toHaveBeenCalledWith("Linux offline holder canary failed: %s", expect.stringContaining("ipv6-loopback-control-unavailable"));
  });

  it.each([
    { leg: "online", phase: "start" },
    { leg: "online", phase: "stop" },
    { leg: "offline", phase: "start" },
    { leg: "offline", phase: "stop" },
  ])("retains the hold, marker and scratch after an unverified $leg $phase", async ({ leg, phase }) => {
    const cleanupError = new MxcProcessCleanupError("canary termination unverified");
    hooks.start.mockImplementation(async (path, options) => {
      options.recordHolder(process.pid);
      const holder = await stubCanaryHolder(path, options);
      if (options.online === (leg === "online")) {
        if (phase === "start") throw cleanupError;
        holder.dispose.mockRejectedValue(cleanupError);
      }
      return holder;
    });
    await expect(_runLinuxHolderCanaryForTest(root, route)).rejects.toBe(cleanupError);
    expect(hooks.release).not.toHaveBeenCalled();
    expect(existsSync(join(root, "holder-marker"))).toBe(true);
    expect(await readdir(root)).toContainEqual(expect.stringMatching(/^holder-canary-/u));
  });

  it.each([false, true])("preserves an unverified launcher error through a failing cleanup (aborted: %s)", async (aborted) => {
    const launcherError = new Error("launcher exit unverified");
    const cleanupError = new Error("proxy cleanup failed");
    const child = Object.assign(new EventEmitter(), { stdio: [] }) as unknown as ChildProcess;
    vi.useFakeTimers();
    try {
      const rejected = expect(waitForLinuxLauncher(child)).rejects.toBe(launcherError);
      child.emit("error", launcherError);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs);
      await rejected;
      child.emit("close");
    } finally {
      vi.useRealTimers();
    }

    const controller = new AbortController();
    hooks.beforeTranslate.mockImplementationOnce(() => {
      if (aborted) controller.abort(new Error("probe aborted"));
      throw launcherError;
    });
    hooks.afterProxyClose.mockImplementationOnce(() => { throw cleanupError; });
    const result = _probeLinuxHolderRouteForTest(root, route, controller.signal);
    if (aborted) {
      await expect(result).rejects.toBe(launcherError);
    } else {
      const outcome = await result;
      expect(outcome.support).toEqual({ state: "unavailable", reason: "holder-start-failed" });
      expect(outcome.cause).toBe(launcherError);
    }
    expect(launcherError).toHaveProperty("suppressed.errors", [cleanupError]);
    expect(hooks.release).not.toHaveBeenCalled();
    expect(await readdir(root)).toContainEqual(expect.stringMatching(/^holder-canary-/u));
  });

  it("disposes a started online holder before releasing the hold when observation fails", async () => {
    const holderDisposed = vi.fn();
    hooks.start.mockImplementation(async (path, options) => {
      const holder = await stubCanaryHolder(path, options);
      holder.dispose.mockImplementation(holderDisposed);
      return holder;
    });
    hooks.release.mockImplementation(() => expect(holderDisposed).toHaveBeenCalledOnce());
    const error = new Error("canary observer failed");
    await expect(_runLinuxHolderCanaryForTest(root, route, undefined, {
      whileRunning: async () => { throw error; },
    })).rejects.toBe(error);
    expect(hooks.release).toHaveBeenCalledOnce();
  });
});
