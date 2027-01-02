import { makeTreeWritableSync } from "../../../__tests__/support/tmp-dir-teardown.js";
import "../../../__tests__/support/mutation-admission-mocks.js";
import { promises as fs, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_ASSET, stageAgent } from "../../../__tests__/support/content-evidence-fixture.js";
import { SettingsService } from "../../../data/settings-store.js";
import type { IpcDeps } from "../../../ipc/types.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { ContentStore } from "../store.js";
import { recoveryRuntime, registerSupplementalMutationAdmissionFixture, stagedMessaging } from "../../../__tests__/support/mutation-admission-fixture.js";
import { createContentActivation } from "../../../ipc/domains/marketplace-content.js";
import { repairTestEncryption } from "../../../__tests__/support/package-repair-encryption.js";

describe("boot ledger maintenance", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();
  const windows = process.platform === "win32";
  const steps = ["repair settlement", ...(windows ? ["write-through upgrade", "retained row release"] : [])];

  afterEach(() => vi.unstubAllEnvs());

  it.each(steps)("loads installed content and retries %s after publication fails", async (step) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const makeSettings = () => new SettingsService({ userDataPath: fixture.root, encryption: repairTestEncryption, sealLegacyMarketplace: true });
    const active = (await fixture.store.install(stageAgent())).entry;
    const asset = join(fixture.store.packageDir(active), AGENT_ASSET);
    if (step === "repair settlement") {
      const settings = makeSettings();
      const store = await ContentStore.open({
        root: packages, sharedAuthority: settings, settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
        activation: createContentActivation({ settingsService: settings, getMainWindow: () => null } as IpcDeps),
      });
      const { entry } = await store.install(stagedMessaging());
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
      await authority.writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify({
        ...ledger, version: 3, settingsRepairs: {
          [`${entry.kind}:${entry.name}`]: { installId: entry.origin.installId, journalId: null, before: "a".repeat(64) },
        },
      }));
    } else {
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
      if (step === "write-through upgrade") ledger.selectionPublication = "rename";
      else {
        const retired = (await fixture.store.install(fixture.staged())).entry;
        ledger.retainedEntries = [retired];
        // A previous interrupted release may already have removed the payload.
        makeTreeWritableSync(fixture.store.packageDir(retired));
        await fs.rm(fixture.store.packageDir(retired), { recursive: true });
      }
      await authority.writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify({ ...ledger, legacySettings: {} }));
    }
    const before = readFileSync(ledgerPath, "utf8");
    const replace = authority.writeAuthorityFileAtomicAtPath;
    const failed = vi.fn();
    const writer = vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockImplementation((path, body, selection) => {
      if (path !== ledgerPath || !selection) return replace(path, body, selection);
      return replace(path, body, { ...selection, validate: () => {
        selection.validate();
        failed();
        if (step === "repair settlement") throw new Error("Injected settlement validation failure");
        throw Object.assign(new Error("Injected ledger replacement failure"), { code: "EBUSY" });
      } });
    });
    const boot = async () => {
      const { content, view } = await recoveryRuntime(makeSettings(), packages);
      expect(view.broken).toEqual([]);
      expect((await content.load()).loaded.map(({ entry }) => entry)).toContainEqual(active);
      await expect(fs.readFile(asset, "utf8")).resolves.toBe("Retained fixture bytes");
    };
    try {
      await boot();
      expect(failed).toHaveBeenCalledOnce();
      expect(readFileSync(ledgerPath, "utf8")).toBe(before);
    } finally {
      writer.mockRestore();
    }
    await boot();
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    if (step === "repair settlement") expect(ledger).not.toHaveProperty("settingsRepairs");
    else if (step === "write-through upgrade") expect(ledger.selectionPublication).toBe("write-through");
    else expect(ledger).not.toHaveProperty("retainedEntries");
  });
});
