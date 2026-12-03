import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  recoveryRuntime, registerSupplementalMutationAdmissionFixture, stagedMessaging,
} from "../../../__tests__/support/mutation-admission-fixture.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { bundledConfigId } from "../../../mcp/bundled-credential.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { AuthRedirectCatchers } from "../../../main/auth-redirect-catcher.js";
import * as authorityFiles from "../../../shared/ave-home-authority.js";
import { MARKETPLACE_ELIGIBLE_LLM_VENDOR_IDS } from "../../../shared/llm-vendor-defaults.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { contentInstallRecords } from "../../app/ports.js";
import { revocationFeed } from "../../app/revocations.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../sources/sync.js";
import { contentLedgerOrigins, installPayloadDir } from "../ledger.js";
import { stageLocalAgentPlugin, type StagedContent } from "../store.js";

const PRIOR_PIN = "a".repeat(40);
const CURRENT_PIN = "c".repeat(40);
const AGENT_NAME = "fixture-kit";
const AGENT_ASSET = "skills/review/assets/notes.txt";
const SOURCE_ID = "fixture-source";
const OAUTH_INDEX_KEY = "mcp.oauth.index";
const OAUTH_KEY = "mcp.oauth.fixture-grant";
const ENCRYPTION = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret" as const,
  encryptStringAsync: async (value: string) => Buffer.from(value),
  decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString(), shouldReEncrypt: false }),
};

const [vendorProvider] = MARKETPLACE_ELIGIBLE_LLM_VENDOR_IDS;
if (!vendorProvider) throw new Error("Expected a bundled provider");
const payloads = [
  { shape: "messaging", kind: "messaging-connection", name: "fixture-chat", file: "connection.json" },
  { shape: "provider-preset", kind: "provider", name: "fixture-router", file: "provider.json" },
  { shape: "provider-vendor", kind: "provider", name: vendorProvider, file: "provider.json" },
  { shape: "agent-plugin", kind: "agent-plugin", name: AGENT_NAME, file: AGENT_ASSET },
  { shape: "retired-theme", kind: "theme", name: "fixture-theme", file: "theme.json" },
  { shape: "retired-language", kind: "language", name: "fixture-language", file: "language.json" },
] as const;

function stageAgent(version = "1.0.0", commit?: string): StagedContent {
  const staged = stageLocalAgentPlugin([
    { path: "plugin.json", data: Buffer.from(JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: AGENT_NAME, version, description: "Fixture package",
    })) },
    { path: "skills/review/SKILL.md", data: Buffer.from("---\nname: review\ndescription: Review changes\n---\nReview changes.\n") },
    { path: AGENT_ASSET, data: Buffer.from("Retained fixture bytes") },
  ]);
  return commit ? { ...staged, plan: {
    ...staged.plan, minAppVersion: "0.12.0", sourceId: SOURCE_ID, sourceOrigin: "custom", snapshotCommit: commit, versionCommit: commit,
  } } : staged;
}

function observeOAuth(secrets: SettingsService, configPath: string) {
  const deleteSecret = vi.fn((key: string) => secrets.deleteSecret(key));
  const makeManager = () => new McpManager(new McpGovernance(), new ToolRegistry(), fetch,
    configPath, undefined, undefined, undefined, {
      secrets: {
        getSecret: (key) => secrets.getSecret(key), setSecret: (key, value) => secrets.setSecret(key, value),
        canStoreEncrypted: async () => true, deleteSecret,
      },
      redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {},
    });
  const seed = async () => {
    const id = bundledConfigId({ kind: "agent-plugin", name: AGENT_NAME }, "fixture");
    await secrets.setSecret(OAUTH_KEY, "fixture-grant", { requireEncrypted: true });
    await secrets.setSecret(OAUTH_INDEX_KEY, JSON.stringify({ [id]: OAUTH_KEY }), { requireEncrypted: true });
  };
  return { makeManager, deleteSecret, seed };
}

describe("content absence across observers", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();
  const cuts = ["before-bootstrap", "after-seal", "after-store-open"] as const;
  const cases = [...payloads, { shape: "source-history" }, { shape: "source-state" }, { shape: "oauth-only" }].flatMap((evidence) =>
    cuts.map((cut) => ({ evidence, shape: evidence.shape, cut })));

  it.each(cases)("withholds $shape evidence discovered $cut", async ({ evidence, cut }) => {
    if (process.platform === "win32") await fixture.bootStore();
    else {
      vi.stubEnv("AVE_HOME", fixture.root);
      await fs.mkdir(join(fixture.root, "config"), { mode: 0o700 });
    }

    try {
      const packages = join(fixture.root, "packages");
      const ledger = join(packages, "ledger.json");
      const root = join(fixture.root, "marketplaces");
      const source = join(root, SOURCE_ID);
      const current = join(source, "snapshots", `${CURRENT_PIN}.json`);
      const historical = join(source, "snapshots", `${PRIOR_PIN}.json`);
      const seedState = () => authority.writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({
        enabled: true, pinnedCommit: CURRENT_PIN,
      }));
      const seedHistory = async () => {
        await seedState();
        await authority.writeAuthorityFileAtomicAtPath(current, "{}");
        await authority.writeAuthorityFileAtomicAtPath(historical, "{}");
      };
      const options = { userDataPath: fixture.root, sealLegacyMarketplace: true, encryption: ENCRYPTION };
      const settings = cut === "before-bootstrap" ? undefined : new SettingsService(options);
      const secrets = new SettingsService({ ...options, sealLegacyMarketplace: false });
      const { makeManager, deleteSecret, seed } = observeOAuth(secrets, join(fixture.root, "config", "mcp.json"));
      const manager = makeManager();
      const live = settings && cut === "after-store-open" ? await recoveryRuntime(settings, packages, makeManager()) : undefined;
      let payload: string | undefined;
      let key: string | undefined;
      if ("kind" in evidence) {
        const dir = join(packages, evidence.kind, evidence.name, "1.0.0");
        payload = join(dir, evidence.file);
        if (evidence.kind !== "theme" && evidence.kind !== "language") key = `${evidence.kind}:${evidence.name}`;
        const files = evidence.shape === "agent-plugin" ? stageAgent().files
          : [{ path: evidence.file, data: Buffer.from("Retained fixture bytes") }];
        for (const file of files) {
          const path = join(dir, file.path);
          await fs.mkdir(join(path, ".."), { recursive: true });
          await fs.writeFile(path, file.data);
        }
      }
      if (evidence.shape === "source-history") await seedHistory();
      if (evidence.shape === "source-state") await seedState();
      const hasOAuth = evidence.shape === "agent-plugin" || evidence.shape === "oauth-only";
      if (hasOAuth) await seed();

      const config = settings ?? new SettingsService(options);
      const selections = () => config.getSavedMarketplaceContentSelection();
      const openRetained = contentLedgerOrigins(ledger, selections, "retained", config, () => manager.hasRetainedAgentPluginOAuth());
      if (live) {
        await expect(openRetained()).rejects.toThrow();
        expect(live.content.hasRecoveryHold()).toBe(true);
      }
      const reopened = await recoveryRuntime(config, packages, manager);
      expect(reopened.view.marketplaceRecoveryPackages).toEqual(key ? [key] : []);
      expect(reopened.view.marketplaceRepairPackages).toBeUndefined();
      expect(reopened.content.hasVerifiedInventory()).toBe(false);
      expect(reopened.content.hasRecoveryHold()).toBe(true);
      expect(await reopened.content.sweep()).toEqual([]);
      expect(await reopened.content.load()).toEqual({ loaded: [], broken: [] });
      expect(contentInstallRecords(reopened.content)).toHaveLength(key ? 1 : 0);
      await expect(reopened.content.install(stagedMessaging("2.0.0", "d", "unrelated"))).rejects.toThrow();
      if (evidence.shape === "agent-plugin") {
        const required = { ...EMPTY_MARKETPLACE_POLICY, requiredInstalls: [
          { kind: "agent-plugin" as const, name: AGENT_NAME, source: SOURCE_ID },
        ] };
        await expect(reopened.content.uninstall("agent-plugin", AGENT_NAME, required)).rejects.toThrow("recovery");
      }
      const selected = await contentLedgerOrigins(ledger, selections)();
      const readRules = vi.fn(async () => []);
      expect((await revocationFeed(selected, readRules)).rules).toEqual([]);
      expect(readRules).not.toHaveBeenCalled();
      if (payload) expect(await fs.readFile(payload, "utf8")).toBe("Retained fixture bytes");
      if (hasOAuth) {
        await manager.reconcileBundledCredentials("agent-plugin");
        expect(deleteSecret).not.toHaveBeenCalled();
        expect(await secrets.getSecret(OAUTH_KEY)).toBe("fixture-grant");
      }

      await seedHistory();
      const sync = new SourceSyncer({ root, retainedCommits: retainedCommitsFrom([openRetained]) } as SourceSyncOptions);
      // biome-ignore lint/complexity/useLiteralKeys: Invoke the actual pruning phase without a remote or folder fetch.
      await expect(sync["prune"](SOURCE_ID, CURRENT_PIN, null)).rejects.toThrow();
      expect(await fs.readFile(historical, "utf8")).toBe("{}");
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });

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
      // biome-ignore lint/complexity/useLiteralKeys: Invoke the actual pruning phase without a remote or folder fetch.
      await syncer["prune"](SOURCE_ID, CURRENT_PIN, null);
      await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      for (const entry of [prior, candidate]) {
        expect(await fs.readFile(join(fixture.store.packageDir(entry), AGENT_ASSET), "utf8")).toBe("Retained fixture bytes");
        if (!entry.origin.commit) throw new Error("Expected a retained source pin");
        expect(await fs.readFile(snapshot(entry.origin.commit), "utf8")).toBe("{}");
      }
      await observed.manager.reconcileBundledCredentials("agent-plugin");
      if (held || installed || process.platform === "win32") {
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
