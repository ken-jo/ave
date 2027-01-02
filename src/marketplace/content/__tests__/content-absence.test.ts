import { makeTreeWritableSync } from "../../../__tests__/support/tmp-dir-teardown.js";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENCRYPTION, OAUTH_KEY, observeOAuth, stageAgent } from "../../../__tests__/support/content-evidence-fixture.js";
import { PROVIDER_PRESET, recoveryRuntime, registerSupplementalMutationAdmissionFixture, reopenRecovery, retainProvider, stagedMessaging, stagedProvider } from "../../../__tests__/support/mutation-admission-fixture.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { hasInstalledStateMutationInFlight } from "../../../main/installed-state-mutation.js";
import { parseContent } from "../kinds.js";
import { treeDigest } from "../../resolve/plugin-ladder.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { SettingsService, settingsFilePath } from "../../../data/settings-store.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { AppliedDefaults } from "../../boot-installs/applied.js";
import { DEFAULT_INSTALLS } from "../../boot-installs/default-installs.js";
import { writeAuthorityFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../sources/sync.js";
import type { ContentStore } from "../store.js";
import { contentInstallRecords } from "../../app/ports.js";
import { ContentLedger, contentInventoryEstablished, contentLedgerOrigins, HOST_PACKAGE_RECORDS, settingsRepairProof, updateRecoveryIdentities } from "../ledger.js";
import { emptyUpdateHistory, UPDATE_HISTORY_FILE, updateHistoryStore } from "../../updates/history.js";
import { SERVICE_MOVE_RECORD_FILES } from "../../service/client.js";
import { MarketplaceError } from "../../errors.js";
import { AveHomeConfigurationRefusedWriteError } from "../../../shared/ave-home.js";
import { resolveConfigurationFile } from "../../../shared/ave-home-configuration-access.js";

// A path listed here reads as pending review, as the home content trust manifest reports a changed file.
const pendingReview = vi.hoisted(() => new Set<string>());
vi.mock("../../../shared/ave-home-trust.js", async (original) => {
  const actual = await original<typeof import("../../../shared/ave-home-trust.js")>();
  const readAveHomeInputSync: typeof actual.readAveHomeInputSync = (path, options) => {
    const input = actual.readAveHomeInputSync(path, options);
    return pendingReview.has(path) && input.status === "trusted" ? { ...input, status: "untrusted", reason: "changed" } : input;
  };
  return { ...actual, readAveHomeInputSync };
});

describe("content inventory loss", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();

  it.skipIf(process.platform === "win32")("retains a retiring generation if the ledger disappears before cleanup", async () => {
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const retirement = deferred<void>();
      vi.spyOn(fixture.activation as import("../store.js").ContentActivation, "deactivate").mockResolvedValueOnce({ retired: retirement.promise });
      const { entry } = await fixture.store.install(fixture.staged());
      const file = join(fixture.store.packageDir(entry), "plugin.json");
      const bytes = await fs.readFile(file);
      await fixture.store.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY);
      await fs.unlink(join(fixture.root, "packages", "ledger.json"));
      retirement.resolve();
      await retirement.promise;
      await vi.waitFor(() => expect(hasInstalledStateMutationInFlight()).toBe(false));
      expect(await fs.readFile(file)).toEqual(bytes);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The scheduler writes its update history beside the sources, and boot defaults their record beside the ledger,
  // before a first content install seals the ledger.
  it.each([
    ["no host record", "marketplaces", null, "installed"],
    ["update history", "marketplaces", UPDATE_HISTORY_FILE, "installed"],
    ["service move record", "marketplaces", SERVICE_MOVE_RECORD_FILES.production, "installed"],
    ["staging move record", "marketplaces", SERVICE_MOVE_RECORD_FILES.staging, "installed"],
    ["stray file", "marketplaces", "notes.json", "withheld"],
    ...Object.values(HOST_PACKAGE_RECORDS).map((file) => [`packages ${file}`, "packages", file, "installed"] as const),
    ["packages stray file", "packages", "notes.json", "withheld"],
  ] as const)("installs into a legacy-sealed ledger beside %s", async (_label, directory, file, expected) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const root = join(fixture.root, "marketplaces");
      await fs.mkdir(root, { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(fixture.root, "packages", "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      if (file === UPDATE_HISTORY_FILE) await updateHistoryStore(join(root, file)).save(emptyUpdateHistory());
      else if (file) {
        const body = file === HOST_PACKAGE_RECORDS.recoveryIdentities ? JSON.stringify({ version: 1, keys: [] }) : "{}";
        await writeAuthorityFileAtomicAtPath(join(fixture.root, directory, file), body);
      }
      const outcome = await fixture.store.install(fixture.staged()).then(() => "installed", (error: unknown) => {
        if (!(error instanceof MarketplaceError)) throw error;
        return `${error.code}: ${error.message}`;
      });
      expect(outcome).toBe(expected === "installed" ? "installed" : "PACKAGE_ID_CONFLICT: Content recovery requires an admitted repair");
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });

  // Extensions leave such a snapshot behind, so beside a missing or readable empty ledger it proves no lost content.
  it.each([
    ["an empty ledger", "installed"],
    ["no ledger", "installed"],
    ["a ledger waiting for review", "withheld"],
    ["an empty ledger and a payload without an entry", "withheld"],
  ] as const)("installs content beside an old source snapshot and %s", async (ledgerState, expected) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    const packages = join(fixture.root, "packages");
    const ledger = join(packages, "ledger.json");
    const source = join(fixture.root, "marketplaces", "fixture-source");
    const old = join(source, "snapshots", `${"a".repeat(40)}.json`);
    const current = "c".repeat(40);
    try {
      if (ledgerState !== "no ledger") await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      if (ledgerState === "an empty ledger and a payload without an entry") await retainProvider(packages, "fixture-router");
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: current }));
      await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${current}.json`), "{}");
      await writeAuthorityFileAtomicAtPath(old, "{}");
      if (ledgerState === "a ledger waiting for review") pendingReview.add(ledger);
      const outcome = await fixture.store.install(fixture.staged()).then(() => "installed", (error: unknown) => {
        if (!(error instanceof MarketplaceError) && !(error instanceof AveHomeConfigurationRefusedWriteError)) throw error;
        return "withheld";
      });
      expect(outcome).toBe(expected);
      expect(existsSync(old)).toBe(true);
    } finally {
      pendingReview.clear();
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });

  it.each([
    [`ledger.json.${"0f".repeat(16)}.tmp`, "complete"],
    [".state.json.4242.0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f.tmp", "complete"],
    [".DS_Store", "complete"],
    ["desktop.ini", "complete"],
    ["Thumbs.db", "complete"],
    ["notes.tmp", "held"],
    ["ledger.json.bak", "held"],
  ])("reads the inventory beside a stray %s as %s", async (name, expected) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const packages = join(fixture.root, "packages");
      const source = join(fixture.root, "marketplaces", "fixture-source");
      const ledger = join(packages, "ledger.json");
      await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: null }));
      for (const dir of [packages, join(fixture.root, "marketplaces"), source, join(source, "snapshots")]) {
        const stray = join(dir, name);
        await fs.writeFile(stray, "");
        expect(contentInventoryEstablished(ledger)).toBe(expected === "complete");
        await fs.rm(stray);
        expect(contentInventoryEstablished(ledger)).toBe(true);
        await fs.mkdir(stray);
        expect(contentInventoryEstablished(ledger)).toBe(false);
        await fs.rmdir(stray);
      }
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });

  const withHome = async (body: () => Promise<void>) => {
    if (process.platform === "win32") await fixture.bootStore();
    else {
      vi.stubEnv("AVE_HOME", fixture.root);
      await fs.mkdir(join(fixture.root, "config"), { recursive: true, mode: 0o700 });
    }
    try {
      await body();
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  };

  const oldSnapshot = async () => {
    const source = join(fixture.root, "marketplaces", "fixture-source");
    await fs.mkdir(join(source, "snapshots"), { recursive: true });
    await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: "c".repeat(40) }));
    for (const commit of ["c", "a"]) await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${commit.repeat(40)}.json`), "{}");
  };

  it.each(["missing", "synthesized", "established"])("isolates one damaged source with a %s ledger", (state) => withHome(async () => {
    const ledger = join(fixture.root, "packages", "ledger.json");
    if (state !== "missing") {
      await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({
        version: 1, packages: [], ...(state === "synthesized" ? { legacySettings: {} } : {}),
      }));
    }
    const damaged = join(fixture.root, "marketplaces", "fixture-source", "state.json");
    await writeAuthorityFileAtomicAtPath(damaged, "{");
    const withheld = stageAgent("1.0.0", "a".repeat(40));
    await expect(fixture.store.install(withheld)).rejects.toMatchObject({ code: "SOURCE_LOCAL_DATA_DAMAGED" });
    const healthy = stageAgent("1.0.0", "b".repeat(40));
    healthy.plan.sourceId = "healthy";
    const { entry } = await fixture.store.install(healthy);
    expect(entry.origin.sourceId).toBe("healthy");
    expect(fixture.store.hasRecoveryHold()).toBe(false);
    expect(fixture.store.hasCurrentInventory()).toBe(false);
    await expect(fixture.store.install(withheld, { switchSource: true })).rejects.toMatchObject({ code: "SOURCE_LOCAL_DATA_DAMAGED" });
    expect(await fs.readFile(damaged, "utf8")).toBe("{");
  }));

  describe("settings startup without a ledger", () => {
    const options = () => ({ userDataPath: fixture.root, encryption: unavailableSecretEncryption, sealLegacyMarketplace: true });
    const packages = () => join(fixture.root, "packages");
    const backups = async () => (await fs.readdir(fixture.root)).filter((name) => name.startsWith("ave-settings.json.") && name.endsWith(".bak"));
    const persistedMarker = () => JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8")).marketplaceContentRecoveryRequired;
    const skippedDefault = async () => (await AppliedDefaults.open(join(packages(), HOST_PACKAGE_RECORDS.defaultInstalls)))
      .record(DEFAULT_INSTALLS[0], "skipped", new Date(), "source ave is neither official nor managed");
    const writeSettings = async (document: Record<string, unknown>) => {
      await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), JSON.stringify({
        appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
        features: { onboardingCompleted: true, pluginWorkerConfinement: false }, ...document,
      }));
    };

    it.each([true, { "provider:held": null }])("settles only a bare marker beside a withheld source (%j)", (marker) => withHome(async () => {
      const damaged = join(fixture.root, "marketplaces", "fixture-source", "extra.txt");
      await writeAuthorityFileAtomicAtPath(damaged, "kept");
      await writeSettings({ marketplaceContentRecoveryRequired: marker });
      const settings = new SettingsService(options());
      if (marker === true) {
        expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
        await expect.poll(persistedMarker).toBeUndefined();
        expect(new SettingsService(options()).getSavedMarketplaceContentSelection().status).toBe("verified");
      } else {
        expect(persistedMarker()).toEqual(marker);
        const selected = settings.getSavedMarketplaceContentSelection();
        expect(selected.status !== "missing" && selected.repair?.has("provider:held")).toBe(true);
      }
      expect(await fs.readFile(damaged, "utf8")).toBe("kept");
    }));

    it("keeps marketplace selection verified beside a skipped default-installs record", () => withHome(async () => {
      await writeSettings({});
      await skippedDefault();
      expect(existsSync(join(packages(), "ledger.json"))).toBe(false);
      const settings = new SettingsService(options());
      await settings.patch({ features: { onboardingCompleted: false } });
      expect(await backups()).toEqual([]);
      expect(persistedMarker()).toBeUndefined();
      expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(() => settings.assertMarketplaceContentSelectionChange("provider", "fixture-router")).not.toThrow();
    }));

    // A source update keeps the previous pin's snapshot on purpose (SourceSyncer.prune), so the syncer's own record of it is not
    // lost-inventory evidence.
    it("keeps marketplace selection verified beside the previous pin a source update kept", () => withHome(async () => {
      await writeSettings({});
      await skippedDefault();
      const source = join(fixture.root, "marketplaces", "fixture-source");
      const current = "c".repeat(40);
      const previous = "a".repeat(40);
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: current, previousPin: previous }));
      await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${current}.json`), "{}");
      await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${previous}.json`), "{}");
      const settings = new SettingsService(options());
      expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
      await settings.patch({ features: { onboardingCompleted: false } });
      expect(await backups()).toEqual([]);
      expect(persistedMarker()).toBeUndefined();
    }));

    // 0.17.1 held such a home, and saving a setting there stored the recovery marker.
    it.each([
      ["no marker", "verified"],
      ["a stored marker", "verified"],
      ["a stored marker and a payload without an entry", "unavailable"],
    ])("reads the selection and prunes beside an empty ledger, an old snapshot and %s", (evidence, status) => withHome(async () => {
      await writeSettings(evidence === "no marker" ? {} : { marketplaceContentRecoveryRequired: true });
      if (status === "unavailable") await retainProvider(packages(), "fixture-router");
      await writeAuthorityFileAtomicAtPath(join(packages(), "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      const source = join(fixture.root, "marketplaces", "fixture-source");
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: "c".repeat(40) }));
      for (const commit of ["c", "a"]) await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${commit.repeat(40)}.json`), "{}");
      const settings = new SettingsService(options());
      expect(settings.getSavedMarketplaceContentSelection().status).toBe(status);
      const read = contentLedgerOrigins(join(packages(), "ledger.json"), () => settings.getSavedMarketplaceContentSelection(), "retained", settings);
      const sync = new SourceSyncer({ root: join(fixture.root, "marketplaces"), retainedCommits: retainedCommitsFrom([read]) } as SourceSyncOptions);
      // biome-ignore lint/complexity/useLiteralKeys: Invoke the actual pruning phase without a remote or folder fetch.
      const prune = await sync["prune"]("fixture-source", "c".repeat(40), null).then(() => "pruned", () => "withheld");
      expect(prune).toBe(status === "verified" ? "pruned" : "withheld");
      expect(existsSync(join(source, "snapshots", `${"a".repeat(40)}.json`))).toBe(status !== "verified");
      await settings.patch({ features: { onboardingCompleted: false } });
      if (status === "unavailable") return expect(persistedMarker()).toEqual({ "provider:fixture-router": null });
      expect(persistedMarker()).toBeUndefined();
      const { content } = await reopenRecovery(options(), packages());
      expect(content.hasRecoveryHold()).toBe(false);
    }));

    describe("installs into a home with an old snapshot", () => {
      const instruction = (kind: "skill" | "agent", version: string) => {
        const name = `fixture-${kind}`;
        const text = `---\nname: ${name}\ndescription: Fixture\n---\nVersion ${version}.\n`;
        const files = [{ path: kind === "skill" ? "SKILL.md" : "AGENTS.md", data: Buffer.from(text), executable: false }];
        const staged = stagedProvider(PROVIDER_PRESET, version, "c");
        return { ...staged, plan: { ...staged.plan, kind, name, packagePath: `${kind}s/${name}` }, files, contentSha256: treeDigest(files),
          content: parseContent(kind, files, { name, version, payload: null, sourceOrigin: "custom" }) } as ReturnType<typeof stagedProvider>;
      };
      const STAGED = {
        provider: (version: string) => stagedProvider(PROVIDER_PRESET, version, "c"),
        "built-in vendor": (version: string) => {
          const files = [{ path: "provider.json", data: Buffer.from(JSON.stringify({ providerId: "groq" })), executable: false }];
          const staged = stagedProvider(PROVIDER_PRESET, version, "c");
          return { ...staged, plan: { ...staged.plan, name: "groq", packagePath: "providers/groq" }, files, contentSha256: treeDigest(files),
            content: { kind: "provider", vendor: { providerId: "groq" } } } as ReturnType<typeof stagedProvider>;
        },
        "messaging connection": (version: string) => stagedMessaging(version, "c"),
        skill: (version: string) => instruction("skill", version),
        agent: (version: string) => instruction("agent", version),
        "Agent Plugin": (version: string) => stageAgent(version, "c".repeat(40)),
      };
      const other = () => stagedProvider({ ...PROVIDER_PRESET, providerId: "other-router" }, "1.0.0", "c");

      it.each((Object.keys(STAGED) as (keyof typeof STAGED)[]).flatMap((kind) => (["no ledger", "an empty ledger", "a preset only in the settings"] as const)
        .map((home) => [kind, home] as const)))("installs, updates and removes a %s beside %s, with every next start free", (kind, home) => withHome(async () => {
        const kept = { ...PROVIDER_PRESET, providerId: "kept-router" };
        const legacy = home === "a preset only in the settings";
        await writeSettings(legacy ? { marketplace: { installedProviderPresets: [kept] } } : {});
        if (home === "an empty ledger") await writeAuthorityFileAtomicAtPath(join(packages(), "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
        await oldSnapshot();
        const first = STAGED[kind]("1.0.0");
        const key = `${first.plan.kind}:${first.plan.name}`;
        const free = async (step: string, expected: string[]) => {
          const next = await reopenRecovery(options(), packages());
          expect(next.view.marketplaceRecoveryPackages, step).toBeUndefined();
          expect(next.content.list().map((entry) => `${entry.kind}:${entry.name}@${entry.version}`).sort(), step).toEqual([...expected].sort());
          expect(next.settings.getSavedMarketplaceContentSelection().status, step).toBe("verified");
          const saved = JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8"));
          expect(saved.marketplaceContentRecoveryRequired, step).toBeUndefined();
          const presets = (saved.marketplace?.installedProviderPresets ?? []).map((preset: { providerId: string }) => preset.providerId);
          expect(presets.includes("kept-router"), step).toBe(legacy);
          expect(presets.includes("other-router"), step).toBe(expected.includes("provider:other-router@1.0.0"));
          expect(updateRecoveryIdentities(join(packages(), "ledger.json")), step).toEqual(new Set());
          return next;
        };
        let current = await free("the first start", []);
        await current.content.install(first, {});
        await current.settings.patch({ chat: { autoCompact: false } });
        current = await free("the install", [`${key}@1.0.0`]);
        await current.content.install(other(), {});
        current = await free("the second install", [`${key}@1.0.0`, "provider:other-router@1.0.0"]);
        await current.content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
        current = await free("the first removal", [`${key}@1.0.0`]);
        await current.content.install(STAGED[kind]("2.0.0"), {});
        current = await free("the update", [`${key}@2.0.0`]);
        await current.content.uninstall(first.plan.kind as "provider", first.plan.name, EMPTY_MARKETPLACE_POLICY);
        await current.settings.patch({ chat: { autoCompact: true } });
        current = await free("the last removal", []);
        await current.content.install(STAGED[kind]("1.0.0"), {});
        await free("the install after it", [`${key}@1.0.0`]);
      }));

      it("stays free after an install that was refused before its selection", () => withHome(async () => {
        await writeSettings({});
        await oldSnapshot();
        const { content } = await reopenRecovery(options(), packages());
        await expect(content.install(other(), { validateCandidate: async () => { throw new Error("refused"); } })).rejects.toThrow("refused");
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
        await next.content.install(other(), {});
        expect((await reopenRecovery(options(), packages())).view.marketplaceRecoveryPackages).toBeUndefined();
      }));

      // Only Windows records the publication, and only that record makes a ledger without packages an established one.
      it.each([["Windows", "rename"], ["macOS and Linux", undefined]] as const)("names the provider in a revision-only ledger an older version wrote on %s, until it is removed", (_platform, selectionPublication) => withHome(async () => {
        await writeSettings({});
        await oldSnapshot();
        const { content } = await reopenRecovery(options(), packages());
        let row: unknown;
        await expect(content.install(other(), { validateCandidate: async () => {
          row = JSON.parse(readFileSync(join(packages(), "ledger.json"), "utf8")).settingsRevisions[0];
          throw new Error("refused");
        } })).rejects.toThrow("refused");
        // An older version kept the row of a refused install, and nothing tells it from the row of an accepted one.
        const path = join(packages(), "ledger.json");
        const { selectionPublication: _written, ...ledger } = JSON.parse(readFileSync(path, "utf8"));
        expect(ledger).toMatchObject({ packages: [], legacySettings: {} });
        expect(ledger.settingsRevisions ?? []).toEqual([]);
        await writeAuthorityFileAtomicAtPath(path, JSON.stringify({ ...ledger, version: selectionPublication ? 3 : 1, selectionPublication, settingsRevisions: [row] }));
        for (let count = 0; count < 3; count++) {
          const { settings, content, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
          expect(view.marketplaceRepairPackages).toEqual(["provider:other-router"]);
          expect(content.hasRecoveryHold()).toBe(false);
          await settings.patch({ chat: { autoCompact: count === 0 } });
        }
        await (await reopenRecovery(options(), packages())).content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
        expect((await reopenRecovery(options(), packages())).view.marketplaceRecoveryPackages).toBeUndefined();
      }));

      it("stays free after the last provider was removed", () => withHome(async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await oldSnapshot();
        await (await reopenRecovery(options(), packages())).content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
        expect(next.content.list()).toEqual([]);
        await next.content.install(other(), {});
        expect((await reopenRecovery(options(), packages())).content.list().map((entry) => entry.name)).toEqual(["other-router"]);
      }));

      it("names a provider after an older settings file was put back, and installs it again", () => withHome(async () => {
        await writeSettings({});
        const older = readFileSync(settingsFilePath(fixture.root), "utf8");
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await oldSnapshot();
        await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), older);
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
        expect(next.view.marketplaceRepairPackages).toEqual(["provider:other-router"]);
        expect(next.content.list()).toEqual([]);
        await next.content.install(other(), { repair: true });
        const last = await reopenRecovery(options(), packages());
        expect(last.view.marketplaceRecoveryPackages).toBeUndefined();
        expect(last.content.list().map((entry) => entry.name)).toEqual(["other-router"]);
      }));

      // One guarded write replaces packages and revisions together, so only an edit by hand empties one of them; the settings are
      // another file, and an older one can be put back by hand.
      it.each([
        ["only an old snapshot is left", false],
        ["a payload is left that no revision explains", true],
      ] as const)("names what a ledger that lost its packages still lists, and holds nothing else, when %s", (_left, payload) => withHome(async () => {
        await writeSettings({});
        const { content } = await reopenRecovery(options(), packages());
        await content.install(other(), {});
        await content.install(instruction("skill", "1.0.0"), {});
        const path = join(packages(), "ledger.json");
        const { selectionPublication: _written, ...ledger } = JSON.parse(readFileSync(path, "utf8"));
        expect(ledger).toMatchObject({ packages: [{ name: "fixture-skill" }], settingsRevisions: [{ name: "other-router" }] });
        await writeAuthorityFileAtomicAtPath(path, JSON.stringify({ ...ledger, version: 1, packages: [] }));
        await writeSettings({});
        await oldSnapshot();
        makeTreeWritableSync(packages());
        if (!payload) await fs.rm(join(packages(), "skill"), { recursive: true });
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toEqual(["provider:other-router", ...(payload ? ["skill:fixture-skill"] : [])]);
        expect(next.content.hasRecoveryHold()).toBe(false);
      }));

      /** Two installed packages whose ledger entries are gone, as the removal of the last package leaves them when Ave stops in between. */
      const leaveFiles = async () => {
        await writeSettings({});
        const { content } = await reopenRecovery(options(), packages());
        await content.install(instruction("skill", "1.0.0"), {});
        await content.install(instruction("agent", "1.0.0"), {});
        await writeAuthorityFileAtomicAtPath(join(packages(), "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
        return join(packages(), "skill", "fixture-skill", ".installs");
      };
      const both = ["skill:fixture-skill", "agent:fixture-agent"];

      it("names files the ledger does not explain, runs nothing of them and holds nothing else, also after another install", () => withHome(async () => {
        await leaveFiles();
        const starts = async (kinds: string[]) => {
          for (let count = 0; count < 3; count++) {
            const { settings, content, view } = await reopenRecovery(options(), packages());
            expect(view.marketplaceRecoveryPackages).toEqual(both);
            expect(view.marketplaceRepairPackages).toEqual(both);
            expect(view.marketplaceInventoryHeld).toBeUndefined();
            expect(content.hasRecoveryHold()).toBe(false);
            expect(content.list().map((entry) => entry.kind)).toEqual(kinds);
            const { loaded, broken } = await content.load();
            expect([...loaded, ...broken].map(({ entry }) => entry.kind)).toEqual(kinds);
            await saveTimes(settings, 2);
          }
        };
        await starts([]);
        await (await reopenRecovery(options(), packages())).content.install(stagedProvider(), {});
        await starts(["provider"]);
      }));

      it.each([["identical", "1.0.0", 1], ["different", "2.0.0", 2]] as const)("installs over %s leftover files and keeps naming the other package", (_files, version, left) => withHome(async () => {
        const installs = await leaveFiles();
        const { content } = await reopenRecovery(options(), packages());
        await content.install(instruction("skill", version), { repair: true });
        expect(await fs.readdir(installs)).toHaveLength(left);
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toEqual(["agent:fixture-agent"]);
        expect(next.content.list().map((entry) => [entry.name, entry.version])).toEqual([["fixture-skill", version]]);
      }));

      // 0.17.2 reads these fields and either publication mode, and refuses a ledger with a field it does not know.
      it("writes on a version 2 ledger of 0.17.2 in a form 0.17.2 reads", () => withHome(async () => {
        await writeSettings({});
        const ledger = join(packages(), "ledger.json");
        const read = () => JSON.parse(readFileSync(ledger, "utf8"));
        const first = await reopenRecovery(options(), packages());
        await first.content.install(stagedProvider(), {});
        await first.content.install(fixture.staged(), {});
        const { selectionPublication: _publication, ...older } = read();
        await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ ...older, version: 2 }));

        const { content } = await reopenRecovery(options(), packages());
        await content.install(STAGED.skill("1.0.0"), {});
        const written = read();
        expect(written).toEqual({ ...older, version: 3, selectionPublication: expect.stringMatching(/^(?:write-through|rename)$/u), packages: [...older.packages, expect.objectContaining({ kind: "skill", name: "fixture-skill" })] });
        expect(Object.keys(written).sort()).toEqual(["legacySettings", "packages", "selectionPublication", "settingsRevisions", "version"]);
        const skill = written.packages.at(-1);
        expect(Object.keys(skill).sort()).toEqual(["kind", "name", "origin", "version"]);
        expect(Object.keys(skill.origin).sort()).toEqual(["commit", "consent", "contentSha256", "installId", "installedAt", "packagePath", "payloadDir", "sourceId", "sourceOrigin", "version"]);
      }));

      it.each(["skill", "provider"] as const)("leaves no name after the only %s is removed", (kind) => withHome(async () => {
        await writeSettings({});
        const staged = STAGED[kind]("1.0.0");
        const { content } = await reopenRecovery(options(), packages());
        await content.install(staged, {});
        await content.uninstall(kind, staged.plan.name, EMPTY_MARKETPLACE_POLICY);
        for (let count = 0; count < 2; count++) {
          const next = await reopenRecovery(options(), packages());
          expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
          expect(next.content.hasRecoveryHold()).toBe(false);
          // The files of a removed provider stay on disk.
          if (kind === "skill") expect(existsSync(join(packages(), "skill", staged.plan.name))).toBe(false);
          await next.settings.patch({ chat: { autoCompact: count === 0 } });
        }
      }));

      it("removes leftover files on the removal alone, and only those of that package", () => withHome(async () => {
        await leaveFiles();
        const { content } = await reopenRecovery(options(), packages());
        expect(await content.uninstall("skill", "fixture-skill", EMPTY_MARKETPLACE_POLICY)).toMatchObject({ kind: "skill", name: "fixture-skill" });
        expect(existsSync(join(packages(), "skill", "fixture-skill"))).toBe(false);
        expect(existsSync(join(packages(), "agent", "fixture-agent"))).toBe(true);
        expect(content.lifecycle().map((state) => state.state === "withheld-ambiguous" && state.target.name)).toEqual(["fixture-agent"]);
        await content.uninstall("agent", "fixture-agent", EMPTY_MARKETPLACE_POLICY);
        const { view } = await reopenRecovery(options(), packages());
        expect(view.marketplaceRecoveryPackages).toBeUndefined();
      }));

      it("does not name a package it has just removed while its files wait for their last user", () => withHome(async () => {
        await writeSettings({});
        const { content } = await reopenRecovery(options(), packages());
        await content.install(other(), {});
        await content.install(instruction("skill", "1.0.0"), {});
        await content.uninstall("skill", "fixture-skill", EMPTY_MARKETPLACE_POLICY);
        expect(content.lifecycle().some((state) => state.state === "withheld-ambiguous")).toBe(false);
      }));

      it.each(["a file beside the versions", "an Agent Plugin"])("still holds an empty ledger beside %s", (left) => withHome(async () => {
        await leaveFiles();
        if (left === "an Agent Plugin") await fs.mkdir(join(packages(), "agent-plugin", "notes", "1.0.0"), { recursive: true });
        else await writeAuthorityFileAtomicAtPath(join(packages(), "skill", "fixture-skill", "notes.json"), "{}");
        const { content, view } = await reopenRecovery(options(), packages());
        expect(view.marketplaceInventoryHeld).toBe(true);
        expect(view.marketplaceRepairPackages).toBeUndefined();
        await expect(content.install(other(), {})).rejects.toThrow();
      }));

      describe("files whose ledger is missing", () => {
        const ledger = () => join(packages(), "ledger.json");
        const removable = (content: ContentStore) => contentInstallRecords(content).filter((item) => item.removeAllowed).map((item) => `${item.kind}:${item.name}`).sort();
        const removeByName = (content: ContentStore, key: string) => content.uninstall(...key.split(":") as ["skill", string], EMPTY_MARKETPLACE_POLICY);
        const installThenLoseLedger = async (kinds: (keyof typeof STAGED)[], home = options(), whileInstalled?: (settings: SettingsService) => Promise<void>) => {
          await writeSettings({});
          const { content, settings } = await reopenRecovery(home, packages());
          for (const kind of kinds) await content.install(STAGED[kind]("1.0.0"), {});
          await whileInstalled?.(settings);
          await fs.rm(ledger());
        };

        it.each([
          ["provider:fixture-router", "skill:fixture-skill"],
          ["skill:fixture-skill", "provider:fixture-router"],
        ])("lets the person remove %s, then %s, and install again in the same run", (...order) => withHome(async () => {
          const home = { ...options(), encryption: ENCRYPTION };
          await installThenLoseLedger(["provider", "skill"], home, async (installed) => {
            await installed.setSecret(marketplaceProviderPresetSecretKey("fixture-router"), "made-up-key");
            await installed.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: "fixture-router" } });
            expect(await installed.hasStoredSecret(marketplaceProviderPresetSecretKey("fixture-router"))).toBe(true);
          });
          const keys = () => JSON.parse(readFileSync(resolveConfigurationFile(join(fixture.root, "ave-secrets.json")), "utf8"));
          const storedKeys = keys();
          expect(JSON.stringify(storedKeys)).toContain("fixture-router");
          const { settings, content } = await reopenRecovery(home, packages());
          expect(removable(content)).toEqual(["provider:fixture-router", "skill:fixture-skill"]);
          await expect(content.install(other(), {})).rejects.toThrow("recovery");

          await removeByName(content, order[0]);
          expect(existsSync(join(packages(), ...order[0].split(":")))).toBe(false);
          expect(removable(content)).toEqual([order[1]]);
          await expect(content.install(other(), {})).rejects.toThrow("recovery");
          await removeByName(content, order[1]);
          expect(existsSync(join(packages(), ...order[1].split(":")))).toBe(false);
          expect(removable(content)).toEqual([]);
          if (order[0].startsWith("provider")) {
            const { view } = await recoveryRuntime(settings, packages());
            expect(view.marketplaceRepairPackages).toEqual(["provider:fixture-router"]);
            expect(view.marketplaceRestartNeeded).toBeUndefined();
            await removeByName(content, order[0]);
          }

          // The provider stays selected for chats; without its preset and a key it has no row in the model settings.
          expect(settings.get("llm").marketplaceProviderPresetId).toBe("fixture-router");
          expect(await settings.hasStoredSecret(marketplaceProviderPresetSecretKey("fixture-router"))).toBe(false);
          expect(content.hasRecoveryHold()).toBe(false);
          await content.install(other(), {});
          expect(settings.get("marketplace").installedProviderPresets.map(({ providerId }) => providerId)).toEqual(["other-router"]);
          expect(keys()).toEqual(storedKeys);
          const next = await reopenRecovery(home, packages());
          expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
          expect(next.content.list().map((entry) => entry.name)).toEqual(["other-router"]);
          expect(keys()).toEqual(storedKeys);
        }));

        it("asks for a restart once the last files are gone and only this run still pauses", () => withHome(async () => {
          await installThenLoseLedger(["skill", "agent"]);
          const { settings, content } = await reopenRecovery(options(), packages());
          await settings.patch({ chat: { autoCompact: false } });
          await removeByName(content, "skill:fixture-skill");
          expect((await recoveryRuntime(settings, packages())).view.marketplaceRestartNeeded).toBeUndefined();
          await expect(content.install(other(), {})).rejects.toMatchObject({ detail: { reason: "installs-paused" } });
          await removeByName(content, "agent:fixture-agent");
          await expect(content.install(other(), {})).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT", detail: { reason: "restart-ends-pause" } });
          expect((await recoveryRuntime(settings, packages())).view).toMatchObject({ marketplaceInventoryHeld: true, marketplaceRestartNeeded: true });
          await settings.patch({ chat: { autoCompact: true } });
          const next = await reopenRecovery(options(), packages());
          expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
          expect(next.view.marketplaceRestartNeeded).toBeUndefined();
          await next.content.install(other(), {});
        }));

        it("finishes a removal that stopped halfway", () => withHome(async () => {
          await installThenLoseLedger(["provider"]);
          await fs.rm(join(packages(), "provider", "fixture-router", ".installs"), { recursive: true });
          const { content } = await reopenRecovery(options(), packages());
          expect(removable(content)).toEqual(["provider:fixture-router"]);
          await removeByName(content, "provider:fixture-router");
          expect(existsSync(join(packages(), "provider", "fixture-router"))).toBe(false);
        }));

        it.each(["a file beside the versions", "a link beside the versions", "a link in its place", "a damaged ledger", "a newer ledger", "a ledger put back"])("removes nothing with %s", (state) => withHome(async () => {
          await installThenLoseLedger(["skill"]);
          const dir = join(packages(), "skill", "fixture-skill");
          const elsewhere = join(fixture.root, "elsewhere");
          await fs.mkdir(elsewhere);
          await fs.writeFile(join(elsewhere, "keep.txt"), "keep");
          if (state === "a file beside the versions") await fs.writeFile(join(dir, "notes.json"), "{}");
          if (state === "a link beside the versions") await fs.symlink(elsewhere, join(dir, "2.0.0"), "junction");
          if (state === "a link in its place") {
            await fs.rename(dir, join(elsewhere, "fixture-skill"));
            await fs.symlink(join(elsewhere, "fixture-skill"), dir, "junction");
          }
          if (state === "a damaged ledger") await writeAuthorityFileAtomicAtPath(ledger(), "{");
          if (state === "a newer ledger") await writeAuthorityFileAtomicAtPath(ledger(), JSON.stringify({ version: 99, packages: [] }));
          const opened = await reopenRecovery(options(), packages()).catch(() => undefined);
          if (state === "a ledger put back") await writeAuthorityFileAtomicAtPath(ledger(), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
          else if (opened) expect(removable(opened.content)).toEqual([]);
          if (opened) await removeByName(opened.content, "skill:fixture-skill").catch(() => undefined);
          expect(await fs.readdir(join(dir, ".installs"))).toHaveLength(1);
          expect(readFileSync(join(elsewhere, "keep.txt"), "utf8")).toBe("keep");
        }));

        it("removes nothing of a package that the organization requires", () => withHome(async () => {
          await installThenLoseLedger(["skill"]);
          const { content } = await reopenRecovery(options(), packages());
          const required = { ...EMPTY_MARKETPLACE_POLICY, requiredInstalls: [{ kind: "skill" as const, name: "fixture-skill", source: "team-tools" }] };
          await expect(content.uninstall("skill", "fixture-skill", required)).rejects.toMatchObject({ code: "PACKAGE_REQUIRED_BY_POLICY" });
          expect(await fs.readdir(join(packages(), "skill", "fixture-skill", ".installs"))).toHaveLength(1);
        }));

        it("removes the files but leaves damaged settings and their pause alone", () => withHome(async () => {
          await installThenLoseLedger(["provider"]);
          await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), "{");
          const { content } = await reopenRecovery(options(), packages());
          await removeByName(content, "provider:fixture-router");
          expect(existsSync(join(packages(), "provider", "fixture-router"))).toBe(false);
          expect(readFileSync(settingsFilePath(fixture.root), "utf8")).toBe("{");
          await expect(content.install(other(), {})).rejects.toThrow("recovery");
        }));

        it("removes nothing of packages in use when the ledger goes missing during a run", () => withHome(async () => {
          await writeSettings({});
          const { content } = await reopenRecovery(options(), packages());
          await content.install(STAGED.skill("1.0.0"), {});
          await fs.rm(ledger());
          await expect(removeByName(content, "skill:fixture-skill")).rejects.toThrow("recovery");
          expect(await fs.readdir(join(packages(), "skill", "fixture-skill", ".installs"))).toHaveLength(1);
        }));

        it("preserves ambiguous package files and their sign-in beside a withheld source", () => withHome(async () => {
          const home = { ...options(), encryption: ENCRYPTION };
          await installThenLoseLedger(["Agent Plugin"], home);
          const damaged = join(fixture.root, "marketplaces", "damaged", "state.json");
          await writeAuthorityFileAtomicAtPath(damaged, "{");
          const settings = new SettingsService(home);
          const { makeManager, deleteSecret, seed } = observeOAuth(settings, join(fixture.root, "config", "mcp.json"));
          await seed();
          const { content } = await recoveryRuntime(settings, packages(), makeManager());
          expect(content.hasRecoveryHold()).toBe(true);
          await expect(removeByName(content, "agent-plugin:fixture-kit")).rejects.toThrow("Leftover files changed");
          expect(deleteSecret).not.toHaveBeenCalled();
          expect(await settings.getSecret(OAUTH_KEY)).toBe("fixture-grant");
          expect(existsSync(join(packages(), "agent-plugin", "fixture-kit"))).toBe(true);
        }));

        it.each(["goes with", "stays, and keeps"])("the stored sign-in of an Agent Plugin %s its files", (outcome) => withHome(async () => {
          const home = { ...options(), encryption: ENCRYPTION };
          await installThenLoseLedger(["Agent Plugin"], home);
          const settings = new SettingsService(home);
          const { makeManager, deleteSecret, seed } = observeOAuth(settings, join(fixture.root, "config", "mcp.json"));
          await seed();
          if (outcome !== "goes with") deleteSecret.mockRejectedValue(new Error("locked"));
          const { content } = await recoveryRuntime(settings, packages(), makeManager());
          expect(removable(content)).toEqual(["agent-plugin:fixture-kit"]);
          expect(await settings.getSecret(OAUTH_KEY)).toBe("fixture-grant");
          const removal = removeByName(content, "agent-plugin:fixture-kit");
          if (outcome === "goes with") await removal;
          else await expect(removal).rejects.toMatchObject({ code: "PACKAGE_SIGN_IN_NOT_DELETED" });
          expect(await settings.getSecret(OAUTH_KEY)).toBe(outcome === "goes with" ? null : "fixture-grant");
          expect(existsSync(join(packages(), "agent-plugin", "fixture-kit"))).toBe(outcome !== "goes with");
          if (outcome === "goes with") expect((await recoveryRuntime(settings, packages(), makeManager())).view.marketplaceRestartNeeded).toBe(true);
        }));
      });

      it.each(["gone", "damaged"])("holds an installed provider when the settings file is %s", (state) => withHome(async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await oldSnapshot();
        if (state === "gone") await fs.rm(settingsFilePath(fixture.root));
        else await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), "{");
        for (let count = 0; count < 2; count++) {
          expect((await reopenRecovery(options(), packages())).view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
        }
      }));

      const refuse = { validateCandidate: async () => { throw new Error("refused"); } };
      const damageSettings = () => writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), "{");
      const recordPublication = async (selectionPublication: string | undefined) => {
        const path = join(packages(), "ledger.json");
        const { selectionPublication: _written, ...ledger } = JSON.parse(readFileSync(path, "utf8"));
        await writeAuthorityFileAtomicAtPath(path, JSON.stringify({ ...ledger, version: selectionPublication ? 3 : 1, selectionPublication }));
      };
      const saveTimes = async (settings: SettingsService, count: number) => {
        for (let index = 0; index < count; index++) await settings.patch({ chat: { autoCompact: index % 2 === 0 } });
      };

      it.each([1, 3])("loads and offers nothing of a provider after damaged settings and %i saves, until the settings are back", (saves) => withHome(async () => {
        const secured = { userDataPath: fixture.root, encryption: ENCRYPTION, secretPolicy: "development" as const, sealLegacyMarketplace: true };
        const credential = marketplaceProviderPresetSecretKey("other-router");
        await writeSettings({});
        const installed = await reopenRecovery(secured, packages());
        const { entry } = await installed.content.install(other(), {});
        await installed.settings.setSecret(credential, "fixture-selected-key");
        const original = readFileSync(settingsFilePath(fixture.root));
        const ledger = readFileSync(join(packages(), "ledger.json"));
        await damageSettings();
        await saveTimes((await reopenRecovery(secured, packages())).settings, saves);
        for (let restart = 0; restart < 3; restart++) {
          const { settings, content, view } = await reopenRecovery(secured, packages());
          expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
          expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: {} });
          expect(content.lifecycle()).toMatchObject([{ state: "withheld-ambiguous", target: { name: "other-router" } }]);
          expect(content.list()).toEqual([]);
          expect((await content.load()).loaded).toEqual([]);
          expect(settings.get("marketplace").installedProviderPresets).toEqual([]);
          expect(await settings.hasStoredSecret(credential)).toBe(false);
          expect(await settings.getSecret(credential)).toBeNull();
          await expect(content.install(other(), {})).rejects.toThrow("recovery");
          await expect(settings.installMarketplaceProviderPreset({ ...PROVIDER_PRESET, providerId: "other-router" })).rejects.toThrow("recovery");
          expect(existsSync(content.packageDir(entry))).toBe(true);
          expect(readFileSync(join(packages(), "ledger.json"))).toEqual(ledger);
          await saveTimes(settings, 1);
        }
        await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), original);
        const restored = await reopenRecovery(secured, packages());
        expect(restored.content.list()).toEqual([entry]);
        expect(await restored.settings.getSecret(credential)).toBe("fixture-selected-key");
      }));

      it.each(["at once", "after a restart"])("keeps what a refused reinstall of a named provider needs for the next attempt %s", (retry) => withHome(async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await damageSettings();
        await saveTimes((await reopenRecovery(options(), packages())).settings, 1);
        const held = await reopenRecovery(options(), packages());
        vi.spyOn(held.settings, "installMarketplaceProviderPreset").mockRejectedValueOnce(new Error("refused"));
        await expect(held.content.install(other(), { repair: true })).rejects.toThrow("refused");
        expect(JSON.parse(readFileSync(join(packages(), "ledger.json"), "utf8")).settingsRepairs).toHaveProperty(["provider:other-router"]);
        expect(held.content.lifecycle()).toMatchObject([{ state: "repairing", target: { canRepair: true } }]);
        expect((await held.content.load()).loaded).toEqual([]);
        if (retry === "at once") await held.content.install(other(), { repair: true });
        else {
          const { content, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
          expect((await content.load()).loaded).toEqual([]);
          await content.install(other(), { repair: true });
        }
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
        expect(next.content.list().map(({ name }) => name)).toEqual(["other-router"]);
        expect(JSON.parse(readFileSync(join(packages(), "ledger.json"), "utf8"))).not.toHaveProperty("settingsRepairs");
      }));

      it.each([["Windows", "rename"], ["macOS and Linux", undefined]].flatMap(([platform, publication]) =>
        [[3], [1, 2]].flatMap((saves) => ["reinstall", "remove"].map((way) => [platform, publication, saves, way] as const))))(
        "keeps naming a provider whose selection only the damaged settings held (%s, %s, saves %j), until %s", (_platform, publication, saves, way) => withHome(async () => {
          await writeSettings({});
          await (await reopenRecovery(options(), packages())).content.install(other(), {});
          await recordPublication(publication as string | undefined);
          await damageSettings();
          for (const count of saves as number[]) {
            const { settings, view } = await reopenRecovery(options(), packages());
            expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
            // Ave itself saves several times within seconds of a start.
            await Promise.all(Array.from({ length: count }, (_, index) => settings.patch({ chat: { autoCompact: index % 2 === 0 } })));
            expect(JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8")).marketplaceContentRecoveryRequired).toEqual({ "provider:other-router": null });
          }
          const { content, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
          expect(view.marketplaceRepairPackages).toEqual(["provider:other-router"]);
          expect(content.list()).toEqual([]);
          await content.install(stagedProvider(), {});
          if (way === "remove") await content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
          else await content.install(other(), { repair: true });
          await reopenRecovery(options(), packages());
          const last = await reopenRecovery(options(), packages());
          expect(last.view.marketplaceRecoveryPackages).toBeUndefined();
          expect(last.content.list().map((entry) => entry.name).sort()).toEqual(way === "remove" ? ["fixture-router"] : ["fixture-router", "other-router"]);
        }));

      it("names a provider under the bare marker an earlier start left beside the damaged settings", () => withHome(async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await recordPublication("rename");
        await writeAuthorityFileAtomicAtPath(`${settingsFilePath(fixture.root)}.corrupt-8a1f0c1e-5b1c-4a0e-9d55-3b1f7f0b7a11.bak`, "{");
        await writeSettings({ marketplaceContentRecoveryRequired: true });
        const { settings } = await reopenRecovery(options(), packages());
        await saveTimes(settings, 3);
        const { content, view } = await reopenRecovery(options(), packages());
        expect(view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
        expect(content.hasRecoveryHold()).toBe(false);
      }));

      it.each(["gone", "damaged"])("does not bring back a removed provider when the settings file is %s", (state) => withHome(async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await (await reopenRecovery(options(), packages())).content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
        if (state === "gone") await fs.rm(settingsFilePath(fixture.root));
        else await damageSettings();
        for (let count = 0; count < 3; count++) {
          const { settings, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRecoveryPackages ?? []).toEqual([]);
          await saveTimes(settings, 2);
        }
        const { content, view } = await reopenRecovery(options(), packages());
        expect(view.marketplaceRecoveryPackages).toBeUndefined();
        await content.install(other(), {});
      }));

      // The ledger row of a refused update is the row of an accepted one, so the version is not claimed either.
      it("names a provider once, without a version, when its last update was refused", () => withHome(async () => {
        await writeSettings({});
        const { content } = await reopenRecovery(options(), packages());
        await content.install(other(), {});
        await expect(content.install(stagedProvider({ ...PROVIDER_PRESET, providerId: "other-router", label: "Two" }, "2.0.0", "b"), refuse)).rejects.toThrow("refused");
        await damageSettings();
        await saveTimes((await reopenRecovery(options(), packages())).settings, 3);
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
        expect(next.content.list()).toEqual([]);
      }));

      it.each(["gone", "damaged"])("names a provider whose removal was refused when the settings file is %s later", (state) => withHome(async () => {
        await writeSettings({});
        const { content } = await reopenRecovery(options(), packages());
        await content.install(other(), {});
        const rows = () => JSON.parse(readFileSync(join(packages(), "ledger.json"), "utf8")).settingsRevisions;
        const before = rows();
        let checks = 0;
        await expect(content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY, undefined, () => {
          // The first check precedes every write.
          if (++checks > 1) throw new Error("refused");
        })).rejects.toThrow("refused");
        expect(rows()).toEqual(before);
        expect((await reopenRecovery(options(), packages())).content.list().map((entry) => entry.name)).toEqual(["other-router"]);
        if (state === "gone") await fs.rm(settingsFilePath(fixture.root));
        else await damageSettings();
        await saveTimes((await reopenRecovery(options(), packages())).settings, 3);
        expect((await reopenRecovery(options(), packages())).view.marketplaceRecoveryPackages).toEqual(["provider:other-router"]);
      }));

      it.each(["readable", "gone"])("leaves nothing behind when a first install is refused beside %s settings", (state) => withHome(async () => {
        await writeSettings({});
        await reopenRecovery(options(), packages());
        if (state === "gone") await fs.rm(settingsFilePath(fixture.root));
        const { settings, content } = await reopenRecovery(options(), packages());
        await expect(content.install(other(), refuse)).rejects.toThrow("refused");
        await saveTimes(settings, 2);
        expect(JSON.parse(readFileSync(join(packages(), "ledger.json"), "utf8")).settingsRevisions ?? []).toEqual([]);
        expect(existsSync(join(packages(), "provider", "other-router", ".installs")) ? await fs.readdir(join(packages(), "provider", "other-router", ".installs")) : []).toEqual([]);
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
        await next.content.install(other(), {});
      }));

      it.each(["reinstall", "remove"].flatMap((way) => [[way, "now"], [way, "by an older version"]] as const))(
        "can still %s a provider whose reinstall was refused %s before a save", (way, by) => withHome(async () => {
          await writeSettings({});
          await (await reopenRecovery(options(), packages())).content.install(other(), {});
          await fs.rm(settingsFilePath(fixture.root));
          const { settings, content, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRepairPackages).toEqual(["provider:other-router"]);
          const path = join(packages(), "ledger.json");
          let staged = "";
          await expect(content.install(other(), { repair: true, validateCandidate: async () => {
            staged = readFileSync(path, "utf8");
            throw new Error("refused");
          } })).rejects.toThrow("refused");
          expect(JSON.parse(staged).settingsRepairs).toHaveProperty(["provider:other-router"]);
          if (by !== "now") await writeAuthorityFileAtomicAtPath(path, staged);
          await saveTimes(settings, 2);
          await reopenRecovery(options(), packages());
          const next = await reopenRecovery(options(), packages());
          expect(next.view.marketplaceRepairPackages).toEqual(["provider:other-router"]);
          if (way === "remove") await next.content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
          else await next.content.install(other(), { repair: true });
          const last = await reopenRecovery(options(), packages());
          expect(last.view.marketplaceRecoveryPackages).toBeUndefined();
          expect(last.content.list()).toHaveLength(way === "remove" ? 0 : 1);
        }));

      const refuseWithoutSettings = async () => {
        await writeSettings({});
        await (await reopenRecovery(options(), packages())).content.install(other(), {});
        await fs.rm(settingsFilePath(fixture.root));
        const held = await reopenRecovery(options(), packages());
        await expect(held.content.install(other(), { repair: true, ...refuse })).rejects.toThrow("refused");
        return held;
      };

      it.each(["reinstall", "remove"])("can still %s a provider in the same start when the first save follows a refused reinstall", (way) => withHome(async () => {
        const { settings, content } = await refuseWithoutSettings();
        await saveTimes(settings, 1);
        expect(content.lifecycle()).toMatchObject([{ state: "repairing", target: { name: "other-router", canRepair: true } }]);
        if (way === "remove") await content.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
        else await content.install(other(), { repair: true });
        const next = await reopenRecovery(options(), packages());
        expect(next.view.marketplaceRecoveryPackages).toBeUndefined();
        expect(next.content.list()).toHaveLength(way === "remove" ? 0 : 1);
      }));

      it.each<[string, string | undefined, boolean]>([
        ["is still gone", undefined, true],
        ["names nothing", JSON.stringify({ marketplace: {} }), true],
        ["names only another provider", JSON.stringify({ marketplace: { contentSelections: { "provider:fixture-router": "x" }, installedProviderIds: ["fixture-router"],
          contentProviderKeyRevisions: { "fixture-router": "x" }, installedProviderPresets: [PROVIDER_PRESET] } }), true],
        ["is damaged", "{", false],
        ["is cut off after naming nothing", JSON.stringify({ marketplace: {} }).slice(0, -1), false],
        ["selects the provider", JSON.stringify({ marketplace: { contentSelections: { "provider:other-router": "x" } } }), false],
        ["withdraws the provider", JSON.stringify({ marketplace: { contentSelections: { "provider:other-router": null } } }), false],
        ["lists the provider", JSON.stringify({ marketplace: { installedProviderIds: ["other-router"] } }), false],
        ["holds its preset", JSON.stringify({ marketplace: { installedProviderPresets: [{ ...PROVIDER_PRESET, providerId: "other-router" }] } }), false],
        ["holds its key", JSON.stringify({ marketplace: { contentProviderKeyRevisions: { "other-router": "x" } } }), false],
      ])("after a refused reinstall without a settings file, one that %s", (_what, text, stands) => withHome(async () => {
        await refuseWithoutSettings();
        const settingsPath = settingsFilePath(fixture.root);
        if (text !== undefined) await writeAuthorityFileAtomicAtPath(settingsPath, text);
        const ledger = await ContentLedger.open(join(packages(), "ledger.json"));
        const state = ledger.lifecycle("provider", "other-router", {
          status: "verified", selections: {}, settingsPath, repairProof: (key) => settingsRepairProof(settingsPath, key),
        });
        expect(state).toMatchObject(stands ? { state: "repairing", target: { canRepair: true } } : { state: "withheld-ambiguous", target: { canRepair: false } });
      }));

      it("cannot name a provider that only the damaged settings knew", () => withHome(async () => {
        await writeSettings({});
        await reopenRecovery(options(), packages());
        await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root),
          JSON.stringify({ marketplace: { installedProviderPresets: [PROVIDER_PRESET] } }).slice(0, -1));
        for (let count = 0; count < 2; count++) {
          const { settings, view } = await reopenRecovery(options(), packages());
          expect(view.marketplaceRecoveryPackages ?? []).toEqual([]);
          await saveTimes(settings, 2);
        }
      }));
    });

    // An install makes the ledger non-empty, so a marker that outlives the start that settled it would hold the home again.
    it.each(["an install", "a settings save and an install", "a quit"])("settles the bare marker an older version stored for good at the first good start, followed by %s", (next) => withHome(async () => {
      await writeAuthorityFileAtomicAtPath(join(packages(), "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      await writeSettings({});
      await fs.mkdir(join(packages(), "provider", "Invalid Name"), { recursive: true });
      const held = new SettingsService({ ...options(), encryption: ENCRYPTION });
      await held.setSecret("mcp.oauth.index", "{}");
      await held.patch({ chat: { autoCompact: false } });
      expect(persistedMarker()).toBeUndefined();
      expect(new SettingsService(options()).getSavedMarketplaceContentSelection().status).toBe("unavailable");
      const saved = JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8"));
      await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), JSON.stringify({ ...saved, marketplaceContentRecoveryRequired: true }));
      await fs.rm(join(packages(), "provider"), { recursive: true });
      const before = await backups();
      const first = new SettingsService(options());
      await expect.poll(persistedMarker).toBeUndefined();
      if (next === "a settings save and an install") await first.patch({ features: { onboardingCompleted: false } });
      if (next !== "a quit") await fixture.store.install(fixture.staged());
      const settled = readFileSync(settingsFilePath(fixture.root));
      const second = new SettingsService(options());
      expect(second.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(second.getSaved("chat")?.autoCompact).toBe(false);
      expect(second.getSaved("features")?.onboardingCompleted).toBe(next !== "a settings save and an install");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(readFileSync(settingsFilePath(fixture.root))).toEqual(settled);
      expect(await backups()).toEqual(before);
    }));

    // Beside a ledger with entries, only the stored marker holds a payload without an entry. The first save under that hold keeps it.
    it.each([
      ["every package accounted for", 0, "verified", undefined],
      ["every package accounted for", 1, "verified", undefined],
      ["every package accounted for", 2, "verified", undefined],
      ["a payload without an entry", 0, "unavailable", true],
      ["a payload without an entry", 1, "unavailable", true],
      ["a payload without an entry", 2, "verified", undefined],
    ])("reads a stored marker beside installed content with %s, after %i saves and a restart", (evidence, saves, status, marker) => withHome(async () => {
      const held = evidence !== "every package accounted for";
      await fixture.store.install(fixture.staged());
      if (held) await retainProvider(packages(), "fixture-router");
      // A pending migration would be a save of its own.
      await writeSettings({ marketplaceContentRecoveryRequired: true, appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared",
        "fallback-chain-mid-conversation-marked", "idle-memory-on-by-default", "due-soon-on-by-default"] });
      const first = new SettingsService(options());
      for (let save = 0; save < saves; save += 1) await first.patch({ chat: { autoCompact: save % 2 === 1 } });
      if (saves === 0 && !held) await expect.poll(persistedMarker).toBeUndefined();
      expect(persistedMarker()).toBe(marker);
      expect(first.getSavedMarketplaceContentSelection().status).toBe(held && saves === 0 ? "unavailable" : "verified");
      expect(new SettingsService(options()).getSavedMarketplaceContentSelection().status).toBe(status);
    }));

    it.each([[false, false], [false, true], [true, false], [true, true]])("settles the bare marker with no ledger and an old snapshot (a provider preset: %s, a save: %s)", (preset, save) => withHome(async () => {
      await writeSettings({
        marketplaceContentRecoveryRequired: true,
        ...(preset && { marketplace: { installedProviderPresets: [PROVIDER_PRESET] } }),
      });
      const source = join(fixture.root, "marketplaces", "fixture-source");
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: "c".repeat(40) }));
      for (const commit of ["c", "a"]) await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${commit.repeat(40)}.json`), "{}");
      const first = new SettingsService(options());
      expect(first.getSavedMarketplaceContentSelection().status).toBe("verified");
      if (save) await first.patch({ chat: { autoCompact: false } });
      await expect.poll(persistedMarker).toBeUndefined();
      const second = new SettingsService(options());
      expect(second.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(second.getSaved("marketplace").installedProviderPresets).toMatchObject(preset ? [PROVIDER_PRESET] : []);
      expect(await backups()).toEqual([]);
    }));

    // Any save under a hold stored the marker, and until 0.16 its backup was named as if the file had been damaged.
    it.each([
      ["a document that does not parse", "corrupt", "{", "unavailable"],
      ["a document that is no object", "corrupt", "[]", "unavailable"],
      // Only Windows drops selections that do not read; elsewhere they stay in the settings, so their backup is not damaged.
      ["selections that do not read", "recovery", JSON.stringify({ marketplace: { contentSelections: { "provider:fixture-router": 1 } } }), process.platform === "win32" ? "unavailable" : "verified"],
      ["whole settings under the old name", "corrupt", "{}", "verified"],
      ["whole settings", "recovery", "{}", "verified"],
    ])("reads a stored marker beside a backup of %s", (_backup, kind, bytes, status) => withHome(async () => {
      await writeAuthorityFileAtomicAtPath(`${settingsFilePath(fixture.root)}.${kind}-fixture.bak`, bytes);
      await writeSettings({ marketplaceContentRecoveryRequired: true });
      const first = new SettingsService(options());
      expect(first.getSavedMarketplaceContentSelection().status).toBe(status);
      await first.patch({ chat: { autoCompact: false } });
      expect(persistedMarker()).toBe(status === "verified" ? undefined : true);
      expect(new SettingsService(options()).getSavedMarketplaceContentSelection().status).toBe(status);
      expect(await backups()).toContain(`${basename(settingsFilePath(fixture.root))}.${kind}-fixture.bak`);
    }));

    // Ave 0.10 and older kept these selections in the settings only. No package stands behind them, so a hold that hid them would let the
    // next save drop them from the file.
    it.each(["no ledger", "an empty ledger"].flatMap((ledger) => ["nothing else", "an MCP sign-in", "an old snapshot", "an MCP sign-in and an old snapshot"]
      .map((beside) => [ledger, beside] as const)))("keeps provider and connection selections with %s and %s", (ledgerState, beside) => withHome(async () => {
      const ledger = join(packages(), "ledger.json");
      const start = () => new SettingsService({ ...options(), encryption: ENCRYPTION });
      if (beside.includes("sign-in")) {
        await new SettingsService({ userDataPath: fixture.root, encryption: ENCRYPTION }).setSecret("mcp.oauth.index", "{}");
      }
      const connection = stagedMessaging("1.0.0", "b").content as { connection: { connectionId: string } };
      await writeSettings({
        llm: { provider: "openai-compatible", marketplaceProviderPresetId: PROVIDER_PRESET.providerId },
        marketplace: { installedProviderPresets: [PROVIDER_PRESET], installedMessagingConnections: [connection.connection] },
      });
      if (ledgerState === "an empty ledger") await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [] }));
      if (beside.includes("snapshot")) {
        const source = join(fixture.root, "marketplaces", "fixture-source");
        await fs.mkdir(join(source, "snapshots"), { recursive: true });
        await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: "c".repeat(40) }));
        for (const commit of ["c", "a"]) await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${commit.repeat(40)}.json`), "{}");
      }
      const keys = [`provider:${PROVIDER_PRESET.providerId}`, `messaging-connection:${connection.connection.connectionId}`].sort();
      for (const autoCompact of [false, true]) {
        const settings = start();
        expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
        expect(Object.keys(JSON.parse(readFileSync(ledger, "utf8")).legacySettings).sort()).toEqual(keys);
        await settings.patch({ chat: { autoCompact } });
        const visible = settings.getSaved("marketplace");
        const saved = JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8"));
        for (const marketplace of [visible, saved.marketplace]) {
          expect(marketplace?.installedProviderPresets).toMatchObject([PROVIDER_PRESET]);
          expect(marketplace?.installedMessagingConnections).toEqual([connection.connection]);
        }
        expect(saved.llm).toMatchObject({ provider: "openai-compatible", marketplaceProviderPresetId: PROVIDER_PRESET.providerId });
        expect(persistedMarker()).toBeUndefined();
        expect(await backups()).toEqual([]);
      }
    }));

    // The settings seal does not ask for sign-ins; the content inventory still does, and only for those of a lost Agent Plugin.
    it.each(["no ledger", "an empty ledger"].flatMap((ledger) => ["a lost Agent Plugin", "an MCP server"]
      .map((owner) => [ledger, owner] as const)))("asks for the sign-in of a lost Agent Plugin after a start with %s (%s)", (ledgerState, owner) => withHome(async () => {
      const ledger = join(packages(), "ledger.json");
      if (ledgerState === "an empty ledger") await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      const settings = new SettingsService({ ...options(), encryption: ENCRYPTION, secretPolicy: "development" });
      const { makeManager, seed } = observeOAuth(settings, join(fixture.root, "mcp", "servers.json"));
      if (owner === "an MCP server") {
        await settings.setSecret(OAUTH_KEY, "fixture-grant");
        await settings.setSecret("mcp.oauth.index", JSON.stringify({ notes: OAUTH_KEY }));
      } else await seed();
      const restarted = new SettingsService({ ...options(), encryption: ENCRYPTION, secretPolicy: "development" });
      expect(existsSync(ledger)).toBe(true);
      const manager = makeManager();
      const read = contentLedgerOrigins(ledger, () => restarted.getSavedMarketplaceContentSelection(), "retained", restarted, () => manager.hasRetainedAgentPluginOAuth());
      const outcome = await read().then(() => "read", (error: Error) => error.message);
      expect(outcome).toBe(owner === "an MCP server" ? "read" : "Content provenance unavailable");
      expect(await settings.getSecret(OAUTH_KEY)).toBe("fixture-grant");
    }));

    // SourceSyncer names the revision it is publishing before it writes the snapshot, so a first publication (or one a crash
    // interrupted before the pin) is the syncer's own record.
    describe("beside a source publication in progress", () => {
      const current = "c".repeat(40);
      const source = () => join(fixture.root, "marketplaces", "fixture-source");
      const publishing = async () => {
        await fs.mkdir(join(source(), "snapshots"), { recursive: true });
        await writeAuthorityFileAtomicAtPath(join(source(), "state.json"), JSON.stringify({
          enabled: true, pinnedCommit: null, publishing: current,
        }));
        await writeAuthorityFileAtomicAtPath(join(source(), "snapshots", `${current}.json`), "{}");
      };

      it("keeps marketplace selection verified beside the snapshot the state names", () => withHome(async () => {
        await writeSettings({});
        await skippedDefault();
        await publishing();
        const settings = new SettingsService(options());
        expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
        await settings.patch({ features: { onboardingCompleted: false } });
        expect(await backups()).toEqual([]);
        expect(persistedMarker()).toBeUndefined();
      }));

      // Every update that adds a settings migration has one pending on its first start. That start is not the person's save. The file here
      // is what 0.17.0 leaves, so its migration list stays as it is when later versions add their own.
      it("does not lock a held 0.17.0 home on the first start of a newer version, and stores the new defaults once", () => withHome(async () => {
        const reminder = "@host:due-soon";
        await writeSettings({
          appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
          features: { onboardingCompleted: true, pluginWorkerConfinement: false, idlePreferenceRefresh: false, idleMemoryConsolidation: false },
          alerts: { osNotificationsEnabled: true, kinds: {
            [reminder]: { enabled: false, osNotification: false, visibility: "user-visible", seenByUser: false },
          } },
        });
        await skippedDefault();
        const stray = join(packages(), "notes.json");
        await writeAuthorityFileAtomicAtPath(stray, "{}");
        const original = readFileSync(settingsFilePath(fixture.root));
        const stored = () => JSON.parse(readFileSync(settingsFilePath(fixture.root), "utf8"));
        const switches = (settings: SettingsService) => ({
          refresh: settings.get("features")?.idlePreferenceRefresh, tidy: settings.get("features")?.idleMemoryConsolidation,
          reminder: settings.get("alerts").kinds[reminder]?.enabled,
        });
        const on = { refresh: true, tidy: true, reminder: true };
        const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
        try {
          const held = new SettingsService(options());
          expect(held.getSavedMarketplaceContentSelection()).toMatchObject({ status: "unavailable", retainedPayload: true });
          expect(switches(held)).toEqual(on);
          expect(commit).not.toHaveBeenCalled();
          expect(readFileSync(settingsFilePath(fixture.root))).toEqual(original);

          await fs.rm(stray);
          const verified = new SettingsService(options());
          expect(verified.getSavedMarketplaceContentSelection().status).toBe("verified");
          expect(switches(verified)).toEqual(on);
          expect(commit).toHaveBeenCalledTimes(1);
          await commit.mock.results[0]?.value;
          expect(stored().appliedMigrations).toEqual(expect.arrayContaining(["idle-memory-on-by-default", "due-soon-on-by-default"]));
          expect(await backups()).toEqual([]);
          expect(persistedMarker()).toBeUndefined();

          const off = stored();
          off.features.idlePreferenceRefresh = off.features.idleMemoryConsolidation = off.alerts.kinds[reminder].enabled = false;
          await writeAuthorityFileAtomicAtPath(settingsFilePath(fixture.root), JSON.stringify(off));
          expect(switches(new SettingsService(options()))).toEqual({ refresh: false, tidy: false, reminder: false });
          expect(commit).toHaveBeenCalledTimes(1);
        } finally {
          commit.mockRestore();
        }
      }));
    });

    it("names the backup of a readable settings file for recovery, not corruption", () => withHome(async () => {
      await writeSettings({});
      await skippedDefault();
      const original = readFileSync(settingsFilePath(fixture.root));
      // An unknown file is retained evidence, so this readable file is held and backed up before the save.
      await writeAuthorityFileAtomicAtPath(join(packages(), "notes.json"), "{}");
      const settings = new SettingsService(options());
      await settings.patch({ features: { onboardingCompleted: false } });
      const names = await backups();
      expect(names).toEqual([expect.stringMatching(/^ave-settings\.json\.recovery-[0-9a-f-]{36}\.bak$/)]);
      expect(readFileSync(join(fixture.root, String(names[0])))).toEqual(original);
    }));

    it.each(["payload", "unnamed payload", "unknown file", "identity", "selection"] as const)("keeps a recovery marker beside a retained %s", (evidence) => withHome(async () => {
      await writeSettings({
        marketplaceContentRecoveryRequired: true,
        ...(evidence === "selection" && { marketplace: { contentSelections: { "provider:fixture-router": null } } }),
      });
      await skippedDefault();
      if (evidence === "payload") await retainProvider(packages(), "fixture-router");
      if (evidence === "unnamed payload") await retainProvider(packages(), "Invalid Name");
      if (evidence === "unknown file") await writeAuthorityFileAtomicAtPath(join(packages(), "notes.json"), "{}");
      if (evidence === "identity") expect(updateRecoveryIdentities(join(packages(), "ledger.json"), { add: ["provider:fixture-router"] })?.size).toBe(1);
      // Retained evidence holds the whole selection; a named identity is withheld on its own. A nameable key stays in the marker.
      const keyed = evidence === "payload" || evidence === "identity" || evidence === "selection";
      const held = (settings: SettingsService) => !keyed || evidence === "payload"
        ? expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "unavailable", retainedPayload: true })
        : expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({ repair: new Map([["provider:fixture-router", null]]) });
      const settings = new SettingsService(options());
      held(settings);
      await settings.patch({ features: { onboardingCompleted: false } });
      expect(persistedMarker()).toEqual(keyed ? { "provider:fixture-router": null } : true);
      held(new SettingsService(options()));
    }));
  });

  // 0.17.1 recorded the name of a selection that only the settings held, at a start held for an old snapshot.
  describe("a name recorded beside an old snapshot", () => {
    const packages = () => join(fixture.root, "packages");
    const ledger = () => join(packages(), "ledger.json");
    const settingsPath = () => settingsFilePath(fixture.root);
    const options = () => ({ userDataPath: fixture.root, encryption: ENCRYPTION, secretPolicy: "development" as const });
    const stored = () => JSON.parse(readFileSync(settingsPath(), "utf8"));
    const start = () => reopenRecovery(options(), packages());
    const other = () => stagedProvider({ ...PROVIDER_PRESET, providerId: "other-router" });
    const VENDOR = "groq";
    const VENDOR_KEY = `llm.apiKey.${VENDOR}`;
    const stagedVendor = () => {
      const files = [{ path: "provider.json", data: Buffer.from(JSON.stringify({ providerId: VENDOR })), executable: false }];
      const base = stagedProvider();
      return { ...base, plan: { ...base.plan, name: VENDOR, packagePath: `providers/${VENDOR}` }, files, contentSha256: treeDigest(files),
        content: { kind: "provider", vendor: { providerId: VENDOR } } } as ReturnType<typeof stagedProvider>;
    };
    const chat = stagedMessaging().content as { connection: { connectionId: string } };
    const ITEMS = {
      preset: { kind: "provider", name: PROVIDER_PRESET.providerId, marketplace: { installedProviderPresets: [PROVIDER_PRESET] } },
      connection: { kind: "messaging-connection", name: chat.connection.connectionId, marketplace: { installedMessagingConnections: [chat.connection] } },
      vendor: { kind: "provider", name: VENDOR, marketplace: { installedProviderIds: [VENDOR] } },
    } as const;
    const writeSettings = (document: Record<string, unknown>) => writeAuthorityFileAtomicAtPath(settingsPath(), JSON.stringify(document));
    /** What a held start of 0.17.1 leaves, and a settings save after it: the save takes the selection out of the file. */
    const hold = async (key: string, saved: boolean) => {
      await oldSnapshot();
      expect(updateRecoveryIdentities(ledger(), { add: [key] })?.has(key)).toBe(true);
      if (saved) {
        const { marketplace: _dropped, ...rest } = stored();
        await writeSettings({ ...rest, marketplaceContentRecoveryRequired: { [key]: null } });
      }
    };

    it.each((["preset", "connection", "vendor"] as const).flatMap((item) => ["no ledger", "an empty ledger"]
      .flatMap((state) => [false, true].map((saved) => [item, state, saved] as const))))("withholds only the %s with %s (saved while held: %s)", (item, state, saved) => withHome(async () => {
      const { kind, name, marketplace } = ITEMS[item];
      const key = `${kind}:${name}`;
      await writeSettings({ marketplace });
      if (state === "an empty ledger") {
        await start();
        expect(JSON.parse(readFileSync(ledger(), "utf8")).packages).toEqual([]);
      }
      await hold(key, saved);
      const { content, view } = await start();
      expect(view.marketplaceRecoveryPackages).toEqual([key]);
      expect(view.marketplaceRepairPackages).toEqual([key]);
      expect(view.marketplaceInventoryHeld).toBeUndefined();
      await content.install(other(), {});
      const next = await start();
      expect(next.view.marketplaceRecoveryPackages).toEqual([key]);
      expect(next.content.list().map((entry) => entry.name)).toEqual(["other-router"]);
      expect(updateRecoveryIdentities(ledger())).toEqual(new Set([key]));
    }));

    it.each((["preset", "connection", "vendor"] as const).flatMap((item) => [false, true].map((saved) => [item, saved] as const)))("settles the %s when the person installs its package again (saved while held: %s)", (item, saved) => withHome(async () => {
      const { kind, name, marketplace } = ITEMS[item];
      const key = `${kind}:${name}`;
      await writeSettings({ marketplace });
      await hold(key, saved);
      const { content } = await start();
      await content.install(item === "preset" ? stagedProvider() : item === "connection" ? stagedMessaging() : stagedVendor(), { repair: true });
      for (let count = 0; count < 2; count++) {
        const { content: next, view } = await start();
        expect(view.marketplaceRecoveryPackages).toBeUndefined();
        expect(next.list().map((entry) => `${entry.kind}:${entry.name}`)).toEqual([key]);
        // The first start finishes the repair; the start after it drops the recorded name.
        if (count > 0) expect(updateRecoveryIdentities(ledger())).toEqual(new Set());
        expect(stored().marketplaceContentRecoveryRequired).toBeUndefined();
        // A package of a built-in vendor is selected by its own row, as after a first install.
        expect(stored().marketplace).toMatchObject(item === "vendor" ? { contentSelections: { [key]: expect.any(String) } } : marketplace);
        await next.install(other(), {});
        await next.uninstall("provider", "other-router", EMPTY_MARKETPLACE_POLICY);
      }
    }));

    it.each([false, true])("lets the person uninstall a built-in vendor and keep using it (saved while held: %s)", (saved) => withHome(async () => {
      await writeSettings({ marketplace: ITEMS.vendor.marketplace, llm: { provider: VENDOR } });
      await new SettingsService(options()).setSecret(VENDOR_KEY, "fixture-vendor-key");
      await hold(`provider:${VENDOR}`, saved);
      const { content } = await start();
      await content.install(other(), {});
      await content.uninstall("provider", VENDOR, EMPTY_MARKETPLACE_POLICY);
      expect((await start()).view.marketplaceRecoveryPackages).toBeUndefined();
      const { settings, view } = await start();
      expect(view.marketplaceRecoveryPackages).toBeUndefined();
      expect(updateRecoveryIdentities(ledger())).toEqual(new Set());
      expect(stored().marketplaceContentRecoveryRequired).toBeUndefined();
      expect(settings.get("llm").provider).toBe(VENDOR);
      expect(await settings.getSecret(VENDOR_KEY)).toBe("fixture-vendor-key");
    }));

    it.each([false, true])("never drops the name of a lost installed package (saved while held: %s)", (saved) => withHome(async () => {
      const lost = stagedProvider();
      const key = `provider:${PROVIDER_PRESET.providerId}`;
      await writeSettings({});
      await (await start()).content.install(lost, {});
      expect(stored().marketplace.contentSelections).toHaveProperty([key]);
      await fs.rm(packages(), { recursive: true });
      await fs.mkdir(packages());
      await hold(key, saved);
      for (let count = 0; count < 2; count++) {
        const { content, settings, view } = await start();
        expect(view.marketplaceRecoveryPackages).toEqual([key]);
        expect(content.list()).toEqual([]);
        await expect(content.install(lost, {})).rejects.toThrow("requires an admitted repair");
        await settings.patch({ chat: { autoCompact: count === 0 } });
        expect(updateRecoveryIdentities(ledger())).toEqual(new Set([key]));
      }
    }));

    // A package that left no name is not reported there, as beside no old snapshot.
    it.each([true, false])("names only the provider after losing a provider and skill (unknown payload: %s)", (unknown) => withHome(async () => {
      const key = `provider:${PROVIDER_PRESET.providerId}`;
      const files = [{ path: "SKILL.md", data: Buffer.from("---\nname: fixture-skill\ndescription: Fixture\n---\nText.\n"), executable: false }];
      const base = stagedProvider();
      const skill = { ...base, plan: { ...base.plan, kind: "skill", name: "fixture-skill", packagePath: "skills/fixture-skill" }, files, contentSha256: treeDigest(files),
        content: parseContent("skill", files, { name: "fixture-skill", version: "1.0.0", payload: null, sourceOrigin: "custom" }) } as ReturnType<typeof stagedProvider>;
      await writeSettings({});
      const { content } = await start();
      await content.install(stagedProvider(), {});
      await content.install(skill, {});
      await fs.rm(packages(), { recursive: true });
      await fs.mkdir(packages());
      await oldSnapshot();
      const untracked = join(packages(), "notes.json");
      if (unknown) await fs.writeFile(untracked, "{}");
      const first = await start();
      // Unexplained package bytes pause all installs. A missing UUID and
      // source history alone are recoverable by name.
      expect(first.content.hasRecoveryHold()).toBe(unknown);
      await first.settings.patch({ chat: { autoCompact: false } });
      if (unknown) await fs.rm(untracked);
      for (let count = 0; count < 2; count++) {
        const { content, view } = await start();
        expect(view.marketplaceRecoveryPackages).toEqual([key]);
        expect(content.hasRecoveryHold()).toBe(false);
        if (count === 0) await content.install(other(), {});
      }
    }));
  });

  it("preserves source history beside an unselected settings revision", async () => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const root = join(fixture.root, "marketplaces");
      const source = join(root, "fixture-source");
      const snapshots = join(source, "snapshots");
      const current = "c".repeat(40);
      const historical = join(snapshots, `${"a".repeat(40)}.json`);
      const packages = join(fixture.root, "packages");
      const ledger = join(packages, "ledger.json");
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, sealLegacyMarketplace: true };
      const settingsRevisions = [(await fixture.store.install(stagedMessaging("1.0.0", "b"))).entry];
      await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], settingsRevisions, legacySettings: {} }));
      await fs.mkdir(snapshots, { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: current }));
      await writeAuthorityFileAtomicAtPath(join(snapshots, `${current}.json`), "{}");
      await writeAuthorityFileAtomicAtPath(historical, "{}");
      const settings = new SettingsService(options);
      const read = contentLedgerOrigins(ledger, () => settings.getSavedMarketplaceContentSelection(), "retained", settings);
      const sync = new SourceSyncer({ root, retainedCommits: retainedCommitsFrom([read]) } as SourceSyncOptions);
      // biome-ignore lint/complexity/useLiteralKeys: Invoke the actual pruning phase without a remote or folder fetch.
      const prune = await sync["prune"]("fixture-source", current, null).then(() => "pruned", () => "withheld");
      expect({ prune, survived: existsSync(historical) }).toEqual({ prune: "withheld", survived: true });
      const { content, view } = await reopenRecovery(options, packages);
      expect(content.hasRecoveryHold()).toBe(true);
      expect(await content.sweep()).toEqual([]);
      expect(view.marketplaceRecoveryPackages).toEqual(["messaging-connection:fixture-chat"]);
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });
});
