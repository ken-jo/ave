import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  recoveryRuntime, registerMutationAdmissionFixture, stagedMessaging,
} from "../../../__tests__/support/mutation-admission-fixture.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { AGENT_NAME, AGENT_ASSET, SOURCE_ID, OAUTH_KEY, ENCRYPTION, observeOAuth, stageAgent } from "../../../__tests__/support/content-evidence-fixture.js";
import { MARKETPLACE_ELIGIBLE_LLM_VENDOR_IDS } from "../../../shared/llm-vendor-defaults.js";
import { contentInstallRecords } from "../../app/ports.js";
import { revocationFeed } from "../../app/revocations.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { SourceSyncer, type SourceSyncOptions } from "../../sources/sync.js";
import { contentLedgerOrigins } from "../ledger.js";

const PRIOR_PIN = "a".repeat(40);
const CURRENT_PIN = "c".repeat(40);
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

describe("content absence across observers", () => {
  withSourceHostResources();
  const fixture = registerMutationAdmissionFixture();
  const cuts = ["before-bootstrap", "after-seal", "after-store-open"] as const;
  const cases = [...payloads, { shape: "source-history" }, { shape: "source-state" }, { shape: "oauth-only" }].flatMap((evidence) =>
    cuts.map((cut) => ({ evidence, shape: evidence.shape, cut })));

  it.each(cases)("withholds $shape evidence discovered $cut", async ({ evidence, cut }) => {
    if (process.platform === "win32") fixture.bootFixture();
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
      await expect((sync as unknown as { prune(id: string, pin: string, prev: null): Promise<void> }).prune(SOURCE_ID, CURRENT_PIN, null)).rejects.toThrow();
      expect(await fs.readFile(historical, "utf8")).toBe("{}");
    } finally {
      if (process.platform !== "win32") vi.unstubAllEnvs();
    }
  });
});
