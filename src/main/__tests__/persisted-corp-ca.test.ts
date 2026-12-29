import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { writeSettingsFile } from "./support/settings-file.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
// Boot reads must recover UI-saved settings before asynchronous bootstrap.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockedElectron = vi.hoisted(() => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => false),
    encryptStringAsync: vi.fn(),
    decryptStringAsync: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  safeStorage: mockedElectron.safeStorage,
}));

import { readPersistedCorpCaConfigSync } from "../persisted-corp-ca.js";
import {
  readPersistedSystemBooleanSync,
  readPersistedSystemSectionSync,
} from "../persisted-settings-sync.js";
import { DEFAULT_CORP_CA_COMMON_NAME } from "../../shared/corp-ca-common-name.js";
import { SettingsService } from "../../data/settings-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

describe("readPersistedCorpCaConfigSync", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "persisted-corp-ca-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("reads a single settings snapshot per trust policy without reusing it on the next read", () => {
    const system = { corpCaEnabled: false, corpCaCommonName: "Example Root", corpCaDebugLog: true };
    writeSettingsFile(userDataPath, { system });
    const parse = vi.spyOn(JSON, "parse");
    try {
      const first = readPersistedCorpCaConfigSync(userDataPath, {});
      expect(first).toEqual({ enabled: false, commonName: "Example Root", debugLog: true });
      expect(parse.mock.calls.filter(([input]) => input === JSON.stringify({ system }))).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
    writeSettingsFile(userDataPath, { system: { corpCaCommonName: "Replacement Root" } });
    expect(readPersistedCorpCaConfigSync(userDataPath, {}).commonName).toBe("Replacement Root");
  });

  it("reads back what the Settings UI wrote", async () => {
    const service = new SettingsService({ encryption: unavailableSecretEncryption, userDataPath });
    await service.patch({
      system: {
        ...service.get("system"),
        corpCaEnabled: false,
        corpCaCommonName: "Acme Root CA",
        corpCaDebugLog: true,
      },
    });

    expect(readPersistedCorpCaConfigSync(userDataPath, {})).toEqual({
      enabled: false,
      commonName: "Acme Root CA",
      debugLog: true,
    });
  });

  it("uses the defaults on a first launch, before any settings file exists", () => {
    expect(readPersistedCorpCaConfigSync(userDataPath, {})).toEqual({
      enabled: true,
      commonName: DEFAULT_CORP_CA_COMMON_NAME,
      debugLog: false,
    });
  });

  it("still lets a deployment launcher pin the values through the environment", () => {
    // A managed deployment sets these before the app starts; the profile must not quietly win over them.
    writeSettingsFile(userDataPath, { system: { corpCaEnabled: true, corpCaCommonName: "Acme Root CA" } });

    expect(
      readPersistedCorpCaConfigSync(userDataPath, {
        AVE_SKIP_CORP_CA: "1",
        AVE_CORP_CA_CN: "Managed Root CA",
      }),
    ).toEqual({ enabled: false, commonName: "Managed Root CA", debugLog: false });
  });
});

describe("persisted settings sync readers", () => {
  let userDataPath: string;

  const write = (json: string): void => {
    writeFileSync(join(userDataPath, "ave-settings.json"), json, "utf-8");
  };

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "persisted-sync-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("returns undefined rather than a value when the file cannot be used", () => {
    // No file at all — the first launch.
    expect(readPersistedSystemSectionSync(userDataPath)).toBeUndefined();
    // Truncated by a power cut mid-write; the async path reports this later.
    write('{"system": {"corpCa');
    expect(readPersistedSystemSectionSync(userDataPath)).toBeUndefined();
    // Valid JSON, but nothing this reader can use.
    write('{"system": "corrupted"}');
    expect(readPersistedSystemSectionSync(userDataPath)).toBeUndefined();
    write("{}");
    expect(readPersistedSystemSectionSync(userDataPath)).toBeUndefined();
  });

  it("keeps 'not chosen' distinct from 'chosen off'", () => {
    // Collapsing these is what turns a boot default into a silent override of the user's choice, in whichever direction the default happens to point.
    write('{"system": {"corpCaEnabled": false}}');
    expect(readPersistedSystemBooleanSync(userDataPath, "corpCaEnabled")).toBe(false);
    expect(readPersistedSystemBooleanSync(userDataPath, "corpCaDebugLog")).toBeUndefined();
  });

  it("ignores a value of the wrong type", () => {
    write('{"system": {"corpCaEnabled": "false", "corpCaCommonName": 42}}');
    expect(readPersistedSystemBooleanSync(userDataPath, "corpCaEnabled")).toBeUndefined();
    expect(readPersistedCorpCaConfigSync(userDataPath, {}).commonName).toBe(DEFAULT_CORP_CA_COMMON_NAME);
  });

  it("treats a blank string as a field left to the default", () => {
    write('{"system": {"corpCaCommonName": "   "}}');
    expect(readPersistedCorpCaConfigSync(userDataPath, {}).commonName).toBe(DEFAULT_CORP_CA_COMMON_NAME);
    write('{"system": {"corpCaCommonName": "  Acme Root CA  "}}');
    expect(readPersistedCorpCaConfigSync(userDataPath, {}).commonName).toBe("Acme Root CA");
  });
});
