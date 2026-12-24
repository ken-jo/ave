/** An update ends the old version's workers before the installed folder moves, and undoes that when it is refused. */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { makeTestPluginRuntime, makeTestTreeWritable, servedAgentPluginsDocument, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";
import { withPluginInstallLock } from "../../install-lifecycle.js";
import { PluginBundleLifecycle } from "../../plugin-bundle-lifecycle.js";
import { buildInstallReceipt, writeInstallReceipt } from "../../plugin-install-receipt.js";
import { createNoopHostApiForTests } from "../../runtime.js";
import { canonicalJSON } from "../../secret-access/canonical-json.js";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { flattenAgentPluginsManifest } from "../../public-contract.js";
import type { PluginHostApiIncarnation } from "../index.js";

const ID = "held-folder";

/** A worker the test ends by hand. */
function handWorker() {
  let confirmEnd!: () => void;
  const ended = new Promise<void>((resolve) => { confirmEnd = resolve; });
  return { stop: vi.fn(), onExit: (listener: () => void) => { void ended.then(listener); }, confirmEnd };
}

type WorkerStart = NonNullable<PluginHostApiIncarnation["runWorkerStart"]>;
/** The time limits of the update pass only when the test says so. */
const LIMITS_BY_HAND = { toFake: ["setTimeout", "clearTimeout"] } satisfies Parameters<typeof vi.useFakeTimers>[0];

describe("PluginRuntime — an update of an extension with workers", () => {
  let testDir: string;
  let installed: string;
  /** Starts a worker through the newest instance the host built. */
  let newestWorkerStart: WorkerStart;
  /** Version of every extension instance the host built. */
  let built: string[];

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "ave-update-workers-"));
    installed = join(testDir, "plugins", ID);
    built = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    const stopped = await stopTestPluginRuntimes();
    vi.restoreAllMocks();
    await makeTestTreeWritable(testDir);
    await rm(testDir, { recursive: true, force: true });
    expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
  });

  async function writeVersion(pluginRoot: string, version: string) {
    const document = servedAgentPluginsDocument({
      id: ID, name: "Held Folder", version, entry: "entry.mjs", description: "Update fixture.",
      tools: [{ name: "held_folder_version", description: "Installed version",
        inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } }],
    });
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(join(pluginRoot, "plugin.json"), JSON.stringify(document));
    await writeFile(join(pluginRoot, "entry.mjs"),
      `export default async () => ({ handlers: { held_folder_version: async () => ${JSON.stringify(version)} } });`);
    const { receipt } = await buildInstallReceipt(pluginRoot, {
      pluginId: ID, version, installSource: "marketplace", artifactSha256: "a".repeat(64), signerKeyId: "test-v1",
      files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
    });
    return { document, receipt, registryEntry: { installSource: "user" as const, manifestSha256: sha256Hex(canonicalJSON(document)) } };
  }

  function makeRuntime(platform: NodeJS.Platform) {
    const pluginsRoot = join(testDir, "plugins");
    const registryPath = join(pluginsRoot, "registry.json");
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot }, {
      installReceiptCacheRoot: testDir,
      platform,
      createHostApi: (id, manifest, dataDir, incarnation) => {
        if (!incarnation.runWorkerStart) throw new Error("the host built an extension without worker starts");
        newestWorkerStart = incarnation.runWorkerStart;
        built.push(manifest.version);
        return createNoopHostApiForTests(id, manifest, dataDir);
      },
    });
    const lifecycle = new PluginBundleLifecycle({
      pluginRuntime: runtime, receiptCacheRoot: testDir,
      skillStore: new SkillStore({ userDir: join(testDir, "skills") }),
      skillOverlay: { clearPluginGeneration: vi.fn() },
      personaPromptStore: new PersonaPromptStore({ userDir: join(testDir, "prompts") }),
      hookManager: new ScriptHookManager(), revokeOperationGeneration: vi.fn(), onContributionsUpdated: vi.fn(),
      mcpManager: {
        bundledServerIdsForPlugin: () => [],
        prepareBundledGeneration: async () => ({ published: false }),
        publishBundledGeneration: (candidate: { published: boolean }) => { candidate.published = true; },
        discardBundledGeneration: async () => undefined,
        retirePublishedMcpReplacement: async () => undefined,
        disconnectBundledGeneration: async () => undefined,
      } as never,
      loopbackManager: {
        prepareGeneration: async () => ({}), prepareRemoval: () => ({}), publishGeneration: vi.fn(), postPublishGeneration: vi.fn(),
        discardGeneration: async () => undefined, retireGeneration: async () => undefined,
      } as never,
    });
    runtime.setGenerationAccess(lifecycle);
    return { runtime, lifecycle };
  }

  /** Version 1.0.0 installed and running, version 2.0.0 checked and ready to move in. */
  async function start(platform: NodeJS.Platform = "win32") {
    const pluginsRoot = join(testDir, "plugins");
    const registryPath = join(pluginsRoot, "registry.json");
    const first = await writeVersion(installed, "1.0.0");
    await writeInstallReceipt(testDir, first.receipt);
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ id: ID, manifestPath: `${ID}/plugin.json`, ...first.registryEntry }] }));
    const { runtime, lifecycle } = makeRuntime(platform);
    await runtime.startAll();
    const oldWorkerStart = newestWorkerStart;

    const staged = join(testDir, "staged");
    const second = await writeVersion(staged, "2.0.0");
    const moveFolder = async () => {
      await rename(installed, `${installed}.old`);
      await rename(staged, installed);
      await writeInstallReceipt(testDir, second.receipt);
    };
    const move = vi.fn(moveFolder);
    const update = () => runtime.activatePreparedArtifact({
      installId: ID, pluginRoot: staged, manifest: flattenAgentPluginsManifest(second.document),
      receiptRaw: JSON.stringify(second.receipt), registryEntry: second.registryEntry, durableCommit: move,
    });
    const startWorker = <T extends { stop(): void; onExit(listener: () => void): void }>(worker: T) => oldWorkerStart(async () => worker);
    return { runtime, lifecycle, again: () => makeRuntime(platform).runtime, move, moveFolder, update, oldWorkerStart, startWorker, version: () => runtime.call("held_folder_version") };
  }

  it("waits for the end of a worker that holds the folder, then moves it", async () => {
    const { move, moveFolder, update, startWorker, version } = await start();
    const child = spawn(process.execPath, ["-e", "require('fs').openSync('entry.mjs', 'r'); console.log('up'); setInterval(() => {}, 1000)"],
      { cwd: installed, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      // The end comes well after the request for it.
      await startWorker({ stop: () => { setTimeout(() => child.kill(), 300); }, onExit: (listener) => { child.once("exit", listener); } });
      let aliveAtMove: boolean | undefined;
      move.mockImplementation(async () => {
        aliveAtMove = child.exitCode === null && child.signalCode === null;
        await moveFolder();
      });
      await (await update()).completion;
      expect(aliveAtMove).toBe(false);
      await expect(version()).resolves.toBe("2.0.0");
      expect(JSON.parse(await readFile(join(installed, "plugin.json"), "utf8"))).toMatchObject({ version: "2.0.0" });
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it("moves nothing when a worker does not end, and the old version can start workers again", async () => {
    const { move, update, startWorker, version } = await start();
    const stuck = handWorker();
    const stopping = new Promise<void>((resolve) => { stuck.stop.mockImplementationOnce(() => { vi.useFakeTimers(LIMITS_BY_HAND); resolve(); }); });
    await startWorker(stuck);
    const refused = expect(update()).rejects.toMatchObject({ reason: "worker" });
    await stopping;
    let restarted = false;
    const next = startWorker(handWorker()).then(() => { restarted = true; });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(restarted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await refused;
    await next;
    expect(move).not.toHaveBeenCalled();
    await expect(version()).resolves.toBe("1.0.0");
  }, 30_000);

  it("ends a worker whose start is not finished yet", async () => {
    const { lifecycle, move, update, oldWorkerStart } = await start();
    const worker = handWorker();
    worker.stop.mockImplementation(worker.confirmEnd);
    let ready!: () => void;
    const starting = oldWorkerStart(() => new Promise<typeof worker>((resolve) => { ready = () => resolve(worker); }));
    move.mockImplementation(async () => { throw new Error("stop here"); });
    const paused = vi.spyOn(lifecycle, "pauseRestartAdmission");
    const refused = expect(update()).rejects.toThrow("stop here");
    await vi.waitFor(() => expect(paused).toHaveBeenCalled(), { timeout: 10_000 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(move).not.toHaveBeenCalled();
    ready();
    await starting;
    await refused;
    expect(worker.stop).toHaveBeenCalledBefore(move);
  }, 30_000);

  it("refuses while a call still runs, without touching the worker", async () => {
    const { lifecycle, move, update, startWorker, version } = await start();
    const worker = handWorker();
    await startWorker(worker);
    const call = await lifecycle.acquire(ID);
    const pause = lifecycle.pauseRestartAdmission.bind(lifecycle);
    const waiting = new Promise<void>((resolve) => {
      vi.spyOn(lifecycle, "pauseRestartAdmission").mockImplementationOnce((...args) => { vi.useFakeTimers(LIMITS_BY_HAND); resolve(); return pause(...args); });
    });
    const refused = expect(update()).rejects.toMatchObject({ reason: "call" });
    await waiting;
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await refused;
    expect(worker.stop).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    call.release();
    await expect(version()).resolves.toBe("1.0.0");
    worker.confirmEnd();
  }, 30_000);

  it("lets a running call finish before it ends the worker", async () => {
    const { lifecycle, move, update, startWorker } = await start();
    const worker = handWorker();
    worker.stop.mockImplementation(worker.confirmEnd);
    await startWorker(worker);
    const call = await lifecycle.acquire(ID);
    const paused = vi.spyOn(lifecycle, "pauseRestartAdmission");
    const updated = update();
    await vi.waitFor(() => expect(paused).toHaveBeenCalled(), { timeout: 10_000 });
    expect(worker.stop).not.toHaveBeenCalled();
    call.release();
    await (await updated).completion;
    expect(worker.stop).toHaveBeenCalledBefore(move);
  }, 30_000);

  it("keeps the old version and lets its waiting worker start when the move fails for another reason", async () => {
    const { move, update, startWorker, version } = await start();
    const worker = handWorker();
    worker.stop.mockImplementation(worker.confirmEnd);
    await startWorker(worker);
    let started = false;
    let next!: Promise<void>;
    let startedAtMove: boolean | undefined;
    move.mockImplementation(async () => {
      next = startWorker(handWorker()).then(() => { started = true; });
      await new Promise((resolve) => setImmediate(resolve));
      startedAtMove = started;
      throw new Error("disk full");
    });
    await expect(update()).rejects.toThrow("disk full");
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(startedAtMove).toBe(false);
    await next;
    await expect(version()).resolves.toBe("1.0.0");
  }, 30_000);

  it("starts the kept version again after a refused update, once the update let go of the extension", async () => {
    const { move, update, startWorker, version } = await start();
    const worker = handWorker();
    worker.stop.mockImplementation(worker.confirmEnd);
    await startWorker(worker);
    move.mockImplementation(async () => { throw new Error("disk full"); });
    let builtUnderLock: number | undefined;
    await withPluginInstallLock(ID, async () => {
      await expect(update()).rejects.toThrow("disk full");
      await new Promise((resolve) => setTimeout(resolve, 50));
      builtUnderLock = built.length;
    });
    expect(builtUnderLock).toBe(2);
    await vi.waitFor(() => expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]), { timeout: 10_000 });
    await vi.waitFor(async () => { await expect(version()).resolves.toBe("1.0.0"); }, { timeout: 10_000 });
    await newestWorkerStart(async () => worker);
  }, 30_000);

  /** An update refused because the worker did not end in time. */
  async function refusedByWorker() {
    const started = await start();
    const stuck = handWorker();
    const stopping = new Promise<void>((resolve) => { stuck.stop.mockImplementationOnce(() => { vi.useFakeTimers(LIMITS_BY_HAND); resolve(); }); });
    await started.startWorker(stuck);
    const refused = expect(started.update()).rejects.toMatchObject({ reason: "worker", stoppedWorker: true });
    await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await refused;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(built).toEqual(["1.0.0", "2.0.0"]);
    return { ...started, stuck };
  }

  it("starts the kept version again only when the worker that did not end in time has ended", async () => {
    const { stuck, version } = await refusedByWorker();
    stuck.confirmEnd();
    await vi.waitFor(() => expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]), { timeout: 10_000 });
    await vi.waitFor(async () => { await expect(version()).resolves.toBe("1.0.0"); }, { timeout: 10_000 });
  }, 30_000);

  it("starts the kept version again when only one of its two workers came back by itself", async () => {
    const { move, update, startWorker } = await start();
    const [first, second] = [handWorker(), handWorker()];
    for (const worker of [first, second]) {
      worker.stop.mockImplementation(worker.confirmEnd);
      await startWorker(worker);
    }
    first.onExit(() => { void startWorker(handWorker()); });
    move.mockImplementation(async () => { throw new Error("disk full"); });
    await expect(update()).rejects.toThrow("disk full");
    await vi.waitFor(() => expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]), { timeout: 10_000 });
  }, 30_000);

  /** An update refused because a worker was still starting; `running` had already started. */
  async function refusedByStart(running: ReturnType<typeof handWorker>[]) {
    const { lifecycle, oldWorkerStart, startWorker, update } = await start();
    for (const worker of running) {
      worker.stop.mockImplementation(worker.confirmEnd);
      await startWorker(worker);
    }
    const slow = handWorker();
    let ready!: () => void;
    const starting = oldWorkerStart(() => new Promise<typeof slow>((resolve) => { ready = () => resolve(slow); }));
    const pause = lifecycle.pauseRestartAdmission.bind(lifecycle);
    const checked = new Promise<void>((resolve) => {
      vi.spyOn(lifecycle, "pauseRestartAdmission").mockImplementationOnce((...args) => { vi.useFakeTimers(LIMITS_BY_HAND); resolve(); return pause(...args); });
    });
    const refused = expect(update()).rejects.toMatchObject({ reason: "worker", stoppedWorker: running.length > 0 });
    await checked;
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await refused;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(built).toEqual(["1.0.0", "2.0.0"]);
    ready();
    await starting;
    return slow;
  }

  it("brings back the worker it stopped after a refusal for a slow worker start", async () => {
    const running = handWorker();
    const slow = await refusedByStart([running]);
    expect(running.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]), { timeout: 10_000 });
    expect(slow.stop).not.toHaveBeenCalled();
  }, 30_000);

  it("leaves a slow worker start alone when the refused update stopped nothing", async () => {
    const slow = await refusedByStart([]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(slow.stop).not.toHaveBeenCalled();
    expect(built).toEqual(["1.0.0", "2.0.0"]);
  }, 30_000);

  it("moves the folder without ending workers first where a running program does not hold it", async () => {
    const { lifecycle, move, update, startWorker, version } = await start("linux");
    const worker = handWorker();
    await startWorker(worker);
    const call = await lifecycle.acquire(ID);
    const updating = update();
    await vi.waitFor(() => expect(move).toHaveBeenCalledOnce(), 2_000);
    expect(worker.stop).not.toHaveBeenCalled();
    call.release();
    await (await updating).completion;
    await expect(version()).resolves.toBe("2.0.0");
  }, 30_000);

  it("leaves an extension alone that was already started again before the worker ended", async () => {
    const { runtime, stuck } = await refusedByWorker();
    await runtime.restartPlugin(ID, { skipPreparation: true });
    expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]);
    stuck.confirmEnd();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(built).toEqual(["1.0.0", "2.0.0", "1.0.0"]);
  }, 30_000);

  it("starts nothing when the person switched the extension off before the worker ended", async () => {
    const { runtime, stuck } = await refusedByWorker();
    await runtime.setPluginEnabled(ID, false);
    stuck.confirmEnd();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(built).toEqual(["1.0.0", "2.0.0"]);
  }, 30_000);

  it("moves nothing when Ave closes while the worker is still ending, and the next start runs the installed version", async () => {
    const { runtime, move, update, startWorker, again } = await start();
    const worker = handWorker();
    const stopping = new Promise<void>((resolve) => { worker.stop.mockImplementation(resolve); });
    await startWorker(worker);
    const outcome = update().then(() => "updated", () => "refused");
    await stopping;
    const closed = runtime.stopAll();
    worker.confirmEnd();
    await closed;
    expect(await outcome).toBe("refused");
    expect(move).not.toHaveBeenCalled();
    const next = again();
    await next.startAll();
    await expect(next.call("held_folder_version")).resolves.toBe("1.0.0");
  }, 30_000);

  it("refuses a worker start of the old version that waited while the new one took over", async () => {
    const { move, moveFolder, update, oldWorkerStart, version } = await start();
    const start2 = vi.fn(async () => handWorker());
    let waited!: Promise<unknown>;
    move.mockImplementation(async () => {
      waited = oldWorkerStart(start2).catch((error: unknown) => error);
      await moveFolder();
    });
    await (await update()).completion;
    expect(await waited).toMatchObject({ code: "plugin-restarting" });
    expect(start2).not.toHaveBeenCalled();
    await expect(version()).resolves.toBe("2.0.0");
  }, 30_000);

  it("moves the folder of an extension without a worker while a call still runs", async () => {
    const { lifecycle, move, update, version } = await start();
    const call = await lifecycle.acquire(ID);
    const updating = update();
    await vi.waitFor(() => expect(move).toHaveBeenCalledOnce(), 2_000);
    call.release();
    await (await updating).completion;
    await expect(version()).resolves.toBe("2.0.0");
  }, 30_000);
});
