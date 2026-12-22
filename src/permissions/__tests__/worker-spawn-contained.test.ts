// The container route for plugin workers: one holder per run, never the account grant path. A changed grant is a new
// run; in-flight calls of the ended one are refused, never replayed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { deferred } from "../../__tests__/support/deferred.js";
import { resolvePluginPaths } from "../../plugins/plugin-paths.js";
import { PLUGIN_WORKER_STATE_DIR_NAME } from "../../plugins/plugin-storage-layout.js";
import type { MxcConfinedChildSpawn } from "../confined-child.js";
import { DependencySealMismatchError, MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { registerMxcHolderLifetime, registerMxcPluginChildHolder } from "../mxc-holder-lifetime.js";

interface FakeHolder {
  readonly input: Record<string, unknown>;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly release: ReturnType<typeof vi.fn>;
  finishRelease(error?: Error): void;
}

const holders: FakeHolder[] = [];
const holder = (index: number): FakeHolder => {
  const found = holders[index];
  if (!found) throw new Error(`no holder ${index}`);
  return found;
};
let selected = true;
let startFailure: Error | undefined;
const spawnMxcBundledHolder = vi.fn(async (input: Record<string, unknown>) => {
  if (startFailure) throw startFailure;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  let complete!: (result: { exitCode: number; timedOut: boolean }) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => { complete = resolve; });
  const released = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  const release = vi.fn(() => released);
  const holder: FakeHolder = {
    input, stdin, stdout, stderr, release,
    finishRelease(error) {
      if (error) return settle.reject(error);
      stdout.end();
      stderr.end();
      complete({ exitCode: 0, timedOut: false });
      settle.resolve();
    },
  };
  holders.push(holder);
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf-8").split("\n").filter(Boolean)) {
      const frame = JSON.parse(line) as { method?: string };
      if (frame.method === "$/ai.agent-connector.ave/hello") {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocol: "ave-worker-stdio-control", version: "1" } })}\n`);
      }
    }
  });
  return { process: { id: 4242, stdin, stdout, stderr, completion }, confinement: "windows-mxc", release, quarantined: false };
});
vi.mock("../../sandbox/wrap-bundled-command.js", () => ({
  isMxcExtensionBackendSelected: () => selected,
  spawnMxcBundledHolder: (input: Record<string, unknown>) => spawnMxcBundledHolder(input),
}));

const accountRoute = {
  startWindowsAclGrantHolder: vi.fn(() => { throw new Error("account grant holder reached"); }),
  grantWindowsWorkerFilesystemAccess: vi.fn(() => { throw new Error("account grant reached"); }),
  spawnConfinedChild: vi.fn(() => { throw new Error("account launcher reached"); }),
};
vi.mock("../confined-child.js", () => ({ spawnConfinedChild: () => accountRoute.spawnConfinedChild(), assertMxcDescendantOutsideParent: () => {} }));
vi.mock("../os-sandbox.js", async (importOriginal) => ({
  // Under a selected container plan the legacy guard refuses; the route may not consult it.
  assertExtensionStartAllowed: () => { if (selected) throw new Error("legacy guard consulted"); },
  cleanupSandboxAfterCommand: async () => {},
  grantWindowsWorkerFilesystemAccess: () => accountRoute.grantWindowsWorkerFilesystemAccess(),
  pluginGrantPathsBeyondOwnRoots: (await importOriginal<typeof import("../os-sandbox.js")>()).pluginGrantPathsBeyondOwnRoots,
}));
const marks = { mark: vi.fn(), unmark: vi.fn() };
vi.mock("../sandbox-capability.js", () => ({
  markPluginWorkerWrapped: (...ids: unknown[]) => marks.mark(...ids),
  unmarkPluginWorkerWrapped: (...ids: unknown[]) => marks.unmark(...ids),
}));
vi.mock("../../main/managed-child-processes.js", () => ({
  assertManagedChildProcessAdmissionOpen: () => {},
  trackManagedChildProcess: () => () => {},
}));

import { runWithWindowsMxcWorkerParent, withWorkerCommand, __resetActiveWrappedWorkersForTest, spawnWorker, waitForPluginWorkersStopped, WorkerAlreadyRunningError } from "../worker-spawn.js";

const platform = process.platform;
beforeAll(() => { Object.defineProperty(process, "platform", { value: "win32" }); });
afterAll(() => { Object.defineProperty(process, "platform", { value: platform }); });
const pluginChild = (): MxcConfinedChildSpawn => ({ confinement: "windows-mxc" }) as MxcConfinedChildSpawn;
let parent: MxcConfinedChildSpawn;
let withdrawParent: () => void = () => {};
beforeEach(() => {
  holders.length = 0;
  selected = true;
  startFailure = undefined;
  vi.clearAllMocks();
  __resetActiveWrappedWorkersForTest();
  withdrawParent();
  parent = pluginChild();
  withdrawParent = registerMxcPluginChildHolder("example-plugin", parent, () => true);
});

const spec = (write: string) => ({
  pluginId: "example-plugin",
  workerId: "indexer",
  command: "D:\\payload\\worker.exe",
  args: ["--serve"],
  env: { EXAMPLE_MODE: "1" },
  allowReadPaths: ["D:\\payload"],
  allowWritePaths: [write],
});

describe("contained plugin worker", () => {
  it("keeps the host binding across review and launches only in the caller's holder", async () => {
    const dependency = await import("../sealed-dependency-worker.js");
    const image = "D:\\sealed\\bin\\tool.exe";
    const binding = { assertBound: vi.fn(), pin: { image, root: dirname(image) } };
    const select = vi.spyOn(dependency, "resolveDependencyCommand").mockResolvedValue(
      binding as unknown as Awaited<ReturnType<typeof dependency.resolveDependencyCommand>>,
    );
    const command = { dependency: "tool", executable: "tool" };
    const request = { command, control: "output-only-v1" as const, workerId: "indexer" };
    const launch = () => withWorkerCommand("example-plugin", {}, request, async resolved => {
      await Promise.resolve();
      expect(resolved.command).toBe(image);
      return spawnWorker({ ...resolved, pluginId: "example-plugin" });
    });
    try {
      await expect(launch()).rejects.toThrow(/confined dependency worker/);
      await runWithWindowsMxcWorkerParent(parent, launch);
      expect(binding.assertBound).toHaveBeenCalledWith("example-plugin", image);
      expect(holder(0).input).toMatchObject({ command: image, dependency: binding, allowWrite: [] });
      expect(holder(0).input).not.toHaveProperty("posixDependency");
    } finally {
      select.mockRestore();
    }
  });

  it("preserves the supervisor cleanup error and reservation when a seal refusal is wrapped", async () => {
    const image = "D:\\sealed\\bin\\tool.exe";
    const binding = { assertBound: vi.fn(), pin: { image, root: dirname(image) } };
    const launch = () => runWithWindowsMxcWorkerParent(parent, () => spawnWorker({
      pluginId: "example-plugin", workerId: "indexer", command: image, control: "output-only-v1",
    }), undefined, undefined, binding as unknown as import("../sealed-dependency-worker.js").WindowsDependencyWorker);
    startFailure = new MxcProcessCleanupError("Cleanup unverified", {
      cause: new AggregateError([new DependencySealMismatchError(), new Error("release")]),
    });
    await expect(launch()).rejects.toBe(startFailure);
    await expect(launch()).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
    expect(spawnMxcBundledHolder).toHaveBeenCalledOnce();
  });

  it("starts in its own holder with the spec's grants and never reaches the account route", async () => {
    const worker = await spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" });

    expect(holders).toHaveLength(1);
    expect(holder(0).input).toMatchObject({
      label: "worker:example-plugin:indexer",
      command: "D:\\payload\\worker.exe",
      args: ["--serve"],
      holderEnv: { EXAMPLE_MODE: "1" },
      allowRead: ["D:\\payload"],
      allowWrite: ["D:\\work\\a"],
      ownedReadRoots: ["D:\\payload"],
      egressOwner: { kind: "worker", role: "worker", pluginId: "example-plugin", instanceId: "indexer" },
      workerTransport: "output-only-v1",
    });
    expect(worker.pid).toBe(4242);
    expect(marks.mark).toHaveBeenCalledWith("example-plugin", "indexer");
    for (const reached of Object.values(accountRoute)) expect(reached).not.toHaveBeenCalled();
  });

  it("hands the holder the host's floor pierces, and none for a worker whose host names none", async () => {
    await spawnWorker({ ...spec("D:\\work\\a"), allowReadPaths: ["D:\\payload", "D:\\shared\\catalog"],
      floorPierces: ["D:\\shared\\catalog"], control: "output-only-v1" });
    expect(holder(0).input).toMatchObject({ allowRead: ["D:\\payload", "D:\\shared\\catalog"], floorPierces: ["D:\\shared\\catalog"] });

    await spawnWorker({ ...spec("D:\\work\\b"), workerId: "other", control: "output-only-v1" });
    expect(holder(1).input).not.toHaveProperty("floorPierces");
  });

  it("refuses a declared grant inside another plugin's storage or at a plugin root, and admits the plugin's own", async () => {
    const { pluginsRoot, cacheRoot } = resolvePluginPaths();
    const start = (read: string[], write: string[]) => spawnWorker({ ...spec("D:\\work\\a"), allowReadPaths: read, allowWritePaths: write, control: "output-only-v1" });
    for (const [read, write] of [
      [[join(pluginsRoot, "other-plugin", "data")], []],
      [[join(cacheRoot, "other-plugin")], []],
      [[], [join(pluginsRoot, "other-plugin")]],
      [[pluginsRoot], []],
      [[dirname(pluginsRoot)], []],
    ] as const) {
      await expect(start([...read], [...write])).rejects.toThrow("refusing a container grant beyond the plugin's own roots");
    }
    expect(spawnMxcBundledHolder).not.toHaveBeenCalled();
    // A refused declaration leaves no state directory behind.
    await expect(spawnWorker({ ...spec("D:/work/a"), workerId: "refused", stateDirectory: true, allowReadPaths: [pluginsRoot], control: "output-only-v1" }))
      .rejects.toThrow("refusing a container grant beyond the plugin's own roots");
    expect(existsSync(join(pluginsRoot, "example-plugin", PLUGIN_WORKER_STATE_DIR_NAME, "refused"))).toBe(false);

    // The refusals reserved nothing: the same identity starts with its own install and cache.
    await start([join(pluginsRoot, "example-plugin", "dist"), join(cacheRoot, "example-plugin")], [join(pluginsRoot, "example-plugin", "data")]);
    expect(holders).toHaveLength(1);
  });

  it.runIf(platform === "win32")("holds verbatim and device spellings of plugin storage to the same roots", async () => {
    const { pluginsRoot } = resolvePluginPaths();
    const start = (read: string) => spawnWorker({ ...spec("D:\\work\\a"), allowReadPaths: [read], control: "output-only-v1" });
    const other = join(pluginsRoot, "other-plugin");
    for (const read of [`\\\\?\\${other}`, `\\\\.\\${other}`, `//?/${other}`, `\\\\?\\${dirname(pluginsRoot)}`, `\\\\.\\${pluginsRoot.slice(0, 2)}`, `\\??\\${other}`,
      `${pluginsRoot}.`, `${pluginsRoot} `, join(`${pluginsRoot}.`, "other-plugin"), join(dirname(pluginsRoot), "PLUGIN~1"), `${other}.`,
      `${pluginsRoot}::$INDEX_ALLOCATION\\other-plugin`]) {
      await expect(start(read), read).rejects.toThrow("refusing a container grant beyond the plugin's own roots");
    }
    await start(`\\\\?\\${join(pluginsRoot, "example-plugin", "dist")}`);
    expect(holders).toHaveLength(1);

    // A verbatim Ave home spells the roots the same way the grants are compared.
    const home = process.env.AVE_HOME;
    process.env.AVE_HOME = `\\\\?\\${home}`;
    try {
      await expect(start(`\\\\?\\${other}`)).rejects.toThrow("refusing a container grant beyond the plugin's own roots");
    } finally {
      process.env.AVE_HOME = home;
    }
  });

  it("reads a folder named `..x` as a child, not a parent", async () => {
    const { pluginsRoot } = resolvePluginPaths();
    const start = (workerId: string, read: string) => spawnWorker({ ...spec("D:\\work\\a"), workerId, allowReadPaths: [read], control: "output-only-v1" });
    await expect(start("sibling", join(pluginsRoot, "..other-plugin"))).rejects.toThrow("refusing a container grant beyond the plugin's own roots");
    await start("own", join(pluginsRoot, "example-plugin", "..data"));
    await start("outside", join(dirname(pluginsRoot), "..plugins"));
    expect(holders).toHaveLength(2);
  });

  it("ends the run on stop: in-flight calls are refused, the exit is reported, and changed grants start a new holder", async () => {
    const worker = await spawnWorker({ ...spec("D:\\work\\a"), control: "stdio-control-v1" });
    const exits: unknown[] = [];
    worker.onExit((info) => exits.push(info));
    const inFlight = worker.request("slow", {});
    const refused = expect(inFlight).rejects.toMatchObject({ code: "worker-incarnation-ended" });

    let stopped = false;
    const stopBarrier = waitForPluginWorkersStopped("example-plugin").then(() => { stopped = true; });
    worker.stop();
    await refused;
    expect(holder(0).release).toHaveBeenCalledTimes(1);
    // Still stopping: the identity is not free, so the new grants cannot start beside the old run.
    await expect(spawnWorker({ ...spec("D:\\work\\b"), control: "stdio-control-v1" })).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
    expect(holders).toHaveLength(1);
    // Drained output is not an exit: nothing is reported while termination is unverified.
    holder(0).stdout.end();
    holder(0).stderr.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(exits).toEqual([]);
    expect(stopped).toBe(false);

    holder(0).finishRelease();
    await stopBarrier;
    expect(stopped).toBe(true);
    await vi.waitFor(() => expect(exits).toEqual([{ code: 0, signal: null, reason: "stopped" }]));
    expect(marks.unmark).toHaveBeenCalledWith("example-plugin", "indexer");
    await expect(worker.request("late", {})).rejects.toMatchObject({ code: "worker-incarnation-ended" });

    const next = await spawnWorker({ ...spec("D:\\work\\b"), control: "stdio-control-v1" });
    expect(holders).toHaveLength(2);
    expect(holder(1).input.allowWrite).toEqual(["D:\\work\\b"]);
    expect(holder(1).stdin).not.toBe(holder(0).stdin);
    next.stop();
    holder(1).finishRelease();
  });

  it("refuses a respawn after an unverified termination", async () => {
    const worker = await spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" });
    worker.stop();
    holder(0).finishRelease(new Error("termination unverified"));
    await vi.waitFor(() => expect(marks.unmark).toHaveBeenCalled());

    await expect(spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" })).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
    expect(holders).toHaveLength(1);
  });

  it("frees the worker identity once its retiring parent verifies release", async () => {
    const parentRelease = deferred<void>();
    withdrawParent();
    const retiringParent = { ...parent, released: parentRelease.promise };
    withdrawParent = registerMxcPluginChildHolder("example-plugin", retiringParent, () => true);
    const request = { ...spec("D:\\work\\a"), control: "output-only-v1" as const };
    const worker = await spawnWorker(request);
    worker.stop();
    holder(0).finishRelease(new MxcProcessCleanupError("Worker release has no proof yet"));
    await vi.waitFor(() => expect(marks.unmark).toHaveBeenCalled());
    await expect(spawnWorker(request)).rejects.toBeInstanceOf(WorkerAlreadyRunningError);

    holder(0).release.mockResolvedValueOnce(undefined);
    withdrawParent();
    parentRelease.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(holder(0).release).toHaveBeenCalledTimes(2);
    withdrawParent = registerMxcPluginChildHolder("example-plugin", parent, () => true);
    const replacement = await spawnWorker(request);
    replacement.stop();
    holder(1).finishRelease();
  });

  it("keeps the identity reserved when startup cleanup is unverified, and frees it on any other refusal", async () => {
    startFailure = new Error("refused before creation");
    await expect(spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" })).rejects.toThrow("refused before creation");
    startFailure = Object.assign(Object.create(MxcProcessCleanupError.prototype) as Error, { message: "cleanup unverified" });
    await expect(spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" })).rejects.toBeInstanceOf(MxcProcessCleanupError);
    startFailure = undefined;
    await expect(spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" })).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
    for (const reached of Object.values(accountRoute)) expect(reached).not.toHaveBeenCalled();
  });

  it("releases a failed-start reservation only when the registered lifetime verifies", async () => {
    const cleanupError = new MxcProcessCleanupError("Worker startup cleanup is unverified");
    const lifetime = registerMxcHolderLifetime("starting worker", vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(cleanupError).mockResolvedValue(undefined));
    const request = { ...spec("D:\\work\\a"), control: "output-only-v1" as const };
    spawnMxcBundledHolder.mockImplementationOnce(async input => {
      const registered = input.onLifetimeRegistered as (released: Promise<void>) => void;
      registered(lifetime.released);
      await lifetime.release();
      throw new Error("Worker startup was cancelled");
    });
    await expect(spawnWorker(request)).rejects.toBeInstanceOf(MxcProcessCleanupError);

    withdrawParent();
    const replacementParent = pluginChild();
    withdrawParent = registerMxcPluginChildHolder("example-plugin", replacementParent, () => true);
    await expect(spawnWorker(request)).rejects.toBeInstanceOf(WorkerAlreadyRunningError);
    expect(spawnMxcBundledHolder).toHaveBeenCalledOnce();

    await lifetime.retryRelease();
    const replacement = await spawnWorker(request);
    expect(holder(0).input.parent).toBe(replacementParent);
    replacement.stop();
    holder(0).finishRelease();
  });

  it("refuses worker confinement without a selected holder when a live parent exists", async () => {
    selected = false;
    await expect(spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" })).rejects.toThrow("A container worker requires its container entry");
    expect(spawnMxcBundledHolder).not.toHaveBeenCalled();
    expect(marks.mark).not.toHaveBeenCalled();
    for (const reached of Object.values(accountRoute)) expect(reached).not.toHaveBeenCalled();
  });
});

describe("contained worker parent binding", () => {
  const start = () => spawnWorker({ ...spec("D:\\work\\a"), control: "output-only-v1" });

  it("binds the worker's holder to its plugin's live container process", async () => {
    await start();
    expect(holder(0).input.parent).toBe(parent);
  });

  it("refuses a worker whose plugin has no live container process, and starts it on no other route", async () => {
    withdrawParent();
    await expect(start()).rejects.toThrow("refusing a container worker whose plugin has no live container process");
    // Another plugin's process is never a parent.
    const other = registerMxcPluginChildHolder("other-plugin", pluginChild(), () => true);
    await expect(start()).rejects.toThrow("no live container process");
    other();
    expect(spawnMxcBundledHolder).not.toHaveBeenCalled();
    expect(marks.mark).not.toHaveBeenCalled();
    for (const reached of Object.values(accountRoute)) expect(reached).not.toHaveBeenCalled();
  });

  it("binds to the replacement incarnation, which the ended one's late withdrawal does not remove", async () => {
    const replacement = pluginChild();
    const withdrawReplacement = registerMxcPluginChildHolder("example-plugin", replacement, () => true);
    withdrawParent();
    await start();
    expect(holder(0).input.parent).toBe(replacement);
    withdrawReplacement();
  });

  it("keeps the incarnation it was admitted under when the plugin's process is replaced during startup", async () => {
    const starting = spawnWorker({ ...spec("D:\\work\\a"), stateDirectory: true, control: "output-only-v1" });
    withdrawParent();
    const withdrawReplacement = registerMxcPluginChildHolder("example-plugin", pluginChild(), () => true);
    await starting;
    expect(holder(0).input.parent).toBe(parent);
    withdrawReplacement();
  });
});
