import { usePreparedConfigurationHome } from "../../../__tests__/support/configuration-owner.js";

usePreparedConfigurationHome();

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS, CHANNEL_GESTURE, isPublicChannel } from "../../../contract/app-contract.js";
import { hostFrameEvent, isolatedAppFrameEvent } from "../../../__tests__/test-helpers.js";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { beginAppUpdateInstallRequest, clearAppUpdateInstallRequested } from "../../../main/app-update-install-intent.js";
import { withPluginInstallLock } from "../../../plugins/install-lifecycle.js";
import { registerAppHandlers } from "../app.js";
import type { IpcDeps } from "../../types.js";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderService, type FolderServiceHarness } from "../../../marketplace/__tests__/fixtures/folder-service.js";
import { nodeFolders, writeFolderFiles } from "../../../marketplace/__tests__/fixtures/folder-fs.js";
import { descriptorText, jsonText } from "../../../marketplace/__tests__/fixtures/package-files.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { ContentLedger } from "../../../marketplace/content/ledger.js";
import { ContentStore } from "../../../marketplace/content/store.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../../marketplace/sources/policy.js";
import { SettingsService, type AppSettings } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { afterQueuedCallbacks, deferred } from "../../../__tests__/support/deferred.js";
import { hasMarketplaceInstallInFlight } from "../../../marketplace/app/install-lifecycle.js";
import { mutateMarketplaceProviderPresets } from "../settings.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, app: { getPath: () => "/tmp/app-profile" } }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
let permissionEvents: ReturnType<typeof collectPermissionEvents>;
const relaunchApp = vi.fn();
const intent = { intent: { inputOrigin: "user-keyboard", userActivation: true } };
let mainEvent: IpcMainInvokeEvent;
let marketplace: FolderServiceHarness | undefined;
let settingsRoot: string | undefined;
let presetDeps: IpcDeps;
let bootTelemetry: { crashReportEndpoint?: string } = { crashReportEndpoint: "https://reports.example/boot" };
let bootSystem = { hardwareAcceleration: true, corpCaEnabled: true, corpCaCommonName: "Test Root", corpCaDebugLog: false, localApiServer: true };

beforeEach(() => {
  clearAppUpdateInstallRequested();
  setAppRelaunchRequested(false);
  permissionEvents = collectPermissionEvents();
  relaunchApp.mockReset();
  mainEvent = hostFrameEvent();
  Object.assign(mainEvent.sender, { mainFrame: mainEvent.senderFrame });
  vi.spyOn(ipcMain, "handle").mockImplementation((channel, handler) => { handlers.set(channel, handler); });
  bootSystem = { hardwareAcceleration: true, corpCaEnabled: true, corpCaCommonName: "Test Root", corpCaDebugLog: false, localApiServer: true };
  bootTelemetry = { crashReportEndpoint: "https://reports.example/boot" };
  registerAppHandlers({ settingsService: { get: (key: string) => key === "telemetry" ? bootTelemetry : bootSystem }, relaunchApp, getMainWindow: () => ({ webContents: mainEvent.sender, isDestroyed: () => false }) } as unknown as IpcDeps);
});
afterEach(async () => {
  permissionEvents.restore();
  clearAppUpdateInstallRequested();
  setAppRelaunchRequested(false);
  vi.restoreAllMocks();
  handlers.clear();
  if (settingsRoot) {
    await cleanupTmpDir(settingsRoot);
    settingsRoot = undefined;
  }
  if (marketplace) {
    const { service, root } = marketplace;
    marketplace = undefined;
    try {
      await service.close();
    } finally {
      await cleanupTmpDir(root);
    }
  }
});

function invoke(event = mainEvent, payload: unknown = intent) {
  return handlers.get(CHANNELS.app.relaunch)!(event, payload);
}

const PROVIDER_PRESET = {
  providerId: "fixture-router", label: "Fixture Router", baseUrl: "https://router.example.test/v1",
  defaultModel: "fixture", modelOptions: ["fixture"], requiresApiKey: true,
};

async function providerPresetSettings() {
  settingsRoot = mkdtempSync(join(tmpdir(), "ave-relaunch-presets-"));
  const settingsService = new SettingsService({ userDataPath: settingsRoot, encryption: unavailableSecretEncryption, secretPolicy: "development" });
  await settingsService.patch({});
  const refreshProvider = vi.fn();
  const refreshSandboxNetworkConfig = vi.fn(async () => undefined);
  presetDeps = { settingsService, getAppWindows: () => [],
    conversationLoop: { refreshProvider }, refreshSandboxNetworkConfig } as unknown as IpcDeps;
  return { settingsService, refreshProvider, refreshSandboxNetworkConfig,
    stored: () => readFileSync(seedableSettingsFile(), "utf8") };
}

function invokePresetInstall(preset = PROVIDER_PRESET) {
  return mutateMarketplaceProviderPresets(presetDeps, () => presetDeps.settingsService.installMarketplaceProviderPreset(preset));
}

function invokePresetRemove() {
  return mutateMarketplaceProviderPresets(presetDeps, () => presetDeps.settingsService.uninstallMarketplaceProviderPreset(PROVIDER_PRESET.providerId));
}

function holdSettingsSave(service: SettingsService) {
  const started = deferred<void>();
  const held = deferred<void>();
  const writer = service as unknown as { saveSettings(settings: AppSettings): Promise<void> };
  const save = writer.saveSettings.bind(service);
  vi.spyOn(writer, "saveSettings").mockImplementationOnce(async (settings) => {
    started.resolve();
    await held.promise;
    await save(settings);
  });
  return { started: started.promise, release: () => held.resolve() };
}

async function skillInstall() {
  const root = mkdtempSync(join(tmpdir(), "ave-relaunch-marketplace-"));
  const folder = join(root, "source");
  writeFolderFiles(folder, {
    "marketplace.json": jsonText({ schemaVersion: 2, name: "skills", displayName: "Skills", packages: [{ kind: "skill", name: "review", path: "review" }] }),
    "review/ave-package.json": descriptorText("skill", "review", "1.0.0", { entry: "SKILL.md" }),
    "review/SKILL.md": "---\nname: review\ndescription: Review changes\n---\nReview the change.",
  });
  marketplace = await folderService({ root, home: root, folders: nodeFolders() });
  const preview = await marketplace.service.previewSource({ input: folder, auth: "none" });
  if (preview.type === "confirm") throw new Error("Unexpected source confirmation");
  await marketplace.service.addSource({ previewId: preview.previewId });
  const plan = await marketplace.service.planInstall({ sourceId: "skills", kind: "skill", name: "review" });
  return { harness: marketplace, planId: plan.planId, written: join(root, "skill-installed") };
}

async function unboundMcpInstall() {
  const root = mkdtempSync(join(tmpdir(), "ave-relaunch-marketplace-"));
  marketplace = await folderService({ root, home: root, folders: nodeFolders() });
  const preview = await marketplace.service.previewDirectMcp({
    serverJson: jsonText({ name: "io.example/weather", version: "0.3.0", remotes: [{ type: "streamable-http", url: "https://weather.example/mcp" }] }),
  });
  return { harness: marketplace, planId: preview.planId, written: join(root, "mcp-installed") };
}

async function installedPackage(kind: "skill" | "language" = "skill") {
  const { harness, planId } = await skillInstall();
  await harness.service.executeInstall(planId);
  const deactivate = vi.fn(async () => undefined);
  const options: Parameters<typeof ContentStore.open>[0] = { root: join(harness.root, "packages"), activation: {
    activate: async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
      await beforePublish?.();
      return { retired: Promise.resolve() };
    },
    deactivate,
    approveComponents: async () => undefined,
  } };
  let store = await ContentStore.open(options);
  await store.install(harness.content[0]!);
  if (kind === "language") {
    const ledger = await ContentLedger.open(join(harness.root, "packages", "ledger.json"));
    const entry = store.list()[0]!;
    await ledger.remove("skill", "review");
    await ledger.put({ ...entry, kind, origin: { ...entry.origin, installId: undefined, payloadDir: undefined, consent: undefined } });
    store = await ContentStore.open(options);
  }
  harness.installers.content.list = async () => store.list().map((entry) => ({ kind: entry.kind, name: entry.name,
    version: entry.version, sourceId: entry.origin.sourceId, originCommit: entry.origin.commit }));
  harness.installers.content.selected = async () => store.list();
  harness.installers.content.uninstall = async (_kind, _name, options) => {
    await store.uninstall(kind, "review", EMPTY_MARKETPLACE_POLICY, options?.expectedSelection);
  };
  return { harness, store, deactivate, key: { sourceId: "skills", kind, name: "review" } };
}

function revokeSkill(root: string) {
  writeFolderFiles(join(root, "source"), { "policy/revocations.json": jsonText({ schemaVersion: 1, revocations: [
    { kind: "skill", name: "review", versions: "*", reason: "unsafe", at: "2026-10-02T00:00:00Z", action: "uninstall" },
  ] }) });
}

describe("app relaunch boundary", () => {
  it("drains folder-plan removal before the parent is removed", async () => {
    const { harness } = await skillInstall();
    const started = deferred<void>();
    const release = deferred<void>();
    const removed = deferred<void>();
    const { rm: removeDirectory } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const remove = vi.mocked(rm).mockImplementation(async (path, options) => {
      if (typeof path !== "string" || !path.startsWith(join(harness.workRoot, "folder-plan-"))) return removeDirectory(path, options);
      started.resolve();
      await release.promise;
      try {
        await removeDirectory(path, options);
      } finally {
        removed.resolve();
      }
    });
    let removingParent = false;
    const closing = Promise.resolve(harness.service.close()).then(async () => {
      removingParent = true;
      await cleanupTmpDir(harness.root);
    });
    try {
      await started.promise;
      await afterQueuedCallbacks();
      expect(removingParent).toBe(false);
    } finally {
      release.resolve();
      await removed.promise;
      try {
        await closing;
      } finally {
        remove.mockReset();
      }
    }
    expect(existsSync(harness.root)).toBe(false);
  });

  it("refuses preset install mutation after accepted relaunch without changing stored settings", async () => {
    const { settingsService, stored, refreshProvider } = await providerPresetSettings();
    const before = stored();
    expect(invoke()).toEqual({ ok: true });
    await expect(invokePresetInstall()).rejects.toThrow("Installed package changes are paused while Ave is restarting.");
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([]);
    expect(stored()).toBe(before);
    expect(refreshProvider).not.toHaveBeenCalled();
  });

  it("refuses preset remove mutation after accepted relaunch without changing stored settings", async () => {
    const { settingsService, stored, refreshProvider } = await providerPresetSettings();
    await settingsService.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const before = stored();
    const presets = settingsService.get("marketplace").installedProviderPresets;
    expect(presets).toHaveLength(1);
    expect(invoke()).toEqual({ ok: true });
    await expect(invokePresetRemove()).rejects.toThrow("Installed package changes are paused while Ave is restarting.");
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual(presets);
    expect(stored()).toBe(before);
    expect(refreshProvider).not.toHaveBeenCalled();
  });

  it("refuses relaunch while preset install mutation holds a settings save", async () => {
    const { settingsService, stored } = await providerPresetSettings();
    const before = stored();
    const hold = holdSettingsSave(settingsService);
    const pending = invokePresetInstall();
    try {
      await hold.started;
      expect({ busy: hasMarketplaceInstallInFlight(), relaunch: invoke() }).toEqual({
        busy: true, relaunch: { ok: false, error: "plugin-install-in-progress" },
      });
      expect(relaunchApp).not.toHaveBeenCalled();
      expect(stored()).toBe(before);
    } finally {
      hold.release();
      await pending;
    }
    expect(settingsService.get("marketplace").installedProviderPresets).toHaveLength(1);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
    expect(invoke()).toEqual({ ok: true });
  });

  it("refuses relaunch while preset remove mutation holds a settings save", async () => {
    const { settingsService, stored } = await providerPresetSettings();
    await settingsService.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const before = stored();
    const hold = holdSettingsSave(settingsService);
    const pending = invokePresetRemove();
    try {
      await hold.started;
      expect({ busy: hasMarketplaceInstallInFlight(), relaunch: invoke() }).toEqual({
        busy: true, relaunch: { ok: false, error: "plugin-install-in-progress" },
      });
      expect(relaunchApp).not.toHaveBeenCalled();
      expect(stored()).toBe(before);
    } finally {
      hold.release();
      await pending;
    }
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([]);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
    expect(invoke()).toEqual({ ok: true });
  });

  it("keeps relaunch busy through preset endpoint refresh after the save", async () => {
    const { settingsService, refreshSandboxNetworkConfig } = await providerPresetSettings();
    await settingsService.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await settingsService.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: PROVIDER_PRESET.providerId } });
    const started = deferred<void>();
    const held = deferred<void>();
    refreshSandboxNetworkConfig.mockImplementationOnce(async () => { started.resolve(); await held.promise; });
    const pending = invokePresetInstall({ ...PROVIDER_PRESET, baseUrl: "https://other.example.test/v1" });
    try {
      await started.promise;
      expect(settingsService.get("marketplace").installedProviderPresets[0]?.baseUrl).toBe("https://other.example.test/v1");
      expect(hasMarketplaceInstallInFlight()).toBe(true);
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
    } finally {
      held.resolve();
      await pending;
    }
    expect(hasMarketplaceInstallInFlight()).toBe(false);
    expect(invoke()).toEqual({ ok: true });
  });

  it("refuses skill removal after accepted relaunch without deactivating or changing the ledger", async () => {
    const { harness, store, deactivate, key } = await installedPackage();
    const before = store.list();
    expect(invoke()).toEqual({ ok: true });
    await expect(harness.service.uninstall(key)).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(deactivate).not.toHaveBeenCalled();
    expect(store.list()).toEqual(before);
  });

  it("refuses legacy language removal after accepted relaunch without deactivating or changing the ledger", async () => {
    const { harness, store, deactivate, key } = await installedPackage("language");
    const before = store.list();
    expect(invoke()).toEqual({ ok: true });
    await expect(harness.service.uninstall(key)).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(deactivate).not.toHaveBeenCalled();
    expect(store.list()).toEqual(before);
  });

  it("refuses catalog skill revocation after accepted relaunch", async () => {
    const { harness, store, deactivate } = await installedPackage();
    const before = store.list();
    revokeSkill(harness.root);
    expect(invoke()).toEqual({ ok: true });
    await harness.service.refresh("skills");
    expect(deactivate).not.toHaveBeenCalled();
    expect(store.list()).toEqual(before);
    expect(harness.service.takeRevocationNotice()?.revoked).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });

  async function heldContentRemoval(revoked: boolean, kind: "skill" | "language" = "skill") {
    const { harness, store, deactivate, key } = await installedPackage(kind);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    deactivate.mockImplementationOnce(async () => { entered(); await held; });
    if (revoked) revokeSkill(harness.root);
    const pending = revoked ? harness.service.refresh("skills") : harness.service.uninstall(key);
    await started;
    try {
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
      expect(store.list()).toHaveLength(1);
    } finally {
      release();
      await pending;
    }
    expect(store.list()).toEqual([]);
    expect(invoke()).toEqual({ ok: true });
  }

  it("refuses relaunch while a skill uninstall holds deactivation", async () => {
    await heldContentRemoval(false);
  });

  it("refuses relaunch while catalog skill revocation holds deactivation", async () => {
    await heldContentRemoval(true);
  });

  it("refuses relaunch while a legacy language uninstall holds deactivation", async () => {
    await heldContentRemoval(false, "language");
  });

  it("refuses a skill package without writing after relaunch is accepted", async () => {
    const { harness, planId, written } = await skillInstall();
    const install = vi.spyOn(harness.installers.content, "install").mockImplementation(async () => {
      writeFileSync(written, "installed");
      return { action: { action: "install" } };
    });
    expect(invoke()).toEqual({ ok: true });
    await expect(harness.service.executeInstall(planId)).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(written)).toBe(false);
  });

  it("refuses relaunch while a skill package install is held mid-flight", async () => {
    const { harness, planId, written } = await skillInstall();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(harness.installers.content, "install").mockImplementation(async () => {
      entered();
      await held;
      writeFileSync(written, "installed");
      return { action: { action: "install" } };
    });
    const pending = harness.service.executeInstall(planId);
    await started;
    try {
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
      expect(existsSync(written)).toBe(false);
    } finally {
      release();
      await pending;
    }
    expect(existsSync(written)).toBe(true);
    expect(invoke()).toEqual({ ok: true });
  });

  it("registers a skill package install before yielding to relaunch", async () => {
    const { harness, planId } = await skillInstall();
    const pending = harness.service.executeInstall(planId);
    try {
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
    } finally {
      await pending;
    }
    expect(invoke()).toEqual({ ok: true });
  });

  it("refuses an unbound MCP install without writing after relaunch is accepted", async () => {
    const { harness, planId, written } = await unboundMcpInstall();
    const install = vi.spyOn(harness.installers.mcp, "installUnbound").mockImplementation(async () => {
      writeFileSync(written, "installed");
      return { connectionWarning: null };
    });
    expect(invoke()).toEqual({ ok: true });
    await expect(harness.service.executeInstall(planId)).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(written)).toBe(false);
  });

  it("refuses relaunch while an unbound MCP install is held mid-flight", async () => {
    const { harness, planId, written } = await unboundMcpInstall();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(harness.installers.mcp, "installUnbound").mockImplementation(async () => {
      entered();
      await held;
      writeFileSync(written, "installed");
      return { connectionWarning: null };
    });
    const pending = harness.service.executeInstall(planId);
    await started;
    try {
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
      expect(existsSync(written)).toBe(false);
    } finally {
      release();
      await pending;
    }
    expect(existsSync(written)).toBe(true);
    expect(invoke()).toEqual({ ok: true });
  });

  it("refuses an unrelated local window with hand-written intent", () => {
    const event = hostFrameEvent();
    Object.assign(event.senderFrame!, { url: "file:///tmp/unrelated.html" });
    Object.assign(event.sender, { mainFrame: event.senderFrame });
    expect(invoke(event)).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(relaunchApp).not.toHaveBeenCalled();
  });

  it("refuses a subframe of the main window", () => {
    const event = { ...mainEvent, senderFrame: { url: mainEvent.senderFrame!.url } } as IpcMainInvokeEvent;
    expect(invoke(event)).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(relaunchApp).not.toHaveBeenCalled();
  });

  it("audits missing activation", () => {
    expect(invoke(mainEvent, {})).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(permissionEvents.events).toContainEqual({ event: "app_relaunch_refused", channel: CHANNELS.app.relaunch, reasonCode: "user-keyboard-required" });
  });

  it("closes plugin install entry before invoking the host", async () => {
    const install = vi.fn(async () => undefined);
    let pending!: Promise<unknown>;
    relaunchApp.mockImplementation(() => { pending = withPluginInstallLock("after-relaunch", install); });
    expect(invoke()).toEqual({ ok: true });
    await expect(pending).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(install).not.toHaveBeenCalled();
  });

  it("closes update install entry after accepting relaunch", () => {
    expect(invoke()).toEqual({ ok: true });
    expect(() => beginAppUpdateInstallRequest()).toThrow("relaunch-in-progress");
  });

  it("audits and refuses repeated IPC requests", () => {
    expect(invoke()).toEqual({ ok: true });
    expect(invoke()).toEqual({ ok: false, error: "relaunch-in-progress" });
    expect(relaunchApp).toHaveBeenCalledExactlyOnceWith();
    expect(permissionEvents.events).toContainEqual({ event: "app_relaunch_refused", channel: CHANNELS.app.relaunch, reasonCode: "relaunch-in-progress" });
  });

  it("reopens install entry after a failed relaunch", async () => {
    relaunchApp.mockImplementation(() => { throw new Error("relaunch-unsupported"); });
    expect(invoke()).toEqual({ ok: false, error: "relaunch-unsupported" });
    const install = vi.fn(async () => undefined);
    await withPluginInstallLock("after-failure", install);
    expect(install).toHaveBeenCalledExactlyOnceWith();
    expect(() => beginAppUpdateInstallRequest()).not.toThrow();
  });

  it("keeps installs closed when the host reports an already scheduled relaunch", async () => {
    relaunchApp.mockImplementation(() => { throw new Error("relaunch-in-progress"); });
    expect(invoke()).toEqual({ ok: false, error: "relaunch-in-progress" });
    const install = vi.fn(async () => undefined);
    await expect(withPluginInstallLock("scheduled", install)).rejects.toMatchObject({ code: "relaunch-in-progress" });
    expect(install).not.toHaveBeenCalled();
    expect(() => beginAppUpdateInstallRequest()).toThrow("relaunch-in-progress");
  });

  it("requires a user gesture and stays internal", () => {
    expect(CHANNEL_GESTURE[CHANNELS.app.relaunch]).toBe("required");
    expect(isPublicChannel(CHANNELS.app.relaunch)).toBe(false);
    expect(invoke(mainEvent, {})).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(relaunchApp).not.toHaveBeenCalled();
  });

  it("audits and refuses a plugin frame before considering consent", () => {
    expect(invoke(isolatedAppFrameEvent())).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(permissionEvents.events).toContainEqual({ event: "ipc_sender_refused", channel: CHANNELS.app.relaunch });
    expect(relaunchApp).not.toHaveBeenCalled();
  });

  it("refuses while an extension installation holds its lifecycle lock", async () => {
    await withPluginInstallLock("relaunch-fixture", async () => {
      expect(invoke()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(permissionEvents.events).toContainEqual({ event: "app_relaunch_refused", channel: CHANNELS.app.relaunch, reasonCode: "plugin-install-in-progress" });
      expect(relaunchApp).not.toHaveBeenCalled();
    });
    expect(invoke()).toEqual({ ok: true });
  });

  it("refuses while an app update installation is requested", () => {
    beginAppUpdateInstallRequest();
    expect(invoke()).toEqual({ ok: false, error: "update-install-in-progress" });
    expect(permissionEvents.events).toContainEqual({ event: "app_relaunch_refused", channel: CHANNELS.app.relaunch, reasonCode: "update-install-in-progress" });
    expect(relaunchApp).not.toHaveBeenCalled();
  });

  it("relaunches the host after authorized confirmation", () => {
    expect(invoke()).toEqual({ ok: true });
    expect(relaunchApp).toHaveBeenCalledExactlyOnceWith();
  });

  it("returns a typed unsupported result from a headless host", () => {
    relaunchApp.mockImplementation(() => { throw new Error("relaunch-unsupported"); });
    expect(invoke()).toEqual({ ok: false, error: "relaunch-unsupported" });
  });

  it("contains unexpected runtime failures in a typed result", () => {
    relaunchApp.mockImplementation(() => { throw new Error("private runtime detail"); });
    expect(invoke()).toEqual({ ok: false, error: "relaunch-failed" });
  });
});


it("reports immutable startup inputs after settings change and a renderer remount", async () => {
  bootSystem.hardwareAcceleration = false;
  bootSystem.corpCaCommonName = "Changed Root";
  bootSystem.localApiServer = false;
  const handler = handlers.get(CHANNELS.app.info);
  expect(handler).toBeDefined();
  const info = await handler?.(mainEvent);
  expect(info.startupSettings).toEqual({ hardwareAcceleration: true, corpCaEnabled: true, corpCaCommonName: "Test Root", corpCaDebugLog: false });
  // Switched off since, and still running.
  expect(info.bootLocalApi).toBe(true);
  const again = await handler?.(mainEvent);
  expect(again.startupSettings).toEqual(info.startupSettings);
});

it("retains the native crash destination from this launch after later settings writes", async () => {
  bootTelemetry.crashReportEndpoint = "https://reports.example/changed";
  const handler = handlers.get(CHANNELS.app.info);
  expect(handler).toBeDefined();
  if (handler === undefined) throw new Error("Expected the app information handler");
  const first = await handler(mainEvent);
  expect(first.bootCrashReportEndpoint).toBe("https://reports.example/boot");
  const remount = await handler(mainEvent);
  expect(remount.bootCrashReportEndpoint).toBe(first.bootCrashReportEndpoint);
});
