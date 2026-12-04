/** MCP stdio servers as extension container holders (design row 5): initialize over native pipes, calls, cancellation by
 * disconnect, reconnect after verified termination, quarantine after unverified termination, env parity with the legacy
 * route and the 0.0.80 fallback. The holder adapter is mocked; its layout has its own tests. */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installProgramsOnPath } from "../../__tests__/support/planted-program-posix.js";
import { t } from "../../i18n/runtime.js";
import { deferExtensionStart, settlePendingExtensionStarts, trustedWindowsDesktopOwner } from "../../permissions/extension-start-consent.js";
import { deferred } from "../../__tests__/support/deferred.js";
import type { WindowsExtensionAttempt, WindowsExtensionKey } from "../../permissions/windows-extension-lifecycle.js";

const state = vi.hoisted(() => ({
  selected: true,
  accountConfinement: false,
  startTrusted: vi.fn(),
  jobHelperSpawn: vi.fn(),
  gateActive: true,
  holderSpawn: vi.fn(),
  legacySpawn: vi.fn(),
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
      input && !adapter.mxcSelected() && state.startTrusted.getMockImplementation()
        ? adapter.managed(managed => state.startTrusted({ ...input, ...managed.readDefinition() }, managed.mxc))
        : actual.startWindowsExtension(input, adapter),
  };
});

vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => state.selected,
  spawnMxcBundledHolder: (input: unknown) => state.holderSpawn(input),
  spawnWindowsBundledProcess: (input: unknown) => state.legacySpawn(input),
  wrapBundledCommand: (input: unknown) => state.posixWrap(input),
}));
vi.mock("../../permissions/asrt-sandbox.js", async (original) => ({
  ...await original<typeof import("../../permissions/asrt-sandbox.js")>(),
  isPluginWorkerConfinementActive: () => state.gateActive,
  isWindowsExtensionAccountConfinementActive: () => state.accountConfinement,
  assertExtensionStartAllowed: () => undefined,
  cleanupAsrtSandboxAfterCommand: async () => undefined,
}));

const { McpClient } = await import("../mcp-client.js");
const { windowsExtensionKey } = await import("../../permissions/windows-extension-lifecycle.js");
const { ToolRegistry } = await import("../../tools/registry.js");
const { unusedNetworkFetch } = await import("../../__tests__/support/network-fetch-stubs.js");
const { governanceWithPolicy, buildPolicy, stdioApproval } = await import("./test-helpers.js");
const { __resetWrappedMcpServersForTest, isMcpServerWrapped } = await import("../../permissions/sandbox-capability.js");
const { MxcHolderQuarantinedError } = await import("../../sandbox/wrap-bundled-command.js");
const { MxcProcessCleanupError } = await import("../../permissions/mxc-extension-errors.js");
const { buildSafeChildEnv, FORWARD_ENV_KEYS } = await import("../../tools/safe-env.js");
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

function client(overrides: Record<string, unknown> = {}, retire?: () => Promise<void>) {
  const config = {
    id: "fs", transport: "stdio" as const, command: "ave-mcp-fs", args: ["--root", "C:\\data"],
    sandboxRoot: "C:\\ave\\mcp\\fs\\sandbox", env: { FS_MODE: "ro" }, apiKey: "k-123", apiKeyEnv: "FS_TOKEN", ...overrides,
  };
  const approval = stdioApproval(config.id, config.command, { requiredAuth: "api-key", apiKeyEnv: "FS_TOKEN" });
  return new McpClient(config, governanceWithPolicy(buildPolicy([approval])), new ToolRegistry(), unusedNetworkFetch,
    undefined, undefined, undefined, undefined, undefined, undefined, retire ? { retire } : undefined);
}

beforeEach(() => {
  setProcessPlatform("win32");
  state.selected = true;
  state.accountConfinement = false;
  state.gateActive = true;
  state.startTrusted.mockReset();
  state.jobHelperSpawn.mockReset();
  state.holderSpawn.mockReset();
  state.legacySpawn.mockReset();
  state.posixWrap.mockReset();
  state.lifecycleGate = undefined;
  state.legacyTarget = undefined;
  __resetWrappedMcpServersForTest();
});

afterEach(() => {
  setProcessPlatform(REAL_PLATFORM);
  __resetWrappedMcpServersForTest();
});

describe.runIf(REAL_PLATFORM === "win32")("ordinary Windows MCP transport", () => {
  it.each(["host", "mxc", "account", "legacy"] as const)("crosses the %s lifecycle gate before target creation", async route => {
    const id = `lifecycle-gate-${route}`;
    const create = vi.fn((): never => { throw new Error("Fixture reached target creation"); });
    const gate = vi.fn(() => { throw new Error("Fixture stopped at the lifecycle gate"); });
    state.lifecycleGate = gate;
    state.legacyTarget = create;
    state.selected = route === "mxc";
    state.gateActive = route === "account";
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
    state.legacySpawn.mockImplementation(startConfined);
    const connection = client({ id, command: process.execPath, args: ["fixture lifecycle gate"] });
    try {
      await expect(connection.connect()).rejects.toThrow("Fixture stopped at the lifecycle gate");
      expect(gate).toHaveBeenCalledExactlyOnceWith(windowsExtensionKey("mcp-stdio", null, id), route);
      expect(create).not.toHaveBeenCalled();
    } finally {
      await connection.disconnect();
    }
  });
  it.each((["account", "legacy"] as const).flatMap(route =>
    (["exit code", "exit signal", "cancel", "deadline"] as const).map(failure => ({ route, failure })),
  ))("retains the $route child through close after startup $failure", async ({ route, failure }) => {
    const config = { id: `${route}-startup-${failure.replaceAll(" ", "-")}`, command: process.execPath,
      cwd: resolve("resources"), args: ["fixture lifecycle gate"] };
    const { holder } = containedServer({});
    const { stdin, stdout, stderr } = holder.process;
    const child = Object.assign(new EventEmitter(), {
      pid: 4321, stdin, stdout, stderr, kill: vi.fn(),
      exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
    });
    const handshake = deferred<void>();
    stdin.once("data", () => handshake.resolve());
    state.selected = false;
    state.gateActive = route === "account";
    state.legacyTarget = () => child as unknown as import("node:child_process").ChildProcess;
    state.legacySpawn.mockImplementation(({ windowsAttempt }: { windowsAttempt: WindowsExtensionAttempt }) => {
      windowsAttempt.createChild("account", () => child as unknown as import("node:child_process").ChildProcess, true);
      return { child, stdin, stdout, releaseHold: vi.fn() };
    });
    const connection = client(config);
    const successor = client(config);
    const startup = new AbortController();
    const result = vi.fn();
    const connecting = connection.connect(startup.signal).then(() => result(undefined), result);
    const finishClose = () => {
      stdout.end();
      stderr.end();
      child.emit("close", child.exitCode, child.signalCode);
    };
    try {
      await Promise.race([handshake.promise, connecting]);
      expect(result).not.toHaveBeenCalled();
      if (failure === "cancel") {
        startup.abort(new Error("Fixture caller cancelled startup"));
      } else if (failure === "deadline") {
        const deadline = AbortSignal.timeout(1);
        deadline.addEventListener("abort", () => startup.abort(deadline.reason), { once: true });
      } else {
        child.exitCode = failure === "exit code" ? 1 : null;
        child.signalCode = failure === "exit signal" ? "SIGTERM" : null;
        // The direct child has exited, but an inherited stdio pipe remains open.
        child.emit("exit", child.exitCode, child.signalCode);
      }
      if (failure === "cancel" || failure === "deadline") {
        await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGTERM"));
        expect(result).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(result).toHaveBeenCalledWith(expect.any(Error)));
      }

      const create = vi.fn(() => { throw new Error("Fixture reached host create"); });
      state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
        enterMockHost(attempt);
        return attempt.commitCreate({ route: "host", create });
      });
      await expect(successor.connect()).rejects.toThrow("Trusted Windows extension start was refused");
      expect(create).not.toHaveBeenCalled();

      finishClose();
      await connecting;
      expect(result).toHaveBeenCalledWith(expect.any(Error));
      await expect(successor.connect()).rejects.toThrow("Fixture reached host create");
      expect(create).toHaveBeenCalledOnce();
    } finally {
      if (!stdout.writableEnded) finishClose();
      await connecting;
      await successor.disconnect();
    }
  });

  it.each(["confined", "account", "unproven"] as const)("keeps a deferred exact start exclusive when the backend is %s", async outcome => {
    const id = `deferred-exact-${outcome}`;
    const instance = client({ id, command: process.execPath });
    const server = containedServer(LEGACY_HANDSHAKE);
    state.selected = outcome === "confined";
    state.accountConfinement = outcome === "account";
    state.holderSpawn.mockResolvedValue(server.holder);
    state.legacySpawn.mockRejectedValue(new Error("Legacy start reached"));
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
      if (outcome === "account") expect(state.legacySpawn).toHaveBeenCalled();
      else expect(state.legacySpawn).not.toHaveBeenCalled();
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
        await expect(next.connect()).rejects.toThrow("MCP holder teardown could not be verified");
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
      state.legacySpawn.mockRejectedValueOnce(new Error("Unexpected account replacement"));
      await expect(mcp.connect()).rejects.toThrow("Trusted Windows extension start was refused");
      expect(state.legacySpawn).not.toHaveBeenCalled();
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
    const { captureWindowsLaunchPath } = await vi.importActual<typeof import("../../permissions/windows-extension-launch.js")>(
      "../../permissions/windows-extension-launch.js",
    );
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
      expect(state.legacySpawn).not.toHaveBeenCalled();
      expect(isMcpServerWrapped("fs")).toBe(false);
    } finally {
      await instance.disconnect();
      rmSync(notDirectory, { force: true });
      rmSync(configured, { recursive: true, force: true });
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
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
    expect(state.legacySpawn).not.toHaveBeenCalled();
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
    const mcp = client({ id, command: process.execPath });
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

  it("starts a bash-form server as an ordinary holder on macOS, in the container and never on the wrap", async () => {
    setProcessPlatform("darwin");
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const mcp = client({ command: "bash" });
    await mcp.connect();
    expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({ label: "mcp:fs", command: "bash" });
    expect(state.legacySpawn).not.toHaveBeenCalled();
    await mcp.disconnect();
  });

  it("gives the container the same host-owned variables the legacy route passes", async () => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const contained = client();
    await contained.connect();
    await contained.disconnect();
    const holderInput = state.holderSpawn.mock.calls[0]![0] as { holderEnv: Record<string, string>; baseEnv: Record<string, string | undefined> };
    state.selected = false;
    state.legacySpawn.mockRejectedValue(new Error("legacy route reached"));
    await expect(client().connect()).rejects.toThrow("legacy route reached");
    const legacy = (state.legacySpawn.mock.calls[0]![0] as { baseEnv: Record<string, string | undefined> }).baseEnv;
    const forwarded = new Set<string>(FORWARD_ENV_KEYS.map((key) => key.toUpperCase()));
    const hostOwned = Object.fromEntries(Object.entries(legacy).filter(([key, value]) => value !== undefined && !forwarded.has(key.toUpperCase())));
    expect(holderInput.holderEnv).toEqual(hostOwned);
    expect(holderInput.holderEnv).toMatchObject({ FS_MODE: "ro", FS_TOKEN: "k-123" });
    // The container inherits nothing, so its base is the forwarded runtime set (SystemRoot, LOCALAPPDATA, …), not the
    // legacy shell-style base; the host-owned variables sit on top of it on both routes.
    expect(holderInput.baseEnv).toEqual(buildSafeChildEnv(holderInput.holderEnv));
  });
});

describe("pinned 0.0.80 fallback and other platforms", () => {
  it("keeps the srt-win relay route when the container backend is not selected", async () => {
    state.selected = false;
    state.legacySpawn.mockRejectedValue(new Error("legacy route reached"));
    await expect(client().connect()).rejects.toThrow("legacy route reached");
    expect(state.legacySpawn.mock.calls[0]![0]).toMatchObject({ label: "mcp:fs", allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"] });
    expect(state.holderSpawn).not.toHaveBeenCalled();
  });

  it("grants a marketplace server its own data directory and no other server's", async () => {
    const { mkdirSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { aveHome } = await import("../../shared/ave-home.js");
    const own = join(aveHome(), "mcp-data", "fs");
    const other = join(aveHome(), "mcp-data", "bob-server");
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    try {
      state.selected = false;
      state.legacySpawn.mockRejectedValue(new Error("legacy route reached"));
      await expect(client().connect()).rejects.toThrow("legacy route reached");
      expect(state.legacySpawn.mock.calls[0]?.[0]).toMatchObject({ allowRead: [own], allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"] });

      setProcessPlatform("linux");
      const programs = installProgramsOnPath(["ave-mcp-fs"], "linux");
      try {
        state.posixWrap.mockRejectedValue(new Error("posix wrap reached"));
        await expect(client({ sandboxRoot: "/ave/mcp/fs/sandbox" }).connect()).rejects.toThrow("posix wrap reached");
        const wrap = state.posixWrap.mock.calls[0]?.[0] as { ownPluginReads: string[]; allowWrite: string[] };
        expect(wrap.ownPluginReads).toEqual(["/ave/mcp/fs", own]);
        expect(wrap.allowWrite).toEqual(["/ave/mcp/fs/sandbox"]);
      } finally {
        await programs.restore();
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux"] as const)("never takes the container route on %s", async (platform) => {
    setProcessPlatform(platform);
    state.selected = false;
    state.gateActive = false;
    // The plain spawn of a missing program fails; the point is that neither holder route ran.
    await client({ command: "ave-mcp-missing-binary" }).connect().catch(() => undefined);
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });
});
