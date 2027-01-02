import "../../../__tests__/support/mutation-admission-mocks.js";
import { contentInstallRecords } from "../../app/ports.js";
import { PROVIDER_PRESET, reopenRecovery, recoveryRuntime, retainProvider, stagedProvider, registerSupplementalMutationAdmissionFixture } from "../../../__tests__/support/mutation-admission-fixture.js";
import { readdir } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import * as filesystem from "node:fs";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { dirname, basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as settingsNormalization from "../../../data/settings-normalization.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as homeAuthority from "../../../shared/ave-home-authority.js";
import * as windowsPathFacts from "../../../shared/windows-path-facts.js";
import * as featureNamespace from "../../../main/storage/feature-namespace.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

const { ContentLedger } = ledgerModule;

describe("installed content mutation admission", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();
  const { bootStore: bootFixture } = fixture;

  it.runIf(process.platform === "win32")("U-late preserves a settings winner and defers an exact pending clear", async () => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = seedableSettingsFile();
    const provider = stagedProvider();
    const name = provider.plan.name;
    const key = `provider:${name}`;
    const disjoint = "messaging-connection:unrelated";
    const keys = [disjoint, key];
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
    await fs.writeFile(path, JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
      features: { onboardingCompleted: false, pluginWorkerConfinement: false },
    }));
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] })).toEqual(new Set([key]));
    const before = await reopenRecovery(options, packages);
    await before.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY);
    await reopenRecovery(options, packages);
    const original = readFileSync(path);
    const saved = JSON.parse(original.toString());
    const removalId = saved.marketplace.contentSelections[key];
    const ledger = readFileSync(ledgerPath);
    expect(typeof removalId).toBe("string");
    expect(JSON.parse(ledger.toString()).settingsRevisions).toContainEqual(expect.objectContaining({
      kind: "provider", name, origin: expect.objectContaining({ installId: removalId }),
      settingsBinding: expect.objectContaining({ removed: true }),
    }));
    expect(JSON.parse(ledger.toString())).not.toHaveProperty("settingsRepairs");
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: keys })).toEqual(new Set(keys));
    const record = readFileSync(recordPath);
    const winner = JSON.stringify({ ...saved, features: { ...saved.features, onboardingCompleted: true } }, null, 2);
    const winnerBytes = Buffer.from(winner);
    expect(winnerBytes).not.toEqual(original);

    await retainProvider(packages, name);
    const payloadRoot = join(packages, "provider", name);
    const payloadPath = join(payloadRoot, "1.0.0", "provider.json");
    const payload = readFileSync(payloadPath);
    await before.settings.setSecret(marketplaceProviderPresetSecretKey(name), "retained credential");
    const credentialsPath = join(fixture.root, "config", "ave-secrets.json");
    const credentials = readFileSync(credentialsPath);
    const readProtected = homeTrust.readAveHomeInputSync;
    const assertWinner = () => {
      expect(readFileSync(path)).toEqual(winnerBytes);
      expect(readProtected(path, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: winnerBytes });
    };

    const trace: string[] = [];
    const internals = SettingsService.prototype as unknown as {
      commit(): Promise<void>;
      settingsRecoverySourceMatches(bytes: Buffer): boolean;
    };
    let comparing = false;
    const readback = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation((file, ...args) => {
      const result = readProtected(file, ...args);
      if (file === path && comparing) {
        expect(args[0]).toMatchObject({ requireRegularFile: true });
        if (result.status === "trusted" && result.bytes.equals(original)) trace.push("protected readback: original");
        else if (result.status === "trusted" && result.bytes.equals(winnerBytes)) trace.push("protected readback: winner");
        else trace.push("unexpected readback");
      }
      return result;
    });
    const matchesSource = internals.settingsRecoverySourceMatches;
    const comparison = vi.spyOn(internals, "settingsRecoverySourceMatches").mockImplementation(function (this: typeof internals, bytes) {
      comparing = true;
      try {
        const matches = matchesSource.call(this, bytes);
        trace.push(`source comparison: ${matches}`);
        return matches;
      } finally {
        comparing = false;
      }
    });
    const normalize = settingsNormalization.normalizeAppearance;
    const normalization = vi.spyOn(settingsNormalization, "normalizeAppearance").mockImplementationOnce((...args) => {
      homeAuthority.writeAveHomeAuthorityFile(path, winner);
      trace.push("winner published");
      const result = normalize(...args);
      trace.push("appearance normalization completed");
      return result;
    });
    const commit = vi.spyOn(internals, "commit");
    const update = vi.spyOn(ledgerModule, "updateRecoveryIdentities");
    const stageRevision = vi.spyOn(ContentLedger.prototype, "stageSettingsRevision");
    const mkdir = vi.spyOn(fsPromises, "mkdir");
    try {
      const boot = await reopenRecovery(options, packages).finally(() => {
        readback.mockRestore();
        comparison.mockRestore();
        normalization.mockRestore();
      });
      const { settingsSource, settingsRecovery } = boot.settings as unknown as {
        settingsSource?: unknown;
        settingsRecovery?: unknown;
      };
      expect(settingsSource).toBeUndefined();
      expect(settingsRecovery).toBeUndefined();
      expect(trace).toEqual([
        "protected readback: original", "source comparison: true", "winner published",
        "appearance normalization completed", "protected readback: winner", "source comparison: false",
      ]);
      expect(commit).not.toHaveBeenCalled();
      expect(boot.settings.getSavedMarketplaceContentSelection()).toMatchObject({
        status: "unavailable", repair: new Map(keys.map((name) => [name, null])),
      });
      expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(boot.content.list()).toEqual([]);
      assertWinner();
      expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: record });
      expect(ledgerModule.updateRecoveryIdentities(ledgerPath)).toEqual(new Set(keys));

      const payloadTree = (await readdir(payloadRoot, { recursive: true })).sort();
      const review = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
      mkdir.mockClear();
      stageRevision.mockClear();
      await expect(boot.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
      await expect(boot.content.install(provider, { switchSource: true, assertConsent: review })).rejects.toThrow("recovery");
      expect(stageRevision).not.toHaveBeenCalled();
      expect(mkdir.mock.calls.some(([dir]) => String(dir).startsWith(payloadRoot))).toBe(false);
      expect(update.mock.calls.some(([, change]) => change !== undefined && "clear" in change)).toBe(false);
      expect(readFileSync(ledgerPath)).toEqual(ledger);
      expect((await readdir(payloadRoot, { recursive: true })).sort()).toEqual(payloadTree);
      expect(readFileSync(payloadPath)).toEqual(payload);
      expect(readFileSync(credentialsPath)).toEqual(credentials);
      expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: record });
      assertWinner();
    } finally {
      mkdir.mockRestore();
      stageRevision.mockRestore();
      update.mockRestore();
      commit.mockRestore();
    }

    const next = await reopenRecovery(options, packages);
    expect(next.settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: { [key]: removalId } });
    expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(true);
    expect(next.content.list()).toEqual([]);
    expect(next.view.marketplaceRecoveryPackages).toEqual([disjoint]);
    expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({
      status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: [disjoint] })),
    });
    assertWinner();
  });

  it.runIf(process.platform === "win32").each(
    (["marker", "credential references"] as const).flatMap((field) =>
      (["absent", "present", "unreadable"] as const).map((record) => [field, record] as const)),
  )("review13d RI keeps a valid %s sibling with a %s record", async (field, record) => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = seedableSettingsFile();
    const id = randomUUID();
    const key = "provider:retained-router";
    const unrelated = "messaging-connection:unrelated";
    if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [unrelated] });
    if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, "{invalid");
    const raw = JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
      features: { onboardingCompleted: true, pluginWorkerConfinement: false },
      ...(field === "marker"
        ? { marketplaceContentRecoveryRequired: { [key]: id, "provider:broken-router": "invalid" } }
        : { marketplace: { contentProviderKeyRevisions: { "retained-router": id, "broken-router": "invalid" } } }),
    });
    await fs.writeFile(path, raw);
    const boot = await reopenRecovery({ userDataPath: fixture.root, encryption: unavailableSecretEncryption }, packages);
    const keys = record === "present" ? [unrelated, key] : [key];
    expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
    const selection = boot.settings.getSavedMarketplaceContentSelection();
    expect(selection.status !== "missing" && selection.repair?.get(key)).toBe(null);
    expect(boot.settings.getSaved("marketplace")?.contentSelections?.[key]).toBeUndefined();
    expect(boot.settings.getSaved("marketplace")?.contentProviderKeyRevisions?.["retained-router"]).toBeUndefined();
    expect(boot.content.list()).toEqual([]);
    expect(contentInstallRecords(boot.content)).toContainEqual(expect.objectContaining({
      kind: "provider", name: "retained-router", held: true, sourceId: null, originCommit: null,
    }));
    if (record === "unreadable") expect(readFileSync(recordPath, "utf8")).toBe("{invalid");
    else expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual(keys);
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it.runIf(process.platform === "win32").each([
    ["R0", "replacement", "absent"], ["RT", "directory guard", "absent"], ["RK", "backup", "absent"],
    ["RI", "replacement", "absent"], ["M", "replacement", "absent"], ["U", "backup", "absent"],
    ...(["R0", "RT", "RK", "RI", "M", "U"] as const).flatMap((source) =>
      (["absent", "present", "unreadable"] as const).map((record) => [source, "staging", record] as const)),
  ] as const)("keeps recovery evidence across a %s settings write failure at %s with a %s record", async (source, phase, record) => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = seedableSettingsFile();
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    const raw = source === "M" ? undefined : source === "U" ? "{bad JSON" : JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
      features: { onboardingCompleted: false, pluginWorkerConfinement: false },
      marketplace: source === "RK" ? { contentSelections: { [key]: null } } : undefined,
      marketplaceContentRecoveryRequired: source === "RT" ? true : source === "RK" ? [key] : source === "RI" ? false : undefined,
    });
    if (raw !== undefined) await fs.writeFile(path, raw);
    await retainProvider(packages, provider.plan.name);
    const unrelated = "messaging-connection:unrelated";
    if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [unrelated] });
    if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, "{invalid");
    const keys = record === "present" ? [unrelated, key] : [key];
    const failure = new Error("Injected settings write failure");
    const replace = homeAuthority.replaceAveHomeAuthorityFileIfAsync;
    const hold = windowsPathFacts.holdWindowsDirectory;
    const backup = featureNamespace.writeAuthorityFileAtomicAtPath;
    const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync").mockImplementation((...args) => {
      if (args[0] === path && phase.endsWith("replacement")) throw failure;
      return replace(...args);
    });
    const directory = vi.spyOn(windowsPathFacts, "holdWindowsDirectory").mockImplementation((dir) => {
      if (dir === dirname(path) && phase === "directory guard") return Promise.reject(failure);
      return hold(dir);
    });
    const backupWriter = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementation((...args) => {
      if ((args[0].startsWith(`${path}.corrupt-`) || args[0].startsWith(`${path}.recovery-`)) && phase === "backup") return Promise.reject(failure);
      return backup(...args);
    });
    let stagePath: string | undefined;
    let stageFd: number | undefined;
    const { openSync: open, fsyncSync: sync } = await vi.importActual<typeof filesystem>("node:fs");
    const openStage = vi.spyOn(filesystem, "openSync").mockImplementation((...args) => {
      const fd = open(...args);
      if (phase === "staging" && typeof args[0] === "string" && args[0].startsWith(join(dirname(path), `.${basename(path)}.`))
        && args[1] === "wx") {
        stagePath = args[0];
        stageFd = fd;
      }
      return fd;
    });
    const syncStage = vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
      if (fd === stageFd) {
        stageFd = undefined;
        throw failure;
      }
      sync(fd);
    });
    const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    try {
      const first = await reopenRecovery(options, packages);
      expect(first.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      if (source === "M") await expect(commit.mock.results[0]?.value).rejects.toThrow(failure);
      else await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(failure);
      if (phase === "staging") {
        expect(stagePath).toBeDefined();
        expect(stagePath && existsSync(stagePath)).toBe(false);
      }
      if (record === "unreadable") expect(readFileSync(recordPath, "utf8")).toBe("{invalid");
      else expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual(keys);
      if (raw === undefined) expect(existsSync(path)).toBe(false);
      else expect(readFileSync(path, "utf8")).toBe(raw);
    } finally {
      commit.mockRestore();
      backupWriter.mockRestore();
      directory.mockRestore();
      guarded.mockRestore();
      syncStage.mockRestore();
      openStage.mockRestore();
    }
    await fs.rename(join(packages, "provider", provider.plan.name), join(fixture.root, "retained-evidence"));
    const next = await reopenRecovery(options, packages);
    expect(next.view.marketplaceRecoveryPackages?.toSorted() ?? []).toEqual(record === "unreadable" && source !== "RK" ? [] : keys);
    expect(next.settings.getSaved("features")?.onboardingCompleted).not.toBe(true);
  });

  it.runIf(process.platform === "win32").each(["W/R0 ordinary save", "W/M startup"] as const)(
    "%s preserves durable recovery identities after guarded rename failure",
    async (cell) => {
      await bootFixture();
      const packages = join(fixture.root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = seedableSettingsFile();
      const name = stagedProvider().plan.name;
      const key = `provider:${name}`;
      const disjoint = "messaging-connection:unrelated";
      const ordinary = cell === "W/R0 ordinary save";
      const keys = ordinary ? [disjoint, key] : [key];
      const raw = ordinary ? Buffer.from(JSON.stringify({
        appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
        features: { onboardingCompleted: false, pluginWorkerConfinement: false },
      })) : undefined;
      const readProtected = (file: string) => homeTrust.readAveHomeInputSync(file, { requireRegularFile: true });
      const record = Buffer.from(JSON.stringify({ version: 1, keys }));
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
      if (raw) {
        await fs.writeFile(path, raw);
        expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [disjoint] })).toEqual(new Set([disjoint]));
      } else {
        expect(readProtected(path).status).toBe("absent");
        expect(readProtected(recordPath).status).toBe("absent");
      }
      await retainProvider(packages, name);
      expect(existsSync(ledgerPath)).toBe(false);

      const trace: string[] = [];
      const failure = Object.assign(new Error("Settings rename failed"), { code: "EIO" });
      let stage: { path: string; fd: number } | undefined;
      let checkingSource = false;
      const { openSync: open, fsyncSync: sync, renameSync: rename, lstatSync: lstat } = await vi.importActual<typeof filesystem>("node:fs");
      const openStage = vi.spyOn(filesystem, "openSync").mockImplementation((file, flags, mode) => {
        const fd = open(file, flags, mode);
        if (typeof file === "string" && file.startsWith(join(dirname(path), `.${basename(path)}.`)) && flags === "wx") {
          stage = { path: file, fd };
        }
        return fd;
      });
      const syncStage = vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
        sync(fd);
        if (fd === stage?.fd) trace.push("settings stage fsync succeeded");
      });
      const readInput = homeTrust.readAveHomeInputSync;
      const readSource = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation((file, options) => {
        const input = readInput(file, options);
        if (ordinary && checkingSource && file === path && options?.requireRegularFile
          && input.status === "trusted" && raw?.equals(input.bytes)) {
          trace.push("settings source bytes read");
        }
        return input;
      });
      const probeSource = vi.spyOn(filesystem, "lstatSync").mockImplementation((file, options) => {
        const entry = lstat(file, options);
        if (!ordinary && checkingSource && file === path && options?.throwIfNoEntry === false && entry === undefined
          && trace.at(-1) !== "settings source absence probed") {
          trace.push("settings source absence probed");
        }
        return entry;
      });
      const replace = homeAuthority.replaceAveHomeAuthorityFileIfAsync;
      const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync").mockImplementation(
        (destination, body, precondition, ...rest) => {
          if (destination !== path) return replace(destination, body, precondition, ...rest);
          return replace(destination, body, () => {
            checkingSource = true;
            try {
              const matches = precondition();
              trace.push(`settings source precondition: ${matches}`);
              return matches;
            } finally {
              checkingSource = false;
            }
          }, ...rest);
        },
      );
      let attempts = 0;
      const renameStage = vi.spyOn(filesystem, "renameSync").mockImplementation((from, to) => {
        if (from === stage?.path && to === path) {
          if (++attempts === 1) {
            trace.push("settings rename injected EBUSY");
            queueMicrotask(() => trace.push("event loop resumed"));
            throw Object.assign(new Error("Settings temporarily locked"), { code: "EBUSY" });
          }
          trace.push("settings rename injected EIO");
          throw failure;
        }
        rename(from, to);
      });
      const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
      const assertRecord = () => {
        expect(readProtected(recordPath)).toMatchObject({ status: "trusted", bytes: record });
        expect(ledgerModule.updateRecoveryIdentities(ledgerPath)).toEqual(new Set(keys));
      };
      try {
        const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
        assertRecord();
        expect(trace).toEqual([]);
        const boot = await recoveryRuntime(settings, packages);
        if (ordinary) {
          expect(commit).not.toHaveBeenCalled();
          expect(readFileSync(path)).toEqual(raw);
          expect(readProtected(path)).toMatchObject({ status: "trusted", bytes: raw });
          assertRecord();
          await expect(settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(failure);
        } else {
          expect(commit).toHaveBeenCalledTimes(1);
          await expect(commit.mock.results[0]?.value).rejects.toThrow(failure);
        }
        expect(trace).toEqual([
          "settings stage fsync succeeded",
          ordinary ? "settings source bytes read" : "settings source absence probed",
          "settings source precondition: true",
          "settings rename injected EBUSY",
          "event loop resumed",
          ordinary ? "settings source bytes read" : "settings source absence probed",
          "settings source precondition: true",
          "settings rename injected EIO",
        ]);
        expect(stage).toBeDefined();
        if (stage) expect(existsSync(stage.path)).toBe(false);
        if (ordinary) {
          expect(readFileSync(path)).toEqual(raw);
          expect(readProtected(path)).toMatchObject({ status: "trusted", bytes: raw });
        } else {
          expect(existsSync(path)).toBe(false);
          expect(readProtected(path).status).toBe("absent");
        }
        assertRecord();
        expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
        expect(boot.content.list()).toEqual([]);
        expect(existsSync(ledgerPath)).toBe(false);
      } finally {
        commit.mockRestore();
        renameStage.mockRestore();
        guarded.mockRestore();
        probeSource.mockRestore();
        readSource.mockRestore();
        syncStage.mockRestore();
        openStage.mockRestore();
      }
      await fs.rename(join(packages, "provider", name), join(fixture.root, "retained-evidence"));
      const next = await reopenRecovery(options, packages);
      assertRecord();
      expect(next.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(next.content.list()).toEqual([]);
      expect(contentInstallRecords(next.content)).toContainEqual(
        expect.objectContaining({ kind: "provider", name, held: true, sourceId: null, originCommit: null }),
      );
      if (ordinary) {
        expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(false);
        expect(readFileSync(path)).toEqual(raw);
      } else {
        expect(existsSync(path)).toBe(false);
        expect(readProtected(path).status).toBe("absent");
      }
      expect(existsSync(ledgerPath)).toBe(false);
    },
  );

  it.runIf(process.platform === "win32").each(["missing", "corrupt", "appeared after load"] as const)(
    "guards ordinary held settings recovery when the settings file is %s",
    async (source) => {
      await bootFixture();
      const packages = join(fixture.root, "packages");
      const path = seedableSettingsFile();
      const original = Buffer.from("corrupt settings evidence");
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
      if (source === "corrupt") await fs.writeFile(path, original);
      await retainProvider(packages, PROVIDER_PRESET.providerId);
      const appeared = deferred<void>();
      const holdDirectory = windowsPathFacts.holdWindowsDirectory;
      const bootWrite = source === "appeared after load" ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory")
        .mockImplementationOnce(async (dir) => {
          await appeared.promise;
          return holdDirectory(dir);
        }) : undefined;
      const boot = await reopenRecovery(options, packages).catch((error: unknown) => {
        appeared.resolve();
        bootWrite?.mockRestore();
        throw error;
      });
      if (source === "appeared after load") {
        try {
          expect(boot.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
          expect(bootWrite).toHaveBeenCalledWith(dirname(path));
          await fs.writeFile(path, original);
        } finally {
          appeared.resolve();
          bootWrite?.mockRestore();
        }
        await expect(boot.settings.patch({})).rejects.toThrow("Settings changed during recovery");
        expect(readFileSync(path)).toEqual(original);
      } else {
        expect(boot.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
        await boot.settings.patch({ features: { onboardingCompleted: true } });
        const persisted = JSON.parse(readFileSync(path, "utf8"));
        expect(persisted.marketplaceContentRecoveryRequired).toEqual({ "provider:fixture-router": null });
        expect(persisted.features.onboardingCompleted).toBe(true);
      }
      const backups = (await readdir(dirname(seedableSettingsFile()))).filter((name) => name.endsWith(".bak"));
      expect(backups.map((name) => readFileSync(join(dirname(seedableSettingsFile()), name)))).toEqual(source === "corrupt" ? [original] : []);
      const restarted = await reopenRecovery(options, packages);
      expect(restarted.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
    },
  );

});
