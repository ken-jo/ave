/** End to end through the runtime, the real out-of-process factory and the real envelope registration:
 * a native plugin child whose termination is unverified quarantines before any second spawn or replacement. */
import { requireExtensionGeneration } from "../../plugin-host-generation.js";
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginDirectoryReadGrantError } from "../../../permissions/plugin-directory-read-grant-types.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { t } from "../../../i18n/runtime.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as winPath } from "node:path";
import { PassThrough } from "node:stream";
import { makeTestPluginPaths, makeTestPluginRuntime, makeTestTreeWritable, servedAgentPluginsDocument, writeTestPlugin, writeTestPluginRegistry } from "../../__tests__/test-helpers.js";
import { admittedMxcChild, nativePluginLaunch } from "../../../__tests__/support/mxc-plugin-launch.js";
import { createBootHostFixture, stationaryLeaseState } from "../../../__tests__/support/host-runtime.js";
import { mxcStagingParentFor, removeSuiteMxcStagingParent } from "../../../__tests__/support/mxc-staging-parent.js";
import * as runtimeRoot from "../../../permissions/mxc-runtime-root.js";
import { MxcProcessCleanupError, MxcProcessContractError, MxcWritableDenyAncestorError } from "../../../permissions/mxc-extension-errors.js";
import { createOutOfProcessPluginFactory, derivePluginChildEnvelope, pluginFactoryDeadlineMs, pluginStopBudgetMs } from "../../isolation/out-of-process-plugin.js";
import { consumePluginChildInput } from "../../../__tests__/support/plugin-child-input.js";
import { servePluginChild } from "../../isolation/plugin-child-main.js";
import type { PluginHostApi, PluginManifest, RuntimePluginFactory } from "../../types.js";
import { containerHolderStartMs, containerHolderStopMs, nativePluginChildFactoryBudgetMs, TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import type { PluginRuntime } from "../../runtime.js";
import * as confinedChild from "../../../permissions/confined-child.js";
import type { MxcConfinedChildSpec } from "../../../permissions/confined-child.js";
import { registerMxcHolderLifetime } from "../../../permissions/mxc-holder-lifetime.js";
import { planWindowsExtensionHolder } from "../../../permissions/mxc-extension-readiness.js";
import { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } from "../../../__tests__/support/mxc-supervisor.js";
import { mxcHolderCommand } from "../../../permissions/mxc-holder-command.js";
import { windowsCommandLine } from "../../../shared/windows-command-line.js";

import { deferred } from "../../../__tests__/support/deferred.js";
import { spawnMxcPluginChild } from "../../isolation/mxc-plugin-child.js";
import { PluginBundleLifecycle } from "../../plugin-bundle-lifecycle.js";
import { buildInstallReceipt, writeInstallReceipt } from "../../plugin-install-receipt.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { PluginLoopbackManager } from "../../../mcp/plugin-loopback-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createHostApiFactory } from "../../../boot/steps/plugin-runtime/host-api-factory.js";
import { drainPluginInstallLockOperations, withPluginInstallLock } from "../../install-lifecycle.js";
import { uninstallPluginWithLifecycle } from "../../uninstall-lifecycle.js";
import { readPluginRegistry } from "../../registry.js";
import { PluginMarketplaceService } from "../../marketplace.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { RULE_PROVENANCE } from "../../../permissions/decision-provenance.js";
import { runWithEffectGateContext } from "../../../permissions/effect-enforcement.js";
import { ApprovalGate } from "../../../permissions/approval-gate.js";
import { PluginOperationGrantCoordinator } from "../../../permissions/plugin-operation-grant.js";
import { HookRunner } from "../../../hooks/hook-runner.js";
import { mcpToolToPluginTool } from "../../../mcp/plugin-tool-from-mcp.js";
import { admitToolInvocation } from "../../../tools/invocation-ledger.js";
import { runToolInvocation } from "../../../tools/invocation-runner.js";
import { AuditWriter } from "../../../tools/pipeline/audit-writer.js";
import { RateLimiter } from "../../../tools/pipeline/rate-limiter.js";
import { tryUserApprovalMemorySkip } from "../../../tools/pipeline/approval-memory-skip.js";
import { userPermissionContext } from "../../../tools/__tests__/tool-context-fixture.js";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
afterAll(removeSuiteMxcStagingParent);

/** Produces the owned process row-2 admission would return; the mock below wraps it as the admitted holder. */
const spawnNativeChild = vi.hoisted(() => vi.fn());
// A staging parent of this suite's own: the runtime root's is shared by every suite of a run.
vi.mock("../../../permissions/mxc-runtime-root.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/mxc-runtime-root.js")>(),
  mxcStagingParent: (await import("../../../__tests__/support/mxc-staging-parent.js")).mxcStagingParentFor(),
}));
vi.mock("../../../permissions/confined-child.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/confined-child.js")>(),
  spawnMxcConfinedChild: async (spec: unknown) => {
    const result = await spawnNativeChild(spec);
    if (result.confinement === "windows-mxc") return result;
    return admittedMxcChild(result, result.releaseHolder);
  },
  spawnConfinedChild: () => accountRoute(),
}));
vi.mock("../../../permissions/workspace-authorized-roots.js", () => ({ listAuthorizedWorkspaceRoots: () => [] }));
const accountRoute = vi.hoisted(() => vi.fn(() => { throw new Error("account route reached"); }));
const backendPlan = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../../../permissions/sandbox-capability.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/sandbox-capability.js")>(),
  getExtensionBackendPlan: () => backendPlan.current,
}));

const PLUGIN_ID = "nativequarantine";
/** The parent the launches below are built from; the mock above installs another instance of the same choice. */
const stagingParent = mxcStagingParentFor();

/** One owned native process served by the real child runtime. Disposal settles when the test says, or,
 * with `disposeAfterMs`, verifies termination after that long. */
function ownedChild(disposeAfterMs?: number) {
  const hostToChild = new PassThrough(), childToHost = new PassThrough();
  const service = servePluginChild(consumePluginChildInput(hostToChild, childToHost), childToHost);
  let failCompletion!: (error: Error) => void, finish!: (result: { exitCode: number; timedOut: boolean }) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve, reject) => { finish = resolve; failCompletion = reject; });
  // A healthy process exits on stdin EOF; the supervisor still disposes it before releasing ownership.
  const eof = vi.fn(() => { service.hostGone(); finish({ exitCode: 0, timedOut: false }); });
  hostToChild.once("end", eof);
  let rejectDisposal!: (error: Error) => void, resolveDisposal!: () => void;
  const disposal = new Promise<void>((resolve, reject) => { resolveDisposal = resolve; rejectDisposal = reject; });
  void disposal.catch(() => undefined);
  const disposing = deferred<void>();
  const dispose = vi.fn(() => {
    service.hostGone();
    disposing.resolve();
    if (disposeAfterMs !== undefined) setTimeout(resolveDisposal, disposeAfterMs);
    return disposal;
  });
  return {
    owned: { id: 4242, stdin: hostToChild, stdout: childToHost, stderr: new PassThrough(), completion, dispose, retryDisposal: dispose,
      diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" } },
    dispose, disposing: disposing.promise, verifyDisposal: resolveDisposal, failCompletion, finish, eof,
    failCleanup: () => rejectDisposal(new MxcProcessCleanupError("Termination unverified")),
  };
}

type EnvelopeRegistration = {
  assertCurrent(): void;
  dispose(): void;
  quarantine(reason: string): void;
  terminating(): void;
};

function runtimeAdmission(runtime: PluginRuntime) {
  return runtime as unknown as {
    importPluginFactoryForLifecycle(...args: unknown[]): Promise<{ createPlugin: RuntimePluginFactory; arm: string }>;
    registerSandboxEnvelope(pluginId: string, grants: readonly [], pluginRoot: string, pluginDataDir: string, factory?: RuntimePluginFactory): EnvelopeRegistration;
    recordChildSpawnConfinement(createPlugin: RuntimePluginFactory, confinement: string): () => void;
  };
}

/** Keep production lifecycle and registration while supplying a controllable native launch. */
function routeNative(
  runtime: PluginRuntime,
  release: () => void | Promise<void>,
  admitted: () => Promise<void> = async () => {},
  backendReady: () => boolean = () => true,
): void {
  const routing = runtimeAdmission(runtime);
  const original = routing.importPluginFactoryForLifecycle.bind(routing);
  vi.spyOn(routing, "importPluginFactoryForLifecycle").mockImplementation(async (...args: unknown[]) => {
    await original(...args);
    const [, source, manifest] = args as [string, { resolvedEntryPath: string }, PluginManifest];
    const createPlugin = createOutOfProcessPluginFactory({
      manifest,
      onChildSpawned: (confinement) => routing.recordChildSpawnConfinement(createPlugin, confinement),
      launch: { kind: "entry", entryPath: source.resolvedEntryPath },
      requireNativeConfinement: args[7] === true,
      registerSandboxEnvelope: (_paths, pluginRoot, pluginDataDir) =>
        routing.registerSandboxEnvelope(manifest.id, [], pluginRoot, pluginDataDir, createPlugin),
      ...(backendReady() ? {
        prepareMxcChild: async () => (await admitted(), nativePluginLaunch({ release }, stagingParent())),
      } : {}),
    });
    return { arm: "child", createPlugin };
  });
}

describe("native plugin child quarantine through the runtime", () => {
  let testDir: string;
  let installedDir: string;
  let registryPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), "ave-native-quarantine-"));
    installedDir = join(testDir, "plugins");
    registryPath = join(installedDir, "registry.json");
  });

  afterEach(async () => {
    backendPlan.current = undefined;
    delete hooks.__nativeRestartHooks;
    vi.restoreAllMocks();
    await makeTestTreeWritable(testDir);
    await rm(testDir, { recursive: true, force: true });
  });

  it("checks production's win32 staging request against the parent its launches are built from", () => {
    expect((runtimeRoot.mxcStagingParent as (...args: unknown[]) => string)("win32")).toBe(stagingParent());
  });

  async function installPlugin(entry: string, manifestOverrides: Partial<PluginManifest> = {}): Promise<void> {
    const pluginDir = join(installedDir, PLUGIN_ID);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "entry.mjs"), entry, "utf-8");
    const manifestPath = join(pluginDir, "plugin.json");
    await writeFile(manifestPath, JSON.stringify(servedAgentPluginsDocument({
      id: PLUGIN_ID, name: "Native Quarantine", version: "1.0.0", entry: "entry.mjs",
      tools: [{ name: "native_quarantine_ping", description: "Native quarantine ping tool", inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["model", "app"] } } }],
      description: "Native quarantine regression.",
      ...manifestOverrides,
    })), "utf-8");
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ id: PLUGIN_ID, manifestPath, enabled: true }] }), "utf-8");
  }

  it("holds a bring-up failure until termination is known, then refuses a second spawn", async () => {
    await installPlugin(`export default async function createPlugin() { throw new Error("construct refused"); }`);
    const child = ownedChild();
    spawnNativeChild.mockReset().mockResolvedValue(child.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release);
    let settled = false;
    const starting = runtime.startAll().then(() => { settled = true; });
    await Promise.race([child.disposing, starting]);
    expect(child.dispose).toHaveBeenCalledOnce();
    // The construct refusal has arrived, but the runtime is not told until termination is established.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    child.failCleanup();
    await starting;
    expect(runtime.listPluginIds()).not.toContain(PLUGIN_ID);
    // The embedded child refusal keeps its text but not its code: each code appears once, the outer one last.
    const childRefusal = t("be_pluginChildTransport.terminationUnverified", { pluginId: PLUGIN_ID, code: "plugin-child-termination-unverified" });
    const reason = childRefusal.slice(0, childRefusal.lastIndexOf("(plugin-child-termination-unverified)")).trimEnd();
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toMatchObject({
      code: "plugin-lifecycle-quarantined",
      message: t("be_runtimeIndex.lifecycleQuarantined", { pluginId: PLUGIN_ID, reason, code: "plugin-lifecycle-quarantined" }),
    });
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    // The settings card says so per plugin (row 6 disclosure), and never reports the quarantined plugin as loaded.
    const card = runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID);
    // The envelope's quarantined record keeps its grants registered, so the card says so.
    expect(card?.lifecycleQuarantined).toEqual({ grantsRetained: true });
    // The Doctor detail carries the host-localized refusal, ending with its stable code.
    expect(card?.installFailureMessage?.endsWith("(plugin-child-termination-unverified)")).toBe(true);
    expect(card?.loadStatus).toBe("failed");
  });

  it("shows the writable-deny-ancestor refusal with its denied path and grant in the Doctor detail", async () => {
    await installPlugin(`export default async function createPlugin() { return { handlers: {} }; }`);
    const refusal = new MxcWritableDenyAncestorError("C:\\ave\\staging\\run\\.agents", "C:\\ave\\staging\\run");
    spawnNativeChild.mockReset().mockRejectedValue(refusal);
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const card = runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID);
    expect(card?.loadStatus).toBe("failed");
    expect(card?.installFailureMessage).toBe(refusal.message);
    expect(card?.installFailureMessage).toContain("C:\\ave\\staging\\run\\.agents");
  });

  it("quarantines an incumbent whose unverified retirement blocks replacement", async () => {
    await installPlugin(`export default async function createPlugin() {
  return { handlers: { native_quarantine_ping: async () => "pong" } };
}`);
    const child = ownedChild();
    spawnNativeChild.mockReset().mockResolvedValue(child.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release);
    await runtime.startAll();
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("pong");
    // A runtime fault: the supervisor stream fails. Disposal starts but never reaches the session's onClosed.
    child.failCompletion(new Error("Supervisor stream fault"));
    await child.disposing;
    expect(child.dispose).toHaveBeenCalledOnce();
    const withdrawing = deferred<void>();
    const remove = runtime.prepareRuntimeRemoval.bind(runtime);
    vi.spyOn(runtime, "prepareRuntimeRemoval").mockImplementation((...args) => {
      const publication = remove(...args);
      return { ...publication, publish: () => { publication.publish(); withdrawing.resolve(); } };
    });
    const restart = runtime.restartPlugin(PLUGIN_ID);
    await Promise.race([
      withdrawing.promise,
      restart.then(() => { throw new Error("Restart settled before withdrawing the incumbent"); }),
    ]);
    child.failCleanup();
    // Within the disposal window the incumbent's termination is pending: no replacement spawns beside it.
    await expect(restart).resolves.toBe("failed");
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    // The rejected exit quarantines at once, without any stop or onClosed.
    await vi.waitFor(async () => {
      await expect(runtime.restartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    });
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    await expect(runtime.retryStartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
  });

  const PONG = `export default async function createPlugin() {
  return { handlers: { native_quarantine_ping: async () => "pong" } };
}`;

  // The production wiring, with no routed factory: real executable and staging checks, so Windows only.
  describe.skipIf(process.platform !== "win32")("the production provider under a selected container plan", () => {
    const selectContainerPlan = (): void => {
      backendPlan.current = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
      accountRoute.mockClear();
    };

    it("starts the child through row 2 with a staging HOME/temp, the captured ownership and its own request check", async () => {
      selectContainerPlan();
      await installPlugin(PONG);
      const child = ownedChild(0);
      spawnNativeChild.mockReset().mockResolvedValue(child.owned);
      const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
      await runtime.startAll();
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("pong");
      expect(spawnNativeChild).toHaveBeenCalledOnce();
      const spec = spawnNativeChild.mock.lastCall?.[0] as MxcConfinedChildSpec;
      const staging = winPath.dirname(spec.home);
      expect(winPath.dirname(staging)).toBe(stagingParent());
      expect(winPath.basename(staging)).toMatch(/^[0-9a-f]{32}$/u);
      expect(spec.temp).toBe(winPath.join(staging, "temp"));
      expect(existsSync(spec.home) && existsSync(spec.temp)).toBe(true);
      expect(spec.command).toBe(process.execPath);
      expect(spec.filesystemOwnership.readRoots).toEqual([spec.cwd]);
      expect(spec.filesystemOwnership.writeRoots).toEqual(spec.allowWrite);
      expect(spec.allowWrite?.at(-1)).toBe(staging);
      // Host-only storage beside the data directory (the first envelope write root) is named, so row 2 keeps it denied.
      expect(spec.filesystemOwnership.hostStorageRoots).toEqual([winPath.join(winPath.dirname(spec.allowWrite?.[0] ?? ""), "storage")]);
      expect(spec.egressOwner).toEqual({ kind: "worker", role: "plugin-child", pluginId: PLUGIN_ID });
      expect(spec.floorPierces).toEqual([]);
      expect(spec).not.toHaveProperty("probe");
      expect(spec.assertRequest).toBeTypeOf("function");
      const command = mxcHolderCommand(MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY, windowsCommandLine(spec.command, spec.args));
      expect(() => spec.assertRequest?.({ command, workingDirectory: spec.cwd } as never, spec.cwd)).not.toThrow();
      expect(() => spec.assertRequest?.({ command, workingDirectory: winPath.dirname(spec.cwd) } as never, spec.cwd))
        .toThrow(/^Admitted plugin request does not/u);
      expect(accountRoute).not.toHaveBeenCalled();
      await runtime.stopAll();
      await vi.waitFor(() => expect(existsSync(staging)).toBe(false));
    });
  });

  it("restarts a healthy native child: verified exit releases its record and the next restart starts", async () => {
    await installPlugin(PONG);
    const children = [ownedChild(0), ownedChild(0), ownedChild(0)];
    spawnNativeChild.mockReset().mockImplementation(async () => children[spawnNativeChild.mock.calls.length - 1]!.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release);
    await runtime.startAll();
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
    // onTerminating → disposal resolves → onClosed → the incumbent's registration is released exactly once.
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(children[0]!.eof).toHaveBeenCalledOnce();
    expect(children[0]!.dispose).toHaveBeenCalledOnce();
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    // Its record is gone, so a second restart is neither pending nor quarantined.
    expect(runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID)?.lifecycleQuarantined).toBeUndefined();
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
    expect(spawnNativeChild).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("pong");
  });

  it("reports a directory read grant refused while restarting the native child", async () => {
    await installPlugin(PONG);
    const child = ownedChild(0);
    const refusal = new PluginDirectoryReadGrantError("plugin-read-root-changed");
    spawnNativeChild.mockReset().mockResolvedValueOnce(child.owned).mockRejectedValueOnce(refusal);
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    const card = runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID);
    expect(card?.loadStatus).toBe("failed");
    expect(card?.installFailureMessage).toBe(t("pluginDirectoryRead.plugin-read-root-changed"));
  });

  it("reports windows-mxc only after the handshake and withdraws it when the child begins terminating", async () => {
    await installPlugin(PONG);
    const children = [ownedChild(0), ownedChild(0)];
    spawnNativeChild.mockReset().mockImplementation(async () => children[spawnNativeChild.mock.calls.length - 1]!.owned);
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    const confinement = () => runtime.listPluginCards().find((card) => card.id === PLUGIN_ID)?.confinement;
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    expect(confinement()).toBe("windows-mxc");
    // The child's own exit is a revocation of its authority: the marker leaves at once, before disposal settles.
    children[0]!.finish({ exitCode: 0, timedOut: false });
    await children[0]!.disposing;
    expect(confinement()).toBe("not-spawned");
    // A replacement's handshake publishes its own marker; the old withdrawal cannot clear it.
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
    expect(confinement()).toBe("windows-mxc");
  });

  it("refuses admission at the monotonic deadline without quarantining and permits a fresh attempt", async () => {
    await installPlugin(PONG);
    const child = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValue(child.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    const now = performance.now();
    let offset = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now + offset);
    routeNative(runtime, release, async () => { offset = Math.max(TOOL_TIMEOUT_POLICY.pluginFactoryMs, nativePluginChildFactoryBudgetMs()); });
    await runtime.startAll();
    expect(spawnNativeChild).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    const card = runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID);
    expect(card?.loadStatus).toBe("failed");
    expect(card?.lifecycleQuarantined).toBeUndefined();
    clock.mockRestore();
    await expect(runtime.addPlugin(PLUGIN_ID)).resolves.toBe("started");
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    await runtime.stopAll();
  });

  it("never reports a native child whose bring-up failed", async () => {
    await installPlugin(`export default async function createPlugin() { throw new Error("construct refused"); }`);
    const child = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValue(child.owned);
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(runtime.listPluginCards().find((card) => card.id === PLUGIN_ID)?.confinement).toBe("not-spawned");
  });

  it("does not quarantine a native stop whose disposal takes five seconds", async () => {
    await installPlugin(PONG);
    const children = [ownedChild(5_000), ownedChild(0), ownedChild(0)];
    spawnNativeChild.mockReset().mockImplementation(async () => children[spawnNativeChild.mock.calls.length - 1]!.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release);
    await runtime.startAll();
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce(), { timeout: 15_000 });
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
  }, 30_000);


  const hooks = globalThis as {
    __nativeRestartHooks?: {
      create(route: unknown): Promise<string>;
      start(): Promise<void>;
      stop(): void;
      ping(config: PluginHostApi["config"]): Promise<unknown>;
    };
  };
  const controlledEntry = `export default async function createPlugin(context) {
    const hooks = globalThis.__nativeRestartHooks;
    const id = await hooks.create(context.config?.hostApiVendor);
    return {
      start: () => hooks.start(),
      stop: () => hooks.stop(),
      handlers: { native_quarantine_ping: async () => (await hooks.ping(context.hostApi.config)) ?? id },
    };
  }`;

  async function writeFixtureReceipt(pluginId: string) {
    const { receipt } = await buildInstallReceipt(join(installedDir, pluginId), {
      pluginId, version: "1.0.0", installSource: "marketplace",
      artifactSha256: "a".repeat(64), signerKeyId: "fixture",
      files: ["entry.mjs", "plugin.json"],
    });
    await writeInstallReceipt(testDir, receipt);
  }

  async function restartFixture(
    options: Parameters<typeof makeTestPluginRuntime>[1] = {},
    manifestOverrides: Partial<PluginManifest> = {},
  ) {
    await installPlugin(controlledEntry, manifestOverrides);
    await writeFixtureReceipt(PLUGIN_ID);
    const withdrawn = deferred<void>();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir }, {
      installReceiptCacheRoot: testDir,
      ...options,
    });
    const lifecycle = new PluginBundleLifecycle({
      pluginRuntime: runtime,
      receiptCacheRoot: testDir,
      skillStore: new SkillStore({ userDir: join(testDir, "skills") }),
      personaPromptStore: new PersonaPromptStore({ userDir: join(testDir, "prompts") }),
      hookManager: new ScriptHookManager(),
      loopbackManager: new PluginLoopbackManager(runtime, new ToolRegistry(), vi.fn()),
      mcpManager: {
        bundledServerIdsForPlugin: vi.fn(() => []),
        prepareBundledGeneration: vi.fn(async () => ({ published: false })),
        publishBundledGeneration: vi.fn((prepared: { published: boolean }) => { prepared.published = true; }),
        retirePublishedMcpReplacement: vi.fn(async () => undefined),
        discardBundledGeneration: vi.fn(async () => undefined),
        disconnectBundledGeneration: vi.fn(async () => undefined),
      } as never,
      revokeOperationGeneration: vi.fn(),
      skillOverlay: { clearPluginGeneration: vi.fn() },
      onContributionsUpdated: vi.fn(),
    });
    runtime.setGenerationAccess(lifecycle);
    const phases: string[] = [];
    let count = 0;
    const create = vi.fn(async (_route: unknown) => {
      phases.push("create");
      return String(++count);
    });
    const start = vi.fn(async () => { phases.push("start"); });
    const stop = vi.fn(() => { phases.push("stop"); });
    const ping = vi.fn(async (_config: PluginHostApi["config"]): Promise<unknown> => undefined);
    hooks.__nativeRestartHooks = { create, start, stop, ping };
    const removing = runtime.prepareRuntimeRemoval.bind(runtime);
    vi.spyOn(runtime, "prepareRuntimeRemoval").mockImplementation((...args) => {
      const prepared = removing(...args);
      return { ...prepared, publish: () => { prepared.publish(); withdrawn.resolve(); } };
    });
    const postPublish = runtime.postPublishRuntimeGeneration.bind(runtime);
    vi.spyOn(runtime, "postPublishRuntimeGeneration").mockImplementation(async (projection) => {
      await postPublish(projection);
      phases.push("publish");
    });
    return {
      runtime, lifecycle, create, start, stop, ping, phases, withdrawn: withdrawn.promise,
      card: () => runtime.listPluginCards().find((card) => card.id === PLUGIN_ID),
    };
  }

  /** The result of the next restart the runtime asks of itself; neither its start nor its end has a fixed time. */
  function nextRestart(runtime: PluginRuntime) {
    const asked = deferred<{ result: ReturnType<PluginRuntime["restartPlugin"]> }>();
    const restart = runtime.restartPlugin.bind(runtime);
    vi.spyOn(runtime, "restartPlugin").mockImplementationOnce((...args) => {
      const result = restart(...args);
      asked.resolve({ result });
      return result;
    });
    return asked.promise.then(({ result }) => result);
  }

  it.each(["verified", "late proof", "unverified"] as const)(
    "retires a confined generation after a stop deadline with %s",
    async (verdict) => {
      const { runtime, lifecycle, stop, card } = await restartFixture();
      const incumbent = ownedChild();
      const replacement = ownedChild(0);
      const enteredStop = deferred<void>();
      stop.mockImplementationOnce(() => {
        enteredStop.resolve();
        return new Promise<never>(() => {});
      });
      const workerProof = deferred<void>();
      const workerCleanup = vi.fn(async () => {
        if (verdict === "unverified" || (verdict === "late proof" && workerCleanup.mock.calls.length === 1)) {
          throw new MxcProcessCleanupError("Worker holder exit is unverified");
        }
        await workerProof.promise;
      });
      const worker = registerMxcHolderLifetime("delegated worker", workerCleanup);
      let parent!: ReturnType<typeof registerMxcHolderLifetime>;
      // Row 2 tracks the worker lifetime under its owning generation, even though
      // its native supervisor and streams are separate from the plugin's.
      spawnNativeChild.mockReset().mockImplementationOnce(async (spec: MxcConfinedChildSpec) => {
        const childProof = incumbent.owned.dispose;
        // The native primitive adopts the same process settlement across calls.
        let disposal: Promise<void> | undefined;
        const process = { ...incumbent.owned, dispose: () => disposal ??= childProof() };
        parent = registerMxcHolderLifetime("plugin child", async () => {
          const results = await Promise.allSettled([process.dispose(), worker.release()]);
          for (const result of results) if (result.status === "rejected") throw result.reason;
        }, spec.deferUnverifiedTermination ? { deferUnverified: spec.deferUnverifiedTermination } : undefined);
        return { confinement: "windows-mxc", process, release: parent.release, quarantineRelease: parent.quarantine };
      }).mockResolvedValueOnce(replacement.owned);
      const release = vi.fn();
      routeNative(runtime, release);
      await runtime.startAll();
      const oldGeneration = lifecycle.getActive(PLUGIN_ID)?.generationId;
      expect(oldGeneration).toBeDefined();
      const errors = vi.spyOn(console, "error");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const disabling = runtime.setPluginEnabled(PLUGIN_ID, false);
      void disabling.catch(() => undefined);
      try {
        await enteredStop.promise;
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs);
        await incumbent.disposing;
        incumbent.verifyDisposal();
        await vi.advanceTimersByTimeAsync(300);
        expect(release).not.toHaveBeenCalled();
        expect(lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
        expect(spawnNativeChild).toHaveBeenCalledOnce();

        if (verdict === "unverified") {
          await expect(disabling).rejects.toThrow(/retirement failed/);
          expect(workerCleanup).toHaveBeenCalledTimes(3);
          await expect(parent.termination).resolves.toBe(false);
          expect(card()?.lifecycleQuarantined).toEqual({ grantsRetained: true });
          expect(errors).toHaveBeenCalledWith("[plugin-lifecycle] plugin stop failed", expect.objectContaining({
            err: expect.objectContaining({ code: "plugin-child-termination-unverified" }),
          }));
          await expect(runtime.setPluginEnabled(PLUGIN_ID, true)).rejects.toThrow(/host restart is required/);
        } else {
          workerProof.resolve();
          await vi.advanceTimersByTimeAsync(300);
          await expect(disabling).resolves.toBeUndefined();
          expect(workerCleanup).toHaveBeenCalledTimes(verdict === "late proof" ? 2 : 1);
          await expect(parent.termination).resolves.toBe(true);
          expect(release).toHaveBeenCalledOnce();
          vi.useRealTimers();
          await runtime.setPluginEnabled(PLUGIN_ID, true);
          await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
          expect(lifecycle.getActive(PLUGIN_ID)?.generationId).not.toBe(oldGeneration);
          expect(spawnNativeChild).toHaveBeenCalledTimes(2);
        }
        expect(stop).toHaveBeenCalledOnce();
        expect(incumbent.dispose).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        workerProof.resolve();
        incumbent.verifyDisposal();
        await Promise.allSettled([disabling]);
        stop.mockImplementation(() => {});
        await runtime.stopAll();
      }
    },
  );

  it("keeps disable pending until the retried retirement resolves", async () => {
    const { runtime, lifecycle, card } = await restartFixture();
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    const retire = runtime.prepareRuntimeRetirement.bind(runtime);
    const drain = vi.spyOn(runtime, "prepareRuntimeRetirement").mockImplementation((...args) =>
      retire(...args).filter(step => step.phase !== "runtime.stop").map(step => step.phase === "runtime.drain" ? {
        ...step, run: async () => { throw new Error("generation drain failed"); },
      } : step));
    await runtime.startAll();
    await expect(runtime.setPluginEnabled(PLUGIN_ID, false)).rejects.toThrow(/retirement failed/);
    drain.mockRestore();
    const finished = deferred<void>();
    const failed = deferred<Error>();
    const retirement = Promise.race([finished.promise, failed.promise.then(error => { throw error; })]);
    void retirement.catch(() => undefined);
    const returned = deferred<void>();
    vi.spyOn(lifecycle, "deactivateWithCommit").mockImplementationOnce(async (_id, commit) => {
      await commit();
      returned.resolve();
      return { result: undefined as never, retirement, completion: retirement, retirementDeferred: false };
    });
    let settled = false;
    const retry = runtime.setPluginEnabled(PLUGIN_ID, false).finally(() => { settled = true; });
    void retry.catch(() => undefined);
    try {
      await Promise.race([returned.promise, retry.then(() => { throw new Error("Retry settled before retirement was returned"); })]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(card()?.stopping).toBe(true);
      expect(settled).toBe(false);
      failed.resolve(new Error("Retirement proof still pending"));
      await expect(retry).rejects.toThrow("Retirement proof still pending");
      await expect(runtime.retryStartPlugin(PLUGIN_ID)).rejects.toThrow(/shutdown is unconfirmed/);
      await expect(runtime.setPluginEnabled(PLUGIN_ID, false)).resolves.toBeUndefined();
    } finally {
      finished.resolve();
      await Promise.allSettled([retry]);
      await runtime.stopAll();
    }
  });

  it("drains admitted calls and proves leader, descendant and footprint release before constructing once", async () => {
    const fixture = await restartFixture();
    const { runtime, phases, create, stop, withdrawn, ping } = fixture;
    const incumbent = ownedChild(), replacement = ownedChild();
    replacement.verifyDisposal();
    const descendantReached = deferred<void>(), allowDescendant = deferred<void>();
    const footprintReached = deferred<void>(), allowFootprint = deferred<void>();
    let footprintRegistered = false;
    const releaseHolder = vi.fn(async () => {
      phases.push("leader disposed");
      descendantReached.resolve();
      await allowDescendant.promise;
      phases.push("descendant released");
      footprintReached.resolve();
      await allowFootprint.promise;
      footprintRegistered = false;
      phases.push("footprint released");
    });
    spawnNativeChild.mockReset().mockImplementationOnce(async () => {
      footprintRegistered = true;
      return { ...incumbent.owned, releaseHolder };
    }).mockImplementationOnce(async () => {
      if (footprintRegistered) throw new MxcProcessContractError("Predecessor footprint is still registered");
      return replacement.owned;
    });
    routeNative(runtime, () => { phases.push("envelope released"); });
    await runtime.startAll();
    expect(fixture.card()?.runtimeLoaded).toBe(true);
    phases.length = 0;
    create.mockClear();
    const entered = deferred<void>(), completeCall = deferred<void>();
    ping.mockImplementationOnce(async () => {
      entered.resolve();
      await completeCall.promise;
      return "old call";
    });
    const serving = runtime.call("native_quarantine_ping");
    await entered.promise;
    const first = runtime.restartPlugin(PLUGIN_ID);
    const second = runtime.restartPlugin(PLUGIN_ID);
    expect(fixture.card()?.runtimeLoaded).toBe(true);
    await expect(runtime.call("native_quarantine_ping")).rejects.toMatchObject({ code: "plugin-restarting" });
    expect(stop).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    completeCall.resolve();
    await expect(serving).resolves.toBe("old call");
    await withdrawn;
    expect(fixture.card()).toMatchObject({ loadStatus: "preparing", active: false, runtimeLoaded: false });
    await incumbent.disposing;
    expect(phases).toEqual(["stop"]);
    expect(create).not.toHaveBeenCalled();
    incumbent.verifyDisposal();
    await descendantReached.promise;
    expect(create).not.toHaveBeenCalled();
    allowDescendant.resolve();
    await footprintReached.promise;
    expect(create).not.toHaveBeenCalled();
    allowFootprint.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(["started", "started"]);
    expect(phases).toEqual(["stop", "leader disposed", "descendant released", "footprint released", "envelope released", "create", "start", "publish"]);
    expect(stop).toHaveBeenCalledOnce();
    expect(incumbent.dispose).toHaveBeenCalledOnce();
    expect(releaseHolder).toHaveBeenCalledOnce();
    expect(ping).toHaveBeenCalledOnce();
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
    await runtime.stopAll();
  });

  it("retires a confined candidate loaded before its first publication", async () => {
    const fixture = await restartFixture();
    const incumbent = ownedChild(), replacement = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(replacement.owned);
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.load();
    expect(fixture.lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
    const restarting = fixture.runtime.restartPlugin(PLUGIN_ID);
    await incumbent.disposing;
    expect(fixture.create).toHaveBeenCalledOnce();
    incumbent.verifyDisposal();
    await expect(restarting).resolves.toBe("started");
    await fixture.runtime.startAll();
    await expect(fixture.runtime.call("native_quarantine_ping")).resolves.toBe("2");
    expect(fixture.create).toHaveBeenCalledTimes(2);
    await fixture.runtime.stopAll();
  });

  it("continues an explicit reload from the verified unloaded state", async () => {
    const fixture = await restartFixture();
    const incumbent = ownedChild(), replacement = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(replacement.owned);
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    const restarting = fixture.runtime.restartPlugin(PLUGIN_ID);
    await incumbent.disposing;
    const reloading = fixture.runtime.reloadPlugin(PLUGIN_ID);
    incumbent.verifyDisposal();
    await expect(restarting).resolves.toBe("failed");
    await expect(reloading).resolves.toBeUndefined();
    await expect(fixture.runtime.call("native_quarantine_ping")).resolves.toBe("2");
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    await fixture.runtime.stopAll();
  });

  it("defers a restart requested by the predecessor's admitted operation", async () => {
    const fixture = await restartFixture();
    const { runtime, lifecycle, withdrawn } = fixture;
    const incumbent = ownedChild(0), replacement = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(replacement.owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const lease = await lifecycle.acquire(PLUGIN_ID);
    let restarted: ReturnType<typeof nextRestart> | undefined;
    try {
      await expect(lifecycle.runWithLease(lease, () => runtime.restartPlugin(PLUGIN_ID))).resolves.toBe("deferred");
      expect(fixture.stop).not.toHaveBeenCalled();
      restarted = nextRestart(runtime);
    } finally {
      lease.release();
    }
    await withdrawn;
    await expect(restarted).resolves.toBe("started");
    expect(fixture.card()?.runtimeLoaded).toBe(true);
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
    await runtime.stopAll();
  });

  async function configRestartFixture(options: Parameters<typeof restartFixture>[0] = {}) {
    const saved = new Map<string, Record<string, unknown>>();
    const configApis = new Map<string, PluginHostApi["config"]>();
    const setPluginConfig = vi.fn(async (pluginId: string, config: Record<string, unknown>) => {
      saved.set(pluginId, config);
    });
    let runtime!: PluginRuntime;
    const permissionManager = new PermissionManager(join(testDir, "permissions.json"));
    const hostApiFactory = createHostApiFactory({
      host: createBootHostFixture(),
      getPluginRuntime: () => runtime,
      getAlertsService: () => undefined,
      permissionManager,
      settingsService: {
        ...stationaryLeaseState,
        getPluginConfig: (pluginId: string) => saved.get(pluginId),
        setPluginConfig,
      },
    } as never);
    const fixture = await restartFixture({
      ...options,
      createHostApi: (...args) => {
        const api = hostApiFactory(...args);
        configApis.set(args[0], api.config);
        return api;
      },
    });
    runtime = fixture.runtime;
    const config = () => {
      const api = configApis.get(PLUGIN_ID);
      if (!api) throw new Error(`Expected config API for ${PLUGIN_ID}`);
      return api;
    };
    return { ...fixture, saved, setPluginConfig, permissionManager, config };
  }

  it("drains a config write whose permission outlives its tool lease before taking the install lock", async () => {
    const fixture = await configRestartFixture();
    const { runtime, lifecycle, config, permissionManager, setPluginConfig } = fixture;
    const checking = deferred<void>(), permission = deferred<void>();
    const rules = vi.spyOn(permissionManager, "ensureProjectRulesLoaded").mockImplementation(async () => {
      checking.resolve();
      await permission.promise;
    });
    vi.spyOn(permissionManager, "checkDetailed").mockReturnValue({ decision: "allow", provenance: RULE_PROVENANCE, reason: "fixture" });
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const effectContext = { headless: false, toolName: "native_quarantine_ping" };
    let write!: Promise<void>;
    fixture.ping.mockImplementationOnce(async () => {
      write = runWithEffectGateContext(effectContext, () => config().set("hostApiVendor", "updated-route"));
      return "returned before permission";
    });
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("returned before permission");
    await checking.promise;
    const incumbent = lifecycle.getActive(PLUGIN_ID);
    if (!incumbent) throw new Error("Expected an active incumbent");
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    try {
      const late = runWithEffectGateContext(effectContext, () => config().set("hostApiVendor", "too-late"));
      let lateOutcome: unknown;
      void late.then((value) => { lateOutcome = value; }, (error: unknown) => { lateOutcome = error; });
      await vi.waitFor(() => expect(lateOutcome).toMatchObject({ code: "plugin-restarting" }));
      expect(rules).toHaveBeenCalledOnce();
      await expect(lifecycle.acquireExact(PLUGIN_ID, incumbent.generationId).then((lease) => lease.release()))
        .rejects.toMatchObject({ code: "plugin-restarting" });
      // A contender can still take the lock while the admitted write waits for permission.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await withPluginInstallLock(PLUGIN_ID, async () => {
        expect(lifecycle.getActive(PLUGIN_ID)).toStrictEqual(incumbent);
        expect(fixture.stop).not.toHaveBeenCalled();
        expect(setPluginConfig).not.toHaveBeenCalled();
      });
    } finally {
      permission.resolve();
      await Promise.allSettled([write, restarting]);
    }
    await expect(write).resolves.toBeUndefined();
    await expect(restarting).resolves.toBe("started");
    expect(setPluginConfig).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID, { hostApiVendor: "updated-route" });
    expect(fixture.create.mock.calls).toEqual([[undefined], ["updated-route"]]);
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    await runtime.stopAll();
  }, 15_000);

  it("reopens incumbent admission when a confined restart cannot drain a held lease", async () => {
    const { runtime, lifecycle } = await restartFixture();
    const incumbent = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const heldLease = await lifecycle.acquire(PLUGIN_ID);
    try {
      const restarting = runtime.restartPlugin(PLUGIN_ID);
      await expect(runtime.call("native_quarantine_ping")).rejects.toMatchObject({ code: "plugin-restarting" });
      await expect(restarting).resolves.toBe("failed");
      expect(lifecycle.getActive(PLUGIN_ID)?.generationId).toBe(heldLease.generation.generationId);
      expect(incumbent.dispose).not.toHaveBeenCalled();
      expect(spawnNativeChild).toHaveBeenCalledOnce();
      const resumedLease = await lifecycle.acquireExact(PLUGIN_ID, heldLease.generation.generationId);
      resumedLease.release();
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("1");
    } finally {
      heldLease.release();
      await runtime.stopAll();
    }
  }, 15_000);

  it("restarts the still-current incarnation with saved config after a drain timeout", async () => {
    const fixture = await configRestartFixture();
    const { runtime, lifecycle, config, saved } = fixture;
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const incumbent = lifecycle.getActive(PLUGIN_ID);
    if (!incumbent) throw new Error("Expected an active incumbent");
    const holding = deferred<void>(), releaseCall = deferred<void>();
    fixture.ping.mockImplementationOnce(async () => {
      holding.resolve();
      await releaseCall.promise;
      return "incumbent";
    });
    const held = runtime.call("native_quarantine_ping");
    try {
      await holding.promise;

      const locked = deferred<void>(), releaseLock = deferred<void>();
      const blocker = withPluginInstallLock(PLUGIN_ID, async () => {
        locked.resolve();
        await releaseLock.promise;
      });
      await locked.promise;
      const writing = deferred<void>();
      fixture.ping.mockImplementationOnce(async () => {
        const write = config().set("hostApiVendor", "saved-before-timeout");
        writing.resolve();
        await write;
        return "persisted";
      });
      const serving = runtime.call("native_quarantine_ping");
      try {
        await writing.promise;
        const restarting = runtime.restartPlugin(PLUGIN_ID);
        releaseLock.resolve();
        await blocker;
        await expect(serving).resolves.toBe("persisted");
        expect(saved.get(PLUGIN_ID)).toEqual({ hostApiVendor: "saved-before-timeout" });
        await expect(restarting).resolves.toBe("failed");
        expect(lifecycle.getActive(PLUGIN_ID)).toStrictEqual(incumbent);
        (await lifecycle.acquire(PLUGIN_ID)).release();
        expect(spawnNativeChild).toHaveBeenCalledOnce();
        expect(fixture.stop).not.toHaveBeenCalled();
      } finally {
        releaseLock.resolve();
        await Promise.allSettled([serving, blocker]);
        releaseCall.resolve();
        await held;
      }
      await vi.waitFor(async () => {
        await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
      }, { timeout: 5_000 });
      expect(fixture.create.mock.calls).toEqual([[undefined], ["saved-before-timeout"]]);
    } finally {
      releaseCall.resolve();
      await Promise.allSettled([held]);
      await runtime.stopAll();
    }
  }, 15_000);

  it("applies saved config after a fresh restart supersedes a queued drain follow-up and times out", async () => {
    const { runtime, lifecycle, config, create, setPluginConfig, permissionManager } = await configRestartFixture();
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const heldLease = await lifecycle.acquire(PLUGIN_ID);
    const checking = deferred<void>(), allowSave = deferred<void>();
    vi.spyOn(permissionManager, "ensureProjectRulesLoaded").mockImplementationOnce(async () => {
      checking.resolve();
      await allowSave.promise;
    });
    vi.spyOn(permissionManager, "checkDetailed")
      .mockReturnValue({ decision: "allow", provenance: RULE_PROVENANCE, reason: "fixture" });
    const write = runWithEffectGateContext({ headless: false, toolName: "native_quarantine_ping" },
      () => config().set("hostApiVendor", "saved-route"));
    void write.catch(() => undefined);
    try {
      await checking.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const first = runtime.restartPlugin(PLUGIN_ID);
      allowSave.resolve();
      await expect(write).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(first).resolves.toBe("failed");

      const second = runtime.restartPlugin(PLUGIN_ID);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(second).resolves.toBe("failed");
      expect(lifecycle.getActive(PLUGIN_ID)?.generationId).toBe(heldLease.generation.generationId);
      expect(create.mock.calls).toEqual([[undefined]]);

      vi.useRealTimers();
      heldLease.release();
      await vi.waitFor(() => expect(create.mock.calls).toEqual([[undefined], ["saved-route"]]), { timeout: 5_000 });
      await vi.waitFor(async () => {
        await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
      });
      expect(setPluginConfig).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID, { hostApiVendor: "saved-route" });
    } finally {
      vi.useRealTimers();
      allowSave.resolve();
      heldLease.release();
      await Promise.allSettled([write]);
      await runtime.stopAll();
    }
  }, 15_000);

  it("keeps the drain retry budget when the route changes during the second follow-up", async () => {
    const { runtime, lifecycle, create } = await restartFixture();
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    let heldLease = await lifecycle.acquire(PLUGIN_ID);
    const generationId = heldLease.generation.generationId;
    const pause = vi.spyOn(lifecycle, "pauseRestartAdmission");
    const warn = vi.spyOn(console, "warn");
    const holdNextDrain = async () => {
      // Wake the timed-out drain and take a fresh lease before its follow-up pauses admission.
      heldLease.release();
      heldLease = requireExtensionGeneration(await lifecycle.acquireExact(PLUGIN_ID, generationId));
      await vi.advanceTimersByTimeAsync(0);
    };

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      runtime.setWildcardConfigOverride({ hostApiVendor: "requested-route" });
      runtime.noteWildcardRouteChange();
      const initial = runtime.restartPlugin(PLUGIN_ID, { wildcardConfigOnly: true });
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(initial).resolves.toBe("failed");

      await holdNextDrain();
      expect(pause).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);

      await holdNextDrain();
      expect(pause).toHaveBeenCalledTimes(3);
      runtime.setWildcardConfigOverride({ hostApiVendor: "newest-route" });
      runtime.noteWildcardRouteChange();
      const coalesced = runtime.restartPlugin(PLUGIN_ID, { wildcardConfigOnly: true });
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(coalesced).resolves.toBe("failed");
      expect(lifecycle.getActive(PLUGIN_ID)?.generationId).toBe(generationId);

      heldLease.release();
      await vi.advanceTimersByTimeAsync(0);
      const exhaustionWarnings = warn.mock.calls.filter(([message]) =>
        typeof message === "string" && message.includes("saved config is not yet applied after restart drain retries"));
      expect(exhaustionWarnings).toEqual([
        [`[plugin-runtime] Plugin '${PLUGIN_ID}' saved config is not yet applied after restart drain retries`],
      ]);
      expect(pause).toHaveBeenCalledTimes(3);
      expect(create.mock.calls).toEqual([[undefined]]);

      vi.useRealTimers();
      await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("started");
      expect(create.mock.calls).toEqual([[undefined], ["newest-route"]]);
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
    } finally {
      vi.useRealTimers();
      heldLease.release();
      await runtime.stopAll();
    }
  }, 15_000);

  it("applies saved config after two drain timeouts when the detached write is denied", async () => {
    const fixture = await configRestartFixture();
    const { runtime, lifecycle, config, saved, setPluginConfig, permissionManager } = fixture;
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const heldLease = await lifecycle.acquire(PLUGIN_ID);
    const pause = vi.spyOn(lifecycle, "pauseRestartAdmission");
    const checkingSaved = deferred<void>(), allowSave = deferred<void>();
    const checkingDetached = deferred<void>(), denyDetached = deferred<void>();
    vi.spyOn(permissionManager, "ensureProjectRulesLoaded")
      .mockImplementationOnce(async () => {
        checkingSaved.resolve();
        await allowSave.promise;
      })
      .mockImplementationOnce(async () => {
        checkingDetached.resolve();
        await denyDetached.promise;
      });
    vi.spyOn(permissionManager, "checkDetailed")
      .mockReturnValueOnce({ decision: "allow", provenance: RULE_PROVENANCE, reason: "fixture" })
      .mockReturnValue({ decision: "deny", provenance: RULE_PROVENANCE, reason: "detached write denied" });
    const effectContext = { headless: false, toolName: "native_quarantine_ping" };
    let firstWrite: Promise<unknown> | undefined;
    let detachedWrite: Promise<unknown> | undefined;
    try {
      firstWrite = runWithEffectGateContext(effectContext, () => config().set("hostApiVendor", "saved-route"));
      void firstWrite.catch(() => undefined);
      await checkingSaved.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const restarting = runtime.restartPlugin(PLUGIN_ID);
      allowSave.resolve();
      await expect(firstWrite).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(restarting).resolves.toBe("failed");
      expect(pause).toHaveBeenCalledOnce();

      fixture.ping.mockImplementationOnce(async () => {
        detachedWrite = runWithEffectGateContext(effectContext, () => config().set("hostApiVendor", "denied-route"));
        void detachedWrite.catch(() => undefined);
        return "detached";
      });
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("detached");
      await checkingDetached.promise;
      heldLease.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(pause).toHaveBeenCalledTimes(2);
      await expect(runtime.call("native_quarantine_ping")).rejects.toMatchObject({ code: "plugin-restarting" });
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("1");
      expect(pause).toHaveBeenCalledTimes(2);
      expect(spawnNativeChild).toHaveBeenCalledOnce();

      vi.useRealTimers();
      denyDetached.resolve();
      await expect(detachedWrite).rejects.toThrow("detached write denied");
      await vi.waitFor(async () => {
        await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
      }, { timeout: 5_000 });
      expect(fixture.create.mock.calls).toEqual([[undefined], ["saved-route"]]);
      expect(pause).toHaveBeenCalledTimes(3);
      expect(saved.get(PLUGIN_ID)).toEqual({ hostApiVendor: "saved-route" });
      expect(setPluginConfig).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID, { hostApiVendor: "saved-route" });
    } finally {
      vi.useRealTimers();
      allowSave.resolve();
      denyDetached.resolve();
      heldLease.release();
      await Promise.allSettled([firstWrite, detachedWrite]);
      await runtime.stopAll();
    }
  }, 15_000);

  it("rejects a config write queued behind restartAll without persisting it or disabling later writes", async () => {
    const fixture = await configRestartFixture();
    const { runtime, config, saved, setPluginConfig } = fixture;
    spawnNativeChild.mockReset().mockImplementation(async () => ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const locked = deferred<void>(), releaseLock = deferred<void>();
    const blocker = withPluginInstallLock("other-extension", async () => {
      locked.resolve();
      await releaseLock.promise;
    });
    await locked.promise;
    const restarting = runtime.restartAll();
    const queued = config().set("hostApiVendor", "discarded");
    releaseLock.resolve();
    await blocker;
    await expect(queued).rejects.toMatchObject({ code: "plugin-restarting" });
    await expect(restarting).resolves.toBeUndefined();
    await expect(config().set("hostApiVendor", "saved-after-restart")).resolves.toBeUndefined();
    await drainPluginInstallLockOperations(PLUGIN_ID);
    expect(setPluginConfig).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID, { hostApiVendor: "saved-after-restart" });
    expect(saved.get(PLUGIN_ID)).toEqual({ hostApiVendor: "saved-after-restart" });
    expect(fixture.create.mock.calls).toEqual([[undefined], [undefined], ["saved-after-restart"]]);
    await runtime.stopAll();
  }, 20_000);

  it("keeps plugin config changes scoped while ordinary plugins restart together", async () => {
    const actual = await vi.importActual<typeof confinedChild>("../../../permissions/confined-child.js");
    vi.spyOn(confinedChild, "spawnConfinedChild").mockImplementation(actual.spawnConfinedChild);
    const fixture = await configRestartFixture();
    const { runtime, lifecycle, config, setPluginConfig } = fixture;
    const paths = { rootDir: testDir, registryPath, pluginsRoot: installedDir };
    const otherId = "ordinary-peer";
    const entry = (tool: string) => `export default (context) => ({
      handlers: { ${tool}: () => context.config.hostApiVendor ?? "default" },
    });`;
    const first = await writeTestPlugin(paths, {
      id: PLUGIN_ID, tools: ["first_route"], entrySource: entry("first_route"), manifest: { version: "1.0.0" },
    });
    const second = await writeTestPlugin(paths, {
      id: otherId, tools: ["other_route"], entrySource: entry("other_route"), manifest: { version: "1.0.0" },
    });
    await writeFixtureReceipt(PLUGIN_ID);
    await writeFixtureReceipt(otherId);
    await writeTestPluginRegistry(paths, [
      { id: PLUGIN_ID, manifestPath: first.manifestPath, enabled: true },
      { id: otherId, manifestPath: second.manifestPath, enabled: true },
    ]);
    await runtime.startAll();
    expect(fixture.card()?.confinement).toBe("unconfined");
    const persist = setPluginConfig.getMockImplementation();
    if (!persist) throw new Error("Expected config persistence implementation");
    const writing = deferred<void>(), save = deferred<void>();
    setPluginConfig.mockImplementationOnce(async (...args) => {
      writing.resolve();
      await save.promise;
      await persist(...args);
    });
    const published = deferred<void>(), ready = deferred<void>();
    const postPublishSpy = vi.mocked(runtime.postPublishRuntimeGeneration);
    const postPublish = postPublishSpy.getMockImplementation();
    if (!postPublish) throw new Error("Expected post-publication implementation");
    postPublishSpy.mockImplementation(async (projection) => {
      if (projection.manifest.id === otherId) {
        published.resolve();
        await ready.promise;
      }
      await postPublish(projection);
    });
    const restart = vi.spyOn(runtime, "restartPlugin");
    const write = config().set("hostApiVendor", "first-only");
    await writing.promise;
    const firstRestart = runtime.restartPlugin(PLUGIN_ID);
    const otherRestart = runtime.restartPlugin(otherId);
    try {
      await Promise.race([published.promise, otherRestart.then(() => {
        throw new Error("Expected the peer to reach post-publication work");
      })]);
      const otherGeneration = lifecycle.getActive(otherId);
      if (!otherGeneration) throw new Error("Expected an active peer generation");
      save.resolve();
      await expect(write).resolves.toBeUndefined();
      await expect(firstRestart).resolves.toBe("started");
      ready.resolve();
      await expect(otherRestart).resolves.toBe("started");
      expect(restart.mock.calls.filter(([id]) => id === otherId)).toEqual([[otherId]]);
      expect(lifecycle.getActive(otherId)).toStrictEqual(otherGeneration);
      await expect(runtime.call("first_route")).resolves.toBe("first-only");
      await expect(runtime.call("other_route")).resolves.toBe("default");
    } finally {
      save.resolve();
      ready.resolve();
      await Promise.allSettled([write, firstRestart, otherRestart]);
      await runtime.stopAll();
    }
  }, 20_000);

  it("lets disable win the install lock after the incumbent drains", async () => {
    const { runtime, lifecycle } = await restartFixture();
    const incumbent = ownedChild(0);
    const releaseHolder = vi.fn(async () => undefined);
    spawnNativeChild.mockReset().mockResolvedValueOnce({ ...incumbent.owned, releaseHolder });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const lease = await lifecycle.acquire(PLUGIN_ID);
    const locked = deferred<void>(), disable = deferred<void>();
    const mutation = withPluginInstallLock(PLUGIN_ID, async () => {
      locked.resolve();
      await disable.promise;
      await runtime.setPluginEnabled(PLUGIN_ID, false);
    });
    await locked.promise;
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    lease.release();
    // Give the drained restart its turn to queue behind the lock owner's disable.
    await new Promise<void>((resolve) => setImmediate(resolve));
    disable.resolve();
    await mutation;
    await expect(restarting).resolves.toBe("failed");
    expect((await readPluginRegistry(registryPath)).plugins).toMatchObject([{ id: PLUGIN_ID, enabled: false }]);
    expect(lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
    expect(runtime.listPluginIds()).not.toContain(PLUGIN_ID);
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(incumbent.dispose).toHaveBeenCalledOnce();
    expect(releaseHolder).toHaveBeenCalledOnce();
    await expect(runtime.stopAll()).resolves.toEqual({ unfinished: [] });
    expect(releaseHolder).toHaveBeenCalledOnce();
  }, 15_000);

  it("rejects runtime and governed dispatch until the confined replacement finishes post-publication work", async () => {
    const fixture = await restartFixture();
    const { runtime, lifecycle, ping } = fixture;
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const entered = deferred<void>(), resume = deferred<void>();
    const postPublish = runtime.postPublishRuntimeGeneration.bind(runtime);
    vi.mocked(runtime.postPublishRuntimeGeneration).mockImplementationOnce(async (projection) => {
      entered.resolve();
      await resume.promise;
      await postPublish(projection);
    });
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    await entered.promise;
    const active = lifecycle.getActive(PLUGIN_ID);
    if (!active) throw new Error("Expected a published replacement");
    expect(runtime.listToolNames()).toContain("native_quarantine_ping");
    const name = "native_quarantine_ping";
    const tools = new ToolRegistry();
    const invoke = vi.fn(async () => ({ text: "unexpected execution" }));
    tools.register(mcpToolToPluginTool(PLUGIN_ID, {
      name,
      inputSchema: { type: "object", properties: { operation: { type: "string" } } },
      annotations: { readOnlyHint: true },
      _meta: { "ai.agent-connector.ave/ui": { visibility: ["model", "app"] } },
    }, invoke, {
      discriminant: "operation",
      operations: { ping: { kind: "read", minimumRisk: "read" } },
    }, active.generationId));
    const admission = admitToolInvocation(name);
    const hooks = new ScriptHookManager();
    const approvalGate = new ApprovalGate(null);
    const governed = runToolInvocation({
      invocationTerminal: admission.terminal,
      toolRegistry: tools,
      hookRunner: new HookRunner(),
      permissionManager: new PermissionManager(join(testDir, "permissions.json")),
      approvalGate,
      scriptHookManager: hooks,
      sandboxFsContainedProvider: () => false,
      workspaceRootLifecycleProvider: () => undefined,
      auditWriter: new AuditWriter(hooks),
      rateLimiter: new RateLimiter(),
      executeReplay: vi.fn(),
      tryUserApprovalMemorySkip,
      pluginOperationGrants: new PluginOperationGrantCoordinator(),
      pluginGenerationAccessProvider: () => lifecycle,
      pluginOperationIdentityProvider: () => undefined,
    }, { id: "ping-during-restart", name, input: { operation: "ping" } }, "restart-group", 0, {
      sessionId: "restart-session",
      executionCwd: testDir,
      permissionContext: userPermissionContext({ headless: false }),
    }).finally(() => admission.settle());
    let governedOutcome: unknown;
    void governed.then((value) => { governedOutcome = value; }, (error: unknown) => { governedOutcome = error; });
    let outcome: unknown;
    const call = runtime.call("native_quarantine_ping").then(
      (value) => { outcome = value; },
      (error: unknown) => { outcome = error; },
    );
    try {
      await vi.waitFor(() => expect(outcome).toMatchObject({ code: "plugin-restarting" }));
      await vi.waitFor(() => expect(governedOutcome).toMatchObject({
        is_error: true,
        hostRefused: true,
        content: expect.stringContaining(t("be_runtimeIndex.pluginRestarting")),
      }), { timeout: 2_000 });
    } finally {
      resume.resolve();
      await Promise.allSettled([call, governed, restarting]);
      approvalGate.disposeAll();
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(ping).not.toHaveBeenCalled();
    await expect(restarting).resolves.toBe("started");
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("2");
    await runtime.stopAll();
  });

  it("keeps the incumbent callable when dependency preparation fails", async () => {
    const preparePluginStart = vi.fn(() => {});
    const fixture = await restartFixture({ preparePluginStart });
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned);
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    preparePluginStart.mockImplementationOnce(() => { throw new Error("Dependency preparation failed"); });
    await expect(fixture.runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    expect(fixture.card()).toMatchObject({ loadStatus: "loaded", runtimeLoaded: true });
    await expect(fixture.runtime.call("native_quarantine_ping")).resolves.toBe("1");
    expect(fixture.stop).not.toHaveBeenCalled();
    await fixture.runtime.stopAll();
  });

  it.each(["factory", "start"] as const)("reports a failed %s after retirement and retries the verified install", async (phase) => {
    const fixture = await restartFixture();
    const incumbent = ownedChild(0), failed = ownedChild(0), recovered = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(failed.owned).mockResolvedValueOnce(recovered.owned);
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    const registryBefore = await readFile(registryPath, "utf8");
    (phase === "factory" ? fixture.create : fixture.start).mockRejectedValueOnce(new Error("Candidate failed"));
    await expect(fixture.runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    expect(fixture.card()).toMatchObject({ loadStatus: "failed", runtimeLoaded: false, retryStartAvailable: true });
    expect(failed.dispose).toHaveBeenCalledOnce();
    await expect(fixture.runtime.call("native_quarantine_ping")).rejects.toMatchObject({ code: "plugin-start-failed" });
    await expect(fixture.runtime.retryStartPlugin(PLUGIN_ID)).resolves.toBe("started");
    expect(await readFile(registryPath, "utf8")).toBe(registryBefore);
    expect(fixture.runtime.isPluginEnabled(PLUGIN_ID)).toBe(true);
    expect(fixture.card()).toMatchObject({ loadStatus: "loaded", confinement: "windows-mxc" });
    await fixture.runtime.stopAll();
  });

  it.each(["immediate", "deferred"] as const)("reloads the latest route after %s retry startup", async (mode) => {
    const preparePluginStart = vi.fn((): void | Promise<void> => undefined);
    const { runtime, create } = await restartFixture({ preparePluginStart });
    const incumbent = ownedChild(0), failed = ownedChild(0), recovered = ownedChild(0), updated = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(failed.owned)
      .mockResolvedValueOnce(recovered.owned).mockResolvedValueOnce(updated.owned);
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    create.mockRejectedValueOnce(new Error("Candidate failed"));
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    create.mockClear();
    runtime.setWildcardConfigOverride({ hostApiVendor: "retry-route" });
    runtime.noteWildcardRouteChange();
    const entered = deferred<void>(), resume = deferred<void>(), prepared = deferred<void>();
    create.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "retry";
    }).mockResolvedValueOnce("latest");
    if (mode === "deferred") preparePluginStart.mockReturnValueOnce(prepared.promise);
    const retry = runtime.retryStartPlugin(PLUGIN_ID);
    if (mode === "deferred") {
      await expect(retry).resolves.toBe("preparing");
      prepared.resolve();
    }
    await entered.promise;
    const ready = mode === "deferred" ? runtime.waitForPluginReady(PLUGIN_ID) : undefined;
    runtime.setWildcardConfigOverride({ hostApiVendor: "latest-route" });
    runtime.noteWildcardRouteChange();
    expect(runtime.listWildcardRestartPluginIds()).not.toContain(PLUGIN_ID);
    const reloaded = nextRestart(runtime);
    resume.resolve();
    await expect(retry).resolves.toBe(mode === "immediate" ? "started" : "preparing");
    await ready;
    await expect(reloaded).resolves.toBe("started");
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("latest");
    expect(create.mock.calls).toEqual([["retry-route"], ["latest-route"]]);
    expect(spawnNativeChild).toHaveBeenCalledTimes(4);
    expect(recovered.dispose).toHaveBeenCalledOnce();
    expect(updated.dispose).not.toHaveBeenCalled();
    await runtime.stopAll();
  });

  it("quarantines a failed candidate whose cleanup cannot be verified", async () => {
    const fixture = await restartFixture();
    const failed = ownedChild();
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned).mockResolvedValueOnce(failed.owned);
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    fixture.start.mockRejectedValueOnce(new Error("Candidate failed"));
    const restarting = fixture.runtime.restartPlugin(PLUGIN_ID);
    await failed.disposing;
    failed.failCleanup();
    await expect(restarting).resolves.toBe("failed");
    expect(fixture.card()?.lifecycleQuarantined).toEqual({ grantsRetained: true });
    await expect(fixture.runtime.retryStartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
  });

  it("blocks construction when descendant release fails", async () => {
    const fixture = await restartFixture();
    const incumbent = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce({
      ...incumbent.owned,
      releaseHolder: vi.fn(async () => { throw new MxcProcessCleanupError("Descendant release unverified"); }),
    });
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    await expect(fixture.runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    expect(fixture.create).toHaveBeenCalledOnce();
    expect(fixture.card()?.lifecycleQuarantined).toEqual({ grantsRetained: true });
    await expect(fixture.runtime.retryStartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
  });

  it("does not spawn on restart or retry after native backend loss", async () => {
    const fixture = await restartFixture();
    let backendReady = true;
    spawnNativeChild.mockReset().mockResolvedValueOnce(ownedChild(0).owned);
    accountRoute.mockClear();
    routeNative(fixture.runtime, vi.fn(), undefined, () => backendReady);
    await fixture.runtime.startAll();
    backendReady = false;
    await expect(fixture.runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    await expect(fixture.runtime.retryStartPlugin(PLUGIN_ID)).rejects.toThrow();
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(accountRoute).not.toHaveBeenCalled();
  });

  it("refuses to withdraw the sole provider of an active consumer", async () => {
    const capability = "calendar-source";
    const consumerId = "calendar-consumer";
    const { runtime, lifecycle } = await restartFixture({}, { capabilities: [capability] });
    const consumerRoot = join(installedDir, consumerId);
    const manifestPath = join(consumerRoot, "plugin.json");
    await mkdir(consumerRoot);
    await writeFile(join(consumerRoot, "entry.mjs"), "export default () => ({ handlers: {} });");
    await writeFile(manifestPath, JSON.stringify(servedAgentPluginsDocument({
      id: consumerId, name: "Calendar consumer", version: "1.0.0", entry: "entry.mjs",
      description: "Consumes the active calendar capability",
      tools: [], requires: { capabilities: [capability] },
    })));
    await writeFixtureReceipt(consumerId);
    const registry = await readPluginRegistry(registryPath);
    registry.plugins.push({ id: consumerId, manifestPath, enabled: true });
    await writeFile(registryPath, JSON.stringify(registry));
    const provider = ownedChild(0), consumer = ownedChild(0);
    const releaseHolder = vi.fn(async () => undefined);
    spawnNativeChild.mockReset().mockResolvedValueOnce({ ...provider.owned, releaseHolder })
      .mockResolvedValueOnce({ ...consumer.owned, releaseHolder });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const providerGeneration = lifecycle.getActive(PLUGIN_ID)?.generationId;
    const consumerGeneration = lifecycle.getActive(consumerId)?.generationId;
    expect(providerGeneration).toBeDefined();
    expect(consumerGeneration).toBeDefined();
    const registryBefore = await readFile(registryPath, "utf8");
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).rejects.toThrow(/active dependents require capabilities/);
    expect(await readFile(registryPath, "utf8")).toBe(registryBefore);
    expect(lifecycle.getActive(PLUGIN_ID)?.generationId).toBe(providerGeneration);
    expect(lifecycle.getActive(consumerId)?.generationId).toBe(consumerGeneration);
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    expect(provider.dispose).not.toHaveBeenCalled();
    expect(consumer.dispose).not.toHaveBeenCalled();
    expect(releaseHolder).not.toHaveBeenCalled();
    await expect(runtime.call("native_quarantine_ping")).resolves.toBe("1");
    await expect(runtime.stopAll()).resolves.toEqual({ unfinished: [] });
    expect(releaseHolder).toHaveBeenCalledTimes(2);
  });

  it.each(["disable", "uninstall"] as const)("%s supersedes restart during incumbent retirement", async (action) => {
    const { runtime, lifecycle } = await restartFixture();
    const incumbent = ownedChild();
    const releaseHolder = vi.fn(async () => undefined);
    spawnNativeChild.mockReset().mockResolvedValueOnce({ ...incumbent.owned, releaseHolder });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    await incumbent.disposing;
    const pluginPaths = makeTestPluginPaths({ rootDir: testDir });
    const mutation = action === "disable"
      ? runtime.setPluginEnabled(PLUGIN_ID, false)
      : uninstallPluginWithLifecycle(PLUGIN_ID, {
        pluginRuntime: runtime,
        pluginMarketplace: new PluginMarketplaceService(pluginPaths),
        pluginPaths,
        settingsService: {
          deletePluginConfig: vi.fn(async () => undefined),
          deletePluginSecrets: vi.fn(async () => 0),
        },
        pluginWindows: { clear: vi.fn(async () => undefined) },
        listPluginAuthPartitionsService: () => [],
        forgetPluginAuthPartitionsService: vi.fn(),
        drainPluginInstallLockOperationsService: drainPluginInstallLockOperations,
      });
    expect(releaseHolder).not.toHaveBeenCalled();
    expect((await readPluginRegistry(registryPath)).plugins).toMatchObject([{ id: PLUGIN_ID, enabled: true }]);
    incumbent.verifyDisposal();
    await expect(restarting).resolves.toBe("failed");
    await expect(mutation).resolves.toEqual(action === "disable" ? undefined : { pluginId: PLUGIN_ID, uninstalled: true });
    expect((await readPluginRegistry(registryPath)).plugins).toMatchObject(
      action === "disable" ? [{ id: PLUGIN_ID, enabled: false }] : [],
    );
    expect(lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
    expect(runtime.listPluginIds()).not.toContain(PLUGIN_ID);
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(incumbent.dispose).toHaveBeenCalledOnce();
    expect(releaseHolder).toHaveBeenCalledOnce();
    await expect(runtime.stopAll()).resolves.toEqual({ unfinished: [] });
    expect(releaseHolder).toHaveBeenCalledOnce();
  });

  it.each([false, true])("accounts for a constructing replacement at shutdown (deadline expired: %s)", async (expire) => {
    const { runtime, lifecycle, create, phases } = await restartFixture();
    const incumbent = ownedChild(0), candidate = ownedChild();
    const releaseIncumbent = vi.fn(async () => undefined), releaseCandidate = vi.fn(async () => undefined);
    spawnNativeChild.mockReset().mockResolvedValueOnce({ ...incumbent.owned, releaseHolder: releaseIncumbent })
      .mockResolvedValueOnce({ ...candidate.owned, releaseHolder: releaseCandidate });
    routeNative(runtime, vi.fn());
    await runtime.startAll();
    const registryBefore = await readFile(registryPath, "utf8");
    const entered = deferred<void>(), resume = deferred<void>();
    create.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return "unpublished candidate";
    });
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    await entered.promise;
    expect(releaseIncumbent).toHaveBeenCalledOnce();
    expect(releaseCandidate).not.toHaveBeenCalled();
    const deadline = new AbortController();
    let reported = false;
    const stopping = runtime.stopAll({ signal: deadline.signal }).then((report) => {
      reported = true;
      return report;
    });
    resume.resolve();
    await candidate.disposing;
    try {
      expect(reported).toBe(false);
      if (expire) {
        deadline.abort();
        await expect(stopping).resolves.toEqual({ unfinished: [PLUGIN_ID] });
        expect(releaseCandidate).not.toHaveBeenCalled();
      }
    } finally {
      candidate.verifyDisposal();
    }
    await expect(restarting).resolves.toBe("failed");
    if (!expire) await expect(stopping).resolves.toEqual({ unfinished: [] });
    expect(await readFile(registryPath, "utf8")).toBe(registryBefore);
    expect(lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
    expect(runtime.listPluginIds()).not.toContain(PLUGIN_ID);
    expect(phases.filter((event) => event === "publish")).toHaveLength(1);
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    expect(incumbent.dispose).toHaveBeenCalledOnce();
    expect(candidate.dispose).toHaveBeenCalledOnce();
    expect(releaseIncumbent).toHaveBeenCalledOnce();
    expect(releaseCandidate).toHaveBeenCalledOnce();
  });

  it.each(["leader", "descendant", "footprint", "factory", "start"] as const)(
    "does not publish after shutdown at the %s barrier",
    async (phase) => {
      const fixture = await restartFixture();
      const incumbent = ownedChild(), replacement = ownedChild(0);
      const entered = deferred<void>(), resume = deferred<void>();
      const wait = async () => { entered.resolve(); await resume.promise; };
      spawnNativeChild.mockReset().mockResolvedValueOnce({
        ...incumbent.owned, releaseHolder: vi.fn(async () => {
          if (phase === "descendant") await wait();
          fixture.phases.push("descendant released");
          if (phase === "footprint") await wait();
          fixture.phases.push("footprint released");
        }),
      }).mockResolvedValueOnce(replacement.owned);
      routeNative(fixture.runtime, vi.fn());
      await fixture.runtime.startAll();
      if (phase === "factory") fixture.create.mockImplementationOnce(async () => { await wait(); return "replacement"; });
      if (phase === "start") fixture.start.mockImplementationOnce(wait);
      const restarting = fixture.runtime.restartPlugin(PLUGIN_ID);
      await incumbent.disposing;
      if (phase !== "leader") {
        incumbent.verifyDisposal();
        await entered.promise;
      }
      fixture.runtime.beginShutdown();
      incumbent.verifyDisposal();
      resume.resolve();
      await expect(restarting).resolves.toBe("failed");
      expect(fixture.lifecycle.getActive(PLUGIN_ID)).toBeUndefined();
      expect(fixture.phases.filter((event) => event === "publish")).toHaveLength(1);
    },
  );

  it("uses the route received in retirement and coalesces a newer route during construction", async () => {
    const fixture = await restartFixture();
    const incumbent = ownedChild(), second = ownedChild(0), third = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(second.owned).mockResolvedValueOnce(third.owned);
    const created = deferred<void>(), resume = deferred<void>(), newest = deferred<void>();
    const routes: unknown[] = [];
    routeNative(fixture.runtime, vi.fn());
    await fixture.runtime.startAll();
    fixture.create
      .mockImplementationOnce(async (route) => {
        routes.push(route);
        created.resolve();
        await resume.promise;
        return "second";
      })
      .mockImplementationOnce(async (route) => {
        routes.push(route);
        newest.resolve();
        return "third";
      });
    fixture.runtime.setWildcardConfigOverride({ hostApiVendor: "requested-route" });
    fixture.runtime.noteWildcardRouteChange();
    const restarting = fixture.runtime.restartPlugin(PLUGIN_ID, { wildcardConfigOnly: true });
    await incumbent.disposing;
    fixture.runtime.setWildcardConfigOverride({ hostApiVendor: "during-retirement" });
    fixture.runtime.noteWildcardRouteChange();
    incumbent.verifyDisposal();
    await created.promise;
    fixture.runtime.setWildcardConfigOverride({ hostApiVendor: "newest" });
    fixture.runtime.noteWildcardRouteChange();
    const coalesced = fixture.runtime.restartPlugin(PLUGIN_ID, { wildcardConfigOnly: true });
    resume.resolve();
    await expect(Promise.all([restarting, coalesced])).resolves.toEqual(["started", "started"]);
    await newest.promise;
    await vi.waitFor(() => expect(fixture.card()?.runtimeLoaded).toBe(true));
    expect(routes).toEqual(["during-retirement", "newest"]);
    await fixture.runtime.stopAll();
  });

  function replacementAdmission(runtime: PluginRuntime, release: () => void) {
    const pluginRoot = join(testDir, "replacement");
    const pluginDataDir = join(testDir, "data");
    const registration = runtimeAdmission(runtime).registerSandboxEnvelope(PLUGIN_ID, [], pluginRoot, pluginDataDir);
    const launch = nativePluginLaunch({ release, assertCurrent: registration.assertCurrent }, stagingParent());
    return async () => {
      try {
        return await spawnMxcPluginChild(launch, {
          pluginId: PLUGIN_ID, command: process.execPath, args: [], cwd: pluginRoot, baseEnv: {},
          envelope: derivePluginChildEnvelope({ pluginId: PLUGIN_ID, pluginRoot, pluginDataDir, configValue: () => undefined }),
          floorPierces: [],
        });
      } finally {
        registration.dispose();
      }
    };
  }

  it("refuses admission when the incumbent faults after the replacement registered", async () => {
    await installPlugin(PONG);
    const incumbent = ownedChild();
    const unexpected = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(unexpected.owned);
    const retained = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, retained);
    await runtime.startAll();
    const release = vi.fn();
    const admit = replacementAdmission(runtime, release);
    incumbent.failCompletion(new Error("Supervisor stream fault"));
    await incumbent.disposing;
    await expect(admit()).rejects.toMatchObject({ code: "plugin-child-termination-pending" });
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    incumbent.failCleanup();
    await vi.waitFor(async () => {
      await expect(runtime.retryStartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    });
    expect(retained).not.toHaveBeenCalled();
  });

  it("disposes a newly admitted child when the incumbent quarantines before admission returns", async () => {
    await installPlugin(PONG);
    const incumbent = ownedChild(), replacement = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned);
    const retained = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, retained);
    await runtime.startAll();
    spawnNativeChild.mockImplementationOnce(async () => {
      incumbent.failCompletion(new Error("Supervisor stream fault"));
      await incumbent.disposing;
      incumbent.failCleanup();
      await vi.waitFor(() => expect(runtime.listPluginCards()[0]?.lifecycleQuarantined).toEqual({ grantsRetained: true }));
      return replacement.owned;
    });
    const release = vi.fn();
    await expect(replacementAdmission(runtime, release)()).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    expect(spawnNativeChild).toHaveBeenCalledTimes(2);
    expect(replacement.dispose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(retained).not.toHaveBeenCalled();
    expect(runtime.listPluginCards()[0]?.loadStatus).toBe("failed");
    await expect(runtime.retryStartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
  });

  it("refuses a native launch that has no envelope registration to quarantine", () => {
    expect(() => createOutOfProcessPluginFactory({
      manifest: { id: PLUGIN_ID, name: "n", version: "1.0.0", entry: "entry.mjs", description: "d", tools: [] } as PluginManifest,
      launch: { kind: "entry", entryPath: join(testDir, "entry.mjs") },
      prepareMxcChild: async () => { throw new Error("never admitted"); },
    })).toThrow(MxcProcessContractError);
  });

  it("budgets a native factory and stop from the same policy as the owned process's deadlines", () => {
    const native = createOutOfProcessPluginFactory({
      manifest: { id: PLUGIN_ID, name: "n", version: "1.0.0", entry: "entry.mjs", description: "d", tools: [] } as PluginManifest,
      launch: { kind: "entry", entryPath: join(testDir, "entry.mjs") },
      registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
      prepareMxcChild: async () => { throw new Error("never admitted"); },
    });
    const legacy = createOutOfProcessPluginFactory({
      manifest: { id: PLUGIN_ID, name: "n", version: "1.0.0", entry: "entry.mjs", description: "d", tools: [] } as PluginManifest,
      launch: { kind: "entry", entryPath: join(testDir, "entry.mjs") },
    });
    const policy = TOOL_TIMEOUT_POLICY;
    // Startup, the construct request, then a refused bring-up's disposal all fit inside the factory deadline.
    expect(pluginFactoryDeadlineMs(native, policy.pluginFactoryMs)).toBeGreaterThanOrEqual(
      containerHolderStartMs() + policy.pluginImportMs + policy.pluginFactoryMs + containerHolderStopMs());
    // Each platform's own holder deadlines: Windows' ACL host and tree kill, a macOS holder's ready byte and full stop.
    expect([containerHolderStartMs("win32"), containerHolderStopMs("win32")]).toEqual([policy.windowsAclHostStartupMs, policy.windowsProcessTreeKillMs]);
    expect([containerHolderStartMs("darwin"), containerHolderStopMs("darwin")]).toEqual([policy.mxcMacHolderStartMs,
      policy.mxcMacHolderTermGraceMs + policy.mxcMacHolderOutputDrainMs + policy.processTreeKillMs + policy.mxcMacHolderSweepMs]);
    expect(pluginFactoryDeadlineMs(legacy, policy.pluginFactoryMs)).toBe(policy.pluginFactoryMs);
    expect(pluginStopBudgetMs({ handlers: {} }, 2_000)).toBe(2_000);
  });
});
