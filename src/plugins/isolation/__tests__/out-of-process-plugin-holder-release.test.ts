/** Stop-path holder ordering: a stopped child's grant holders are released only after its process has really exited.
 * The child process, its loopback channel and the grant holder are in-memory stand-ins; no socket, process or wall-clock wait. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** One ordered log: holder acquire/release, signals sent, the exit, and how stop settled. */
const events = vi.hoisted(() => [] as string[]);

const spawnConfinedChild = vi.hoisted(() => vi.fn());
const dispatchManaged = vi.hoisted(() => vi.fn());
vi.mock("../../../permissions/windows-extension-launch.js", async original => {
  const actual = await original<typeof import("../../../permissions/windows-extension-launch.js")>();
  return {
    ...actual,
    startWindowsExtension: (input: Parameters<typeof actual.startWindowsExtension>[0], adapter: Parameters<typeof actual.startWindowsExtension>[1]) =>
      dispatchManaged.getMockImplementation() && adapter.mxcSelected()
        ? adapter.managed(async managed => {
          await expect(managed.mxc({ allowProtectedNameLimitation: true })).rejects.toMatchObject({ name: "MxcProtectedNameLimitationError" });
          return dispatchManaged(input, managed.readDefinition());
        })
        : actual.startWindowsExtension(input, adapter),
  };
});

const spawnNativeChild = vi.hoisted(() => vi.fn());
// The staging parent start-up establishes under the runtime root, as a synthetic path.
vi.mock("../../../permissions/mxc-runtime-root.js", async (importOriginal) => {
  const { SYNTHETIC_MXC_STAGING_PARENT } = await import("../../../__tests__/support/mxc-staging-parent.js");
  return {
    ...await importOriginal<typeof import("../../../permissions/mxc-runtime-root.js")>(),
    mxcStagingParent: () => SYNTHETIC_MXC_STAGING_PARENT,
  };
});
vi.mock("../../../permissions/confined-child.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../permissions/confined-child.js")>()),
  spawnConfinedChild,
  spawnMxcConfinedChild: spawnNativeChild,
}));


/** Counts effective releases: production calls `release` on both `exit` and `close`. */
const grant = vi.hoisted(() => ({ acquired: 0, released: 0 }));

const sandboxHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../../permissions/sandbox-process-home.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../permissions/sandbox-process-home.js")>()),
  createSandboxProcessHome: () => ({ path: sandboxHome.path, env: { HOME: sandboxHome.path }, cleanup: () => undefined }),
}));

const loopback = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock("../child-loopback-link.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../child-loopback-link.js")>()),
  connectToAnnouncedChild: async () => loopback.channel,
}));

import { windowsSubstrateFor } from "../../../boot/steps/windows-sandbox-plan.js";
import { __resetWindowsSandboxSubstrateForTest, setPluginWorkerConfinementRequestedAtBoot, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../../shared/ave-home.js";
import { ExtensionStartConsentRequiredError } from "../../../permissions/extension-start-consent.js";
import { afterQueuedCallbacks, deferred } from "../../../__tests__/support/deferred.js";
import { admittedMxcChild, nativePluginLaunch } from "../../../__tests__/support/mxc-plugin-launch.js";
import { consumePluginChildInput } from "../../../__tests__/support/plugin-child-input.js";
import { frameMessage, StdioFrameDecoder } from "../../../mcp/stdio-framing.js";
import { MxcProcessCleanupError } from "../../../permissions/mxc-extension-errors.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import type { PluginHostApi, PluginManifest, PluginRuntimeContext } from "../../types.js";
import { FRAME_BYTES_MAX, HOST_PROTOCOL_VERSION } from "../host-api-wire.js";
import { createOutOfProcessPluginFactory, type OutOfProcessPluginSpec, wasEndedAtStopLimit } from "../out-of-process-plugin.js";
import { PluginChildTerminationUnverifiedError } from "../plugin-child-transport.js";
import { PLUGIN_INSTANCE_METHODS } from "../plugin-instance-wire.js";

const PLUGIN_ID = "holderprobe";
const MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: "Holder Probe",
  version: "1.0.0",
  entry: "dist/plugin.js",
  requires: { hostProtocol: HOST_PROTOCOL_VERSION },
  description: "a plugin whose child only constructs",
  tools: [],
};

/** The child end of the protocol: answers `construct` and ignores EOF, so only termination or its own exit ends it. */
function childPipes(lifecycleHooks: readonly string[] = []): { hostToChild: PassThrough; childToHost: PassThrough } {
  const hostToChild = new PassThrough();
  const childToHost = new PassThrough();
  const decoder = new StdioFrameDecoder(FRAME_BYTES_MAX);
  consumePluginChildInput(hostToChild, childToHost).on("data", (chunk: Buffer) => {
    for (const message of decoder.push(chunk)) {
      if (message.method !== PLUGIN_INSTANCE_METHODS.construct) continue;
      childToHost.write(frameMessage({
        jsonrpc: "2.0",
        id: message.id,
        result: { implementedToolNames: [], servesUiResources: false, lifecycleHooks, pluginProtocol: { requires: [] } },
      }));
    }
  });
  return { hostToChild, childToHost };
}

function registration() {
  const holder = {
    assertCurrent: vi.fn(),
    terminating: vi.fn(() => void events.push("terminating")),
    dispose: vi.fn(() => void events.push("registration released")),
    quarantine: vi.fn((_reason: string) => void events.push("registration quarantined")),
  };
  const register = vi.fn(() => {
    events.push("registration acquired");
    return holder;
  });
  return { holder, register };
}

/** Observe how stop settles without leaving its rejection unhandled; `outcome` is the rejection, or undefined. */
function track(stopping: unknown): { readonly settled: () => boolean; readonly outcome: Promise<unknown> } {
  let settled = false;
  const outcome = Promise.resolve(stopping).then(
    () => void events.push("stop resolved"),
    (error: unknown) => {
      events.push("stop rejected");
      return error;
    },
  ).finally(() => {
    settled = true;
  });
  return { settled: () => settled, outcome };
}

/** Let stop arm its EOF grace, run it out, and let the teardown it starts settle as far as it can. */
async function runOutStopGrace(): Promise<void> {
  await afterQueuedCallbacks();
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginShutdownKillGraceMs);
  await afterQueuedCallbacks();
}

let root = "";
let previousAveHome: string | undefined;

function runtimeContext(layout: { pluginRoot: string; pluginDataDir: string; pluginSocketDir: string }): PluginRuntimeContext {
  const hostApi = {
    config: { get: () => undefined, set: async () => undefined, onChange: () => () => undefined },
  } as unknown as PluginHostApi;
  return {
    pluginId: PLUGIN_ID,
    ...layout,
    hostRoot: join(root, "app"),
    userHome: join(root, "example"),
    aveHome: join(root, "ave"),
    config: {},
    hostApi,
  };
}

function spec(overrides: Partial<OutOfProcessPluginSpec>): OutOfProcessPluginSpec {
  return {
    manifest: MANIFEST,
    launch: { kind: "entry", entryPath: join(root, "never-imported.mjs") },
    childEntryPath: join(root, "child-entry.js"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  root = mkdtempSync(join(tmpdir(), "oop-holder-release-"));
  previousAveHome = process.env.AVE_HOME;
});

afterEach(() => {
  events.length = 0;
  grant.acquired = 0;
  grant.released = 0;
  loopback.channel = undefined;
  spawnConfinedChild.mockReset();
  spawnNativeChild.mockReset();
  dispatchManaged.mockReset();
  if (previousAveHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = previousAveHome;
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

/** The sandboxed Windows launch holds a filesystem grant for the child's lifetime; only Windows takes that path. */
it.runIf(process.platform === "win32")("keeps ordinary plugin entry consent with typed container absence and missing release evidence", async () => {
  setPluginWorkerConfinementRequestedAtBoot(true);
  setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: root, sid: "S-1-5-21-1000" });
  setWindowsSandboxSubstrate(windowsSubstrateFor({
    shellRequested: false, workerRequested: true, windowsBuild: null,
    mxc: { state: "unavailable", reason: "container-unavailable", containerBackendAbsent: true },
  }, "none"));
  const takeExtensionStart = vi.fn(() => undefined);
  try {
    const factory = createOutOfProcessPluginFactory(spec({ takeExtensionStart }));
    const context = runtimeContext({
      pluginRoot: join(root, "plugin"), pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets"),
    });
    const error = await Promise.resolve(factory(context)).catch((failure: unknown) => failure);

    expect(takeExtensionStart).toHaveBeenCalledOnce();
    expect(spawnConfinedChild).not.toHaveBeenCalled();
    expect(spawnNativeChild).not.toHaveBeenCalled();
    expect(dispatchManaged).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(ExtensionStartConsentRequiredError);
    expect(error).toMatchObject({ unconfinedCause: "no-backend" });
  } finally {
    setPluginWorkerConfinementRequestedAtBoot(false);
    _resetAveHomePrivacyForTest();
    __resetWindowsSandboxSubstrateForTest();
  }
});

it.runIf(process.platform === "win32")("uses the ordinary boundary and framed protocol for a verified Windows limitation", async () => {
  const { MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } = await import("../../../permissions/mxc-extension-errors.js");
  const denied = join(root, "protected");
  const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(denied, root),
    [{ denied, grant: root, kind: "required-protected-name", denyRows: [], identities: [] }]);
  const prepareMxcChild = vi.fn(async () => { throw limitation; });
  const { register } = registration();
  const onChildSpawned = vi.fn();
  const pipes = childPipes();
  const exit = deferred<{ kind: "verified"; code: number }>();
  const stop = vi.fn(async () => {
    const outcome = { kind: "verified" as const, code: 0 };
    exit.resolve(outcome);
    return outcome;
  });
  dispatchManaged.mockResolvedValue({ route: "ordinary-windows", process: {
    pid: 42, stdin: pipes.hostToChild, stdout: pipes.childToHost, stderr: new PassThrough(), exit: exit.promise, stop,
  } });
  const pluginRoot = join(root, "plugin");
  const factory = createOutOfProcessPluginFactory(spec({ prepareMxcChild, registerSandboxEnvelope: register, onChildSpawned }));
  const instance = await factory(runtimeContext({ pluginRoot, pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets") }));
  try {
    expect(dispatchManaged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "plugin-child" }), expect.objectContaining({ cwd: pluginRoot }));
    expect(onChildSpawned).toHaveBeenCalledWith("unconfined");
    expect(spawnConfinedChild).not.toHaveBeenCalled();
    expect(spawnNativeChild).not.toHaveBeenCalled();
  } finally {
    const stopping = track(instance.stop?.());
    await runOutStopGrace();
    expect(await stopping.outcome).toBeUndefined();
  }
});

it.runIf(process.platform === "win32")("starts a development build's plugin child from the staged runtime, never the checkout's", async () => {
  const { MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } = await import("../../../permissions/mxc-extension-errors.js");
  const { _resetMxcDevHolderHostForTest, setMxcDevHolderHost } = await import("../../../permissions/mxc-holder-host.js");
  const denied = join(root, "protected");
  const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(denied, root),
    [{ denied, grant: root, kind: "required-protected-name", denyRows: [], identities: [] }]);
  const staged = join(root, "home", "runtime", "mxc-dev-holder", "0".repeat(32));
  const pluginChildEntry = join(staged, "resources", "app.asar.unpacked", "app-0123456789abcdef", "dist", "src", "main", "plugin-child-main.js");
  setMxcDevHolderHost({ executable: join(staged, "electron.exe"), resources: join(staged, "resources"), home: join(root, "home"),
    supervisorEntry: join(dirname(pluginChildEntry), "mxc-extension-supervisor.js"), entries: { "plugin-child-main.js": pluginChildEntry } });
  dispatchManaged.mockRejectedValueOnce(new Error("stop after the definition"));
  try {
    const factory = createOutOfProcessPluginFactory(spec({ childEntryPath: join(root, "plugin-child-main.js"),
      prepareMxcChild: async () => { throw limitation; }, registerSandboxEnvelope: registration().register }));
    await expect(factory(runtimeContext({
      pluginRoot: join(root, "plugin"), pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets"),
    }))).rejects.toThrow("stop after the definition");
    expect(dispatchManaged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "plugin-child" }),
      expect.objectContaining({ args: [pluginChildEntry], scripts: [pluginChildEntry, join(root, "never-imported.mjs")] }));
  } finally {
    _resetMxcDevHolderHostForTest();
  }
});

it.runIf(process.platform === "win32")("retains the plugin lifecycle quarantine after trusted startup cleanup is unverified", async () => {
  const { MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } = await import("../../../permissions/mxc-extension-errors.js");
  const denied = join(root, "protected");
  const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(denied, root),
    [{ denied, grant: root, kind: "required-protected-name", denyRows: [], identities: [] }]);
  const prepareMxcChild = vi.fn<NonNullable<OutOfProcessPluginSpec["prepareMxcChild"]>>()
    .mockRejectedValueOnce(limitation)
    .mockImplementation(async () => nativePluginLaunch());
  const { holder, register } = registration();
  const registerSandboxEnvelope = () => {
    if (holder.quarantine.mock.calls.length > 0) throw Object.assign(new Error("Plugin lifecycle quarantined"), {
      code: "plugin-lifecycle-quarantined",
    });
    return register();
  };
  const failure = new MxcProcessCleanupError("Windows extension job cleanup was not confirmed");
  dispatchManaged.mockRejectedValueOnce(failure);
  spawnNativeChild.mockRejectedValueOnce(new Error("Unexpected MXC replacement"));
  const context = runtimeContext({
    pluginRoot: join(root, "plugin"), pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets"),
  });
  const factory = createOutOfProcessPluginFactory(spec({ prepareMxcChild, registerSandboxEnvelope }));
  const firstFailure = await Promise.resolve(factory(context)).catch((error: unknown) => error);
  await expect(factory(context)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
  expect(firstFailure).toMatchObject({ code: "plugin-child-termination-unverified", cause: failure });
  expect(holder.quarantine).toHaveBeenCalledOnce();
  expect(holder.dispose).not.toHaveBeenCalled();
  expect(dispatchManaged).toHaveBeenCalledOnce();
  expect(prepareMxcChild).toHaveBeenCalledOnce();
  expect(spawnNativeChild).not.toHaveBeenCalled();
});

it.each(["verified", "unconfirmed"] as const)("settles a stop that passed its limit on the ordinary Windows route by the %s end of its job", async (kind) => {
  const { MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } = await import("../../../permissions/mxc-extension-errors.js");
  const denied = join(root, "protected");
  const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(denied, root),
    [{ denied, grant: root, kind: "required-protected-name", denyRows: [], identities: [] }]);
  const pipes = childPipes(["stop"]);
  const exit = deferred<{ kind: "verified"; code: number } | { kind: "unconfirmed" }>();
  const stop = vi.fn(() => exit.promise);
  dispatchManaged.mockResolvedValue({ route: "ordinary-windows", process: {
    pid: 42, stdin: pipes.hostToChild, stdout: pipes.childToHost, stderr: new PassThrough(), exit: exit.promise, stop,
  } });
  const { holder, register } = registration();
  const factory = createOutOfProcessPluginFactory(spec({
    prepareMxcChild: async () => { throw limitation; }, registerSandboxEnvelope: register,
  }));
  const instance = await factory(runtimeContext({
    pluginRoot: join(root, "plugin"), pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets"),
  }));
  const stopping = track(instance.stop?.());
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs);
  expect(stop).toHaveBeenCalledOnce();
  expect(stopping.settled()).toBe(false);
  expect(holder.dispose).not.toHaveBeenCalled();
  exit.resolve(kind === "verified" ? { kind, code: 0 } : { kind });
  const failure = await stopping.outcome;
  if (kind === "verified") {
    expect(failure).toBeUndefined();
    expect(holder.dispose).toHaveBeenCalledOnce();
    expect(holder.quarantine).not.toHaveBeenCalled();
  } else {
    expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
    expect(holder.quarantine).toHaveBeenCalledWith((failure as Error).message);
    expect(holder.dispose).not.toHaveBeenCalled();
  }
  expect(spawnNativeChild).not.toHaveBeenCalled();
});

it("keeps the stop limit as a failure for a container child", async () => {
  const pipes = childPipes(["stop"]);
  const completion = deferred<{ exitCode: number; timedOut: boolean }>();
  spawnNativeChild.mockResolvedValue(admittedMxcChild({
    id: 42, stdin: pipes.hostToChild, stdout: pipes.childToHost, stderr: new PassThrough(),
    completion: completion.promise,
    dispose: async () => { completion.resolve({ exitCode: 0, timedOut: false }); },
  } as never, vi.fn(async () => {})));
  const { register } = registration();
  const factory = createOutOfProcessPluginFactory(spec({
    prepareMxcChild: async () => nativePluginLaunch(), registerSandboxEnvelope: register,
  }));
  const instance = await factory(runtimeContext({
    pluginRoot: join(root, "plugin"), pluginDataDir: join(root, "data"), pluginSocketDir: join(root, "sockets"),
  }));
  const stopping = track(instance.stop?.());
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs);
  await runOutStopGrace();
  expect(await stopping.outcome).toMatchObject({ message: /call .* exceeded \d+ms/ });
  expect(wasEndedAtStopLimit(instance)).toBe(false);
});

describe("a stopped native child whose exit cannot be verified", () => {
  it("quarantines its registration instead of releasing it, and the failure reaches stop rather than going unhandled", async () => {
    const pipes = childPipes();
    let rejectDisposal!: (error: unknown) => void;
    const disposal = new Promise<void>((_resolve, reject) => {
      rejectDisposal = reject;
    });
    // Teardown may reject disposal before the native child has requested it.
    void disposal.catch(() => {});
    const disposalFailure = new MxcProcessCleanupError("Termination unverified");
    const completion = deferred<{ exitCode: number; timedOut: boolean }>();
    const dispose = vi.fn(() => {
      events.push("dispose requested");
      return disposal;
    });
    const admittedRelease = vi.fn(async () => {});
    spawnNativeChild.mockResolvedValue(admittedMxcChild({
      id: 42, stdin: pipes.hostToChild, stdout: pipes.childToHost, stderr: new PassThrough(),
      completion: completion.promise, dispose,
    } as never, admittedRelease));
    const launchRelease = vi.fn();
    const { holder, register } = registration();
    const factory = createOutOfProcessPluginFactory(spec({
      prepareMxcChild: async () => nativePluginLaunch({ release: launchRelease }),
      registerSandboxEnvelope: register,
    }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let stop: ReturnType<typeof track> | undefined;
    try {
      const instance = await factory(runtimeContext({
        pluginRoot: join(root, "plugin"),
        pluginDataDir: join(root, "data"),
        pluginSocketDir: join(root, "sockets"),
      }));
      stop = track(instance.stop?.());
      await runOutStopGrace();
      expect(events).toEqual(["registration acquired", "terminating", "dispose requested"]);
      expect(stop.settled()).toBe(false);

      rejectDisposal(disposalFailure);
      const failure = await stop.outcome;
      await afterQueuedCallbacks();
      expect(failure).toBeInstanceOf(PluginChildTerminationUnverifiedError);
      expect(holder.dispose).not.toHaveBeenCalled();
      expect(holder.quarantine).toHaveBeenCalledWith((failure as Error).message);
      // The factory's own exit watcher quarantines as well, in either order with the stop path's.
      expect(events.filter((event) => event !== "registration quarantined"))
        .toEqual(["registration acquired", "terminating", "dispose requested", "stop rejected"]);
      expect(events.indexOf("registration quarantined")).toBeGreaterThan(events.indexOf("dispose requested"));
      expect(launchRelease).not.toHaveBeenCalled();
      expect(admittedRelease).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      rejectDisposal(disposalFailure);
      completion.resolve({ exitCode: 1, timedOut: false });
      await stop?.outcome;
      await afterQueuedCallbacks();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
