import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  recoveryRuntime, registerSupplementalMutationAdmissionFixture,
} from "../../../__tests__/support/mutation-admission-fixture.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as windowsRename from "../../../lib/windows-write-through-rename.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { AGENT_NAME, AGENT_ASSET, SOURCE_ID, OAUTH_KEY, ENCRYPTION, observeOAuth, stageAgent } from "../../../__tests__/support/content-evidence-fixture.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";
import { SourceRegistry } from "../../sources/registry.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { ContentLedger, contentLedgerOrigins } from "../ledger.js";
import { digestOf } from "../installed-files.js";
import { ContentStore, type ContentActivation } from "../store.js";

const PRIOR_PIN = "a".repeat(40);
const CURRENT_PIN = "c".repeat(40);

describe("retained source and credential evidence", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();

  it.each(["reset", "remove", "boot-trash"] as const)("retains historical source bytes during %s", async (mode) => {
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const root = join(fixture.root, "marketplaces");
      const options = { root, policy: policySource(policyLoad()) };
      if (mode !== "boot-trash") await fixture.store.install(stageAgent("1.0.0", PRIOR_PIN));
      const registry = await SourceRegistry.open(options);
      await registry.add({ id: SOURCE_ID, url: "https://git.example.test/fixture", origin: "custom", auth: { kind: "none" } });
      await registry.updateState(SOURCE_ID, (state) => ({ ...state, pinnedCommit: CURRENT_PIN }));
      const source = mode === "boot-trash" ? ".trash-fixture-source-0123456789ab" : SOURCE_ID;
      const history = join(root, source, "snapshots", `${PRIOR_PIN}.json`);
      await fs.mkdir(join(history, ".."), { recursive: true });
      await fs.writeFile(history, "independent retained source history");
      if (mode !== "boot-trash") {
        // Keep the current pin readable. A missing current snapshot must stop pruning.
        const current = join(root, source, "snapshots", `${CURRENT_PIN}.json`);
        const origins = contentLedgerOrigins(join(fixture.root, "packages", "ledger.json"), undefined, "retained");
        await expect(origins(SOURCE_ID)).rejects.toThrow("Content provenance unavailable");
        await fs.writeFile(current, "{}");
        const retained = await origins();
        expect(retained).toContainEqual({ kind: "agent-plugin", name: AGENT_NAME, sourceId: SOURCE_ID, commit: PRIOR_PIN });
      }
      if (mode === "reset") await registry.resetLocalData(SOURCE_ID, await registry.readState(SOURCE_ID));
      if (mode === "remove") await registry.remove(SOURCE_ID);
      if (mode === "boot-trash") {
        await fs.rm(join(fixture.root, "packages", "ledger.json"), { force: true });
        await SourceRegistry.open(options);
      }
      expect((await fs.readdir(root)).filter((file) => file.startsWith(".trash-"))).toEqual(mode === "boot-trash" ? [source] : []);
      const after = await fs.readFile(history, "utf8").catch(() => null);
      expect(after).toBe("independent retained source history");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still supplies retained origins when Marketplace initialized its empty work directory", async () => {
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const { entry } = await fixture.store.install(stageAgent("1.0.0", PRIOR_PIN));
      await fs.mkdir(join(fixture.root, "marketplaces", ".work"), { recursive: true });
      const origins = contentLedgerOrigins(join(fixture.root, "packages", "ledger.json"), undefined, "retained");
      await expect(origins()).resolves.toEqual([{ kind: entry.kind, name: entry.name, sourceId: SOURCE_ID, commit: PRIOR_PIN }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a retained grant when the on-disk ledger disappears after runtime publication", async () => {
    if (process.platform === "win32") await fixture.bootStore();
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const packages = join(fixture.root, "packages");
      const ledger = join(packages, "ledger.json");
      await authority.writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [] }));
      await fs.mkdir(join(fixture.root, "config"), { recursive: true, mode: 0o700 });
      const options = { userDataPath: fixture.root, encryption: ENCRYPTION, sealLegacyMarketplace: true };
      const settings = new SettingsService(options);
      const { makeManager, seed, deleteSecret } = observeOAuth(settings, join(fixture.root, "config", "mcp.json"));
      const manager = makeManager();
      const live = await recoveryRuntime(settings, packages, manager);
      await manager.reconcileBundledCredentials("agent-plugin");
      expect(live.content.hasVerifiedInventory()).toBe(true);
      await fs.unlink(ledger);
      await seed();
      await manager.reconcileBundledCredentials("agent-plugin");
      expect.soft(deleteSecret).not.toHaveBeenCalled();
      expect(await settings.getSecret(OAUTH_KEY)).toBe("fixture-grant");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("retired payload and receipt preservation", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();
  it.each(["digest mismatch", "migration refused"] as const)("preserves legacy theme evidence when %s", async (mode) => {
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const packages = join(fixture.root, "packages");
      const path = join(packages, "ledger.json");
      const payload = join(packages, "theme", "fixture-theme", "1.0.0", "theme.json");
      await fs.mkdir(join(payload, ".."), { recursive: true });
      await fs.writeFile(payload, "retained theme payload");
      const theme = { kind: "theme", name: "fixture-theme", version: "1.0.0", origin: {
        sourceId: SOURCE_ID, sourceOrigin: "custom", commit: PRIOR_PIN, packagePath: "theme",
        version: "1.0.0", contentSha256: mode === "digest mismatch" ? "0".repeat(64) : digestOf([{ path: "theme.json", data: Buffer.from("retained theme payload") }]), installedAt: "2026-01-01",
      }};
      await authority.writeAuthorityFileAtomicAtPath(path, JSON.stringify({ version: 1, packages: [theme] }));
      if (mode === "migration refused") {
        await fs.mkdir(join(fixture.root, "marketplaces", ".unattributed"), { recursive: true });
      }
      const activation = fixture.activation as ContentActivation;
      if (mode === "migration refused") {
        const store = await ContentStore.open({ root: packages, activation });
        await expect(store.install(stageAgent())).rejects.toMatchObject({
          code: "PACKAGE_ID_CONFLICT", detail: { reason: "installs-paused" },
        });
      } else {
        await ContentLedger.open(path);
      }
      expect.soft(await fs.readFile(payload, "utf8").catch(() => null)).toBe("retained theme payload");
      const document = JSON.parse(await fs.readFile(path, "utf8"));
      expect(document.packages).toContainEqual(theme);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("immediate retirement", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();

  it.runIf(process.platform === "win32")("keeps the selected payload when write-through replacement fails", async () => {
    await fixture.bootStore();
    const options = { root: join(fixture.root, "packages"), activation: fixture.activation };
    const store = await ContentStore.open(options);
    const { entry } = await store.install(stageAgent());
    const asset = join(store.packageDir(entry), AGENT_ASSET);
    const replace = vi.spyOn(windowsRename, "renameWindowsFileThrough")
      .mockImplementationOnce(() => { throw new Error("Injected write-through replacement failure"); });
    try {
      await expect(store.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY))
        .rejects.toThrow("Injected write-through replacement failure");
      expect(replace).toHaveBeenCalledOnce();
      expect(store.list()).toEqual([entry]);
      expect((await ContentStore.open(options)).list()).toEqual([entry]);
      await expect(fs.readFile(asset, "utf8")).resolves.toBe("Retained fixture bytes");
    } finally {
      replace.mockRestore();
    }
  });

  it("keeps the departing payload if ledger authority vanishes after selection and before inline cleanup", async () => {
    vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const root = join(fixture.root, "packages");
      const ledger = join(root, "ledger.json");
      const activation: ContentActivation = {
        ...fixture.activation,
        async deactivate(_entry, _content, _dir, select) {
          await select?.();
          await fs.unlink(ledger);
          return undefined;
        },
      };
      const store = await ContentStore.open({ root, activation });
      const { entry } = await store.install(stageAgent());
      const asset = join(store.packageDir(entry), AGENT_ASSET);
      await expect(store.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY)).resolves.toEqual(entry);
      await expect(fs.readFile(asset, "utf8")).resolves.toBe("Retained fixture bytes");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
