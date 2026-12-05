// A contained worker under a live plugin child parent, with the egress lease and native process simulated.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { PassThrough } from "node:stream";

const state = vi.hoisted(() => ({ plan: undefined as unknown, holdCompletion: false, denyRead: [] as string[], realAdmission: false,
  openLease: vi.fn(async () => ({ url: "http://127.0.0.1:43210", port: 43210, close: async () => {} })),
  natives: [] as Array<{ label: string; filesystem: ContainerRequest["filesystem"]; dispose: ReturnType<typeof vi.fn> }> }));
// A real staging parent of this suite's own: the runtime root's is shared by every suite of a run.
vi.mock("../mxc-runtime-root.js", async (original) => ({
  ...await original<typeof import("../mxc-runtime-root.js")>(),
  mxcStagingParent: (await import("../../__tests__/support/mxc-staging-parent.js")).suiteMxcStagingParent,
}));
vi.mock("../mxc-holder-bootstrap.js", async () =>
  (await import("../../__tests__/support/mxc-supervisor.js")).mxcHolderBootstrapFixture(() => fixtureBootstrap()));
vi.mock("../asrt-sandbox.js", async (original) => {
  const actual = await original<typeof import("../asrt-sandbox.js")>();
  const { mxcPolicyModel } = await import("../../__tests__/support/mxc-policy-rows.js");
  return {
  ...actual,
  assertExtensionStartAllowed: () => {},
  runWithSandboxWritePreflight: async (_signal: AbortSignal | undefined, compose: () => unknown) => compose(),
  getDefaultSensitiveReadDenyPaths: () => [], getDefaultSensitiveWriteDenyEntries: () => [],
  admitMxcExtensionFilesystem: (...args: Parameters<typeof actual.admitMxcExtensionFilesystem>) => {
    if (state.realAdmission) return actual.admitMxcExtensionFilesystem(...args);
    const [request] = args;
    return {
      model: mxcPolicyModel({ allowRead: request.allowRead ?? [], allowWrite: request.allowWrite ?? [],
        denyRead: state.denyRead, denyWrite: [], protectedFloor: [] }),
      assertStillValid: () => {},
    };
  },
  };
});
vi.mock("../sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../sandbox-capability.js")>(),
  getExtensionBackendPlan: () => state.plan,
}));
vi.mock("../workspace-authorized-roots.js", () => ({ listAuthorizedWorkspaceRoots: () => [] }));
vi.mock("../egress-host-listener.js", () => ({
  openMxcEgressLease: state.openLease,
}));
vi.mock("../../main/managed-child-processes.js", () => ({
  assertManagedChildProcessAdmissionOpen: () => {},
  trackManagedChildProcess: () => () => {},
}));
vi.mock("../mxc-extension-process.js", () => ({
  spawnMxcExtensionProcess: async (request: ContainerRequest, options: { onOwned(owned: unknown): void; beforeSpawn(): void }) => {
    let finish!: (result: { exitCode: number; timedOut: boolean }) => void;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { mxcStartRecord } = await import("../../__tests__/support/mxc-supervisor.js");
    const native = {
      id: 4000 + state.natives.length, stdin: new PassThrough(), stdout, stderr, startEvidence: mxcStartRecord(request),
      completion: new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => { finish = resolve; }),
      diagnostics: { nodeVersion: "v0", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "owner" },
      dispose: vi.fn(async () => {
        if (state.holdCompletion) return;
        stdout.end(); stderr.end(); finish({ exitCode: 0, timedOut: false });
      }),
    };
    state.natives.push({ label: request.command, filesystem: request.filesystem, dispose: native.dispose });
    options.onOwned(native);
    options.beforeSpawn();
    return native;
  },
}));

const { planWindowsExtensionHolder } = await import("../mxc-extension-readiness.js");
const { MxcWritableDenyAncestorError } = await import("../mxc-extension-errors.js");
const { drainMxcHolderLifetimes, liveMxcPluginChildHolder } = await import("../mxc-holder-lifetime.js");
const { registerMxcReleaseGateEvidence } = await import("../mxc-extension-admission.js");
const { MXC_RELEASE_GATE_EVIDENCE, mxcFixtureBootstrapPath } = await import("../../__tests__/support/mxc-supervisor.js");
const { prepareMxcPluginChildLaunch } = await import("../../plugins/isolation/mxc-plugin-child-launch.js");
const { spawnMxcPluginChild } = await import("../../plugins/isolation/mxc-plugin-child.js");
const { resolvePluginPaths } = await import("../../plugins/plugin-paths.js");
const { aveHome } = await import("../../shared/ave-home.js");
const { removeSuiteMxcStagingParent, suiteMxcStagingParent } = await import("../../__tests__/support/mxc-staging-parent.js");
afterAll(removeSuiteMxcStagingParent);
const { buildSafeChildEnv } = await import("../../tools/safe-env.js");
const { __resetActiveWrappedWorkersForTest, spawnWorker } = await import("../worker-spawn.js");

const PLUGIN = "example-plugin";
const bootstrapRoot = (): string => join(aveHome(), "..", "native-parent-bootstrap");
const fixtureBootstrap = (): string => mxcFixtureBootstrapPath(bootstrapRoot());

// Windows path admission runs through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

describe.skipIf(process.platform !== "win32")("contained worker under a real plugin child parent", () => {
  let unregisterReleaseGate: () => void = () => {};
  const pluginRoot = (): string => join(resolvePluginPaths().pluginsRoot, PLUGIN);
  const dataDir = (): string => join(pluginRoot(), "data");
  const work = (): string => join(aveHome(), "..", "native-parent-work");
  const stagingEntries = (): string[] => {
    return readdirSync(suiteMxcStagingParent());
  };

  beforeEach(() => {
    state.plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
    state.natives.length = 0;
    state.holdCompletion = false;
    state.denyRead = [];
    state.realAdmission = false;
    state.openLease.mockClear();
    __resetActiveWrappedWorkersForTest();
    unregisterReleaseGate = registerMxcReleaseGateEvidence(MXC_RELEASE_GATE_EVIDENCE);
    mkdirSync(dirname(fixtureBootstrap()), { recursive: true });
    writeFileSync(fixtureBootstrap(), "holder bootstrap fixture");
    for (const dir of [join(pluginRoot(), "gen"), join(dataDir(), "cache"), join(dataDir(), "models"), join(pluginRoot(), "socket"), work()]) {
      mkdirSync(dir, { recursive: true });
    }
  });
  afterEach(async () => {
    await drainMxcHolderLifetimes();
    unregisterReleaseGate();
    rmSync(work(), { recursive: true, force: true });
    rmSync(bootstrapRoot(), { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const startPluginChild = async (grants: { read?: string[]; write?: string[] } = {}) => {
    const gen = join(pluginRoot(), "gen");
    const intent = { pluginId: PLUGIN, command: process.execPath, args: [join(gen, "entry.js")], cwd: gen, pluginDataDir: dataDir(),
      baseEnv: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" }),
      envelope: { read: [gen, dataDir(), join(pluginRoot(), "socket")], write: [dataDir(), join(pluginRoot(), "socket")] } };
    const launch = await prepareMxcPluginChildLaunch(intent);
    // Exercise holder admission even if an invalid grant reaches it after the planner's checks.
    return spawnMxcPluginChild({ ...launch,
      filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: [...launch.filesystemOwnership.writeRoots, ...(grants.write ?? [])] },
    }, { ...intent, floorPierces: [], envelope: {
      read: [...intent.envelope.read, ...(grants.read ?? [])], write: [...intent.envelope.write, ...(grants.write ?? [])],
    } });
  };
  const startWorker = (grants: { read?: string[]; write?: string[]; stateDirectory?: boolean } = {}, workerId = "indexer") => spawnWorker({
    pluginId: PLUGIN, workerId, command: process.execPath, control: "output-only-v1",
    allowReadPaths: grants.read ?? [work()], allowWritePaths: grants.write ?? [work()],
    ...(grants.stateDirectory === true ? { stateDirectory: true } : {}),
  });

  it.each(["plugin", "worker"] as const)("refuses machine-root writes at container admission for the %s", async producer => {
    const parent = producer === "worker" ? await startPluginChild() : undefined;
    const nativeCount = state.natives.length;
    state.openLease.mockClear();
    const machine = join(work(), "machine");
    mkdirSync(machine);
    vi.stubEnv("CommonProgramW6432", machine);
    state.realAdmission = true;
    try {
      const start = producer === "worker" ? startWorker({ write: [machine] }) : startPluginChild({ write: [machine] });
      await expect(start).rejects.toThrow(/contains machine root/);
      expect(state.openLease).not.toHaveBeenCalled();
      expect(state.natives).toHaveLength(nativeCount);
    } finally {
      parent?.link.terminate("stop");
      await parent?.waitForExit();
    }
  });

  it.each([
    "\\\\?\\C:\\fixture",
    "\\\\localhost\\C$\\fixture",
    "\\\\fixture.invalid\\share\\data",
    "\\\\.\\pipe\\fixture",
  ])("refuses a nonlocal grant at plugin holder admission (%s)", async grant => {
    state.realAdmission = true;
    await expect(startPluginChild({ read: [grant] })).rejects.toThrow(/literal local absolute path/);
    expect(state.openLease).not.toHaveBeenCalled();
    expect(state.natives).toHaveLength(0);
  });

  it("refuses a worker whose declared grants nest with its parent's writable roots, before anything is created", async () => {
    const child = await startPluginChild();
    const staged = stagingEntries();
    for (const grants of [{ write: [join(dataDir(), "cache")] }, { read: [join(dataDir(), "models")] }, { write: [pluginRoot()] }]) {
      await expect(startWorker(grants)).rejects.toThrow("refusing a container grant that nests with its plugin's container process");
    }
    expect(state.natives).toHaveLength(1);
    expect(stagingEntries()).toEqual(staged);
    child.link.terminate("stop");
    await child.waitForExit();
  });

  it("refuses a worker once its parent is gone, binds a later one to the replacement, and ends it with that parent", async () => {
    const first = await startPluginChild();
    first.link.terminate("stop");
    await first.waitForExit();
    await expect(startWorker()).rejects.toThrow("refusing a container worker whose plugin has no live container process");
    expect(state.natives).toHaveLength(1);

    const replacement = await startPluginChild();
    const worker = await startWorker();
    const exited = new Promise<unknown>((resolve) => { worker.onExit(resolve); });
    expect(state.natives).toHaveLength(3);
    const workerNative = state.natives[2];
    if (workerNative === undefined) throw new Error("the worker reached no native process");
    expect(workerNative.dispose).not.toHaveBeenCalled();
    replacement.link.terminate("stop");
    await replacement.waitForExit();
    expect(workerNative.dispose).toHaveBeenCalled();
    await exited;
  });


  it("refuses the plugin child before it can delegate a data root containing a read deny", async () => {
    const denied = join(dataDir(), "cache", "private.txt");
    writeFileSync(denied, "private");
    state.denyRead = [denied];
    const start = startPluginChild();
    await expect(start).rejects.toBeInstanceOf(MxcWritableDenyAncestorError);
    await expect(start).rejects.toMatchObject({ code: "writable-deny-ancestor", denied, grant: dataDir() });
    expect(liveMxcPluginChildHolder(PLUGIN)).toBeUndefined();
    expect(state.natives).toHaveLength(0);

    const stateDir = join(pluginRoot(), "workers", "indexer");
    await expect(startWorker({ read: [dataDir()], write: [dataDir()], stateDirectory: true }))
      .rejects.toThrow("refusing a container worker whose plugin has no live container process");
    expect(existsSync(stateDir)).toBe(false);
    expect(state.natives).toHaveLength(0);

    // Control: the same equal-root grant is admitted when no deny lies under the parent's root.
    state.denyRead = [];
    const replacement = await startPluginChild();
    const worker = await startWorker({ read: [dataDir()], write: [dataDir()], stateDirectory: true });
    const exited = new Promise<unknown>((resolve) => { worker.onExit(resolve); });
    expect(state.natives).toHaveLength(2);
    replacement.link.terminate("stop");
    await replacement.waitForExit();
    await exited;
  });
  it("refuses a worker's equal-root write while its live parent retains a direct-child deny", async () => {
    const root = dataDir();
    const denied = join(root, "private.txt");
    writeFileSync(denied, "private");
    state.denyRead = [denied];

    const child = await startPluginChild();
    const parent = liveMxcPluginChildHolder(PLUGIN);
    expect(parent).toBeDefined();
    expect(state.natives[0]?.filesystem?.readwritePaths).toContain(root);
    expect(state.natives[0]?.filesystem?.deniedPaths).toContain(denied);
    const staged = stagingEntries();
    const workerId = "equal-root-worker";
    const stateDir = join(pluginRoot(), "workers", workerId);
    expect(existsSync(stateDir)).toBe(false);

    await expect(startWorker({ read: [root], write: [root], stateDirectory: true }, workerId)).rejects.toThrow(
      "refusing a container grant that nests with its plugin's container process: Container path lies inside another live holder's writable root",
    );
    expect(liveMxcPluginChildHolder(PLUGIN)).toBe(parent);
    expect(existsSync(stateDir)).toBe(false);
    expect(stagingEntries()).toEqual(staged);
    expect(state.natives).toHaveLength(1);
    child.link.terminate("stop");
    await child.waitForExit();
  });

  it("treats a parent row 2 has released as gone, though its adapter never reported termination", async () => {
    await startPluginChild();
    const parent = liveMxcPluginChildHolder(PLUGIN);
    if (parent === undefined) throw new Error("the plugin child published no parent");
    // Release reported by row 2 alone: no exit reaches the adapter, so its withdrawal never runs.
    state.holdCompletion = true;
    await parent.release();
    await expect(startWorker()).rejects.toThrow("refusing a container worker whose plugin has no live container process");
    expect(liveMxcPluginChildHolder(PLUGIN)).toBeUndefined();
    expect(state.natives).toHaveLength(1);
  });
});
