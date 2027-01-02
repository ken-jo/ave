import "./mutation-admission-mocks.js";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "./deferred.js";
import { PROVIDER_PRESET, registerSupplementalMutationAdmissionFixture, stagedMessaging, stagedProvider } from "./mutation-admission-fixture.js";
import { ipc, rendererEvents } from "./mutation-admission-mocks.js";
import { withSourceHostResources } from "./source-host-resources.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { SettingsService } from "../../data/settings-store.js";
import { createContentActivation, registerMarketplaceContentHandlers } from "../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../ipc/types.js";
import { committedDirectorySyncError } from "../../lib/atomic-file.js";
import * as authority from "../../main/storage/feature-namespace.js";
import { buildInstalledContentApiSurface } from "../../preload/installed-content-api-surface.js";
import * as authorityFiles from "../../shared/ave-home-authority.js";
import { MARKETPLACE_ELIGIBLE_LLM_VENDOR_IDS } from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { ensureInstalledContent, resetInstalledContentForTests, useInstalledContent } from "../../ui/renderer/installed-content.js";
import { contentInstallRecords } from "../../marketplace/app/ports.js";
import { revocationFeed } from "../../marketplace/app/revocations.js";
import { treeDigest } from "../../marketplace/resolve/plugin-ladder.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../marketplace/sources/policy.js";
import { retainedCommitsFrom } from "../../marketplace/sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../marketplace/sources/sync.js";
import { contentLedgerOrigins, updateRecoveryIdentities } from "../../marketplace/content/ledger.js";
import { InstalledContentService } from "../../marketplace/content/service.js";
import { ContentStore, type StagedContent } from "../../marketplace/content/store.js";
import { hasPublishedRepair, REPAIR_CASE_NAME, type RepairCase } from "./package-repair-cases.js";
import { repairTestEncryption } from "./package-repair-encryption.js";
import { seedableSettingsFile } from "./settings-file.js";

const STAGE_FAILURE = "Injected package authority refusal";
const REPAIR_CASE_TIMEOUT_MS = process.platform === "win32" ? 90_000 : 15_000;

function stagePackage(kind: "messaging" | "preset" | "vendor", version: string, commit: string): StagedContent {
  if (kind === "messaging") return stagedMessaging(version, commit);
  if (kind === "preset") return stagedProvider({ ...PROVIDER_PRESET, label: `Fixture ${version}` }, version, commit);
  const [providerId] = MARKETPLACE_ELIGIBLE_LLM_VENDOR_IDS;
  if (!providerId) throw new Error("Expected an eligible vendor");
  const vendor = { providerId };
  const base = stagedProvider({ ...PROVIDER_PRESET, providerId }, version, commit);
  const files = [{ path: "provider.json", data: Buffer.from(JSON.stringify(vendor)), executable: false }];
  return { ...base, content: { kind: "provider", vendor }, files, contentSha256: treeDigest(files) };
}

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

export function registerPackageRepairPublication(cases: readonly RepairCase[]): void {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();

  afterEach(() => {
    resetInstalledContentForTests();
    ipc.delete(CHANNELS.marketplaceContent.installed);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it.each(cases)(REPAIR_CASE_NAME, async ({ version, kind, operation, cut, outcome }) => {
    if (process.platform === "win32") await fixture.bootStore();
    else {
      vi.stubEnv("AVE_HOME", fixture.root);
      await fs.mkdir(join(fixture.root, "config"), { mode: 0o700 });
    }
    fixture.activation.activate.mockImplementation(async (_content, _entry, _prior, _adopt, _dir, _consents, select) => {
      await select?.();
      return { retired: new Promise<void>(() => {}) };
    });
    const prior = (await fixture.store.install(stagePackage(kind, "1.0.0", "a"))).entry;
    const old = stagePackage(kind, "1.1.0", "b");
    const candidate = (await fixture.store.install(old)).entry;
    const sibling = (await fixture.store.install(stagedMessaging("1.0.0", "e", "fixture-sibling"))).entry;
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const settingsPath = seedableSettingsFile();
    const key = `${prior.kind}:${prior.name}`;
    const journal = { installId: candidate.origin.installId, previous: prior };
    const staged = stagePackage(kind, "1.2.0", "c");
    if (old.content.kind !== "provider" && old.content.kind !== "messaging-connection") throw new Error("Expected settings content");
    const other = stagedMessaging("1.0.0", "e", "fixture-sibling").content;
    if (other.kind !== "messaging-connection") throw new Error("Expected sibling settings content");
    const declarations = {
      installedMessagingConnections: [other.connection, ...(old.content.kind === "messaging-connection" ? [old.content.connection] : [])],
      ...(old.content.kind === "provider" && ("preset" in old.content
        ? { installedProviderPresets: [old.content.preset] } : { installedProviderIds: [old.content.vendor.providerId] })),
    };
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, JSON.stringify({ marketplace: declarations }));
    const makeSettings = () => new SettingsService({ userDataPath: fixture.root, encryption: repairTestEncryption, sealLegacyMarketplace: true });
    const credential = kind === "preset" ? marketplaceProviderPresetSecretKey(prior.name) : undefined;
    if (credential) {
      const settings = makeSettings();
      await settings.patch({});
      await settings.setSecret(credential, "fixture-incumbent-key", { requireEncrypted: true });
      expect(await settings.getSecret(credential)).toBe("fixture-incumbent-key");
    }
    await authority.writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify({ version, packages: [candidate, sibling], pendingInstall: journal }));
    const preRepairSettings = readFileSync(settingsPath);
    const sources = join(fixture.root, "marketplaces");
    const source = join(sources, "fixture");
    const pinned = "9".repeat(40);
    const unrelatedSnapshot = join(source, "snapshots", `${"f".repeat(40)}.json`);
    await authority.writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: pinned }));
    for (const commit of [pinned, prior.origin.commit, candidate.origin.commit, sibling.origin.commit]) {
      await authority.writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${commit}.json`), "{}");
    }
    const open = async () => {
      const settings = makeSettings();
      const selections = () => settings.getSavedMarketplaceContentSelection();
      const store = await ContentStore.open({
        root: packages, settingsSelections: selections, sharedAuthority: settings,
        activation: createContentActivation({ settingsService: settings, getMainWindow: () => null } as IpcDeps),
      });
      return { settings, store, selections };
    };
    let refusePayload = cut === "payload-write";
    const bind = authorityFiles.bindAveHomeFiles;
    const payload = vi.spyOn(authorityFiles, "bindAveHomeFiles").mockImplementation((...args) => {
      const files = bind(...args);
      return { ...files, write: async (...writeArgs) => {
        if (refusePayload) {
          refusePayload = false;
          throw new Error(STAGE_FAILURE);
        }
        return files.write(...writeArgs);
      } };
    });
    const installed = await open();
    payload.mockRestore();
    function registerProjection() {
      const changed = vi.fn((channel: string, payload: unknown) => {
        for (const receive of rendererEvents.get(channel) ?? []) receive({}, payload);
      });
      const assetToken = `t${"a".repeat(32)}`;
      registerMarketplaceContentHandlers({
        settingsService: installed.settings,
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: changed } }),
        pluginBundleLifecycle: { listRoutineTemplates: () => [] },
      } as unknown as IpcDeps, assetToken, async () => ({
        store: installed.store, service: new InstalledContentService(installed.store, assetToken),
        reload: async () => {}, removeAgentPluginData: async () => {},
        componentApprovals: async () => ({ hooks: [], mcpServers: [] }), callsInFlight: () => false, mcpDiagnostics: () => [],
      }));
      const bridge = buildInstalledContentApiSurface();
      const rendererRecovery = () => {
        const { marketplaceRecoveryPackages, marketplaceRepairPackages } = useInstalledContent();
        return { recovery: marketplaceRecoveryPackages, repair: marketplaceRepairPackages };
      };
      const assertControls = async (held: boolean) => {
        const recovery = held ? [key] : undefined;
        const result = await bridge.installed();
        if (!result.ok) throw new Error("Installed-content IPC unavailable");
        expect(result.content.broken).toEqual([]);
        expect(result.content.marketplaceRecoveryPackages).toEqual(recovery);
        expect(result.content.marketplaceRepairPackages).toEqual(recovery);
        await vi.waitFor(() => expect(rendererRecovery()).toEqual({ recovery, repair: recovery }), { timeout: 5_000 });
      };
      return { bridge, changed, assertControls };
    }
    const projection = process.platform !== "win32" || ["selector-precondition", "protected-key-clear", "stage-directory-wait"].includes(cut) ? registerProjection() : undefined;
    const observe = async (view: Awaited<ReturnType<typeof open>>, state: "withheld-ambiguous" | "repairing" | "settled" | "removed") => {
      const held = state === "withheld-ambiguous" || state === "repairing";
      const visible = state === "settled";
      expect(view.store.lifecycle()).toContainEqual(expect.objectContaining(held ? {
        state, target: expect.objectContaining({ kind: prior.kind, name: prior.name, canRepair: true }),
      } : state === "settled" ? { state, generation: expect.objectContaining({ version: "1.2.0" }) } : { state }));
      expect(view.store.list().map(({ name }) => name).sort()).toEqual((visible ? [prior.name, sibling.name] : [sibling.name]).sort());
      const row = contentInstallRecords(view.store).find(({ name }) => name === prior.name);
      if (held) expect(row).toMatchObject({ held: true, repairAllowed: true, sourceId: null, originCommit: null });
      else expect(row?.version).toBe(visible ? "1.2.0" : undefined);
      for (const market of [view.settings.getSaved("marketplace"), view.settings.get("marketplace")]) {
        expect(market.installedMessagingConnections.some(({ connectionId }) => connectionId === sibling.name)).toBe(true);
        expect(market.installedMessagingConnections.some(({ connectionId }) => connectionId === prior.name)).toBe(visible && kind === "messaging");
        expect(market.installedProviderPresets.some(({ providerId }) => providerId === prior.name)).toBe(visible && kind === "preset");
        expect(market.installedProviderIds.some((id) => id === prior.name)).toBe(visible && kind === "vendor");
      }
      if (credential) expect(await view.settings.getSecret(credential)).toBeNull();
      const selected = await contentLedgerOrigins(ledgerPath, view.selections)();
      expect(selected.map(({ commit }) => commit).sort()).toEqual(visible ? ["c".repeat(40), "e".repeat(40)] : ["e".repeat(40)]);
      const feed = await revocationFeed(selected, async () => [
        { kind: prior.kind, name: prior.name, versions: "*", action: "uninstall", reason: "Fixture", at: "2026-01-01T00:00:00Z" },
      ]);
      expect(feed.rules).toHaveLength(visible ? 1 : 0);
      const retainedOrigins = contentLedgerOrigins(ledgerPath, view.selections, "retained");
      const retained = await retainedOrigins();
      expect(retained.map(({ commit }) => commit)).toEqual(expect.arrayContaining([prior.origin.commit, candidate.origin.commit, sibling.origin.commit]));
      const syncer = new SourceSyncer({ root: sources, retainedCommits: retainedCommitsFrom([retainedOrigins]) } as SourceSyncOptions);
      await fs.writeFile(unrelatedSnapshot, "{}");
      // biome-ignore lint/complexity/useLiteralKeys: Run pruning without fetching.
      await syncer["prune"]("fixture", pinned, null);
      expect(existsSync(unrelatedSnapshot)).toBe(false);
      for (const entry of [prior, candidate, sibling]) {
        expect(existsSync(view.store.packageDir(entry))).toBe(true);
        expect(existsSync(join(source, "snapshots", `${entry.origin.commit}.json`))).toBe(true);
      }
    };
    await observe(installed, "withheld-ambiguous");
    if (projection) {
      await ensureInstalledContent({ installedContent: projection.bridge });
      await projection.assertControls(true);
    }
    const apply = () => operation === "reinstall"
      ? installed.store.install(staged, { repair: true })
      : installed.store.uninstall(prior.kind, prior.name, EMPTY_MARKETPLACE_POLICY);
    const entered = deferred<void>();
    const resume = deferred<void>();
    const flushing = cut === "stage-directory-wait" || cut === "stage-directory-refusal";
    const commitsSelection = flushing || cut === "selector-directory-refusal" || cut === "protected-key-clear";
    let renamed = false;
    const write = authority.writeAuthorityFileAtomicAtPath;
    const writer = vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockImplementationOnce((path, body, selection) => {
      if (!selection) throw new Error("Expected a guarded ledger stage");
      return write(path, body, {
        ...selection,
        validate() {
          if (cut === "stage-admission") throw new Error(STAGE_FAILURE);
          selection.validate();
        },
        publish() {
          selection.publish();
          renamed = true;
        },
      });
    });
    const { open: actualOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const openFile = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const staging = typeof args[0] === "string" && args[0].startsWith(`${ledgerPath}.`) && args[0].endsWith(".tmp");
      if (staging && cut === "stage-open") throw new Error(STAGE_FAILURE);
      const handle = await actualOpen(...args);
      if (staging && cut === "stage-write") vi.spyOn(handle, "writeFile").mockRejectedValueOnce(new Error(STAGE_FAILURE));
      if (staging && cut === "stage-file-sync") vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error(STAGE_FAILURE));
      if (renamed && flushing && args[0] === packages && args[1] === "r") {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
          if (cut === "stage-directory-refusal") throw new Error(STAGE_FAILURE);
          await sync();
        });
      }
      return handle;
    });
    const replace = authorityFiles.replaceAveHomeAuthorityFileIf;
    const syncWriter = vi.spyOn(authorityFiles, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      return cut === "protected-key-add" && args[0] === recordPath ? false : replace(...args);
    });
    const replaceAsync = authorityFiles.replaceAveHomeAuthorityFileIfAsync;
    const selectorWriter = vi.spyOn(authorityFiles, "replaceAveHomeAuthorityFileIfAsync").mockImplementation(async (...args) => {
      if (cut === "selector-refusal" && args[0] === settingsPath) return false;
      if (cut === "selector-precondition" && args[0] === settingsPath) args[2] = () => false;
      const result = await replaceAsync(...args);
      if (result && cut === "selector-directory-refusal" && args[0] === settingsPath) throw committedDirectorySyncError(new Error(STAGE_FAILURE));
      return result;
    });
    const attempt = apply();
    try {
      if (flushing) {
        await Promise.race([entered.promise, attempt.then(() => { throw new Error("Repair bypassed the ledger directory flush"); })]);
        openFile.mockRestore();
        await observe(installed, "repairing");
        await observe(await open(), "repairing");
      } else if (commitsSelection) {
        await attempt;
      } else {
        await expect(attempt).rejects.toThrow(/Injected package authority refusal|Marketplace content recovery required|Settings changed during recovery/);
        const expected = hasPublishedRepair(cut) ? "repairing" : "withheld-ambiguous";
        await observe(installed, expected);
        const reopened = await open();
        await observe(reopened, expected);
        expect((await reopened.store.load()).loaded.map(({ entry }) => entry.name)).toEqual([sibling.name]);
        await expect(reopened.store.uninstall(prior.kind, prior.name, EMPTY_MARKETPLACE_POLICY, prior)).rejects.toThrow("selection changed");
      }
      if (flushing || !commitsSelection) await projection?.assertControls(true);
      expect(updateRecoveryIdentities(ledgerPath)?.has(key)).toBe(cut !== "protected-key-add");
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).pendingInstall).toEqual(journal);
    } finally {
      writer.mockRestore();
      openFile.mockRestore();
      syncWriter.mockRestore();
      selectorWriter.mockRestore();
      resume.resolve();
      if (flushing) await attempt;
    }
    if (outcome === "abandon") {
      const restarted = await open();
      expect(restarted.store.lifecycle()).toContainEqual(expect.objectContaining({
        state: "repairing", target: expect.objectContaining({ name: prior.name }),
      }));
      await restarted.store.sweep();
      const saved = JSON.parse(readFileSync(ledgerPath, "utf8"));
      expect(saved).not.toHaveProperty("settingsRepairs");
      expect(saved.pendingInstall).toEqual(journal);
      expect(updateRecoveryIdentities(ledgerPath)?.has(key)).toBe(true);
      const abandoned = await open();
      await observe(abandoned, "withheld-ambiguous");
      await abandoned.store.install(staged, { repair: true });
      await observe(await open(), "settled");
      return;
    }
    if (!commitsSelection) await apply();
    const committed = operation === "remove" ? "removed" : "settled";
    if (projection) {
      await vi.waitFor(() => expect(projection.changed).toHaveBeenCalledWith(CHANNELS.marketplaceContent.changed, undefined));
      await projection.assertControls(false);
    }
    await observe(installed, committed);
    await observe(await open(), committed);
    const committedSettings = readFileSync(settingsPath, "utf8");
    if (cut === "protected-key-clear") {
      const { packages, settingsRevisions } = JSON.parse(readFileSync(ledgerPath, "utf8"));
      await authority.writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify({ version, packages: packages.filter((entry: { name: string }) =>
        entry.name !== prior.name), settingsRevisions: [prior, candidate, ...settingsRevisions] }));
      const clear = vi.spyOn(authorityFiles, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) =>
        args[0] === recordPath ? false : replace(...args));
      try {
        await observe(await open(), committed);
        expect(clear).toHaveBeenCalledWith(recordPath, expect.any(String), expect.any(Function));
        expect(updateRecoveryIdentities(ledgerPath)?.has(key)).toBe(true);
      } finally {
        clear.mockRestore();
      }
      return;
    }
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, preRepairSettings);
    await observe(await open(), "repairing");

    const unrelated = JSON.parse(committedSettings);
    unrelated.marketplace.contentSelections[key] = "00000000-0000-4000-8000-000000000001";
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, JSON.stringify(unrelated));
    expect((await open()).store.lifecycle()).toContainEqual(expect.objectContaining({
      state: "withheld-ambiguous", target: expect.objectContaining({ kind: prior.kind, name: prior.name, canRepair: false }),
    }));

    await authority.writeAuthorityFileAtomicAtPath(settingsPath, committedSettings);
    const current = await open();
    await current.store.install(stagePackage(kind, "2.0.0", "d"));
    const reopened = await open();
    await reopened.store.sweep();
    const saved = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(saved).not.toHaveProperty("settingsRepairs");
    expect(saved).not.toHaveProperty("pendingInstall");
    expect((await open()).store.list()).toEqual(expect.arrayContaining([expect.objectContaining({ name: prior.name, version: "2.0.0" })]));
  }, REPAIR_CASE_TIMEOUT_MS);
}
