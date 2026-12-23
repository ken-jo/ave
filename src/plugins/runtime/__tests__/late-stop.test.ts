/** A predecessor that ends after the stop limit no longer blocks its running successor until host restart. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { makeTestPluginRuntime, makeTestTreeWritable, servedAgentPluginsDocument, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";
import { PluginBundleLifecycle } from "../../plugin-bundle-lifecycle.js";
import { buildInstallReceipt, writeInstallReceipt } from "../../plugin-install-receipt.js";

const ID = "late-stop";
const STOP_LIMIT_MS = 2_000;
// Three stop attempts, separated by 100 ms and 200 ms.
const RETIREMENT_WINDOW_MS = 3 * STOP_LIMIT_MS + 100 + 200;

describe("PluginRuntime — a stop that ends after its limit", () => {
  let testDir: string;
  let updated: ReturnType<typeof vi.fn<(pluginId: string) => void>>;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "ave-late-stop-"));
    updated = vi.fn<(pluginId: string) => void>();
  });

  afterEach(async () => {
    vi.useRealTimers();
    const stopped = await stopTestPluginRuntimes();
    vi.restoreAllMocks();
    await makeTestTreeWritable(testDir);
    await rm(testDir, { recursive: true, force: true });
    expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
  });

  async function start(stopMs = 0) {
    const pluginsRoot = join(testDir, "plugins");
    const pluginDir = join(pluginsRoot, ID);
    const registryPath = join(pluginsRoot, "registry.json");
    const manifestPath = join(pluginDir, "plugin.json");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "entry.mjs"), `export default async function createPlugin(context) {
  return { handlers: { late_stop_pid: async () => process.pid, late_stop_note: async () => context.config?.note ?? null }, stop: () => new Promise((done) => setTimeout(done, ${stopMs})) };
}`);
    await writeFile(manifestPath, JSON.stringify(servedAgentPluginsDocument({
      id: ID, name: "Late Stop", version: "1.0.0", entry: "entry.mjs", description: "Late stop fixture.",
      tools: ["late_stop_pid", "late_stop_note"].map((name) => ({ name, description: "Late stop fixture tool",
        inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } })),
    })));
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ id: ID, manifestPath, enabled: true }] }));
    const { receipt } = await buildInstallReceipt(pluginDir, {
      pluginId: ID, version: "1.0.0", installSource: "marketplace", artifactSha256: "a".repeat(64), signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
    });
    await writeInstallReceipt(testDir, receipt);
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot },
      { installReceiptCacheRoot: testDir, onRuntimeUpdated: updated });
    const lifecycle = new PluginBundleLifecycle({
      pluginRuntime: runtime, receiptCacheRoot: testDir,
      skillStore: new SkillStore({ userDir: join(testDir, "skills") }),
      skillOverlay: { clearPluginGeneration: vi.fn() },
      personaPromptStore: new PersonaPromptStore({ userDir: join(testDir, "prompts") }),
      hookManager: new ScriptHookManager(), revokeOperationGeneration: vi.fn(), onContributionsUpdated: vi.fn(),
      mcpManager: {
        bundledServerIdsForPlugin: vi.fn(() => []),
        prepareBundledGeneration: vi.fn(async () => ({ records: [], predecessorServerIds: [], predecessorToolNames: [],
          registryReplacement: { publish: vi.fn(), cancel: vi.fn(), replacementTools: [] }, published: false })),
        publishBundledGeneration: vi.fn(), discardBundledGeneration: vi.fn(async () => undefined),
        retirePublishedMcpReplacement: vi.fn(async () => undefined), disconnectBundledGeneration: vi.fn(async () => undefined),
      } as never,
      loopbackManager: {
        prepareGeneration: vi.fn(async () => ({})), prepareRemoval: vi.fn(() => ({})), publishGeneration: vi.fn(),
        postPublishGeneration: vi.fn(), discardGeneration: vi.fn(async () => undefined), retireGeneration: vi.fn(async () => undefined),
      } as never,
    });
    runtime.setGenerationAccess(lifecycle);
    await runtime.startAll();
    return { runtime, lifecycle };
  }

  const storedEnabled = async () => (JSON.parse(await readFile(join(testDir, "plugins", "registry.json"), "utf8")) as
    { plugins: { enabled: boolean }[] }).plugins[0]?.enabled;
  const card = (runtime: Awaited<ReturnType<typeof start>>["runtime"]) => runtime.listPluginCards().find(({ id }) => id === ID);

  /** Restart, really end the old process, and hold back only the confirmation of its end past the stop limit. */
  async function startWithLateStop() {
    const { runtime, lifecycle } = await start();
    const instance = runtime.getRuntimeGenerationProjection(ID)?.instance;
    if (!instance?.stop) throw new Error("Plugin stop fixture is missing");
    const originalStop = instance.stop.bind(instance);
    let entered!: () => void;
    const inStop = new Promise<void>((resolve) => { entered = resolve; });
    let confirmStop!: () => void;
    let refuse!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { confirmStop = resolve; refuse = reject; });
    gate.catch(() => undefined);
    vi.spyOn(instance, "stop").mockImplementation(async () => {
      entered();
      await originalStop();
      await gate;
    });
    // The lease defers the retirement, so the save returns before the predecessor stops.
    const lease = await lifecycle.acquire(ID);
    await expect(lifecycle.runWithLease(lease, () => runtime.restartPlugin(ID))).resolves.toBe("started");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    lease.release();
    await inStop;
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS);
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", lifecycleQuarantined: { grantsRetained: false } });
    updated.mockClear();
    return { runtime, confirmStop, refuse };
  }

  /** Reach the next retirement attempt, then let the real child's exit and the rest of the retirement finish. */
  async function nextAttempt() {
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
  }

  it("keeps the extension usable after a save when its stop handler takes three seconds", async () => {
    const { runtime } = await start(3_000);
    const first = await runtime.call("late_stop_pid") as number;
    await expect(runtime.restartPlugin(ID)).resolves.toBe("started");
    const second = await runtime.call("late_stop_pid");
    expect(second).not.toBe(first);
    expect(() => process.kill(first, 0)).toThrow(/ESRCH/);
    expect(card(runtime)?.loadStatus).toBe("loaded");
    runtime.setConfigOverride(ID, { note: "saved after the recovery" });
    await expect(runtime.restartPlugin(ID)).resolves.toBe("started");
    await expect(runtime.call("late_stop_pid")).resolves.not.toBe(second);
    await expect(runtime.call("late_stop_note")).resolves.toBe("saved after the recovery");
    await runtime.setPluginEnabled(ID, false).catch(() => undefined);
    expect(card(runtime)?.active).toBe(false);
    // The slow handler can outlast the switch-off itself, which then finishes on its own.
    await vi.waitFor(() => expect(card(runtime)?.loadStatus).toBe("disabled"), { timeout: 10_000 });
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
    expect(await storedEnabled()).toBe(true);
  }, 30_000);

  it("takes the failure back when the end of the old process is confirmed late", async () => {
    const { runtime, confirmStop } = await startWithLateStop();
    confirmStop();
    await nextAttempt();
    await vi.waitFor(() => expect(updated).toHaveBeenCalledExactlyOnceWith(ID), { timeout: 10_000 });
    expect(card(runtime)).toMatchObject({ loadStatus: "loaded", active: true });
    expect(card(runtime)?.lifecycleQuarantined).toBeUndefined();
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
  });

  it("holds a second save until the old process ends, then runs it", async () => {
    const { runtime, confirmStop } = await startWithLateStop();
    const running = runtime.getRuntimeGenerationProjection(ID)?.instance;
    let settled = false;
    const save = runtime.restartPlugin(ID).finally(() => { settled = true; });
    save.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    expect(runtime.getRuntimeGenerationProjection(ID)?.instance).toBe(running);
    confirmStop();
    await nextAttempt();
    await expect(save).resolves.toBe("started");
    await expect(runtime.restartPlugin(ID)).resolves.toBe("started");
    expect(card(runtime)?.loadStatus).toBe("loaded");
  });

  it("stays failed when the old process never ends, and refuses the save that waited for it", async () => {
    const { runtime, confirmStop } = await startWithLateStop();
    const save = expect(runtime.restartPlugin(ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    await vi.advanceTimersByTimeAsync(RETIREMENT_WINDOW_MS);
    await save;
    // Dispatch to the successor closed with the failed retirement, so a still later end cannot make it usable.
    confirmStop();
    await nextAttempt();
    expect(card(runtime)?.loadStatus).toBe("failed");
    expect(updated).not.toHaveBeenCalled();
  });

  type State = {
    plugins: Map<string, object>;
    inactivePluginIds: Set<string>;
    quarantinedPluginLifecycles: Map<string, string>;
    quarantinePluginLifecycle(pluginId: string, reason: string): void;
    markFailed(pluginId: string): void;
    stopPluginInstance(...args: unknown[]): Promise<boolean>;
  };

  it("stays failed when the late stop fails", async () => {
    const { runtime, refuse } = await startWithLateStop();
    refuse(new Error("exit unconfirmed"));
    await vi.advanceTimersByTimeAsync(RETIREMENT_WINDOW_MS);
    expect(card(runtime)?.loadStatus).toBe("failed");
    expect(updated).not.toHaveBeenCalled();
  });

  it.each<[string, (state: State) => () => void]>([
    ["was removed", (state) => {
      const plugins = state.plugins;
      state.plugins = new Map();
      return () => { state.plugins = plugins; };
    }],
    ["was updated", (state) => {
      const plugins = state.plugins;
      state.plugins = new Map([[ID, { ...plugins.get(ID) }]]);
      return () => { state.plugins = plugins; };
    }],
    ["was disabled", (state) => {
      state.inactivePluginIds.add(ID);
      return () => { state.inactivePluginIds.delete(ID); };
    }],
    ["was quarantined for another reason", (state) => {
      state.quarantinePluginLifecycle(ID, "another reason");
      return () => undefined;
    }],
    ["failed for another reason", (state) => {
      state.markFailed(ID);
      return () => undefined;
    }],
  ])("stays failed when the extension %s in between", async (_name, change) => {
    const { runtime, confirmStop } = await startWithLateStop();
    const state = runtime as unknown as State;
    const attempts = vi.spyOn(state, "stopPluginInstance");
    const restore = change(state);
    confirmStop();
    await nextAttempt();
    // The retry sees the confirmed end, and still the failure stays.
    await vi.waitFor(() => expect(attempts).toHaveBeenCalled(), { timeout: 10_000 });
    await expect(attempts.mock.results[0]?.value).resolves.toBe(true);
    expect(state.quarantinedPluginLifecycles.has(ID)).toBe(true);
    expect(updated).not.toHaveBeenCalled();
    restore();
  });

  it("does not bring the extension back while the host is quitting", async () => {
    const { runtime, confirmStop } = await startWithLateStop();
    const quit = runtime.stopAll();
    confirmStop();
    await nextAttempt();
    await quit;
    expect((runtime as unknown as State).quarantinedPluginLifecycles.has(ID)).toBe(true);
    expect(updated).not.toHaveBeenCalled();
  });

  it("stays off when switched off before the old process ends, and can be switched on afterwards", async () => {
    const { runtime, confirmStop } = await startWithLateStop();
    const running = runtime.getRuntimeGenerationProjection(ID)?.instance;
    let settled = false;
    const disable = runtime.setPluginEnabled(ID, false).finally(() => { settled = true; });
    disable.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    // The switch-off is queued behind the end of the old process.
    expect(settled).toBe(false);
    expect(runtime.getRuntimeGenerationProjection(ID)?.instance).toBe(running);
    confirmStop();
    await nextAttempt();
    await disable;
    expect((runtime as unknown as State).quarantinedPluginLifecycles.has(ID)).toBe(false);
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    expect(runtime.getRuntimeGenerationProjection(ID)).toBeUndefined();
    expect(await storedEnabled()).toBe(false);
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
    expect(await storedEnabled()).toBe(true);
  });
});
