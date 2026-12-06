import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerSupplementalMutationAdmissionFixture, reopenRecovery, stagedMessaging } from "../../../__tests__/support/mutation-admission-fixture.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { hasInstalledStateMutationInFlight } from "../../../main/installed-state-mutation.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { SettingsService } from "../../../data/settings-store.js";
import { writeAuthorityFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../sources/sync.js";
import { contentLedgerOrigins } from "../ledger.js";
import { emptyUpdateHistory, UPDATE_HISTORY_FILE, updateHistoryStore } from "../../updates/history.js";
import { SERVICE_MOVE_RECORD_FILES } from "../../service/client.js";
import { MarketplaceError } from "../../errors.js";

describe("content inventory loss", () => {
  withSourceHostResources();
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

  // The scheduler writes its update history beside the sources before a first content install seals the ledger.
  it.each([
    ["no host record", null, "installed"],
    ["update history", UPDATE_HISTORY_FILE, "installed"],
    ["service move record", SERVICE_MOVE_RECORD_FILES.production, "installed"],
    ["staging move record", SERVICE_MOVE_RECORD_FILES.staging, "installed"],
    ["stray file", "notes.json", "withheld"],
  ] as const)("installs into a legacy-sealed ledger beside %s", async (_label, file, expected) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const root = join(fixture.root, "marketplaces");
      await fs.mkdir(root, { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(fixture.root, "packages", "ledger.json"), JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      if (file === UPDATE_HISTORY_FILE) await updateHistoryStore(join(root, file)).save(emptyUpdateHistory());
      else if (file) await writeAuthorityFileAtomicAtPath(join(root, file), "{}");
      const outcome = await fixture.store.install(fixture.staged()).then(() => "installed", (error: unknown) => {
        if (!(error instanceof MarketplaceError)) throw error;
        return `${error.code}: ${error.message}`;
      });
      expect(outcome).toBe(expected === "installed" ? "installed" : "PACKAGE_ID_CONFLICT: Content recovery requires an admitted repair");
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });

  it.each(["missing", "legacy seal", "unselected revision"] as const)("preserves source history with a %s ledger", async (authority) => {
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
      if (authority !== "missing") {
        const settingsRevisions = authority === "unselected revision"
          ? [(await fixture.store.install(stagedMessaging("1.0.0", "b"))).entry] : undefined;
        await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], settingsRevisions, legacySettings: {} }));
      }
      await fs.mkdir(snapshots, { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ enabled: true, pinnedCommit: current }));
      await writeAuthorityFileAtomicAtPath(join(snapshots, `${current}.json`), "{}");
      await writeAuthorityFileAtomicAtPath(historical, "{}");
      const settings = new SettingsService(options);
      const read = contentLedgerOrigins(ledger, () => settings.getSavedMarketplaceContentSelection(), "retained", settings);
      const sync = new SourceSyncer({ root, retainedCommits: retainedCommitsFrom([read]) } as SourceSyncOptions);
      // biome-ignore lint/complexity/useLiteralKeys: Invoke the actual pruning phase without a remote or folder fetch.
      const prune = await sync["prune"]("fixture-source", current, null).then(() => "pruned", () => "withheld");
      expect({ prune, survived: existsSync(historical), ledger: existsSync(ledger) }).toEqual({
        prune: "withheld", survived: true, ledger: authority !== "missing",
      });
      const { content, view } = await reopenRecovery(options, packages);
      expect(content.hasRecoveryHold()).toBe(true);
      expect(await content.sweep()).toEqual([]);
      expect(view.marketplaceRecoveryPackages).toEqual(authority === "unselected revision" ? ["messaging-connection:fixture-chat"] : []);
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });
});
