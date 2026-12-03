import { deferred } from "../../../__tests__/support/deferred.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import "../../../__tests__/support/mutation-admission-mocks.js";
import { registerSupplementalMutationAdmissionFixture, stagedMessaging } from "../../../__tests__/support/mutation-admission-fixture.js";
import { SettingsService, settingsFilePath } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { createContentActivation } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import * as authorityFiles from "../../../shared/ave-home-authority.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { contentLedgerOrigins, updateRecoveryIdentities } from "../ledger.js";
import { ContentStore } from "../store.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";

describe("package repair publication", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();

  const cases = ([1, 2] as const).flatMap((version) => (["reinstall", "remove"] as const).flatMap((operation) =>
    (["refuse-stage", "after-stage", "refuse-selection"] as const).map((cut) => ({ version, operation, cut }))));

  it.runIf(process.platform === "win32").each(cases)("$operation with ledger v$version at $cut", async ({ version, operation, cut }) => {
    await fixture.bootStore();
    const prior = (await fixture.store.install(stagedMessaging("1.0.0", "a"))).entry;
    const candidate = (await fixture.store.install(stagedMessaging("1.1.0", "b"))).entry;
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const settingsPath = settingsFilePath(fixture.root);
    const key = "messaging-connection:fixture-chat";
    const journal = { installId: candidate.origin.installId, previous: prior };
    await authority.writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify({ version, packages: [candidate], pendingInstall: journal }));
    const staged = stagedMessaging("1.2.0", "c");
    const old = stagedMessaging("1.1.0", "b").content;
    if (old.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, JSON.stringify({ marketplace: { installedMessagingConnections: [old.connection] } }));
    const preRepairSettings = readFileSync(settingsPath);
    const open = async () => {
      const settings = new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const selections = () => settings.getSavedMarketplaceContentSelection();
      const store = await ContentStore.open({
        root: packages, settingsSelections: selections,
        activation: createContentActivation({ settingsService: settings } as IpcDeps),
      });
      return { settings, store, selections };
    };
    const installed = await open();
    const notified = vi.fn();
    installed.settings.onChanged("marketplaceContentRecoveryRequired", notified);
    const observeHold = async (view: Awaited<ReturnType<typeof open>>, state: "withheld-ambiguous" | "repairing", canRepair = true) => {
      expect(view.store.lifecycle()).toMatchObject([{ state, target: { kind: prior.kind, name: prior.name, canRepair } }]);
      expect(view.store.list()).toEqual([]);
      expect((await view.store.load()).loaded).toEqual([]);
      expect(view.settings.getSaved("marketplace").installedMessagingConnections).toEqual([]);
      expect(view.settings.get("marketplace").installedMessagingConnections).toEqual([]);
      expect(await contentLedgerOrigins(ledgerPath, view.selections)()).toEqual([]);
      const retained = await contentLedgerOrigins(ledgerPath, view.selections, "retained")();
      expect(retained.map(({ commit }) => commit)).toEqual(expect.arrayContaining([prior.origin.commit, candidate.origin.commit]));
      for (const entry of [prior, candidate]) expect(existsSync(view.store.packageDir(entry))).toBe(true);
    };
    await observeHold(installed, "withheld-ambiguous");
    const apply = () => operation === "reinstall"
      ? installed.store.install(staged, { repair: true })
      : installed.store.uninstall(prior.kind, prior.name, EMPTY_MARKETPLACE_POLICY);
    const entered = deferred<void>();
    const resume = deferred<void>();
    const write = authority.writeAuthorityFileAtomicAtPath;
    const writer = vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(async (...args) => {
      if (cut === "refuse-stage") throw new Error("Repair stage refused");
      await write(...args);
      entered.resolve();
      if (cut === "after-stage") await resume.promise;
    });
    const replace = authorityFiles.replaceAveHomeAuthorityFileIf;
    const settingsWriter = vi.spyOn(authorityFiles, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      if (args[0] === settingsPath && cut === "refuse-selection") throw new Error("Repair selection refused");
      return replace(...args);
    });
    const attempt = apply();
    try {
      if (cut === "refuse-stage") {
        await expect(attempt).rejects.toThrow("Repair stage refused");
        await observeHold(await open(), "withheld-ambiguous");
      } else if (cut === "refuse-selection") {
        await expect(attempt).rejects.toThrow("Repair selection refused");
        await observeHold(await open(), "repairing");
      } else {
        await Promise.race([entered.promise, attempt.then(() => { throw new Error("Repair skipped staging"); })]);
        const reopened = await open();
        expect(reopened.store.lifecycle()).toMatchObject([{ state: "repairing" }]);
        expect(reopened.settings.getSaved("marketplace").installedMessagingConnections).toEqual([]);
      }
      expect(updateRecoveryIdentities(ledgerPath)?.has(key)).toBe(true);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).pendingInstall).toEqual(journal);
    } finally {
      writer.mockRestore();
      settingsWriter.mockRestore();
      resume.resolve();
      if (cut === "after-stage") await attempt;
    }
    if (cut !== "after-stage") await apply();
    expect(notified).toHaveBeenCalled();
    const reopened = await open();
    expect(reopened.store.lifecycle()).toMatchObject([operation === "remove" ? { state: "removed" } : { state: "settled", generation: { version: "1.2.0" } }]);
    expect(reopened.settings.get("marketplace").installedMessagingConnections).toHaveLength(operation === "remove" ? 0 : 1);
    for (const entry of [prior, candidate]) expect(existsSync(reopened.store.packageDir(entry))).toBe(true);

    const committedSettings = readFileSync(settingsPath, "utf8");
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, preRepairSettings);
    await observeHold(await open(), "repairing");

    const unrelated = JSON.parse(committedSettings);
    unrelated.marketplace.contentSelections[key] = "00000000-0000-4000-8000-000000000001";
    await authority.writeAuthorityFileAtomicAtPath(settingsPath, JSON.stringify(unrelated));
    await observeHold(await open(), "withheld-ambiguous", false);

    await authority.writeAuthorityFileAtomicAtPath(settingsPath, committedSettings);
    const current = await open();
    await current.store.install(stagedMessaging("2.0.0", "d"));
    expect((await open()).store.list()).toMatchObject([{ version: "2.0.0" }]);
  });
});
