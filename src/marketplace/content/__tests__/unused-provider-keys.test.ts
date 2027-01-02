import { PROVIDER_PRESET, registerMutationAdmissionFixture, reopenRecovery, stagedProvider } from "../../../__tests__/support/mutation-admission-fixture.js";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { createNodeSecretEncryption } from "../../../data/node-secret-encryption.js";
import { SecretDocumentStore, type SecretEncryption, type SecretPolicy } from "../../../data/secret-document-store.js";
import { SettingsService } from "../../../data/settings-store.js";
import { createContentActivation } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { resolveConfigurationFile } from "../../../shared/ave-home-configuration-access.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { ContentStore } from "../store.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

const warnings = vi.hoisted((): unknown[][] => []);
vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  return { ...actual, createLogger: (name: string) => {
    const logger = actual.createLogger(name);
    if (name === "settings") logger.warn = (...args: unknown[]) => { warnings.push(args); };
    return logger;
  } };
});

const fixture = registerMutationAdmissionFixture();
const OTHER_PRESET = { ...PROVIDER_PRESET, providerId: "fixture-other", label: "Fixture Other", baseUrl: "https://other.example.test/v1" };
const MOVED_PRESET = { ...PROVIDER_PRESET, baseUrl: "https://moved.example.test/v1" };
const KEY = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
const OTHER_KEY = marketplaceProviderPresetSecretKey(OTHER_PRESET.providerId);

const keychainInMemory: SecretEncryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret",
  encryptStringAsync: async (value) => Buffer.from(`sealed:${value}`),
  decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString("utf8").slice("sealed:".length) }),
};
function externalKey(): SecretEncryption {
  const path = join(fixture.fixtureRoot, "external-key");
  writeFileSync(path, randomBytes(32), { mode: 0o600 });
  return createNodeSecretEncryption(path);
}

let settingsFile: string;
let encryption: SecretEncryption;
let secretPolicy: SecretPolicy;
beforeEach(() => {
  encryption = unavailableSecretEncryption;
  secretPolicy = "development";
  warnings.length = 0;
  fixture.bootFixture();
  settingsFile = seedableSettingsFile();
});

const options = () => ({ userDataPath: fixture.root, encryption, secretPolicy });
const start = () => reopenRecovery(options(), join(fixture.root, "packages"));
const remove = (content: ContentStore, id = PROVIDER_PRESET.providerId) => content.uninstall("provider", id, EMPTY_MARKETPLACE_POLICY);
function editMarketplace(edit: (marketplace: Record<string, Record<string, unknown>>) => void): void {
  const document = JSON.parse(readFileSync(settingsFile, "utf8"));
  edit(document.marketplace);
  writeFileSync(settingsFile, JSON.stringify(document));
}
/** The entry names in the made-up secret document, without their values. */
function storedNames(): string[] {
  const document = JSON.parse(readFileSync(resolveConfigurationFile(join(fixture.root, "ave-secrets.json")), "utf8")) as { entries: object };
  return Object.keys(document.entries).sort();
}
async function installWithKey(app: Awaited<ReturnType<typeof start>>, preset = PROVIDER_PRESET, version = "1.0.0", value = "made-up-key", sourceId = "fixture"): Promise<string> {
  const staged = stagedProvider(preset, version);
  staged.plan.sourceId = sourceId;
  const { entry } = await app.content.install(staged, { switchSource: true });
  const key = marketplaceProviderPresetSecretKey(preset.providerId);
  await app.settings.setSecret(key, value);
  return `${key}.${entry.settingsBinding?.credentialRevision}`;
}
/** The removal is saved, but Ave ends or fails before the key is deleted. */
async function removeWithoutDelete(content: ContentStore): Promise<void> {
  const failing = vi.spyOn(SecretDocumentStore.prototype, "delete")
    .mockRejectedValue(Object.assign(new Error("made-up-key leaked"), { code: "EIO" }));
  try { await remove(content); }
  finally { failing.mockRestore(); }
}

describe("stored keys of removed marketplace providers", () => {
  it.each([
    ["a system keychain", "packaged", () => keychainInMemory],
    ["development storage", "development", () => unavailableSecretEncryption],
    ...(process.platform === "win32" ? [] : [["an external key", "packaged", externalKey] as const]),
  ] as const)("deletes only the removed provider's key from %s", async (_name, policy, create) => {
    encryption = create();
    secretPolicy = policy;
    const app = await start();
    const removed = await installWithKey(app);
    const kept = await installWithKey(app, OTHER_PRESET, "1.0.0", "other-made-up-key");
    expect(storedNames()).toEqual([kept, removed].sort());

    await remove(app.content);

    expect(storedNames()).toEqual([kept]);
    const next = await start();
    expect(await next.settings.getSecret(OTHER_KEY)).toBe("other-made-up-key");
    expect(warnings).toEqual([]);
  });

  it.each([
    ["the removal is selected", () => {}],
    ["the settings select nothing", () => editMarketplace((marketplace) => { delete marketplace.contentSelections; })],
  ])("deletes the key at the next start when only the removal was saved and %s", async (_name, edit) => {
    const app = await start();
    const removed = await installWithKey(app);

    await removeWithoutDelete(app.content);

    expect(app.settings.getSaved("marketplace").installedProviderPresets).toEqual([]);
    expect(storedNames()).toEqual([removed]);
    expect(warnings).toEqual([[expect.any(String), "EIO"]]);
    edit();
    await start();
    expect(storedNames()).toEqual([]);
  });

  it("deletes the removed install's key and keeps the one entered after a reinstall", async () => {
    const app = await start();
    await installWithKey(app);
    await removeWithoutDelete(app.content);
    const current = await installWithKey(app, PROVIDER_PRESET, "1.0.0", "second-made-up-key");
    expect(storedNames()).toHaveLength(2);

    const next = await start();

    expect(storedNames()).toEqual([current]);
    expect(await next.settings.getSecret(KEY)).toBe("second-made-up-key");
  });

  it.each(["fixture", "second-marketplace"])("deletes the key of an address the provider no longer uses after an update from %s", async (sourceId) => {
    const app = await start();
    await installWithKey(app);
    const current = await installWithKey(app, MOVED_PRESET, "2.0.0", "moved-made-up-key", sourceId);
    expect(storedNames()).toHaveLength(2);

    const next = await start();

    expect(storedNames()).toEqual([current]);
    expect(await next.settings.getSecret(KEY)).toBe("moved-made-up-key");
  });

  it.each(["fixture", "second-marketplace"])("keeps the key through an update at the same address from %s", async (sourceId) => {
    const app = await start();
    await installWithKey(app);
    const update = stagedProvider(PROVIDER_PRESET, "2.0.0");
    update.plan.sourceId = sourceId;
    await app.content.install(update, { switchSource: true });

    const next = await start();

    expect(await next.settings.getSecret(KEY)).toBe("made-up-key");
  });

  it("keeps the key when the removal is refused", async () => {
    const app = await start();
    await installWithKey(app);
    await expect(app.content.uninstall("provider", PROVIDER_PRESET.providerId, EMPTY_MARKETPLACE_POLICY, undefined, () => {
      if (app.content.list().length > 0 && JSON.parse(readFileSync(join(fixture.root, "packages", "ledger.json"), "utf8")).settingsRevisions.length > 1) {
        throw new Error("removal refused");
      }
    })).rejects.toThrow("removal refused");

    const next = await start();

    expect(await next.settings.getSecret(KEY)).toBe("made-up-key");
  });

  it.each<[string, () => string, boolean]>([
    ["is damaged", () => "{ damaged", true],
    ["lists providers that cannot be read", () => JSON.stringify({ marketplace: { installedProviderPresets: [{}] } }), true],
    ["has key references that cannot be read", () => JSON.stringify({ marketplace: { contentProviderKeyRevisions: { [PROVIDER_PRESET.providerId]: 1 } } }), true],
    ["names the key", () => readFileSync(settingsFile, "utf8"), true],
    ["names other keys only", () => JSON.stringify({ marketplace: { installedProviderPresets: [PROVIDER_PRESET] } }), false],
  ])("respects a settings copy that %s", async (_name, body, keeps) => {
    const app = await start();
    const removed = await installWithKey(app);
    writeFileSync(`${settingsFile}.corrupt-fixture.bak`, body());

    await remove(app.content);
    await start();

    expect(storedNames()).toEqual(keeps ? [removed] : []);
  });

  it.each([
    ["the settings are missing", () => rmSync(settingsFile)],
    ["the settings are damaged", () => writeFileSync(settingsFile, "{ damaged")],
    ["the settings hold key references that cannot be read", () => editMarketplace((marketplace) => { marketplace.contentProviderKeyRevisions = { [OTHER_PRESET.providerId]: 1 }; })],
    ["another provider is withheld", () => editMarketplace((marketplace) => { marketplace.contentSelections[`provider:${OTHER_PRESET.providerId}`] = randomUUID(); })],
    ["the list of installs is missing", () => rmSync(join(fixture.root, "packages", "ledger.json"))],
    ["the list of installs is damaged", () => writeFileSync(join(fixture.root, "packages", "ledger.json"), "{ damaged")],
  ])("keeps every key while %s", async (_name, damage) => {
    const app = await start();
    const removed = await installWithKey(app);
    await removeWithoutDelete(app.content);
    damage();

    await start().catch(() => undefined);

    expect(storedNames()).toEqual([removed]);
  });

  it("keeps the key for older settings put back before it was deleted", async () => {
    const app = await start();
    await installWithKey(app);
    const older = readFileSync(settingsFile);
    await removeWithoutDelete(app.content);
    writeFileSync(settingsFile, older);

    const next = await start();

    expect(await next.settings.getSecret(KEY)).toBe("made-up-key");
  });

  it("keeps the key for older settings put back while the app runs", async () => {
    const app = await start();
    const key = await installWithKey(app);
    const older = readFileSync(settingsFile);
    await installWithKey(app, MOVED_PRESET, "2.0.0", "moved-made-up-key");
    writeFileSync(settingsFile, older);

    await app.settings.deleteUnusedProviderKeys();

    expect(storedNames()).toContain(key);
  });

  it.each([true, false])("deletes the key of a removed provider that stays selected for chats (deleted by the removal: %s)", async (finished) => {
    const app = await start();
    const key = await installWithKey(app);
    await app.settings.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: PROVIDER_PRESET.providerId } });

    if (finished) await remove(app.content);
    else await removeWithoutDelete(app.content);
    expect(storedNames()).toEqual(finished ? [] : [key]);
    const next = await start();

    expect(next.settings.getSaved("llm")).toMatchObject({ provider: "openai-compatible", marketplaceProviderPresetId: PROVIDER_PRESET.providerId });
    expect(storedNames()).toEqual([]);
  });

  it("leaves providers with similar ids alone", async () => {
    const app = await start();
    await installWithKey(app);
    const similar: string[] = [];
    for (const providerId of ["fixture", "fixture-router-eu", "my-fixture-router"]) {
      similar.push(await installWithKey(app, { ...OTHER_PRESET, providerId }));
    }

    await remove(app.content);
    expect(storedNames()).toEqual([...similar].sort());
    await start();

    expect(storedNames()).toEqual([...similar].sort());
  });

  it("keeps the plain key of a provider adopted from earlier settings until it is removed", async () => {
    const earlier = new SettingsService(options());
    await earlier.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await earlier.setSecret(KEY, "made-up-key");
    const app = await start();
    await app.content.install(stagedProvider(), { adopt: true });
    expect(app.settings.getSaved("marketplace").contentProviderKeyRevisions).toBeUndefined();

    const next = await start();

    expect(storedNames()).toEqual([KEY]);
    expect(await next.settings.getSecret(KEY)).toBe("made-up-key");
    await remove(next.content);
    expect(storedNames()).toEqual([]);
  });

  it.each(["remove", "reinstall"])("keeps an earlier key when a lost list of installs is repaired by %s", async (repair) => {
    const app = await start();
    await app.content.install(stagedProvider());
    const packages = join(fixture.root, "packages");
    editMarketplace((marketplace) => {
      for (const field of ["contentSelections", "contentProviderKeyRevisions", "installedProviderPresets"]) delete marketplace[field];
    });
    rmSync(join(packages, "ledger.json"));
    await new SecretDocumentStore({ path: join(fixture.root, "ave-secrets.json"), encryption, policy: secretPolicy }).set(KEY, "made-up-key");
    const held = await start();
    expect(storedNames()).toEqual([KEY]);
    const staged = stagedProvider();
    const mend = () => repair === "remove" ? remove(held.content)
      : held.content.install(staged, { switchSource: true, repair: true, assertConsent: () => {} });
    // A removal takes the left-over files with it. A reinstall waits until they are gone.
    if (repair === "reinstall") {
      await expect(mend()).rejects.toThrow("recovery");
      renameSync(join(packages, "provider"), join(fixture.fixtureRoot, "retained-provider"));
    }

    await mend();
    const next = await start();
    expect(next.content.list()).toHaveLength(repair === "remove" ? 0 : 1);
    if (repair === "reinstall") await remove(next.content);
    await start();

    expect(storedNames()).toEqual([KEY]);
  });

  it.skipIf(process.platform === "win32").each([true, false])("keeps a key stored before installs had their own until its provider is removed (updated first: %s)", async (updates) => {
    const earlier = new SettingsService(options());
    const store = await ContentStore.open({
      root: join(fixture.root, "packages"), activation: createContentActivation({ settingsService: earlier } as IpcDeps),
    });
    await store.install(stagedProvider());
    await earlier.setSecret(KEY, "made-up-key");
    const app = await start();
    if (updates) await app.content.install(stagedProvider(PROVIDER_PRESET, "2.0.0"));
    const updated = await start();
    expect(storedNames()).toEqual([KEY]);
    expect(await updated.settings.getSecret(KEY)).toBe("made-up-key");

    await remove(updated.content);

    expect(storedNames()).toEqual([]);
  });
});
