// The staging parent start-up establishes under the runtime root, as a synthetic path.
// Faked win32 on a POSIX host: no backend state to check here; a Windows host keeps its own.
const { hostPlatform, macHolderRoute } = vi.hoisted(() => ({ hostPlatform: process.platform, macHolderRoute: { forced: false } }));
// A case may put macOS on its holder route regardless of the product switch. Simulated Linux is Linux before its holder
// route, the one POSIX place a process entry still met the wrap these cases pin; with the route on it is refused
// (process-plugin-host-death, adversarial-escapes).
vi.mock("../../../shared/container-platform.js", async (original) => {
  const actual = await original<typeof import("../../../shared/container-platform.js")>();
  return { ...actual, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) =>
    (platform === "darwin" && macHolderRoute.forced) || (platform !== "linux" && actual.isContainerHolderRouteEnabled(platform)) };
});
vi.mock("../../../permissions/confinement-state-paths.js", async (original) => {
  const actual = await original<typeof import("../../../permissions/confinement-state-paths.js")>();
  return hostPlatform === "win32" ? actual : { ...actual, declaredConfinementStatePaths: () => [] };
});
vi.mock("../../../permissions/mxc-runtime-root.js", async (original) => {
  const { SYNTHETIC_MXC_STAGING_PARENT } = await import("../../../__tests__/support/mxc-staging-parent.js");
  return {
    ...await original<typeof import("../../../permissions/mxc-runtime-root.js")>(),
    mxcStagingParent: () => SYNTHETIC_MXC_STAGING_PARENT,
  };
});
vi.mock("../../../shared/windows-drive-locality.js", async (original) => ({
  ...await original<typeof import("../../../shared/windows-drive-locality.js")>(),
  queryDriveIdentity: vi.fn(() => ({ local: true as const })),
}));
vi.mock("../../../shared/windows-path-facts.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../../shared/windows-configuration-handles.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => {
  const fs = (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original());
  const nativePlatform = process.platform;
  return {
    ...fs,
    statSync: (path: unknown, ...args: unknown[]) => Reflect.apply(fs.statSync, fs, [
      path === "/usr/bin/env" && nativePlatform === "win32" && process.platform === "linux" ? process.execPath : path,
      ...args,
    ]),
  };
});

import { writePermissionSettingsFixture } from "../../../__tests__/support/permission-settings-fixture.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { aveHome, ensureAveHomePrivate } from "../../../shared/ave-home.js";
/** Exercise the real child runtime and factory; recorded spawn calls alone do not prove confinement. */
import { beforeAll, describe, expect, it, type TestContext, vi } from "vitest";
import { configureHostResources } from "../../../main/host-resources.js";

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

const spawnConfinedChild = vi.hoisted(() => vi.fn());
const spawnNativeChild = vi.hoisted(() => vi.fn());
vi.mock("../../../permissions/confined-child.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../permissions/confined-child.js")>()),
  spawnConfinedChild,
  spawnMxcConfinedChild: spawnNativeChild,
}));

/** Sandbox liveness is controlled here; shared-config registration is inert because spawns are recorded. */
const sandbox = vi.hoisted(() => ({ active: false, registeredSocketDirs: [] as string[] }));
const pierceNotices = vi.hoisted(() => vi.fn((pierces: readonly string[], owner?: string) => pierces.map((pierce) => `deny inside ${pierce} for ${owner}`)));
vi.mock("../../../permissions/asrt-sandbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../permissions/asrt-sandbox.js")>()),
  isAsrtSandboxActive: () => sandbox.active,
  isPluginWorkerConfinementActive: () => sandbox.active,
  registerWorkerUnixSocketDir: async (dir: string) => {
    sandbox.registeredSocketDirs.push(dir);
  },
  unregisterWorkerUnixSocketDir: async () => undefined,
  cleanupAsrtSandboxAfterCommand: async () => undefined,
  userDenyInsidePierceNotices: pierceNotices,
}));

/** Record grant order and holder loss without changing real access lists. */
const windowsGrant = vi.hoisted(() => ({
  calls: [] as Array<{ label: string; allowRead: readonly string[]; allowWrite: readonly string[] }>,
  events: [] as string[],
  lost: [] as Array<(reason: Error) => void>,
  own: undefined as ((release: () => void) => void) | undefined,
  alive: true,
  /** Labels whose turn applied a grant. */
  granted: [] as string[],
  /** Holds the queue on a turn ahead until it settles. */
  ahead: undefined as Promise<void> | undefined,
  /** Holds the turn pending after its grant was applied. */
  applying: undefined as Promise<void> | undefined,
  onRequest: undefined as (() => void) | undefined,
  blockingMs: 0,
}));
vi.mock("../../../permissions/windows-acl-grant-holder.js", async () => {
  const { createSerialQueue } = await vi.importActual<typeof import("../../../lib/with-file-lock.js")>("../../../lib/with-file-lock.js");
  const turns = createSerialQueue();
  return {
    // The fake holder uses host fixture directories, which may have POSIX spellings.
    assertWindowsPluginGrantRequests: () => undefined,
    holdWindowsFilesystemGrant: async (opts: {
      label: string; allowRead: readonly string[]; allowWrite: readonly string[]; assertStillValid?: () => void;
    }) => {
      windowsGrant.onRequest?.();
      windowsGrant.calls.push(opts);
      const own = windowsGrant.own;
      // FIFO turns as in the real grant queue: the check runs when the turn starts, before anything is applied.
      return turns(async () => {
        await windowsGrant.ahead;
        opts.assertStillValid?.();
        windowsGrant.granted.push(opts.label);
        if (windowsGrant.blockingMs > 0) blockMainThread(windowsGrant.blockingMs);
        windowsGrant.events.push("grant");
        const listeners: Array<(reason: Error) => void> = [];
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          for (const listener of listeners.splice(0)) {
            const index = windowsGrant.lost.indexOf(listener);
            if (index >= 0) windowsGrant.lost.splice(index, 1);
          }
          if (windowsGrant.events.at(-1) !== "release") windowsGrant.events.push("release");
        };
        own?.(release);
        await windowsGrant.applying;
        return {
          assertAlive: () => {
            if (!windowsGrant.alive) throw new Error("holder gone");
          },
          onLost: (listener: (reason: Error) => void) => {
            if (released) return;
            const registered = (reason: Error) => listener(reason);
            listeners.push(registered);
            windowsGrant.lost.push(registered);
          },
          release,
        };
      });
    },
  };
});

/** `on` forces a synthetic home for the Windows grant cases on every host. Otherwise the simulated-win32 factory keeps real profile creation on a native host and gives emulated Windows a host directory instead of cwd-relative profile paths. */
const fakeSandboxHome = vi.hoisted(() => ({ on: false, own: undefined as OwnResource | undefined }));
vi.mock("../../../permissions/sandbox-process-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/sandbox-process-home.js")>();
  const simulated = await (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedSandboxProcessHome(actual);
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  return {
    ...actual,
    createSandboxProcessHome: (...args: Parameters<typeof actual.createSandboxProcessHome>) => {
      if (!fakeSandboxHome.on) return simulated.createSandboxProcessHome(...args);
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "oop-fake-sandbox-home-"));
      const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
      fakeSandboxHome.own?.("sandbox home", cleanup);
      return { path: home, env: { HOME: home }, cleanup };
    },
  };
});

const transportWarnings = vi.hoisted(() => [] as unknown[][]);
const factoryDebug = vi.hoisted(() => [] as string[]);
const factoryWarnings = vi.hoisted(() => [] as string[]);
const sessionWarnings = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (name: string) => {
      const logger = actual.createLogger(name);
      if (name === "plugin-protocol-session") {
        return Object.assign(Object.create(logger) as typeof logger, {
          warn: (...args: unknown[]) => void sessionWarnings.push(args),
        });
      }
      if (name === "out-of-process-plugin" || name === "plugin-runtime") {
        return Object.assign(Object.create(logger) as typeof logger, {
          debug: (...args: unknown[]) => void factoryDebug.push(args.map(String).join(" ")),
          warn: (...args: unknown[]) => void factoryWarnings.push(args.map(String).join(" ")),
        });
      }
      if (name !== "plugin-child-transport") return logger;
      return Object.assign(Object.create(logger) as typeof logger, {
        warn: (...args: unknown[]) => void transportWarnings.push(args),
      });
    },
  };
});
import { EventEmitter } from "node:events";
import { Server, type Socket } from "node:net";
import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolvePluginSocketDir } from "../../plugin-storage-layout.js";
import type {
  PluginHostApi,
  PluginManifest,
  PluginRuntimeContext,
  RuntimePlugin,
} from "../../types.js";
import { servePluginChild } from "../plugin-child-main.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../../../permissions/windows-extension-lifecycle.js";
import { createOutOfProcessPluginFactory, PluginSandboxGrantError, pluginFactoryDeadlineMs, spawnConfinedPluginChild } from "../out-of-process-plugin.js";
import { TOOL_TIMEOUT_POLICY, windowsSrtPluginChildFactoryBudgetMs } from "../../../shared/tool-timeout-policy.js";
import { setAveHomePrivacyAtBoot, setAveHomeConfigurationRefusedAtBoot, _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import { approvedExtensionStart } from "../../../__tests__/support/approved-extension-start.js";
import { EXTENSION_START_CONSENT_REQUIRED_CODE, isExtensionStartConsentRequired, pluginChildStartKey, type ExtensionStartAuthority } from "../../../permissions/extension-start-consent.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import { planWindowsSandbox } from "../../../boot/steps/windows-sandbox-plan.js";
import { prepareMxcPluginChildLaunch } from "../mxc-plugin-child-launch.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { prepareSandboxTargetLaunch } from "../../../permissions/launcher-environment.js";
import { getManagedChildProcessCount, trackManagedChildProcess } from "../../../main/managed-child-processes.js";
import { createBoundHostApiDispatchTable } from "../bound-host-api-table.js";
import {
  acceptHostOverLoopback,
  CHILD_LOOPBACK_TRANSPORT_ARG,
  connectToAnnouncedChild,
  encodeChildEnv,
  parseChildLaunchArgs,
} from "../child-loopback-link.js";
import { pacePluginChildInput } from "../plugin-child-credit.js";
import { consumePluginChildInput } from "../../../__tests__/support/plugin-child-input.js";
import { openPluginProtocolSession } from "../plugin-protocol-session.js";
import { buildMethodMap } from "../../runtime/plugin-loader.js";
import { PluginChildTerminationUnverifiedError, type ChildLink } from "../plugin-child-transport.js";
import {
  FRAME_BYTES_MAX,
  HOSTAPI_PATH_CONTRACTS,
  IncompatibleHostProtocolError,
  type HostApiPath,
} from "../host-api-wire.js";
import { PLUGIN_INSTANCE_METHODS } from "../plugin-instance-wire.js";
import { StdioFrameDecoder } from "../../../mcp/stdio-framing.js";
import { buildSafeChildEnv } from "../../../tools/safe-env.js";
import { ProcessEntryUnconfinedError } from "../../process-entry.js";
import { isContainerHolderRouteEnabled } from "../../../shared/container-platform.js";
import { pluginChildEntryPath } from "../../../__tests__/support/plugin-child-entry.js";
import { admittedMxcChild, nativePluginLaunch } from "../../../__tests__/support/mxc-plugin-launch.js";
import { MxcNativeEntryRequiredError, MxcProcessCleanupError } from "../../../permissions/mxc-extension-errors.js";
import { queryDriveIdentity } from "../../../shared/windows-drive-locality.js";
import { holdWindowsFilesystemGrant } from "../../../permissions/windows-acl-grant-holder.js";
import { PluginRuntime, createNoopHostApiForTests } from "../../runtime.js";
import { runPluginFactoryWithTimeout } from "../../runtime/index.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { blockMainThread } from "../../../__tests__/support/block-main-thread.js";

const PLUGIN_ID = "sampleassistant";
const EMPTY_SCHEMA = { type: "object", properties: {} } as const;

const MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: "Sample Assistant",
  version: "0.10.14",
  entry: "dist/hostPlugin.js",
  requires: { hostProtocol: "5" },
  description: "the pilot plugin, served out of process",
  tools: [
    { name: "pilot_echo", description: "echo a payload back", inputSchema: EMPTY_SCHEMA },
    {
      name: "pilot_reach_host",
      description: "call the host and return what it said",
      inputSchema: EMPTY_SCHEMA,
    },
    { name: "pilot_throw", description: "throw from the handler", inputSchema: EMPTY_SCHEMA },
    {
      name: "pilot_undeclared_handler",
      description: "declared, never implemented",
      inputSchema: EMPTY_SCHEMA,
    },
  ],
};

const RESOURCE_CLOSE_TIMEOUT_MS = 5_000;
const CHILD_EXIT_TIMEOUT_MS = 5_000;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

async function withRealTimeout<T>(result: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = realSetTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}

type OwnResource = (name: string, close: () => unknown) => () => Promise<void>;

function testResources(onTestFinished: TestContext["onTestFinished"]): OwnResource {
  const disposers: Array<() => Promise<void>> = [];
  let closed = false;
  let lateDrainScheduled = false;
  const drain = async () => {
    const errors: unknown[] = [];
    for (let dispose = disposers.pop(); dispose; dispose = disposers.pop()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    closed = true;
    lateDrainScheduled = false;
    if (errors.length > 0) throw new AggregateError(errors, "Test resource cleanup failed");
  };
  onTestFinished(drain);
  return (name, close) => {
    let closing: Promise<void> | undefined;
    const run = async () => {
      try {
        await withRealTimeout(Promise.resolve().then(close), RESOURCE_CLOSE_TIMEOUT_MS, "close timed out");
      } catch (error) {
        throw new Error(`Could not clean up ${name}`, { cause: error });
      }
    };
    const dispose = () => (closing ??= run());
    disposers.push(dispose);
    if (closed && !lateDrainScheduled) {
      lateDrainScheduled = true;
      // Preserve reverse registration order for a resource and its event listeners.
      queueMicrotask(() => { void drain().catch((error: unknown) => console.error(error)); });
    }
    return dispose;
  };
}

function ownDirectory(own: OwnResource, dir: string): void {
  own("temporary directory", () => rmSync(dir, { recursive: true, force: true }));
}

function ownStream(own: OwnResource, stream: Socket | PassThrough): void {
  if (stream instanceof PassThrough) own("pipe listeners", () => stream.removeAllListeners());
  const { promise, resolve } = deferred<void>();
  const wasClosed = stream.closed;
  own("stream close listener", () => stream.off("close", resolve));
  own("stream", async () => {
    if (wasClosed) return;
    stream.destroy();
    await promise;
  });
  stream.on("close", resolve);
}

function ownChildProcess(own: OwnResource, child: ChildProcess): Promise<string> {
  const { promise: closed, resolve: recordClose } = deferred<void>();
  const { promise: exited, resolve: recordExit } = deferred<string>();
  const errors: Error[] = [];
  const onExit = (code: number | null) => recordExit(`code=${String(code)}`);
  const onClose = () => recordClose();
  const onError = (error: Error) => errors.push(error);
  own("child exit listener", () => child.off("exit", onExit));
  own("child close listener", () => child.off("close", onClose));
  own("child error listener", () => child.off("error", onError));
  own("child process and stdio", async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    if (errors.length > 0) throw new AggregateError(errors, "Child process errors");
  });
  child.on("exit", onExit);
  child.on("close", onClose);
  child.on("error", onError);
  return exited;
}

/** Import a real on-disk plugin module; replacing the loader would bypass the boundary under test. */
function writePluginModule(own?: OwnResource): { dir: string; entryPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "oop-plugin-"));
  if (own) ownDirectory(own, dir);
  const entryPath = join(dir, "plugin.mjs");
  try {
    writeFileSync(
      entryPath,
      `export const createPlugin = async (context) => {
  const seen = [];
  context.hostApi.config.onChange("ping", (data) => seen.push(data));
  return {
    handlers: {
      pilot_echo: async (payload) => ({
        payload: payload ?? null,
        payloadWasAbsent: payload === undefined,
        pluginDataDir: context.pluginDataDir,
        configuredDomains: context.hostApi.config.get("domains") ?? null,
      }),
      pilot_reach_host: async () => await context.hostApi.callLlm("say hello"),
      pilot_throw: async () => { throw new Error("the handler exploded"); },
    },
    start: async () => undefined,
    stop: async () => undefined,
  };
};
`,
      "utf-8",
    );
  } catch (error) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Could not write or remove the plugin module fixture");
    }
    throw error;
  }
  return { dir, entryPath };
}

function fakeHostApi(): PluginHostApi & {
  logged: Array<[string, string]>;
  setHostConfig: (key: string, value: unknown) => void;
} {
  const logged: Array<[string, string]> = [];
  // The fixture bus must notify wildcard snapshot watchers as the real change bus does.
  const configValues = new Map<string, unknown>([["domains", ["portal.example.com"]]]);
  const configListeners = new Map<string, Set<(value: unknown) => void>>();
  const hostApi = {
    logged,
    storage: {
      resolve: (...segments: string[]) => segments.join("/"),
      read: vi.fn(),
      readText: vi.fn(),
      readJson: vi.fn(),
      list: vi.fn(),
      exists: vi.fn(),
      write: vi.fn(),
      writeJson: vi.fn(),
      rm: vi.fn(),
      mkdir: vi.fn(),
      writeEncrypted: vi.fn(),
      readEncrypted: vi.fn(),
    },
    config: {
      get: vi.fn((key: string) => configValues.get(key)),
      set: vi.fn(async () => undefined),
      onChange: vi.fn((key: string, callback: (value: unknown) => void) => {
        let set = configListeners.get(key);
        if (!set) {
          set = new Set();
          configListeners.set(key, set);
        }
        set.add(callback);
        return () => set?.delete(callback);
      }),
    },
    setHostConfig: (key: string, value: unknown) => {
      if (value === undefined) configValues.delete(key);
      else configValues.set(key, value);
      for (const listener of configListeners.get("*") ?? []) listener(value);
    },
    getSecret: vi.fn(),
    hasRoutineBySource: vi.fn(async () => false),
    probePrivateHost: vi.fn(),
    resolveApiKey: vi.fn(),
    callLlm: vi.fn(async () => "the host answered"),
    hostFetch: vi.fn(),
    spawnWorker: vi.fn(),
    openExternalUrl: vi.fn(),
    openAuthWindow: vi.fn(),
    openAuthPartitionViewer: vi.fn(),
    clearAuthPartition: vi.fn(),
    triggerConversation: vi.fn(async () => ({ accepted: true })),
  } as unknown as PluginHostApi & {
    logged: Array<[string, string]>;
    setHostConfig: (key: string, value: unknown) => void;
  };
  return hostApi;
}

function pairedChild(own?: OwnResource): {
  child: { link: ChildLink };
  kill: (reason: string) => void;
  sendAsChild: (frame: Record<string, unknown>) => void;
} {
  const hostToChild = new PassThrough();
  if (own) ownStream(own, hostToChild);
  const childToHost = new PassThrough();
  if (own) ownStream(own, childToHost);
  const service = servePluginChild(hostToChild, childToHost);
  const goneHandlers: Array<(reason: string) => void> = [];
  const link: ChildLink = {
    input: childToHost,
    output: hostToChild,
    terminate: () => service.hostGone(),
    onGone: (handler) => goneHandlers.push(handler),
    onFault: () => undefined,
  };
  function kill(reason: string): void {
    service.hostGone();
    for (const handler of goneHandlers.splice(0)) handler(reason);
  }
  own?.("paired child service", () => kill("test finished"));
  return {
    child: { link },
    kill,
    sendAsChild: (frame) => { childToHost.write(`${JSON.stringify(frame)}\n`); },
  };
}

function hostContext(
  hostApi: PluginHostApi,
  overrides: Partial<PluginRuntimeContext> = {},
): PluginRuntimeContext {
  return {
    pluginId: PLUGIN_ID,
    pluginRoot: "/plugins/sampleassistant",
    hostRoot: "/app",
    pluginDataDir: "/plugins/sampleassistant/data",
    pluginSocketDir: "/plugins/sampleassistant/sockets",
    userHome: "/Users/example",
    aveHome: "/Users/example/.ave",
    config: { domains: ["portal.example.com"] },
    hostApi,
    ...overrides,
  };
}

/** Derive the envelope through the production factory. */
const CONFINEMENT = {
  read: ["/plugins/sampleassistant", "/plugins/sampleassistant/data"],
  write: ["/plugins/sampleassistant/data"],
};

/** Open the real session bound to this context and envelope after child creation. */
function sessionFactory(spec: {
  readonly manifest: PluginManifest;
  readonly entryPath: string;
  readonly link: ChildLink;
  readonly auditLog?: (level: "info" | "warn" | "error", message: string, data?: unknown) => void;
}): (context: PluginRuntimeContext) => Promise<RuntimePlugin> {
  return async (context) => {
    const session = await openPluginProtocolSession({
      pluginId: spec.manifest.id,
      manifest: spec.manifest,
      hostProtocolVersion: "5",
      link: spec.link,
      context,
      entryPath: spec.entryPath,
      table: createBoundHostApiDispatchTable(context.hostApi, CONFINEMENT),
      ...(spec.auditLog ? { auditLog: spec.auditLog } : {}),
      onClosed: async () => undefined,
    });
    return session.instance;
  };
}

describe("the dispatch table, assembled from the four group factories", () => {
  it("binds every member the contract says the host answers", () => {
    const table = createBoundHostApiDispatchTable(fakeHostApi(), CONFINEMENT);
    const unbound = (Object.keys(table) as HostApiPath[]).filter(
      (path) => table[path].status === "unimplemented",
    );
    expect(unbound).toEqual([]);
  });

  it("leaves the child-local members refusing, rather than servicing them", () => {
    const table = createBoundHostApiDispatchTable(fakeHostApi(), CONFINEMENT);
    const childLocal = (Object.keys(HOSTAPI_PATH_CONTRACTS) as HostApiPath[]).filter(
      (path) => HOSTAPI_PATH_CONTRACTS[path].result === "child-local",
    );
    expect(childLocal.length).toBeGreaterThan(0);
    for (const path of childLocal) {
      expect(table[path].status, path).toBe("child-local");
    }
  });
});

describe("the pilot, out of process", () => {
  it("records bounded dispatcher refusals through the runtime audit sink", async () => {
    const { dir, entryPath } = writePluginModule();
    const auditLog = vi.fn();
    const paired = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: paired.child.link,
        auditLog,
      });
      const instance = await factory(hostContext(fakeHostApi()));
      for (let index = 0; index < 220; index += 1) {
        paired.sendAsChild({
          jsonrpc: "2.0", id: `flood-${index}`,
          method: "ai.agent-connector.ave/host/hasRoutineBySource", params: { source: "nightly" },
        });
      }
      for (let turn = 0; turn < 10 && auditLog.mock.calls.length === 0; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(auditLog).toHaveBeenCalledWith("warn", "plugin_rate_limited", expect.objectContaining({
        pluginId: PLUGIN_ID,
        method: "hasRoutineBySource",
        code: "rate-limited",
        count: 1,
        summary: false,
      }));
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invokes a declared tool end to end and returns the plugin's own value", async () => {
    const { dir, entryPath } = writePluginModule();
    const hostApi = fakeHostApi();
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));

      // Only declared tools with actual runtime handlers may be published.
      expect(Object.keys(instance.handlers).sort()).toEqual([
        "pilot_echo",
        "pilot_reach_host",
        "pilot_throw",
      ]);

      const echoed = await instance.handlers.pilot_echo!({ text: "hi" });
      // Preserve structured raw results rather than replace them with JSON text.
      expect(echoed).toEqual({
        payload: { text: "hi" },
        payloadWasAbsent: false,
        pluginDataDir: "/plugins/sampleassistant/data",
        configuredDomains: ["portal.example.com"],
      });
      // Preserve absent payloads; empty objects can trigger different plugin behavior.
      const bare = (await instance.handlers.pilot_echo!()) as { payloadWasAbsent: boolean };
      expect(bare.payloadWasAbsent).toBe(true);

      await expect(instance.handlers.pilot_echo!("not-an-object")).rejects.toThrow(
        /payload must be an object or absent/,
      );
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries a hostApi call from the child to the bound incarnation and back", async () => {
    const { dir, entryPath } = writePluginModule();
    const hostApi = fakeHostApi();
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      await expect(instance.handlers.pilot_reach_host!()).resolves.toBe(
        "the host answered",
      );
      // Bind the exact wrapped context.hostApi so effects, permission gates and cancellation stay attached.
      expect(hostApi.callLlm).toHaveBeenCalledWith("say hello", {
        signal: expect.any(AbortSignal),
      });
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs start() and stop() in the child and lets the plugin's effects reach the host", async () => {
    const { dir, entryPath } = writePluginModule();
    const hostApi = fakeHostApi();
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      await instance.start?.();
      await instance.stop?.();
      expect(hostApi.logged).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not expose a hook the plugin does not implement, but always exposes stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oop-plugin-bare-"));
    const entryPath = join(dir, "plugin.mjs");
    writeFileSync(
      entryPath,
      "export const createPlugin = async () => ({ handlers: {} });\n",
      "utf-8",
    );
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(fakeHostApi()));
      expect(instance.start).toBeUndefined();
      expect(instance.onPublished).toBeUndefined();
      expect(instance.readUiResource).toBeUndefined();
      // Host stop must exist even when the plugin exposes no stop hook.
      expect(typeof instance.stop).toBe("function");
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces a throwing handler as a rejection carrying the plugin's message", async () => {
    const { dir, entryPath } = writePluginModule();
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(fakeHostApi()));
      await expect(instance.handlers.pilot_throw!()).rejects.toThrow(
        "the handler exploded",
      );
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a child that dies is a failed plugin, never a hung host", () => {
  it("rejects a call in flight when the child goes away", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oop-plugin-hang-"));
    const entryPath = join(dir, "plugin.mjs");
    writeFileSync(
      entryPath,
      `export const createPlugin = async () => ({
  handlers: { pilot_echo: () => new Promise(() => {}) },
});
`,
      "utf-8",
    );
    const { child, kill } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(fakeHostApi()));
      const inFlight = instance.handlers.pilot_echo!({});
      kill("child crashed");
      await expect(inFlight).rejects.toThrow(/child crashed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails the factory when the child cannot construct the plugin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oop-plugin-noexport-"));
    const entryPath = join(dir, "plugin.mjs");
    writeFileSync(entryPath, "export const notAFactory = 1;\n", "utf-8");
    const { child } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      await expect(factory(hostContext(fakeHostApi()))).rejects.toThrow(
        /exports no plugin factory/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails the factory when the child dies before it answers construct", async () => {
    const { child, kill } = pairedChild();
    // An exec failure can end the child immediately after construct is written.
    const output = new PassThrough();
    output.once("data", () => kill("child exited during startup"));
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: { ...child.link, output },
    });
    await expect(factory(hostContext(fakeHostApi()))).rejects.toThrow(
      /child exited during startup/,
    );
  });

  it("releases the host-side subscriptions the dead child opened", async () => {
    const { dir, entryPath } = writePluginModule();
    const hostApi = fakeHostApi();
    const unsubscribe = vi.fn();
    vi.mocked(hostApi.config.onChange).mockImplementation(
      (key: string) => key === "ping" ? unsubscribe : () => {},
    );
    const { child, kill } = pairedChild();
    try {
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      // Wait for factory-time subscriptions because their synchronous contract cannot await the round trip.
      await instance.handlers.pilot_echo!({});
      expect(hostApi.config.onChange).toHaveBeenCalledWith("ping", expect.any(Function));
      expect(unsubscribe).not.toHaveBeenCalled();

      kill("child crashed");
      // Child exit must release host subscriptions without waiting for a child release.
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the host keeps the child's config snapshot current", () => {
  it("re-pushes after a change, so config.get stops answering with the construction value", async () => {
    // Repush config even when the plugin never registers a change listener.
    const { dir, entryPath } = writePluginModule();
    try {
      const hostApi = fakeHostApi();
      const { child } = pairedChild();
      const factory = sessionFactory({
        manifest: {
          ...MANIFEST,
          configSchema: { type: "object", properties: { domains: { type: "array" } } },
        } as PluginManifest,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      const before = (await instance.handlers.pilot_echo!()) as {
        configuredDomains: unknown;
      };
      expect(before.configuredDomains).toEqual(["portal.example.com"]);

      hostApi.setHostConfig("domains", ["ave.agent-connector.ai"]);

      const after = (await instance.handlers.pilot_echo!()) as {
        configuredDomains: unknown;
      };
      expect(after.configuredDomains).toEqual(["ave.agent-connector.ai"]);
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops watching when the incarnation ends", async () => {
    // The host-owned snapshot watcher must die with the incarnation.
    const { dir, entryPath } = writePluginModule();
    try {
      const hostApi = fakeHostApi();
      const { child } = pairedChild();
      const factory = sessionFactory({
        manifest: MANIFEST,
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      expect(hostApi.config.onChange).toHaveBeenCalledWith("*", expect.any(Function));
      await instance.stop?.();
      expect(() => hostApi.setHostConfig("domains", ["after-stop"])).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a message too large to frame fails its call, not the channel", () => {
  // Oversized plain JSON must fail locally without destroying unrelated pending calls.
  const MiB = 1024 * 1024;
  const TOOLS = ["big_result", "read_big_file", "write_big_json", "echo", "events_seen"];
  const MODULE = `export const createPlugin = async (context) => {
  const refusal = (error) => ({ name: error.name, code: error.code ?? null });
  const seen = [];
  context.hostApi.config.onChange("board", (data) => seen.push(data));
  return {
    handlers: {
      events_seen: async () => ({ seen }),
      // Crosses twice — text content and raw result — so about 46 MB.
      big_result: async () => "x".repeat(23 * ${MiB}),
      read_big_file: async () => {
        try {
          return { length: (await context.hostApi.storage.readText("big.txt")).length };
        } catch (error) {
          return refusal(error);
        }
      },
      write_big_json: async () => {
        try {
          await context.hostApi.storage.writeJson("big.json", { blob: "x".repeat(46 * ${MiB}) });
          return { written: true };
        } catch (error) {
          return refusal(error);
        }
      },
      echo: async (payload) => ({ echoed: payload ?? null }),
    },
  };
};
`;

  async function construct(hostApi: PluginHostApi) {
    const dir = mkdtempSync(join(tmpdir(), "oop-plugin-oversize-"));
    const entryPath = join(dir, "plugin.mjs");
    writeFileSync(entryPath, MODULE, "utf-8");
    const { child } = pairedChild();
    const terminate = vi.fn(child.link.terminate);
    const factory = sessionFactory({
      manifest: {
        ...MANIFEST,
        tools: TOOLS.map((name) => ({ name, description: name, inputSchema: EMPTY_SCHEMA })),
      },
      entryPath,
      link: { ...child.link, terminate },
    });
    const instance = await factory(hostContext(hostApi));
    return { dir, instance, terminate };
  }

  it("drops a host notification too large to frame, names it in the host log, and delivers the next", async () => {
    const hostApi = fakeHostApi();
    const { dir, instance, terminate } = await construct(hostApi);
    try {
      await vi.waitFor(() => expect(hostApi.config.onChange).toHaveBeenCalledWith("board", expect.any(Function)));
      const deliver = vi.mocked(hostApi.config.onChange).mock.calls.find(([type]) => type === "board")![1];
      transportWarnings.length = 0;
      // Host bus listeners must not throw into the event emitter.
      expect(() => deliver({ blob: "x".repeat(46 * MiB) })).not.toThrow();
      deliver({ small: true });
      await vi.waitFor(async () =>
        expect(await instance.handlers.events_seen!()).toEqual({ seen: [{ small: true }] }));
      expect(transportWarnings).toHaveLength(1);
      expect(transportWarnings[0]![0]).toMatchObject({
        pluginId: PLUGIN_ID,
        method: "notifications/ai.agent-connector.ave/subscription",
        subscriptionId: expect.any(String),
        byteLength: expect.any(Number),
        limit: FRAME_BYTES_MAX,
      });
      expect(terminate).not.toHaveBeenCalled();
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });



  it("refuses a tool result too large to frame, and the plugin keeps serving", async () => {
    const { dir, instance, terminate } = await construct(fakeHostApi());
    try {
      await expect(instance.handlers.big_result!()).rejects.toMatchObject({
        boundaryCode: "payload-too-large",
      });
      await expect(instance.handlers.echo!({ still: "alive" })).resolves.toEqual({
        echoed: { still: "alive" },
      });
      expect(terminate).not.toHaveBeenCalled();
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a host reply too large to frame to the plugin that asked, and the plugin keeps serving", async () => {
    const hostApi = fakeHostApi();
    vi.mocked(hostApi.storage.readText).mockResolvedValue("x".repeat(46 * MiB));
    const { dir, instance, terminate } = await construct(hostApi);
    try {
      await expect(instance.handlers.read_big_file!()).resolves.toEqual({
        name: "HostApiBoundaryError",
        code: "payload-too-large",
      });
      await expect(instance.handlers.echo!()).resolves.toEqual({ echoed: null });
      expect(terminate).not.toHaveBeenCalled();
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a plugin's request too large to frame before it is written", async () => {
    const hostApi = fakeHostApi();
    const { dir, instance, terminate } = await construct(hostApi);
    try {
      await expect(instance.handlers.write_big_json!()).resolves.toEqual({
        name: "HostApiBoundaryError",
        code: "payload-too-large",
      });
      expect(hostApi.storage.writeJson).not.toHaveBeenCalled();
      await expect(instance.handlers.echo!()).resolves.toEqual({ echoed: null });
      expect(terminate).not.toHaveBeenCalled();
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a host request too large to frame to the host caller", async () => {
    const { dir, instance, terminate } = await construct(fakeHostApi());
    try {
      await expect(instance.handlers.echo!({ blob: "x".repeat(46 * MiB) })).rejects.toMatchObject({
        name: "HostApiBoundaryError",
        code: "payload-too-large",
      });
      await expect(instance.handlers.echo!()).resolves.toEqual({ echoed: null });
      expect(terminate).not.toHaveBeenCalled();
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function writeModule(prefix: string, source: string, own?: OwnResource): { dir: string; entryPath: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (own) ownDirectory(own, dir);
  const entryPath = join(dir, "plugin.mjs");
  writeFileSync(entryPath, source, "utf-8");
  return { dir, entryPath };
}

function hostFrames(link: ChildLink, own?: OwnResource): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  const decoder = new StdioFrameDecoder(FRAME_BYTES_MAX);
  const onData = (chunk: Buffer) => frames.push(...decoder.push(chunk));
  own?.("frame listener", () => link.output.off("data", onData));
  link.output.on("data", onData);
  return frames;
}

/** Answer only construct to model a plugin implementing the protocol itself. */
function scriptedChild(result: Record<string, unknown>): {
  child: { link: ChildLink };
  terminated: () => string | undefined;
} {
  const hostToChild = new PassThrough();
  const childToHost = new PassThrough();
  const decoder = new StdioFrameDecoder(FRAME_BYTES_MAX);
  hostToChild.on("data", (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.method === PLUGIN_INSTANCE_METHODS.construct) {
        childToHost.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
      }
    }
  });
  let terminated: string | undefined;
  return {
    child: {
      link: {
        input: childToHost,
        output: hostToChild,
        terminate: (reason) => {
          terminated = reason;
        },
        onGone: () => undefined,
        onFault: () => undefined,
      },
    },
    terminated: () => terminated,
  };
}

const CONSTRUCTED = {
  implementedToolNames: [],
  servesUiResources: false,
  lifecycleHooks: [],
} as const;

/** Use writable roots so skipping protocol validation would reach and record a spawn. */
function spawnableRoots(): { context: Partial<PluginRuntimeContext>; remove: () => void } {
  const root = mkdtempSync(join(tmpdir(), "oop-plugin-refusal-"));
  return {
    context: { pluginRoot: root, pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "data", "sockets") },
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The runtime's own envelope registration, so its checks see the factory deadline. */
class EnvelopeRuntime extends PluginRuntime {
  register(paths: Parameters<PluginRuntime["registerSandboxEnvelope"]>[1], pluginRoot: string, pluginDataDir: string) {
    return this.registerSandboxEnvelope(PLUGIN_ID, paths, pluginRoot, pluginDataDir);
  }
}

function envelopeRegistration(hostRoot: string): EnvelopeRuntime["register"] {
  const runtime = new EnvelopeRuntime({
    installReceiptCacheRoot: join(hostRoot, "receipts"),
    childEntryPath: pluginChildEntryPath(),
    hostRoot,
    manifestPaths: [],
    encryption: unavailableSecretEncryption,
    createHostApi: createNoopHostApiForTests,
  });
  return (paths, pluginRoot, pluginDataDir) => runtime.register(paths, pluginRoot, pluginDataDir);
}

const FACTORY_DEADLINE_MS = 1_000;

/** Run a construction under the runtime's factory deadline; `late` settles with the abandoned attempt itself. */
function underFactoryDeadline(construct: () => Promise<unknown>): { deadline: Promise<unknown>; late: () => Promise<unknown> } {
  let attempt: Promise<unknown> | undefined;
  const deadline = runPluginFactoryWithTimeout(() => (attempt = construct()), () => undefined, FACTORY_DEADLINE_MS)
    .then(() => undefined, (error: unknown) => error);
  return { deadline, late: () => attempt!.then(() => undefined, (error: unknown) => error) };
}

/** Let real I/O progress while only setTimeout is faked. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; !condition(); turn += 1) {
    if (turn > 1_000) throw new Error("condition never held");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const FACTORY_TIMEOUT = { message: `plugin factory timeout (>${FACTORY_DEADLINE_MS}ms)` };
const DEADLINE_PASSED = { message: "plugin-factory-deadline-passed" };


describe("native factory failures with unverified termination", () => {
  const cleanups: Array<() => void> = [];
  function nativeSpec(registration: { assertCurrent(): void; dispose(): void; quarantine(reason: string): void; terminating(): void }) {
    const { dir, entryPath } = writePluginModule();
    const release = vi.fn();
    const prepare = vi.fn(async () => nativePluginLaunch({ release }));
    return { dir, release, spec: { manifest: MANIFEST, launch: { kind: "entry" as const, entryPath }, prepareMxcChild: prepare,
      registerSandboxEnvelope: () => registration } };
  }

  it("quarantines the registration when startup cleanup is unverified", async () => {
    const roots = spawnableRoots();
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const cleanup = new MxcProcessCleanupError("Startup cleanup unverified");
    spawnNativeChild.mockReset().mockRejectedValue(cleanup);
    try {
      const { spec, release, dir } = nativeSpec(registration);
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const failure = await Promise.resolve().then(() => createOutOfProcessPluginFactory(spec)(hostContext(fakeHostApi(), roots.context))).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
      expect((failure as Error).cause).toBe(cleanup);
      expect(registration.dispose).not.toHaveBeenCalled(); expect(registration.quarantine).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled(); expect(spawnNativeChild).toHaveBeenCalledOnce();
    } finally { roots.remove(); for (const cleanup of cleanups.splice(0)) cleanup(); }
  });

  it("keeps the grant failure and the cleanup failure when the post-spawn recheck teardown is unverified", async () => {
    const roots = spawnableRoots();
    const changed = new Error("sandbox-grant-outside-ceiling");
    // The pre-spawn recheck passes; the grant changes before the post-spawn recheck.
    const registration = { assertCurrent: vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw changed; }),
      dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const cleanup = new MxcProcessCleanupError("Termination unverified");
    const completion = new Promise<never>(() => {});
    spawnNativeChild.mockReset().mockResolvedValue(admittedMxcChild({ id: 42, stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), completion, dispose: vi.fn(async () => { throw cleanup; }) } as never));
    try {
      const { spec, release, dir } = nativeSpec(registration);
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const failure = await Promise.resolve().then(() => createOutOfProcessPluginFactory(spec)(hostContext(fakeHostApi(), roots.context))).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
      expect(((failure as Error).cause as AggregateError).errors).toEqual([changed, cleanup]);
      expect(registration.dispose).not.toHaveBeenCalled(); expect(registration.quarantine).toHaveBeenCalled();
      expect(registration.terminating).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    } finally { roots.remove(); for (const cleanup of cleanups.splice(0)) cleanup(); }
  });
});

describe("native floor pierces", () => {
  it("pierces the read floor only for the reviewed host directories the manifest declares", async () => {
    const roots = spawnableRoots();
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const { dir, entryPath } = writePluginModule();
    spawnNativeChild.mockReset().mockRejectedValue(new Error("stop at admission"));
    try {
      const pierces = async (sandbox?: PluginManifest["sandbox"]): Promise<unknown> => {
        const factory = createOutOfProcessPluginFactory({ manifest: { ...MANIFEST, ...(sandbox ? { sandbox } : {}) }, launch: { kind: "entry", entryPath },
          prepareMxcChild: async () => nativePluginLaunch(), registerSandboxEnvelope: () => registration });
        await Promise.resolve().then(() => factory(hostContext(fakeHostApi(), roots.context))).catch(() => undefined);
        const [admitted] = spawnNativeChild.mock.lastCall as [{ floorPierces: unknown }];
        return admitted.floorPierces;
      };
      await expect(pierces()).resolves.toEqual([]);
      await expect(pierces({ read: [{ kind: "hostDirectory", segments: ["runtime"], why: "Managed runtimes." }] })).resolves.toEqual([]);
      await expect(pierces({ read: [{ kind: "hostDirectory", segments: ["certs"], why: "Trust anchors." }] }))
        .resolves.toEqual([join(aveHome(), "certs")]);
      expect(spawnNativeChild).toHaveBeenCalledTimes(3);
    } finally { roots.remove(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("names a user deny inside a pierce against the plugin only once its child is wrapped", async () => {
    const roots = spawnableRoots();
    const { dir, entryPath } = writePluginModule();
    let spawned: { floorPierces?: readonly string[]; onWrapped?: () => void } | undefined;
    spawnConfinedChild.mockReset().mockImplementationOnce(async (spec: typeof spawned) => {
      spawned = spec;
      throw new Error("fixture spawn reached");
    });
    pierceNotices.mockClear();
    factoryWarnings.length = 0;
    try {
      const factory = createOutOfProcessPluginFactory({ manifest: { ...MANIFEST, sandbox: { read: [{ kind: "hostDirectory", segments: ["certs"], why: "Trust anchors." }] } },
        launch: { kind: "entry", entryPath }, registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }) });
      await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toThrow("fixture spawn reached");
      const certs = join(aveHome(), "certs");
      expect(spawned?.floorPierces).toEqual([certs]);
      // An unwrapped spawn never reaches onWrapped, so nothing is withheld and nothing is named.
      expect(pierceNotices).not.toHaveBeenCalled();
      expect(factoryWarnings).toEqual([]);
      spawned?.onWrapped?.();
      expect(pierceNotices).toHaveBeenCalledExactlyOnceWith([certs], `plugin:${MANIFEST.id}`);
      expect(factoryWarnings).toEqual([`[${MANIFEST.id}] deny inside ${certs} for plugin:${MANIFEST.id}`]);
    } finally {
      spawnConfinedChild.mockReset();
      roots.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The runtime routes a factory to one route from the selection it reads then; a later change is refused, never run.
describe.skipIf(process.platform !== "win32")("container backend selection changed after routing", () => {
  it.each([undefined, "local/linked-entry"] as const)("uses the canonical entry child lifecycle key for principal %s", async principal => {
    const waiting = openWindowsExtensionAttempt(windowsExtensionKey("plugin-child", principal ?? MANIFEST.id, "entry"));
    waiting.enterHost();
    const roots = spawnableRoots();
    try {
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, ...(principal ? { principal } : {}),
        launch: { kind: "entry", entryPath: process.execPath } });
      await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toThrow("Trusted Windows extension start was refused");
    } finally {
      waiting.abandon();
      roots.remove();
    }
  });
  it("refuses the start in either direction, on no route", async () => {
    const roots = spawnableRoots();
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const { dir, entryPath } = writePluginModule();
    const select = (): void => setWindowsSandboxSubstrate(planWindowsSandbox({ shellRequested: false, workerRequested: true,
      mxc: { state: "available" }, extensionMxc: { state: "available" }, windowsBuild: null, srtWinReady: false }).substrate);
    const start = (factory: ReturnType<typeof createOutOfProcessPluginFactory>) =>
      Promise.resolve().then(() => factory(hostContext(fakeHostApi(), roots.context)));
    spawnNativeChild.mockReset();
    spawnConfinedChild.mockClear();
    try {
      select();
      const routedNative = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath },
        prepareMxcChild: prepareMxcPluginChildLaunch, registerSandboxEnvelope: () => registration });
      __resetWindowsSandboxSubstrateForTest();
      await expect(start(routedNative)).rejects.toThrow("the extension container backend is not selected");
      const routedLegacy = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath } });
      select();
      await expect(start(routedLegacy)).rejects.toBeInstanceOf(MxcNativeEntryRequiredError);
      expect(spawnNativeChild).not.toHaveBeenCalled();
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      __resetWindowsSandboxSubstrateForTest();
      roots.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a native setup the factory deadline abandoned", () => {
  it("refuses the native spawn once the deadline passed during admission, and releases the launch", async () => {
    const roots = spawnableRoots();
    const { dir, entryPath } = writePluginModule();
    const release = vi.fn();
    let admit = (): void => {};
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    const prepare = vi.fn(async () => {
      await admitted;
      return nativePluginLaunch({ release });
    });
    spawnNativeChild.mockReset();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath },
        prepareMxcChild: prepare, registerSandboxEnvelope: envelopeRegistration(roots.context.pluginRoot!) });
      const { deadline, late } = underFactoryDeadline(() => Promise.resolve(factory(hostContext(fakeHostApi(), roots.context))));
      await until(() => prepare.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(FACTORY_DEADLINE_MS + 1);
      expect(await deadline).toMatchObject(FACTORY_TIMEOUT);
      admit();
      expect(await late()).toMatchObject(DEADLINE_PASSED);
      expect(spawnNativeChild).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      admit();
      vi.useRealTimers();
      roots.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("construct negotiates the host protocol", () => {
  it.each([false, true])("keeps the native envelope and quarantines uncertain termination: %s", async (cleanupFailure) => {
    const roots = spawnableRoots();
    const { dir, entryPath } = writePluginModule();
    const input = new PassThrough(), output = new PassThrough(), stderr = new PassThrough();
    const service = servePluginChild(consumePluginChildInput(input, output), output);
    let finish!: (result: { exitCode: number; timedOut: boolean }) => void;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => { finish = resolve; });
    const dispose = vi.fn(async () => {
      service.hostGone();
      if (cleanupFailure) throw new MxcProcessCleanupError("Termination unverified");
      finish({ exitCode: 0, timedOut: false });
    });
    const release = vi.fn();
    const unregister = vi.fn();
    const quarantine = vi.fn();
    const prepare = vi.fn(async () => nativePluginLaunch({ release }));
    const withdraw = vi.fn();
    const marker = vi.fn((_confinement: string) => withdraw);
    spawnNativeChild.mockReset().mockResolvedValue(admittedMxcChild({ id: 42, stdin: input, stdout: output, stderr, completion, dispose } as never));
    spawnConfinedChild.mockClear();
    try {
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath },
        prepareMxcChild: prepare, onChildSpawned: marker,
        registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose: unregister, quarantine, terminating() {} }) });
      const instance = await factory(hostContext(fakeHostApi(), roots.context));
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ pluginId: PLUGIN_ID, command: process.execPath,
        cwd: roots.context.pluginRoot, envelope: expect.objectContaining({ write: expect.arrayContaining([roots.context.pluginDataDir]) }) }));
      expect(spawnNativeChild).toHaveBeenCalledOnce(); expect(spawnConfinedChild).not.toHaveBeenCalled();
      // Published once, after the handshake; withdrawn when termination begins.
      expect(marker.mock.calls).toEqual([["windows-mxc"]]); expect(withdraw).not.toHaveBeenCalled();
      await expect(instance.handlers.pilot_echo!({ text: "native" })).resolves.toMatchObject({ payload: { text: "native" } });
      if (cleanupFailure) {
        const failure = await Promise.resolve().then(() => instance.stop!()).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
        expect(String((failure as Error).cause)).toContain("Termination unverified");
        expect(release).not.toHaveBeenCalled(); expect(unregister).not.toHaveBeenCalled();
        expect(quarantine).toHaveBeenCalled();
      } else {
        await instance.stop?.();
        expect(release).toHaveBeenCalledOnce(); expect(unregister).toHaveBeenCalledOnce();
        expect(quarantine).not.toHaveBeenCalled();
      }
      expect(dispose).toHaveBeenCalledOnce();
      expect(withdraw).toHaveBeenCalledOnce();
    } finally { service.hostGone(); finish({ exitCode: 0, timedOut: false }); roots.remove(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("never publishes windows-mxc for a native child that began terminating before its handshake finished", async () => {
    const roots = spawnableRoots();
    const { dir, entryPath } = writePluginModule();
    const input = new PassThrough(), output = new PassThrough();
    const service = servePluginChild(consumePluginChildInput(input, output), output);
    // The supervisor already reported exit, so termination begins at attach; disposal stays pending, which keeps
    // the streams up and lets the handshake complete regardless.
    const dispose = vi.fn(() => new Promise<void>(() => {}));
    spawnNativeChild.mockReset().mockResolvedValue(admittedMxcChild({ id: 42, stdin: input, stdout: output, stderr: new PassThrough(),
      completion: Promise.resolve({ exitCode: 0, timedOut: false }), dispose } as never));
    const marker = vi.fn(() => () => {});
    const terminating = vi.fn();
    try {
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath },
        prepareMxcChild: async () => nativePluginLaunch(), onChildSpawned: marker,
        registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating }) });
      await factory(hostContext(fakeHostApi(), roots.context));
      expect(dispose).toHaveBeenCalledOnce(); expect(terminating).toHaveBeenCalledOnce();
      expect(marker).not.toHaveBeenCalled();
    } finally { service.hostGone(); roots.remove(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses a factory start under an unverified home until a person approves that one start", async () => {
    const roots = spawnableRoots();
    const originalPlatform = process.platform;
    spawnConfinedChild.mockReset();
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "none", home: roots.context.pluginRoot!, category: "read-back-failed", reason: "fixture" });
    let waiting: ExtensionStartAuthority | undefined;
    const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST,
      launch: { kind: "entry", entryPath: join(roots.context.pluginRoot!, "never-imported.mjs") },
      takeExtensionStart: () => { const taken = waiting; waiting = undefined; return taken; } });
    try {
      // The refusal names the start by what it would run: this manifest, this entry and these roots.
      type Refusal = { code?: string; start?: { key: string; identity: string } } | undefined;
      const refusalOf = (start: () => unknown): Promise<Refusal> => Promise.resolve().then(start).then(() => undefined, (error: unknown) => error as Refusal);
      const named = (refusal: Refusal): string => refusal?.start?.identity ?? "the refusal names no start";
      const refused = await refusalOf(() => factory(hostContext(fakeHostApi(), roots.context)));
      expect(refused).toMatchObject({ code: EXTENSION_START_CONSENT_REQUIRED_CODE, start: { key: pluginChildStartKey(MANIFEST.id), identity: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
      const identity = named(refused);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
      // A yes for the same plugin id under another version, another declared entry or another verified artifact does not start
      // this one, and is spent by trying.
      for (const other of [
        { manifest: { ...MANIFEST, version: `${MANIFEST.version}-next` } },
        { manifest: { ...MANIFEST, entry: "another-entry.mjs" } },
        { manifest: MANIFEST, integrity: { installSource: "marketplace", artifactSha256: "b".repeat(64) } },
      ]) {
        const changed = createOutOfProcessPluginFactory({ ...other, launch: { kind: "entry", entryPath: join(String(roots.context.pluginRoot), "never-imported.mjs") } });
        const shown = await refusalOf(() => changed(hostContext(fakeHostApi(), roots.context)));
        expect(shown).toMatchObject({ start: { identity: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
        expect(named(shown)).not.toBe(identity);
        waiting = await approvedExtensionStart(pluginChildStartKey(MANIFEST.id), named(shown));
        await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toThrow(EXTENSION_START_CONSENT_REQUIRED_CODE);
        expect(waiting).toBeUndefined();
      }
      // The same plugin's next activation runs from another generation directory: it is the same start to the person.
      const nextActivation = createOutOfProcessPluginFactory({ manifest: MANIFEST,
        launch: { kind: "entry", entryPath: join(String(roots.context.pluginRoot), "generations", "next", "never-imported.mjs") } });
      expect(named(await refusalOf(() => nextActivation(hostContext(fakeHostApi(), { ...roots.context, pluginRoot: join(String(roots.context.pluginRoot), "generations", "next") })))))
        .toBe(identity);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
      waiting = await approvedExtensionStart(pluginChildStartKey(MANIFEST.id), identity);
      spawnConfinedChild.mockRejectedValueOnce(new Error("fixture spawn reached"));
      await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toThrow("fixture spawn reached");
      expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
      expect(spawnConfinedChild.mock.calls.at(0)?.[0]).toMatchObject({ extensionStart: { key: pluginChildStartKey(MANIFEST.id), identity } });
      // The next start has no consent of its own.
      await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toThrow(EXTENSION_START_CONSENT_REQUIRED_CODE);
      expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
    } finally {
      _resetAveHomePrivacyForTest();
      __resetSandboxRequestedAtBootForTest();
      setProcessPlatform(originalPlatform);
      spawnConfinedChild.mockReset();
      roots.remove();
    }
  });

  it("refuses an undeclared protocol before spawning a child", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    try {
      const factory = createOutOfProcessPluginFactory({
        manifest: { ...MANIFEST, requires: undefined },
        launch: { kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") },
      });
      await expect(factory(hostContext(fakeHostApi(), roots.context))).rejects.toMatchObject({
        detail: { declared: null },
      });
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      roots.remove();
    }
  });

  it("refuses a declared version this host does not serve, before anything is spawned", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    try {
      const factory = createOutOfProcessPluginFactory({
        manifest: { ...MANIFEST, requires: { hostProtocol: "2" } },
        launch: { kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") },
      });
      const refused = factory(hostContext(fakeHostApi(), roots.context));
      await expect(refused).rejects.toBeInstanceOf(IncompatibleHostProtocolError);
      await expect(refused).rejects.toMatchObject({ detail: { declared: "2" } });
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      roots.remove();
    }
  });

  it("speaks the declared version, and advertises the members the bound table implements", async () => {
    const { dir, entryPath } = writePluginModule();
    const { child } = pairedChild();
    const sent = hostFrames(child.link);
    const hostApi = fakeHostApi();
    delete (hostApi as { hostFetch?: unknown }).hostFetch;
    try {
      const factory = sessionFactory({
        manifest: { ...MANIFEST, requires: { hostProtocol: "5" } },
        entryPath,
        link: child.link,
      });
      const instance = await factory(hostContext(hostApi));
      const construct = sent.find((frame) => frame.method === PLUGIN_INSTANCE_METHODS.construct);
      const { hostProtocol } = construct?.params as {
        hostProtocol: { version: string; capabilities: string[] };
      };
      expect(hostProtocol.version).toBe("5");
      // Advertise capabilities from the actual bound table.
      expect(hostProtocol.capabilities).toContain("ai.agent-connector.ave/host/callLlm");
      expect(hostProtocol.capabilities).not.toContain("ai.agent-connector.ave/host/hostFetch");
      // Child-local members are not wire capabilities.
      expect(hostProtocol.capabilities).not.toContain("ai.agent-connector.ave/host/config/get");
      expect(hostProtocol.capabilities).toEqual([...hostProtocol.capabilities].sort());
      await instance.stop?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a child that requires a method this host did not advertise, and ends it", async () => {
    const hostApi = fakeHostApi();
    delete (hostApi as { hostFetch?: unknown }).hostFetch;
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      pluginProtocol: { requires: ["ai.agent-connector.ave/host/callLlm", "ai.agent-connector.ave/host/hostFetch"] },
    });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    const refused = factory(hostContext(hostApi));
    await expect(refused).rejects.toBeInstanceOf(IncompatibleHostProtocolError);
    await expect(refused).rejects.toMatchObject({
      detail: { missingCapabilities: ["ai.agent-connector.ave/host/hostFetch"] },
    });
    expect(terminated()).toMatch(/startup failed/);
  });

  it("accepts the same requirement from a host that serves it", async () => {
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      pluginProtocol: { requires: ["ai.agent-connector.ave/host/hostFetch"] },
    });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    const instance = await factory(hostContext(fakeHostApi()));
    expect(terminated()).toBeUndefined();
    expect(typeof instance.stop).toBe("function");
  });

  it("fails a construct reply with no pluginProtocol, rather than reading it as requiring nothing", async () => {
    const { child, terminated } = scriptedChild({ ...CONSTRUCTED });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    await expect(factory(hostContext(fakeHostApi()))).rejects.toThrow(
      /construct answered no pluginProtocol\.requires list/,
    );
    expect(terminated()).toMatch(/startup failed/);
  });

  it("binds only declared tool names from a construct reply, never an inherited key", async () => {
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      implementedToolNames: ["pilot_echo", "pilot_unlisted", "__proto__"],
      pluginProtocol: { requires: [] },
    });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    const instance = await factory(hostContext(fakeHostApi()));
    expect(Object.getPrototypeOf(instance.handlers)).toBeNull();
    expect(Object.keys(instance.handlers)).toEqual(["pilot_echo"]);
    expect(terminated()).toBeUndefined();
  });

  it("keeps a declared __proto__ tool an own handler, and the method map binds it", async () => {
    const manifest: PluginManifest = {
      ...MANIFEST,
      tools: [...MANIFEST.tools, { name: "__proto__", description: "named like the prototype key", inputSchema: EMPTY_SCHEMA }],
    };
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      implementedToolNames: ["pilot_echo", "__proto__"],
      pluginProtocol: { requires: [] },
    });
    const factory = sessionFactory({
      manifest,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    const instance = await factory(hostContext(fakeHostApi()));
    expect(Object.getPrototypeOf(instance.handlers)).toBeNull();
    expect(Object.keys(instance.handlers)).toEqual(["pilot_echo", "__proto__"]);
    const missing: string[] = [];
    const methods = buildMethodMap(manifest, instance, (toolName) => void missing.push(toolName));
    expect([...methods.keys()]).toEqual(["pilot_echo", "__proto__"]);
    expect(missing).toEqual(MANIFEST.tools.map((tool) => tool.name).filter((name) => name !== "pilot_echo"));
    expect(terminated()).toBeUndefined();
  });

  it.each([
    ["a non-string entry", ["pilot_echo", 1]],
    ["a bare string", "pilot_echo"],
    ["no field", undefined],
  ])("fails a construct reply whose implementedToolNames is %s", async (_case, implementedToolNames) => {
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      implementedToolNames,
      pluginProtocol: { requires: [] },
    });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    await expect(factory(hostContext(fakeHostApi()))).rejects.toThrow(
      /construct answered no implementedToolNames list/,
    );
    expect(terminated()).toMatch(/startup failed/);
  });

  it.each([
    ["lifecycleHooks is a bare string", { lifecycleHooks: "start" }, /construct answered no lifecycleHooks list/],
    ["lifecycleHooks has a non-string entry", { lifecycleHooks: ["start", 1] }, /construct answered no lifecycleHooks list/],
    ["lifecycleHooks is missing", { lifecycleHooks: undefined }, /construct answered no lifecycleHooks list/],
    ["lifecycleHooks names an unknown hook", { lifecycleHooks: ["start", "restart"] }, /construct answered an unknown lifecycle hook/],
    ["lifecycleHooks names an inherited key", { lifecycleHooks: ["constructor"] }, /construct answered an unknown lifecycle hook/],
    ["servesUiResources is a string", { servesUiResources: "yes" }, /construct answered no servesUiResources flag/],
    ["servesUiResources is missing", { servesUiResources: undefined }, /construct answered no servesUiResources flag/],
  ])("fails a construct reply whose %s", async (_case, fields, refusal) => {
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      ...fields,
      pluginProtocol: { requires: [] },
    });
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    });
    await expect(factory(hostContext(fakeHostApi()))).rejects.toThrow(refusal);
    expect(terminated()).toMatch(/startup failed/);
  });

  it("binds every known lifecycle hook a construct reply names", async () => {
    const { child, terminated } = scriptedChild({
      ...CONSTRUCTED,
      lifecycleHooks: ["start", "onPublished", "stop"],
      pluginProtocol: { requires: [] },
    });
    const instance = await sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    })(hostContext(fakeHostApi()));
    expect([typeof instance.start, typeof instance.onPublished]).toEqual(["function", "function"]);
    expect(terminated()).toBeUndefined();
  });

  function constructNaming(implementedToolNames: readonly string[]): Promise<RuntimePlugin> {
    const { child } = scriptedChild({ ...CONSTRUCTED, implementedToolNames, pluginProtocol: { requires: [] } });
    return sessionFactory({
      manifest: MANIFEST,
      entryPath: join(tmpdir(), "never-imported.mjs"),
      link: child.link,
    })(hostContext(fakeHostApi()));
  }

  it("warns once when a construct reply names undeclared tools, and not for a declared subset", async () => {
    sessionWarnings.length = 0;
    await constructNaming(["pilot_echo"]);
    expect(sessionWarnings).toEqual([]);
    const instance = await constructNaming(["pilot_echo", "pilot_unlisted", "pilot_other"]);
    expect(Object.keys(instance.handlers)).toEqual(["pilot_echo"]);
    expect(sessionWarnings).toEqual([[
      { pluginId: PLUGIN_ID, undeclaredCount: 2, undeclared: ["pilot_unlisted", "pilot_other"] },
      expect.stringMatching(/undeclared tools/),
    ]]);
  });

  it("caps that warning at a count and the first five names, each clipped to 64 code points", async () => {
    const long = `pilot_${"x".repeat(200)}`;
    // Astral code points take two UTF-16 units each: 70 of them clip to 64, and exactly 64 stay whole.
    const astral = "\u{1F9EA}".repeat(70);
    const astralAtCap = "\u{1F9EA}".repeat(64);
    const extras = [long, astral, astralAtCap, ...Array.from({ length: 6 }, (_, index) => `pilot_extra_${index}`)];
    sessionWarnings.length = 0;
    await constructNaming(["pilot_echo", ...extras]);
    expect(sessionWarnings).toEqual([[
      {
        pluginId: PLUGIN_ID,
        undeclaredCount: 9,
        undeclared: [`${long.slice(0, 64)}…`, `${astralAtCap}…`, astralAtCap, "pilot_extra_0", "pilot_extra_1"],
      },
      expect.stringMatching(/undeclared tools/),
    ]]);
  });
});

/** Record both launch forms as received by spawn; live confinement is measured separately. */
describe("the factory's launch reaches the spawn as decided", () => {
  const PROCESS_MANIFEST: PluginManifest = {
    id: "process-kit",
    name: "Process Kit",
    version: "1.0.0",
    process: { command: "./bin/plugin", args: ["--x=1"], env: { SMOKE_VENDOR_DIR: "${PLUGIN_ROOT}/vendor" } },
    requires: { minAppVersion: "0.13.0", hostProtocol: "5" },
    description: "a process entry whose spawn is recorded",
    tools: [],
  };

  function processLaunch(root: string) {
    return {
      kind: "process" as const,
      command: join(root, "bin", "plugin"),
      args: ["--x=1"],
      env: {
        SMOKE_VENDOR_DIR: join(root, "vendor"),
        PLUGIN_ROOT: root,
        PLUGIN_DATA: join(root, "data"),
      },
    };
  }

  async function attempt(
    launch: Parameters<typeof createOutOfProcessPluginFactory>[0]["launch"],
    manifest: PluginManifest,
    roots: ReturnType<typeof spawnableRoots>,
  ): Promise<unknown> {
    const factory = createOutOfProcessPluginFactory({ manifest, launch });
    return Promise.resolve(factory(hostContext(fakeHostApi(), roots.context))).then(() => undefined, (error: unknown) => error);
  }

  it.each(["ordinary", "with=equals"])(
    "gives the spawn gate only the resolved program and ordinary args for path case %s",
    async (directory) => {
      const roots = spawnableRoots();
      const launch = processLaunch(join(roots.context.pluginRoot!, directory));
      const platform = process.platform;
      spawnConfinedChild.mockReset();
      const reachedGate = new Error("fixture spawn reached");
      spawnConfinedChild.mockRejectedValueOnce(reachedGate);
      sandbox.active = true;
      fakeSandboxHome.on = true;
      setProcessPlatform("linux");
      try {
        expect(await attempt(launch, PROCESS_MANIFEST, roots)).toBe(reachedGate);
        expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
        expect(spawnConfinedChild).toHaveBeenCalledWith(expect.objectContaining({
          command: launch.command,
          args: launch.args,
          baseEnv: buildSafeChildEnv(),
          extraEnv: expect.objectContaining({ ...launch.env, HOME: expect.any(String) }),
          requireWrap: true,
          requireProcessGroupReaper: true,
          grantMode: "allow-list",
          denyPluginsRoot: true,
          allowRead: expect.arrayContaining([roots.context.pluginRoot]),
        }));
      } finally {
        setProcessPlatform(platform);
        sandbox.active = false;
        fakeSandboxHome.on = false;
        spawnConfinedChild.mockReset();
        roots.remove();
      }
    },
  );

  it("refuses a process launch with the sandbox off before anything is spawned", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    try {
      const refused = await attempt(processLaunch(roots.context.pluginRoot!), PROCESS_MANIFEST, roots);
      expect(refused).toBeInstanceOf(ProcessEntryUnconfinedError);
      expect(refused).toMatchObject({ code: "process-entry-unconfined" });
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      roots.remove();
    }
  });

  it.each([
    ["a setup failure byte", true, "sandbox target environment setup failed"],
    ["no status byte", false, "child exited code=1 signal=null"],
  ])("reports an exit 1 with %s without the resolved value", async (_case, setupFailed, expected) => {
    const roots = spawnableRoots();
    const platform = process.platform;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const status = new PassThrough();
    const canary = "invalid-locale-fixture-canary";
    const launch = processLaunch(roots.context.pluginRoot!);
    const child = Object.assign(new EventEmitter(), {
      exitCode: 1, signalCode: null, stdin, stdout, stdio: [stdin, stdout, null, null, new PassThrough(), status],
    });
    prepareSandboxTargetLaunch("/bin/sh", [], {}).sendEnvironment(child as unknown as ChildProcess);
    // The exit is already recorded; the status byte arrives afterwards.
    setTimeout(() => status.end(setupFailed ? Buffer.from([1]) : undefined), 5);
    spawnConfinedChild.mockResolvedValueOnce({ child, confinement: "linux-bubblewrap" });
    sandbox.active = true;
    fakeSandboxHome.on = true;
    setProcessPlatform("linux");
    try {
      const spawned = await spawnConfinedPluginChild({
        pluginId: PROCESS_MANIFEST.id,
        socketDir: resolvePluginSocketDir(launch.env.PLUGIN_DATA),
        envelope: { read: [], write: [] },
        launch: { ...launch, env: { ...launch.env, LC_ALL: canary } },
      });
      const reason = await new Promise<string>(resolve => spawned.link.onGone(resolve));
      expect(reason).toBe(`[out-of-process-plugin] ${PROCESS_MANIFEST.id}: ${expected}`);
      expect(reason).not.toContain(canary);
    } finally {
      setProcessPlatform(platform);
      sandbox.active = false;
      fakeSandboxHome.on = false;
      spawnConfinedChild.mockReset();
      stdin.destroy();
      stdout.destroy();
      status.destroy();
      roots.remove();
    }
  });

  it("redacts resolved values only from the stderr of the launch that received them", async () => {
    const roots = spawnableRoots();
    const platform = process.platform;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const firstStderr = new PassThrough();
    const secondStderr = new PassThrough();
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const canary = "resolved-env-canary";
    const launch = processLaunch(roots.context.pluginRoot!);
    sandbox.active = true;
    fakeSandboxHome.on = true;
    setProcessPlatform("linux");
    try {
      for (const [stderr, env] of [
        [firstStderr, { ...launch.env, LC_ALL: canary }],
        [secondStderr, launch.env],
      ] as const) {
        const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null, stdin, stdout, stderr });
        spawnConfinedChild.mockResolvedValueOnce({ child, confinement: "linux-bubblewrap" });
        await spawnConfinedPluginChild({
          pluginId: PROCESS_MANIFEST.id,
          socketDir: resolvePluginSocketDir(launch.env.PLUGIN_DATA),
          envelope: { read: [], write: [] },
          launch: { ...launch, env },
        });
        stderr.end(`diagnostic ${canary}\n`);
      }
      const fields = { pluginId: PROCESS_MANIFEST.id };
      expect(info.mock.calls.filter(([, data]) => (data as { pluginId?: string } | undefined)?.pluginId === fields.pluginId)).toEqual([
        ["[plugin-stderr] diagnostic [REDACTED]", fields],
        [`[plugin-stderr] diagnostic ${canary}`, fields],
      ]);
    } finally {
      setProcessPlatform(platform);
      sandbox.active = false;
      fakeSandboxHome.on = false;
      spawnConfinedChild.mockReset();
      stdin.destroy();
      stdout.destroy();
      firstStderr.destroy();
      secondStderr.destroy();
      info.mockRestore();
      roots.remove();
    }
  });

  // macOS on its holder route refuses a process launch before spawning (next case); before it, the wrap's result is checked.
  it.runIf(process.platform === "linux" || (process.platform === "darwin" && !isContainerHolderRouteEnabled("darwin")))(
    "kills a process launch that comes back unconfined before exposing it to the session",
    async () => {
      const roots = spawnableRoots();
      const kill = vi.fn();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdin, stdout, stdio: [stdin, stdout], kill });
      sandbox.active = true;
      spawnConfinedChild.mockResolvedValueOnce({ child, confinement: "unconfined" });
      try {
        const { pluginRoot } = roots.context;
        if (!pluginRoot) throw new Error("Missing plugin root");
        const refused = await attempt(processLaunch(pluginRoot), PROCESS_MANIFEST, roots);
        expect(refused).toBeInstanceOf(ProcessEntryUnconfinedError);
        expect(kill).toHaveBeenCalledWith("SIGKILL");
      } finally {
        stdin.destroy();
        stdout.destroy();
        sandbox.active = false;
        roots.remove();
      }
    },
  );

  it.each(["darwin", "win32"] as const)("checks start authority before refusing a process launch on the %s holder route", async (platform) => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    sandbox.active = true;
    macHolderRoute.forced = true;
    setProcessPlatform(platform);
    setPluginWorkerConfinementRequestedAtBoot(true);
    const takeExtensionStart = vi.fn<() => ExtensionStartAuthority | undefined>();
    try {
      const { pluginRoot } = roots.context;
      if (!pluginRoot) throw new Error("Missing plugin root");
      setAveHomePrivacyAtBoot({ enforcement: "none", home: pluginRoot, category: "read-back-failed", reason: "fixture" });
      const factory = createOutOfProcessPluginFactory({
        manifest: PROCESS_MANIFEST,
        launch: processLaunch(pluginRoot),
        takeExtensionStart,
      });
      const context = hostContext(fakeHostApi(), roots.context);
      const refused = await Promise.resolve(factory(context)).catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: EXTENSION_START_CONSENT_REQUIRED_CODE });
      if (!isExtensionStartConsentRequired(refused) || !refused.start) {
        throw new Error("The start gate did not name the refused start");
      }
      const authority = await approvedExtensionStart(refused.start.key, refused.start.identity);
      expect(authority).toBeDefined();
      takeExtensionStart.mockReturnValueOnce(authority);
      await expect(factory(context)).rejects.toBeInstanceOf(ProcessEntryUnconfinedError);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      _resetAveHomePrivacyForTest();
      __resetSandboxRequestedAtBootForTest();
      setProcessPlatform(hostPlatform);
      macHolderRoute.forced = false;
      sandbox.active = false;
      roots.remove();
    }
  });

  it("refuses a process launch on the macOS holder route even with the sandbox on, before anything is spawned", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    sandbox.active = true;
    macHolderRoute.forced = true;
    setProcessPlatform("darwin");
    try {
      const refused = await attempt(processLaunch(roots.context.pluginRoot!), PROCESS_MANIFEST, roots);
      expect(refused).toBeInstanceOf(ProcessEntryUnconfinedError);
      expect(refused).toMatchObject({ code: "process-entry-unconfined" });
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      setProcessPlatform(hostPlatform);
      macHolderRoute.forced = false;
      sandbox.active = false;
      roots.remove();
    }
  });

  it("refuses a process launch on Windows even with the sandbox on, before anything is spawned", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    sandbox.active = true;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const refused = await attempt(processLaunch(roots.context.pluginRoot!), PROCESS_MANIFEST, roots);
      expect(refused).toBeInstanceOf(ProcessEntryUnconfinedError);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", platform);
      sandbox.active = false;
      roots.remove();
    }
  });

  it.skipIf(process.platform === "win32")(
    "grants the child no worker run root: it reads, and holds a Unix-socket allow for, its own socket directory only",
    async () => {
      const roots = spawnableRoots();
      spawnConfinedChild.mockClear();
      sandbox.registeredSocketDirs.length = 0;
      sandbox.active = true;
      try {
        await attempt({ kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") }, MANIFEST, roots);
        expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
        const pluginDir = dirname(roots.context.pluginDataDir!);
        // Workers speak stdio (host protocol 5): nothing binds under run/, so the child neither reads it nor may connect there.
        expect(sandbox.registeredSocketDirs).toEqual([resolvePluginSocketDir(roots.context.pluginDataDir!)]);
        const spec = spawnConfinedChild.mock.calls[0]![0] as { allowRead?: readonly string[] };
        expect(spec.allowRead ?? []).not.toContain(join(pluginDir, "run"));
        expect(spec.allowRead ?? []).not.toContain(join(pluginDir, "workers"));
      } finally {
        sandbox.active = false;
        roots.remove();
      }
    },
  );

  it("keeps an entry launch on the reference runtime, as Node", async () => {
    const roots = spawnableRoots();
    spawnConfinedChild.mockClear();
    try {
      await attempt({ kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") }, MANIFEST, roots);
      expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
      const spec = spawnConfinedChild.mock.calls[0]![0] as { command: string; baseEnv: NodeJS.ProcessEnv };
      expect(spec.command).toBe(process.execPath);
      expect(spec.baseEnv.ELECTRON_RUN_AS_NODE).toBe("1");
    } finally {
      roots.remove();
    }
  });
});

it.each(["explicit stop", "clean EOF", "PGID reuse"])("stops a confined POSIX group after leader exit (%s)", async (mode) => {
  const roots = spawnableRoots();
  const input = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null as number | null, signalCode: null, stdio: [null, stdout, null, input], stdout, kill: vi.fn(),
  });
  const platform = process.platform;
  vi.useFakeTimers();
  setProcessPlatform("linux");
  let originalGroupGone = false;
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -child.pid && signal === 0 && originalGroupGone) {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    }
    return true;
  });
  const before = getManagedChildProcessCount();
  const dispose = trackManagedChildProcess(child as unknown as ChildProcess, { killProcessGroup: true });
  spawnConfinedChild.mockResolvedValueOnce({ child, confinement: "linux-bubblewrap" });
  try {
    const { pluginRoot, pluginSocketDir } = roots.context;
    if (!pluginRoot || !pluginSocketDir) throw new Error("Missing plugin paths");
    const plugin = await spawnConfinedPluginChild({
      pluginId: "example",
      socketDir: pluginSocketDir,
      launch: { kind: "entry", childEntryPath: join(pluginRoot, "plugin.mjs") },
      envelope: { read: [], write: [] },
    });
    if (mode === "explicit stop") plugin.link.terminate("explicit stop");
    child.exitCode = 0;
    child.emit("exit", 0, null);
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
    if (mode === "PGID reuse") {
      originalGroupGone = true;
      vi.advanceTimersByTime(TOOL_TIMEOUT_POLICY.processGroupPollMs);
      expect(getManagedChildProcessCount()).toBe(before);
      originalGroupGone = false;
      vi.advanceTimersByTime(TOOL_TIMEOUT_POLICY.pluginChildForceKillMs - TOOL_TIMEOUT_POLICY.processGroupPollMs);
      expect(kill).not.toHaveBeenCalledWith(-child.pid, "SIGKILL");
    } else {
      vi.advanceTimersByTime(TOOL_TIMEOUT_POLICY.pluginChildForceKillMs);
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([
        [-child.pid, "SIGTERM"], [-child.pid, "SIGKILL"],
      ]);
    }
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    dispose();
    child.emit("close");
    input.destroy();
    stdout.destroy();
    kill.mockRestore();
    setProcessPlatform(platform);
    vi.useRealTimers();
    roots.remove();
  }
});

/** Hold Windows grants against the holder process and record ordering; this suite does not measure effective ACLs. */
describe("on Windows a confined child holds a grant on its own directories for exactly its lifetime", () => {
  type FakeChild = EventEmitter & {
    pid: number | undefined;
    stdin: null;
    stdio: Array<PassThrough | null>;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };

  function fakeChild(opts: { readonly pid?: number } = { pid: 4242 }, own?: OwnResource): FakeChild {
    const { pid } = opts;
    const makePipe = () => {
      const pipe = new PassThrough();
      if (own) ownStream(own, pipe);
      return pipe;
    };
    const input = makePipe();
    const stdout = makePipe();
    const stderr = makePipe();
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdin: null,
      stdout,
      stderr,
      stdio: [null, stdout, stderr, input],
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });
    own?.("fake child listeners", () => child.removeAllListeners());
    own?.("fake child", () => end(child, null, "SIGTERM"));
    child.kill.mockImplementation((signal: NodeJS.Signals) => {
      const immediate = setImmediate(() => end(child, null, signal));
      own?.("fake child exit immediate", () => clearImmediate(immediate));
      return true;
    });
    return child;
  }

  function end(child: FakeChild, code: number | null, signal: NodeJS.Signals | null): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  }

  /** Match production layout: immutable generation roots are separate from writable runtime roots. */
  function aveLayout(
    pluginRootFor: (pluginsRoot: string) => string = (p) => join(p, ".cache", PLUGIN_ID, "g1"),
    ownResource?: OwnResource,
  ) {
    const home = mkdtempSync(join(tmpdir(), "oop-win-grant-"));
    if (ownResource) ownDirectory(ownResource, home);
    const pluginsRoot = join(home, "plugins");
    const own = join(pluginsRoot, PLUGIN_ID);
    const context: Partial<PluginRuntimeContext> = {
      pluginRoot: pluginRootFor(pluginsRoot),
      pluginDataDir: join(own, "data"),
      pluginSocketDir: join(own, "sockets"),
    };
    return { home, pluginsRoot, own, context };
  }

  async function asWindows(
    layout: ReturnType<typeof aveLayout>,
    run: () => Promise<void>,
    opts: { readonly sandboxActive?: boolean; readonly own?: OwnResource } = {},
  ): Promise<void> {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const previousHome = process.env.AVE_HOME;
    const grants: Array<() => void> = [];
    const restore = () => {
      Object.defineProperty(process, "platform", platform);
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
      fakeSandboxHome.on = false;
      fakeSandboxHome.own = undefined;
      windowsGrant.own = undefined;
      windowsGrant.blockingMs = 0;
      sandbox.active = false;
      spawnConfinedChild.mockReset();
    };
    opts.own?.("Windows fixture state", restore);
    windowsGrant.own = (release) => {
      if (opts.own) opts.own("Windows filesystem grant", release);
      else grants.push(release);
    };
    fakeSandboxHome.own = opts.own;
    windowsGrant.calls.length = 0;
    windowsGrant.events.length = 0;
    windowsGrant.alive = true;
    windowsGrant.granted.length = 0;
    windowsGrant.ahead = undefined;
    windowsGrant.applying = undefined;
    windowsGrant.blockingMs = 0;
    factoryDebug.length = 0;
    spawnConfinedChild.mockReset();
    sandbox.active = opts.sandboxActive ?? true;
    fakeSandboxHome.on = true;
    process.env.AVE_HOME = layout.home;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await run();
    } finally {
      if (!opts.own) {
        for (const release of grants) release();
        restore();
        rmSync(layout.home, { recursive: true, force: true });
      }
    }
  }

  function construct(layout: ReturnType<typeof aveLayout>): Promise<unknown> {
    const factory = createOutOfProcessPluginFactory({
      manifest: MANIFEST,
      launch: { kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") },
    });
    return Promise.resolve(factory(hostContext(fakeHostApi(), layout.context))).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it("attributes pipe stderr with a structured plugin id", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      const child = fakeChild();
      const info = vi.spyOn(console, "log").mockImplementation(() => {});
      spawnConfinedChild.mockResolvedValue({ child, confinement: "none" });
      try {
        await spawnConfinedPluginChild({
          pluginId: PLUGIN_ID,
          envelope: { read: [], write: [] },
          socketDir: join(layout.own, "sockets"),
          launch: { kind: "entry", childEntryPath: join(tmpdir(), "diagnostic-entry.mjs") },
        });
        child.stderr.write("pipe diagnostic\n");
        expect(info).toHaveBeenCalledWith(expect.stringContaining("pipe diagnostic"), { pluginId: PLUGIN_ID });
      } finally {
        child.stderr.destroy();
        end(child, 0, null);
        info.mockRestore();
      }
    }, { sandboxActive: false });
  });

  it("uses the simulated grant boundary for POSIX fixture spellings", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      const authority = await import("../../../shared/ave-home-authority.js");
      const reachedAdmission = new Error("Reached home admission");
      const admit = vi.spyOn(authority, "bindAveHomeAuthority").mockImplementation(() => { throw reachedAdmission; });
      try {
        await expect(spawnConfinedPluginChild({
          pluginId: PLUGIN_ID,
          envelope: { read: ["/tmp/plugin-fixture/g1"], write: ["/tmp/plugin-fixture/data"] },
          socketDir: join(layout.own, "sockets"),
          launch: { kind: "entry", childEntryPath: join(layout.home, "entry.mjs") },
        })).rejects.toBe(reachedAdmission);
        expect(windowsGrant.calls).toHaveLength(0);
      } finally {
        admit.mockRestore();
      }
    });
  });

  it("grants the envelope and the throwaway HOME before the spawn, and releases it when the child exits", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        const child = fakeChild();
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect(windowsGrant.calls).toHaveLength(1);
      const grant = windowsGrant.calls[0]!;
      expect(grant.label).toBe(`plugin-child:${PLUGIN_ID}:asrt-win-acl`);
      const { pluginRoot, pluginDataDir } = layout.context;
      const sockets = join(layout.own, "sockets");
      const home = grant.allowRead.at(-1)!;
      expect(home).toContain("oop-fake-sandbox-home-");
      // No run/ root: workers speak stdio since host protocol 5.
      expect([...grant.allowRead].sort()).toEqual([pluginRoot, pluginDataDir, sockets, home].sort());
      // Write grants cover the envelope and home, never generation or host worker roots.
      expect([...grant.allowWrite].sort()).toEqual([pluginDataDir, sockets, home].sort());
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
      // srt-win starts only in a directory the sandbox account is granted: the granted HOME, not the host's `<AVE_HOME>\workspace`.
      expect(spawnConfinedChild.mock.calls[0]![0]).toMatchObject({ cwd: home });
      expect(existsSync(home)).toBe(false);
    });
  });

  it.runIf(process.platform === "win32")("queries each drive once for plugin child grant selection", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      const root = layout.context.pluginDataDir;
      if (root === undefined) throw new Error("Plugin data directory is unavailable");
      const nested = join(root, "nested");
      const paths = [root, nested, join(nested, "child")];
      const drive = root.slice(0, 2).toUpperCase();
      const child = fakeChild();
      spawnConfinedChild.mockImplementation(async () => {
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      vi.mocked(queryDriveIdentity).mockClear();
      let grantQueries: unknown;
      windowsGrant.onRequest = () => { grantQueries = [...vi.mocked(queryDriveIdentity).mock.calls]; };
      try {
        await expect(spawnConfinedPluginChild({
          pluginId: PLUGIN_ID,
          envelope: { read: paths, write: paths.slice(0, 2) },
          socketDir: join(layout.own, "sockets"),
          launch: { kind: "entry", childEntryPath: join(root, "entry.mjs") },
        })).rejects.toBeInstanceOf(Error);
        expect(windowsGrant.calls[0]?.allowRead[0]).toBe(root);
        expect(windowsGrant.calls[0]?.allowWrite[0]).toBe(root);
        expect(grantQueries).toEqual([[drive]]);
      } finally {
        windowsGrant.onRequest = undefined;
      }
    });
  });

  it("grants only the outermost envelope roots: a root nested in another is never named to the ACL", async () => {
    // Inherited root grants must not be restamped on child-writable descendants that may have been replaced.
    const layout = aveLayout((pluginsRoot) => join(pluginsRoot, PLUGIN_ID));
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => {
        const child = fakeChild();
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect(windowsGrant.calls).toHaveLength(1);
      const grant = windowsGrant.calls[0]!;
      const home = grant.allowRead.at(-1)!;
      expect(home).toContain("oop-fake-sandbox-home-");
      expect(grant.allowRead).toEqual([layout.own, home]);
      expect(grant.allowWrite).toEqual([layout.context.pluginDataDir, join(layout.own, "sockets"), home]);
    });
  });

  it("releases the grant when the spawn fails after it was taken, and the spawn is gated on the holder", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async (spec: { assertStillValid?: () => void }) => {
        windowsGrant.events.push("spawn");
        spec.assertStillValid?.();
        windowsGrant.alive = false;
        spec.assertStillValid?.();
        throw new Error("unreachable: the holder check above throws");
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("holder gone");
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
      expect(existsSync(windowsGrant.calls[0]!.allowRead.at(-1)!)).toBe(false);
    });
  });

  function constructUnderDeadline(layout: ReturnType<typeof aveLayout>): ReturnType<typeof underFactoryDeadline> {
    const factory = createOutOfProcessPluginFactory({
      manifest: MANIFEST,
      launch: { kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") },
      registerSandboxEnvelope: envelopeRegistration(layout.home),
    });
    return underFactoryDeadline(() => Promise.resolve(factory(hostContext(fakeHostApi(), layout.context))));
  }

  it("refuses a queued plugin grant if Windows home admission changes before the turn", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      windowsGrant.onRequest = () => setAveHomeConfigurationRefusedAtBoot(layout.home);
      spawnConfinedChild.mockRejectedValue(new Error("unexpected child spawn"));
      try {
        const outcome = await construct(layout);
        expect.soft(windowsGrant.granted).toEqual([]);
        expect.soft(spawnConfinedChild).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({ reason: "permissions" });
      } finally {
        _resetAveHomePrivacyForTest();
      }
    });
  });

  it("applies no grant when the factory deadline passes while the grant turn is queued, and the next turn still runs", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      let settleAhead = (): void => {};
      windowsGrant.ahead = new Promise((resolve) => { settleAhead = resolve; });
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        throw new Error("spawned past the factory deadline");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { deadline, late } = constructUnderDeadline(layout);
        await until(() => windowsGrant.calls.length === 1);
        await vi.advanceTimersByTimeAsync(FACTORY_DEADLINE_MS + 1);
        expect(await deadline).toMatchObject(FACTORY_TIMEOUT);
        const next = holdWindowsFilesystemGrant({ label: "next-turn", allowRead: [], allowWrite: [] });
        settleAhead();
        expect(await late()).toMatchObject(DEADLINE_PASSED);
        await next;
        expect(windowsGrant.granted).toEqual(["next-turn"]);
        expect(spawnConfinedChild).not.toHaveBeenCalled();
        expect(existsSync(windowsGrant.calls[0]!.allowRead.at(-1)!)).toBe(false);
      } finally {
        settleAhead();
        vi.useRealTimers();
      }
    });
  });

  it("spawns nothing when the factory deadline passes during the grant turn, and releases the grant and HOME", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      let settleTurn = (): void => {};
      windowsGrant.applying = new Promise((resolve) => { settleTurn = resolve; });
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        throw new Error("spawned past the factory deadline");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { deadline, late } = constructUnderDeadline(layout);
        await until(() => windowsGrant.events.length === 1);
        await vi.advanceTimersByTimeAsync(FACTORY_DEADLINE_MS + 1);
        expect(await deadline).toMatchObject(FACTORY_TIMEOUT);
        settleTurn();
        expect(await late()).toMatchObject(DEADLINE_PASSED);
        expect(spawnConfinedChild).not.toHaveBeenCalled();
        expect(windowsGrant.events).toEqual(["grant", "release"]);
        expect(existsSync(windowsGrant.calls[0]!.allowRead.at(-1)!)).toBe(false);
      } finally {
        settleTurn();
        vi.useRealTimers();
      }
    });
  });

  it("spawns nothing when the factory deadline passes after the grant resolved, and releases the grant", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      // Stands for the wrap's own await, after which the spawn re-checks the registration.
      let finishWrap = (): void => {};
      const wrapped = new Promise<void>((resolve) => { finishWrap = resolve; });
      spawnConfinedChild.mockImplementation(async (spec: { assertStillValid?: () => void }) => {
        await wrapped;
        spec.assertStillValid?.();
        windowsGrant.events.push("spawn");
        throw new Error("spawned past the factory deadline");
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { deadline, late } = constructUnderDeadline(layout);
        await until(() => spawnConfinedChild.mock.calls.length === 1);
        await vi.advanceTimersByTimeAsync(FACTORY_DEADLINE_MS + 1);
        expect(await deadline).toMatchObject(FACTORY_TIMEOUT);
        finishWrap();
        expect(await late()).toMatchObject(DEADLINE_PASSED);
        expect(windowsGrant.events).toEqual(["grant", "release"]);
        expect(existsSync(windowsGrant.calls[0]!.allowRead.at(-1)!)).toBe(false);
      } finally {
        finishWrap();
        vi.useRealTimers();
      }
    });
  });

  it("spawns within the factory deadline under the runtime's registration", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async (spec: { assertStillValid?: () => void }) => {
        spec.assertStillValid?.();
        windowsGrant.events.push("spawn");
        const child = fakeChild();
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      const { deadline } = constructUnderDeadline(layout);
      expect(await deadline).toMatchObject({ message: expect.stringContaining("child exited code=1") });
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
    });
  });

  it("releases the grant when the spawn produced no process", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        const child = fakeChild({});
        setImmediate(() => child.emit("error", new Error("spawn ENOENT")));
        return { child, confinement: "windows-srt" };
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
    });
  });

  it("stops the child when its holder is lost, and the exit then releases the grant", async () => {
    const layout = aveLayout();
    let spawned: FakeChild | undefined;
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        spawned = fakeChild();
        setImmediate(() => {
          for (const listener of [...windowsGrant.lost]) listener(new Error("holder exited"));
        });
        return { child: spawned, confinement: "windows-srt" };
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect(spawned!.kill).toHaveBeenCalledWith("SIGTERM");
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
    });
  });

  it("refuses a grant that reaches a neighbour's directory, before anything is granted or spawned", async () => {
    const layout = aveLayout((pluginsRoot) => join(pluginsRoot, "neighbour"));
    await asWindows(layout, async () => {
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("refusing a Windows grant beyond the plugin's own roots");
      expect((outcome as Error).message).toContain(join(layout.pluginsRoot, "neighbour"));
      expect(windowsGrant.calls).toHaveLength(0);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
    });
  });

  it("makes no grant with the sandbox off: the child is not confined, so there is no account to grant", async () => {
    const layout = aveLayout();
    await asWindows(
      layout,
      async () => {
        spawnConfinedChild.mockImplementation(async () => {
          const child = fakeChild();
          setImmediate(() => end(child, 1, null));
          return { child, confinement: "unconfined" };
        });
        await construct(layout);
        expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
        expect(windowsGrant.calls).toHaveLength(0);
        expect(spawnConfinedChild.mock.calls[0]![0]).not.toHaveProperty("cwd");
      },
      { sandboxActive: false },
    );
  });

  function serveOwnedLoopback(
    own: OwnResource,
    opts: Parameters<typeof acceptHostOverLoopback>[0],
    onAccepted: (socket: Socket) => void,
    onRejected: () => void,
  ): Server {
    let server: Server | undefined;
    let serving: Promise<void> | undefined;
    const listen = Server.prototype.listen;
    // The loopback API hands out the socket only after authentication. Capture the
    // listener and pending peers while the real acceptor sets them up.
    const spy = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args) {
      server = this;
      const { promise, resolve } = deferred<void>();
      const onConnection = (socket: Socket) => ownStream(own, socket);
      own("loopback connection listener", () => this.off("connection", onConnection));
      this.prependListener("connection", onConnection);
      let closed = false;
      const onClose = () => {
        closed = true;
        resolve();
      };
      own("loopback close listener", () => this.off("close", onClose));
      this.on("close", onClose);
      own("loopback server", async () => {
        // Run the acceptor's own failure path to clear its pending accept timer.
        if (!closed) this.emit("error", new Error("test finished accepting loopback"));
        await promise;
        await serving;
      });
      return Reflect.apply(listen, this, args) as Server;
    });
    try {
      serving = acceptHostOverLoopback(opts).then(onAccepted, onRejected);
      void serving.catch(() => undefined);
    } finally {
      spy.mockRestore();
    }
    if (!server) throw new Error("Expected a loopback server");
    return server;
  }

  /** Use the real child loopback implementation to exercise the host handshake; this test does not prove OS sandbox admission. */
  function loopbackChild(own: OwnResource, opts: {
    readonly onAnnounce?: (server: Server, port: number) => void;
    readonly onAccepted?: (socket: Socket) => void;
    readonly ignoresEof?: boolean;
  } = {}) {
    return async (spec: { args: string[] }) => {
      windowsGrant.events.push("spawn");
      const child = fakeChild(undefined, own);
      if (opts.ignoresEof) child.kill.mockImplementation((signal: NodeJS.Signals) => {
        const timer = setTimeout(() => end(child, null, signal), 50);
        own("fake child exit timer", () => clearTimeout(timer));
        return true;
      });
      const entryAt = spec.args.indexOf(spec.args.find((arg) => !arg.startsWith("--"))!);
      const mode = parseChildLaunchArgs(spec.args.slice(entryAt + 1));
      if (mode.transport !== "loopback") throw new Error("expected the loopback launch");
      const server = serveOwnedLoopback(own, {
        announce: (line) => {
          opts.onAnnounce?.(server, Number(line.split(" ")[1]));
          child.stdout.write(line);
        },
        acceptTimeoutMs: 5_000,
        handshakeTimeoutMs: 5_000,
      }, (socket) => {
        opts.onAccepted?.(socket);
        if (opts.ignoresEof) socket.allowHalfOpen = true;
        const service = servePluginChild(consumePluginChildInput(socket, socket), socket);
        const onClose = own("loopback child service", () => service.hostGone());
        const socketClosed = () => {
          void onClose().catch(() => undefined);
          if (!opts.ignoresEof) end(child, 0, null);
        };
        own("loopback child close listener", () => socket.off("close", socketClosed));
        socket.on("close", socketClosed);
        socket.resume();
      }, () => end(child, 1, null));
      return { child, confinement: "windows-srt" };
    };
  }

  it("names the factory deadline when it passes between spawn and the post-spawn check", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const { entryPath } = writePluginModule(own);
    await asWindows(layout, async () => {
      let releaseAnnounce = (): void => {};
      const announceGate = new Promise<void>((resolve) => { releaseAnnounce = resolve; });
      own("announce gate", releaseAnnounce);
      const serve = loopbackChild(own);
      spawnConfinedChild.mockImplementation(async (spec: { args: string[]; assertStillValid?: () => void }) => {
        spec.assertStillValid?.();
        const spawned = await serve(spec);
        const write = spawned.child.stdout.write.bind(spawned.child.stdout);
        spawned.child.stdout.write = ((line: string) => {
          void announceGate.then(() => write(line));
          return true;
        }) as typeof spawned.child.stdout.write;
        return spawned;
      });
      const factory = createOutOfProcessPluginFactory({
        manifest: MANIFEST,
        launch: { kind: "entry", entryPath },
        registerSandboxEnvelope: envelopeRegistration(layout.home),
      });
      own("fake clock", () => vi.useRealTimers());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { deadline, late } = underFactoryDeadline(() => Promise.resolve(factory(hostContext(fakeHostApi(), layout.context))));
        await until(() => spawnConfinedChild.mock.calls.length === 1);
        await vi.advanceTimersByTimeAsync(FACTORY_DEADLINE_MS + 1);
        expect(await deadline).toMatchObject(FACTORY_TIMEOUT);
        releaseAnnounce();
        expect(await vi.waitFor(late, { message: "Waiting for the late factory result" })).toMatchObject(DEADLINE_PASSED);
        await until(() => windowsGrant.events.includes("release"));
        expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
        const termination = factoryDebug.find((line) => line.includes("terminating child"));
        expect(termination).toContain("refused after spawn: plugin-factory-deadline-passed");
        await until(() => factoryDebug.some((line) => line.includes("plugin factory rejected after timeout")));
        expect(factoryDebug.find((line) => line.includes("plugin factory rejected after timeout"))).toContain("plugin-factory-deadline-passed");
      } finally {
        releaseAnnounce();
        vi.useRealTimers();
      }
    }, { own });
  });

  it("spawns nothing when a synchronous grant turn outlasts the factory deadline", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async (spec: { assertStillValid?: () => void }) => {
        spec.assertStillValid?.();
        windowsGrant.events.push("spawn");
        const child = fakeChild();
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      windowsGrant.blockingMs = FACTORY_DEADLINE_MS + 100;
      const { deadline, late } = constructUnderDeadline(layout);
      expect(await deadline).toMatchObject(DEADLINE_PASSED);
      expect(await late()).toMatchObject(DEADLINE_PASSED);
      expect(windowsGrant.events).toEqual(["grant", "release"]);
      expect(spawnConfinedChild).not.toHaveBeenCalled();
      const sandboxHome = windowsGrant.calls[0]?.allowRead.at(-1);
      expect(sandboxHome).toBeDefined();
      expect(existsSync(sandboxHome ?? "")).toBe(false);
    });
  });

  it("launches through cmd with ELECTRON_RUN_AS_NODE on the line, the symlink flags, and its environment as one argument", async () => {
    const layout = aveLayout();
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => {
        const child = fakeChild();
        setImmediate(() => end(child, 1, null));
        return { child, confinement: "windows-srt" };
      });
      await construct(layout);
      const spec = spawnConfinedChild.mock.calls[0]![0] as {
        command: string;
        args: string[];
        windowsShell?: string;
        windowsCommandLineEnv?: Record<string, string>;
        extraEnv: Record<string, string>;
      };
      expect(spec.command).toBe(process.execPath);
      expect(spec.windowsShell).toBe("cmd");
      expect(spec.windowsCommandLineEnv).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
      expect(spec.args.slice(0, 2)).toEqual(["--preserve-symlinks", "--preserve-symlinks-main"]);
      expect(spec.args[3]).toBe(CHILD_LOOPBACK_TRANSPORT_ARG);
      const mode = parseChildLaunchArgs(spec.args.slice(3));
      if (mode.transport !== "loopback") throw new Error("expected the loopback launch");
      // Pass the intended temporary home through the child argument because the wrapper does not inherit it.
      expect(mode.env.HOME).toBe(spec.extraEnv.HOME);
      for (const name of ["PATH", "PATHEXT", "TMPDIR", "ELECTRON_RUN_AS_NODE"]) {
        expect(mode.env).not.toHaveProperty(name);
      }
    });
  });

  it("serves a tool call over the authenticated loopback channel, then stops, releases, and leaves no listener", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const { entryPath } = writePluginModule(own);
    let port = 0;
    let server: Server | undefined;
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(loopbackChild(own, {
        onAnnounce: (listening, announced) => {
          server = listening;
          port = announced;
        },
      }));
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath } });
      const instance = await factory(hostContext(fakeHostApi(), layout.context));
      const stop = own("loopback session", () => instance.stop?.());
      const echoed = (await instance.handlers.pilot_echo!({ text: "over loopback" })) as { payload: unknown };
      expect(echoed.payload).toEqual({ text: "over loopback" });
      await stop();
      // Stop resolves only after the child's exit released the grant: no release may trail the reported stop.
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
      expect(port).toBeGreaterThan(0);
      expect(server?.listening).toBe(false);
    }, { own });
  });

  it("finishes releasing the grant before stop returns when the child ignores socket EOF", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const { entryPath } = writePluginModule(own);
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(loopbackChild(own, { ignoresEof: true }));
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath } });
      const instance = await factory(hostContext(fakeHostApi(), layout.context));
      const stop = own("loopback session", () => instance.stop?.());
      await stop();
      expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]);
    }, { own });
  });

  it.for([false, true])("uses one deadline after a clean wrapped socket close, with session stop: %s", async (stopDuringGrace, { onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const { entryPath } = writePluginModule(own);
    await asWindows(layout, async () => {
      let peer: Socket | undefined;
      let wrapper: FakeChild | undefined;
      const spawnLoopback = loopbackChild(own, {
        ignoresEof: true,
        onAccepted: (socket) => { peer = socket; },
      });
      spawnConfinedChild.mockImplementation(async (spec: { args: string[] }) => {
        const result = await spawnLoopback(spec);
        wrapper = result.child;
        wrapper.kill.mockReset().mockReturnValue(true);
        return result;
      });
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath } });
      const instance = await factory(hostContext(fakeHostApi(), layout.context));
      if (!peer || !wrapper) throw new Error("missing wrapped child or peer");
      const socket = peer;
      const child = wrapper;
      vi.useFakeTimers();
      try {
        const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
        socket.end();
        await closed;
        const { pluginShutdownKillGraceMs: grace, pluginChildForceKillMs: force } = TOOL_TIMEOUT_POLICY;
        await vi.advanceTimersByTimeAsync(grace - 1);
        const stop = stopDuringGrace ? Promise.resolve(instance.stop?.()).catch((error: unknown) => error) : undefined;
        await vi.advanceTimersByTimeAsync(0);
        expect(child.kill.mock.calls).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
        await vi.advanceTimersByTimeAsync(force - 1);
        expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
        await vi.advanceTimersByTimeAsync(1);
        expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
        end(child, 0, null);
        expect(await stop).toBeUndefined();
      } finally {
        end(child, 0, null);
        vi.useRealTimers();
      }
    }, { own });
  });

  it("refuses a child whose stdout says anything before its announce, ends it, and releases the grant", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    await asWindows(layout, async () => {
      let spawned: FakeChild | undefined;
      spawnConfinedChild.mockImplementation(async () => {
        windowsGrant.events.push("spawn");
        spawned = fakeChild(undefined, own);
        const announce = setImmediate(() => spawned!.stdout.write("AVE-CHILD-LISTEN 1 not-a-nonce\n"));
        own("invalid announce immediate", () => clearImmediate(announce));
        return { child: spawned, confinement: "windows-srt" };
      });
      const outcome = await construct(layout);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("something other than its announce");
      expect(spawned!.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.waitFor(() => expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]));
      // A start that failed leaves no throwaway HOME behind.
      expect(existsSync(windowsGrant.calls[0]!.allowRead.at(-1)!)).toBe(false);
    }, { own });
  });

  it.for(["account", "legacy"] as const)("blocks a host successor after a failed %s start until the direct child closes", async (route, { onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const principal = MANIFEST.id;
    await asWindows(layout, async () => {
      const child = fakeChild(undefined, own);
      child.kill.mockReset().mockReturnValue(true);
      const confinement = route === "account" ? "windows-srt" : "unconfined";
      spawnConfinedChild.mockImplementation(async (spec: import("../../../permissions/confined-child.js").ConfinedChildSpec) => {
        spec.assertStillValid?.("create", confinement);
        const announce = setImmediate(() => {
          if (route === "account") child.stdout.write("not an announcement\n");
          else child.emit("error", new Error("Fixture child failed during IPC startup"));
        });
        own("malformed announce immediate", () => clearImmediate(announce));
        spec.windowsAttempt?.createChild(route, () => child as unknown as import("node:child_process").ChildProcess);
        return { child, confinement };
      });
      const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, principal,
        launch: { kind: "entry", entryPath: process.execPath } });
      await expect(factory(hostContext(fakeHostApi(), layout.context))).rejects.toThrow(route === "account"
        ? "something other than its announce" : "Fixture child failed during IPC startup");
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
      const successor = openWindowsExtensionAttempt(windowsExtensionKey("plugin-child", principal, "entry"));
      try {
        successor.enterHost();
        expect(() => successor.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        child.emit("exit", null, "SIGTERM");
        expect(() => successor.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        child.emit("close", null, "SIGTERM");
        await Promise.resolve();
        expect(() => successor.assertPrepare("host")).not.toThrow();
      } finally {
        successor.abandon();
      }
    }, { sandboxActive: route === "account", own });
  });

  it.for(["account", "legacy"] as const)("blocks a host successor after %s child invalidation until direct-child close", async (route, { onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    const principal = MANIFEST.id;
    await asWindows(layout, async () => {
      const child = fakeChild(undefined, own);
      const stopping = deferred<void>();
      child.kill.mockImplementation(() => { stopping.resolve(); return true; });
      let valid = true;
      const confinement = route === "account" ? "windows-srt" : "unconfined";
      spawnConfinedChild.mockImplementation(async (spec: import("../../../permissions/confined-child.js").ConfinedChildSpec) => {
        spec.assertStillValid?.("create", confinement);
        spec.windowsAttempt?.createChild(route, () => child as unknown as import("node:child_process").ChildProcess);
        if (route === "account") {
          serveOwnedLoopback(own, {
            announce: line => child.stdout.write(line), acceptTimeoutMs: 5_000, handshakeTimeoutMs: 5_000,
          }, socket => { socket.resume(); }, () => undefined);
        }
        valid = false;
        return { child, confinement };
      });
      const factory = createOutOfProcessPluginFactory({
        manifest: MANIFEST,
        launch: { kind: "entry", entryPath: process.execPath },
        registerSandboxEnvelope: () => ({
          assertCurrent() { if (!valid) throw new Error("Fixture registration changed after spawn"); },
          dispose() {}, quarantine() {}, terminating() {},
        }),
      });
      const result = Promise.resolve(factory(hostContext(fakeHostApi(), layout.context))).catch((error: unknown) => error);
      const successor = openWindowsExtensionAttempt(windowsExtensionKey("plugin-child", principal, "entry"));
      try {
        await Promise.race([stopping.promise, result]);
        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
        successor.enterHost();
        expect(() => successor.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        child.emit("exit", null, "SIGTERM");
        expect(await result).toMatchObject({ message: "Fixture registration changed after spawn" });
        expect(() => successor.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        child.emit("close", null, "SIGTERM");
        await Promise.resolve();
        expect(() => successor.assertPrepare("host")).not.toThrow();
      } finally {
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
        successor.abandon();
        await result;
      }
    }, { sandboxActive: route === "account", own });
  });

  /** Simulate process death before return or at acceptance while descendant listener and channel remain alive. */
  function deadLoopbackChild(own: OwnResource, when: "before-return" | "at-accept") {
    const { promise: exited, resolve: observeExit } = deferred<number | null>();
    let exitAtAccept: (() => Promise<void>) | undefined;
    const spawn = async (spec: { args: string[] }) => {
      windowsGrant.events.push("spawn");
      const child = fakeChild(undefined, own);
      child.once("exit", observeExit);
      own("fake child exit listener", () => child.off("exit", observeExit));
      const entryAt = spec.args.indexOf(spec.args.find((arg) => !arg.startsWith("--"))!);
      const mode = parseChildLaunchArgs(spec.args.slice(entryAt + 1));
      if (mode.transport !== "loopback") throw new Error("expected the loopback launch");
      serveOwnedLoopback(own, {
        announce: (line) => child.stdout.write(line),
        acceptTimeoutMs: 5_000,
        handshakeTimeoutMs: 5_000,
      }, (socket) => {
        if (when === "at-accept") {
          child.exitCode = 3;
          exitAtAccept = own("pending fake child exit", () => {
            child.exitCode = null;
            end(child, 3, null);
          });
        }
        const service = servePluginChild(socket, socket);
        own("dead loopback child service", () => service.hostGone());
        socket.resume();
      }, () => undefined);
      if (when === "before-return") end(child, 3, null);
      return { child, confinement: "windows-srt" };
    };
    return { spawn, exited, exit: () => exitAtAccept?.() };
  }

  it.for(["before-return", "at-accept"] as const)(
    "does not serve a plugin from a child that is already dead (%s): the load fails with its exit and the grant is released",
    async (when, { onTestFinished }) => {
      const own = testResources(onTestFinished);
      const layout = aveLayout(undefined, own);
      const { entryPath } = writePluginModule(own);
      const child = deadLoopbackChild(own, when);
      await asWindows(layout, async () => {
        spawnConfinedChild.mockImplementation(child.spawn);
        const factory = createOutOfProcessPluginFactory({ manifest: MANIFEST, launch: { kind: "entry", entryPath } });
        const outcome = await Promise.resolve(factory(hostContext(fakeHostApi(), layout.context))).then(
          () => "constructed",
          (error: unknown) => error,
        );
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toContain(`${PLUGIN_ID}: child exited code=3`);
        await child.exit();
        await expect(withRealTimeout(child.exited, CHILD_EXIT_TIMEOUT_MS, "Fake child did not emit exit")).resolves.toBe(3);
        await vi.waitFor(() => expect(windowsGrant.events).toEqual(["grant", "spawn", "release"]));
      }, { own });
    },
  );

  it("refuses a sandboxed Windows launch that came back unwrapped", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const layout = aveLayout(undefined, own);
    await asWindows(layout, async () => {
      spawnConfinedChild.mockImplementation(async () => ({ child: fakeChild(undefined, own), confinement: "unconfined" }));
      const outcome = await construct(layout);
      expect((outcome as Error).message).toContain("came back 'unconfined', not 'windows-srt'");
    }, { own });
  });

  it("runs the real child entry over loopback: the argument's environment applies, stdin's end is not the host leaving, and the channel's end is", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    // Use a real child with ended stdin to reproduce the Windows wrapper transport without requiring that wrapper.
    const dir = mkdtempSync(join(tmpdir(), "oop-loopback-real-"));
    ownDirectory(own, dir);
    const entryPath = join(dir, "plugin.mjs");
    writeFileSync(
      entryPath,
      `export const createPlugin = async () => ({
  handlers: { probe_env: async () => process.env.CHILD_ENV_PROBE ?? null },
});
`,
    );
    const child = spawnProcess(
      process.execPath,
      [pluginChildEntryPath(), CHILD_LOOPBACK_TRANSPORT_ARG, encodeChildEnv({ CHILD_ENV_PROBE: "from the argument" })],
      { env: { ...buildSafeChildEnv(), ELECTRON_RUN_AS_NODE: "1" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const exited = ownChildProcess(own, child);
    child.stdin!.end();
    const socket = await connectToAnnouncedChild({ stdout: child.stdout!, exited, timeoutMs: 20_000 });
    ownStream(own, socket);
    // Windows resets loopback when the peer exits; observe the error instead of throwing it.
    const onError = () => undefined;
    own("loopback socket error listener", () => socket.off("error", onError));
    socket.on("error", onError);
    const link: ChildLink = {
      ...pacePluginChildInput(socket, socket),
      terminate: () => socket.destroy(),
      onGone: (handler) => void exited.then(handler),
      onFault: () => undefined,
    };
    const manifest: PluginManifest = {
      ...MANIFEST,
      tools: [{ name: "probe_env", description: "read the child's environment", inputSchema: EMPTY_SCHEMA }],
    };
    const instance = await sessionFactory({ manifest, entryPath, link })(hostContext(fakeHostApi()));
    own("real child session", () => instance.stop?.());
    await expect(instance.handlers.probe_env!()).resolves.toBe("from the argument");
    socket.end();
    await expect(withRealTimeout(exited, CHILD_EXIT_TIMEOUT_MS, "Real child did not exit after channel EOF")).resolves.toBe("code=0");
  }, 30_000);

  it.skipIf(process.platform === "win32")("makes no ACL grant off Windows, where the wrap carries the allow-list", async () => {
    const layout = aveLayout();
    const previousHome = process.env.AVE_HOME;
    windowsGrant.calls.length = 0;
    spawnConfinedChild.mockReset();
    spawnConfinedChild.mockImplementation(async () => {
      const child = fakeChild();
      setImmediate(() => end(child, 1, null));
      return { child, confinement: "wrapped" };
    });
    sandbox.active = true;
    process.env.AVE_HOME = layout.home;
    try {
      await construct(layout);
      expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
      expect(windowsGrant.calls).toHaveLength(0);
    } finally {
      sandbox.active = false;
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
      spawnConfinedChild.mockReset();
      rmSync(layout.home, { recursive: true, force: true });
    }
  });

  it("budgets a sandboxed child's factory for its setup, connect and construct, and leaves an unsandboxed one at the fallback", async () => {
    const factory = createOutOfProcessPluginFactory({
      manifest: MANIFEST,
      launch: { kind: "entry", entryPath: join(tmpdir(), "never-imported.mjs") },
    });
    const fallbackMs = TOOL_TIMEOUT_POLICY.pluginFactoryMs;
    await asWindows(aveLayout(), async () => {
      expect(pluginFactoryDeadlineMs(factory, fallbackMs)).toBe(windowsSrtPluginChildFactoryBudgetMs());
      // Only the factory this module built gets the budget, under the same platform and confinement.
      expect(pluginFactoryDeadlineMs(async () => ({ handlers: {} }), fallbackMs)).toBe(fallbackMs);
    });
    await asWindows(aveLayout(), async () => {
      expect(pluginFactoryDeadlineMs(factory, fallbackMs)).toBe(fallbackMs);
    }, { sandboxActive: false });
  });
});

/** Stored ~/ paths are refused at spawn; clearing the value or approving an absolute directory permits a fresh incarnation. */
describe("a stored '~/…' directory value: refused with guidance, and both ways out load", () => {
  it("fails construction with no child, then loads from an approved absolute path, then with the value cleared", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const actual = await vi.importActual<typeof import("../../../permissions/confined-child.js")>(
      "../../../permissions/confined-child.js",
    );
    const root = mkdtempSync(join(tmpdir(), "oop-tilde-"));
    ownDirectory(own, root);
    const previousHome = process.env.AVE_HOME;
    const home = join(root, "home");
    const approved = join(root, "approved");
    const pluginRoot = join(home, "plugins", "tilde-cache");
    const pluginDataDir = join(pluginRoot, "data");
    setFixtureOwner(root);
    expect(ensureAveHomePrivate(home).enforcement).not.toBe("none");
    mkdirSync(approved, { recursive: true });
    mkdirSync(pluginDataDir, { recursive: true });
    writePermissionSettingsFixture(home, JSON.stringify({ permissions: { additionalDirectories: [approved] } }));
    const entryPath = join(pluginRoot, "plugin.mjs");
    writeFileSync(
      entryPath,
      `export default async function createPlugin(context) {
  return { handlers: { cache_where: async () => context.hostApi.config.get("dataDirectory") ?? null } };
}
`,
      "utf-8",
    );
    const manifest: PluginManifest = {
      id: "tilde-cache",
      name: "Tilde Cache",
      version: "1.0.0",
      entry: "plugin.mjs",
      requires: { hostProtocol: "5" },
      description: "keeps a cache in a directory the user chooses",
      sandbox: { write: [{ kind: "userChosenDirectory", configKey: "dataDirectory", why: "where the cache is written" }] },
      tools: [{ name: "cache_where", description: "name the cache directory", inputSchema: EMPTY_SCHEMA }],
    };
    const confinements: string[] = [];
    const factory = createOutOfProcessPluginFactory({
      manifest,
      childEntryPath: pluginChildEntryPath(),
      launch: { kind: "entry", entryPath },
      onChildSpawned: (confinement) => { confinements.push(confinement); },
    });
    const hostApi = fakeHostApi();
    // Keep host config and child construction snapshots aligned for the same incarnation.
    const storeAndContext = (dataDirectory: string): PluginRuntimeContext => {
      hostApi.setHostConfig("dataDirectory", dataDirectory);
      return hostContext(hostApi, {
        pluginId: manifest.id,
        pluginRoot,
        pluginDataDir,
        pluginSocketDir: join(pluginDataDir, "sockets"),
        config: { dataDirectory },
      });
    };
    own("AVE_HOME", () => {
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
    });
    process.env.AVE_HOME = home;
    own("child spawn mock", () => spawnConfinedChild.mockReset());
    spawnConfinedChild.mockReset();
    spawnConfinedChild.mockImplementation(async (spec: Parameters<typeof actual.spawnConfinedChild>[0]) => {
      const spawned = await actual.spawnConfinedChild(spec);
      ownChildProcess(own, spawned.child);
      return spawned;
    });
    const refused = await Promise.resolve(factory(storeAndContext("~/ave-git-cache"))).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(PluginSandboxGrantError);
    expect((refused as Error).message).toBe(
      "[out-of-process-plugin] tilde-cache: cannot widen the child's envelope for config key 'dataDirectory': "
        + "'~/ave-git-cache' is not an absolute path — the host cannot resolve a relative value, because "
        + "the directory it would be relative to is the plugin's to choose; "
        + "enter an approved absolute directory for 'dataDirectory', or clear the setting",
    );
    expect(spawnConfinedChild).not.toHaveBeenCalled();
    expect(confinements).toEqual([]);

    const fromApproved = await factory(storeAndContext(approved));
    const stopApproved = own("approved plugin session", () => fromApproved.stop?.());
    await expect(fromApproved.handlers.cache_where!()).resolves.toBe(approved);
    expect(spawnConfinedChild).toHaveBeenCalledTimes(1);
    await stopApproved();

    const cleared = await factory(storeAndContext(""));
    own("cleared plugin session", () => cleared.stop?.());
    await expect(cleared.handlers.cache_where!()).resolves.toBe("");
    expect(spawnConfinedChild).toHaveBeenCalledTimes(2);
    // Clearing config removes the requested grant; only the approved-value child may write the directory.
    const writes = spawnConfinedChild.mock.calls.map(([spec]) => (spec as { allowWrite?: readonly string[] }).allowWrite ?? []);
    expect(writes[0]).toContain(approved);
    expect(writes[1]).not.toContain(approved);
    expect(confinements).toEqual(["unconfined", "unconfined"]);
  });
});

describe("a ui:// card is MCP resources/read", () => {
  const CARD = "ui://sampleassistant/card";

  it("reads the card through the child's MCP server when the manifest declares it", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const { entryPath } = writeModule(
      "oop-plugin-card-",
      "export const createPlugin = async () => ({\n"
        + "  handlers: {},\n"
        + "  readUiResource: async (uri) => `<p>${uri}</p>`,\n"
        + "});\n",
      own,
    );
    const { child } = pairedChild(own);
    const sent = hostFrames(child.link, own);
    const factory = sessionFactory({
      manifest: { ...MANIFEST, uiResources: [{ uri: CARD }] },
      entryPath,
      link: child.link,
    });
    const instance = await factory(hostContext(fakeHostApi()));
    const stop = own("paired child session", () => instance.stop?.());
    await expect(instance.readUiResource?.(CARD)).resolves.toBe(`<p>${CARD}</p>`);
    expect(sent.some((frame) => frame.method === "resources/read")).toBe(true);
    await stop();
  });

  it("offers no read when the manifest declares no card, even if the plugin has the hook", async ({ onTestFinished }) => {
    const own = testResources(onTestFinished);
    const { entryPath } = writeModule(
      "oop-plugin-nocard-",
      "export const createPlugin = async () => ({\n"
        + "  handlers: {},\n"
        + "  readUiResource: async (uri) => `<p>${uri}</p>`,\n"
        + "});\n",
      own,
    );
    const { child } = pairedChild(own);
    const factory = sessionFactory({
      manifest: MANIFEST,
      entryPath,
      link: child.link,
    });
    const instance = await factory(hostContext(fakeHostApi()));
    const stop = own("paired child session", () => instance.stop?.());
    // The child's server would refuse the read, so the host is not handed a
    // hook that can only fail.
    expect(instance.readUiResource).toBeUndefined();
    await stop();
  });
});
