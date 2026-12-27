/** A predecessor that ends after the stop limit no longer blocks its running successor until host restart. */
import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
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

  async function start(stopMs = 0, stop = `new Promise((done) => setTimeout(done, ${stopMs}))`) {
    const pluginsRoot = join(testDir, "plugins");
    const pluginDir = join(pluginsRoot, ID);
    const registryPath = join(pluginsRoot, "registry.json");
    const manifestPath = join(pluginDir, "plugin.json");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "entry.mjs"), `export default async function createPlugin(context) {
  return { handlers: { late_stop_pid: async () => process.pid, late_stop_note: async () => context.config?.note ?? null }, stop: () => ${stop} };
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
    return boot();
  }

  /** One start of Ave on what the test directory holds. */
  async function boot() {
    const pluginsRoot = join(testDir, "plugins");
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath: join(pluginsRoot, "registry.json"), pluginsRoot },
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

  // Read in one step: Ave renames over the file with a blocking wait, and a half-done read here would keep it locked meanwhile.
  const storedEnabled = () => (JSON.parse(readFileSync(join(testDir, "plugins", "registry.json"), "utf8")) as
    { plugins: { enabled: boolean }[] }).plugins[0]?.enabled;
  const card = (runtime: Awaited<ReturnType<typeof start>>["runtime"]) => runtime.listPluginCards().find(({ id }) => id === ID);

  /** Really end the running process when it is stopped, and hold back only the confirmation of its end. */
  function holdStop(runtime: Awaited<ReturnType<typeof start>>["runtime"]) {
    const instance = runtime.getRuntimeGenerationProjection(ID)?.instance;
    if (!instance?.stop) throw new Error("Plugin stop fixture is missing");
    const originalStop = instance.stop.bind(instance);
    let entered!: () => void;
    const inStop = new Promise<void>((resolve) => { entered = resolve; });
    let follow!: (end: Promise<void>) => void;
    const reallyEnded = new Promise<void>((resolve) => { follow = resolve; });
    reallyEnded.catch(() => undefined);
    let confirmStop!: () => void;
    let refuse!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { confirmStop = resolve; refuse = reject; });
    gate.catch(() => undefined);
    vi.spyOn(instance, "stop").mockImplementation(async () => {
      entered();
      const end = Promise.resolve(originalStop());
      follow(end);
      await end;
      await gate;
    });
    return { inStop, reallyEnded, confirmStop, refuse };
  }

  /** Restart, with the old process past the stop limit. */
  async function startWithLateStop() {
    const { runtime, lifecycle } = await start();
    const { inStop, confirmStop, refuse } = holdStop(runtime);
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
    expect(storedEnabled()).toBe(true);
  }, 30_000);

  it("logs how and when a process that had to be killed ended", async () => {
    const { runtime } = await start(0, "void setImmediate(() => { for (;;); })");
    const logged = vi.spyOn(console, "log");
    await runtime.restartPlugin(ID);
    const ended = () => logged.mock.calls.find(([message]) => String(message).includes("plugin process ended"));
    await vi.waitFor(() => expect(ended()).toBeDefined(), { timeout: 10_000 });
    expect(ended()?.[1]).toEqual({ pluginId: ID, code: null, signal: expect.stringMatching(/^SIG(TERM|KILL)$/u), elapsedMs: expect.any(Number) });
    await vi.waitFor(() => expect(card(runtime)?.loadStatus).toBe("loaded"), { timeout: 10_000 });
  }, 20_000);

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

  /** Outlive every stop attempt: the save that waited is refused, and the extension stays failed. */
  async function outliveAttempts() {
    const late = await startWithLateStop();
    const { runtime } = late;
    runtime.setConfigOverride(ID, { note: "saved while blocked" });
    const save = expect(runtime.restartPlugin(ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    await vi.advanceTimersByTimeAsync(RETIREMENT_WINDOW_MS);
    await save;
    vi.useRealTimers();
    expect(card(runtime)?.loadStatus).toBe("failed");
    expect(updated).not.toHaveBeenCalled();
    return late;
  }

  it("starts again with the stored options when the old process ends after the last stop attempt", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    const blocked = runtime.getRuntimeGenerationProjection(ID)?.instance;
    confirmStop();
    await vi.waitFor(async () => {
      expect(runtime.getRuntimeGenerationProjection(ID)?.instance).not.toBe(blocked);
      await expect(runtime.call("late_stop_note")).resolves.toBe("saved while blocked");
    }, { timeout: 10_000 });
    expect(card(runtime)).toMatchObject({ loadStatus: "loaded", active: true });
    expect(card(runtime)?.lifecycleQuarantined).toBeUndefined();
  }, 20_000);

  const quarantineLifted = (runtime: Awaited<ReturnType<typeof start>>["runtime"]) =>
    vi.waitFor(() => expect(card(runtime)?.lifecycleQuarantined).toBeUndefined(), { timeout: 10_000 });

  it("can be switched on again when it was switched off before the very late end", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    await runtime.setPluginEnabled(ID, false);
    await expect(runtime.setPluginEnabled(ID, true)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    const restart = vi.spyOn(runtime, "restartPlugin");
    confirmStop();
    await quarantineLifted(runtime);
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    expect(storedEnabled()).toBe(false);
    expect(restart).not.toHaveBeenCalled();
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_note")).resolves.toBe("saved while blocked");
    expect(storedEnabled()).toBe(true);
  }, 20_000);

  it("can be switched on again when the very late end comes during the switch-off", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    const { inStop, confirmStop: confirmSuccessor } = holdStop(runtime);
    const off = runtime.setPluginEnabled(ID, false);
    await inStop;
    confirmStop();
    await new Promise((resolve) => setImmediate(resolve));
    confirmSuccessor();
    await off;
    await quarantineLifted(runtime);
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
  }, 20_000);

  it("stays blocked after a switch-off when there is another reason", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    await runtime.setPluginEnabled(ID, false);
    const state = runtime as unknown as State;
    state.quarantinePluginLifecycle(ID, "another reason");
    confirmStop();
    // The end is handled under the install lock, so a switch-on asked for now comes after it.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(runtime.setPluginEnabled(ID, true)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
  }, 20_000);

  it("stays failed when the start after a very late end does not succeed", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    const restart = vi.spyOn(runtime, "restartPlugin").mockResolvedValueOnce("failed");
    confirmStop();
    await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
    expect(restart).toHaveBeenCalledOnce();
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", lifecycleQuarantined: { grantsRetained: false } });
  }, 20_000);

  it("starts nothing when Ave quits before a very late end", async () => {
    const { runtime, confirmStop } = await outliveAttempts();
    const restart = vi.spyOn(runtime, "restartPlugin");
    const quit = runtime.stopAll();
    confirmStop();
    await quit;
    expect(restart).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
  }, 20_000);

  type State = {
    plugins: Map<string, object>;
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

  /** Switched off, then on, while the old process outlives every stop attempt: the switch-on is kept. */
  async function keepSwitchOn() {
    const { runtime } = await start();
    const { inStop, reallyEnded, confirmStop, refuse } = holdStop(runtime);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const off = expect(runtime.setPluginEnabled(ID, false)).rejects.toThrow("generation retirement failed");
    await inStop;
    // The two moves of the clock pass the limit of the stop call itself, so the process ends before them.
    await reallyEnded;
    await vi.advanceTimersByTimeAsync(RETIREMENT_WINDOW_MS);
    await off;
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", enableKept: false });
    updated.mockClear();
    const on = expect(runtime.setPluginEnabled(ID, true)).rejects.toMatchObject({ code: "plugin-enable-deferred" });
    await vi.advanceTimersByTimeAsync(RETIREMENT_WINDOW_MS);
    await on;
    vi.useRealTimers();
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false, enableKept: true });
    expect(updated).toHaveBeenCalledExactlyOnceWith(ID);
    expect(storedEnabled()).toBe(true);
    return { runtime, confirmStop, refuse };
  }

  it("is on after the next start of Ave when Ave quits before a kept switch-on was carried out", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    const quit = runtime.stopAll();
    confirmStop();
    await quit;
    expect(storedEnabled()).toBe(true);
    const next = await boot();
    expect(card(next.runtime)).toMatchObject({ loadStatus: "loaded", active: true });
  }, 20_000);

  it("is off, and saved as off, when the old process of a kept switch-on fails to end", async () => {
    const { runtime, refuse } = await keepSwitchOn();
    refuse(new Error("stop failed"));
    await vi.waitFor(() => expect(storedEnabled()).toBe(false), { timeout: 10_000 });
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", active: false });
    expect(card(runtime)?.enableKept).not.toBe(true);
  }, 20_000);

  it("starts nothing else for a kept switch-on before the old process ends", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    await expect(runtime.addPlugin(ID)).rejects.toThrow("shutdown is unconfirmed");
    await expect(runtime.restartPlugin(ID)).rejects.toThrow("shutdown is unconfirmed");
    expect(card(runtime)).toMatchObject({ active: false, enableKept: true });
    confirmStop();
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "loaded", active: true }), { timeout: 10_000 });
  }, 20_000);

  it("is off, now and after the next start of Ave, when the start of a kept switch-on is refused", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    const entry = join(testDir, "plugins", ID, "entry.mjs");
    const installed = await readFile(entry, "utf8");
    await writeFile(entry, `${installed}\n// changed after the install`);
    confirmStop();
    await vi.waitFor(() => expect(storedEnabled()).toBe(false), { timeout: 10_000 });
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    expect(card(runtime)?.enableKept).toBeUndefined();
    await runtime.stopAll();
    await writeFile(entry, installed);
    const next = await boot();
    expect(card(next.runtime)).toMatchObject({ loadStatus: "disabled", active: false });
  }, 20_000);

  it("keeps a switch-on made while the switched-off process is still ending, and carries it out at the end", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    confirmStop();
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "loaded", active: true }), { timeout: 10_000 });
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
    expect(storedEnabled()).toBe(true);
    expect(card(runtime)?.enableKept).toBeUndefined();
  }, 20_000);

  it("takes a kept switch-on back at once, and starts nothing at the end", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    updated.mockClear();
    await runtime.setPluginEnabled(ID, false);
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", active: false, enableKept: false });
    expect(storedEnabled()).toBe(false);
    expect(updated).toHaveBeenCalledExactlyOnceWith(ID);
    const stateChanges = vi.fn<(pluginId: string, enabled: boolean) => void>();
    runtime.subscribePluginStateChange(stateChanges);
    confirmStop();
    await vi.waitFor(() => expect(stateChanges).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Queued behind anything the end of the process has started.
    await runtime.setPluginEnabled(ID, false);
    expect(stateChanges).toHaveBeenCalledExactlyOnceWith(ID, false);
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    expect(storedEnabled()).toBe(false);
  }, 20_000);

  it("stays off when the kept switch-on is taken back while the end is being handled", async () => {
    const { runtime, confirmStop } = await keepSwitchOn();
    const stateChanges = vi.fn<(pluginId: string, enabled: boolean) => void>();
    const asUser = AsyncLocalStorage.snapshot();
    let off: Promise<void> | undefined;
    // The end of the old process reports the finished switch-off before it carries out the kept switch-on.
    runtime.subscribePluginStateChange((pluginId, enabled) => {
      stateChanges(pluginId, enabled);
      off ??= asUser(() => runtime.setPluginEnabled(ID, false));
    });
    confirmStop();
    await vi.waitFor(() => expect(off).toBeDefined(), { timeout: 10_000 });
    await off;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await runtime.setPluginEnabled(ID, false);
    expect(stateChanges).toHaveBeenCalledExactlyOnceWith(ID, false);
    expect(card(runtime)).toMatchObject({ loadStatus: "disabled", active: false });
    expect(storedEnabled()).toBe(false);
  }, 20_000);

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
    expect(storedEnabled()).toBe(false);
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
    expect(storedEnabled()).toBe(true);
  });

  const HANGING_STOP = "new Promise(() => {})";

  it("can be switched on again once a process whose stop handler never answers was ended", async () => {
    const { runtime } = await start(0, `(context.config?.note ? undefined : ${HANGING_STOP})`);
    const first = await runtime.call("late_stop_pid") as number;
    await expect(runtime.setPluginEnabled(ID, false)).rejects.toThrow();
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "disabled", endedAtStopLimit: true }), { timeout: 15_000 });
    expect(() => process.kill(first, 0)).toThrow(/ESRCH/);
    expect(card(runtime)?.lifecycleQuarantined).toBeUndefined();
    runtime.setConfigOverride(ID, { note: "answers its next stop" });
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.not.toBe(first);
    expect(card(runtime)?.loadStatus).toBe("loaded");
    expect(card(runtime)?.endedAtStopLimit).toBeUndefined();
    await runtime.setPluginEnabled(ID, false);
    expect(card(runtime)?.loadStatus).toBe("disabled");
    expect(card(runtime)?.endedAtStopLimit).toBeUndefined();
  }, 40_000);

  it("waits for the user after a save when the old process had to be ended", async () => {
    const { runtime } = await start(0, HANGING_STOP);
    const logged = vi.spyOn(console, "log");
    const ends = () => logged.mock.calls.filter(([message]) => String(message).includes("plugin process ended")).length;
    await expect(runtime.restartPlugin(ID)).resolves.toBe("started");
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "failed", endedAtStopLimit: true }), { timeout: 15_000 });
    expect(card(runtime)?.lifecycleQuarantined).toBeUndefined();
    const waiting = runtime.getRuntimeGenerationProjection(ID)?.instance;
    // An automatic replacement would stop the waiting process, which hangs for another ten seconds.
    await new Promise((resolve) => setTimeout(resolve, 12_000));
    expect(ends()).toBe(1);
    expect(runtime.getRuntimeGenerationProjection(ID)?.instance).toBe(waiting);
    await expect(runtime.setPluginEnabled(ID, false)).rejects.toThrow();
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "disabled", endedAtStopLimit: true }), { timeout: 15_000 });
    await runtime.setPluginEnabled(ID, true);
    await expect(runtime.call("late_stop_pid")).resolves.toEqual(expect.any(Number));
    expect(card(runtime)?.loadStatus).toBe("loaded");
  }, 70_000);

  it("stays blocked while the end of the process is not confirmed", async () => {
    const { runtime } = await start(0, HANGING_STOP);
    const held: (() => void)[] = [];
    const emit = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
      held.push(() => { this.emit(event, ...args); });
      return true;
    });
    await expect(runtime.restartPlugin(ID)).resolves.toBe("started");
    // The process is told to end only when its stop call has reached the limit.
    await vi.waitFor(() => expect(held).not.toEqual([]), { timeout: 20_000 });
    expect(card(runtime)).toMatchObject({ loadStatus: "failed", lifecycleQuarantined: { grantsRetained: false } });
    expect(card(runtime)?.endedAtStopLimit).toBeUndefined();
    await expect(runtime.setPluginEnabled(ID, false).then(() => runtime.setPluginEnabled(ID, true))).rejects.toThrow();
    expect(card(runtime)?.lifecycleQuarantined).toBeDefined();
    emit.mockRestore();
    for (const replay of held) replay();
    await vi.waitFor(() => expect(card(runtime)).toMatchObject({ loadStatus: "disabled", endedAtStopLimit: true }), { timeout: 20_000 });
    expect(card(runtime)?.lifecycleQuarantined).toBeUndefined();
  }, 80_000);
});
