/** MCP stdio servers as extension container holders (design row 5): initialize over native pipes, calls, cancellation by
 * disconnect, reconnect after verified termination, quarantine after unverified termination, env parity with the legacy
 * route and the 0.0.80 fallback. The holder adapter is mocked; its layout has its own tests. */
import * as home from "../../shared/ave-home.js";
import { makeMcpTrustManager } from "../../__tests__/support/mcp-trust.js";
import { userServerFingerprint, userServerTrustSecretId } from "../user-server-trust.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import * as programs from "../../shared/host-program-path.js";
import * as routes from "../stdio-route.js";
import * as jobs from "../../permissions/windows-extension-job.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/runtime.js";
import { deferExtensionStart, settlePendingExtensionStarts, trustedWindowsDesktopOwner } from "../../permissions/extension-start-consent.js";
import { deferred } from "../../__tests__/support/deferred.js";
import type { WindowsExtensionAttempt, WindowsExtensionKey } from "../../permissions/windows-extension-lifecycle.js";

const state = vi.hoisted(() => ({
  selected: true,
  ordinaryRetry: false,
  startTrusted: vi.fn(),
  jobHelperSpawn: vi.fn(),
  holderSpawn: vi.fn(),
  posixWrap: vi.fn(),
  lifecycleGate: undefined as ((key: WindowsExtensionKey, route: string) => void) | undefined,
  legacyTarget: undefined as (() => import("node:child_process").ChildProcess) | undefined,
}));

vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    if (Array.isArray(args[1]) && args[1][0] === "fixture lifecycle gate" && state.legacyTarget) return state.legacyTarget();
    return actual.spawn(...args);
  } };
});
vi.mock("../../permissions/windows-extension-lifecycle.js", async original => {
  const actual = await original<typeof import("../../permissions/windows-extension-lifecycle.js")>();
  return { ...actual, openWindowsExtensionAttempt: (...args: Parameters<typeof actual.openWindowsExtensionAttempt>) => {
    const attempt = actual.openWindowsExtensionAttempt(...args);
    if (!state.lifecycleGate) return attempt;
    const gate = (route: string) => state.lifecycleGate?.(args[0], route);
    return {
      ...attempt,
      commitCreate: <T>(crossing: Parameters<WindowsExtensionAttempt["commitCreate"]>[0]) =>
        attempt.commitCreate({ ...crossing, create: () => { gate(crossing.route); return crossing.create() as T; } }),
      createChild: (route: "account" | "legacy", create: () => import("node:child_process").ChildProcess, relay?: boolean) =>
        attempt.createChild(route, () => { gate(route); return create(); }, relay),
    };
  } };
});
vi.mock("../../main/managed-child-processes.js", async (original) => {
  const actual = await original<typeof import("../../main/managed-child-processes.js")>();
  return {
    ...actual,
    spawnManaged: (...args: Parameters<typeof actual.spawnManaged>) => args[3]?.label === "windows:extension-job"
      ? state.jobHelperSpawn(...args) : actual.spawnManaged(...args),
  };
});
vi.mock("../../main/windows-job-launcher.js", async (original) => ({
  ...await original<typeof import("../../main/windows-job-launcher.js")>(),
  resolveWindowsJobLauncher: () => "ave-job.exe",
}));

vi.mock("../../permissions/windows-extension-launch.js", async original => {
  const actual = await original<typeof import("../../permissions/windows-extension-launch.js")>();
  return {
    ...actual,
    startWindowsExtension: (input: Parameters<typeof actual.startWindowsExtension>[0], adapter: Parameters<typeof actual.startWindowsExtension>[1]) =>
      state.ordinaryRetry ? adapter.ordinary(true) : input && !adapter.mxcSelected() && state.startTrusted.getMockImplementation()
        ? adapter.managed(managed => state.startTrusted({ ...input, ...managed.readDefinition() }, managed.mxc))
        : actual.startWindowsExtension(input, adapter),
  };
});

vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => state.selected,
  spawnMxcBundledHolder: (input: unknown) => state.holderSpawn(input),
  wrapBundledCommand: (input: unknown) => state.posixWrap(input),
}));
vi.mock("../../permissions/os-sandbox.js", async (original) => ({
  ...await original<typeof import("../../permissions/os-sandbox.js")>(),
  assertExtensionStartAllowed: () => undefined,
  cleanupSandboxAfterCommand: async () => undefined,
}));

const { McpClient } = await import("../mcp-client.js");
const { windowsExtensionKey } = await import("../../permissions/windows-extension-lifecycle.js");
const { ToolRegistry } = await import("../../tools/registry.js");
const { unusedNetworkFetch } = await import("../../__tests__/support/network-fetch-stubs.js");
const { governanceWithPolicy, buildPolicy, stdioApproval } = await import("./test-helpers.js");
const { windowsSubstrateFor } = await import("../../boot/steps/windows-sandbox-plan.js");
const { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate, __resetWrappedMcpServersForTest, isMcpServerWrapped } = await import("../../permissions/sandbox-capability.js");
const { MxcHolderQuarantinedError } = await import("../../sandbox/wrap-bundled-command.js");
const { MxcProcessCleanupError } = await import("../../permissions/mxc-extension-errors.js");
const { buildSafeChildEnv } = await import("../../tools/safe-env.js");
const { setProcessPlatform } = await import("../../__tests__/support/process-platform.js");

const REAL_PLATFORM = process.platform;

type Handler = (params: unknown) => { result?: unknown; error?: { code: number; message: string } } | undefined;

/** A contained server on owned streams: reads newline-delimited JSON-RPC from stdin, answers on stdout. */
function containedServer(handlers: Record<string, Handler>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const received: Array<{ method: string; id?: number; params?: unknown }> = [];
  let buffer = "";
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end)) as { method: string; id?: number; params?: unknown };
      buffer = buffer.slice(end + 1);
      received.push(message);
      const reply = handlers[message.method]?.(message.params);
      if (message.id !== undefined && reply !== undefined) {
        queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`));
      }
    }
  });
  let finish!: (value: { exitCode: number; timedOut: boolean }) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => { finish = resolve; });
  const release = vi.fn(async () => { finish({ exitCode: 0, timedOut: false }); });
  const holder = {
    process: { id: 3, stdin, stdout, stderr, completion, dispose: vi.fn(), diagnostics: {} },
    confinement: "windows-mxc" as const,
    release,
    quarantined: false,
  };
  return { holder, received, exit: (exitCode: number) => finish({ exitCode, timedOut: false }) };
}

const LEGACY_HANDSHAKE: Record<string, Handler> = {
  "server/discover": () => ({ error: { code: -32601, message: "Method not found" } }),
  initialize: () => ({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fs", version: "1" } } }),
  "tools/list": () => ({ result: { tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }] } }),
  "tools/call": () => ({ result: { content: [{ type: "text", text: "contained ok" }] } }),
};

function enterMockHost(attempt: WindowsExtensionAttempt): void {
  attempt.enterHost();
}

function client(overrides: Record<string, unknown> = {}, retire?: () => Promise<void>, marketplacePackage?: ConstructorParameters<typeof McpClient>[9]) {
  const config = {
    id: "fs", transport: "stdio" as const, command: "ave-mcp-fs", args: ["--root", "C:\\data"],
    sandboxRoot: "C:\\ave\\mcp\\fs\\sandbox", env: { FS_MODE: "ro" }, apiKey: "k-123", apiKeyEnv: "FS_TOKEN", ...overrides,
  };
  const approval = stdioApproval(config.id, config.command, { requiredAuth: "api-key", apiKeyEnv: "FS_TOKEN" });
  return new McpClient(config, governanceWithPolicy(buildPolicy([approval])), new ToolRegistry(), unusedNetworkFetch,
    undefined, undefined, undefined, undefined, undefined, marketplacePackage, retire ? { retire } : undefined);
}

beforeEach(() => {
  setProcessPlatform("win32");
  state.selected = true;
  state.ordinaryRetry = false;
  state.startTrusted.mockReset();
  state.jobHelperSpawn.mockReset();
  state.holderSpawn.mockReset();
  state.posixWrap.mockReset();
  state.lifecycleGate = undefined;
  state.legacyTarget = undefined;
  __resetWrappedMcpServersForTest();
});

afterEach(() => {
  setProcessPlatform(REAL_PLATFORM);
  __resetWindowsSandboxSubstrateForTest();
  __resetWrappedMcpServersForTest();
});

describe.runIf(REAL_PLATFORM === "win32")("ordinary Windows MCP transport", () => {
  it.each(["host", "mxc"] as const)("crosses the %s lifecycle gate before target creation", async route => {
    const id = `lifecycle-gate-${route}`;
    const create = vi.fn((): never => { throw new Error("Fixture reached target creation"); });
    const gate = vi.fn(() => { throw new Error("Fixture stopped at the lifecycle gate"); });
    state.lifecycleGate = gate;
    state.legacyTarget = create;
    state.selected = route === "mxc";
    if (route === "host") state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
      enterMockHost(attempt);
      attempt.commitCreate({ route: "host", create });
    });
    const startConfined = async ({ beforeCreate, refreshStillValid, assertStillValid, windowsAttempt }: {
      beforeCreate?: () => Promise<void>; refreshStillValid?: () => Promise<void>; assertStillValid?(phase?: "create"): void; windowsAttempt: WindowsExtensionAttempt;
    }) => {
      expect(beforeCreate).toBeUndefined();
      expect(refreshStillValid).toBeUndefined();
      assertStillValid?.();
      expect(gate).not.toHaveBeenCalled();
      windowsAttempt.commitCreate({ route, create });
    };
    state.holderSpawn.mockImplementation(startConfined);
    const connection = client({ id, command: process.execPath, args: ["fixture lifecycle gate"] });
    try {
      await expect(connection.connect()).rejects.toThrow("Fixture stopped at the lifecycle gate");
      expect(gate).toHaveBeenCalledExactlyOnceWith(windowsExtensionKey("mcp-stdio", null, id), route);
      expect(create).not.toHaveBeenCalled();
    } finally {
      await connection.disconnect();
    }
  });
  it.each(["exit", "cancel", "deadline"] as const)("waits for MXC cleanup after startup %s", async failure => {
    const config = { id: `mxc-startup-${failure}`, command: process.execPath };
    const stopped = deferred<void>();
    const handshake = deferred<void>();
    const first = containedServer({});
    first.holder.process.stdin.once("data", () => handshake.resolve());
    first.holder.release.mockImplementation(async () => {
      await stopped.promise;
      first.exit(1);
    });
    const next = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValueOnce(first.holder).mockResolvedValueOnce(next.holder);
    const incumbent = client(config);
    const successor = client(config);
    const startup = new AbortController();
    const connecting = incumbent.connect(startup.signal).catch(error => error);
    let retry: Promise<void> | undefined;
    try {
      await Promise.race([handshake.promise, connecting.then(error => { throw error; })]);
      if (failure === "exit") first.exit(1);
      else if (failure === "cancel") startup.abort(new Error("Fixture caller cancelled startup"));
      else {
        const deadline = AbortSignal.timeout(1);
        deadline.addEventListener("abort", () => startup.abort(deadline.reason), { once: true });
      }
      await vi.waitFor(() => expect(first.holder.release).toHaveBeenCalled());
      retry = successor.connect();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(state.holderSpawn).toHaveBeenCalledTimes(1);
      stopped.resolve();
      expect(await connecting).toBeInstanceOf(Error);
      await retry;
      expect(state.holderSpawn).toHaveBeenCalledTimes(2);
    } finally {
      stopped.resolve();
      await Promise.allSettled([connecting, retry]);
      await Promise.all([incumbent.disconnect(), successor.disconnect()]);
    }
  });

  it.each(["confined", "unproven"] as const)("keeps a deferred exact start exclusive when the backend is %s", async outcome => {
    const id = `deferred-exact-${outcome}`;
    const instance = client({ id, command: process.execPath });
    const server = containedServer(LEGACY_HANDSHAKE);
    state.selected = outcome === "confined";
    state.holderSpawn.mockResolvedValue(server.holder);
    deferExtensionStart({
      key: `mcp-stdio:${id}`, identity: id, kind: "mcp-stdio", label: id, cause: "no-backend",
      trustedWindowsTakeover: { cause: { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" }, generation: id },
      recheck: () => outcome === "unproven" ? "no-backend" : "confined",
      retry: () => instance.connect(),
    });
    try {
      if (outcome !== "unproven") await settlePendingExtensionStarts();
      else await trustedWindowsDesktopOwner.run({ sessionId: "desktop" },
        () => settlePendingExtensionStarts({ sessionId: "desktop", attended: true }));
      expect(state.holderSpawn).toHaveBeenCalledTimes(outcome === "confined" ? 1 : 0);
    } finally {
      await instance.disconnect();
    }
  });

  it("stages a confined replacement while the incumbent is still running", async () => {
    const incumbent = containedServer(LEGACY_HANDSHAKE);
    const replacement = containedServer(LEGACY_HANDSHAKE);
    const current = client({ id: "cross-route", command: process.execPath });
    const next = client({ id: "cross-route", command: process.execPath });
    state.holderSpawn.mockResolvedValueOnce(incumbent.holder).mockResolvedValueOnce(replacement.holder);
    try {
      await current.connect();
      await next.connect();
      expect(state.holderSpawn).toHaveBeenCalledTimes(2);
      expect(current.getState().status).toBe("connected");
    } finally {
      await current.disconnect();
      await next.disconnect();
    }
  });

  it.each(["verified", "unconfirmed"] as const)("waits for %s trusted host job exit before MXC creation", async (outcome) => {
    state.selected = false;
    const incumbent = containedServer(LEGACY_HANDSHAKE);
    const replacement = containedServer(LEGACY_HANDSHAKE);
    const config = { id: `trusted-to-mxc-${outcome}`, command: process.execPath };
    const current = client(config, () => current.disconnect(true));
    const events: string[] = [];
    const { process: pipes } = incumbent.holder;
    state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
      enterMockHost(attempt);
      attempt.commitCreate({ route: "host", create: () => {},
        bindExit: () => pipes.completion.then(() => outcome),
      });
      return { route: "ordinary-windows", process: {
      ...pipes, pid: pipes.id, exit: pipes.completion.then(() => ({ kind: outcome, code: 0 })),
      stop: async () => {
        await incumbent.holder.release();
        events.push(outcome);
        return { kind: outcome, code: 0 };
      },
    } };
    });
    state.holderSpawn.mockImplementation(async ({ beforeCreate, windowsAttempt }) => {
      events.push("admitted");
      await beforeCreate?.();
      windowsAttempt.commitCreate({ route: "mxc", create: () => {} });
      events.push("created");
      return replacement.holder;
    });
    await current.connect();
    const next = client(config);
    try {
      state.selected = true;
      if (outcome === "verified") {
        await next.connect();
        expect(events).toEqual(["admitted", "verified", "created"]);
      } else {
        await expect(next.connect()).rejects.toThrow("mcp-stop-unverified");
        expect(events).toEqual(["admitted", "unconfirmed"]);
      }
    } finally {
      await current.disconnect();
      await next.disconnect();
    }
  });

  it.each(["missing", "late"] as const)("refuses replacements when the trusted job's startup report is %s", async timing => {
    const { startWindowsExtensionJob } = await import("../../permissions/windows-extension-job.js");
    const cwd = resolve("resources");
    const mcp = client({ id: `fs-${timing}-job-report`, command: process.execPath, cwd });
    const startup = new AbortController();
    const owner = new PassThrough();
    const report = new PassThrough();
    const helper = Object.assign(new EventEmitter(), {
      stdio: [owner, new PassThrough(), new PassThrough(), new PassThrough(), report],
    });
    const createTrustedTarget = vi.fn();
    state.jobHelperSpawn.mockImplementationOnce(() => {
      owner.once("data", (instruction: Buffer) => {
        createTrustedTarget(instruction.toString());
        if (timing === "late") {
          startup.abort();
          setImmediate(() => {
            const started = Buffer.alloc(16);
            started.write("AVJ1");
            started.writeUInt32LE(1, 4);
            started.writeUInt32LE(123, 8);
            report.end(started);
            helper.emit("exit", 125);
          });
        } else {
          report.end();
          helper.emit("exit", 125);
        }
      });
      const ready = Buffer.alloc(16);
      ready.write("AVJ1");
      ready.writeUInt32LE(3, 4);
      report.write(ready);
      return helper;
    });
    state.selected = false;
    state.startTrusted.mockImplementationOnce(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
      enterMockHost(attempt);
      return { route: "ordinary-windows",
      process: await startWindowsExtensionJob({
        image: process.execPath, cwd, args: [], environment: {},
        signal: startup.signal, attempt, assertCreate: () => {},
      }) };
    });
    await expect(mcp.connect()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    expect(createTrustedTarget).toHaveBeenCalledExactlyOnceWith("AVJC");

    state.selected = true;
    state.holderSpawn.mockResolvedValue(containedServer(LEGACY_HANDSHAKE).holder);
    try {
      await expect(mcp.connect()).rejects.toThrow("Trusted Windows extension start was refused");
      expect(mcp.getState().containedQuarantined).toBe(true);
      expect(state.holderSpawn).not.toHaveBeenCalled();

      state.selected = false;
      await expect(mcp.connect()).rejects.toThrow("Trusted Windows extension start was refused");
      expect(state.jobHelperSpawn).toHaveBeenCalledOnce();
    } finally {
      await mcp.disconnect();
    }
  });

  it("passes the configured image and arguments to the trusted launch boundary", async () => {
    const cwd = resolve("resources");
    const command = join(cwd, "server.exe");
    const args = ["server.js"];
    const instance = client({ command, args, cwd });
    state.selected = false;
    state.startTrusted.mockRejectedValue(new Error("Fixture stops at the shared launch boundary"));
    await expect(instance.connect()).rejects.toThrow();
    expect(state.startTrusted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command, args, cwd,
    }), expect.any(Function));
  });

  it.each(["omitted", "configured", "missing", "file"] as const)("uses the exact %s cwd", async (mode) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const sandboxRoot = mkdtempSync(join(tmpdir(), "mcp-own-cwd-"));
    const configured = mkdtempSync(join(tmpdir(), "mcp-config-cwd-"));
    const notDirectory = join(configured, "file");
    writeFileSync(notDirectory, "");
    const cwd = mode === "omitted" ? undefined : mode === "configured" ? configured : mode === "file" ? notDirectory : join(configured, "missing");
    const instance = client({ command: process.execPath, sandboxRoot, cwd });
    const fake = containedServer(LEGACY_HANDSHAKE);
    const valid = mode === "configured" || mode === "omitted";
    const { captureWindowsLaunchPath } = await import("../../permissions/windows-launch-identity.js");
    state.selected = false;
    state.startTrusted.mockImplementation(({ cwd: exact }: { cwd: string }) => {
      captureWindowsLaunchPath(exact, "dir");
      const { process: pipes } = fake.holder;
      return { route: "ordinary-windows", process: { ...pipes, pid: pipes.id,
        exit: pipes.completion.then(result => ({ kind: "verified", code: result.exitCode })),
        stop: async () => { await fake.holder.release(); return { kind: "verified", code: 0 }; } } };
    });
    try {
      if (valid) await instance.connect();
      else await expect(instance.connect()).rejects.toThrow();
      expect(state.startTrusted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "mcp-stdio", cwd: cwd ?? sandboxRoot }), expect.any(Function));
      expect(fake.received.some(message => message.method === "initialize")).toBe(valid);
      expect(state.holderSpawn).not.toHaveBeenCalled();
      expect(isMcpServerWrapped("fs")).toBe(false);
    } finally {
      await instance.disconnect();
      rmSync(notDirectory, { force: true });
      rmSync(configured, { recursive: true, force: true });
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
});

const retirementCases = (["darwin", "linux", "win32"] as const).flatMap(platform =>
  (["Off", "Inherit", "On"] as const).flatMap(route =>
    (["in time", "late", "lost"] as const).flatMap(outcome =>
      (["Stop", "Remove", "Quit", "replacement"] as const).map(caller => ({ platform, route, outcome, caller })))));

it.each(retirementCases)("$platform $route $caller with exit proof $outcome", async ({ platform, route, outcome, caller }) => {
  const id = [platform, route, caller, outcome.replace(" ", "-")].join("-");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-retire-")));
  vi.stubEnv("AVE_HOME", root);
  const path = join(root, "servers.json");
  const config = { id, transport: "stdio" as const, command: "fixture-server", args: ["fixture lifecycle gate"],
    ...(route === "Inherit" ? {} : { sandboxEnabled: route === "On" }) };
  writeFileSync(path, JSON.stringify({ servers: [config] }));
  const fingerprint = userServerFingerprint(config);
  const manager = makeMcpTrustManager(join(root, "policy.json"), path, {
    getSecret: async key => key === userServerTrustSecretId(id) ? route === "Off" ? "host:fixture" : fingerprint : null,
    setSecret: vi.fn(), deleteSecret: vi.fn(),
  });
  const start = () => manager.startServer(id, undefined, undefined, () => true);
  const proof = deferred<"verified" | "unconfirmed">();
  const stopping = deferred<void>();
  const release = vi.fn(() => { stopping.resolve(); return proof.promise; });
  const first = containedServer(LEGACY_HANDSHAKE);
  const next = containedServer(LEGACY_HANDSHAKE);
  const created = vi.fn(() => next).mockReturnValueOnce(first);
  const child = Object.assign(new EventEmitter(), first.holder.process, {
    pid: 12345, exitCode: null as number | null, signalCode: null,
    kill: vi.fn((_signal: string) => { stopping.resolve(); return true; }),
  });
  setProcessPlatform(platform);
  vi.spyOn(home, "assertAveHomePrivacyForConfinement").mockImplementation(() => {});
  state.selected = route === "On";
  vi.spyOn(programs, "resolveHostProgram").mockReturnValue(platform === "win32" ? "C:/fixture/server.exe" : process.execPath);
  vi.spyOn(routes, "reviewedHostImage").mockReturnValue({ path: process.execPath, identity: "fixture" });
  vi.spyOn(routes, "stdioRoute").mockReturnValue("contained");
  state.legacyTarget = () => {
    const server = created();
    if (server === first) return child as unknown as import("node:child_process").ChildProcess;
    const successor = new EventEmitter();
    return Object.assign(successor, next.holder.process, {
      pid: 12346, exitCode: null, signalCode: null, kill() { successor.emit("exit", 0); return true; },
    }) as unknown as import("node:child_process").ChildProcess;
  };
  state.holderSpawn.mockImplementation(async () => {
    const server = created();
    if (server === first) first.holder.release.mockImplementation(async () => {
      if (await release() === "unconfirmed") {
        first.holder.quarantined = true;
        throw new MxcProcessCleanupError("Missing holder receipt");
      }
    });
    return server.holder;
  });
  const job = async (attempt: WindowsExtensionAttempt) => {
    await attempt.handoff("host");
    const server = attempt.commitCreate({ route: "host", create: () => created(),
      bindExit: createdServer => createdServer === first ? proof.promise : next.holder.process.completion.then(() => "verified" as const) });
    const exit = (server === first ? proof.promise : next.holder.process.completion.then(() => "verified" as const))
      .then(kind => kind === "verified" ? { kind, code: 0 } : { kind });
    return { ...server.holder.process, pid: 123, exit, stop: async () => {
      if (server === first) void release();
      else next.exit(0);
      return exit;
    } };
  };
  vi.spyOn(jobs, "startWindowsExtensionJob").mockImplementation(({ attempt }) => job(attempt));
  if (platform === "win32") state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
    attempt.enterHost();
    return { route: "ordinary-windows", process: await job(attempt) };
  });
  const ordinary = platform !== "win32" && route !== "On";
  const finish = () => {
    proof.resolve(outcome === "lost" ? "unconfirmed" : "verified");
    if (ordinary) {
      if (outcome === "lost") child.emit("close", null, null);
      else { child.exitCode = 0; child.emit("exit", 0, null); }
    }
  };
  // A route edit exercises verified predecessor retirement even when two isolated holders may otherwise stage together.
  const invoke = () => caller === "Stop" ? manager.killSwitch(id) : caller === "Remove" ? manager.removeConfig(id)
    : caller === "Quit" ? manager.disconnectAll() : route === "On" && platform === "win32"
      ? manager.startServer(id, fingerprint, { mode: "on" }, () => true) : start();
  try {
    await expect(start()).resolves.toMatchObject({ connected: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const expiresDuringHandoff = platform === "win32" && route === "Inherit" && caller === "replacement" && outcome === "late";
    const result = invoke().then(() => "ok", (error: Error) => error.message);
    await Promise.race([stopping.promise, result.then(value => { throw new Error(value); })]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([result, "pending"])).toBe("pending");
    expect(manager.listServers()).toHaveLength(1);
    expect(created).toHaveBeenCalledOnce();
    if (outcome === "late") {
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
      expect(await Promise.race([result, "pending"])).toEqual(caller === "replacement" ? "pending" : expect.stringContaining("mcp-stop-timeout"));
      if (expiresDuringHandoff) {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs - TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        expect(await result).toMatch(/refused/i);
        expect(created).toHaveBeenCalledOnce();
      }
      expect(manager.getServerState(id)?.containedQuarantined).toBeFalsy();
      expect(manager.listServers()).toHaveLength(1);
      expect(JSON.parse(readFileSync(path, "utf8")).servers).toEqual([config]);
    }
    finish();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    if (outcome === "lost") {
      expect(await result).toContain("mcp-stop-unverified");
      if (!ordinary) expect(manager.getServerState(id)?.containedQuarantined).toBe(true);
      await expect(manager.killSwitch(id)).rejects.toThrow();
      expect(manager.listServers()).toHaveLength(1);
      expect(await manager.getConfigs()).toHaveLength(1);
      expect(created).toHaveBeenCalledOnce();
    } else {
      if (expiresDuringHandoff || (outcome === "late" && caller !== "replacement")) await invoke();
      else expect(await result).toBe("ok");
      expect(manager.listServers()).toHaveLength(caller === "replacement" ? 1 : 0);
      expect(await manager.getConfigs()).toHaveLength(caller === "Remove" ? 0 : 1);
      expect(created).toHaveBeenCalledTimes(caller === "replacement" ? 2 : 1);
      if (caller === "replacement") await manager.killSwitch(id);
    }
    if (ordinary) expect(child.kill.mock.calls.filter(([signal]) => signal === "SIGTERM")).toHaveLength(1);
    else expect(release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    next.exit(0);
    child.emit("close", null, null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setProcessPlatform(REAL_PLATFORM);
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["late", "missing", "delayed after an unconfirmed stop"])("keeps Windows job evidence when the terminal report is %s", async timing => {
  const { startWindowsExtensionJob } = await import("../../permissions/windows-extension-job.js");
  const programs = await import("../../shared/host-program-path.js");
  const lookup = vi.spyOn(programs, "resolveHostProgram").mockReturnValue("C:/fixture/notes.exe");
  const id = `notes-${timing}`;
  const current = client({ id });
  const owner = new PassThrough();
  const report = new PassThrough();
  const { stdin, stdout, stderr } = containedServer(LEGACY_HANDSHAKE).holder.process;
  const helper = Object.assign(new EventEmitter(), { stdio: [owner, stdout, stderr, stdin, report] });
  const record = (kind: number) => {
    const frame = Buffer.alloc(16);
    frame.write("AVJ1");
    frame.writeUInt32LE(kind, 4);
    if (kind !== 3) frame.writeUInt32LE(123, 8);
    report.write(frame);
  };
  state.selected = false;
  state.jobHelperSpawn.mockImplementationOnce(() => {
    owner.once("data", () => record(1));
    record(3);
    return helper;
  });
  state.startTrusted.mockImplementationOnce(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
    attempt.enterHost();
    const job = await startWindowsExtensionJob({
      image: "C:/fixture/notes.exe", cwd: "C:/fixture", args: [], environment: {},
      signal: new AbortController().signal, attempt, assertCreate: () => {},
    });
    if (timing === "delayed after an unconfirmed stop") {
      const stop = job.stop;
      job.stop = async () => { void stop(); return { kind: "unconfirmed" }; };
    }
    return { route: "ordinary-windows", process: job };
  });
  try {
    await current.connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = current.disconnect("stop").then(() => "done", (error: Error) => error.message);
    const joining = current.disconnect(true).then(() => "verified", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
    expect(await Promise.race([joining, "pending"])).toBe("pending");
    const first = await Promise.race([stop, "pending"]);
    if (timing !== "missing") record(2);
    report.end();
    helper.emit("exit", 0);
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toContain("mcp-stop-timeout");
    if (timing !== "missing") {
      expect(await joining).toBe("verified");
      await expect(current.disconnect(true)).resolves.toBeUndefined();
      expect(current.getState().status).toBe("disconnected");
    } else {
      expect(await joining).toContain("mcp-stop-unverified");
      await expect(current.disconnect(true)).rejects.toThrow(/mcp-stop-unverified:.*restart Ave/i);
      expect(current.getState().containedQuarantined).toBe(true);
    }
  } finally {
    vi.useRealTimers();
    lookup.mockRestore();
  }
});

describe("contained MCP stdio server", () => {
  it("initializes over native pipes, calls a tool and reports confinement only after a framed reply", async () => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockImplementation(async () => {
      // Opened, not yet confirmed: no reply has crossed the native pipes.
      expect(isMcpServerWrapped("fs")).toBe(false);
      return server.holder;
    });
    const mcp = client();
    await mcp.connect();
    expect(server.received.map((message) => message.method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
    expect(isMcpServerWrapped("fs")).toBe(true);
    const output = await mcp.callTool("read", { path: "a" });
    expect(JSON.stringify(output)).toContain("contained ok");
    expect(state.holderSpawn.mock.calls[0]![0]).toMatchObject({ label: "mcp:fs", command: "ave-mcp-fs", args: ["--root", "C:\\data"],
      allowRead: [], allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"], ownedReadRoots: [],
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fs" } });
    await mcp.disconnect();
    expect(server.holder.release).toHaveBeenCalledTimes(1);
    expect(isMcpServerWrapped("fs")).toBe(false);
  });

  it("does not report confinement for a stray notification or a frame that is not a JSON-RPC 2.0 response", async () => {
    const server = containedServer({});
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client();
    const connecting = mcp.connect().catch((error: unknown) => error);
    await vi.waitFor(() => expect(server.received.length).toBeGreaterThan(0));
    const { stdout } = server.holder.process;
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}\n`);
    stdout.write(`${JSON.stringify({ id: 999, result: {} })}\n`);
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 998 })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(isMcpServerWrapped("fs")).toBe(false);
    // Control: the first real response marks it.
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 997, result: {} })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(isMcpServerWrapped("fs")).toBe(true);
    await mcp.disconnect();
    await connecting;
  });

  it("passes a configured cwd and plugin roots to the holder without widening them", async () => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client({ cwd: "C:\\ave\\plugins\\fs\\gen", pluginDataDir: "C:\\ave\\plugins\\fs\\data", bundledPayloadRoot: "C:\\ave\\plugins\\fs\\gen" });
    await mcp.connect();
    expect(state.holderSpawn.mock.calls[0]![0]).toMatchObject({ cwd: "C:\\ave\\plugins\\fs\\gen",
      allowRead: ["C:\\ave\\plugins\\fs\\gen"], ownedReadRoots: ["C:\\ave\\plugins\\fs\\gen"],
      allowWrite: ["C:\\ave\\mcp\\fs\\sandbox", "C:\\ave\\plugins\\fs\\data"] });
    await mcp.disconnect();
  });

  it("defaults the cwd to the sandbox root, and leaves it to the private HOME only without one", async () => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const rooted = client();
    await rooted.connect();
    await rooted.disconnect();
    expect(state.holderSpawn.mock.calls[0]![0]).toMatchObject({ cwd: "C:\\ave\\mcp\\fs\\sandbox" });
    const bare = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(bare.holder);
    const unrooted = client({ sandboxRoot: undefined });
    await unrooted.connect();
    await unrooted.disconnect();
    const input = state.holderSpawn.mock.calls[1]![0] as Record<string, unknown>;
    // Neither the host process cwd nor a workspace: the adapter falls back to the holder's own staging HOME.
    expect(Object.hasOwn(input, "cwd")).toBe(false);
    expect(input.cwd).not.toBe(process.cwd());
  });

  it("cancels in-flight calls on disconnect, disposes the container and never replays them", async () => {
    const server = containedServer({ ...LEGACY_HANDSHAKE, "tools/call": () => undefined });
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client();
    await mcp.connect();
    const pending = mcp.callTool("read", {});
    await vi.waitFor(() => expect(server.received.some((message) => message.method === "tools/call")).toBe(true));
    await mcp.disconnect();
    await expect(pending).rejects.toThrow();
    expect(server.holder.release).toHaveBeenCalledTimes(1);
    const next = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(next.holder);
    await mcp.connect();
    expect(next.received.some((message) => message.method === "tools/call")).toBe(false);
    await mcp.disconnect();
  });

  it("reconnects as a new incarnation after an unexpected exit, once the old one is verified dead", async () => {
    const first = containedServer(LEGACY_HANDSHAKE);
    let finishRelease!: () => void;
    first.holder.release.mockImplementation(() => new Promise<void>((resolve) => { finishRelease = resolve; }));
    state.holderSpawn.mockResolvedValueOnce(first.holder);
    const mcp = client();
    await mcp.connect();
    first.exit(1);
    await vi.waitFor(() => expect(first.holder.release).toHaveBeenCalled());
    expect(isMcpServerWrapped("fs")).toBe(false);
    const second = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValueOnce(second.holder);
    const reconnect = mcp.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The replacement waits for the previous container's termination.
    expect(state.holderSpawn).toHaveBeenCalledTimes(1);
    finishRelease();
    await reconnect;
    expect(state.holderSpawn).toHaveBeenCalledTimes(2);
    expect(isMcpServerWrapped("fs")).toBe(true);
    await mcp.disconnect();
  });

  it("allows a pure MXC retry under the same runtime ID after unverified startup cleanup", async () => {
    const id = "fs-startup-cleanup";
    const mcp = client({ id, command: "C:\\runtime\\fixture-server.exe" });
    const next = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockImplementationOnce(async (spec: { windowsAttempt: WindowsExtensionAttempt }) => {
      spec.windowsAttempt.commitCreate({
        route: "mxc", create: () => {}, bindExit: async () => "unconfirmed",
      });
      throw new MxcProcessCleanupError("Startup cleanup unverified");
    }).mockImplementationOnce(async (spec: { assertStillValid(phase: "create"): void }) => {
      spec.assertStillValid?.("create");
      return next.holder;
    });

    try {
      await expect(mcp.connect()).rejects.toBeInstanceOf(MxcProcessCleanupError);
      await mcp.connect();
      expect(state.holderSpawn).toHaveBeenCalledTimes(2);
      expect(isMcpServerWrapped(id)).toBe(true);
      await mcp.disconnect();

      state.selected = false;
      state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
        enterMockHost(attempt);
        attempt.assertPrepare("host", true);
        throw new Error("Unexpected host create");
      });
      await expect(mcp.connect()).rejects.toThrow("Trusted Windows extension start was refused");
    } finally {
      await mcp.disconnect();
    }
  });

  it("refuses reconnect after an unverified termination and keeps it quarantined", async () => {
    const server = containedServer(LEGACY_HANDSHAKE);
    server.holder.release.mockRejectedValue(new MxcProcessCleanupError("death unverified"));
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client({ id: "fs-q" });
    await mcp.connect().catch(() => undefined);
    expect(mcp.getState().containedQuarantined).toBeUndefined();
    await mcp.disconnect();
    // The row discloses the quarantine before any reconnect attempt.
    await vi.waitFor(() => expect(mcp.getState().containedQuarantined).toBe(true));
    await expect(mcp.connect()).rejects.toBeInstanceOf(MxcHolderQuarantinedError);
    await expect(mcp.connect()).rejects.toThrow(t("be_wrapBundledCommand.holderQuarantined", { label: "mcp:fs-q", code: "holder-quarantined" }));
    expect(state.holderSpawn).toHaveBeenCalledTimes(1);
  });

  it("refuses a bash-form server before admission", async () => {
    const mcp = client({ command: "bash" });
    await expect(mcp.connect()).rejects.toThrow(t("be_wrapBundledCommand.bashIncompatible", { code: "bash-incompatible" }));
    expect(state.holderSpawn).not.toHaveBeenCalled();
  });

  it("refuses a retried start on the ordinary route before any launch", async () => {
    state.ordinaryRetry = true;
    const mcp = client();
    await expect(mcp.connect()).rejects.toThrow("Windows MCP admission requires the managed entry");
    expect(state.holderSpawn).not.toHaveBeenCalled();
  });

  it("starts a bash-form server as an ordinary holder on macOS, in the container and never on the wrap", async () => {
    setProcessPlatform("darwin");
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client({ command: "bash" });
    await mcp.connect();
    expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({ label: "mcp:fs", command: "bash" });
    await mcp.disconnect();
  });

  it("forwards the host-owned variables on top of the safe runtime environment", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AVE_UNRELATED_PARENT_VARIABLE", "parent-only");
    state.holderSpawn.mockResolvedValue(containedServer(LEGACY_HANDSHAKE).holder);
    const mcp = client();
    try {
      await mcp.connect();
      const holderEnv = { NODE_ENV: "test", FS_MODE: "ro", FS_TOKEN: "k-123" };
      expect(state.holderSpawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        holderEnv,
        baseEnv: buildSafeChildEnv(holderEnv),
      }));
      expect(state.holderSpawn.mock.calls[0]?.[0].baseEnv).not.toHaveProperty("AVE_UNRELATED_PARENT_VARIABLE");
    } finally {
      vi.unstubAllEnvs();
      await mcp.disconnect();
    }
  });
});

describe("MCP transport selection", () => {
  it("grants a marketplace server its own data directory and no other server's", async () => {
    const { mkdirSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { aveHome } = await import("../../shared/ave-home.js");
    const own = join(aveHome(), "mcp-data", "fs");
    const other = join(aveHome(), "mcp-data", "bob-server");
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    try {
      const payload = "C:\\ave\\mcp\\fs";
      const server = containedServer(LEGACY_HANDSHAKE);
      state.holderSpawn.mockResolvedValue(server.holder);
      const mcp = client({ marketplacePayloadRoot: payload }, undefined, { root: payload, dataDirectory: own, digest: "fixture", assertCurrent: () => {} });
      try {
        await mcp.connect();
        expect(state.holderSpawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          allowRead: [payload, own],
          ownedReadRoots: [payload, own],
          dataOnlyDirectory: own,
          allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"],
        }));
      } finally {
        await mcp.disconnect();
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux"] as const)("never takes the container route on %s", async (platform) => {
    setProcessPlatform(platform);
    state.selected = false;
    // The plain spawn of a missing program fails; the point is that neither holder route ran.
    await client({ command: "ave-mcp-missing-binary" }).connect().catch(() => undefined);
    expect(state.holderSpawn).not.toHaveBeenCalled();
  });
});

it.each(["checking", "unavailable", "rejected", "create failure"] as const)(
  "never starts an ordinary process for mandatory isolation on %s", async stateName => {
    const ready = stateName === "create failure";
    const checking = stateName === "checking";
    const substrate = windowsSubstrateFor({ windowsBuild: null, shellRequested: false, workerRequested: false, mcpRequested: true,
      mxc: { state: "checking" }, extensionMxc: checking ? { state: "checking" } : ready ? { state: "available" }
        : { state: "unavailable", reason: stateName === "rejected" ? "request-rejected" : "runtime-unavailable" } }, "proxy-only");
    setWindowsSandboxSubstrate(substrate, undefined, undefined, checking ? true : undefined, ready);
    state.selected = false;
    state.holderSpawn.mockRejectedValueOnce(new Error("Native creation refused"));
    await expect(client({ sandboxEnabled: true }).connect()).rejects.toThrow(ready ? "Native creation refused" : "mcp-policy-refused");
    expect(state.holderSpawn).toHaveBeenCalledTimes(ready ? 1 : 0);
    expect(state.startTrusted).not.toHaveBeenCalled();
    expect(state.jobHelperSpawn).not.toHaveBeenCalled();
    expect(state.posixWrap).not.toHaveBeenCalled();
  });
