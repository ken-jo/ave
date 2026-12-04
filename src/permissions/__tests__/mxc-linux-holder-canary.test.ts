import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { type ListenOptions, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PosixFilesystemGrants, PosixPolicyLookups } from "../mxc-posix.js";
import type { ProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST, _runLinuxHolderCanaryForTest } from "../mxc-linux.js";

const hooks = vi.hoisted(() => ({
  start: vi.fn(), validate: vi.fn(), recordHolder: vi.fn(), release: vi.fn(), warn: vi.fn(),
  ipv6Unavailable: false, ipv6: undefined as Server | undefined, ipv6Connections: 0,
}));
vi.mock("node:net", async importOriginal => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    createServer: (...args: Parameters<typeof net.createServer>) => {
      const server = net.createServer(...args);
      const listen = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation((...args: unknown[]) => {
        const options = args[0] as ListenOptions;
        if (options?.host === "::1") {
          hooks.ipv6 = server;
          expect(options.ipv6Only).toBe(true);
          if (hooks.ipv6Unavailable) {
            queueMicrotask(() => server.emit("error", new Error("EADDRNOTAVAIL")));
            return server;
          }
          server.on("connection", () => { hooks.ipv6Connections++; });
        }
        return Reflect.apply(listen, server, args);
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
vi.mock("../egress-invocation-listener.js", async importOriginal => ({
  ...await importOriginal<typeof import("../egress-invocation-listener.js")>(),
  openInvocationProxySocketListener: async ({ socketPath, onRefused }: { socketPath: string; onRefused: (name: string) => void }) => {
    hooks.validate.mockImplementation((script: string) => {
      const host = script.match(/[a-f0-9]{32}-bridge\.localhost/u)?.[0];
      if (host !== undefined) onRefused(host);
    });
    return { socketPath, close: async () => {} };
  },
}));
vi.mock("../mxc-linux-raw-ip.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-linux-raw-ip.js")>(),
  openLinuxRawIpHostTargets: async () => undefined,
}));
vi.mock("../mxc-linux-placeholders.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-linux-placeholders.js")>(),
  holdMxcLinuxPlaceholders: async (lookups: PosixPolicyLookups, rank: (lookups: PosixPolicyLookups) => PosixFilesystemGrants) => ({
    grants: rank(lookups), validate() {}, recordHolder: hooks.recordHolder, release: hooks.release,
  }),
}));
vi.mock("../mxc-linux-holder-launch.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-linux-holder-launch.js")>(),
  translateLinuxHolderRequest: async ({ requestPath }: { requestPath: string }) => requestPath,
  linuxHolderLaunchDigest: () => "fixture",
  startLinuxHolder: hooks.start,
}));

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

describe.runIf(process.platform !== "win32")("Linux offline holder canary lifecycle", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ave-holder-canary-"));
    hooks.start.mockImplementation(stubCanaryHolder);
    hooks.recordHolder.mockImplementation(() => writeFileSync(join(root, "holder-marker"), "owned"));
    hooks.release.mockImplementation(() => rmSync(join(root, "holder-marker"), { force: true }));
    hooks.ipv6Unavailable = false;
    hooks.ipv6 = undefined;
    hooks.ipv6Connections = 0;
  });
  afterEach(async () => {
    vi.resetAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("connects to an IPv6-only host listener before starting offline and keeps that port live for the offline probe", async () => {
    hooks.start.mockImplementation(async (path, options) => {
      if (!options.online) {
        expect(hooks.ipv6Connections).toBe(1);
        expect(hooks.ipv6?.listening).toBe(true);
        const address = hooks.ipv6?.address();
        expect(address).toMatchObject({ address: "::1", family: "IPv6" });
        if (!address || typeof address === "string") throw new Error("IPv6 listener has no port");
        const { process: { commandLine } } = JSON.parse(await readFile(path, "utf8"));
        expect(commandLine).toContain('blocked ::1 "$3"');
        expect(commandLine).toMatch(new RegExp(` '${address.port}'$`, "u"));
        execFileSync("/bin/bash", ["-c", _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST, "connect", "::1", String(address.port)]);
      }
      return stubCanaryHolder(path, options);
    });
    await expect(_runLinuxHolderCanaryForTest(root, route)).resolves.toMatchObject({ offlineProven: true });
    expect(hooks.ipv6?.listening).toBe(false);
  });

  it("withholds offline proof with a named reason when IPv6 loopback cannot bind", async () => {
    hooks.ipv6Unavailable = true;
    await expect(_runLinuxHolderCanaryForTest(root, route)).resolves.toMatchObject({ offlineProven: false });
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
