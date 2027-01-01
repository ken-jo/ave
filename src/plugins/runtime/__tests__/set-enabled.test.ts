/** Enabled state follows immutable-generation admission; re-enable verifies receipt-covered bytes before publishing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as lifecycleLog from "../../lifecycle-log.js";
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestPluginRuntime, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";
import { createNoopHostApiForTests } from "../sandbox.js";
import type { PluginRegistryTrust } from "../../types.js";
import { PluginBackgroundEffectApprovals, backgroundEffectSubject } from "../../plugin-background-effects.js";
import { canonicalJSON } from "../../secret-access/canonical-json.js";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { PluginBundleLifecycle } from "../../plugin-bundle-lifecycle.js";
import { SkillStore } from "../../../main/skill-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { withPluginInstallLock } from "../../install-lifecycle.js";
import { ApprovalGate, IPC_APPROVAL_SETTLED, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import { enforceMutatingEffects, runWithEffectGateContext } from "../../../permissions/effect-enforcement.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import * as permissionLog from "../../../lib/permission-log.js";
import {
  buildInstallReceipt,
  installReceiptPath,
  writeInstallReceipt,
} from "../../plugin-install-receipt.js";
import {
  servedAgentPluginsDocument,
  patchAveFields,
} from "../../__tests__/test-helpers.js";

const registryCommitGate = vi.hoisted(() => ({
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
  release: undefined as (() => void) | undefined,
  /** Called instead of the next save. */
  refuseNext: undefined as (() => never) | undefined,
}));

// Three 2 s stop attempts, separated by 100 ms and 200 ms retirement retries.
const STOP_RETRY_WINDOW_MS = 3 * 2000 + 100 + 200;

function captureExpectedStopTimeouts() {
  const log = lifecycleLog.logPluginLifecycle;
  const timeouts = vi.fn();
  vi.spyOn(lifecycleLog, "logPluginLifecycle").mockImplementation((level, context, message) => {
    if (level === "error" && context.pluginId === "se-plugin" && context.phase === lifecycleLog.PluginPhase.STOP_FAIL
      && context.err instanceof Error && context.err.message === "stop timeout (>2000ms)") {
      timeouts();
      return;
    }
    log(level, context, message);
  });
  return timeouts;
}

vi.mock("../../registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../registry.js")>();
  return {
    ...actual,
    updatePluginRegistry: async (
      ...args: Parameters<typeof actual.updatePluginRegistry>
    ) => {
      const refuse = registryCommitGate.refuseNext;
      registryCommitGate.refuseNext = undefined;
      refuse?.();
      registryCommitGate.started?.();
      if (registryCommitGate.wait) await registryCommitGate.wait;
      return actual.updatePluginRegistry(...args);
    },
  };
});

describe("PluginRuntime — active/inactive toggle (#1176)", () => {
  let testDir: string;
  let installedDir: string;
  let registryPath: string;
  let manifestPath: string;

  // A lock folder can be released while the tree is walked. An entry that is gone needs no more cleanup; any other error is reported.
  async function makeTreeWritable(path: string): Promise<void> {
    try {
      if (!(await lstat(path)).isDirectory()) return;
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await makeTreeWritable(join(path, entry.name));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  function holdRegistryCommit(): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      registryCommitGate.release = resolve;
    });
    registryCommitGate.started = markStarted;
    registryCommitGate.wait = wait;
    return {
      started,
      release: () => {
        const release = registryCommitGate.release;
        registryCommitGate.started = undefined;
        registryCommitGate.wait = undefined;
        registryCommitGate.release = undefined;
        release?.();
      },
    };
  }

  function releaseRegistryCommit(): void {
    const release = registryCommitGate.release;
    registryCommitGate.started = undefined;
    registryCommitGate.wait = undefined;
    registryCommitGate.release = undefined;
    release?.();
  }

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), "ave-set-enabled-"));
    installedDir = join(testDir, "plugins");
    const pluginDir = join(installedDir, "se-plugin");
    await mkdir(pluginDir, { recursive: true });
    registryPath = join(installedDir, "registry.json");
    manifestPath = join(pluginDir, "plugin.json");
    await writeFile(
      join(pluginDir, "entry.mjs"),
      `export default async function createPlugin() {
  return { handlers: { se_ping: async () => "pong" }, start: async () => {}, stop: async () => {} };
}`,
      "utf-8",
    );
    await writeFile(
      manifestPath,
      JSON.stringify(servedAgentPluginsDocument({
        id: "se-plugin",
        name: "SE Plugin",
        version: "1.0.0",
        entry: "entry.mjs",
        tools: [{ name: "se_ping", description: "se_ping tool", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } }],
        description: "set-enabled test",
      })),
      "utf-8");
    await writeFile(
      registryPath,
      JSON.stringify({ version: 1, plugins: [{ id: "se-plugin", manifestPath, enabled: true }] }),
      "utf-8",
    );
    const { receipt } = await buildInstallReceipt(pluginDir, {
      pluginId: "se-plugin",
      version: "1.0.0",
      installSource: "marketplace",
      artifactSha256: "a".repeat(64),
      signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"],
      installedAt: new Date(0).toISOString(),
    });
    await writeInstallReceipt(testDir, receipt);
  });

  afterEach(async () => {
    vi.useRealTimers();
    releaseRegistryCommit();
    const stopped = await stopTestPluginRuntimes();
    vi.restoreAllMocks();
    await makeTreeWritable(testDir);
    await rm(testDir, { recursive: true, force: true });
    expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
  });

  function makeRuntime(opts: {
    onDisable?: (id: string) => void;
    onEnable?: (id: string) => void;
    onActiveStateChange?: (id: string, enabled: boolean) => Promise<void> | void;
  } = {}) {
    return makeTestPluginRuntime(
      { rootDir: testDir, registryPath, pluginsRoot: installedDir },
      { ...opts, installReceiptCacheRoot: testDir },
    );
  }

  function makeLifecycle(
    runtime: ReturnType<typeof makeRuntime>,
    onContributionsUpdated: () => void = vi.fn(),
  ): PluginBundleLifecycle {
    return new PluginBundleLifecycle({
      pluginRuntime: runtime,
      receiptCacheRoot: testDir,
      skillStore: new SkillStore({ userDir: join(testDir, "skills") }),
      skillOverlay: { clearPluginGeneration: vi.fn() },
      personaPromptStore: new PersonaPromptStore({ userDir: join(testDir, "prompts") }),
      hookManager: new ScriptHookManager(),
      revokeOperationGeneration: vi.fn(),
      onContributionsUpdated,
      mcpManager: {
        bundledServerIdsForPlugin: vi.fn(() => []),
        prepareBundledGeneration: vi.fn(async () => ({ records: [], predecessorServerIds: [], predecessorToolNames: [],
          registryReplacement: { publish: vi.fn(), cancel: vi.fn(), replacementTools: [] }, published: false })),
        publishBundledGeneration: vi.fn(),
        discardBundledGeneration: vi.fn(async () => undefined),
        retirePublishedMcpReplacement: vi.fn(async () => undefined),
        disconnectBundledGeneration: vi.fn(async () => undefined),
      } as never,
      loopbackManager: {
        prepareGeneration: vi.fn(async () => ({})),
        prepareRemoval: vi.fn(() => ({})),
        publishGeneration: vi.fn(), postPublishGeneration: vi.fn(),
        discardGeneration: vi.fn(async () => undefined), retireGeneration: vi.fn(async () => undefined),
      } as never,
    });
  }

  it("defaults to active (enabled !== false) for a freshly loaded plugin", async () => {
    const runtime = makeRuntime();
    await runtime.startAll();
    expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
  });

  it("disable publishes an inactive pointer, drains runtime, persists false, and fires the callback", async () => {
    const changes: Array<{ id: string; enabled: boolean }> = [];
    const runtime = makeRuntime({ onActiveStateChange: (id, enabled) => changes.push({ id, enabled }) });
    await runtime.startAll();
    expect(runtime.listPluginIds()).toContain("se-plugin");

    await runtime.setPluginEnabled("se-plugin", false);

    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    expect(runtime.listPluginIds()).not.toContain("se-plugin");
    expect(changes).toEqual([{ id: "se-plugin", enabled: false }]);

    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(false);

    // Retain disabled metadata for verified explicit re-enable.
    const card = runtime.listPluginCards().find((c) => c.id === "se-plugin");
    expect(card?.loadStatus).toBe("disabled");
    expect(card?.runtimeLoaded).toBe(false);
    expect(card?.active).toBe(false);
  });

  it("re-enable marks active + persists enabled=true + fires active-state callback", async () => {
    const changes: Array<{ id: string; enabled: boolean }> = [];
    const runtime = makeRuntime({ onActiveStateChange: (id, enabled) => changes.push({ id, enabled }) });
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    changes.length = 0;

    await runtime.setPluginEnabled("se-plugin", true);

    expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
    expect(changes).toEqual([{ id: "se-plugin", enabled: true }]);
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(true);
    const card = runtime.listPluginCards().find((c) => c.id === "se-plugin");
    expect(card?.loadStatus).toBe("loaded");
    expect(card?.runtimeLoaded).toBe(true);
    expect(card?.active).toBe(true);
  });

  it("keeps a consumer inactive when its required provider is disabled", async () => {
    const providerId = "calendar-provider";
    const providerDir = join(installedDir, providerId);
    const providerManifestPath = join(providerDir, "plugin.json");
    await mkdir(providerDir, { recursive: true });
    await writeFile(
      join(providerDir, "entry.mjs"),
      `export default async function createPlugin() {
  return { handlers: { calendar_provider_ping: async () => "pong" } };
}`,
      "utf-8",
    );
    await writeFile(
      providerManifestPath,
      JSON.stringify(servedAgentPluginsDocument({
        id: providerId,
        name: "Calendar provider",
        version: "1.0.0",
        entry: "entry.mjs",
        tools: [{ name: "calendar_provider_ping", description: "calendar provider ping", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } }],
        capabilities: ["calendar-source"],
        description: "set-enabled provider fixture",
      })),
      "utf-8");
    const consumerManifest = JSON.parse(await readFile(manifestPath, "utf-8"));
    patchAveFields(consumerManifest, {
      requires: { hostProtocol: "5", capabilities: ["calendar-source"] },
    });
    await writeFile(manifestPath, JSON.stringify(consumerManifest), "utf-8");
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        plugins: [
          { id: "se-plugin", manifestPath, enabled: false },
          { id: providerId, manifestPath: providerManifestPath, enabled: false },
        ],
      }),
      "utf-8",
    );
    const { receipt: consumerReceipt } = await buildInstallReceipt(join(installedDir, "se-plugin"), {
      pluginId: "se-plugin",
      version: "1.0.0",
      installSource: "marketplace",
      artifactSha256: "c".repeat(64),
      signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"],
      installedAt: new Date(0).toISOString(),
    });
    const { receipt: providerReceipt } = await buildInstallReceipt(providerDir, {
      pluginId: providerId,
      version: "1.0.0",
      installSource: "marketplace",
      artifactSha256: "d".repeat(64),
      signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"],
      installedAt: new Date(0).toISOString(),
    });
    await writeInstallReceipt(testDir, consumerReceipt);
    await writeInstallReceipt(testDir, providerReceipt);

    const runtime = makeRuntime();
    await runtime.startAll();

    await expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toThrow(
      "missing required capabilities: calendar-source",
    );
    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    expect(runtime.listPluginIds()).not.toContain("se-plugin");
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(false);
  });

  it("re-enables with the registry entry's origin, so a host-secret grant survives the toggle", async () => {
    const origin = {
      sourceId: "ave",
      sourceOrigin: "official" as const,
      commit: "c".repeat(40),
      packagePath: "plugins/se-plugin",
      version: "1.0.0",
      rung: "legacy" as const,
      artifactSha256: null,
      installedAt: new Date(0).toISOString(),
    };
    const manifestSha256 = sha256Hex(canonicalJSON(JSON.parse(await readFile(manifestPath, "utf-8"))));
    await writeFile(
      registryPath,
      JSON.stringify({ version: 1, plugins: [{ id: "se-plugin", manifestPath, enabled: true, installSource: "user", manifestSha256, origin }] }),
      "utf-8",
    );
    const candidates: Array<Readonly<PluginRegistryTrust> | undefined> = [];
    const runtime = makeTestPluginRuntime(
      { rootDir: testDir, registryPath, pluginsRoot: installedDir },
      {
        installReceiptCacheRoot: testDir,
        createHostApi: (...args) => {
          candidates.push(args[5]);
          return createNoopHostApiForTests(args[0], args[1], args[2]);
        },
      },
    );
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    candidates.length = 0;
    await runtime.setPluginEnabled("se-plugin", true);

    expect(candidates).toEqual([{ installSource: "user", manifestSha256, origin }]);
  });

  it("binds the background review subject before the runtime reports an enable or restart", async () => {
    const approvals = new PluginBackgroundEffectApprovals();
    const atEnable: Array<Promise<unknown>> = [];
    const runtime = makeTestPluginRuntime(
      { rootDir: testDir, registryPath, pluginsRoot: installedDir },
      {
        installReceiptCacheRoot: testDir,
        onEnable: (id) => { atEnable.push(approvals.currentSubject(id)); },
        createHostApi: (...args) => {
          const [pluginId, manifest, , incarnation, , entry] = args;
          incarnation.registerDisposer(approvals.bindSubject(pluginId, async () => backgroundEffectSubject(manifest, entry)));
          return createNoopHostApiForTests(args[0], args[1], args[2]);
        },
      },
    );
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    expect(await approvals.currentSubject("se-plugin")).toBeNull();
    await runtime.setPluginEnabled("se-plugin", true);
    await runtime.restartPlugin("se-plugin");

    expect(atEnable).toHaveLength(2);
    for (const subject of await Promise.all(atEnable)) expect(subject).toMatchObject({ pluginId: "se-plugin" });
  });

  it("re-enables a canonical manifest through its raw registry alias receipt", async () => {
    const installId = "se-plugin-marketplace";
    const pluginDir = join(installedDir, "se-plugin");
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        plugins: [{ id: installId, manifestPath, enabled: true }],
      }),
      "utf-8",
    );
    await rm(installReceiptPath(testDir, "se-plugin"), { force: true });
    const { receipt } = await buildInstallReceipt(pluginDir, {
      pluginId: installId,
      version: "1.0.0",
      installSource: "marketplace",
      artifactSha256: "b".repeat(64),
      signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"],
      installedAt: new Date(0).toISOString(),
    });
    await writeInstallReceipt(testDir, receipt);

    const runtime = makeRuntime();
    await runtime.startAll();
    expect(runtime.resolvePluginInstallId("se-plugin")).toBe(installId);
    const stateChanged = vi.fn();
    runtime.subscribePluginStateChange(stateChanged);

    await runtime.setPluginEnabled(installId, false);
    await runtime.setPluginEnabled(installId, true);
    await runtime.setPluginEnabled(installId, true);
    expect(stateChanged.mock.calls).toEqual([["se-plugin", false], ["se-plugin", true]]);

    await expect(runtime.call("se_ping")).resolves.toBe("pong");
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((plugin: { id: string }) => plugin.id === installId).enabled)
      .toBe(true);
  });

  it("uninstalls an inactive plugin and permits a clean same-id reinstall", async () => {
    const runtime = makeRuntime();
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);

    const removed = await runtime.removePluginWithCommit(
      "se-plugin",
      async () => {
        await writeFile(
          registryPath,
          JSON.stringify({ version: 1, plugins: [] }),
          "utf-8",
        );
        return "removed";
      },
    );

    expect(removed).toBe("removed");
    expect(runtime.listPluginCards().find((card) => card.id === "se-plugin")).toBeUndefined();

    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        plugins: [{ id: "se-plugin", manifestPath, enabled: true }],
      }),
      "utf-8",
    );
    await expect(runtime.addPlugin("se-plugin")).resolves.toBe("started");
    expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
    await expect(runtime.call("se_ping")).resolves.toBe("pong");
  });

  it("preserves a later enable while an earlier disable commit is delayed", async () => {
    const changes: boolean[] = [];
    const runtime = makeRuntime({
      onActiveStateChange: (_id, enabled) => changes.push(enabled),
    });
    await runtime.startAll();
    const commit = holdRegistryCommit();

    const disable = runtime.setPluginEnabled("se-plugin", false);
    await commit.started;
    const enable = runtime.setPluginEnabled("se-plugin", true);
    commit.release();
    await Promise.all([disable, enable]);

    expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
    expect(changes).toEqual([false, true]);
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(true);
  });

  it("preserves a later disable while an earlier enable commit is delayed", async () => {
    const changes: boolean[] = [];
    const runtime = makeRuntime({
      onActiveStateChange: (_id, enabled) => changes.push(enabled),
    });
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    changes.length = 0;
    const commit = holdRegistryCommit();

    const enable = runtime.setPluginEnabled("se-plugin", true);
    await commit.started;
    const disable = runtime.setPluginEnabled("se-plugin", false);
    commit.release();
    await Promise.all([enable, disable]);

    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    expect(changes).toEqual([true, false]);
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(false);
  });

  it("admits no new runtime call after disable", async () => {
    const runtime = makeRuntime();
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    await expect(runtime.call("se_ping")).rejects.toThrow("Plugin method not found: se_ping");
  });

  it("stays off, and is saved as off, when the extension refuses to start", async () => {
    const pluginDir = join(installedDir, "se-plugin");
    const refusing = join(testDir, "refuse-start");
    await writeFile(join(pluginDir, "entry.mjs"), `import { existsSync } from "node:fs";
export default async function createPlugin() {
  return { handlers: { se_ping: async () => "pong" },
    start: async () => { if (existsSync(${JSON.stringify(refusing)})) throw new Error("start refused"); } };
}`);
    const { receipt } = await buildInstallReceipt(pluginDir, {
      pluginId: "se-plugin", version: "1.0.0", installSource: "marketplace", artifactSha256: "a".repeat(64), signerKeyId: "prod-v1",
      files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
    });
    await writeInstallReceipt(testDir, receipt);
    const runtime = makeRuntime();
    await runtime.startAll();
    await runtime.setPluginEnabled("se-plugin", false);
    await writeFile(refusing, "");

    await expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toThrow("start refused");

    expect(runtime.listPluginCards()[0]).toMatchObject({ loadStatus: "disabled", active: false });
    const registry = JSON.parse(await readFile(registryPath, "utf-8")) as { plugins: { enabled: boolean }[] };
    expect(registry.plugins[0]?.enabled).toBe(false);
  });

  describe("a kept switch-on that does not take place", () => {
    // Read in one step: Ave renames over the file with a blocking wait, and a half-done read here would keep it locked meanwhile.
    const saved = () => (JSON.parse(readFileSync(registryPath, "utf-8")) as { plugins: { enabled: boolean }[] }).plugins[0]?.enabled;

    /** Switched off and on again while the old process outlives every stop attempt; its end then settles the switch-on. */
    async function keepSwitchOn() {
      const runtime = makeRuntime();
      runtime.setGenerationAccess(makeLifecycle(runtime));
      await runtime.startAll();
      const instance = runtime.getRuntimeGenerationProjection("se-plugin")?.instance;
      if (!instance?.stop) throw new Error("Plugin stop fixture is missing");
      const originalStop = instance.stop.bind(instance);
      let end!: () => void;
      let failToEnd!: (error: Error) => void;
      const ended = new Promise<void>((resolve, reject) => { end = resolve; failToEnd = reject; });
      ended.catch(() => undefined);
      const processEnded = new Promise<void>((resolve) => {
        vi.spyOn(instance, "stop").mockImplementation(async () => {
          await originalStop();
          resolve();
          await ended;
        });
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const off = expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow("generation retirement failed");
      await processEnded;
      await vi.advanceTimersByTimeAsync(STOP_RETRY_WINDOW_MS);
      await off;
      const on = expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toMatchObject({ code: "plugin-enable-deferred" });
      await vi.advanceTimersByTimeAsync(STOP_RETRY_WINDOW_MS);
      await on;
      vi.useRealTimers();
      expect(saved()).toBe(true);
      return { runtime, end, failToEnd };
    }

    /** Another program holds registry.json during the next save, as on Windows. */
    function lockNextSave(during: () => void = () => undefined): { met: () => boolean } {
      let met = false;
      registryCommitGate.refuseNext = () => {
        met = true;
        during();
        // The spy answers undefined after its one value, so Windows keeps its own.
        if (process.platform !== "win32") vi.spyOn(process, "platform", "get").mockReturnValueOnce("win32");
        throw Object.assign(new Error("registry.json is in use"), { code: "EPERM" });
      };
      return { met: () => met };
    }

    function failRetirement(runtime: ReturnType<typeof makeRuntime>, phase: "runtime.stop" | "runtime.drain") {
      const prepare = runtime.prepareRuntimeRetirement.bind(runtime);
      const run = vi.fn(async () => { throw new Error("forced retirement failure"); });
      const spy = vi.spyOn(runtime, "prepareRuntimeRetirement").mockImplementation((view, attempt) =>
        prepare(view, attempt).map(step => step.phase === phase ? { ...step, run } : step));
      return { run, restore: () => spy.mockRestore() };
    }

    it("is refused, not promised, when the retirement it waited behind has already failed", async () => {
      const runtime = makeRuntime();
      runtime.setGenerationAccess(makeLifecycle(runtime));
      await runtime.startAll();
      const retirement = failRetirement(runtime, "runtime.drain");
      await expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow("generation retirement failed");
      await vi.waitFor(() => expect(retirement.run).toHaveBeenCalledTimes(4));
      const refused = await runtime.setPluginEnabled("se-plugin", true).then(() => undefined, (error: unknown) => error);
      expect(refused).toMatchObject({ message: expect.stringContaining("shutdown is unconfirmed") });
      expect(refused).not.toHaveProperty("code");
      expect(retirement.run).toHaveBeenCalledTimes(9);
      expect(saved()).toBe(false);
      expect(runtime.listPluginCards()[0]).toMatchObject({ loadStatus: "failed", active: false });
      expect(runtime.listPluginCards()[0]?.enableKept).not.toBe(true);

      retirement.restore();
      await runtime.setPluginEnabled("se-plugin", true);
      await expect(runtime.call("se_ping")).resolves.toBe("pong");
    }, 20_000);

    it("is saved as off when it is repeated behind a retirement that then fails", async () => {
      const { runtime, end } = await keepSwitchOn();
      const retirement = failRetirement(runtime, "runtime.stop");
      end();
      await vi.waitFor(() => expect(retirement.run).toHaveBeenCalledTimes(1));
      await expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toThrow("shutdown is unconfirmed");
      expect(saved()).toBe(false);
      retirement.restore();
      await runtime.setPluginEnabled("se-plugin", true);
      expect(saved()).toBe(true);
    }, 20_000);

    it("is saved as off when the start is refused and the file is locked once", async () => {
      const { end } = await keepSwitchOn();
      const entry = join(installedDir, "se-plugin", "entry.mjs");
      await writeFile(entry, `${await readFile(entry, "utf-8")}\n// changed after the install`);
      const lock = lockNextSave();
      end();
      await vi.waitFor(() => expect(saved()).toBe(false), { timeout: 10_000 });
      expect(lock.met()).toBe(true);
    }, 20_000);

    it("is saved as off when the old process fails to end and the file is locked once", async () => {
      const { failToEnd } = await keepSwitchOn();
      const lock = lockNextSave();
      failToEnd(new Error("stop failed"));
      await vi.waitFor(() => expect(saved()).toBe(false), { timeout: 10_000 });
      expect(lock.met()).toBe(true);
    }, 20_000);

    it("stays saved as on when Ave quits while the file is locked", async () => {
      const { runtime, failToEnd } = await keepSwitchOn();
      let quit: Promise<unknown> | undefined;
      const lock = lockNextSave(() => { quit = runtime.stopAll(); });
      failToEnd(new Error("stop failed"));
      await vi.waitFor(() => expect(lock.met()).toBe(true), { timeout: 10_000 });
      await quit;
      await withPluginInstallLock("se-plugin", async () => undefined);
      expect(saved()).toBe(true);
    }, 20_000);
  });

  it("throws for an unknown plugin id", async () => {
    const runtime = makeRuntime();
    await runtime.startAll();
    await expect(runtime.setPluginEnabled("nope", false)).rejects.toThrow("Plugin not found: nope");
  });

  it("fails closed when the loaded plugin is missing from registry.json", async () => {
    const runtime = makeRuntime();
    await runtime.startAll();
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");

    await expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow(
      "Plugin not found in registry: se-plugin",
    );

    expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
    const card = runtime.listPluginCards().find((c) => c.id === "se-plugin");
    expect(card?.loadStatus).toBe("loaded");
    expect(card?.runtimeLoaded).toBe(true);
    expect(card?.active).toBe(true);
  });

  it("keeps committed state aligned when a post-commit host callback fails", async () => {
    const onActiveStateChange = vi.fn(async () => { throw new Error("MCP projection failed"); });
    const runtime = makeRuntime({ onActiveStateChange });
    await runtime.startAll();

    const stateChanged = vi.fn();
    runtime.subscribePluginStateChange(stateChanged);
    await expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow("MCP projection failed");
    expect(stateChanged).toHaveBeenCalledExactlyOnceWith("se-plugin", false);

    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(false);
  });

  it("projects the committed inactive state even when runtime retirement fails", async () => {
    const onActiveStateChange = vi.fn();
    const runtime = makeRuntime({ onActiveStateChange });
    await runtime.startAll();
    const prepareRuntimeRetirement =
      runtime.prepareRuntimeRetirement.bind(runtime);
    vi.spyOn(runtime, "prepareRuntimeRetirement").mockImplementation(
      (projection) =>
        prepareRuntimeRetirement(projection).map((step) =>
          step.phase === "runtime.drain"
            ? Object.freeze({
                ...step,
                run: async () => {
                  throw new Error("retirement drain failed");
                },
              })
            : step),
    );

    const stateChanged = vi.fn();
    runtime.subscribePluginStateChange(stateChanged);
    await expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow(
      /generation retirement failed/,
    );

    expect(onActiveStateChange).toHaveBeenCalledWith("se-plugin", false);
    expect(stateChanged).toHaveBeenCalledExactlyOnceWith("se-plugin", false);
    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    const registry = JSON.parse(await readFile(registryPath, "utf-8"));
    expect(registry.plugins.find((p: { id: string }) => p.id === "se-plugin").enabled).toBe(false);
  });

  it.each([false, true])("reports stopping throughout a leased generation drain, retirement failure=%s", async (failRetirement) => {
    const runtime = makeRuntime();
    const onContributionsUpdated = vi.fn();
    const lifecycle = makeLifecycle(runtime, onContributionsUpdated);
    runtime.setGenerationAccess(lifecycle);
    await runtime.startAll();
    const lease = await lifecycle.acquire("se-plugin");
    const prepare = runtime.prepareRuntimeRetirement.bind(runtime);
    const retirement = failRetirement ? vi.spyOn(runtime, "prepareRuntimeRetirement").mockImplementation(view =>
      prepare(view).map(step => step.phase === "runtime.drain"
        ? { ...step, run: async () => { throw new Error("forced retirement failure"); } }
        : step)) : undefined;
    let settled = false;
    let stoppedCard: ReturnType<typeof runtime.listPluginCards>[number] | undefined;
    const published = new Promise<void>((resolve) => {
      onContributionsUpdated.mockImplementationOnce(resolve);
    });
    const disable = runtime.setPluginEnabled("se-plugin", false).then(
      () => { settled = true; }, error => { settled = true; return error; },
    );
    try {
      // Publication follows the durable registry commit and precedes the leased drain.
      await Promise.race([published, disable]);
      expect(lifecycle.getActive("se-plugin")).toBeUndefined();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (const wait of [60_000, 60_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        expect(settled).toBe(false);
        const card = runtime.listPluginCards().find(card => card.id === "se-plugin");
        expect(card).toMatchObject({ loadStatus: "disabled", stopping: true, active: false, runtimeLoaded: false });
        expect(card?.installFailureMessage).toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
      lease.release();
      await disable;
      stoppedCard = runtime.listPluginCards().find(card => card.id === "se-plugin");
      retirement?.mockRestore();
      if (failRetirement) await runtime.setPluginEnabled("se-plugin", false);
    }
    expect(stoppedCard).toMatchObject({
      loadStatus: failRetirement ? "failed" : "disabled",
      ...(failRetirement ? { installFailureMessage: expect.stringContaining("unconfirmed; retry") } : {}),
    });
    expect(stoppedCard?.stopping).toBeUndefined();
  });

  describe("a card whose tool has already returned", () => {
    const ALERTING = `export default async function createPlugin({ hostApi }) {
  return { handlers: {
    se_ping: async () => "pong", other_ping: async () => "pong",
    se_raise: async () => { hostApi.raiseAlert({ kind: "reply", key: "se" }).catch(() => {}); return "returned"; },
    other_raise: async () => { hostApi.raiseAlert({ kind: "reply", key: "other" }).catch(() => {}); return "returned"; },
  }, start: async () => {}, stop: async () => {} };
}`;

    async function installAlerting(id: string, prefix: string) {
      const pluginDir = join(installedDir, id);
      await mkdir(pluginDir, { recursive: true });
      await writeFile(join(pluginDir, "entry.mjs"), ALERTING, "utf-8");
      await writeFile(join(pluginDir, "plugin.json"), JSON.stringify(servedAgentPluginsDocument({
        id, name: id, version: "1.0.0", entry: "entry.mjs", description: "alerting test",
        tools: ["ping", "raise"].map(name => ({
          name: `${prefix}_${name}`, description: `${prefix}_${name} tool`, inputSchema: { type: "object", properties: {} },
        })),
      })), "utf-8");
      const { receipt } = await buildInstallReceipt(pluginDir, {
        pluginId: id, version: "1.0.0", installSource: "marketplace", artifactSha256: "a".repeat(64),
        signerKeyId: "prod-v1", files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
      });
      await writeInstallReceipt(testDir, receipt);
      return { id, manifestPath: join(pluginDir, "plugin.json"), enabled: true };
    }

    it("goes with its extension's process and with nothing else", async () => {
      const plugins = [await installAlerting("se-plugin", "se"), await installAlerting("other-plugin", "other")];
      await writeFile(registryPath, JSON.stringify({ version: 1, plugins }), "utf-8");
      const desk = { isDestroyed: () => false, send: vi.fn() };
      const remote = { isDestroyed: () => false, send: vi.fn() };
      let surface = testSurface(desk);
      const gate = new ApprovalGate(() => surface);
      const settled: string[] = [];
      gate.observePending({ onPending: () => undefined, onSettled: requestId => { settled.push(requestId); } });
      const rules = join(testDir, "permissions.json");
      const permissionManager = new PermissionManager(rules);
      permissionManager.setMode("strict");
      const savedRules = await readFile(rules, "utf-8").catch(() => undefined);
      const raised = vi.fn(async () => ({ status: "raised" as const, alertId: "alert",
        delivered: { card: true, osNotification: false, toast: false } }));
      const refusals = vi.fn();
      const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir }, {
        installReceiptCacheRoot: testDir,
        createHostApi: (pluginId, manifest, dataDir, incarnation) => {
          const guarded = enforceMutatingEffects({ raiseAlert: raised }, {
            pluginId, approvalGate: gate, permissionManager, assertActive: () => undefined,
          });
          return {
            ...createNoopHostApiForTests(pluginId, manifest, dataDir),
            raiseAlert: () => incarnation.trackOperation(guarded.raiseAlert()),
          };
        },
      });
      await runtime.startAll();
      const call = (method: string) => runWithEffectGateContext(
        { headless: false, approvalSurface: "interactive", toolName: method, sessionId: "session-1" },
        async () => await runtime.call(method), undefined, refusals,
      );
      const open = () => gate.listPendingRendererRequests(surface).map(card => card.sourcePluginId ?? card.id);

      await expect(call("se_raise")).resolves.toBe("returned");
      await expect(call("other_raise")).resolves.toBe("returned");
      const turn = new AbortController();
      const conversation = gate.requestAndWait({
        id: "conversation-card", category: "tool", toolName: "bash", args: {}, reason: "ask", source: "builtin",
        sessionId: "session-1", createdAt: Date.now(), abortSignal: turn.signal,
      });
      await vi.waitFor(() => expect(open().sort()).toEqual(["conversation-card", "other-plugin", "se-plugin"]));
      await expect(call("se_ping")).resolves.toBe("pong");
      surface = testSurface(remote);
      expect(open()).toContain("se-plugin");
      const card = gate.listPendingRendererRequests(surface).find(entry => entry.sourcePluginId === "se-plugin") as ApprovalRequest;

      const log = vi.spyOn(permissionLog, "logPermissionEvent");
      await expect(runtime.setPluginEnabled("se-plugin", false)).resolves.toBeUndefined();

      expect(open().sort()).toEqual(["conversation-card", "other-plugin"]);
      expect(settled).toEqual([card.id]);
      for (const shown of [desk, remote]) {
        const retired = shown.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_SETTLED).map(([, body]) => body.requestId);
        expect(retired).toEqual([card.id]);
      }
      expect(log.mock.calls.filter(([event]) => event === "approval_cancelled")).toHaveLength(1);
      const late = { requestId: card.id, choice: "allow-always" as const, nonce: card.nonce, hmac: card.hmac };
      expect(gate.resolve(card.id, late)).toBeNull();
      expect(refusals).not.toHaveBeenCalled();
      expect(raised).not.toHaveBeenCalled();
      expect(await readFile(rules, "utf-8").catch(() => undefined)).toBe(savedRules);

      await runtime.setPluginEnabled("se-plugin", true);
      await expect(call("se_ping")).resolves.toBe("pong");
      expect(open().sort()).toEqual(["conversation-card", "other-plugin"]);
      turn.abort();
      await conversation;
    }, 60_000);
  });

  describe("a person's switch-off while a call is open", () => {
    const notes = (name: string) => join(testDir, name);
    const source = (prefix: string, withStop: boolean) => `import { existsSync, writeFileSync } from "node:fs";
export default async function createPlugin({ hostApi }) {
  return { handlers: {
    ${prefix}_ping: async () => "pong",
    ${prefix}_hang: async () => {
      writeFileSync(${JSON.stringify(notes(`${prefix}-begun`))}, "");
      while (!existsSync(${JSON.stringify(notes(`${prefix}-go`))})) await new Promise(r => setTimeout(r, 20));
      return "finished";
    },
    ${prefix}_ask: async () => { await hostApi.raiseAlert({ kind: "reply", key: "${prefix}" }); return "raised"; },
  }, start: async () => {},${withStop ? ` stop: async () => {
      hostApi.raiseAlert({ kind: "reply", key: "late" }).catch(() => {});
      writeFileSync(${JSON.stringify(notes(`${prefix}-stopped`))}, "");
    }` : ""} };
}`;

    async function install(id: string, prefix: string, withStop: boolean) {
      const pluginDir = join(installedDir, id);
      await mkdir(pluginDir, { recursive: true });
      await writeFile(join(pluginDir, "entry.mjs"), source(prefix, withStop), "utf-8");
      await writeFile(join(pluginDir, "plugin.json"), JSON.stringify(servedAgentPluginsDocument({
        id, name: id, version: "1.0.0", entry: "entry.mjs", description: "switch-off test",
        tools: ["ping", "hang", "ask"].map(name => ({
          name: `${prefix}_${name}`, description: `${prefix}_${name} tool`, inputSchema: { type: "object", properties: {} },
        })),
      })), "utf-8");
      const { receipt } = await buildInstallReceipt(pluginDir, {
        pluginId: id, version: "1.0.0", installSource: "marketplace", artifactSha256: "a".repeat(64),
        signerKeyId: "prod-v1", files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
      });
      await writeInstallReceipt(testDir, receipt);
      return { id, manifestPath: join(pluginDir, "plugin.json"), enabled: true };
    }

    const exists = (name: string) => lstat(notes(name)).then(() => true, () => false);
    const savedState = async () => (JSON.parse(await readFile(registryPath, "utf-8")) as { plugins: { id: string; enabled: boolean }[] })
      .plugins.find(plugin => plugin.id === "se-plugin")?.enabled;

    /** Two extensions in their own processes behind the production lifecycle. */
    async function twoExtensions(withStop = true) {
      const plugins = [await install("se-plugin", "se", withStop), await install("other-plugin", "other", true)];
      await writeFile(registryPath, JSON.stringify({ version: 1, plugins }), "utf-8");
      const page = { isDestroyed: () => false, send: vi.fn() };
      const surface = testSurface(page);
      const gate = new ApprovalGate(() => surface);
      const permissionManager = new PermissionManager(join(testDir, "permissions.json"));
      permissionManager.setMode("strict");
      const raised = vi.fn(async () => ({ status: "raised" as const, alertId: "alert",
        delivered: { card: true, osNotification: false, toast: false } }));
      const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir }, {
        installReceiptCacheRoot: testDir,
        createHostApi: (pluginId, manifest, dataDir, incarnation) => {
          const guarded = enforceMutatingEffects({ raiseAlert: raised }, {
            pluginId, approvalGate: gate, permissionManager, assertActive: () => undefined,
          });
          return {
            ...createNoopHostApiForTests(pluginId, manifest, dataDir),
            raiseAlert: () => incarnation.trackOperation(guarded.raiseAlert()),
          };
        },
      });
      runtime.setGenerationAccess(makeLifecycle(runtime));
      await runtime.startAll();
      const call = (method: string) => runWithEffectGateContext(
        { headless: false, approvalSurface: "interactive", toolName: method, sessionId: "session-1" },
        async () => await runtime.call(method),
      ).then(value => ({ value }), (error: Error) => ({ error: error.message }));
      const open = () => gate.listPendingRendererRequests(surface).map(card => card.sourcePluginId);
      const withdrawn = () => page.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_SETTLED).length;
      return { runtime, call, open, withdrawn, raised };
    }

    it.each([true, false])("ends the call and its process, and leaves the other extension's call alone (stop hook: %s)", async (withStop) => {
      const h = await twoExtensions(withStop);
      const cut = h.call("se_hang");
      const kept = h.call("other_hang");
      await vi.waitFor(async () => expect([await exists("se-begun"), await exists("other-begun")]).toEqual([true, true]), 10_000);

      const from = Date.now();
      await h.runtime.setPluginEnabled("se-plugin", false);
      expect(Date.now() - from).toBeGreaterThanOrEqual(990);

      expect(await cut).toEqual({ error: "extension switched off" });
      expect(await exists("se-stopped")).toBe(withStop);
      expect(await savedState()).toBe(false);
      await writeFile(notes("other-go"), "");
      expect(await kept).toEqual({ value: "finished" });
      expect(await exists("other-stopped")).toBe(false);
    }, 60_000);

    it("takes the card of the waiting call along, and leaves the other extension's card alone", async () => {
      const h = await twoExtensions();
      const cut = h.call("se_ask");
      const kept = h.call("other_ask");
      await vi.waitFor(() => expect(h.open().sort()).toEqual(["other-plugin", "se-plugin"]), 10_000);
      await h.runtime.setPluginEnabled("se-plugin", false);
      expect(await cut).toEqual({ error: "extension switched off" });
      expect(await exists("se-stopped")).toBe(true);
      expect(h.open()).toEqual(["other-plugin"]);
      expect(h.withdrawn()).toBe(1);
      expect(h.raised).not.toHaveBeenCalled();
      await h.runtime.setPluginEnabled("other-plugin", false);
      expect(await kept).toEqual({ error: "extension switched off" });
    }, 60_000);

    it("lets a call finish that needs less than the second", async () => {
      const h = await twoExtensions();
      const running = h.call("se_hang");
      await vi.waitFor(async () => expect(await exists("se-begun")).toBe(true), 10_000);
      const off = h.runtime.setPluginEnabled("se-plugin", false);
      await writeFile(notes("se-go"), "");
      expect(await running).toEqual({ value: "finished" });
      await off;
      expect(await exists("se-stopped")).toBe(true);
    }, 60_000);

    it("takes a second switch-off and a switch-on during the wait in the order they were pressed", async () => {
      const h = await twoExtensions();
      const running = h.call("se_hang");
      await vi.waitFor(async () => expect(await exists("se-begun")).toBe(true), 10_000);
      const pressed = [false, false, true].map(enabled => h.runtime.setPluginEnabled("se-plugin", enabled));
      expect(await running).toEqual({ error: "extension switched off" });
      await Promise.all(pressed);
      expect(await savedState()).toBe(true);
      expect(await h.call("se_ping")).toEqual({ value: "pong" });
    }, 60_000);
  });

  it("captures an intentional stop deadline and still logs an unexpected stop failure", async () => {
    const runtime = makeRuntime();
    const stopRuntime = runtime as unknown as {
      stopPluginInstance: (typeof runtime)["stopPluginInstance"];
    };
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const timeouts = captureExpectedStopTimeouts();
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stopFailure = new Error("unexpected stop rejection");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const timedStop = stopRuntime.stopPluginInstance("se-plugin", { handlers: {}, stop: () => stopGate }, undefined, false);
      await vi.advanceTimersByTimeAsync(2000);
      await expect(timedStop).resolves.toBe(false);
      expect(timeouts).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalled();

      await expect(stopRuntime.stopPluginInstance("se-plugin", {
        handlers: {},
        stop: async () => { throw stopFailure; },
      })).resolves.toBe(false);
      expect(stderr).toHaveBeenCalledExactlyOnceWith("[plugin-lifecycle] plugin stop failed", {
        pluginId: "se-plugin",
        phase: lifecycleLog.PluginPhase.STOP_FAIL,
        err: stopFailure,
      });
    } finally {
      releaseStop();
      vi.useRealTimers();
    }
  });

  it.each([
    [1999, 1, false],
    [2000, 2, false],
    [2001, 2, false],
    [STOP_RETRY_WINDOW_MS - 1, 3, false],
    [STOP_RETRY_WINDOW_MS, 4, true],
    [STOP_RETRY_WINDOW_MS + 1, 4, true],
  ] as const)("settles a disable released at %s ms in %s retirement attempts, caller timed out=%s", async (releaseMs, attempts, callerTimedOut) => {
    const runtime = makeRuntime();
    const lifecycle = makeLifecycle(runtime);
    runtime.setGenerationAccess(lifecycle);
    await runtime.startAll();
    const projection = runtime.getRuntimeGenerationProjection("se-plugin");
    if (!projection?.instance.stop) throw new Error("Plugin stop fixture is missing");
    const originalStop = projection.instance.stop.bind(projection.instance);
    let entered!: () => void;
    const inStop = new Promise<void>(resolve => { entered = resolve; });
    let settled!: () => void;
    const stopSettled = new Promise<void>(resolve => { settled = resolve; });
    let confirmStop!: () => void;
    const stopGate = new Promise<void>(resolve => { confirmStop = resolve; });
    const stop = vi.spyOn(projection.instance, "stop").mockImplementation(async () => {
      entered();
      await new Promise(resolve => setTimeout(resolve, releaseMs));
      await stopGate;
      await originalStop();
      settled();
    });
    const retirement = vi.spyOn(runtime, "prepareRuntimeRetirement");
    const timeouts = captureExpectedStopTimeouts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const disable = runtime.setPluginEnabled("se-plugin", false).then(
      () => ({ error: undefined }), error => ({ error }),
    );
    await inStop;
    // A release at the deadline cannot confirm shutdown until clock advancement ends.
    await vi.advanceTimersByTimeAsync(releaseMs);
    confirmStop();
    await stopSettled;
    // Let a timed-out attempt retry only after real child shutdown has confirmed.
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await disable;
    vi.useRealTimers();
    if (callerTimedOut) expect(outcome.error).toBeInstanceOf(Error);
    else expect(outcome.error).toBeUndefined();
    await vi.waitFor(() => {
      const card = runtime.listPluginCards().find(card => card.id === "se-plugin");
      expect(card?.loadStatus).toBe("disabled");
      expect(card?.stopping).toBeUndefined();
    });
    expect(retirement).toHaveBeenCalledTimes(attempts);
    expect(timeouts).toHaveBeenCalledTimes(attempts - 1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    expect(lifecycle.getActive("se-plugin")).toBeUndefined();
    const card = runtime.listPluginCards().find(card => card.id === "se-plugin");
    expect(card).toMatchObject({ loadStatus: "disabled", active: false, runtimeLoaded: false });
    expect(card?.stopping).toBeUndefined();
    expect(JSON.parse(await readFile(registryPath, "utf8")).plugins[0].enabled).toBe(false);
    const journal = JSON.parse(await readFile(join(testDir, "plugin-retirement-journal.json"), "utf8"));
    expect(journal.retirements).toEqual([]);
    await runtime.setPluginEnabled("se-plugin", true);
    await expect(runtime.call("se_ping")).resolves.toBe("pong");
    await runtime.setPluginEnabled("se-plugin", false);
  });

  it.each([
    [2500, false, "recover"],
    [12000, false, "recover"],
    [12000, true, "recover"],
    [12000, false, "remove"],
    [12000, false, "reject"],
    [12000, false, "effects"],
    [12000, false, "overlap"],
  ] as const)("settles a committed disable after a %s ms release, queued enable=%s, action=%s", async (releaseMs, queuedEnable, action) => {
    const runtime = makeRuntime();
    const stateChanged = vi.fn();
    const unsubscribeStateChange = runtime.subscribePluginStateChange(stateChanged);
    const lifecycle = makeLifecycle(runtime);
    runtime.setGenerationAccess(lifecycle);
    await runtime.startAll();
    const activeGeneration = lifecycle.getActive("se-plugin");
    const projection = runtime.getRuntimeGenerationProjection("se-plugin");
    expect(projection).toBeDefined();
    if (!projection?.instance.stop) throw new Error("Plugin stop fixture is missing");
    let entered!: () => void;
    const inStop = new Promise<void>(resolve => { entered = resolve; });
    const originalStop = projection.instance.stop.bind(projection.instance);
    let stopped = false;
    let settleStop!: () => void;
    const stopSettled = new Promise<void>(resolve => { settleStop = resolve; });
    let confirmStop!: () => void;
    const stopGate = new Promise<void>(resolve => { confirmStop = resolve; });
    const stop = vi.spyOn(projection.instance, "stop").mockImplementation(async () => {
      try {
        entered();
        await new Promise(resolve => setTimeout(resolve, releaseMs));
        await stopGate;
        // Open the gate only after clock advancement, then hold time still for real child IPC.
        await originalStop();
        stopped = true;
        if (action === "reject") throw new Error("late stop rejection");
      } finally {
        settleStop();
      }
    });
    let effectsBlocked = true;
    let automaticRetired!: () => void;
    let releaseAutomatic!: () => void;
    const automaticReady = new Promise<void>(resolve => { automaticRetired = resolve; });
    const automaticGate = new Promise<void>(resolve => { releaseAutomatic = resolve; });
    const retirementPasses = action === "effects" ? vi.spyOn(lifecycle, "deactivateWithCommit") : undefined;
    if (action === "overlap") {
      const deactivate = lifecycle.deactivateWithCommit.bind(lifecycle);
      let passes = 0;
      vi.spyOn(lifecycle, "deactivateWithCommit").mockImplementation(async (...args) => {
        const pass = ++passes;
        const result = await deactivate(...args);
        if (pass === 2) {
          automaticRetired();
          await automaticGate;
        }
        return result;
      });
    }
    const dispose = vi.fn(() => {
      if (!stopped) throw new Error("effects await stop confirmation");
      if (effectsBlocked) throw new Error("effects retirement failed after stop");
    });
    if (action === "effects") {
      const prepareRuntimeRetirement = runtime.prepareRuntimeRetirement.bind(runtime);
      vi.spyOn(runtime, "prepareRuntimeRetirement").mockImplementation(view =>
        prepareRuntimeRetirement({ ...view, disposers: [...(view.disposers ?? []), dispose] }));
    }
    const timeouts = captureExpectedStopTimeouts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let outcome: { error?: unknown } | undefined;
    const disable = runtime.setPluginEnabled("se-plugin", false).then(
      () => { outcome = {}; }, error => { outcome = { error }; },
    );
    await inStop;
    await vi.advanceTimersByTimeAsync(Math.min(releaseMs, STOP_RETRY_WINDOW_MS));
    if (releaseMs < STOP_RETRY_WINDOW_MS) {
      confirmStop();
      await stopSettled;
    }
    await disable;
    expect(timeouts).toHaveBeenCalledTimes(releaseMs >= STOP_RETRY_WINDOW_MS ? 3 : 1);
    stateChanged.mockClear();
    if (releaseMs >= STOP_RETRY_WINDOW_MS) {
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toMatchObject({
        loadStatus: "failed", installFailureMessage: expect.stringContaining("unconfirmed; retry"),
      });
      await expect(runtime.restartPlugin("se-plugin")).rejects.toThrow("shutdown is unconfirmed");
      if (releaseMs === 12000 && !queuedEnable && action === "recover") {
        const lifecycleQueue = vi.spyOn(lifecycle, "runInLifecycleQueue");
        const deactivate = lifecycle.deactivateWithCommit.bind(lifecycle);
        let enteredRetirement!: () => void;
        const inRetirement = new Promise<void>(resolve => { enteredRetirement = resolve; });
        const retirement = vi.spyOn(lifecycle, "deactivateWithCommit").mockImplementation((...args) => {
          enteredRetirement();
          return deactivate(...args);
        });
        let enableOutcome: { error?: unknown } | undefined;
        const earlyEnable = runtime.setPluginEnabled("se-plugin", true).then(
          () => { enableOutcome = {}; }, error => { enableOutcome = { error }; },
        );
        try {
          await inRetirement;
          await vi.advanceTimersByTimeAsync(STOP_RETRY_WINDOW_MS);
          // The clock is past every stop attempt; what is left is saving the kept switch-on.
          await earlyEnable;
        } finally {
          if (!enableOutcome) {
            confirmStop();
            if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(releaseMs);
          }
          await earlyEnable;
        }
        expect(timeouts).toHaveBeenCalledTimes(6);
        const enableError = enableOutcome?.error;
        expect(enableError).toBeInstanceOf(Error);
        expect(enableError).toMatchObject({ code: "plugin-enable-deferred" });
        // A later switch-off takes the kept switch-on back.
        await runtime.setPluginEnabled("se-plugin", false);
        expect(lifecycleQueue).toHaveBeenCalledTimes(2);
        expect(retirement).toHaveBeenCalledTimes(1);
        lifecycleQueue.mockRestore();
        retirement.mockRestore();
        await withPluginInstallLock("se-plugin", async () => undefined);
        expect(stopped).toBe(false);
        expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
        expect(lifecycle.getActive("se-plugin")).toBeUndefined();
        expect(JSON.parse(await readFile(registryPath, "utf8")).plugins[0].enabled).toBe(false);
        expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.loadStatus).toBe("failed");
        expect(stop).toHaveBeenCalledTimes(1);
        expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.lifecycleQuarantined).toBeUndefined();
      }
    }
    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
    expect(lifecycle.getActive("se-plugin")).toBeUndefined();
    expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toMatchObject({
      active: false, runtimeLoaded: false,
    });
    const registry = JSON.parse(await readFile(registryPath, "utf8"));
    expect(registry.plugins[0].enabled).toBe(false);
    if (releaseMs >= STOP_RETRY_WINDOW_MS) expect(outcome?.error).toBeDefined();
    else expect(outcome?.error).toBeUndefined();
    expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.lifecycleQuarantined).toBeUndefined();
    const durableRemoval = vi.fn(async () => {
      await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf8");
      return "removed";
    });
    if (action === "remove") {
      await expect(runtime.removePluginWithCommit("se-plugin", durableRemoval)).rejects.toThrow("shutdown is unconfirmed");
      await expect(runtime.removePlugin("se-plugin")).rejects.toThrow("shutdown is unconfirmed");
      expect(durableRemoval).not.toHaveBeenCalled();
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toMatchObject({
        active: false, runtimeLoaded: false, loadStatus: "failed",
        installFailureMessage: expect.stringContaining("unconfirmed; retry"),
      });
      expect(JSON.parse(await readFile(registryPath, "utf8")).plugins).toHaveLength(1);
      const getActive = vi.spyOn(lifecycle, "getActive").mockReturnValue(activeGeneration);
      await expect(runtime.setPluginEnabled("se-plugin", false)).rejects.toThrow("cannot retire disabled plugin with an active generation");
      getActive.mockRestore();
      expect(Reflect.get(runtime, "pendingDisabledRetirements").has("se-plugin")).toBe(true);
    }
    let unlock: (() => void) | undefined;
    let locked: (() => void) | undefined;
    const lockReady = new Promise<void>(resolve => { locked = resolve; });
    const lockHeld = queuedEnable ? withPluginInstallLock("se-plugin", async () => {
      locked?.();
      await new Promise<void>(resolve => { unlock = resolve; });
    }) : undefined;
    if (lockHeld) await lockReady;
    let queuedEnableError: unknown;
    const enable = queuedEnable ? runtime.setPluginEnabled("se-plugin", true).catch(error => {
      queuedEnableError = error;
    }) : undefined;
    const cancelPendingRestart = vi.spyOn(runtime, "cancelPendingRestart");
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(releaseMs);
    confirmStop();
    await stopSettled;
    vi.useRealTimers();
    expect(stopped).toBe(true);
    if (action === "overlap") {
      await automaticReady;
      const enable = runtime.setPluginEnabled("se-plugin", true);
      releaseAutomatic();
      await enable;
      expect(stateChanged.mock.calls).toEqual([["se-plugin", false], ["se-plugin", true]]);
      unsubscribeStateChange();
      stop.mockRestore();
      await runtime.setPluginEnabled("se-plugin", false);
      return;
    }
    unlock?.();
    await lockHeld;
    if (action === "effects") {
      await vi.waitFor(() => expect(retirementPasses).toHaveBeenCalledTimes(2), { timeout: 20000 });
      let automaticError: unknown;
      const automaticRetirement = retirementPasses?.mock.results[1]?.value as Promise<unknown>;
      void automaticRetirement.catch(error => { automaticError = error; });
      await vi.waitFor(() => expect(automaticError).toBeInstanceOf(Error), { timeout: 20000 });
      await withPluginInstallLock("se-plugin", async () => undefined);
      const disposalAttempts = dispose.mock.calls.length;
      expect(disposalAttempts).toBeGreaterThan(1);
      expect(stopped).toBe(true);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toMatchObject({
        active: false, runtimeLoaded: false, loadStatus: "failed",
      });
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.lifecycleQuarantined).toBeUndefined();
      expect(Reflect.get(runtime, "pendingDisabledRetirements").has("se-plugin")).toBe(true);
      expect(Reflect.get(runtime, "disabledStopSettlements").size).toBe(0);
      effectsBlocked = false;
      retirementPasses?.mockClear();
      await runtime.setPluginEnabled("se-plugin", true);
      expect(retirementPasses).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(disposalAttempts + 1);
      expect(stateChanged.mock.calls).toEqual([["se-plugin", false], ["se-plugin", true]]);
      await expect(runtime.call("se_ping")).resolves.toBe("pong");
      expect(Reflect.get(runtime, "pendingDisabledRetirements").size).toBe(0);
      expect(Reflect.get(runtime, "disabledStopSettlements").size).toBe(0);
      await runtime.setPluginEnabled("se-plugin", false);
      return;
    }
    if (action === "reject") {
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.lifecycleQuarantined).toBeUndefined();
      let retryError: unknown;
      const retry = runtime.setPluginEnabled("se-plugin", false).catch(error => { retryError = error; });
      await vi.waitFor(() => expect(retryError).toBeInstanceOf(Error), { timeout: 20000 });
      await retry;
      expect((retryError as Error).message).toContain("generation retirement failed");
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toMatchObject({
        active: false, runtimeLoaded: false, loadStatus: "failed", lifecycleQuarantined: { grantsRetained: false },
      });
      await expect(runtime.restartPlugin("se-plugin")).rejects.toThrow(
        "shutdown is unconfirmed for se-plugin; host restart is required",
      );
      await expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toThrow(
        "shutdown is unconfirmed for se-plugin; host restart is required",
      );
      expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
      expect(lifecycle.getActive("se-plugin")).toBeUndefined();
      expect(JSON.parse(await readFile(registryPath, "utf8")).plugins[0].enabled).toBe(false);
      expect(stop).toHaveBeenCalledTimes(1);
      const journal = JSON.parse(await readFile(join(testDir, "plugin-retirement-journal.json"), "utf8"));
      expect(journal.retirements).not.toEqual([]);
      return;
    }
    if (enable) {
      await enable;
      expect(queuedEnableError).toBeUndefined();
      expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.loadStatus).toBe("loaded");
    } else {
      await vi.waitFor(() => {
        const card = runtime.listPluginCards().find(card => card.id === "se-plugin");
        expect(card?.loadStatus).toBe("disabled");
        expect(card?.stopping).toBeUndefined();
      }, { timeout: 20000 });
      const journal = JSON.parse(await readFile(join(testDir, "plugin-retirement-journal.json"), "utf8"));
      expect(journal.retirements).toEqual([]);
      expect(cancelPendingRestart).not.toHaveBeenCalled();
      if (releaseMs === 12000 && action === "recover") {
        expect(stateChanged).toHaveBeenCalledExactlyOnceWith("se-plugin", false);
        unsubscribeStateChange();
      }
      await runtime.setPluginEnabled("se-plugin", false);
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")?.loadStatus).toBe("disabled");
    }
    expect(stop).toHaveBeenCalledTimes(1);
    const journal = JSON.parse(await readFile(join(testDir, "plugin-retirement-journal.json"), "utf8"));
    expect(journal.retirements).toEqual([]);
    if (action === "remove") {
      await expect(runtime.removePluginWithCommit("se-plugin", durableRemoval)).resolves.toBe("removed");
      expect(runtime.listPluginCards().find(card => card.id === "se-plugin")).toBeUndefined();
      expect(Reflect.get(runtime, "pendingDisabledRetirements").size).toBe(0);
      expect(Reflect.get(runtime, "disabledStopSettlements").size).toBe(0);
      return;
    }
    if (!enable) await runtime.setPluginEnabled("se-plugin", true);
    await expect(runtime.call("se_ping")).resolves.toBe("pong");
    await runtime.setPluginEnabled("se-plugin", false);
    expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
  });

  /** After restart a disabled install remains discoverable but has no admitted runtime until receipt verification. */
  describe("cross-restart: boot from persisted enabled=false", () => {
    let disabledCalls: string[];
    let enabledCalls: string[];
    let runtime: ReturnType<typeof makeRuntime>;

    beforeEach(async () => {
      await writeFile(
        registryPath,
        JSON.stringify({ version: 1, plugins: [{ id: "se-plugin", manifestPath, enabled: false }] }),
        "utf-8",
      );
      disabledCalls = [];
      enabledCalls = [];
      runtime = makeRuntime({
        onDisable: (id) => disabledCalls.push(id),
        onEnable: (id) => enabledCalls.push(id),
      });
      await runtime.startAll();
    });

    it("(a) plugin metadata is known but runtime is not loaded", () => {
      expect(runtime.listPluginIds()).not.toContain("se-plugin");
      expect(runtime.listPluginCards().find((card) => card.id === "se-plugin")).toBeDefined();
    });

    it("(b) isPluginEnabled returns false immediately after boot", () => {
      expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
      const card = runtime.listPluginCards().find((c) => c.id === "se-plugin");
      expect(card?.loadStatus).toBe("disabled");
      expect(card?.runtimeLoaded).toBe(false);
      expect(card?.active).toBe(false);
    });

    it("(c) inactivePluginIds seeded at boot without lifecycle teardown callbacks", () => {
      // Disabled boot publishes no runtime and needs no teardown callback.
      expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
      expect(disabledCalls).not.toContain("se-plugin");
    });

    it("(d) setPluginEnabled(true) succeeds after restart", async () => {
      await expect(runtime.setPluginEnabled("se-plugin", true)).resolves.toBeUndefined();
      expect(runtime.isPluginEnabled("se-plugin")).toBe(true);
      expect(enabledCalls).toContain("se-plugin");
      const card = runtime.listPluginCards().find((c) => c.id === "se-plugin");
      expect(card?.loadStatus).toBe("loaded");
      expect(card?.runtimeLoaded).toBe(true);
      expect(card?.active).toBe(true);
    });

    it("(e) rejects tampered installed bytes and keeps the inactive registry state", async () => {
      await writeFile(join(installedDir, "se-plugin", "entry.mjs"), "export default () => ({ handlers: {} });\n");
      await expect(runtime.setPluginEnabled("se-plugin", true)).rejects.toThrow(/verification failed/);
      expect(runtime.isPluginEnabled("se-plugin")).toBe(false);
      expect(runtime.listPluginIds()).not.toContain("se-plugin");
      const registry = JSON.parse(await readFile(registryPath, "utf8"));
      expect(registry.plugins[0].enabled).toBe(false);
    });
  });
});
