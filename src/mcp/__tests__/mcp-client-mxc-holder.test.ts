/** MCP stdio servers as extension container holders (design row 5): initialize over native pipes, calls, cancellation by
 * disconnect, reconnect after verified termination, quarantine after unverified termination, env parity with the legacy
 * route and the 0.0.80 fallback. The holder adapter is mocked; its layout has its own tests. */
import { bundledCredentialKey } from "../bundled-credential.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../plugin-mcp-projection.js";
import { waitForMcpExit } from "../stdio-ownership.js";
import * as home from "../../shared/ave-home.js";
import { makeMcpTrustManager, mockMcpProcessGroup } from "../../__tests__/support/mcp-trust.js";
import { userServerFingerprint, userServerTrustSecretId } from "../user-server-trust.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import * as programs from "../../shared/host-program-path.js";
import * as routes from "../stdio-route.js";
import * as jobs from "../../permissions/windows-extension-job.js";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/runtime.js";
import { deferExtensionStart, settlePendingExtensionStarts, trustedWindowsDesktopOwner } from "../../permissions/extension-start-consent.js";
import { deferred } from "../../__tests__/support/deferred.js";
import type { WindowsExtensionAttempt, WindowsExtensionKey } from "../../permissions/windows-extension-lifecycle.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

const state = vi.hoisted(() => ({
  selected: true,
  ordinaryRetry: false,
  startTrusted: vi.fn(),
  jobHelperSpawn: vi.fn(),
  holderSpawn: vi.fn(),
  assertPythonEvidence: vi.fn(),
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
  const { withoutLaunchGate } = await import("../../__tests__/support/ungated-managed-spawn.js");
  const actual = withoutLaunchGate(await original());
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

vi.mock("../../main/uv-runtime.js", async original => ({
  ...await original<typeof import("../../main/uv-runtime.js")>(),
  resolveBundledUvBinaryPath: () => "C:\\ave\\uv.exe",
  assertPackagedManagedPythonEvidence: state.assertPythonEvidence,
}));
const { McpClient } = await import("../mcp-client.js");
const { windowsExtensionKey } = await import("../../permissions/windows-extension-lifecycle.js");
const { ToolRegistry } = await import("../../tools/registry.js");
const { unusedNetworkFetch } = await import("../../__tests__/support/network-fetch-stubs.js");
const { governanceWithPolicy, buildPolicy, stdioApproval } = await import("./test-helpers.js");
const { windowsSubstrateFor } = await import("../../boot/steps/windows-sandbox-plan.js");
const { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate, __resetWrappedMcpServersForTest, isMcpServerWrapped } = await import("../../permissions/sandbox-capability.js");
const { MxcHolderQuarantinedError } = await import("../../sandbox/wrap-bundled-command.js");
const { MxcBootstrapRefusedError, MxcCapabilityUnavailableError, MxcHolderStartRefusedError, MxcImagePathUnverifiedError, MxcInstallAclWeakError,
  MxcProcessCleanupError, MxcProcessContractError, MxcSharedNameError, MxcWritableDenyAncestorError } = await import("../../permissions/mxc-extension-errors.js");
const { findNameInTheWay, mcpStartFailureText } = await import("../isolation-start-refusal.js");
const { parseMcpNameInTheWay } = await import("../../shared/mcp-error-code.js");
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

function client(overrides: Record<string, unknown> = {}, retire?: () => Promise<void>, marketplacePackage?: ConstructorParameters<typeof McpClient>[9],
  stdioAccess?: ConstructorParameters<typeof McpClient>[12], registry = new ToolRegistry()) {
  const config = {
    id: "fs", transport: "stdio" as const, command: "ave-mcp-fs", args: ["--root", "C:\\data"],
    sandboxRoot: "C:\\ave\\mcp\\fs\\sandbox", env: { FS_MODE: "ro" }, apiKey: "k-123", apiKeyEnv: "FS_TOKEN", ...overrides,
  };
  const approval = stdioApproval(config.id, config.command, { requiredAuth: "api-key", apiKeyEnv: "FS_TOKEN" });
  return new McpClient(config, governanceWithPolicy(buildPolicy([approval])), registry, unusedNetworkFetch,
    undefined, undefined, undefined, undefined, undefined, marketplacePackage, retire ? { retire } : undefined, undefined, stdioAccess);
}

beforeEach(() => {
  setProcessPlatform("win32");
  state.selected = true;
  state.ordinaryRetry = false;
  state.startTrusted.mockReset();
  state.jobHelperSpawn.mockReset();
  state.holderSpawn.mockReset();
  state.assertPythonEvidence.mockReset();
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

const USER_ACTIONS = ["Stop", "Remove", "Quit", "replacement", "rotate", "retry-key", "trust", "review", "host", "withdraw", "clear", "edit", "interrupt", "retry", "reload", "handshake", "crash"] as const;
const BUNDLED_ACTIONS = ["unload", "discard", "omit", "policy", "key", "delete-key", "hidden", "hidden-key", "generation", "pair", "lease", "failed"] as const;
const retirementCases = (["darwin", "linux", "win32"] as const).flatMap(platform =>
  (["Off", "Inherit", "On", "Holder", ...(platform === "win32" ? ["Legacy"] as const : [])] as const).flatMap(route =>
    (["in time", "late", "lost"] as const).flatMap(outcome => {
      const actions = route === "Off" || route === "On" ? USER_ACTIONS : [...USER_ACTIONS, ...BUNDLED_ACTIONS];
      const staged = route === "Legacy" || route === "Holder";
      const job = platform === "win32" && (route === "Inherit" || route === "Off");
      const applicable = actions.filter(action => action !== "lease" || platform === "win32" && staged)
        .filter(action => action !== "pair" || platform !== "win32" || staged)
        .filter(action => action !== "trust" || route !== "Off")
        .filter(action => action !== "crash" || !job);
      return [...applicable, ...(route === "Holder" || route === "On" || job ? ["acquire"] as const : [])]
        .map(caller => ({ platform, route, outcome, caller }));
    })));

it.each(retirementCases)("$platform $route $caller with exit proof $outcome", async ({ platform, route, outcome, caller }) => {
  const id = [platform, route, caller, outcome.replace(" ", "-")].join("-");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-retire-")));
  vi.stubEnv("AVE_HOME", root);
  const path = join(root, "servers.json");
  const config = { id, transport: "stdio" as const, command: "fixture-server", args: ["fixture lifecycle gate"],
    auth: "api-key" as const, apiKeyEnv: "FIXTURE_KEY",
    ...(route === "Inherit" || route === "Legacy" || route === "Holder" ? {} : { sandboxEnabled: route === "On" }) };
  writeFileSync(path, JSON.stringify({ servers: [config] }));
  const fingerprint = userServerFingerprint(config);
  const key = `mcp.server.apiKey.${id}`;
  const secrets = new Map([[userServerTrustSecretId(id), route === "Off" ? "host:fixture" : fingerprint], [key, "initial"]]);
  setProcessPlatform(platform);
  const restart = () => makeMcpTrustManager(join(root, "policy.json"), path, {
    getSecret: async name => secrets.get(name) ?? null,
    setSecret: async (name, value) => { secrets.set(name, value); },
    deleteSecret: async name => { secrets.delete(name); },
  });
  const manager = restart();
  const registry = (manager as unknown as { toolRegistry: InstanceType<typeof ToolRegistry> }).toolRegistry;
  const start = () => manager.startServer(id, undefined, undefined, () => true);
  const proof = deferred<"verified" | "unconfirmed">();
  const stopping = deferred<void>();
  const release = vi.fn(() => { stopping.resolve(); return proof.promise; });
  const handshake = deferred<void>();
  const acquired = deferred<void>();
  const deliver = deferred<void>();
  const failure = caller === "handshake" || caller === "failed";
  const first = containedServer(caller === "interrupt" ? {} : failure
    ? { "server/discover": () => ({ error: { code: -32022, message: "Fixture discovery refused" } }) } : LEGACY_HANDSHAKE);
  first.holder.process.stdin.once("data", () => handshake.resolve());
  const next = containedServer(LEGACY_HANDSHAKE);
  let exits = 0;
  let peak = 0;
  let count = 0;
  const created = vi.fn(() => {
    peak = Math.max(peak, ++count - exits);
    return count === 1 ? first : next;
  });
  const child = Object.assign(new EventEmitter(), first.holder.process, {
    pid: MADE_UP_PID, exitCode: null as number | null, signalCode: null,
    kill: vi.fn((_signal: string) => { stopping.resolve(); return true; }),
  });
  mockMcpProcessGroup(child);
  vi.spyOn(home, "assertAveHomePrivacyForConfinement").mockImplementation(() => {});
  state.selected = route === "On" || route === "Holder";
  const executable = platform === "win32" ? "C:/fixture/server.exe" : "/fixture/server";
  vi.spyOn(programs, "resolveHostProgram").mockReturnValue(executable);
  vi.spyOn(routes, "reviewedHostImage").mockReturnValue({ path: executable, identity: "fixture" });
  vi.spyOn(routes, "stdioRoute").mockReturnValue("contained");
  state.legacyTarget = () => {
    const server = created();
    if (server === first) return child as unknown as import("node:child_process").ChildProcess;
    const successor = new EventEmitter();
    return Object.assign(successor, next.holder.process, {
      pid: MADE_UP_PID + 1, exitCode: null, signalCode: null, kill() { exits++; successor.emit("exit", 0); successor.emit("close", 0); return true; },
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
    else next.holder.release.mockImplementation(async () => { exits++; next.exit(0); });
    if (caller === "acquire") { acquired.resolve(); await deliver.promise; }
    return server.holder;
  });
  const job = async (attempt: WindowsExtensionAttempt) => {
    await attempt.handoff("host");
    const server = attempt.commitCreate({ route: "host", create: () => created(),
      bindExit: createdServer => createdServer === first ? proof.promise : next.holder.process.completion.then(() => "verified" as const) });
    if (caller === "acquire") { acquired.resolve(); await deliver.promise; }
    const exit = (server === first ? proof.promise : next.holder.process.completion.then(() => "verified" as const))
      .then(kind => kind === "verified" ? { kind, code: 0 } : { kind });
    return { ...server.holder.process, pid: MADE_UP_PID + 2, exit, stop: async () => {
      if (server === first) void release();
      else { exits++; next.exit(0); }
      return exit;
    } };
  };
  vi.spyOn(jobs, "startWindowsExtensionJob").mockImplementation(({ attempt }) => job(attempt));
  if (platform === "win32" && route !== "Legacy") state.startTrusted.mockImplementation(async ({ attempt }: { attempt: WindowsExtensionAttempt }) => {
    attempt.enterHost();
    return { route: "ordinary-windows", process: await job(attempt) };
  });
  const ordinary = route === "Legacy" || (platform !== "win32" && !state.selected);
  const finish = () => {
    if (outcome !== "lost") exits++;
    proof.resolve(outcome === "lost" ? "unconfirmed" : "verified");
    if (ordinary) {
      if (outcome === "lost") child.emit("close", null, null);
      else { child.exitCode = 0; child.emit("exit", 0, null); child.emit("close", 0, null); }
    }
  };
  const observed = (operation: Promise<unknown>) => operation.then(value =>
    (value as { warning?: string } | undefined)?.warning ?? "ok", (error: Error) => error.message);
  const pending = async (result: Promise<string>) => Promise.race([result, "pending"]);
  const invoke = () => {
    switch (caller) {
      case "Stop": return manager.killSwitch(id);
      case "interrupt":
      case "Remove": return manager.removeConfig(id);
      case "Quit": return manager.disconnectAll();
      case "withdraw": return manager.handlePolicyWithdrawal([id]);
      case "clear": return manager.clearApiKey(id);
      case "trust": return manager.startServer(id, fingerprint);
      case "retry-key":
      case "rotate": return manager.setApiKey(id, "replacement");
      case "edit": return manager.addConfig({ ...config, apiKey: "initial", args: ["changed"] }, { replaceExisting: true });
      case "host": return manager.startServer(id, fingerprint, { mode: "off", image: "fixture" }, () => true);
      case "crash":
        if (ordinary) child.emit("error", new Error("Stream unavailable"));
        else if (state.selected) first.exit(1);
        return manager.killSwitch(id);
      case "review": return manager.startServer(id, fingerprint, { mode: route === "On" ? "inherit" : "on" }, () => true);
      case "retry": return manager.connectServer({ ...config, apiKey: "initial" }, { force: true });
      case "reload": return manager.connectAll();
      case "replacement": return start();
      default: throw new Error("Unexpected user action");
    }
  };
  try {
    if (BUNDLED_ACTIONS.some(action => action === caller)) {
      const ref = { kind: "plugin", name: id.toLowerCase() } as const;
      const declaration = { transport: config.transport, command: config.command, args: config.args, auth: config.auth, apiKeyEnv: config.apiKeyEnv };
      const trust = new PluginMcpTrustStore(join(root, "trust.json"));
      const credential = bundledCredentialKey(ref, "notes");
      secrets.set(credential, "initial");
      const project = (activationId: string) => prepareBundledMcpProjection({
        pluginId: ref.name, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId,
        localId: "notes", fingerprint: "b".repeat(64),
      }, declaration, "c".repeat(64));
      const prepare = (generationId: string, omit = false) => {
        const projection = project(generationId);
        trust.approve(projection);
        return manager.prepareBundledGeneration({ pluginId: ref.name, generationId }, omit ? [] : [projection], trust);
      };
      const publish = async (generationId: string) => manager.publishBundledGeneration(await prepare(generationId));
      manager.registerBundledCredentialSource("plugin", {
        list: () => [{ ...declaration, packageName: ref.name, serverName: "notes" }],
        installedPackages: async () => new Set([ref.name]), reconnect: () => publish("one"),
      });
      const unload = () => manager.disconnectBundledGeneration(ref.name, "one");
      const strict = platform === "win32" && route === "Inherit";
      const staged = !strict && (caller === "generation" || caller === "key" && platform === "win32");
      const run = async () => {
        const initial = await prepare("one");
        expect(registry.listAll()).toHaveLength(0);
        if (caller === "failed") {
          expect(initial.degraded).toMatchObject([{ code: "connection_failed" }]);
          return manager.discardBundledGeneration(initial);
        }
        if (caller === "discard") return manager.discardBundledGeneration(initial);
        if (caller === "hidden") return manager.disconnectAll();
        if (caller === "hidden-key") return manager.clearBundledApiKey(ref, "notes");
        manager.publishBundledGeneration(initial);
        expect(registry.listAll()).toHaveLength(1);
        switch (caller) {
          case "unload": return unload();
          case "policy": return manager.handlePolicyWithdrawal([project("one").serverId]);
          case "key": return manager.setBundledApiKey(ref, "notes", "replacement");
          case "delete-key": return manager.clearBundledApiKey(ref, "notes");
          case "omit": {
            const omitted = await prepare("one", true);
            manager.publishBundledGeneration(omitted);
            return manager.retirePublishedMcpReplacement(omitted);
          }
          case "pair": {
            await publish("two");
            const quitting = manager.disconnectAll();
            expect(count).toBe(2);
            expect(exits).toBe(1);
            return quitting;
          }
          case "lease": {
            manager.setPluginGenerationAccess({ acquireExact: async () => { await deliver.promise; return { release() {} }; } });
            const call = observed(manager.callTool(project("one").serverId, "read", {}));
            await manager.setBundledApiKey(ref, "notes", "replacement");
            expect(count - exits).toBe(2);
            expect(registry.listAll()).toHaveLength(1);
            await expect(prepare("three")).rejects.toThrow("mcp-start-pending");
            deliver.resolve();
            await call;
            return unload();
          }
          case "generation": {
            await publish("two");
            if (staged) await expect(prepare("three")).rejects.toThrow("mcp-start-pending");
            return unload();
          }
        }
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = observed(run());
      await Promise.race([stopping.promise, result.then(value => { throw new Error(value); })]);
      if (caller === "lease") await vi.advanceTimersByTimeAsync(1);
      expect(count - exits).toBe(staged ? 2 : 1);
      expect(registry.listAll()).toHaveLength(staged || strict && (caller === "key" || caller === "generation") ? 1 : 0);
      if (caller === "key") expect(secrets.get(credential)).toBe("replacement");
      if (caller === "delete-key") expect(secrets.has(credential)).toBe(false);
      if (caller === "delete-key" || caller === "hidden-key") secrets.set(credential, "new");
      const switchToHost = platform === "win32" && route === "Holder" && caller === "unload";
      if (switchToHost) state.selected = false;
      await expect(prepare("three")).rejects.toThrow(/mcp-(stop-timeout|start-pending)/);
      if (outcome === "late") {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        expect(await pending(result)).toContain("mcp-stop-timeout");
      }
      finish();
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      if (outcome === "lost") {
        expect(await result).toContain("mcp-stop-unverified");
        await expect(prepare("three")).rejects.toThrow("mcp-stop-unverified");
      } else {
        if (outcome === "in time") expect(await result).toBe("ok");
        if (switchToHost) await publish("three");
      }
      if (switchToHost) expect(state.startTrusted).toHaveBeenCalledTimes(outcome === "lost" ? 0 : 1);
      await observed(manager.disconnectAll());
      expect(count - exits).toBe(outcome === "lost" ? 1 : 0);
      expect(peak).toBe(staged || caller === "pair" || caller === "lease" ? 2 : 1);
      return;
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const starting = observed(start());
    if (caller === "acquire") {
      await Promise.race([acquired.promise, starting.then(value => { throw new Error(value); })]);
      await expect(start()).rejects.toThrow("mcp-start-pending");
      const stop = observed(manager.killSwitch(id));
      expect(count - exits).toBe(1);
      expect(registry.listAll()).toHaveLength(0);
      await expect(start()).rejects.toThrow("mcp-stop-timeout");
      if (outcome === "late") {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        expect(await pending(stop)).toContain("mcp-stop-timeout");
        expect(await pending(starting)).toContain("mcp-stop-timeout");
      }
      deliver.resolve();
      await stopping.promise;
      finish();
      await vi.advanceTimersByTimeAsync(1);
      expect(await starting).not.toBe("ok");
      if (outcome === "lost") await expect(manager.removeConfig(id)).rejects.toThrow("mcp-stop-unverified");
      else await manager.removeConfig(id);
      expect(peak).toBe(1);
      expect(count - exits).toBe(outcome === "lost" ? 1 : 0);
      return;
    }
    if (failure) {
      await Promise.race([stopping.promise, starting.then(value => { throw new Error(value); })]);
      expect(registry.listAll()).toHaveLength(0);
      await expect(start()).rejects.toThrow("mcp-stop-timeout");
      if (outcome === "late") {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        expect(await pending(starting)).toContain("mcp-stop-timeout");
      }
      finish();
      expect(await starting).not.toBe("ok");
      if (outcome === "lost") await expect(manager.removeConfig(id)).rejects.toThrow("mcp-stop-unverified");
      else await manager.removeConfig(id);
      expect(count - exits).toBe(outcome === "lost" ? 1 : 0);
      expect(peak).toBe(1);
      return;
    }
    if (caller === "interrupt") await Promise.race([handshake.promise, starting.then(value => { throw new Error(value); })]);
    else {
      expect(await starting).toBe("ok");
      expect(manager.getServerState(id)?.registeredTools).toHaveLength(1);
    }
    const afterStop = caller === "retry" || caller === "reload" || caller === "retry-key";
    const stop = afterStop ? observed(manager.killSwitch(id)) : undefined;
    const result = stop ?? observed(invoke());
    await Promise.race([stopping.promise, result.then(value => { throw new Error(value); })]);
    await vi.advanceTimersByTimeAsync(1);
    const staged = !afterStop && (route === "Legacy" || platform === "win32" && (route === "On" || route === "Holder"))
      && (caller === "replacement" || caller === "rotate" || caller === "trust");
    expect(count).toBe(staged ? 2 : 1);
    expect(registry.listAll()).toHaveLength(staged ? 1 : 0);
    if (staged) await expect(start()).rejects.toThrow("mcp-stop-timeout");
    if (caller === "host") expect(JSON.parse(readFileSync(path, "utf8")).servers).toEqual([config]);
    if (caller === "rotate") expect(secrets.get(key)).toBe("replacement");
    if (caller === "review" && outcome === "late") {
      const joins = [observed(manager.killSwitch(id)), observed(manager.removeConfig(id)), observed(manager.disconnectAll())];
      const writer = observed(manager.addConfig({ id: "other", transport: "stdio", command: "other" }));
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
      for (const join of joins) expect(await pending(join)).toContain("mcp-stop-timeout");
      expect(await writer).toBe("ok");
    }
    if (caller === "review") expect(JSON.parse(readFileSync(path, "utf8")).servers[0].sandboxEnabled).toBe(route === "On" ? undefined : true);
    if (outcome === "late") {
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
      expect(await pending(result)).toContain("mcp-stop-timeout");
      if (afterStop) {
        const stopAgain = caller === "retry-key" && route === "Off" ? vi.spyOn(manager, "killSwitch") : undefined;
        const retry = observed(invoke());
        if (stopAgain) {
          await vi.waitFor(() => expect(stopAgain).toHaveBeenCalledWith(id));
          await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        }
        const value = await retry;
        if (caller === "retry-key") {
          expect(secrets.get(key)).toBe("replacement");
          expect(value).toContain("mcp-stop-timeout");
        }
        expect(count).toBe(1);
      }
    }
    finish();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    if (outcome === "lost") {
      expect(await result).toContain("mcp-stop-unverified");
      if (caller === "interrupt") await starting;
      if (afterStop) await observed(invoke());
      await expect(manager.removeConfig(id)).rejects.toThrow("mcp-stop-unverified");
      expect(count).toBe(staged ? 2 : 1);
      expect((await manager.getConfigs()).some(item => item.id === id)).toBe(true);
      const fresh = restart();
      await fresh.removeConfig(id);
      expect(await fresh.getConfigs()).toHaveLength(0);
      expect(count).toBe(staged ? 2 : 1);
    } else {
      if (outcome === "in time") {
        expect(await result).toBe(caller === "rotate" && route === "Off" ? "mcp-owner-required" : "ok");
        if (afterStop && (route !== "Off" || caller === "retry-key")) await invoke();
      }
      await manager.killSwitch(id);
      expect(count - exits).toBe(0);
      if (caller === "Remove" || caller === "interrupt") {
        if (outcome === "late") await manager.removeConfig(id);
        await manager.undoRemove(id);
        expect(count).toBe(1);
      }
    }
    expect(peak).toBe(staged ? 2 : 1);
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
    const stop = waitForMcpExit(current.disconnect(true)).then(() => "done", (error: Error) => error.message);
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

  it.each([[false, true], [true, undefined]] as const)("keeps the image location question unless Settings approved the server (%s)", async (ownerApprovedMcp, forwarded) => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    state.selected = false;
    state.startTrusted.mockImplementation(async (_input: unknown, mxc: (admission: object) => Promise<unknown>) =>
      ({ route: "mxc", process: await mxc({ allowExternalImageLimitation: true }) }));
    const mcp = client({ command: "C:\\tools\\server.exe" }, undefined, undefined, { ownerApprovedMcp });
    await mcp.connect();
    expect(state.holderSpawn.mock.calls[0]?.[0].allowExternalImageLimitation).toBe(forwarded);
    await mcp.disconnect();
  });

  it.each([["node", true], ["bun", true], ["bun", false]] as const)("passes sealed stdio files only to local Bun (%s, %s)", async (command, local) => {
    const server = containedServer(LEGACY_HANDSHAKE);
    state.holderSpawn.mockResolvedValue(server.holder);
    const componentFiles = ["C:\\ave\\payload\\server.cjs"];
    const evidence = { generation: "g", commandDefinition: command, componentFiles, packageHash: "a".repeat(64), assertPackageCurrent: () => {} };
    const approval = stdioApproval("fs", command);
    const mcp = new McpClient({ id: "fs", transport: "stdio", command, args: [], sandboxRoot: "C:\\ave\\mcp\\fs\\sandbox" },
      governanceWithPolicy(buildPolicy([approval])), new ToolRegistry(), unusedNetworkFetch, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, local ? evidence : undefined);
    await mcp.connect();
    expect(state.holderSpawn.mock.calls[0]?.[0].localPackage).toBe(local || undefined);
    expect(state.holderSpawn.mock.calls[0]?.[0].componentFiles).toEqual(local && command === "bun" ? componentFiles : undefined);
    await mcp.disconnect();
  });

  it("offers the image location question to an attended plugin MCP start and not to a plugin child", async () => {
    const launch = await import("../../permissions/windows-extension-launch.js");
    launch.configureWindowsExtensionDesktop({ secrets: async () => { throw new Error("unused"); },
      surface: () => ({ kind: "main" }) as never });
    setWindowsSandboxSubstrate(windowsSubstrateFor({ windowsBuild: null, shellRequested: false, workerRequested: true, mcpRequested: true,
      mxc: { state: "checking" }, extensionMxc: { state: "available" } }, "proxy-only"), undefined, undefined, undefined, true);
    const offered = async (kind: "mcp-stdio" | "plugin-child") => {
      const mxc = vi.fn(async (_admission: object) => { throw new Error("stop"); });
      await launch.runWithWindowsExtensionDesktopOwner("fixture", undefined, () => launch.startWindowsExtension({ kind } as never, {
        mxcSelected: () => true, ordinary: vi.fn(), managed: start => start({ mxc, readDefinition: vi.fn() }),
      })).catch(() => undefined);
      return mxc.mock.calls[0]?.[0];
    };
    expect(await offered("mcp-stdio")).toMatchObject({ allowExternalImageLimitation: true });
    expect(await offered("plugin-child")).not.toHaveProperty("allowExternalImageLimitation");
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

  it.each([
    { route: "windows-mxc", answers: false, code: true, late: false },
    { route: "windows-mxc", answers: false, code: true, late: true },
    { route: "windows-mxc", answers: true, code: false, late: true },
    { route: "unconfined", answers: false, code: false, late: true },
  ] as const)("says that a server ended while isolated only before its first answer (%o)", async ({ route, answers, code, late }) => {
    const tail = "up-value; missing storage";
    const server = containedServer({
      ...(answers ? LEGACY_HANDSHAKE : {}),
      [answers ? "initialize" : "server/discover"]: () => {
        server.holder.process.stderr.write(`setup: ${"x".repeat(800)} token=made-`);
        if (!late) server.holder.process.stderr.end(tail);
        server.exit(1);
        return undefined;
      },
    });
    state.holderSpawn.mockResolvedValue({ ...server.holder, confinement: route });
    const mcp = client();
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ended = t("be_mcpClient.processExitedUnexpectedly");
    const drained = once(server.holder.process.stderr, "end");
    await expect(mcp.connect()).rejects.toThrow(ended);
    expect(mcp.getState().lastError?.includes("mcp-isolated-exit:")).toBe(code);
    const diagnostics = () => warnings.mock.calls.filter(([message]) => String(message).includes(" stderr:"));
    if (late) {
      expect(diagnostics()).toHaveLength(0);
      server.holder.process.stderr.end(tail);
    }
    await drained;
    expect(diagnostics()).toHaveLength(1);
    const text = diagnostics()[0]?.[1];
    expect(text).toContain("missing storage");
    expect(text).not.toMatch(/made-|up-value/);
  });

  it.each([
    [new MxcCapabilityUnavailableError("probe failed"), true],
    [new MxcHolderStartRefusedError("request-rejected", "bad row"), true],
    [new MxcWritableDenyAncestorError("C:\\work\\private", "C:\\work"), true],
    [new MxcImagePathUnverifiedError(), false],
    [new MxcProcessContractError("transport lost"), false],
    [new MxcBootstrapRefusedError(193), false],
    [new MxcInstallAclWeakError(), false],
    [new Error("spawn failed"), false],
  ])("marks isolation's own refusal and keeps its cause (%s)", async (refusal, marked) => {
    state.holderSpawn.mockRejectedValue(refusal);
    const mcp = client();
    const failure: unknown = await mcp.connect().catch((error: unknown) => error);
    expect(failure).toBe(refusal);
    expect(mcp.getState().lastError).toBe(marked ? `mcp-isolation-refused: ${refusal.message}` : refusal.message);
  });

  it.each([
    [new MxcSharedNameError("Shared", "D:\\data\\.vscode", "D:\\data"), { name: ".vscode", folder: "D:\\data" }],
    [new MxcWritableDenyAncestorError("D:\\data\\.git\\hooks", "D:\\data"), { name: ".git", folder: "D:\\data" }],
    // The person allowed this folder, so the name in it stays theirs to keep.
    [new MxcWritableDenyAncestorError("D:\\work\\.git\\hooks", "D:\\work"), undefined],
  ])("names what is in the way only in the package's data folder (%s)", (refusal, named) => {
    expect(findNameInTheWay(refusal, [undefined, "D:\\data"])).toEqual(named);
    const text = mcpStartFailureText(refusal, ["D:\\data"]);
    expect(parseMcpNameInTheWay(text)).toEqual(named);
    if (named === undefined) expect(text).toBe(`mcp-isolation-refused: ${refusal.message}`);
  });

  it("adds the isolation note after an unchanged access error, only while the server is isolated", async () => {
    let text = "";
    const server = containedServer({ ...LEGACY_HANDSHAKE,
      "tools/call": () => ({ result: { isError: true, content: [{ type: "text", text }] } }) });
    state.holderSpawn.mockResolvedValue(server.holder);
    const registry = new ToolRegistry();
    const mcp = client({}, undefined, undefined, undefined, registry);
    await mcp.connect();
    const tool = registry.listAll().find(entry => entry.mcpServerId === "fs");
    if (tool === undefined) throw new Error("The server registered no tool");
    const run = async (value: string) => {
      text = value;
      return (await tool.execute({}, undefined as never)).output;
    };
    const note = t("be_mcpClient.isolatedAccessError");
    for (const error of ["EPERM: operation not permitted, open 'C:\\work\\a.txt'", "EACCES", "Access is denied.", "[Errno 13] Permission denied"]) {
      expect(await run(error)).toBe(`${error}\n\n${note}`);
    }
    expect(await run("ENOENT: no such file")).toBe("ENOENT: no such file");
    __resetWrappedMcpServersForTest();
    expect(await run("EACCES")).toBe("EACCES");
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

  it("refuses even a confined retry after losing startup cleanup proof", async () => {
    const mcp = client({ id: "fs-startup-cleanup", command: "C:\\runtime\\fixture-server.exe" });
    state.holderSpawn.mockImplementationOnce(async (spec: { windowsAttempt: WindowsExtensionAttempt }) => {
      spec.windowsAttempt.commitCreate({
        route: "mxc", create: () => {}, bindExit: async () => "unconfirmed",
      });
      throw new MxcProcessCleanupError("Startup cleanup unverified");
    });
    await expect(mcp.connect()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(mcp.connect()).rejects.toThrow("mcp-stop-unverified");
    expect(state.holderSpawn).toHaveBeenCalledOnce();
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
  it.each(["win32", "darwin", "linux"] as const)("lets an isolated package write its own data folder and no other on %s", async platform => {
    setProcessPlatform(platform);
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), "ave-mcp-data-"));
    vi.stubEnv("AVE_HOME", home);
    const own = join(home, "mcp-data", "fs");
    const neighbour = join(home, "mcp-data", "bob-server");
    mkdirSync(neighbour, { recursive: true });
    state.holderSpawn.mockResolvedValue(containedServer(LEGACY_HANDSHAKE).holder);
    const mcp = client({}, undefined, undefined, { ownerApprovedMcp: true, folders: { data: own } });
    try {
      await mcp.connect();
      const [input] = state.holderSpawn.mock.calls[0];
      expect(input).toMatchObject({ allowRead: [], ownedReadRoots: [], allowWrite: ["C:\\ave\\mcp\\fs\\sandbox", own] });
      expect(input.dataOnlyDirectory).toBe(platform === "win32" ? own : undefined);
      expect(existsSync(own)).toBe(true);
    } finally {
      await mcp.disconnect();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps a Windows package's own files read-only beside its writable data folder", async () => {
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), "ave-mcp-data-"));
    vi.stubEnv("AVE_HOME", home);
    const program = join(home, "mcp", "payload");
    const data = join(home, "mcp-data", "fs");
    mkdirSync(program, { recursive: true });
    state.holderSpawn.mockResolvedValue(containedServer(LEGACY_HANDSHAKE).holder);
    const mcp = client({ marketplacePayloadRoot: program }, undefined, { root: program, digest: "tree", assertCurrent: () => {} },
      { ownerApprovedMcp: true, folders: { data } });
    try {
      await mcp.connect();
      expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({
        allowRead: [program], ownedReadRoots: [program], allowWrite: ["C:\\ave\\mcp\\fs\\sandbox", data], dataOnlyDirectory: data,
      });
    } finally {
      await mcp.disconnect();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux"] as const)("lets an isolated package read its own program folder and write nothing there on %s", async platform => {
    setProcessPlatform(platform);
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), "ave-mcp-program-"));
    vi.stubEnv("AVE_HOME", home);
    const program = join(home, "mcp", "fs");
    const sandboxRoot = join(program, "sandbox");
    const data = join(home, "mcp-data", "fs");
    for (const path of [sandboxRoot, join(home, "mcp", "bob-server")]) mkdirSync(path, { recursive: true });
    state.holderSpawn.mockResolvedValue(containedServer(LEGACY_HANDSHAKE).holder);
    const mcp = client({ sandboxRoot }, undefined, undefined, { ownerApprovedMcp: true, folders: { data, program } });
    try {
      await mcp.connect();
      expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({
        allowRead: [program], ownedReadRoots: [program], allowWrite: [sandboxRoot, data],
      });
    } finally {
      await mcp.disconnect();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each((["darwin", "linux"] as const).flatMap(platform =>
    ["mcp-data/fs", "mcp-data", "mcp/fs", "mcp"].map(linked => [platform, linked] as const)))(
    "says why an isolated package does not start on %s when %s is a link", async (platform, linked) => {
      setProcessPlatform(platform);
      const home = mkdtempSync(join(realpathSync.native(tmpdir()), "ave-mcp-data-"));
      vi.stubEnv("AVE_HOME", home);
      const outside = join(home, "outside");
      mkdirSync(join(outside, "fs"), { recursive: true });
      for (const folder of ["mcp-data", "mcp"]) if (folder !== linked) mkdirSync(join(home, folder, ...(linked.startsWith(`${folder}/`) ? [] : ["fs"])), { recursive: true });
      symlinkSync(outside, join(home, linked), "junction");
      const mcp = client({}, undefined, undefined, { ownerApprovedMcp: true, folders: { data: join(home, "mcp-data", "fs"), program: join(home, "mcp", "fs") } });
      try {
        await expect(mcp.connect()).rejects.toThrow(/mcp-folder-linked: .*reached through a link/);
        expect(state.holderSpawn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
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

it.skipIf(process.arch !== "x64").each([
  { approved: true, args: ["mcp-server-git==2026.12.18"], adapt: true },
  { approved: true, args: ["mcp-server-git==1.2.3"], adapt: true, unverified: true },
  { approved: false, args: ["mcp-server-git==2026.12.18"], adapt: false },
  { approved: true, args: ["mcp-server-git"], adapt: false },
  { approved: true, args: ["mcp-server-git==1.2.3", "--extra"], adapt: false },
  { approved: true, args: ["unrelated==1.2.3"], adapt: false },
])("keeps the confined launcher scope and refuses fallback for $args (approved=$approved)", async ({ approved, args, adapt, unverified }) => {
  const substrate = windowsSubstrateFor({ windowsBuild: null, shellRequested: false, workerRequested: false, mcpRequested: true,
    mxc: { state: "checking" }, extensionMxc: { state: "available" } }, "proxy-only");
  setWindowsSandboxSubstrate(substrate, undefined, undefined, undefined, true);
  state.selected = false;
  state.holderSpawn.mockRejectedValueOnce(new Error("Native creation refused"));
  const mcp = client({ command: "uvx", args, sandboxEnabled: true }, undefined, undefined, { ownerApprovedMcp: approved });
  if (unverified) state.assertPythonEvidence.mockImplementationOnce(() => { throw new Error("Unverified runtime"); });
  await expect(mcp.connect()).rejects.toThrow(unverified ? "Unverified runtime" : "Native creation refused");
  expect(state.assertPythonEvidence).toHaveBeenCalledTimes(adapt ? 1 : 0);
  expect(state.startTrusted).not.toHaveBeenCalled();
  expect(state.jobHelperSpawn).not.toHaveBeenCalled();
  if (unverified) {
    expect(state.holderSpawn).not.toHaveBeenCalled();
    return;
  }
  expect(state.holderSpawn).toHaveBeenCalledTimes(1);
  const [input] = state.holderSpawn.mock.calls[0];
  expect(input).toMatchObject({ command: "C:\\ave\\uv.exe", requiresMcpHolder: true, allowRead: [], allowWrite: ["C:\\ave\\mcp\\fs\\sandbox"] });
  if (adapt) {
    const { MANAGED_PYTHON_VERSION, SELF_PIPE_SOURCE } = await import("../../permissions/managed-python-worker.js");
    expect(input.args).toEqual(["tool", "run", "--managed-python", "--python", MANAGED_PYTHON_VERSION,
      "--from", args[0], "python", "-I", "-S", "-B", "-c", expect.stringContaining(JSON.stringify(SELF_PIPE_SOURCE)), args[0], "mcp_server_git:main"]);
    expect(input.args[12]).not.toMatch(/[\0\r\n]/u);
  } else expect(input.args).toEqual(["tool", "run", ...args]);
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
