/** End to end through the runtime, the real out-of-process factory and the real envelope registration:
 * a native plugin child whose termination is unverified quarantines before any second spawn or replacement. */
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../../main/host-resources.js";
import { t } from "../../../i18n/runtime.js";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as winPath } from "node:path";
import { PassThrough } from "node:stream";
import { makeTestPluginRuntime, servedAgentPluginsDocument } from "../../__tests__/test-helpers.js";
import { admittedMxcChild, nativePluginLaunch } from "../../../__tests__/support/mxc-plugin-launch.js";
import { mxcStagingParentFor, removeSuiteMxcStagingParent } from "../../../__tests__/support/mxc-staging-parent.js";
import * as runtimeRoot from "../../../permissions/mxc-runtime-root.js";
import { MxcProcessCleanupError, MxcWritableDenyAncestorError } from "../../../permissions/mxc-extension-errors.js";
import { createOutOfProcessPluginFactory } from "../../isolation/out-of-process-plugin.js";
import { consumePluginChildInput } from "../../../__tests__/support/plugin-child-input.js";
import { servePluginChild } from "../../isolation/plugin-child-main.js";
import type { PluginManifest } from "../../types.js";
import { MxcProcessContractError } from "../../../permissions/mxc-extension-errors.js";
import { pluginFactoryDeadlineMs, pluginStopBudgetMs } from "../../isolation/out-of-process-plugin.js";
import { containerHolderStartMs, containerHolderStopMs, nativePluginChildFactoryBudgetMs, TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import type { PluginRuntime } from "../../runtime.js";
import type { MxcConfinedChildSpec } from "../../../permissions/confined-child.js";
import { planWindowsExtensionHolder } from "../../../permissions/mxc-extension-readiness.js";
import { registerMxcReleaseGateEvidence } from "../../../permissions/mxc-extension-admission.js";
import { MXC_RELEASE_GATE_EVIDENCE } from "../../../__tests__/support/mxc-supervisor.js";
import { windowsCommandLine } from "../../../shared/windows-command-line.js";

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
  spawnMxcConfinedChild: async (spec: unknown) => admittedMxcChild(await spawnNativeChild(spec)),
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
  const dispose = vi.fn(() => {
    service.hostGone();
    if (disposeAfterMs !== undefined) setTimeout(resolveDisposal, disposeAfterMs);
    return disposal;
  });
  return {
    owned: { id: 4242, stdin: hostToChild, stdout: childToHost, stderr: new PassThrough(), completion, dispose,
      diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" } },
    dispose, failCompletion, finish, eof,
    failCleanup: () => rejectDisposal(new MxcProcessCleanupError("Termination unverified")),
  };
}

/** Route every lifecycle factory through the native arm, after the runtime's own admission checks. */
function routeNative(runtime: PluginRuntime, release: () => void, admitted: () => Promise<void> = async () => {}): void {
  const routing = runtime as unknown as {
    importPluginFactoryForLifecycle(...args: unknown[]): Promise<{ createPlugin: unknown; arm: string }>;
    registerSandboxEnvelope(pluginId: string, grants: readonly { path: string; access: "read" | "write" }[], pluginRoot: string, pluginDataDir: string): never;
    recordChildSpawnConfinement(createPlugin: unknown, confinement: string): () => void;
  };
  const original = routing.importPluginFactoryForLifecycle.bind(routing);
  vi.spyOn(routing, "importPluginFactoryForLifecycle").mockImplementation(async (...args: unknown[]) => {
    await original(...args);
    const [, source, manifest] = args as [string, { resolvedEntryPath: string }, PluginManifest];
    const createPlugin = createOutOfProcessPluginFactory({
        manifest,
        // The runtime's own Doctor record, keyed by this routed factory as the real wiring keys it.
        onChildSpawned: (confinement) => routing.recordChildSpawnConfinement(createPlugin, confinement),
        launch: { kind: "entry", entryPath: source.resolvedEntryPath },
        registerSandboxEnvelope: (paths, pluginRoot, pluginDataDir) =>
          routing.registerSandboxEnvelope(manifest.id, paths, pluginRoot, pluginDataDir),
        prepareMxcChild: async () => (await admitted(), nativePluginLaunch({ release }, stagingParent())),
      });
    return { arm: "child", createPlugin };
  });
}

describe("native plugin child quarantine through the runtime", () => {
  let testDir: string;
  let installedDir: string;
  let registryPath: string;
  let unregisterReleaseGate: (() => void) | undefined;

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), "ave-native-quarantine-"));
    installedDir = join(testDir, "plugins");
    registryPath = join(installedDir, "registry.json");
  });

  afterEach(async () => {
    backendPlan.current = undefined;
    unregisterReleaseGate?.();
    unregisterReleaseGate = undefined;
    vi.restoreAllMocks();
    await rm(testDir, { recursive: true, force: true });
  });

  it("checks production's win32 staging request against the parent its launches are built from", () => {
    expect((runtimeRoot.mxcStagingParent as (...args: unknown[]) => string)("win32")).toBe(stagingParent());
  });

  async function installPlugin(entry: string): Promise<void> {
    const pluginDir = join(installedDir, PLUGIN_ID);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "entry.mjs"), entry, "utf-8");
    const manifestPath = join(pluginDir, "plugin.json");
    await writeFile(manifestPath, JSON.stringify(servedAgentPluginsDocument({
      id: PLUGIN_ID, name: "Native Quarantine", version: "1.0.0", entry: "entry.mjs",
      tools: [{ name: "native_quarantine_ping", description: "Native quarantine ping tool", inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["model", "app"] } } }],
      description: "Native quarantine regression.",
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
    await vi.waitFor(() => expect(child.dispose).toHaveBeenCalledOnce());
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

  it("refuses a make-before-break replacement while a faulted incumbent is terminating, then quarantines", async () => {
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
    await vi.waitFor(() => expect(child.dispose).toHaveBeenCalledOnce());
    // Within the disposal window the incumbent's termination is pending: no replacement spawns beside it.
    await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    child.failCleanup();
    // The rejected exit quarantines at once, without any stop or onClosed.
    await vi.waitFor(async () => {
      await expect(runtime.restartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    });
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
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

    it("refuses the start while no release-gate evidence is registered, and runs it on no other route", async () => {
      selectContainerPlan();
      await installPlugin(PONG);
      spawnNativeChild.mockReset();
      const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
      await runtime.startAll();
      expect(runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID)?.loadStatus).toBe("failed");
      expect(readdirSync(stagingParent())).toEqual([]);
      expect(spawnNativeChild).not.toHaveBeenCalled();
      expect(accountRoute).not.toHaveBeenCalled();
      // The missing record was the only refusal: the same wiring starts the child once one is registered.
      unregisterReleaseGate = registerMxcReleaseGateEvidence(MXC_RELEASE_GATE_EVIDENCE);
      spawnNativeChild.mockResolvedValue(ownedChild(0).owned);
      await runtime.addPlugin(PLUGIN_ID);
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("pong");
      expect(spawnNativeChild).toHaveBeenCalledOnce();
      expect(accountRoute).not.toHaveBeenCalled();
      await runtime.stopAll();
    });

    it("starts the child through row 2 with a staging HOME/temp, the captured ownership and its own request check", async () => {
      selectContainerPlan();
      await installPlugin(PONG);
      unregisterReleaseGate = registerMxcReleaseGateEvidence(MXC_RELEASE_GATE_EVIDENCE);
      const child = ownedChild(0);
      spawnNativeChild.mockReset().mockResolvedValue(child.owned);
      const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
      await runtime.startAll();
      await expect(runtime.call("native_quarantine_ping")).resolves.toBe("pong");
      expect(spawnNativeChild).toHaveBeenCalledOnce();
      const spec = spawnNativeChild.mock.lastCall?.[0] as MxcConfinedChildSpec;
      const staging = winPath.dirname(spec.home);
      const privateParent = winPath.dirname(staging);
      expect(winPath.dirname(privateParent)).toBe(stagingParent());
      expect(winPath.basename(privateParent)).toMatch(/^[0-9a-f]{32}$/u);
      expect(winPath.basename(staging)).toBe("w");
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
      expect(() => spec.assertRequest?.({ command: windowsCommandLine(spec.command, spec.args), workingDirectory: spec.cwd } as never, spec.cwd)).not.toThrow();
      expect(() => spec.assertRequest?.({ command: windowsCommandLine(spec.command, spec.args), workingDirectory: winPath.dirname(spec.cwd) } as never, spec.cwd))
        .toThrow(/^Admitted plugin request does not/u);
      expect(accountRoute).not.toHaveBeenCalled();
      await runtime.stopAll();
      await vi.waitFor(() => expect(existsSync(privateParent)).toBe(false));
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
    await vi.waitFor(() => expect(children[0]!.dispose).toHaveBeenCalled());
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

  it("refuses to spawn when the incumbent faults after the replacement registered", async () => {
    await installPlugin(PONG);
    const incumbent = ownedChild();
    spawnNativeChild.mockReset().mockResolvedValue(incumbent.owned);
    const release = vi.fn();
    let admissions = 0;
    let admit!: () => void;
    const held = new Promise<void>((resolve) => { admit = resolve; });
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release, async () => { if (++admissions > 1) await held; });
    await runtime.startAll();
    const restarting = runtime.restartPlugin(PLUGIN_ID);
    // The replacement registered beside a healthy incumbent and is awaiting admission.
    await vi.waitFor(() => expect(admissions).toBe(2));
    incumbent.failCompletion(new Error("Supervisor stream fault"));
    await vi.waitFor(() => expect(incumbent.dispose).toHaveBeenCalledOnce());
    admit();
    // The synchronous pre-spawn recheck sees the terminating incumbent and refuses.
    await expect(restarting).resolves.toBe("failed");
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    incumbent.failCleanup();
    await vi.waitFor(async () => {
      await expect(runtime.restartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    });
    expect(spawnNativeChild).toHaveBeenCalledOnce();
    // Only the replacement's never-used launch lease is released; the incumbent's stays with its quarantine.
    expect(release).toHaveBeenCalledOnce();
  });

  it("refuses to publish a replacement once the incumbent is quarantined mid-construct, and reports failure", async () => {
    // The in-process child runtime shares this realm, so the replacement's construct can be held at a known point.
    const hook = globalThis as { __nativeConstructHook?: () => Promise<void> };
    await installPlugin(`export default async function createPlugin() {
  await globalThis.__nativeConstructHook?.();
  return { handlers: { native_quarantine_ping: async () => "pong" } };
}`);
    const incumbent = ownedChild(), replacement = ownedChild(0);
    spawnNativeChild.mockReset().mockResolvedValueOnce(incumbent.owned).mockResolvedValueOnce(replacement.owned);
    const release = vi.fn();
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: installedDir });
    routeNative(runtime, release);
    await runtime.startAll();
    try {
      // Past both spawn rechecks: the incumbent faults and its disposal fails while the replacement constructs.
      hook.__nativeConstructHook = async () => {
        incumbent.failCompletion(new Error("Supervisor stream fault"));
        await vi.waitFor(() => expect(incumbent.dispose).toHaveBeenCalledOnce());
        incumbent.failCleanup();
        await new Promise((resolve) => setTimeout(resolve, 20));
      };
      await expect(runtime.restartPlugin(PLUGIN_ID)).resolves.toBe("failed");
      expect(spawnNativeChild).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(replacement.dispose).toHaveBeenCalledOnce());
      const card = runtime.listPluginCards().find((entry) => entry.id === PLUGIN_ID);
      expect(card?.loadStatus).toBe("failed");
      await expect(runtime.restartPlugin(PLUGIN_ID)).rejects.toMatchObject({ code: "plugin-lifecycle-quarantined" });
    } finally {
      delete hook.__nativeConstructHook;
    }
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
