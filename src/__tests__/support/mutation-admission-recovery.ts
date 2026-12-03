import { contentInstallRecords } from "../../marketplace/app/ports.js";
import { readdir, rm } from "node:fs/promises";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as storeModule from "../../marketplace/content/store.js";
import * as ledgerModule from "../../marketplace/content/ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../marketplace/sources/policy.js";
import { SettingsService, settingsFilePath } from "../../data/settings-store.js";
import { unavailableSecretEncryption } from "./host-runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { deferred } from "./deferred.js";
import * as homeAuthority from "../../shared/ave-home-authority.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { createContentActivation } from "../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../ipc/types.js";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { PROVIDER_PRESET, reopenRecovery, recoveryRuntime, retainProvider, stagedMessaging, stagedProvider, registerMutationAdmissionFixture } from "./mutation-admission-fixture.js";

const { ContentStore } = storeModule;

const RECOVERY_INVARIANT = "an absent ledger with a retained payload is never stuck: either the content is selected, or a keyed recovery notice appears and remove and reinstall both work";
// U-late produces U when the final protected readback declines, covered by the pending exact removal fixture.
const RECOVERY_SOURCES = [
  { source: "R0", marker: "absent" }, { source: "RT", marker: "true" },
  { source: "RK", marker: "keys" }, { source: "RI", marker: "invalid" },
  { source: "M", marker: "absent" }, { source: "U", marker: "absent" },
  { source: "A", marker: "absent" }, { source: "W", marker: "absent" },
] as const;
const RECOVERY_SELECTORS = ["absent", "null", "current UUID", "older UUID", "unreadable"] as const;
const RECOVERY_PAYLOADS = ["absent", "valid name", "invalid name"] as const;
const RECOVERY_RECORDS = ["absent", "present", "unreadable"] as const;
const BOOT_ONLY_RESTART = "clear payload + restart without an intervening save";
const RECOVERY_STEPS = ["boot", "save", "clear payload + restart", "remove", "reinstall", BOOT_ONLY_RESTART] as const;
const recoverySeeds = RECOVERY_SOURCES.filter(({ source }) => source === "R0" || source === "RT" || source === "RK").flatMap(({ marker }) =>
  RECOVERY_SELECTORS.filter((selector) => selector !== "unreadable").flatMap((selector) =>
    RECOVERY_PAYLOADS.map((payload) => {
      const review = marker === "absent" && selector === "absent" && payload === "valid name" ? "review13 P1-a"
        : marker === "true" && selector === "null" && payload === "valid name" ? "review13 P1-b"
          : marker === "keys" && selector === "older UUID" && payload === "valid name" ? "review13 P2" : "matrix";
      return { marker, selector, payload, review };
    }),
  ),
);
const recoveryCells = RECOVERY_SOURCES.flatMap(({ source, marker }) =>
  RECOVERY_SELECTORS.flatMap((selector) => RECOVERY_PAYLOADS.flatMap((payload) =>
    RECOVERY_STEPS.flatMap((step) => RECOVERY_RECORDS.map((record) => {
      const excluded = source === "U" && selector !== "unreadable" ? "the settings input yields no selector"
        : (source === "A" || source === "M") && selector !== "absent" ? "settings are absent at the initial read"
          : source !== "U" && selector === "unreadable" ? "readable or absent settings cannot yield an unreadable selector"
            : source === "A" && payload === "absent" && record === "absent" ? "the clean missing source schedules no guarded write"
              : undefined;
      const id = `source=${source} selector=${selector} payload=${payload} step=${step} record=${record}`;
      const original = record === "absent" && recoverySeeds.find((seed) =>
        seed.marker === marker && seed.selector === selector && seed.payload === payload
        && (source === "R0" || source === "RT" || source === "RK"));
      return { id, source, marker, selector, payload, step, record, excluded, original, review: original ? original.review : "matrix" };
    })),
  )),
);


type MutationAdmissionFixture = ReturnType<typeof registerMutationAdmissionFixture>;
type RecoverySource = typeof RECOVERY_SOURCES[number]["source"];
type RecoveryRecord = typeof RECOVERY_RECORDS[number];
type RecoveryPhase = "boot" | "write";
type RecoverySelectors = "uuid" | "without-uuid";

async function checkRecoverySource(
  fixture: MutationAdmissionFixture,
  { source, selector, payload, record, step }: typeof recoveryCells[number],
  variant?: { marker: unknown },
) {
  fixture.bootFixture();
  const { root } = fixture;
  const packages = join(root, "packages");
  const ledgerPath = join(packages, "ledger.json");
  const path = settingsFilePath(root);
  const recordPath = join(packages, "recovery-identities.json");
  const recordKey = "provider:other-router";
  const corruptRecord = '{"version":1,"keys":["invalid"]}';
  if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [recordKey] });
  if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, corruptRecord);
  const provider = stagedProvider();
  const messaging = stagedMessaging();
  const providerKey = `provider:${provider.plan.name}`;
  const messagingKey = `messaging-connection:${messaging.plan.name}`;
  const markerKey = "provider:marker-router";
  const hasSelector = selector !== "absent" && selector !== "unreadable";
  const marker = variant ? variant.marker
    : source === "RT" ? true : source === "RK" ? [markerKey] : source === "RI" ? { "invalid": null } : undefined;
  const readable = Buffer.from(JSON.stringify({
    appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
    features: { onboardingCompleted: false, pluginWorkerConfinement: false },
    marketplace: hasSelector ? { contentSelections: { [messagingKey]: selector === "null" ? null : randomUUID() } } : undefined,
    marketplaceContentRecoveryRequired: marker,
  }));
  const corrupt = Buffer.from("{invalid JSON");
  if (source !== "M" && source !== "A") await fs.writeFile(path, source === "U" ? corrupt : readable);
  const payloadName = payload === "invalid name" ? "Invalid Name" : provider.plan.name;
  const payloadDir = join(packages, "provider", payloadName);
  if (payload !== "absent") await retainProvider(packages, payloadName);
  const keys = [
    ...(payload === "valid name" ? [providerKey] : []),
    ...(record === "present" ? [recordKey] : []),
    ...(hasSelector ? [messagingKey] : []),
    ...(source === "RK" ? [markerKey] : []),
  ].sort();
  const assertRecord = (expected: string[]) => {
    const input = homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true });
    if (record === "unreadable") expect(input).toMatchObject({ status: "trusted", bytes: Buffer.from(corruptRecord) });
    else if (expected.length || keys.length || record === "present") {
      expect(input).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: expected })) });
    } else expect(input.status).toBe("absent");
  };
  const options = { userDataPath: root, encryption: unavailableSecretEncryption };
  const release = deferred<void>();
  const entered = deferred<void>();
  const holdDirectory = windowsPathFacts.holdWindowsDirectory;
  const startupHold = source === "A" ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory")
    .mockImplementationOnce(async (dir) => {
      entered.resolve();
      await release.promise;
      return holdDirectory(dir);
    }) : undefined;
  const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
  let first: Awaited<ReturnType<typeof reopenRecovery>>;
  try {
    first = await reopenRecovery(options, packages);
    expect(first.content.list()).toEqual([]);
    expect(contentInstallRecords(first.content).map(({ kind, name }) => `${kind}:${name}`).sort()).toEqual(keys);
    expect(contentInstallRecords(first.content).every(({ sourceId }) => sourceId === null)).toBe(true);
    if (keys.length) expect(first.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
    else if (payload !== "absent" || record === "unreadable" || source === "RT") expect(first.view.marketplaceRecoveryPackages).toEqual([]);
    assertRecord(keys);
    if (startupHold) {
      const attempted = payload === "absent" ? first.settings.patch({ features: { onboardingCompleted: true } })
        : commit.mock.results[0]?.value;
      await entered.promise;
      expect(startupHold).toHaveBeenCalledWith(root);
      await fs.writeFile(path, readable);
      release.resolve();
      await expect(attempted).rejects.toThrow("Settings changed during recovery");
      expect(readFileSync(path)).toEqual(readable);
    } else {
      await commit.mock.results[0]?.value;
    }
  } finally {
    release.resolve();
    commit.mockRestore();
    startupHold?.mockRestore();
  }
  const before = existsSync(path) ? readFileSync(path) : undefined;
  if (source === "W") {
    const fail = new Error("Settings publication failed");
    const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
    const write = homeAuthority.writeAveHomeAuthorityFile;
    const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      if (args[0] === path) throw fail;
      return replace(...args);
    });
    const ordinary = vi.spyOn(homeAuthority, "writeAveHomeAuthorityFile").mockImplementation((...args) => {
      if (args[0] === path) throw fail;
      return write(...args);
    });
    try {
      await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(fail);
      expect(readFileSync(path)).toEqual(before);
      assertRecord(keys);
    } finally {
      guarded.mockRestore();
      ordinary.mockRestore();
    }
  } else if (source !== "A" && (step === "save" || step === "clear payload + restart")) {
    if (source === "RI" && !keys.length && payload === "absent" && record !== "unreadable") {
      await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow("recovery");
    } else {
      await first.settings.patch({ features: { onboardingCompleted: true } });
    }
    assertRecord(keys);
    if (source === "U") {
      const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
      expect(backups.map((name) => readFileSync(join(root, name)))).toEqual([corrupt]);
    }
  }
  const target = hasSelector ? messaging : payload === "valid name" ? provider
    : stagedProvider({ ...PROVIDER_PRESET, providerId: source === "RK" ? "marker-router" : "other-router" });
  const { kind, name } = target.plan;
  const targetKey = `${kind}:${name}`;
  const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(target)));
  const action = (boot: typeof first) => step === "remove"
    ? boot.content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY)
    : boot.content.install(target, { switchSource: true, repair: true, assertConsent: consent });
  const repair = step === "remove" || step === "reinstall";
  if (repair && keys.includes(targetKey) && payload !== "absent") {
    await expect(action(first)).rejects.toThrow("recovery");
    expect(consent).not.toHaveBeenCalled();
  }
  const moved = join(root, "retained-evidence");
  const movedPayload = payload !== "absent" && (repair || step === BOOT_ONLY_RESTART || step === "clear payload + restart");
  if (movedPayload) await fs.rename(payloadDir, moved);
  if (repair && keys.includes(targetKey) && (source === "U" || source === "A" || record === "unreadable")) {
    await expect(action(first)).rejects.toThrow(/recovery|identities/iu);
    expect(existsSync(ledgerPath)).toBe(false);
    if (source === "U") {
      expect(readFileSync(path)).toEqual(corrupt);
      await fs.rename(path, `${path}.retained`);
      await fs.writeFile(path, readable);
    } else if (source === "A") expect(readFileSync(path)).toEqual(readable);
  }
  const next = await reopenRecovery(options, packages);
  expect(next.content.list()).toEqual([]);
  if (record !== "unreadable") {
    expect(contentInstallRecords(next.content).map((entry) => `${entry.kind}:${entry.name}`).sort()).toEqual(keys);
    if (repair && keys.includes(targetKey)) {
      await action(next);
      const active = next.settings.getSavedMarketplaceContentSelection();
      const { settingsRevisions: [revision], settingsRepairs } = JSON.parse(readFileSync(ledgerPath, "utf8"));
      expect(active).toMatchObject({ status: "verified", selections: { [targetKey]: revision.origin.installId } });
      expect(revision.settingsBinding?.removed).toBe(step === "remove" ? true : undefined);
      expect(revision.settingsBinding).not.toHaveProperty("predecessor");
      if (step === "reinstall") expect(consent).toHaveBeenCalled();
      if (source === "A") expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(false);
      // The repair fence retains the key while its exact selector resolves it.
      expect(settingsRepairs[targetKey]).toMatchObject({ installId: revision.origin.installId });
      assertRecord(keys);
      const reopened = await reopenRecovery(options, packages);
      expect(reopened.view.marketplaceRecoveryPackages?.toSorted() ?? []).toEqual(keys.filter((key) => key !== targetKey));
    } else assertRecord(keys);
  }
  if (movedPayload) expect(readFileSync(join(moved, "1.0.0", "provider.json"), "utf8")).toBe("retained evidence");
  if (source === "U" && repair && keys.includes(targetKey)) expect(readFileSync(`${path}.retained`)).toEqual(corrupt);
}

async function checkRecoveryMatrix(
  fixture: MutationAdmissionFixture,
  { marker, selector, payload, review }: typeof recoverySeeds[number],
  step: typeof RECOVERY_STEPS[number],
  sameBoot = false,
  legacy = false,
  missingFileAction?: "remove" | "reinstall",
) {
  fixture.bootFixture();
  const { root } = fixture;
  const packageRoot = join(root, "packages");
  const ledgerPath = join(packageRoot, "ledger.json");
  const path = settingsFilePath(root);
  const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
  const initial = new SettingsService(options);
  const provider = stagedProvider();
  const chat = stagedMessaging();
  const other = stagedProvider({ ...PROVIDER_PRESET, providerId: "marker-router" });
  const selectorPackage = review === "review13 P1-b" ? provider : chat;
  const markerPackage = review === "review13 P2" ? provider : other;
  const keyOf = ({ plan }: storeModule.StagedContent) => `${plan.kind}:${plan.name}`;
  const selectorKey = keyOf(selectorPackage);
  const markerKey = keyOf(markerPackage);
  const secretKey = marketplaceProviderPresetSecretKey(provider.plan.name);
  const secrets = join(root, "config", "ave-secrets.json");
  const saved = await initial.patch({ features: { onboardingCompleted: false } });
  await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
  await initial.setSecret(secretKey, "retained-provider-key");
  expect(await initial.getSecret(secretKey)).toBe("retained-provider-key");
  const secretBytes = readFileSync(secrets);

  let fixtureId: string | undefined;
  const setup = join(root, "setup-packages");
  let matchingPayload: string | undefined;
  if (selector.endsWith("UUID")) {
    const active = await ContentStore.open({
      root: packageRoot, activation: createContentActivation({ settingsService: initial, getMainWindow: () => null } as IpcDeps),
      settingsSelections: () => initial.getSavedMarketplaceContentSelection(),
    });
    const { entry } = await active.install(selectorPackage);
    fixtureId = entry.origin.installId;
    expect(fixtureId).toBeDefined();
    expect(initial.getSavedMarketplaceContentSelection()).toMatchObject({ selections: { [selectorKey]: fixtureId } });
    if (selector === "older UUID") {
      await active.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY);
      expect(initial.getSavedMarketplaceContentSelection()).not.toMatchObject({ selections: { [selectorKey]: fixtureId } });
    } else if (marker === "absent" && payload === "valid name") matchingPayload = entry.origin.payloadDir;
    await fs.rename(packageRoot, setup);
  }

  const priorMarker = marker === "keys" ? { [markerKey]: randomUUID() } : {};
  const selections = selector === "absent" ? undefined : { [selectorKey]: fixtureId ?? null };
  const original = Buffer.from(JSON.stringify({
    ...saved,
    marketplace: {
      ...saved.marketplace,
      installedProviderIds: [],
      installedProviderPresets: legacy ? [PROVIDER_PRESET] : [],
      installedMessagingConnections: legacy && chat.content.kind === "messaging-connection" ? [chat.content.connection] : [],
      contentSelections: selections,
    },
    marketplaceContentRecoveryRequired: marker === "keys" ? priorMarker : marker === "true" ? true : undefined,
  }));
  await fs.writeFile(path, original);
  if (missingFileAction) await rm(path);
  if (!selections) expect(JSON.parse(original.toString()).marketplace).not.toHaveProperty("contentSelections");

  const payloadPackage = matchingPayload ? selectorPackage : provider;
  const payloadName = payload === "invalid name" ? "Invalid Name" : payloadPackage.plan.name;
  const packageDir = join(packageRoot, payloadPackage.plan.kind, payloadName);
  const [file] = payloadPackage.files;
  if (!file) throw new Error("Expected fixture payload");
  let evidenceFile = join(payloadPackage.plan.version, file.path);
  if (payload === "valid name" && matchingPayload) {
    evidenceFile = join(".installs", fixtureId ?? "", file.path);
    const target = join(packageDir, evidenceFile);
    await fs.mkdir(join(packageDir, ".installs"), { recursive: true });
    await fs.cp(join(setup, matchingPayload), join(packageDir, ".installs", fixtureId ?? ""), { recursive: true });
    expect(readFileSync(target)).toEqual(file.data);
  } else if (payload !== "absent") {
    await fs.mkdir(join(packageDir, payloadPackage.plan.version), { recursive: true });
    await fs.writeFile(join(packageDir, evidenceFile), file.data);
  }

  const expected = new Map<string, string | null>(Object.entries(priorMarker));
  for (const key of [
    ...(selections ? [selectorKey] : []),
    ...(payload === "valid name" ? [keyOf(payloadPackage)] : []),
    ...(legacy ? [keyOf(provider), keyOf(chat)] : []),
  ]) if (!expected.has(key)) expected.set(key, null);
  const keys = [...expected.keys()].sort();
  const held = payload !== "absent";
  const absentControl = !held && marker === "absent" && !selections;
  const notice = absentControl ? undefined : keys;
  const expectedMarker = keys.length ? Object.fromEntries(expected)
    : absentControl ? undefined : true;
  const observe = async (boot: Awaited<ReturnType<typeof reopenRecovery>>, retained: boolean) => {
    expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(notice);
    const view = boot.settings.getSavedMarketplaceContentSelection();
    if (!absentControl) {
      expect(view.status).toBe(retained || !keys.length ? "unavailable" : "verified");
      expect(view.status !== "missing" && [...view.repair?.keys() ?? []].sort()).toEqual(keys);
      if (view.status === "unavailable") expect(view.retainedPayload).toBe(retained ? true : undefined);
    }
    expect(contentInstallRecords(boot.content).map((entry) => `${entry.kind}:${entry.name}`).sort()).toEqual(keys);
    expect(contentInstallRecords(boot.content).every((entry) => entry.sourceId === null)).toBe(true);
    expect(contentInstallRecords(boot.content).every((entry) => entry.held === true)).toBe(true);
    expect((await boot.content.load()).loaded).toEqual([]);
    expect(await boot.content.sweep()).toEqual([]);
    expect(boot.settings.getSaved("marketplace")).toMatchObject({
      installedProviderIds: [], installedProviderPresets: [], installedMessagingConnections: [],
    });
    expect(boot.settings.get("marketplace")).toEqual(boot.settings.getSaved("marketplace"));
    expect(await boot.settings.getSecret(secretKey)).toBeNull();
    expect(await boot.settings.hasStoredSecret(secretKey)).toBe(false);
  };

  expect(homeTrust.readAveHomeInputSync(ledgerPath, { requireRegularFile: true }).status).toBe("absent");
  const bootWrites = missingFileAction ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory") : undefined;
  let bootWriteStarted = false;
  const first = await reopenRecovery(options, packageRoot).finally(() => {
    bootWriteStarted = bootWrites?.mock.calls.some(([dir]) => dir === root) ?? false;
    bootWrites?.mockRestore();
  });
  const recordPath = join(packageRoot, "recovery-identities.json");
  const readRecord = () => homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true });
  if (keys.length) {
    expect(readRecord()).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys })) });
  }
  const retained = join(root, "retained-evidence");
  if (step === BOOT_ONLY_RESTART) {
    await observe(first, held);
    // Wait for the automatic write when one was scheduled. The missing-file regression reaches the restart even if none ran.
    if (held && missingFileAction && bootWriteStarted) {
      await expect.poll(() => existsSync(path) && JSON.parse(readFileSync(path, "utf8")).marketplaceContentRecoveryRequired,
        { timeout: 15_000 }).toEqual(expectedMarker);
    }
    if (held) {
      expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
      await fs.rename(packageDir, retained);
    }
    const restarted = await reopenRecovery(options, packageRoot);
    if (!keys.length && marker === "absent") {
      expect(restarted.view.marketplaceRecoveryPackages).toBeUndefined();
      expect(contentInstallRecords(restarted.content)).toEqual([]);
    } else {
      await observe(restarted, false);
    }
    expect(restarted.settings.getSaved("features")?.onboardingCompleted).not.toBe(true);
    expect(readFileSync(secrets)).toEqual(secretBytes);
    if (held) expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
    if (missingFileAction) {
      expect((await readdir(root)).filter((name) => name.endsWith(".bak"))).toEqual([]);
      expect(existsSync(ledgerPath)).toBe(false);
      const probe = vi.spyOn(ledgerModule.ContentLedger.prototype, "refreshMissingInventory");
      try {
        const { kind, name } = provider.plan;
        if (missingFileAction === "remove") {
          await restarted.content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY);
        } else {
          await expect(restarted.content.install(provider, { switchSource: true })).rejects.toThrow("requires an admitted repair");
          probe.mockClear();
          const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
          await restarted.content.install(provider, { switchSource: true, repair: true, assertConsent: consent });
          expect(consent).toHaveBeenCalled();
        }
        expect(probe.mock.calls).toHaveLength(1);
        const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
        expect(ledger.settingsRevisions).toHaveLength(1);
        expect(ledger.settingsRevisions[0].settingsBinding).not.toHaveProperty("predecessor");
        expect(ledger.settingsRevisions[0].settingsBinding.removed).toBe(missingFileAction === "remove" ? true : undefined);
        expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
      } finally {
        probe.mockRestore();
      }
    }
    return;
  }
  if (step === "boot") {
    await observe(first, held);
    expect(readFileSync(path)).toEqual(original);
    await observe(await reopenRecovery(options, packageRoot), held);
    return;
  }
  // Capture the notice before the save, then assert each named baseline's individual disk delta first.
  await first.settings.patch({ features: { onboardingCompleted: true } });
  const persisted = JSON.parse(readFileSync(path, "utf8"));
  expect(persisted.marketplaceContentRecoveryRequired).toEqual(expectedMarker);
  if (legacy) {
    await first.settings.patch({});
    expect(JSON.parse(readFileSync(path, "utf8")).marketplaceContentRecoveryRequired).toEqual(expectedMarker);
  }
  await observe(first, held);
  expect(persisted.features.onboardingCompleted).toBe(true);
  if (held) {
    expect(persisted.marketplace).not.toHaveProperty("contentSelections");
    expect(persisted.marketplace).not.toHaveProperty("contentProviderKeyRevisions");
  } else {
    expect(persisted.marketplace.contentSelections ?? {}).toEqual({});
    expect(persisted.marketplace.contentProviderKeyRevisions ?? {}).toEqual({});
  }
  const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
  const backupRequired = held && (marker === "absent" || !!selections || legacy) || !held && !!selections;
  expect(backups.map((name) => readFileSync(join(root, name)))).toEqual(backupRequired ? [original] : []);
  expect(readFileSync(secrets)).toEqual(secretBytes);
  if (held) expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
  if (step === "save") {
    const restarted = await reopenRecovery(options, packageRoot);
    await observe(restarted, held);
    expect(restarted.settings.getSaved("features")?.onboardingCompleted).toBe(true);
    return;
  }

  const target = selections ? selectorPackage : payload === "valid name" ? payloadPackage : markerPackage;
  const { kind, name } = target.plan;
  const targetKey = keyOf(target);
  const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(target)));
  const repair = (content: storeModule.ContentStore) => step === "remove"
    ? content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY)
    : content.install(target, { switchSource: true, repair: true, assertConsent: consent });
  const payloadProbe = vi.spyOn(ledgerModule.ContentLedger.prototype, "refreshMissingInventory");
  try {
    const mutating = step === "remove" || step === "reinstall";
    if (held && mutating) {
      await expect(repair(first.content)).rejects.toThrow("recovery");
      expect(payloadProbe).toHaveBeenCalledTimes(1);
      expect(consent).not.toHaveBeenCalled();
      expect(existsSync(ledgerPath)).toBe(false);
      expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
    }
    if (held || !keys.length && !absentControl) {
      const disk = readFileSync(path);
      const envelope = first.settings.getSavedMarketplaceContentSelection();
      await expect(first.settings.patch({ marketplace: { contentSelections: { [targetKey]: randomUUID() } } })).rejects.toThrow("recovery");
      expect(readFileSync(path)).toEqual(disk);
      expect(first.settings.getSavedMarketplaceContentSelection()).toEqual(envelope);
      expect(existsSync(ledgerPath)).toBe(false);
    }
    if (held) await fs.rename(packageDir, retained);
    if (step === "clear payload + restart" || !keys.length) {
      await observe(await reopenRecovery(options, packageRoot), false);
      return;
    }
    const ready = sameBoot || !held ? first : await reopenRecovery(options, packageRoot);
    if (ready !== first) await observe(ready, false);
    if (step === "reinstall" && !sameBoot) {
      await expect(ready.content.install(target, { switchSource: true })).rejects.toMatchObject({
        code: "PACKAGE_ID_CONFLICT", message: "Content recovery requires an admitted repair",
      });
    }
    payloadProbe.mockClear();
    const prepare = vi.spyOn(ready.settings, "prepareHeldSettingsRepair");
    try {
      await repair(ready.content);
      if (sameBoot) {
        expect(prepare.mock.calls).toEqual([[targetKey]]);
        const orders = payloadProbe.mock.invocationCallOrder;
        expect(orders[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]);
      }
    } finally {
      prepare.mockRestore();
    }
    expect(payloadProbe).toHaveBeenCalledTimes(1);
    const { settingsRevisions, settingsRepairs } = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      settingsRevisions: ledgerModule.LedgerEntry[];
      settingsRepairs: Record<string, { installId: string }>;
    };
    expect(settingsRevisions).toHaveLength(1);
    const [revision] = settingsRevisions;
    const freshId = revision.origin.installId;
    expect(freshId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(freshId).not.toBe(fixtureId);
    expect(revision.settingsBinding).not.toHaveProperty("predecessor");
    expect(revision.settingsBinding?.removed).toBe(step === "remove" ? true : undefined);
    expect(settingsRepairs[targetKey]).toMatchObject({ installId: freshId });
    expect(readRecord()).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys })) });
    const repaired = ready === first ? await reopenRecovery(options, packageRoot)
      : await recoveryRuntime(ready.settings, packageRoot);
    const settled = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(settled).toMatchObject({ version: 3, selectionPublication: "write-through", settingsRevisions });
    expect(settled).not.toHaveProperty("settingsRepairs");
    expect(repaired.settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: { [targetKey]: freshId } });
    const remaining = keys.filter((key) => key !== targetKey);
    expect(readRecord()).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys })) });
    expect(repaired.view.marketplaceRecoveryPackages?.toSorted()).toEqual(remaining.length ? remaining : undefined);
    expect((await repaired.content.load()).loaded.map(({ entry }) => entry.name)).toEqual(step === "remove" ? [] : [name]);
    expect(await repaired.settings.getSecret(secretKey)).toBeNull();
    expect(readFileSync(secrets)).toEqual(secretBytes);
    if (held) expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
  } finally {
    payloadProbe.mockRestore();
  }
}

export function registerRecoveryMatrix(
  source: RecoverySource,
  record?: RecoveryRecord,
  phase?: RecoveryPhase,
  selectors?: RecoverySelectors,
): void {
  describe("installed content mutation admission", () => {
    const fixture = registerMutationAdmissionFixture();
    for (const cell of recoveryCells) {
      if (cell.source !== source || (record !== undefined && cell.record !== record)) continue;
      const writes = cell.step === "save" || cell.step === "remove" || cell.step === "reinstall";
      if (phase !== undefined && (phase === "write") !== writes) continue;
      if (selectors !== undefined && (selectors === "uuid") !== cell.selector.endsWith("UUID")) continue;
      describe(`${cell.review} ${cell.id}${cell.excluded ? ` excluded: ${cell.excluded}` : ""}`, () => {
        const { original, step, excluded } = cell;
        it.runIf(process.platform === "win32" && !excluded)(RECOVERY_INVARIANT,
          () => original ? checkRecoveryMatrix(fixture, original, step) : checkRecoverySource(fixture, cell), 60_000);
      });
    }
  });
}

export function registerSupplementalRecoveryTests(fixture: MutationAdmissionFixture): void {
  it.runIf(process.platform === "win32").each([false, null, [], {}, { "provider:marker-router": "invalid" }].map((marker) => ({ marker })))(
    "retains an independently derived recovery key with invalid settings marker %j", async (variant) => {
      const cell = recoveryCells.find((candidate) => candidate.source === "RI" && candidate.selector === "absent"
        && candidate.payload === "valid name" && candidate.record === "absent" && candidate.step === BOOT_ONLY_RESTART);
      if (!cell) throw new Error("Expected invalid marker restart fixture");
      await checkRecoverySource(fixture, cell, variant);
    },
  );
  it.runIf(process.platform === "win32").each(["remove", "reinstall"] as const)(
    "settings file absent, selector absent, valid provider payload, clear payload + boot-only restart: %s",
    (action) => checkRecoveryMatrix(
      fixture,
      { marker: "absent", selector: "absent", payload: "valid name", review: "review13 P1-a" },
      BOOT_ONLY_RESTART, false, false, action,
    ), 60_000,
  );

  describe.each(recoverySeeds.filter(({ review }) => review !== "matrix").flatMap((seed) =>
    (["remove", "reinstall"] as const).map((step) => ({ ...seed, step }))))(
    "$review same boot step=$step",
    ({ step, ...seed }) => {
      it.runIf(process.platform === "win32")(RECOVERY_INVARIANT, () => checkRecoveryMatrix(fixture, seed, step, true), 60_000);
    },
  );

  it.runIf(process.platform === "win32")("unions legacy declaration keys across repeated ordinary saves", () =>
    checkRecoveryMatrix(fixture, { marker: "absent", selector: "absent", payload: "valid name", review: "matrix" }, "clear payload + restart", false, true));
}
