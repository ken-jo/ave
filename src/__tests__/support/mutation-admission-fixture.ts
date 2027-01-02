import { makeTreeWritableSync } from "./tmp-dir-teardown.js";
import { ipc } from "./mutation-admission-mocks.js";
import { wirePackageGenerations } from "./package-generations.js";
import { execFileSync } from "node:child_process";
import { useConfigurationOwner as registerConfigurationOwner } from "./configuration-owner.js";
import { mkdtemp, rm } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { setFixtureOwner } from "./fixture-owner.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../../shared/ave-home-trust.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { CHANNELS } from "../../contract/app-contract.js";
import { setAppRelaunchRequested } from "../../main/app-relaunch-state.js";
import * as storeModule from "../../marketplace/content/store.js";
import { SettingsService } from "../../data/settings-store.js";
import { loadInstalledContent, registerMarketplaceContentHandlers } from "../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../ipc/types.js";
import { buildInstalledContentApiSurface } from "../../preload/installed-content-api-surface.js";
import { treeDigest } from "../../marketplace/resolve/plugin-ladder.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import * as aveHome from "../../shared/ave-home.js";

export const PROVIDER_PRESET = {
  providerId: "fixture-router", label: "Fixture Router", baseUrl: "https://router.example.test/v1",
  defaultModel: "fixture", modelOptions: ["fixture"], requiresApiKey: true,
};

export function stagedProvider(preset = PROVIDER_PRESET, version = "1.0.0", commit = "a"): storeModule.StagedContent {
  const files = [{ path: "provider.json", data: Buffer.from(JSON.stringify(preset)), executable: false }];
  return {
    plan: { kind: "provider", name: preset.providerId, version, sourceId: "fixture", sourceOrigin: "custom",
      snapshotCommit: commit.repeat(40), packagePath: `providers/${preset.providerId}` } as storeModule.StagedContent["plan"],
    content: { kind: "provider", preset }, files, contentSha256: treeDigest(files), minAppVersion: null, hostProtocol: null,
  };
}

export function stagedMessaging(version = "1.0.0", commit = "a", connectionId = "fixture-chat"): storeModule.StagedContent {
  const connection = { connectionId, label: `Fixture ${version}`, summary: "Messaging fixture", pairing: "one-time-code" as const,
    credentials: [{ key: "token", label: "Token", secret: true }] };
  const files = [{ path: "connection.json", data: Buffer.from(JSON.stringify(connection)), executable: false }];
  return {
    plan: { kind: "messaging-connection", name: connectionId, version, sourceId: "fixture", sourceOrigin: "custom",
      snapshotCommit: commit.repeat(40), packagePath: "messaging/fixture-chat" } as storeModule.StagedContent["plan"],
    content: { kind: "messaging-connection", connection }, files, contentSha256: treeDigest(files), minAppVersion: null, hostProtocol: null,
  };
}

export function registerMutationAdmissionFixture() {
  registerConfigurationOwner();
  let root: string;
  let fixtureRoot: string;

  beforeEach(async () => {
    root = fixtureRoot = await mkdtemp(join(tmpdir(), "ave-mutation-admission-"));
    vi.clearAllMocks();
  });
  afterEach(async () => {
    setAppRelaunchRequested(false);
    if (root !== fixtureRoot) {
      _resetAveHomeTrustForTest();
      aveHome._resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
    }
    // A boot-only case can still be releasing its settings directory hold.
    makeTreeWritableSync(fixtureRoot);
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 8 });
  });

  function bootFixture(): void {
    setFixtureOwner(root);
    root = join(root, "home");
    vi.stubEnv("AVE_HOME", root);
    const privacy = aveHome.ensureAveHomePrivate(root);
    expect(privacy.enforcement, JSON.stringify(privacy)).toBe(process.platform === "win32" ? "win32-dacl" : "posix-mode");
    aveHome.requireAveHomeEffectSeal();
    aveHome.setAveHomePrivacyAtBoot(privacy);
    migrateAveHomeConfiguration(root);
    evaluateAveHomeTrustAtBoot(root);
  }

  return { get root() { return root; }, get fixtureRoot() { return fixtureRoot; }, bootFixture };
}

export async function reopenRecovery(options: ConstructorParameters<typeof SettingsService>[0], packageRoot: string, sealLegacyMarketplace = true) {
  return recoveryRuntime(new SettingsService({ ...options, sealLegacyMarketplace }), packageRoot);
}

export async function recoveryRuntime(
  settings: SettingsService, packageRoot: string, mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
) {
  const deps = { settingsService: settings, mcpManager,
    getMainWindow: () => null, pluginBundleLifecycle: wirePackageGenerations(mcpManager) } as unknown as IpcDeps;
  const token = `t${"a".repeat(32)}`;
  const load = registerMarketplaceContentHandlers(deps, token, () => loadInstalledContent(deps, token, packageRoot));
  try {
    const view = await buildInstalledContentApiSurface().installed();
    if (!view.ok) throw new Error("Installed content IPC failed");
    const runtime = await load();
    if (!runtime) throw new Error("Installed content failed to load");
    return { settings, content: runtime.store, view: view.content };
  } finally {
    ipc.delete(CHANNELS.marketplaceContent.installed);
  }
}

export async function retainProvider(packageRoot: string, name: string) {
  const evidence = join(packageRoot, "provider", name, "1.0.0", "provider.json");
  await fs.mkdir(join(evidence, ".."), { recursive: true });
  await fs.writeFile(evidence, "retained evidence");
}

export function members(type: { prototype: object }, instance: object): string[] {
  return [...Object.getOwnPropertyNames(type), ...Object.getOwnPropertyNames(type.prototype), ...Object.getOwnPropertyNames(instance)]
    .filter((name) => !["length", "name", "prototype", "constructor"].includes(name)).sort();
}


export const STORE_INTERNALS = ["options", "ledger", "serialize", "mutate", "removeWhenRetired", "seal", "assertClaimFree", "loadOne", "loadEntries", "loadOneWithWarnings", "prepareProjection", "settingsAdmission", "syncPayloadDirectories", "syncDirectory"];
export const LEDGER_INTERNALS = ["path", "entries", "write", "pendingReview", "reloadIfPending", "pendingInstall", "pendingCandidate", "assertNoPendingInstall", "assertSettingsSelectionCurrent", "selections", "settingsRevisions", "legacySettings", "missing", "version", "retainedEntries", "settingsRepairs", "admitJournalMutation", "retainForRollback", "readSnapshot", "resolve", "hasRecoveryHold", "refreshMissingInventory", "applyInventoryProof", "hasCurrentInventory", "lostInventory"];

export function registerSupplementalMutationAdmissionFixture({ openStoreBeforeBoot = true } = {}) {
  const fixture = registerMutationAdmissionFixture();
  let store: storeModule.ContentStore;
  const activation = { activate: vi.fn<storeModule.ContentActivation["activate"]>(async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
    await beforePublish?.();
    return { retired: Promise.resolve() };
  }),
    deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined) };
  const staged = () => storeModule.stageLocalAgentPlugin([
    { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "team-kit", version: "1.0.0", description: "Team tools" })) },
    { path: "skills/review/SKILL.md", data: Buffer.from("---\nname: review\ndescription: Review changes\n---\nReview changes.\n") },
  ]);

  async function openStore(): Promise<void> {
    store = await storeModule.ContentStore.open({ root: join(fixture.root, "packages"), activation });
  }

  if (openStoreBeforeBoot) beforeEach(openStore);

  async function bootStore(): Promise<void> {
    fixture.bootFixture();
    await openStore();
  }

  function restamp(): void {
    execFileSync(aveHome.win32SystemBinary("icacls"), [fixture.root, "/grant", "*S-1-1-0:W", "/q"], {
      windowsHide: true, stdio: "pipe",
    });
  }


  return {
    bootFixture: fixture.bootFixture,
    get root() { return fixture.root; },
    get fixtureRoot() { return fixture.fixtureRoot; },
    get store() { return store; },
    activation,
    staged,
    bootStore,
    restamp,
  };
}
