import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  recoveryRuntime, registerSupplementalMutationAdmissionFixture,
} from "../../../__tests__/support/mutation-admission-fixture.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { AGENT_NAME, AGENT_ASSET, SOURCE_ID, OAUTH_KEY, ENCRYPTION, observeOAuth, stageAgent } from "../../../__tests__/support/content-evidence-fixture.js";
import * as authorityFiles from "../../../shared/ave-home-authority.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../sources/sync.js";
import { contentLedgerOrigins, installPayloadDir } from "../ledger.js";

const PRIOR_PIN = "a".repeat(40);
const CURRENT_PIN = "c".repeat(40);

describe("content journal across observers", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture({ openStoreBeforeBoot: process.platform !== "win32" });
  const journalCases = ([1, 2] as const).flatMap((version) => (["reinstall", "remove"] as const).flatMap((operation) =>
    (["payload-write", "write-refused", "stage-open", "stage-write", "stage-file-sync", "precondition-refused", "directory-wait", "directory-refusal", "selected"] as const)
      .map((cut) => ({ version, operation, cut }))))
    .filter(({ cut, operation }) => (process.platform !== "win32" || !cut.startsWith("directory-"))
      && (operation !== "remove" || cut !== "payload-write"));

  it.each(journalCases)("observes Agent Plugin v$version $operation at $cut", async ({ version, operation, cut }) => {
    if (process.platform === "win32") await fixture.bootStore();
    else {
      vi.stubEnv("AVE_HOME", fixture.root);
      await fs.mkdir(join(fixture.root, "config"), { mode: 0o700 });
    }
    try {
      const packages = join(fixture.root, "packages");
      const ledger = join(packages, "ledger.json");
      const nextPin = "b".repeat(40);
      const { entry: prior } = await fixture.store.install(stageAgent("1.0.0", PRIOR_PIN));
      const installId = randomUUID();
      const candidate = { ...prior, origin: { ...prior.origin, installId, commit: nextPin,
        payloadDir: installPayloadDir(prior.kind, prior.name, installId) } };
      await fs.cp(fixture.store.packageDir(prior), fixture.store.packageDir(candidate), { recursive: true });
      await authority.writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({
        version, packages: [candidate], pendingInstall: { installId, previous: prior },
      }));
      const root = join(fixture.root, "marketplaces");
      const source = join(root, SOURCE_ID);
      const snapshot = (pin: string) => join(source, "snapshots", `${pin}.json`);
      const orphan = snapshot("f".repeat(40));
      await authority.writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ pinnedCommit: CURRENT_PIN, enabled: true }));
      for (const pin of [CURRENT_PIN, PRIOR_PIN, nextPin]) await authority.writeAuthorityFileAtomicAtPath(snapshot(pin), "{}");

      const options = { userDataPath: fixture.root, encryption: ENCRYPTION, sealLegacyMarketplace: true };
      const secrets = new SettingsService(options);
      const { makeManager, seed, deleteSecret } = observeOAuth(secrets, join(fixture.root, "config", "mcp.json"));
      await seed();
      const open = async () => {
        const manager = makeManager();
        return { ...await recoveryRuntime(new SettingsService(options), packages, manager), manager };
      };
      const refusal = new Error("Injected Agent Plugin selection refusal");
      const bind = authorityFiles.bindAveHomeFiles;
      let refusePayload = false;
      const payloadWrite = cut === "payload-write" ? vi.spyOn(authorityFiles, "bindAveHomeFiles").mockImplementation((...args) => {
        const files = bind(...args);
        return { ...files, async write(...writeArgs) {
          if (refusePayload && writeArgs[0].startsWith(join(packages, "agent-plugin", AGENT_NAME))) throw refusal;
          await files.write(...writeArgs);
        } };
      }) : undefined;
      const live = await open();
      const expected = [`agent-plugin:${AGENT_NAME}`];
      expect(live.view.marketplaceRecoveryPackages).toEqual(expected);
      expect(live.view.marketplaceRepairPackages).toEqual(expected);
      const required = { ...EMPTY_MARKETPLACE_POLICY, requiredInstalls: [
        { kind: "agent-plugin" as const, name: AGENT_NAME, source: SOURCE_ID },
      ] };
      await expect(live.content.uninstall("agent-plugin", AGENT_NAME, required)).rejects.toMatchObject({ code: "PACKAGE_REQUIRED_BY_POLICY" });
      const writer = authority.writeAuthorityFileAtomicAtPath;
      const entered = deferred<void>();
      const resume = deferred<void>();
      const flushing = cut === "directory-wait" || cut === "directory-refusal";
      let published = false;
      const guardedWrite = vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockImplementationOnce((path, text, selection) => {
        if (cut === "write-refused") throw refusal;
        if (!selection) throw new Error("Expected guarded Agent Plugin selection");
        return writer(path, text, {
          validate() {
            if (cut === "precondition-refused") throw refusal;
            selection.validate();
          },
          publish() {
            selection.publish();
            published = true;
          },
        });
      });
      const { open: actualOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const openFile = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const staged = typeof args[0] === "string" && args[0].startsWith(`${ledger}.`) && args[0].endsWith(".tmp");
        if (staged && cut === "stage-open") throw refusal;
        const handle = await actualOpen(...args);
        if (staged && cut === "stage-write") vi.spyOn(handle, "writeFile").mockRejectedValueOnce(refusal);
        if (staged && cut === "stage-file-sync") vi.spyOn(handle, "sync").mockRejectedValueOnce(refusal);
        if (flushing && published && args[0] === packages && args[1] === "r") {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
            entered.resolve();
            await resume.promise;
            if (cut === "directory-refusal") throw refusal;
            await sync();
          });
        }
        return handle;
      });
      const held = !flushing && cut !== "selected";
      refusePayload = cut === "payload-write";
      const change = operation === "reinstall"
        ? live.content.install(stageAgent("2.0.0", CURRENT_PIN), { repair: true })
        : live.content.uninstall("agent-plugin", AGENT_NAME, EMPTY_MARKETPLACE_POLICY);
      try {
        if (flushing) {
          await Promise.race([entered.promise, change.then(() => { throw new Error("Expected Agent Plugin directory flush"); })]);
          expect(live.content.hasVerifiedInventory()).toBe(false);
          expect(live.content.list().map(({ version }) => version)).toEqual(operation === "reinstall" ? ["2.0.0"] : []);
          resume.resolve();
          await change;
        } else if (held) await expect(change).rejects.toBe(refusal);
        else await change;
      } finally {
        resume.resolve();
        openFile.mockRestore();
        payloadWrite?.mockRestore();
        guardedWrite.mockRestore();
      }
      const observed = await open();
      const installed = !held && operation === "reinstall";
      expect(observed.view.marketplaceRecoveryPackages).toEqual(held ? expected : undefined);
      expect(observed.view.marketplaceRepairPackages).toEqual(held ? expected : undefined);
      const { loaded, broken } = await observed.content.load();
      expect(broken).toEqual([]);
      expect(loaded.map(({ entry }) => entry.version)).toEqual(installed ? ["2.0.0"] : []);
      const [selected] = loaded;
      if (selected) expect(await fs.readFile(join(selected.dir, AGENT_ASSET), "utf8")).toBe("Retained fixture bytes");
      const selections = () => observed.settings.getSavedMarketplaceContentSelection();
      const active = await contentLedgerOrigins(ledger, selections)();
      expect(active.map(({ commit }) => commit)).toEqual(installed ? [CURRENT_PIN] : []);
      expect(await observed.content.sweep()).toEqual([]);
      const retained = contentLedgerOrigins(ledger, selections, "retained");
      await fs.writeFile(orphan, "{}");
      const syncer = new SourceSyncer({ root, retainedCommits: retainedCommitsFrom([retained]) } as SourceSyncOptions);
      await (syncer as unknown as { prune(id: string, pin: string, prev: null): Promise<void> }).prune(SOURCE_ID, CURRENT_PIN, null);
      await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      const released = process.platform === "win32" && !held;
      for (const entry of [prior, candidate]) {
        const payload = fs.readFile(join(fixture.store.packageDir(entry), AGENT_ASSET), "utf8");
        if (released) await expect(payload).rejects.toMatchObject({ code: "ENOENT" });
        else await expect(payload).resolves.toBe("Retained fixture bytes");
        if (!entry.origin.commit) throw new Error("Expected a retained source pin");
        const source = fs.readFile(snapshot(entry.origin.commit), "utf8");
        if (released) await expect(source).rejects.toMatchObject({ code: "ENOENT" });
        else await expect(source).resolves.toBe("{}");
      }
      await observed.manager.reconcileBundledCredentials("agent-plugin");
      if (held || installed) {
        expect(deleteSecret).not.toHaveBeenCalled();
        expect(await secrets.getSecret(OAUTH_KEY)).toBe("fixture-grant");
      } else {
        expect(deleteSecret).toHaveBeenCalledWith(OAUTH_KEY);
        expect(await secrets.getSecret(OAUTH_KEY)).toBeNull();
      }
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });
});
