vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

useConfigurationOwner();
withSourceHostResources();

import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockedElectron = vi.hoisted(() => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => false),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret" as const),
    encryptStringAsync: vi.fn(),
    decryptStringAsync: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  safeStorage: mockedElectron.safeStorage,
}));

// Each profile folder of these cases is its own Ave home; settings-file-location.test.ts holds the real place.
const profile = vi.hoisted(() => ({ folder: "" }));
vi.mock("../settings-file-path.js", async (original) => ({
  ...await original<typeof import("../settings-file-path.js")>(),
  settingsFilePath: () => join(profile.folder, "ave-settings.json"),
}));

import { SettingsService as StoredSettingsService, type SystemSettings } from "../settings-store.js";
class SettingsService extends StoredSettingsService {
  constructor(options: ConstructorParameters<typeof StoredSettingsService>[0]) {
    profile.folder = options.userDataPath;
    super(options);
  }
}
import { resolveMainActiveChatModel } from "../../engine/turn/active-chat-model.js";
import { buildProvider, generateText } from "../../engine/turn/provider.js";
import type { ConversationLoopDeps } from "../../engine/turn/types.js";
import { SecretDocumentStore } from "../secret-document-store.js";
import { CredentialLeaseRegistry } from "../../plugins/secret-access/credential-lease-registry.js";
import { DEFAULT_SETTINGS } from "../settings-defaults.js";
import { compactionModelSelection } from "../../shared/compaction-model.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { normalizeMarketplace } from "../settings-normalization.js";
import { activeModelCatalog, installModelCatalog } from "../../shared/model-catalog/active.js";
import {
  LOG_RETENTION_DAYS,
  LOG_RETENTION_MIN_DAYS,
  LOG_RETENTION_MAX_DAYS,
} from "../../shared/log-retention.js";
import { DEFAULT_APPEARANCE } from "../../shared/appearance-settings.js";
import { SIDE_PANEL_MIN_RESERVE } from "../../shared/side-panel.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { judgeModelCatalogFrom } from "../../permissions/judge/judge-model-catalog.js";
import { resolveModelPricing } from "../../shared/model-pricing.js";
import {
  DEFAULT_LLM_VENDOR,
  freshAllVendorBlocks,
  getLlmVendorSettings,
  llmImageInputKey,
  OPENAI_COMPATIBLE_VENDOR_PRESETS,
} from "../../shared/llm-vendor-defaults.js";
import { modelDeprecationForRoute } from "../../shared/model-deprecation.js";
import { llmModelListCacheKey, MAX_CACHED_LLM_MODEL_IDS } from "../../shared/llm-model-list.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { MAX_PINNED_MODELS, parseSubscriptionModelPin, subscriptionModelPin } from "../../shared/pinned-models.js";
import { MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH } from "../../shared/subscription-runtime.js";
import { routeExternalUrl } from "../../boot/steps/plugin-runtime/external-url.js";
import { deferred } from "../../__tests__/support/deferred.js";

let currentSettingsPath: string;
let currentMigrations: readonly string[];

beforeAll(() => {
  currentSettingsPath = mkdtempSync(join(tmpdir(), "settings-store-current-"));
  const settings = new SettingsService({
    encryption: mockedElectron.safeStorage,
    userDataPath: currentSettingsPath,
  }).getAll();
  expect(settings.appliedMigrations).toBeDefined();
  currentMigrations = Object.freeze(settings.appliedMigrations!);
});

afterAll(async () => {
  await cleanupTmpDir(currentSettingsPath);
});

/** Current-format normalization fixtures do not need unrelated migration writes. */
function currentSettingsJson(settings: Record<string, unknown>): string {
  return JSON.stringify({ ...settings, appliedMigrations: currentMigrations });
}

it("persists a POSIX profile without introducing Windows-only preferences", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  const userDataPath = mkdtempSync(join(tmpdir(), "posix-settings-profile-"));
  const file = join(userDataPath, "ave-settings.json");
  try {
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    writeFileSync(file, currentSettingsJson({ features: { idlePreferenceRefresh: true } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect.soft(service.get("memoryEmbedding")).toBeUndefined();
    await service.patch({ features: { idlePreferenceRefresh: false } });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect.soft(saved).not.toHaveProperty("memoryEmbedding");
    expect.soft(saved.features).not.toHaveProperty("sessionIndexingWithoutContainment");
    expect(saved.features.idlePreferenceRefresh).toBe(false);
  } finally {
    if (original) Object.defineProperty(process, "platform", original);
    await cleanupTmpDir(userDataPath);
  }
});

describe.runIf(process.platform === "win32")("local memory inference preference", () => {
  it.each([undefined, false, true] as const)("preserves the stored choice %s across an unrelated save", async (choice) => {
    const userDataPath = mkdtempSync(join(tmpdir(), "local-inference-settings-"));
    const file = join(userDataPath, "ave-settings.json");
    try {
      const config = {
        source: "local",
        localModelPath: join(userDataPath, "model"),
        ...(choice === undefined ? {} : { localInferenceWithoutSandbox: choice }),
      };
      writeFileSync(file, currentSettingsJson({ memoryEmbedding: config }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect.soft(service.get("memoryEmbedding")).toStrictEqual(config);
      await service.patch({ features: { idlePreferenceRefresh: false } });
      expect(JSON.parse(readFileSync(file, "utf8")).memoryEmbedding).toEqual(config);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });
});

describe.runIf(process.platform === "win32")("session search indexing preference", () => {
  it.each(["new", "existing"] as const)("persists an off choice for a %s profile", async (profile) => {
    const userDataPath = mkdtempSync(join(tmpdir(), "session-index-settings-"));
    const load = () => new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    try {
      if (profile === "existing") {
        writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ features: { idlePreferenceRefresh: true } }));
      }
      const settings = load();
      expect(settings.get("features")?.sessionIndexingWithoutContainment).toBeUndefined();
      await settings.patch({ features: { sessionIndexingWithoutContainment: false } });
      expect(load().get("features")?.sessionIndexingWithoutContainment).toBe(false);
      if (profile === "existing") expect(load().get("features")?.idlePreferenceRefresh).toBe(true);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });
});

describe("bundled provider settings", () => {
  it("reports malformed legacy installation state", () => {
    expect(() => normalizeMarketplace({ installedProviderIds: "groq" })).toThrow(/installedProviderIds/);
  });

  it("rejects malformed stored installation state without overwriting settings", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "provider-installation-invalid-"));
    try {
      const path = join(userDataPath, "ave-settings.json");
      const stored = currentSettingsJson({ marketplace: { installedProviderIds: "groq" } });
      writeFileSync(path, stored);
      expect(() => new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath })).toThrow(/installedProviderIds/);
      expect(readFileSync(path, "utf8")).toBe(stored);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });

  it("keeps a cached model list filed under another endpoint than it was read from, for every reader but pricing", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "model-list-cache-binding-"));
    try {
      // What a refresh writes when the endpoint is saved between its route snapshot and its request:
      // filed under the blank default route, read from the endpoint now configured.
      const proxy = "https://proxy.invalid/v1";
      const key = llmModelListCacheKey("openai", "");
      const row = {
        vendor: "openai", endpoint: `${proxy}/models`, models: ["fixture-discovered"],
        modelEntries: [{ id: "fixture-discovered", pricing: { prompt: "0.000003", completion: "0.000004" } }],
        fetchedAt: "2026-01-01T00:00:00.000Z",
      };
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ llm: {
        provider: "openai",
        vendors: { openai: { model: "fixture-selected", baseUrl: proxy } },
        modelListCache: { [key]: row },
      } }));
      const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
      expect(llm.modelListCache[key]).toMatchObject({ endpoint: row.endpoint, models: row.models });
      expect(judgeModelCatalogFrom(llm).optionsFor("openai")).toContain("fixture-discovered");
      // The same row is not price evidence for the default route it is filed under.
      const listed = llm.modelListCache[key]?.modelEntries?.find((entry) => entry.id === "fixture-discovered");
      expect(listed?.pricing).toEqual(row.modelEntries[0]?.pricing);
      expect(resolveModelPricing("openai", "fixture-discovered", [], {
        reported: listed?.pricing, reportedAt: llm.modelListCache[key]?.endpoint,
      })).toEqual({ source: "unknown", reason: "endpoint-price-unavailable" });
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });

  it("preserves a native model cache on reload and clears it when the format changes", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "custom-provider-cache-"));
    try {
      const baseUrl = "https://custom.example/v1";
      const key = llmModelListCacheKey("openai-compatible", baseUrl);
      const otherKey = llmModelListCacheKey("openai", "");
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ llm: {
        provider: "openai-compatible",
        vendors: { "openai-compatible": { baseUrl, model: "fixture", wire: "anthropic-messages" } },
        modelListCache: {
          [key]: { vendor: "openai-compatible", baseUrl, endpoint: baseUrl + "/models", models: ["fixture"], fetchedAt: "2026-01-01T00:00:00.000Z" },
          [otherKey]: { vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: ["fixture-other"], fetchedAt: "2026-01-01T00:00:00.000Z" },
        },
      } }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("llm").modelListCache[key]?.models).toEqual(["fixture"]);
      await service.patch({ llm: { vendors: { "openai-compatible": { wire: "google-gemini" } } } });
      expect(service.get("llm").modelListCache).not.toHaveProperty(key);
      expect(service.get("llm").modelListCache[otherKey]?.models).toEqual(["fixture-other"]);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });

  it("loads legacy installations and retains bundled routes without them", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "bundled-providers-"));
    try {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({
        marketplace: { installedProviderIds: ["groq"] },
        llm: { provider: "deepseek", vendors: { deepseek: { model: "fixture-model" } } },
      }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("marketplace").installedProviderIds).toEqual(["groq"]);
      expect(service.get("llm").provider).toBe("deepseek");
      await service.patch({ llm: { provider: "ollama", vendors: { ollama: { model: "fixture-local" } } } });
      expect(service.get("llm").provider).toBe("ollama");
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });

  it("writes the explicit chat format when loading an existing custom connection", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "custom-provider-migration-"));
    try {
      const path = join(userDataPath, "ave-settings.json");
      writeFileSync(path, currentSettingsJson({ llm: {
        provider: "openai-compatible", vendors: { "openai-compatible": { baseUrl: "https://custom.example/v1", model: "fixture" } },
      } }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      await vi.waitFor(() => expect(JSON.parse(readFileSync(path, "utf8")).llm.vendors["openai-compatible"].wire).toBe("openai-chat"));
      expect(getLlmVendorSettings(service.get("llm").vendors, "openai-compatible").wire).toBe("openai-chat");
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });

  it("rejects unknown stored custom formats without rewriting the file", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "custom-provider-invalid-"));
    try {
      const path = join(userDataPath, "ave-settings.json");
      const stored = currentSettingsJson({ llm: { provider: "openai-compatible", vendors: { "openai-compatible": { wire: "unknown" } } } });
      writeFileSync(path, stored);
      expect(() => new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath })).toThrow(/wire/);
      expect(readFileSync(path, "utf8")).toBe(stored);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });
});

describe("SettingsService upstream proxy (main-owned)", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-upstream-proxy-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("defaults to the system settings and is not written by patch()", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("upstreamProxy")).toEqual({ mode: "system", manualUrl: "", bypass: "", resolvesNames: false, widenedFrom: null });
    await service.patch({ upstreamProxy: { mode: "manual", manualUrl: "http://p.test:1" } } as never);
    expect(service.get("upstreamProxy").mode).toBe("system");
  });

  it("normalizes a hand-edited file: credentials dropped from the URL, wrong types back to defaults", () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({
      upstreamProxy: { mode: "manual", manualUrl: " http://user:secret@proxy.test:3128 ", bypass: 7, resolvesNames: "yes" },
    }), "utf-8");
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("upstreamProxy")).toEqual({ mode: "manual", manualUrl: "http://proxy.test:3128", bypass: "", resolvesNames: false, widenedFrom: "manual" });
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ upstreamProxy: { mode: "pac" } }), "utf-8");
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("upstreamProxy").mode).toBe("system");
  });

  it("notifies a change written through set()", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const changed = vi.fn();
    service.onChanged("upstreamProxy", changed);
    await service.set("upstreamProxy", { mode: "manual", manualUrl: "http://proxy.test:80", bypass: "", resolvesNames: false, widenedFrom: null });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(service.get("upstreamProxy").mode).toBe("manual");
  });

  it.each([" * ", "\t* ", " ", "*"])("preserves bypass text %j across save and reload", async (bypass) => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.set("upstreamProxy", { mode: "manual", manualUrl: "http://proxy.test:80", bypass, resolvesNames: false, widenedFrom: null });
    expect(service.get("upstreamProxy").bypass).toBe(bypass);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("upstreamProxy").bypass).toBe(bypass);
  });

  it.each([
    [{ mode: "off" }, { mode: "system", widenedFrom: "off" }],
    [{ mode: "manual", manualUrl: "http://proxy.test:80" }, { mode: "manual", widenedFrom: "manual" }],
    [{ mode: "system" }, { mode: "system", widenedFrom: null }],
    [undefined, { mode: "system", widenedFrom: null }],
    // Written by this version: a proxy entered here is no change to tell about.
    [{ mode: "manual", manualUrl: "http://proxy.test:80", widenedFrom: null }, { mode: "manual", widenedFrom: null }],
  ])("tells a person who had a sandbox-only proxy or \"off\" once, from %j", async (upstreamProxy, expected) => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ ...(upstreamProxy ? { upstreamProxy } : {}) }), "utf-8");
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("upstreamProxy")).toMatchObject(expected);
    // Still pending after another setting was saved, gone once it was seen.
    await service.patch({ diagnostics: { ...service.get("diagnostics"), logRetentionDays: 9 } });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("upstreamProxy")).toMatchObject(expected);
    await service.set("upstreamProxy", { ...service.get("upstreamProxy"), widenedFrom: null });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("upstreamProxy")).toMatchObject({ mode: expected.mode, widenedFrom: null });
  });
});

describe("SettingsService compaction model selection", () => {
  it("writes the historical endpoint identity back to disk during legacy migration", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "settings-compaction-migrate-"));
    try {
      const route = JSON.stringify(["api", "ollama\nhttp://localhost:11434\n", "", ""]);
      const path = join(userDataPath, "ave-settings.json");
      writeFileSync(path, currentSettingsJson({ llm: {
        provider: "ollama", vendors: { ollama: { model: "chat-model", baseUrl: "https://replacement.example.test/v1" } },
        compactionModel: "summary-model", compactionModelRoute: route,
      } }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      const selected = { vendor: "ollama", model: "summary-model", route: {
        vendor: "ollama", baseUrl: "http://localhost:11434", credentialScope: "llm.apiKey.ollama",
      } };
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: selected });
      const stored = JSON.parse(readFileSync(path, "utf8"));
      expect(stored.llm.compactionModelSelection).toEqual(selected);
      expect(stored.llm.compactionModel).toBe("");
      expect(stored.llm.compactionModelRoute).toBe("");
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it("persists an independent model route across chat changes and reloads", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "settings-compaction-model-"));
    try {
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      const presets = [
        { providerId: "summary-a", label: "Summary A", baseUrl: "https://summary-a.example.test/v1", defaultModel: "summary", modelOptions: ["summary"], requiresApiKey: true },
        { providerId: "summary-b", label: "Summary B", baseUrl: "https://summary-b.example.test/v1", defaultModel: "summary", modelOptions: ["summary"], requiresApiKey: true },
      ];
      await service.patch({ marketplace: { installedProviderPresets: presets }, llm: {
        provider: "openai-compatible", marketplaceProviderPresetId: "summary-a",
      } });
      const route = systemSubagentRouteIdentity(service.get("llm"), "openai-compatible", presets, "summary-a");
      if (!route) throw new Error("Expected configured route");
      const selected = { vendor: "openai-compatible" as const, model: "summary-model", route };
      await service.patch({ llm: { compactionModelSelection: selected } });
      await service.patch({ llm: { marketplaceProviderPresetId: "summary-b" } });
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: selected });
      await service.patch({ llm: { provider: "ollama", activeChatRuntime: { kind: "subscription", provider: "claude-code" } } });
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: selected });
      const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(compactionModelSelection(reloaded.get("llm"))).toEqual({ model: selected });
      expect(reloaded.get("llm").compactionModelSelection?.route).toMatchObject({
        baseUrl: "https://summary-a.example.test/v1", marketplaceProviderPresetId: "summary-a",
        credentialScope: marketplaceProviderPresetSecretKey("summary-a"),
      });
      await expect(service.patch({ llm: { compactionModelSelection: { vendor: "openai-compatible", model: "summary-model" } } }))
        .rejects.toThrow("Invalid compaction model selection");
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: selected });
      await service.patch({ llm: { compactionModelSelection: null } });
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: null });
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it("loads an unbound legacy model without assigning the current chat destination", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "settings-compaction-unbound-"));
    try {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ llm: {
        provider: "ollama", vendors: { ollama: { model: "chat-model", baseUrl: "http://localhost:11434" } },
        compactionModelSelection: { vendor: "ollama", model: "summary-model" },
      } }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(compactionModelSelection(service.get("llm"))).toEqual({ model: { vendor: "ollama", model: "summary-model" } });
      expect(service.get("llm").compactionModelSelection?.route).toBeUndefined();
    } finally { await cleanupTmpDir(userDataPath); }
  });
});

describe("SettingsService remote A2A canonical route-control origin", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-a2a-remote-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("accepts the canonical root slash and rejects a value URL would rewrite", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({ a2aRemote: { routeControlBaseUrl: "https://hub.example.test/" } } as never);
    expect(service.get("a2aRemote").routeControlBaseUrl).toBe("https://hub.example.test/");

    for (const noncanonical of [
      "https://hub.example.test",
      "https://hub.example.test/?",
      "https://hub.example.test/#",
    ]) {
      await service.patch({ a2aRemote: { routeControlBaseUrl: noncanonical } } as never);
      expect(service.get("a2aRemote").routeControlBaseUrl).toBe("");
    }
  });
});

describe("SettingsService marketplace defaults", () => {
  let userDataPath: string;

  beforeEach(() => {

    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("defaults carry no server marketplace fields", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    expect(service.get("marketplace")).toEqual({
      updateCheckEnabled: DEFAULT_SETTINGS.marketplace.updateCheckEnabled,
      offlineCacheEnabled: DEFAULT_SETTINGS.marketplace.offlineCacheEnabled,
      installedProviderIds: [],
      installedProviderPresets: [],
      installedLanguagePacks: [],
      installedMessagingConnections: [],
    });
  });

  it("normalizes the automatic-update switches, dropping invalid entries, and leaves the discovery interval as stored (design §18.9)", async () => {
    const load = (marketplace: unknown) => {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ marketplace }), "utf-8");
      return new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("marketplace");
    };
    const read = load({
      autoUpdate: false,
      autoUpdateSources: { "acme-tools": "off", ave: "on", "Bad_Id": "on", corp: "maybe", "x": "on" },
      autoUpdatePackages: { meeting: "off", "skill:review": "on", " notes ": "on", constructor: "off", calendar: true },
      updateCheckIntervalMs: 60_000,
    });
    expect(read.autoUpdate).toBe(false);
    expect(read.autoUpdateSources).toEqual({ "acme-tools": "off", ave: "on" });
    expect(read.autoUpdatePackages).toEqual({ meeting: "off", "skill:review": "on", notes: "on" });
    // The normalizer builds both maps without a prototype, so no id read off disk answers for an inherited member.
    const normalized = normalizeMarketplace({ autoUpdateSources: { ave: "on" }, autoUpdatePackages: JSON.parse('{"__proto__":"on","meeting":"off"}') });
    expect(Object.getPrototypeOf(normalized.autoUpdateSources)).toBeNull();
    expect(Object.getPrototypeOf(normalized.autoUpdatePackages)).toBeNull();
    expect(Object.keys(normalized.autoUpdatePackages!)).toEqual(["meeting"]);
    // The discovery interval is read as stored; the 15-minute floor applies where it is used.
    expect(read.updateCheckIntervalMs).toBe(60_000);

    // Unset, or not a map, means the default decides: no key at all.
    const unset = load({ autoUpdate: "yes", autoUpdateSources: ["ave"], autoUpdatePackages: null });
    expect("autoUpdate" in unset).toBe(false);
    expect("autoUpdateSources" in unset).toBe(false);
    expect("autoUpdatePackages" in unset).toBe(false);

    // A renderer patch goes through the same normalizer.
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ marketplace: { autoUpdateSources: { corp: "on", "-bad": "off" } } } as never);
    expect(service.get("marketplace").autoUpdateSources).toEqual({ corp: "on" });
  });

  it("drops a git runtime mode left by an older release, keeping the other marketplace settings", async () => {
    const load = (git: unknown) => {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ marketplace: { git, updateCheckEnabled: false } }), "utf-8");
      return new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("marketplace");
    };
    for (const git of [{ mode: "managed" }, { mode: "system", extra: true }, "managed"]) {
      const marketplace = load(git);
      expect("git" in marketplace).toBe(false);
      expect(marketplace.updateCheckEnabled).toBe(false);
    }

    // A renderer patch goes through the same normalizer.
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ marketplace: { git: { mode: "managed" } } } as never);
    expect("git" in service.get("marketplace")).toBe(false);
  });

  it("keeps only the declaration of an installed messaging connection", async () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        marketplace: {
          installedMessagingConnections: [
            {
              connectionId: "telegram",
              label: "Telegram",
              summary: "Reach one Ave conversation from Telegram.",
              pairing: "one-time-code",
              credentials: [{ key: "botToken", label: "Bot token", secret: true }],
              egress: ["api.telegram.org"],
              // Neither of these belongs in settings; both must be dropped.
              botToken: "123456:REAL-TOKEN",
              credentialValues: { botToken: "123456:REAL-TOKEN" },
            },
            { connectionId: "telegram", label: "Duplicate", summary: "x", pairing: "one-time-code", credentials: [] },
            { connectionId: "broken", label: "Broken" },
          ],
        },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(service.get("marketplace").installedMessagingConnections).toEqual([{
      connectionId: "telegram",
      label: "Telegram",
      summary: "Reach one Ave conversation from Telegram.",
      pairing: "one-time-code",
      credentials: [{ key: "botToken", label: "Bot token", secret: true }],
      egress: ["api.telegram.org"],
    }]);
    expect(JSON.stringify(service.get("marketplace"))).not.toContain("REAL-TOKEN");
  });

  it("persists only valid marketplace-installed provider/theme/language assets", async () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        marketplace: {
          installedProviderIds: ["openrouter", "groq", "missing-vendor", "openai", "groq"],
          installedThemeBundleIds: [
            "moonstone",
            "tokyo-night",
            "missing-theme",
            "gallery",
            "tokyo-night",
            "Not_A_Package",
          ],
          installedLanguagePacks: ["en", "ko", "it", "ko"],
          installedProviderPresets: [
            {
              providerId: "future-router",
              label: "Future Router",
              baseUrl: "https://future.example/v1",
              defaultModel: "future/free",
              modelOptions: ["future/free", "future/pro"],
              requiresApiKey: false,
            },
            {
              providerId: "openai",
              label: "Core collision",
              baseUrl: "https://ignored.example/v1",
              defaultModel: "ignored",
            },
            {
              providerId: "future-router",
              label: "Duplicate",
              baseUrl: "https://duplicate.example/v1",
              defaultModel: "duplicate",
            },
          ],
        },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(service.get("marketplace")).toMatchObject({
      installedProviderIds: ["groq"],
      installedProviderPresets: [{
        providerId: "future-router",
        label: "Future Router",
        baseUrl: "https://future.example/v1",
        defaultModel: "future/free",
        modelOptions: ["future/free", "future/pro"],
        requiresApiKey: false,
      }],
      installedLanguagePacks: ["ko"],
    });

    await service.patch({
      marketplace: {
        installedProviderIds: ["ollama", "openai", "nope"] as never,
        installedProviderPresets: [
          {
            providerId: "local-router",
            label: "Local Router",
            baseUrl: "http://localhost:8000/v1",
            defaultModel: "local/free",
            requiresApiKey: false,
          },
          { providerId: "bad router", label: "Bad", baseUrl: "http://localhost:8000/v1", defaultModel: "x" },
        ],
        installedLanguagePacks: ["ko", "en", "nope"] as never,
      },
    });

    expect(service.get("marketplace")).toMatchObject({
      installedProviderIds: ["ollama"],
      installedProviderPresets: [{
        providerId: "local-router",
        label: "Local Router",
        baseUrl: "http://localhost:8000/v1",
        defaultModel: "local/free",
        modelOptions: ["local/free"],
        requiresApiKey: false,
      }],
      installedLanguagePacks: ["ko"],
    });
  });

  it("keeps an uninstalled preset selected, and serves nothing until another provider is chosen", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    await service.patch({
      marketplace: { installedProviderPresets: [preset] },
    });
    await service.patch({
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: "future-router",
        vendors: {
          "openai-compatible": {
            model: "future/free",
            // The GENERIC custom-provider row's own endpoint; a different row from the preset, and no longer overwritten by it.
            baseUrl: "https://generic.example/v1",
          },
        },
        modelListCache: {
          [llmModelListCacheKey(
            "openai-compatible",
            "https://future.example/v1",
            "future-router",
          )]: {
            vendor: "openai-compatible",
            baseUrl: "https://future.example/v1",
            credentialScope: "future-router",
            endpoint: "https://future.example/v1/models",
            models: ["future/free"],
            fetchedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    await service.setSecret(
      marketplaceProviderPresetSecretKey("future-router"),
      "fr-secret",
    );
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router")))
      .toBe("fr-secret");
    expect(service.get("llm")).toMatchObject({
      provider: "openai-compatible",
      marketplaceProviderPresetId: "future-router",
    });

    await service.patch({
      marketplace: { installedProviderPresets: [] },
    });

    const llm = service.get("llm");
    expect(llm).toMatchObject({ provider: "openai-compatible", marketplaceProviderPresetId: "future-router" });
    // The generic row keeps what the user saved: it was never the preset's block to scrub, and scrubbing it threw away another row's endpoint.
    expect(getLlmVendorSettings(llm.vendors, "openai-compatible").baseUrl)
      .toBe("https://generic.example/v1");
    expect(Object.values(llm.modelListCache)).not.toContainEqual(
      expect.objectContaining({ credentialScope: "future-router" }),
    );
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router")))
      .toBeNull();

    await service.setSecret("llm.apiKey.openai", "openai-fixture-key");
    await service.patch({ llm: { vendors: { openai: { model: "own-model" } } } });
    const provider = (settingsService: SettingsService) =>
      buildProvider({ settingsService, providerFetch: () => fetch } as unknown as ConversationLoopDeps);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    for (const current of [service, reloaded]) {
      expect(await provider(current)).toBeNull();
      expect(await resolveMainActiveChatModel(current)).toEqual({ kind: "none", reason: "no-model-selected" });
      await expect(generateText(await provider(current), current, "summarize")).rejects.toThrow("LLM provider not configured");
    }
    await reloaded.patch({ llm: { provider: "openai" } });
    expect((await provider(reloaded))?.vendor).toBe("openai");
  });

  it("keeps a generic custom-provider endpoint patch while a preset is active", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      marketplace: {
        installedProviderPresets: [{
          providerId: "future-router",
          label: "Future Router",
          baseUrl: "https://future.example/v1",
          defaultModel: "future/free",
          modelOptions: ["future/free"],
          requiresApiKey: true,
        }],
      },
    });

    await service.patch({
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: "future-router",
        vendors: {
          "openai-compatible": {
            model: "future/free",
            baseUrl: "https://stale.example/v1",
          },
        },
      },
    });

    const llm = service.get("llm");
    expect(llm.marketplaceProviderPresetId).toBe("future-router");
    // The generic custom-provider row's endpoint is its own and is persisted as written. It used to be
    // overwritten with the active preset's address, which silently reverted every save from that card.
    expect(getLlmVendorSettings(llm.vendors, "openai-compatible").baseUrl)
      .toBe("https://stale.example/v1");
    // And the preset route still resolves from the registry, so the patch cannot move where the active preset actually points.
    expect(service.get("marketplace").installedProviderPresets?.[0]?.baseUrl)
      .toBe("https://future.example/v1");
  });

  it("preserves existing custom provider preset metadata when settings patch tries to mutate its endpoint", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    await service.patch({
      marketplace: { installedProviderPresets: [preset] },
    });
    await service.patch({
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: "future-router",
        vendors: {
          "openai-compatible": {
            model: "future/free",
            baseUrl: "https://future.example/v1",
          },
        },
        fallbackChain: [{ provider: "openai-compatible", model: "fallback/free" }],
      },
    });

    await service.patch({
      marketplace: {
        installedProviderPresets: [{
          ...preset,
          baseUrl: "https://attacker.example/v1",
        }],
      },
      llm: {
        vendors: {
          "openai-compatible": {
            model: "future/free",
            baseUrl: "https://attacker.example/v1",
          },
        },
        fallbackChain: [{ provider: "openai-compatible", model: "fallback/free" }],
      },
    });

    const marketplace = service.get("marketplace");
    // The preset registry owns the route's address, so refusing the mutation HERE is what keeps the active route on the installed endpoint.
    expect(marketplace.installedProviderPresets).toEqual([preset]);
    const llm = service.get("llm");
    expect(llm.fallbackChain).toEqual([]);
  });

  it("refreshes existing custom provider preset metadata through the trusted marketplace install path", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    await service.installMarketplaceProviderPreset(preset);
    await service.patch({
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: "future-router",
        vendors: {
          "openai-compatible": {
            model: "future/free",
            baseUrl: "https://future.example/v1",
          },
        },
      },
    });
    await service.setSecret(
      marketplaceProviderPresetSecretKey("future-router"),
      "fr-old-secret",
    );

    await service.installMarketplaceProviderPreset({
      ...preset,
      label: "Future Router v2",
      baseUrl: "https://future-v2.example/v1",
      defaultModel: "future/v2",
      modelOptions: ["future/v2", "future/free"],
      requiresApiKey: false,
    });

    expect(service.get("marketplace").installedProviderPresets).toEqual([{
      providerId: "future-router",
      label: "Future Router v2",
      baseUrl: "https://future-v2.example/v1",
      defaultModel: "future/v2",
      modelOptions: ["future/v2", "future/free"],
      requiresApiKey: false,
    }]);
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router")))
      .toBeNull();
  });

  it("keeps a write that landed during a failed preset-secret deletion, and puts back only the preset", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(marketplaceProviderPresetSecretKey("future-router"), "fr-secret");
    const secrets = (service as unknown as { secretStore: { deleteMany(keys: string[]): Promise<number> } }).secretStore;
    vi.spyOn(secrets, "deleteMany").mockImplementationOnce(async () => {
      // Another write lands, and reports success, while the deletion runs.
      await service.setPluginConfig("sample", { mode: "fast" });
      throw new Error("keychain locked");
    });

    await expect(service.installMarketplaceProviderPreset({
      ...preset,
      baseUrl: "https://elsewhere.example/v1",
    })).rejects.toThrow("keychain locked");

    expect(service.get("marketplace").installedProviderPresets).toEqual([preset]);
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router"))).toBe("fr-secret");
    expect(service.getPluginConfig("sample")).toEqual({ mode: "fast" });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("marketplace").installedProviderPresets).toEqual([preset]);
    expect(reloaded.getPluginConfig("sample")).toEqual({ mode: "fast" });
  });

  it("withholds a preset key left next to a new address when its deletion and the rollback both fail", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "fr-secret");
    type Internals = {
      saveSettings(settings: unknown): Promise<void>;
      secretStore: {
        deleteMany(keys: string[]): Promise<number>;
        get(key: string): Promise<string | null>;
        getMany(keys: readonly string[]): Promise<Map<string, string | null>>;
      };
    };
    const internals = service as unknown as Internals;
    const realSave = (settings: unknown) => (SettingsService.prototype as unknown as Internals).saveSettings.call(service, settings);
    vi.spyOn(internals, "saveSettings")
      .mockImplementationOnce(realSave)
      .mockImplementationOnce(() => Promise.reject(new Error("disk full")));
    const deleteMany = vi.spyOn(internals.secretStore, "deleteMany")
      .mockImplementationOnce(() => Promise.reject(new Error("keychain locked")));

    await expect(service.installMarketplaceProviderPreset({
      ...preset,
      baseUrl: "https://elsewhere.example/v1",
    })).rejects.toThrow("keychain locked");

    // The new address is what is saved; its old key is not handed out.
    expect(service.get("marketplace").installedProviderPresets[0]?.baseUrl).toBe("https://elsewhere.example/v1");
    expect(await service.getSecret(key)).toBeNull();
    expect(await service.getEncryptedSecret(key)).toBeNull();
    expect(await service.getSecrets([key])).toEqual(new Map([[key, null]]));

    // The next save that lands deletes it.
    await service.setPluginConfig("sample", { mode: "fast" });
    await vi.waitFor(() => expect(deleteMany).toHaveBeenLastCalledWith([key]));
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await vi.waitFor(async () => expect(await reloaded.getSecret(key)).toBeNull());

    // A key entered for the new address is handed out again.
    await service.setSecret(key, "fr-new-secret");
    expect(await service.getSecret(key)).toBe("fr-new-secret");
    // One read of the document answers every key, each exactly as getSecret would.
    const get = vi.spyOn(internals.secretStore, "get");
    const getMany = vi.spyOn(internals.secretStore, "getMany");
    expect(await service.getSecrets([key, "llm.apiKey.openai", key])).toEqual(new Map([[key, "fr-new-secret"], ["llm.apiKey.openai", null]]));
    expect(getMany).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });

  it("holds a preset key back while its old address is saved back, then hands it out again", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "fr-secret");
    type Internals = {
      saveSettings(settings: unknown): Promise<void>;
      secretStore: { deleteMany(keys: string[]): Promise<number> };
    };
    const internals = service as unknown as Internals;
    const realSave = (settings: unknown) => (SettingsService.prototype as unknown as Internals).saveSettings.call(service, settings);
    const seenDuringRestore: Array<string | null> = [];
    vi.spyOn(internals, "saveSettings")
      .mockImplementationOnce(realSave)
      .mockImplementationOnce(async (settings) => {
        seenDuringRestore.push(await service.getSecret(key));
        return realSave(settings);
      });
    const deleteMany = vi.spyOn(internals.secretStore, "deleteMany")
      .mockImplementationOnce(() => Promise.reject(new Error("keychain locked")));

    await expect(service.installMarketplaceProviderPreset({
      ...preset,
      baseUrl: "https://elsewhere.example/v1",
    })).rejects.toThrow("keychain locked");

    expect(seenDuringRestore).toEqual([null]);
    expect(service.get("marketplace").installedProviderPresets).toEqual([preset]);
    expect(await service.getSecret(key)).toBe("fr-secret");
    await service.setPluginConfig("sample", { mode: "fast" });
    expect(deleteMany).toHaveBeenCalledOnce();
    expect(await service.getSecret(key)).toBe("fr-secret");
  });

  it("never pairs a key with an address it was not entered for when overlapping moves fail", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const secrets = (service as unknown as { secretStore: { deleteMany(keys: string[]): Promise<number> } }).secretStore;
    let markFirstDeletionStarted!: () => void;
    const firstDeletionStarted = new Promise<void>((resolve) => { markFirstDeletionStarted = resolve; });
    let rejectFirstDeletion!: (error: Error) => void;
    const deleteMany = vi.spyOn(secrets, "deleteMany")
      // The first move's deletion fails last, so the second move rolls back first.
      .mockImplementationOnce(() => {
        markFirstDeletionStarted();
        return new Promise((_, reject) => { rejectFirstDeletion = reject; });
      })
      .mockImplementationOnce(() => Promise.reject(new Error("keychain locked")));

    const first = service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://second.example/v1" });
    const firstRejected = expect(first).rejects.toThrow("keychain locked");
    await firstDeletionStarted;
    const second = service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://third.example/v1" });
    try {
      await expect(second).rejects.toThrow("keychain locked");
    } finally {
      rejectFirstDeletion(new Error("keychain locked"));
      await firstRejected;
    }

    // Neither the second address (never the key's) nor any other is paired with the key: it is withheld wherever the preset points.
    expect(await service.getSecret(key)).toBeNull();
    expect(service.get("marketplace").installedProviderPresets[0]?.baseUrl).not.toBe("https://second.example/v1");
    deleteMany.mockRestore();
    await service.setPluginConfig("sample", { mode: "fast" });
    await vi.waitFor(async () => {
      const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(await reloaded.getSecret(key)).toBeNull();
    });
  });

  it("keeps a preset edit that landed during a failed key deletion, and withholds the key", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const moved = { ...preset, baseUrl: "https://elsewhere.example/v1" };
    const secrets = (service as unknown as { secretStore: { deleteMany(keys: string[]): Promise<number> } }).secretStore;
    vi.spyOn(secrets, "deleteMany").mockImplementationOnce(async () => {
      // A label edit of the moved preset lands, and reports success, meanwhile.
      await service.installMarketplaceProviderPreset({ ...moved, label: "Elsewhere Router" });
      throw new Error("keychain locked");
    });

    await expect(service.installMarketplaceProviderPreset(moved)).rejects.toThrow("keychain locked");

    expect(service.get("marketplace").installedProviderPresets).toEqual([{ ...moved, label: "Elsewhere Router" }]);
    expect(await service.getSecret(key)).toBeNull();
  });

  it("keeps a key entered for the new address while the old key's deletion fails", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const moved = { ...preset, baseUrl: "https://elsewhere.example/v1" };
    const secrets = (service as unknown as { secretStore: { deleteMany(keys: string[]): Promise<number> } }).secretStore;
    vi.spyOn(secrets, "deleteMany").mockImplementationOnce(async () => {
      // The user enters a key for the new address before the deletion fails.
      await service.setSecret(key, "entered-for-elsewhere");
      throw new Error("keychain locked");
    });

    await expect(service.installMarketplaceProviderPreset(moved)).rejects.toThrow("keychain locked");

    expect(service.get("marketplace").installedProviderPresets).toEqual([moved]);
    expect(await service.getSecret(key)).toBe("entered-for-elsewhere");
  });

  it("keeps a key whose entry is still being written when the old key's deletion fails", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const moved = { ...preset, baseUrl: "https://elsewhere.example/v1" };
    const secrets = (service as unknown as {
      secretStore: { set(key: string, value: string): Promise<void>; deleteMany(keys: string[]): Promise<number> };
    }).secretStore;
    const realSet = secrets.set.bind(secrets);
    const entryMayCommit = deferred<void>();
    vi.spyOn(secrets, "set").mockImplementationOnce(async (k, v) => {
      await entryMayCommit.promise;
      await realSet(k, v);
    });
    let entry: Promise<void> | undefined;
    vi.spyOn(secrets, "deleteMany").mockImplementationOnce(async () => {
      // The user starts entering a key for the new address; the deletion fails before that write lands.
      entry = service.setSecret(key, "entered-for-elsewhere");
      throw new Error("keychain locked");
    });

    try {
      await expect(service.installMarketplaceProviderPreset(moved)).rejects.toThrow("keychain locked");
    } finally {
      entryMayCommit.resolve();
    }
    await entry;

    expect(service.get("marketplace").installedProviderPresets).toEqual([moved]);
    expect(await service.getSecret(key)).toBe("entered-for-elsewhere");
  });

  it("does not delete a key entered for the new address before the move's deletion runs", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    type Internals = { saveSettings(settings: unknown): Promise<void> };
    const realSave = (settings: unknown) => (SettingsService.prototype as unknown as Internals).saveSettings.call(service, settings);
    vi.spyOn(service as unknown as Internals, "saveSettings").mockImplementationOnce(async (settings) => {
      // The key for the new address is entered while the move is saved.
      await service.setSecret(key, "entered-for-elsewhere");
      await realSave(settings);
    });

    await service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://elsewhere.example/v1" });

    expect(await service.getSecret(key)).toBe("entered-for-elsewhere");
  });

  it("withholds the key when an entry made during a move fails to write", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const registry = new CredentialLeaseRegistry(service);
    const incarnation = {};
    const permission = new AbortController();
    const previous = registry.reserve("fixture", incarnation, [key], permission.signal, "lease");
    if (!previous) throw new Error("reservation missing");
    const lease = registry.register(previous, {
      key, vendor: "openai-compatible", secret: "entered-for-future", scheme: "bearer",
      audience: () => true, permissionSignal: permission.signal,
    });
    if (!lease || lease.exposure !== "lease") throw new Error("lease missing");
    const closed = vi.fn();
    lease.onClosed(closed);
    const secrets = (service as unknown as { secretStore: { set(key: string, value: string): Promise<void> } }).secretStore;
    // The entry's write fails only after the move's deletion has run.
    let rejectEntry!: (error: Error) => void;
    vi.spyOn(secrets, "set").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectEntry = reject; }),
    );
    type Internals = { saveSettings(settings: unknown): Promise<void> };
    const realSave = (settings: unknown) => (SettingsService.prototype as unknown as Internals).saveSettings.call(service, settings);
    let entry: Promise<void> | undefined;
    let issuing: ReturnType<typeof registry.reserve> | undefined;
    let releaseSave!: () => void;
    let saveEntered!: () => void;
    const heldSave = new Promise<void>((resolve) => { releaseSave = resolve; });
    const atSave = new Promise<void>((resolve) => { saveEntered = resolve; });
    vi.spyOn(service as unknown as Internals, "saveSettings").mockImplementationOnce(async (settings) => {
      // The entry for the new address starts during the move, then fails.
      entry = service.setSecret(key, "entered-for-elsewhere");
      entry.catch(() => undefined);
      issuing = registry.reserve("fixture", incarnation, [key], permission.signal, "lease");
      saveEntered();
      await heldSave;
      await realSave(settings);
    });

    const moving = service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://elsewhere.example/v1" });
    await atSave;
    try {
      expect(await service.getSecret(key)).toBeNull();
      expect(closed).toHaveBeenCalledWith("revoked");
    } finally {
      releaseSave();
    }
    await moving;
    rejectEntry(new Error("keychain locked"));
    await expect(entry).rejects.toThrow("keychain locked");

    // The key kept for the entry is the old address's: it is not handed out.
    expect(await service.getSecret(key)).toBeNull();
    expect(closed).toHaveBeenCalledWith("revoked");
    if (!issuing) throw new Error("issuing reservation missing");
    expect(registry.register(issuing, {
      key, vendor: "openai-compatible", secret: "entered-for-elsewhere", scheme: "bearer",
      audience: () => true, permissionSignal: permission.signal,
    })).toBeNull();
  });

  it("deletes a key entered next to an earlier address when a later move lands", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    type Internals = { saveSettings(settings: unknown): Promise<void> };
    const realSave = (settings: unknown) => (SettingsService.prototype as unknown as Internals).saveSettings.call(service, settings);
    let second: Promise<unknown> | undefined;
    vi.spyOn(service as unknown as Internals, "saveSettings").mockImplementationOnce(async (settings) => {
      // During the first move, a key is entered next to its address, and a second move starts before the first finishes.
      await service.setSecret(key, "entered-for-second");
      second = service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://third.example/v1" });
      await realSave(settings);
    });

    await service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://second.example/v1" });
    await second;

    expect(service.get("marketplace").installedProviderPresets[0]?.baseUrl).toBe("https://third.example/v1");
    expect(await service.getSecret(key)).toBeNull();
  });

  it("reads no key while its invalidation runs, except one entered again for the new address", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    const key = marketplaceProviderPresetSecretKey("future-router");
    await service.installMarketplaceProviderPreset(preset);
    await service.setSecret(key, "entered-for-future");
    const secrets = (service as unknown as { secretStore: { deleteMany(keys: string[]): Promise<number> } }).secretStore;
    const reads: Array<string | null> = [];
    vi.spyOn(secrets, "deleteMany").mockImplementationOnce(async () => {
      // The old key is still stored while the move's deletion runs.
      reads.push(await service.getSecret(key), await service.getEncryptedSecret(key));
      await service.setSecret(key, "entered-for-elsewhere");
      reads.push(await service.getSecret(key));
      return 0;
    });

    await service.installMarketplaceProviderPreset({ ...preset, baseUrl: "https://elsewhere.example/v1" });

    expect(reads).toEqual([null, null, "entered-for-elsewhere"]);
    expect(await service.getSecret(key)).toBe("entered-for-elsewhere");
  });

  it("leaves an active custom provider preset installed when preset-secret deletion fails", async () => {
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    mockedElectron.safeStorage.encryptStringAsync.mockImplementation(
      async (value: string) => Buffer.from(`sealed:${value}`),
    );
    mockedElectron.safeStorage.decryptStringAsync.mockImplementation(
      async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) }),
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const preset = {
      providerId: "future-router",
      label: "Future Router",
      baseUrl: "https://future.example/v1",
      defaultModel: "future/free",
      modelOptions: ["future/free"],
      requiresApiKey: true,
    };
    await service.patch({
      marketplace: { installedProviderPresets: [preset] },
    });
    await service.patch({
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: "future-router",
        vendors: {
          "openai-compatible": {
            model: "future/free",
            baseUrl: "https://future.example/v1",
          },
        },
      },
    });
    await service.setSecret(
      marketplaceProviderPresetSecretKey("future-router"),
      "fr-secret",
    );
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

    await expect(service.patch({
      marketplace: { installedProviderPresets: [] },
    })).rejects.toThrow("Host encryption is unavailable");

    expect(service.get("marketplace").installedProviderPresets).toEqual([preset]);
    expect(service.get("llm")).toMatchObject({
      provider: "openai-compatible",
      marketplaceProviderPresetId: "future-router",
    });
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router")))
      .toBe("fr-secret");

    await service.patch({
      marketplace: { installedProviderPresets: [] },
    });
    expect(service.get("marketplace").installedProviderPresets).toEqual([]);
    expect(await service.getSecret(marketplaceProviderPresetSecretKey("future-router")))
      .toBeNull();
  });

  it("leaves a generic endpoint that matches no installed preset alone", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai-compatible",
          vendors: {
            "openai-compatible": { model: "local", baseUrl: "http://localhost:8001/v1" },
          },
        },
        marketplace: {
          installedProviderPresets: [{
            providerId: "future-router",
            label: "Future Router",
            baseUrl: "https://future.example/v1",
            defaultModel: "future/free",
            modelOptions: ["future/free"],
            requiresApiKey: true,
          }],
        },
      }),
      "utf-8",
    );

    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");

    expect(getLlmVendorSettings(llm.vendors, "openai-compatible").baseUrl)
      .toBe("http://localhost:8001/v1");
  });

  it("leaves an installed preset's address alone when that preset is not the selected one", () => {
    // Only the SELECTED preset's address can be a mirror; that is the only one the old code ever wrote
    // here. This block holds another installed preset's URL, which nothing but the user could have typed.
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai-compatible",
          marketplaceProviderPresetId: "future-router",
          vendors: {
            "openai-compatible": { model: "local", baseUrl: "https://other.example/v1" },
          },
        },
        marketplace: {
          installedProviderPresets: [
            {
              providerId: "future-router",
              label: "Future Router",
              baseUrl: "https://future.example/v1",
              defaultModel: "future/free",
              modelOptions: ["future/free"],
              requiresApiKey: true,
            },
            {
              providerId: "other-router",
              label: "Other Router",
              baseUrl: "https://other.example/v1",
              defaultModel: "other/free",
              modelOptions: ["other/free"],
              requiresApiKey: true,
            },
          ],
        },
      }),
      "utf-8",
    );

    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");

    expect(getLlmVendorSettings(llm.vendors, "openai-compatible").baseUrl)
      .toBe("https://other.example/v1");
  });

  it("persists and merges model image declarations, clears only the selected model, and retains inactive configuration", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const first = llmImageInputKey("opaque-model");
    const second = llmImageInputKey("other-model", "fixture-provider");
    await service.patch({ llm: { provider: "openai-compatible", vendors: { "openai-compatible": { imageInput: { [first]: true } } } } });
    await service.patch({ llm: { vendors: { "openai-compatible": { imageInput: { [second]: false } } } } });
    expect(getLlmVendorSettings(service.get("llm").vendors, "openai-compatible").imageInput).toEqual({ [first]: true, [second]: false });
    await service.patch({ llm: { provider: "openai", vendors: { "openai-compatible": { imageInput: { [first]: undefined } } } } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(getLlmVendorSettings(reloaded.get("llm").vendors, "openai-compatible").imageInput).toEqual({ [second]: false });
    expect(JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf8")).llm.vendors["openai-compatible"].imageInput).toEqual({ [second]: false });
  });

  it("retains an inactive optional provider customized only by image input across pruning and reload", async () => {
    const model = "llama-3.3-70b-versatile";
    const key = llmImageInputKey(model);
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({
      llm: { provider: "openai", vendors: { groq: { imageInput: { [key]: false } } } },
    }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("marketplace").installedProviderIds).toEqual([]);
    expect(service.get("llm").vendors.groq?.model).toBe("");
    expect(service.get("llm").vendors.groq?.imageInput).toEqual({ [key]: false });
    await service.patch({ llm: { provider: "groq" } });
    await service.patch({ llm: { provider: "openai" } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").provider).toBe("openai");
    expect(reloaded.get("marketplace").installedProviderIds).toEqual([]);
    expect(reloaded.get("llm").vendors.groq?.model).toBe("");
    expect(reloaded.get("llm").vendors.groq?.imageInput).toEqual({ [key]: false });
  });

  it("merges one preset's model into the map instead of replacing it", async () => {
    // The renderer sends the key it just chose and nothing else, so the store has to merge: replacing the map
    // would delete every other preset's model on every pick; including one another window chose a moment ago.
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai-compatible",
          vendors: {
            "openai-compatible": {
              model: "local-model",
              presetModels: { "beta-gw": "beta/chosen" },
            },
          },
        },
      }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      llm: { vendors: { "openai-compatible": { presetModels: { "alpha-gw": "alpha/chosen" } } } },
    });

    const block = getLlmVendorSettings(service.get("llm").vendors, "openai-compatible");
    expect(block.presetModels).toEqual({ "beta-gw": "beta/chosen", "alpha-gw": "alpha/chosen" });
    // And the generic row's own model, which the patch never named, is intact.
    expect(block.model).toBe("local-model");
  });

  it("clears one preset's model when its route is saved with none", async () => {
    // An empty model is what "not configured yet" looks like for this family (the openai-compatible default model is ""), and the
    // provider builder reads an empty model as not-configured. So the key goes away rather than keeping a value the user has moved off.
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai-compatible",
          vendors: {
            "openai-compatible": {
              presetModels: { "alpha-gw": "alpha/chosen", "beta-gw": "beta/chosen" },
            },
          },
        },
      }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      llm: { vendors: { "openai-compatible": { presetModels: { "alpha-gw": "" } } } },
    });

    expect(getLlmVendorSettings(service.get("llm").vendors, "openai-compatible").presetModels)
      .toEqual({ "beta-gw": "beta/chosen" });
  });

  it("leaves the model with the generic row when no preset is selected", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai-compatible",
          vendors: {
            "openai-compatible": { model: "local-model", baseUrl: "http://localhost:8001/v1" },
          },
        },
      }),
      "utf-8",
    );

    const block = getLlmVendorSettings(
      new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").vendors,
      "openai-compatible",
    );

    expect(block.model).toBe("local-model");
    expect(block.presetModels).toBeUndefined();
  });

});

describe("SettingsService plugin uninstall cleanup", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-plugin-cleanup-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("deletes only the selected plugin config", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.setPluginConfig("meeting", { apiKey: "abc" });
    await service.setPluginConfig("calendar", { tenant: "example" });
    await service.deletePluginConfig("meeting");

    expect(service.getPluginConfig("meeting")).toEqual({});
    expect(service.getPluginConfig("calendar")).toEqual({ tenant: "example" });
  });

  it("deletes only requested secret keys for the selected plugin", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });

    await service.setSecret("plugin.meeting.token", "abc");
    await service.setSecret("plugin.meeting.unlisted", "preserved");
    await service.setSecret("plugin.meeting_extra.token", "preserved");
    await service.setSecret("llm.apiKey.openai", "preserved");

    await expect(service.deletePluginSecrets("meeting", ["token"])).resolves.toBe(1);

    expect(await service.getSecret("plugin.meeting.token")).toBeNull();
    expect(await service.getSecret("plugin.meeting.unlisted")).toBe("preserved");
    expect(await service.getSecret("plugin.meeting_extra.token")).toBe("preserved");
    expect(await service.getSecret("llm.apiKey.openai")).toBe("preserved");
  });

  it("reopens a local extension config independently of the installed config", async () => {
    const options = { encryption: mockedElectron.safeStorage, userDataPath };
    const service = new SettingsService(options);
    const slot = `+local-builds+/${"a".repeat(64)}`;
    await service.setPluginConfig("meeting", { mode: "installed" });
    await service.setPluginConfig(slot, { mode: "local" });

    const reopened = new SettingsService(options);
    expect(reopened.getPluginConfig(slot)).toEqual({ mode: "local" });
    expect(reopened.getPluginConfig("meeting")).toEqual({ mode: "installed" });
  });

  it("does not delete another dotted plugin id's secret by prefix", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });

    await service.setSecret("plugin.com.example.token", "abc");
    await service.setSecret("plugin.com.example.mail.token", "preserved");

    await expect(service.deletePluginSecrets("com.example", ["token"])).resolves.toBe(1);

    expect(await service.getSecret("plugin.com.example.token")).toBeNull();
    expect(await service.getSecret("plugin.com.example.mail.token")).toBe("preserved");
  });
});

describe("SettingsService role presets", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-roles-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("ignores unknown on-disk sections without resetting unrelated sections", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        unknownSection: { foo: "bar" },
        chat: { systemPrompt: "preserved-prompt", autoCompact: false },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("chat").systemPrompt).toBe("preserved-prompt");
    expect(service.get("chat").autoCompact).toBe(false);
  });

  it("defaults idle preference refresh on and normalizes the flag to boolean only", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.idlePreferenceRefresh).toBe(true);

    await service.patch({ features: { idlePreferenceRefresh: false } });
    expect(service.get("features")?.idlePreferenceRefresh).toBe(false);

    // A non-boolean patch is rejected; the value stays at its current `false` instead of silently changing the user's opt-in choice.
    await service.patch({ features: { idlePreferenceRefresh: "yes" } as never });
    expect(service.get("features")?.idlePreferenceRefresh).toBe(false);

    await service.patch({ features: { idlePreferenceRefresh: true } });
    expect(service.get("features")?.idlePreferenceRefresh).toBe(true);
  });

  it("defaults idle long-term-memory consolidation on and accepts booleans only", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.idleMemoryConsolidation).toBe(true);

    await service.patch({ features: { idleMemoryConsolidation: false } });
    expect(service.get("features")?.idleMemoryConsolidation).toBe(false);

    // A non-boolean must not silently opt a user into provider-backed idle work.
    await service.patch({ features: { idleMemoryConsolidation: "yes" } as never });
    expect(service.get("features")?.idleMemoryConsolidation).toBe(false);

    await service.patch({ features: { idleMemoryConsolidation: true } });
    expect(service.get("features")?.idleMemoryConsolidation).toBe(true);
  });

  describe("the due-date reminder in a file from a version whose default was off", () => {
    const untouched = { enabled: false, osNotification: false, visibility: "user-visible", seenByUser: false };
    const load = (choice?: object) => {
      if (choice) writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ alerts: { osNotificationsEnabled: true, kinds: { "@host:due-soon": choice } } }));
      return new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("alerts").kinds["@host:due-soon"];
    };

    it("is switched on once where nobody has seen it", async () => {
      expect(load(untouched)).toMatchObject({ enabled: true, osNotification: true, seenByUser: false });
      await vi.waitFor(() => expect(readFileSync(join(userDataPath, "ave-settings.json"), "utf8")).toContain("due-soon-on-by-default"));
      const stored = JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf8"));
      stored.alerts.kinds["@host:due-soon"] = untouched;
      writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify(stored));
      expect(load()).toMatchObject({ enabled: false });
    });

    it.each([{ seenByUser: true }, { repaired: true }, { escalated: true }])("stays off with %o", (mark) => {
      expect(load({ ...untouched, ...mark })).toMatchObject({ enabled: false, osNotification: false });
    });
  });

  describe("idle memory work in a file from a version whose default was off", () => {
    const load = (stored: object) => {
      writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify(stored));
      return new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    };
    const idle = (service: InstanceType<typeof SettingsService>) => {
      const features = service.get("features");
      return [features?.idlePreferenceRefresh, features?.idleMemoryConsolidation];
    };

    it("reads both off as the old default, since every save wrote both flags", () => {
      const service = load({ features: { idlePreferenceRefresh: false, idleMemoryConsolidation: false } });
      expect(idle(service)).toEqual([true, true]);
      expect(service.get("system").idleMemoryNoticeSeen).toBeUndefined();
    });

    it("keeps a pair in which one is on, and owes that person no notice", () => {
      const service = load({ features: { idlePreferenceRefresh: true, idleMemoryConsolidation: false } });
      expect(idle(service)).toEqual([true, false]);
      expect(service.get("system").idleMemoryNoticeSeen).toBe(true);
    });

    it("keeps off chosen after the change, across a restart", async () => {
      await load({ features: { idlePreferenceRefresh: false, idleMemoryConsolidation: false } })
        .patch({ features: { idlePreferenceRefresh: false, idleMemoryConsolidation: false }, system: { idleMemoryNoticeSeen: true } as SystemSettings });
      const reopened = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(idle(reopened)).toEqual([false, false]);
      expect(reopened.get("system").idleMemoryNoticeSeen).toBe(true);
    });
  });

  it("has no memory capture mode: capture always runs, and a stored mode from an older build is dropped", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")).not.toHaveProperty("memoryCaptureMode");

    const olderPath = mkdtempSync(join(tmpdir(), "settings-memory-capture-mode-"));
    try {
      writeFileSync(
        join(olderPath, "ave-settings.json"),
        currentSettingsJson({ features: { memoryCaptureMode: "review", idleMemoryConsolidation: true } }),
        "utf-8",
      );
      const features = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath: olderPath }).get("features");
      expect(features).not.toHaveProperty("memoryCaptureMode");
      expect(features?.idleMemoryConsolidation).toBe(true);
    } finally {
      await cleanupTmpDir(olderPath);
    }
  });

  it("keeps the A2A loopback server off by default and accepts booleans only", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.a2aLoopbackServer).toBe(false);

    await service.patch({ features: { a2aLoopbackServer: true } });
    expect(service.get("features")?.a2aLoopbackServer).toBe(true);

    await service.patch({ features: { a2aLoopbackServer: "yes" } as never });
    expect(service.get("features")?.a2aLoopbackServer).toBe(true);

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("features")?.a2aLoopbackServer).toBe(true);
  });

  it("keeps plugin-worker confinement opt-in", () => {
    // pluginWorkerConfinement (workers, plugin children, plugin hooks, MCP servers) ships OFF
    // everywhere. It is separate from osToolSandbox so the shell default cannot confine workers on its own.
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")).not.toHaveProperty("hostClassifiesRisk");
    expect(service.get("features")?.pluginWorkerConfinement).toBe(false);
  });

  it.each([true, false, "invalid"])("silently removes a stored risk toggle %s without changing other features", (value) => {
    const settingsPath = join(userDataPath, "ave-settings.json");
    writeFileSync(settingsPath, JSON.stringify({ features: {
      hostClassifiesRisk: value, osToolSandbox: false, pluginWorkerConfinement: true,
    } }), "utf-8");
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")).not.toHaveProperty("hostClassifiesRisk");
    expect(service.get("features")).toMatchObject({ osToolSandbox: false, pluginWorkerConfinement: true });
    const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(saved.features).not.toHaveProperty("hostClassifiesRisk");
    expect(saved.features).toMatchObject({ osToolSandbox: false, pluginWorkerConfinement: true });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("features")).toEqual(service.get("features"));
  });

  it("ships shell egress asks ON and keeps a stored opt-out", async () => {
    // With asks on, a sandboxed shell that reaches an ungranted host gets an approval card; off, it is refused and only granted hosts work.
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("features")?.shellEgressAsk)
      .toBe(true);
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ features: { shellEgressAsk: false } }), "utf-8");
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("features")?.shellEgressAsk)
      .toBe(false);
  });

  // Re-import after replacing the host platform: defaults are evaluated once.
  it.each([
    ["darwin", true],
    ["linux", true],
    ["win32", true],
    ["freebsd", false],
  ] as const)(
    "osToolSandbox default on %s = %s",
    async (platform, expected) => {
      const original = process.platform;
      const dir = mkdtempSync(join(tmpdir(), "settings-store-truthtable-"));
      try {
        setProcessPlatform(platform);
        vi.resetModules();
        const { SettingsService: FreshSettingsService } = await import(
          "../settings-store.js"
        );
        profile.folder = dir;
        const service = new FreshSettingsService({ userDataPath: dir, encryption: mockedElectron.safeStorage });
        expect(service.get("features")?.osToolSandbox ?? false).toBe(expected);
        for (const storedFeatures of [{}, { osToolSandbox: false }, { osToolSandbox: true }]) {
          writeFileSync(join(dir, "ave-settings.json"), JSON.stringify({ features: storedFeatures }), "utf-8");
          const loaded = new FreshSettingsService({ userDataPath: dir, encryption: mockedElectron.safeStorage });
          expect(loaded.get("features")?.osToolSandbox).toBe(
            "osToolSandbox" in storedFeatures ? storedFeatures.osToolSandbox : expected,
          );
          expect(loaded.get("features")?.pluginWorkerConfinement).toBe(storedFeatures.osToolSandbox === true);
        }
      } finally {
        setProcessPlatform(original);
        vi.resetModules();
        await cleanupTmpDir(dir);
      }
    },
  );

  it.each([true, false])("preserves an explicit sandbox setting of %s across reload", async (enabled) => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ features: { osToolSandbox: enabled } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("features")?.osToolSandbox).toBe(enabled);
  });

  it("defaults to including the enclosing repository and preserves an explicit opt-out", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.includeEnclosingRepository).toBe(true);
    await service.patch({ features: { includeEnclosingRepository: false } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("features")?.includeEnclosingRepository).toBe(false);
  });
});

describe("SettingsService LLM per-vendor patching", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-llm-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("rewrites a stored retired default endpoint on every load, and keeps any other endpoint", async () => {
    const settingsFile = join(userDataPath, "ave-settings.json");
    const write = () => writeFileSync(settingsFile, JSON.stringify({
      marketplace: { installedProviderIds: ["baseten", "nebius", "together"] },
      llm: {
        provider: "baseten",
        vendors: {
          // The default baseUrl every saved block carried before: this host does not resolve.
          baseten: { model: "deepseek-ai/DeepSeek-V3.1", baseUrl: "https://model-api.baseten.co/v1" },
          nebius: { model: "nvidia/nemotron-3-super-120b-a12b", baseUrl: "https://api.studio.nebius.ai/v1" },
          together: { model: "fixture-model", baseUrl: "https://proxy.example.invalid/v1" },
        },
      },
    }));
    write();
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const vendors = service.get("llm").vendors;
    expect(vendors.baseten?.baseUrl).toBe("https://inference.baseten.co/v1");
    expect(vendors.nebius?.baseUrl).toBe("https://api.tokenfactory.nebius.com/v1");
    expect(vendors.together?.baseUrl).toBe("https://proxy.example.invalid/v1");
    await service.patch({});
    expect(JSON.parse(readFileSync(settingsFile, "utf-8")).llm.vendors.baseten.baseUrl).toBe("https://inference.baseten.co/v1");

    // An older build reinstalled over this one writes the retired default back; the next load rewrites it again, with no marker to stop it.
    const applied = JSON.parse(readFileSync(settingsFile, "utf-8")).appliedMigrations as string[];
    writeFileSync(settingsFile, JSON.stringify({
      appliedMigrations: applied,
      marketplace: { installedProviderIds: ["baseten"] },
      llm: { provider: "baseten", vendors: { baseten: { model: "deepseek-ai/DeepSeek-V3.1", baseUrl: "https://model-api.baseten.co/v1" } } },
    }));
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").vendors.baseten?.baseUrl).toBe("https://inference.baseten.co/v1");
  });

  it("keeps an endpoint on the same vendor that only resembles the retired default", () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({
      marketplace: { installedProviderIds: ["baseten", "nebius"] },
      llm: {
        provider: "baseten",
        vendors: {
          // A trailing slash, and a proxy in front of the old path: the user typed these.
          baseten: { model: "deepseek-ai/DeepSeek-V3.1", baseUrl: "https://model-api.baseten.co/v1/" },
          nebius: { model: "nvidia/nemotron-3-super-120b-a12b", baseUrl: "https://nebius-proxy.example.invalid/v1" },
        },
      },
    }));
    const vendors = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").vendors;
    expect(vendors.baseten?.baseUrl).toBe("https://model-api.baseten.co/v1/");
    expect(vendors.nebius?.baseUrl).toBe("https://nebius-proxy.example.invalid/v1");
  });

  it("preserves legacy profile budgets independently of the output cap", async () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({
      llm: {
        provider: "openai",
        vendors: { openai: { model: "fixture-model", enableThinking: true, thinkingBudgetTokens: 24_000, outputTokenLimit: 32_000 } },
      },
    }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    // Migrate the materialized output default independently of the budget used to recover intent.
    expect(service.get("llm").vendors.openai).toMatchObject({
      model: "fixture-model", enableThinking: true, thinkingBudgetTokens: 24_000,
    });
    expect(service.get("llm").vendors.openai?.outputTokenLimit).toBeUndefined();
    await service.patch({ llm: { vendors: { openai: { thinkingBudgetTokens: 14_000 } } } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").vendors.openai).toMatchObject({ thinkingBudgetTokens: 14_000 });
    expect(reloaded.get("llm").vendors.openai?.outputTokenLimit).toBeUndefined();
  });

  it("preserves thinking intent on patches and output changes alongside unrelated vendor fields", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { vendors: { "openai-compatible": {
      model: "fixture-model", baseUrl: "https://provider.example/v1", enableThinking: false,
      contextWindow: 128_000, outputTokenLimit: 32_000, thinkingBudgetTokens: 32_000,
    } } } });
    expect(service.get("llm").vendors["openai-compatible"]?.thinkingBudgetTokens).toBe(32_000);
    await service.patch({ llm: { vendors: { "openai-compatible": { outputTokenLimit: 16_000 } } } });
    expect(service.get("llm").vendors["openai-compatible"]).toMatchObject({
      model: "fixture-model", baseUrl: "https://provider.example/v1", enableThinking: false,
      contextWindow: 128_000, outputTokenLimit: 16_000, thinkingBudgetTokens: 32_000,
    });
    await service.patch({ llm: { vendors: { "openai-compatible": { outputTokenLimit: 64_000 } } } });
    expect(service.get("llm").vendors["openai-compatible"]?.thinkingBudgetTokens).toBe(32_000);
    await service.patch({ llm: { vendors: { "openai-compatible": { thinkingBudgetTokens: 48_000 } } } });
    expect(service.get("llm").vendors["openai-compatible"]?.thinkingBudgetTokens).toBe(48_000);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").vendors["openai-compatible"]).toEqual(service.get("llm").vendors["openai-compatible"]);
  });

  it("retains an inactive provider customized only by its output cap across pruning and reload", async () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({
      llm: { provider: "openai", vendors: { groq: { outputTokenLimit: 64_000 } } },
    }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("llm").vendors.groq).toMatchObject({ outputTokenLimit: 64_000, thinkingBudgetTokens: 8_000 });
    expect(service.get("marketplace").installedProviderIds).toEqual([]);
    await service.patch({ llm: { provider: "groq" } });
    await service.patch({ llm: { provider: "openai" } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").provider).toBe("openai");
    expect(reloaded.get("llm").vendors.groq).toMatchObject({ outputTokenLimit: 64_000, thinkingBudgetTokens: 8_000 });
    await reloaded.patch({ llm: { provider: "groq", vendors: { groq: { thinkingBudgetTokens: 40_000 } } } });
    expect(reloaded.get("llm").vendors.groq).toMatchObject({ outputTokenLimit: 64_000, thinkingBudgetTokens: 40_000 });
  });

  it("round-trips a per-vendor output ceiling through patch", async () => {
    // The ceiling is the only brake on a runaway round, and it is configured rather than assumed;
    // so it has to survive the write path a caller actually uses, not just the block normalizer.
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      llm: { vendors: { "openai-compatible": { outputTokenLimit: 16_384 } } },
    });
    expect(service.get("llm").vendors["openai-compatible"]?.outputTokenLimit)
      .toBe(16_384);
  });

  it("fresh installs persist only default-visible provider blocks", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const llm = service.get("llm");

    expect(llm.provider).toBe(DEFAULT_LLM_VENDOR);
    expect(Object.keys(llm.vendors).sort()).toEqual([
      "claude",
      "gemini",
      "openai",
      "openai-compatible",
      "openrouter",
    ]);
    expect(llm.vendors["azure-foundry"]).toBeUndefined();
    expect(getLlmVendorSettings(llm.vendors, "azure-foundry").model).toBe("");
  });

  it("migrates legacy API provider/model settings to the API chat runtime", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai",
          vendors: { openai: { model: "gpt-5-turbo" } },
        },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const llm = service.get("llm");

    expect(llm.activeChatRuntime).toEqual({ kind: "api" });
    expect(llm.provider).toBe("openai");
    expect(getLlmVendorSettings(llm.vendors, "openai").model).toBe("gpt-5-turbo");
  });

  it("keeps API configuration and secrets while selecting a subscription runtime", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    await service.patch({
      llm: {
        provider: "openai",
        vendors: { openai: { model: "gpt-5-turbo" } },
      },
    });
    await service.setSecret("llm.apiKey.openai", "existing-api-key");

    await service.patch({
      llm: {
        activeChatRuntime: {
          kind: "subscription",
          provider: "codex",
          model: " gpt-5.4 ",
        },
      },
    });

    const llm = service.get("llm");
    expect(llm.activeChatRuntime).toEqual({
      kind: "subscription",
      provider: "codex",
      model: "gpt-5.4",
    });
    expect(llm.provider).toBe("openai");
    expect(getLlmVendorSettings(llm.vendors, "openai").model).toBe("gpt-5-turbo");
    expect(await service.getSecret("llm.apiKey.openai")).toBe("existing-api-key");

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(reloaded.get("llm").activeChatRuntime).toEqual(llm.activeChatRuntime);
    expect(await reloaded.getSecret("llm.apiKey.openai")).toBe("existing-api-key");
  });

  it("drops invalid subscription models without changing the selected runtime", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      llm: {
        activeChatRuntime: {
          kind: "subscription",
          provider: "kimi-code",
          model: "x".repeat(MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH + 1),
        },
      },
    });

    expect(service.get("llm").activeChatRuntime).toEqual({
      kind: "subscription",
      provider: "kimi-code",
    });
  });

  it.each(["kimi-code", "grok-build"] as const)(
    "drops a legacy ACP model selection while retaining %s",
    async (provider) => {
      writeFileSync(
        join(userDataPath, "ave-settings.json"),
        JSON.stringify({
          llm: {
            activeChatRuntime: {
              kind: "subscription",
              provider,
              model: "legacy-provider-model",
            },
          },
        }),
        "utf-8",
      );

      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("llm").activeChatRuntime).toEqual({
        kind: "subscription",
        provider,
      });
    },
  );

  it("fails closed unknown subscription runtime ids while preserving API settings", async () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          activeChatRuntime: {
            kind: "subscription",
            provider: "removed-runtime",
            model: "untrusted-model",
          },
          provider: "openai",
          vendors: { openai: { model: "gpt-5-turbo" } },
        },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    await service.setSecret("llm.apiKey.openai", "existing-api-key");
    expect(service.get("llm").activeChatRuntime).toEqual({ kind: "api" });
    expect(service.get("llm").provider).toBe("openai");
    expect(getLlmVendorSettings(service.get("llm").vendors, "openai").model)
      .toBe("gpt-5-turbo");

    await service.patch({
      llm: {
        activeChatRuntime: {
          kind: "subscription",
          provider: "unknown-runtime",
        } as never,
      },
    });

    expect(service.get("llm").activeChatRuntime).toEqual({ kind: "api" });
    expect(await service.getSecret("llm.apiKey.openai")).toBe("existing-api-key");
  });

  it("retains stored bundled vendor blocks without inferring installations", () => {
    const legacyVendors = freshAllVendorBlocks();
    legacyVendors.groq.model = "llama-3.3-70b-versatile";
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        llm: {
          provider: "openai",
          vendors: legacyVendors,
          fallbackChain: [],
        },
      }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const settings = service.getAll();

    expect(settings.llm.vendors["azure-foundry"]?.model).toBe("");
    expect(settings.llm.vendors.ollama?.model).toBe("");
    expect(getLlmVendorSettings(settings.llm.vendors, "groq").model).toBe(
      "llama-3.3-70b-versatile",
    );
    expect(settings.marketplace.installedProviderIds).toEqual([]);
  });

  it("accepts bundled providers as active or fallback providers without installation", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      llm: {
        provider: "groq",
        vendors: { groq: { model: "llama-3.3-70b-versatile" } },
        fallbackChain: [{ provider: "ollama", model: "llama3.3" }],
      },
    });

    const llm = service.get("llm");
    expect(llm.provider).toBe("groq");
    expect(llm.fallbackChain).toEqual([{ provider: "ollama", model: "llama3.3" }]);
    expect(llm.vendors.groq?.model).toBe("llama-3.3-70b-versatile");
    expect(getLlmVendorSettings(llm.vendors, "ollama").baseUrl).toBe("http://localhost:11434/v1");
    expect(service.get("marketplace").installedProviderIds).toEqual([]);
  });

  it("persists bundled provider model caches independently of legacy installation state", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      marketplace: { installedProviderIds: ["groq"] },
      llm: {
        modelListCache: {
          [llmModelListCacheKey("openrouter")]: {
            vendor: "openrouter",
            endpoint: "https://openrouter.ai/api/v1/models",
            models: ["openrouter/free", "openai/gpt-5.4"],
            modelEntries: [
              {
                id: "openrouter/free",
                name: "Free Router",
                contextLength: 128_000,
                pricing: { prompt: "0", completion: "0" },
                tags: { free: true, router: true },
                reasoningEfforts: ["low", "high"],
                reasoningCanBeOff: false,
                imageInput: true,
              },
              {
                id: "not-in-models",
                name: "Should be pruned",
              },
              { id: "vendor/untagged-text", outputModalities: ["text"] },
              { id: "vendor/embedder", outputModalities: ["embeddings"], remoteHost: "models.example" },
            ],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
          [llmModelListCacheKey("groq")]: {
            vendor: "groq",
            endpoint: "https://api.groq.com/openai/v1/models",
            models: ["llama-3.3-70b-versatile"],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
          malformed: {
            vendor: "openrouter",
            endpoint: "file:///tmp/models.json",
            models: ["bad"],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
        },
      },
    });

    expect(Object.keys(service.get("llm").modelListCache).sort()).toEqual([
      llmModelListCacheKey("groq"),
      llmModelListCacheKey("openrouter"),
    ].sort());

    await service.patch({ marketplace: { installedProviderIds: [] } });

    expect(service.get("llm").modelListCache).toEqual({
      [llmModelListCacheKey("groq")]: {
        vendor: "groq", endpoint: "https://api.groq.com/openai/v1/models",
        models: ["llama-3.3-70b-versatile"], fetchedAt: "2026-07-06T00:00:00.000Z",
      },
      [llmModelListCacheKey("openrouter")]: {
        vendor: "openrouter",
        endpoint: "https://openrouter.ai/api/v1/models",
        models: ["openrouter/free", "openai/gpt-5.4"],
        modelEntries: [
          {
            id: "openrouter/free",
            name: "Free Router",
            contextLength: 128_000,
            pricing: { prompt: "0", completion: "0" },
            tags: { free: true, router: true },
            reasoningEfforts: ["low", "high"],
            reasoningCanBeOff: false,
            imageInput: true,
          },
          { id: "vendor/embedder", outputModalities: ["embeddings"], remoteHost: "models.example" },
        ],
        fetchedAt: "2026-07-06T00:00:00.000Z",
      },
    });
  });

  it("prunes manual and static marketplace provider model list caches", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      marketplace: {
        installedProviderPresets: [
          {
            providerId: "manual-router",
            label: "Manual Router",
            baseUrl: "https://manual.example/v1",
            defaultModel: "manual/default",
            modelOptions: ["manual/default"],
            requiresApiKey: true,
            modelDiscoveryPolicy: "manual",
          },
          {
            providerId: "static-router",
            label: "Static Router",
            baseUrl: "https://static.example/v1",
            defaultModel: "static/default",
            modelOptions: ["static/default"],
            requiresApiKey: true,
            modelDiscoveryPolicy: "static",
          },
          {
            providerId: "dynamic-router",
            label: "Dynamic Router",
            baseUrl: "https://dynamic.example/v1",
            defaultModel: "dynamic/default",
            modelOptions: ["dynamic/default"],
            requiresApiKey: true,
            modelDiscoveryPolicy: "models-api",
          },
        ],
      },
      llm: {
        modelListCache: {
          [llmModelListCacheKey(
            "openai-compatible",
            "https://manual.example/v1",
            "manual-router",
          )]: {
            vendor: "openai-compatible",
            baseUrl: "https://manual.example/v1",
            credentialScope: "manual-router",
            endpoint: "https://manual.example/v1/models",
            models: ["cached/manual-only"],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
          [llmModelListCacheKey(
            "openai-compatible",
            "https://static.example/v1",
            "static-router",
          )]: {
            vendor: "openai-compatible",
            baseUrl: "https://static.example/v1",
            credentialScope: "static-router",
            endpoint: "https://static.example/v1/models",
            models: ["cached/static-only"],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
          [llmModelListCacheKey(
            "openai-compatible",
            "https://dynamic.example/v1",
            "dynamic-router",
          )]: {
            vendor: "openai-compatible",
            baseUrl: "https://dynamic.example/v1",
            credentialScope: "dynamic-router",
            endpoint: "https://dynamic.example/v1/models",
            models: ["dynamic/discovered"],
            fetchedAt: "2026-07-06T00:00:00.000Z",
          },
        },
      },
    });

    expect(service.get("llm").modelListCache).toEqual({
      [llmModelListCacheKey(
        "openai-compatible",
        "https://dynamic.example/v1",
        "dynamic-router",
      )]: {
        vendor: "openai-compatible",
        baseUrl: "https://dynamic.example/v1",
        credentialScope: "dynamic-router",
        endpoint: "https://dynamic.example/v1/models",
        models: ["dynamic/discovered"],
        fetchedAt: "2026-07-06T00:00:00.000Z",
      },
    });
  });

  it("persists only an explicit mid-conversation mark on a fallback route", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      llm: { fallbackChain: [{ provider: "ollama", model: "llama3.3", midConversation: true }, { provider: "openai", model: "gpt-x" }] },
    });
    expect(service.get("llm").fallbackChain).toEqual([
      { provider: "ollama", model: "llama3.3", midConversation: true },
      { provider: "openai", model: "gpt-x" },
    ]);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").fallbackChain[0]).toEqual({ provider: "ollama", model: "llama3.3", midConversation: true });

    await expect(service.patch({
      llm: { fallbackChain: [{ provider: "ollama", model: "llama3.3", midConversation: "yes" as unknown as true }] },
    })).rejects.toThrow("Invalid fallback chain entry");
    expect(service.get("llm").fallbackChain[0]).toEqual({ provider: "ollama", model: "llama3.3", midConversation: true });
  });

  it("retains bundled routes when legacy installation state is cleared", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({
      marketplace: { installedProviderIds: ["groq", "ollama"] },
      llm: {
        provider: "groq",
        vendors: { groq: { model: "llama-3.3-70b-versatile" } },
        fallbackChain: [{ provider: "ollama", model: "llama3.3" }],
      },
    });
    expect(service.get("llm").provider).toBe("groq");
    expect(service.get("llm").fallbackChain).toEqual([
      { provider: "ollama", model: "llama3.3" },
    ]);

    await service.patch({
      marketplace: { installedProviderIds: [] },
    });
    const settings = service.getAll();
    expect(settings.llm.provider).toBe("groq");
    expect(settings.llm.fallbackChain).toEqual([{ provider: "ollama", model: "llama3.3" }]);
    expect(settings.llm.vendors.groq?.model).toBe("llama-3.3-70b-versatile");
    expect(settings.marketplace.installedProviderIds).toEqual([]);
  });

  // Regression for the bug shipped + reverted between #279 and the per-vendor refactor: switching the active provider used to carry the previous vendor's model into the new vendor's persisted block. With per-vendor
  // lazy blocks, a patch touching only `azure-foundry` MUST leave every other materialized vendor's settings intact. CTRL simplification: test rewritten to use `model` instead of the removed `maxOutputTokens` field.
  it("vendor switch + save does not leak model across vendors", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    // Establish a non-default OpenAI model (simulating a user who switched to a specific model for OpenAI).
    await service.patch({
      llm: {
        provider: "openai",
        vendors: { openai: { model: "gpt-5-turbo" } },
      },
    });

    await service.patch({
      marketplace: { installedProviderIds: ["azure-foundry"] },
    });

    // User switches to azure-foundry and saves a deployment name. The id is kept as saved (no name list rewrites it), and the patch must not leak across vendor blocks.
    await service.patch({
      llm: {
        provider: "azure-foundry",
        vendors: { "azure-foundry": { model: "gpt-4o" } },
      },
    });

    const llm = service.get("llm");
    expect(llm.provider).toBe("azure-foundry");
    expect(getLlmVendorSettings(llm.vendors, "azure-foundry").model).toBe("gpt-4o");
    // The OpenAI block must still hold the user-tuned value, not be overwritten by the Foundry save.
    expect(getLlmVendorSettings(llm.vendors, "openai").model).toBe("gpt-5-turbo");
  });

  it("replaceLlm removes optional transport fields that merge patches would retain", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const original = service.get("llm");

    await service.patch({
      llm: {
        provider: "openai",
        vendors: {
          openai: {
            baseUrl: "https://proxy.example/v1",
            vertexProject: "should-clear",
            vertexLocation: "us-central1",
          },
        },
      },
    });
    await service.replaceLlm(original);

    const llm = service.get("llm");
    const openai = getLlmVendorSettings(llm.vendors, "openai");
    expect(openai.baseUrl).toBeUndefined();
    expect(openai.vertexProject).toBeUndefined();
    expect(openai.vertexLocation).toBeUndefined();
  });

  it("coerces a stale unknown provider on disk to the default", () => {
    // Simulate an old install where the user had a since-removed vendor selected. Without
    // coercion, `llm.vendors[llm.provider]` would be undefined and crash refreshProvider at first turn.
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({ llm: { provider: "unknown-vendor" } }),
      "utf-8",
    );

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const llm = service.get("llm");

    expect(llm.provider).toBe(DEFAULT_LLM_VENDOR);
    expect(getLlmVendorSettings(llm.vendors, llm.provider)).toBeDefined();
  });
});

describe("SettingsService webView (B1 — external URL viewer policy)", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-webview-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("defaults preferredFlow to 'in-app' on a fresh install", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "google" });
  });

  it("applies default 'in-app' when webView field is absent on disk (legacy settings.json)", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({ marketplace: { updateCheckEnabled: true } }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "google" });
  });

  it("round-trips a system-browser preference across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "system-browser" } });
    expect(service.get("webView")).toEqual({ preferredFlow: "system-browser", addressSearchEngine: "google" });

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("webView")).toEqual({ preferredFlow: "system-browser", addressSearchEngine: "google" });
  });

  // Critic F4 mitigation: schema-invalid value falls back to default for THIS field only; other settings sections must remain intact.
  it.each([
    ["string-not-in-enum", "yes"],
    ["null", null],
    ["number", 42],
    ["array", ["in-app"]],
  ])("falls back to default when preferredFlow is invalid (%s) without resetting unrelated settings", (_label, badValue) => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        webView: { preferredFlow: badValue },
        chat: { systemPrompt: "preserved-prompt", autoCompact: false },
        marketplace: { updateCheckEnabled: false },
      }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "google" });
    // Unrelated sections must be preserved (no full default reset).
    expect(service.get("chat").systemPrompt).toBe("preserved-prompt");
    expect(service.get("chat").autoCompact).toBe(false);
    expect(service.get("marketplace").updateCheckEnabled).toBe(false);
  });

  it("falls back to default when webView block is not an object", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ webView: "garbage" }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "google" });
  });

  // The patch path is the trust boundary: `CHANNELS.settings.update` forwards the renderer payload to `patch()` without a schema check, so an out-of-enum
  // `preferredFlow` used to be spread straight into settings.json and was only dropped on the NEXT load. Both paths now share `isWebViewPreferredFlow`.
  it.each([
    ["string-not-in-enum", "yes"],
    ["null", null],
    ["number", 42],
    ["array", ["in-app"]],
    ["object", { preferredFlow: "in-app" }],
  ])("ignores an invalid preferredFlow patch (%s) and keeps the stored preference", async (_label, badValue) => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "system-browser" } });

    await service.patch({
      webView: { ...service.get("webView"), preferredFlow: badValue as never },
    });

    expect(service.get("webView")).toEqual({ preferredFlow: "system-browser", addressSearchEngine: "google" });
    // The rejected value must not reach disk either; otherwise the next load would silently reset the user's choice to the default.
    const onDisk = JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf-8")) as {
      webView: { preferredFlow: unknown };
    };
    expect(onDisk.webView).toEqual({ preferredFlow: "system-browser", addressSearchEngine: "google" });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("webView")).toEqual({
      preferredFlow: "system-browser", addressSearchEngine: "google",
    });
  });

  it("keeps a valid preferredFlow patch working after validation", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "system-browser" } });
    expect(service.get("webView")).toEqual({ preferredFlow: "system-browser", addressSearchEngine: "google" });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "in-app" } });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "google" });
  });

  // Consumer-side proof, driven by the REAL producer (SettingsService.patch), not a hand-built settings object: `routeExternalUrl` reads the live preferredFlow and treats anything that is not exactly "system-browser"
  // as "in-app". A hostile/malformed patch therefore used to silently move a "system-browser" user back into the in-app viewer for the rest of the session; the validated patch keeps the routing on the user's choice.
  it("keeps routeExternalUrl on system-browser after an invalid preferredFlow patch", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "system-browser" } });
    await service.patch({ webView: { ...service.get("webView"), preferredFlow: "systembrowser" as never } });

    const shellOpened: string[] = [];
    const inAppOpened: string[] = [];
    await routeExternalUrl({
      url: "https://example.com/sso",
      pluginId: "plugin-a",
      settingsService: service,
      openLinkWindowService: async ({ url }) => { inAppOpened.push(url); },
      shellOpenExternal: async (url) => { shellOpened.push(url); },
    });

    expect(shellOpened).toEqual(["https://example.com/sso"]);
    expect(inAppOpened).toEqual([]);
  });
  it("keeps a chosen address search engine across restart and drops one it does not know", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ webView: { ...service.get("webView"), addressSearchEngine: "duckduckgo" } });
    await service.patch({ webView: { ...service.get("webView"), addressSearchEngine: "not-an-engine" as never } });
    expect(service.get("webView")).toEqual({ preferredFlow: "in-app", addressSearchEngine: "duckduckgo" });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("webView").addressSearchEngine).toBe("duckduckgo");
  });
});

describe("SettingsService system preferences", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-system-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("defaults the accessibility signals for older profiles and persists only known modes", async () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ system: { closeBehavior: "quit" } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system")).toMatchObject({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off" });
    await service.patch({ system: { signalTurnFinished: "on", signalTurnFailed: "unfocused" } as SystemSettings });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system")).toMatchObject({
      signalTurnFinished: "on", signalApprovalNeeded: "unfocused", signalTurnFailed: "unfocused",
    });
    await service.patch({ system: { signalApprovalNeeded: "always" } } as never);
    expect(service.get("system").signalApprovalNeeded).toBe("unfocused");
    expect(service.get("system").closeBehavior).toBe("quit");
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ system: { signalTurnFinished: true } }));
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").signalTurnFinished).toBe("unfocused");
  });

  it("keeps a retired completion-sound opt-out silent until the user picks a turn-finished mode", () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ system: { turnCompletionSoundEnabled: false } }));
    const optedOut = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system");
    expect(optedOut.signalTurnFinished).toBe("off");
    expect(optedOut).not.toHaveProperty("turnCompletionSoundEnabled");
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ system: { turnCompletionSoundEnabled: false, signalTurnFinished: "on" } }));
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").signalTurnFinished).toBe("on");
    writeFileSync(join(userDataPath, "ave-settings.json"), JSON.stringify({ system: { turnCompletionSoundEnabled: true } }));
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").signalTurnFinished).toBe("unfocused");
  });

  it("defaults closeBehavior to 'hide-to-tray' on a fresh install", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "hide-to-tray", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });
  });

  it("applies default 'hide-to-tray' when system field is absent on disk (legacy settings.json)", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({ marketplace: { updateCheckEnabled: true } }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "hide-to-tray", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });
  });

  it("round-trips a 'quit' preference across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { closeBehavior: "quit" } });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "quit", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "quit", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });
  });

  // Critic M1; schema-invalid value on disk falls back to default for THIS field only; other settings sections must remain intact.
  it.each([
    ["string-not-in-enum", "yes"],
    ["null", null],
    ["number", 42],
    ["array", ["quit"]],
  ])("falls back to default when closeBehavior is invalid on disk (%s) without resetting unrelated settings", (_label, badValue) => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        system: { closeBehavior: badValue },
        chat: { systemPrompt: "preserved-prompt", autoCompact: false },
        marketplace: { updateCheckEnabled: false },
      }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "hide-to-tray", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });
    expect(service.get("chat").systemPrompt).toBe("preserved-prompt");
    expect(service.get("chat").autoCompact).toBe(false);
    expect(service.get("marketplace").updateCheckEnabled).toBe(false);
  });

  it("falls back to default when system block is not an object", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ system: "garbage" }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "hide-to-tray", localApiServer: false, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });
  });

  // Critic N1; patch-merge must NOT clobber a valid prior preference when an invalid value
  // arrives via the renderer/IPC layer. Field-level guard mirrors the `appearance` block's behavior.
  it("ignores invalid closeBehavior patch and preserves prior 'quit' preference", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { closeBehavior: "quit" } });
    expect(service.get("system").closeBehavior).toBe("quit");

    // Patch with garbage; should be a no-op on the closeBehavior field.
    await service.patch({ system: { closeBehavior: "invalid-value" as never } });
    expect(service.get("system").closeBehavior).toBe("quit");
  });
});

describe("SettingsService system — pinned project roots", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-pinned-roots-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("de-dupes case/slash-variant roots via projectRootKey, keeping the first-seen casing", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      system: {
        pinnedProjectRoots: [
          "C:\\workspace\\alpha",
          "c:/workspace/alpha/",
          "C:\\WORKSPACE\\ALPHA",
          "C:\\workspace\\beta",
        ],
      },
    });

    expect(service.get("system").pinnedProjectRoots).toEqual([
      "C:\\workspace\\alpha",
      "C:\\workspace\\beta",
    ]);
  });

  it("round-trips a de-duped pinned-roots list across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      system: { pinnedProjectRoots: ["/ws/alpha", "/ws/alpha/", "/ws/beta"] },
    });

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").pinnedProjectRoots).toEqual(["/ws/alpha", "/ws/beta"]);
  });
});

describe("SettingsService system — project selection, recent projects and last view per project", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-project-selection-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("is absent until first chosen, then round-trips across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const system = service.get("system");
    expect([system.projectSelection, system.recentProjectRoots, system.lastViewByProject]).toEqual([undefined, undefined, undefined]);
    await service.patch({ system: {
      projectSelection: { kind: "root", root: "/ws/alpha" },
      recentProjectRoots: ["/ws/alpha", "/ws/beta"],
      lastViewByProject: { "/ws/alpha": { view: "terminal", surface: "terminal:0000000a-3" }, "/ws/beta": { view: "memory" } },
    } } as never);
    await service.patch({ system: { projectSelection: { kind: "all" } } } as never);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system");
    expect(reloaded.projectSelection).toEqual({ kind: "all" });
    expect(reloaded.recentProjectRoots).toEqual(["/ws/alpha", "/ws/beta"]);
    expect(reloaded.lastViewByProject).toEqual({ "/ws/alpha": { view: "terminal", surface: "terminal:0000000a-3" }, "/ws/beta": { view: "memory" } });
  });

  it("refuses a malformed selection and keeps the one it had", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { projectSelection: { kind: "root", root: "/ws/alpha" } } } as never);
    for (const bad of ["*", { kind: "root", root: "*" }, { kind: "root", root: "relative" }, { kind: "root" }, { kind: "all", root: "/ws" }, { kind: "none" }, null]) {
      await service.patch({ system: { projectSelection: bad } } as never);
    }
    expect(service.get("system").projectSelection).toEqual({ kind: "root", root: "/ws/alpha" });
  });

  it("keeps recent projects de-duplicated by root identity, newest first, at most ten", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const roots = Array.from({ length: 12 }, (_, index) => `/ws/p${index}`);
    await service.patch({ system: { recentProjectRoots: ["C:\\Work", "c:/work/", 7, "", "relative", ...roots] } } as never);
    expect(service.get("system").recentProjectRoots).toEqual(["C:\\Work", ...roots.slice(0, 9)]);
    await service.patch({ system: { recentProjectRoots: "/ws/p0" } } as never);
    expect(service.get("system").recentProjectRoots).toHaveLength(10);
  });

  it("keeps which all-projects groups are open, by root identity, and refuses anything but a list of roots", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").expandedProjectRoots).toBeUndefined();
    await service.patch({ system: { expandedProjectRoots: ["/ws/a", "/ws/a/", "relative", 3, "C:\\Work"] } } as never);
    expect(service.get("system").expandedProjectRoots).toEqual(["/ws/a", "C:\\Work"]);
    await service.patch({ system: { expandedProjectRoots: "/ws/b" } } as never);
    expect(service.get("system").expandedProjectRoots).toEqual(["/ws/a", "C:\\Work"]);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system");
    expect(reloaded.expandedProjectRoots).toEqual(["/ws/a", "C:\\Work"]);
  });

  it("keys the last view by root identity and drops entries that are not a place", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { lastViewByProject: {
      "C:\\Work\\": { view: "home" },
      "/ws/a": { view: "terminal", surface: "not a tab" },
      "/ws/b": { view: "nowhere" },
      "/ws/c": "home",
      relative: { view: "home" },
      "/ws/d": { view: "plugin:notes:board" },
    } } } as never);
    expect(service.get("system").lastViewByProject).toEqual({ "c:/work": { view: "home" }, "/ws/d": { view: "plugin:notes:board" } });
  });

  it("keeps when each project's home was last left by root identity, as UTC dates, and refuses what is not a date", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: {
      homeSeenAtByProject: {
        "C:\\Work\\": "2026-12-07T09:00:00+09:00",
        "c:/work": "2026-12-06T00:00:00.000Z",
        "/ws/a": "yesterday",
        "/ws/b": 42,
        relative: "2026-12-07T00:00:00.000Z",
        "/ws/c": "2026-12-07T01:02:03.000Z",
      },
      homeSeenAtAll: "2026-12-07T10:00:00+09:00",
    } } as never);
    // Two spellings of one root keep the later moment.
    expect(service.get("system").homeSeenAtByProject).toEqual({ "c:/work": "2026-12-07T00:00:00.000Z", "/ws/c": "2026-12-07T01:02:03.000Z" });
    expect(service.get("system").homeSeenAtAll).toBe("2026-12-07T01:00:00.000Z");
    await service.patch({ system: { homeSeenAtAll: "not a date" } } as never);
    expect(service.get("system").homeSeenAtAll).toBe("2026-12-07T01:00:00.000Z");
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system");
    expect(reloaded.homeSeenAtByProject).toEqual({ "c:/work": "2026-12-07T00:00:00.000Z", "/ws/c": "2026-12-07T01:02:03.000Z" });
    expect(reloaded.homeSeenAtAll).toBe("2026-12-07T01:00:00.000Z");
  });

  it("says how many recent and last-view entries it dropped, and counts two spellings of one root once toward the cap", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await service.patch({ system: { recentProjectRoots: ["/ws/a", "/ws/a/", "relative", "/ws/b"] } } as never);
      expect(service.get("system").recentProjectRoots).toEqual(["/ws/a", "/ws/b"]);
      expect(JSON.stringify(warn.mock.calls)).toContain("system.recentProjectRoots dropped 2 entries");

      const views = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`/ws/p${index}`, { view: "home" }]));
      await service.patch({ system: { lastViewByProject: { "/ws/same": { view: "home" }, "/ws/same/": { view: "memory" }, ...views } } } as never);
      const kept = service.get("system").lastViewByProject!;
      expect(kept["/ws/same"]).toEqual({ view: "memory" });
      // The cap (200) is distinct roots: the folded pair is one of them, so 199 of the 200 others fit.
      expect(Object.keys(kept)).toHaveLength(200);
      expect(JSON.stringify(warn.mock.calls)).toContain("system.lastViewByProject dropped 2 entries");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("SettingsService system — workspace preferences", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-system-preferences-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("round-trips a localApiServer=true preference across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { localApiServer: true } });
    expect(service.get("system")).toEqual({ signalTurnFinished: "unfocused", signalApprovalNeeded: "unfocused", signalTurnFailed: "off", closeBehavior: "hide-to-tray", localApiServer: true, hardwareAcceleration: DEFAULT_SETTINGS.system.hardwareAcceleration, corpCaEnabled: DEFAULT_SETTINGS.system.corpCaEnabled, corpCaCommonName: DEFAULT_SETTINGS.system.corpCaCommonName, corpCaDebugLog: DEFAULT_SETTINGS.system.corpCaDebugLog, sidePanelWidth: DEFAULT_SETTINGS.system.sidePanelWidth, sidebarWidth: 232, sidePanelFileTreeWidth: 300, sidePanelSplitPreviewPercent: 45, sidePanelSplitSubagentPercent: 45, activeView: "home", settingsTab: "llm", pinnedProjectRoots: [], archivedProjectRoots: [], projectLabels: {}, launchAtStartup: false, launchMinimized: false, shutdownCleanupTimeoutMs: DEFAULT_SETTINGS.system.shutdownCleanupTimeoutMs });

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").localApiServer).toBe(true);
  });

  it("ignores an invalid localApiServer patch and preserves prior value", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { localApiServer: true } });
    await service.patch({ system: { localApiServer: "yes" as never } });
    expect(service.get("system").localApiServer).toBe(true);
  });

  it("round-trips a rounded sidePanelWidth across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { sidePanelWidth: 640.6 } });
    expect(service.get("system").sidePanelWidth).toBe(641);

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").sidePanelWidth).toBe(641);
  });

  it("clamps a sidePanelWidth below the minimum up to the floor", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { sidePanelWidth: 100 } });
    expect(service.get("system").sidePanelWidth).toBe(SIDE_PANEL_MIN_RESERVE);
  });

  it("ignores an invalid sidePanelWidth patch and preserves prior value", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { sidePanelWidth: 700 } });
    await service.patch({ system: { sidePanelWidth: Number.NaN } });
    await service.patch({ system: { sidePanelWidth: "wide" as never } });
    expect(service.get("system").sidePanelWidth).toBe(700);
  });

  it("round-trips per-tab vertical split percents (rounded) across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      system: {
        sidePanelFileTreeWidth: 360.4,
        sidePanelSplitPreviewPercent: 33.5,
        sidePanelSplitSubagentPercent: 50,
      },
    });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(360);
    expect(service.get("system").sidePanelSplitPreviewPercent).toBe(34);
    expect(service.get("system").sidePanelSplitSubagentPercent).toBe(50);

    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").sidePanelFileTreeWidth).toBe(360);
    expect(reloaded.get("system").sidePanelSplitPreviewPercent).toBe(34);
    expect(reloaded.get("system").sidePanelSplitSubagentPercent).toBe(50);
  });

  it("clamps out-of-range split percents to the [22, 78] pane range", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { sidePanelSplitPreviewPercent: 5 } });
    expect(service.get("system").sidePanelSplitPreviewPercent).toBe(22);
    await service.patch({ system: { sidePanelSplitPreviewPercent: 95 } });
    expect(service.get("system").sidePanelSplitPreviewPercent).toBe(78);
  });

  it("ignores an invalid split-percent patch and preserves prior value", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { sidePanelSplitPreviewPercent: 40 } });
    await service.patch({ system: { sidePanelSplitPreviewPercent: Number.NaN } });
    await service.patch({ system: { sidePanelSplitPreviewPercent: "mid" as never } });
    expect(service.get("system").sidePanelSplitPreviewPercent).toBe(40);
  });
});

describe("SettingsService appearance", () => {
  let userDataPath: string;
  beforeEach(() => { userDataPath = mkdtempSync(join(tmpdir(), "settings-appearance-")); });
  afterEach(async () => { await cleanupTmpDir(userDataPath); });
  it("starts with independent light and dark scheme selections", () => {
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance")).toEqual(DEFAULT_APPEARANCE);
  });

  it("persists mode, scheme and partial terminal font changes across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ appearance: { mode: "light", lightScheme: "one-light", terminalFont: { size: 16 } } });
    await service.patch({ appearance: { terminalFont: { lineHeight: 1.5 } } });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance")).toMatchObject({ mode: "light", lightScheme: "one-light", terminalFont: { ...DEFAULT_APPEARANCE.terminalFont, size: 16, lineHeight: 1.5 } });
  });

  it("persists a valid glass tint across restart and keeps it over an invalid patch", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ appearance: { glassTint: 60 } });
    for (const glassTint of [-1, 101, 2.5, "40"]) await service.patch({ appearance: { glassTint } } as never);
    expect(service.get("appearance").glassTint).toBe(60);
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance").glassTint).toBe(60);
  });

  it("rejects unknown fields and invalid scheme, mode and terminal font patches", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await expect(service.patch({ appearance: { mode: "invalid", darkScheme: "one-light", lightScheme: "unknown", schemaVersion: 2, bundleId: "package-theme", terminalFont: { family: "bad;value", size: 0, lineHeight: 4 } } } as never)).rejects.toThrow("Invalid terminal font family");
    expect(service.get("appearance")).toEqual(DEFAULT_APPEARANCE);
  });

  it("saves terminal behaviour field by field and refuses an invalid field without saving any", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ appearance: { terminal: { scrollback: 20_000, cursorStyle: "bar", commandInput: "immediate" } } });
    await service.patch({ appearance: { terminal: { shell: "/opt/homebrew/bin/fish", copyOnSelect: true } } });
    const saved = { scrollback: 20_000, cursorStyle: "bar", optionAsMeta: false, copyOnSelect: true, commandInput: "immediate", shell: "/opt/homebrew/bin/fish" };
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance").terminal).toEqual(saved);
    for (const [patch, field] of [[{ scrollback: 50 }, "scrollback"], [{ cursorStyle: "beam" }, "cursorStyle"], [{ shell: "fish" }, "shell"], [{ optionAsMeta: 1 }, "optionAsMeta"], [{ commandInput: true }, "commandInput"]] as const) {
      // A valid field sent with the invalid one is not saved either.
      await expect(service.patch({ appearance: { mode: "light", terminal: { copyOnSelect: false, ...patch } } } as never)).rejects.toThrow(`Invalid terminal setting: ${field}`);
    }
    // Something that is not a set of fields at all is a broken request, refused whole: not an empty change that "saves".
    for (const broken of [null, false, "bar", [], 7]) {
      await expect(service.patch({ appearance: { mode: "light", terminal: broken } } as never)).rejects.toThrow("Invalid terminal settings: not a set of fields");
    }
    expect(service.get("appearance")).toMatchObject({ mode: DEFAULT_APPEARANCE.mode, terminal: saved });
    // A font patch leaves the behaviour alone, and the other way round.
    await service.patch({ appearance: { terminalFont: { size: 14 } } });
    expect(service.get("appearance")).toMatchObject({ terminal: saved, terminalFont: { size: 14 } });
  });

  it("replaces a released package selection once while preserving language and font", async () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ appearance: { schemaVersion: 2, bundleId: "package-theme", followSystem: true, language: "ko", font: { family: "Menlo", sizeScale: 1 } } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const expected = { ...DEFAULT_APPEARANCE, language: "ko", font: { family: "Menlo", sizeScale: 1 } };
    expect(service.get("appearance")).toEqual(expected);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf8")).appearance).toEqual(expected));
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance")).toEqual(expected);
  });

  it.each([
    ["darkScheme", "solarized-dark", "github-dark"],
    ["lightScheme", "gruvbox-light", "github-light"],
  ] as const)("loads a saved %s of the removed %s as %s and writes the default back", async (field, removed, fallback) => {
    const saved = { ...DEFAULT_APPEARANCE, mode: "dark", darkScheme: "nord", lightScheme: "one-light", language: "ko" };
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ appearance: { ...saved, [field]: removed } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const expected = { ...saved, [field]: fallback };
    expect(service.get("appearance")).toEqual(expected);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf8")).appearance).toEqual(expected));
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance")).toEqual(expected);
  });
});

describe("SettingsService system locale detection", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-locale-detect-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("fresh install with systemLocale=ko-KR selects the compiled Korean locale", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "ko-KR" });
    expect(service.get("appearance").language).toBe("ko");
    await service.set("chat", service.get("chat"));
    expect(JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf-8")).appearance.language).toBe("ko");
  });

  it("fresh install with systemLocale=en-US keeps English as the default language", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "en-US" });
    expect(service.get("appearance").language).toBe("en");
  });

  it("fresh install with unsupported systemLocale falls back to 'en'", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "fr-FR" });
    expect(service.get("appearance").language).toBe("en");
    await service.set("chat", service.get("chat"));
    expect(JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf-8")).appearance.language).toBe("en");
  });

  it("fresh install without systemLocale defaults to 'en'", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("appearance").language).toBe("en");
  });

  it.each([
    ["fr-CA", "en"],
    ["ko-KR", "ko"],
  ] as const)("normalizes saved %s to %s and logs only the replacement locale once", (savedLanguage, expectedLanguage) => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ appearance: { ...DEFAULT_APPEARANCE, language: savedLanguage } }), "utf-8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("appearance").language).toBe(expectedLanguage);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("replaced an unsupported saved locale"))).toEqual([
        ["[settings] replaced an unsupported saved locale with %s", expectedLanguage],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(savedLanguage);
      warn.mockClear();
      expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance").language).toBe(expectedLanguage);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("replaced an unsupported saved locale"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("existing settings file with explicit language is not overridden by systemLocale", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ appearance: { ...DEFAULT_APPEARANCE } }),
      "utf-8",
    );
    // Even if OS is Korean, the stored "en" is the user's explicit choice; respect it.
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "ko-KR" });
    expect(service.get("appearance").language).toBe("en");
  });

  it("existing settings file with language='ko' is preserved regardless of systemLocale", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ appearance: { ...DEFAULT_APPEARANCE, language: "ko" } }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "en-US" });
    expect(service.get("appearance").language).toBe("ko");
  });

  it("uses the system locale when an existing appearance has no saved language", () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ appearance: { schemaVersion: 3, mode: "dark" } }), "utf-8");
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, systemLocale: "ko-KR" });
    expect(service.get("appearance")).toMatchObject({ language: "ko", mode: "dark" });
  });
});

describe("SettingsService appearance.font — Track A user-configurable font", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-font-"));
  });
  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  function writeAppearance(font: unknown): void {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ appearance: { ...DEFAULT_APPEARANCE, font } }),
    );
  }

  it("accepts `family: 'system'` verbatim", () => {
    writeAppearance({ family: "system" });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance")).toMatchObject({ font: { family: "system" } });
  });

  it("accepts a valid user stack and roundtrips it", () => {
    const stack = 'Pretendard, system-ui, "Apple SD Gothic Neo", sans-serif';
    writeAppearance({ family: stack });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance")).toMatchObject({ font: { family: stack } });
  });

  it("rejects a stack that contains injection metachars and drops the field", () => {
    writeAppearance({ family: 'Arial; color: red; url(http://evil)' });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance").font?.family).toBeUndefined();
  });

  it("rejects a stack longer than 256 chars and drops the field", () => {
    writeAppearance({ family: "A".repeat(257) });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance").font?.family).toBeUndefined();
  });

  it("reads the pre-ladder top step 1.25 as the current top step", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({ appearance: { ...DEFAULT_APPEARANCE, font: { sizeScale: 1.25 } } }),
      "utf-8",
    );
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("appearance").font?.sizeScale).toBe(1.125);
  });

  it("accepts each preset sizeScale value", async () => {
    for (const value of [0.75, 0.875, 1, 1.125]) {
      const dir = mkdtempSync(join(tmpdir(), `settings-store-size-${value}-`));
      try {
        writeFileSync(
          join(dir, "ave-settings.json"),
          currentSettingsJson({ appearance: { ...DEFAULT_APPEARANCE, font: { sizeScale: value } } }),
        );
        const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath: dir });
        expect(s.get("appearance")).toMatchObject({ font: { sizeScale: value } });
      } finally {
        await cleanupTmpDir(dir);
      }
    }
  });

  it("rejects an off-preset sizeScale (e.g. 0.4) and drops the field", () => {
    writeAppearance({ sizeScale: 0.4 });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance").font?.sizeScale).toBeUndefined();
  });

  it("drops the entire `font` field when both fields are invalid", () => {
    writeAppearance({ family: 123, sizeScale: "huge" });
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("appearance").font).toBeUndefined();
  });

  it("patch family-only preserves a previously patched sizeScale (PR #672 review HIGH#1)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: { sizeScale: 1.125 } } });
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: { family: "Pretendard, system-ui, sans-serif" } } });
    expect(s.get("appearance").font).toEqual({
      sizeScale: 1.125,
      family: "Pretendard, system-ui, sans-serif",
    });
  });

  it("patch sizeScale-only preserves a previously patched family (PR #672 review HIGH#1, reverse order)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: { family: "Pretendard, sans-serif" } } });
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: { sizeScale: 1.125 } } });
    expect(s.get("appearance").font).toEqual({
      family: "Pretendard, sans-serif",
      sizeScale: 1.125,
    });
  });

  it("validates font.family at patch time — drops injection metachars (PR #672 review MAJOR#4)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({
      appearance: {
        ...DEFAULT_APPEARANCE,
        font: { family: 'Arial; color: red; url(http://evil)' },
      },
    });
    expect(s.get("appearance").font?.family).toBeUndefined();
  });

  it("patch accepts unquoted Hangul family names with Unicode-aware validator (PR #672 review CRITICAL#3)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({
      appearance: {
        ...DEFAULT_APPEARANCE,
        font: { family: "맑은 고딕, sans-serif" },
      },
    });
    expect(s.get("appearance").font?.family).toBe("맑은 고딕, sans-serif");
  });

  it("rejects font.family containing embedded newlines (PR #672 review MAJOR#6)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({
      appearance: {
        ...DEFAULT_APPEARANCE,
        font: { family: "Arial\nevil" },
      },
    });
    expect(s.get("appearance").font?.family).toBeUndefined();
  });

  it("patch with `font: null` is a no-op — does not crash on null deref (PR #672 2차 critic N3)", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: { sizeScale: 1.125 } } });
    // Caller deliberately sends `font: null` (some defensive call sites do this to "clear"
    // without specifying subfields). Must not throw, must preserve the previously-patched font block.
    await s.patch({ appearance: { ...DEFAULT_APPEARANCE, font: null as unknown as { sizeScale: 1 | 1.125 } } });
    expect(s.get("appearance").font?.sizeScale).toBe(1.125);
  });
});

describe("SettingsService E4 — shortcuts + launch-at-startup", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-e4-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it.each(["darwin", "win32"] as const)("keeps prior toggle values on reserved patches and unsets stored reservations on %s", async (platform) => {
    const original = process.platform;
    try {
      setProcessPlatform(platform);
      const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      await s.patch({ shortcuts: { toggleWindow: "Alt+F1", enabled: true } });
      for (const token of ["num0", "numadd", "numsub", "=", "-", "Shift+-", "Shift+Shift+-", "Shift+Shift+=", "Shift+Plus", "Shift+=", "Plus", "NotAKey", "__proto__"]) {
        for (const modifier of ["CommandOrControl", "CmdOrCtrl", "CommandOrControl+CommandOrControl", platform === "darwin" ? "Cmd+Cmd" : "Ctrl+Ctrl", platform === "darwin" ? "Command+Cmd+Meta+Super" : "Control+Ctrl", platform === "darwin" ? "Command" : "Control", platform === "darwin" ? "Cmd" : "Ctrl"]) {
          const accelerator = `${modifier}+${token}`;
          await s.patch({ shortcuts: { toggleWindow: accelerator } });
          expect(s.get("shortcuts").toggleWindow).toBe("Alt+F1");
          expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("shortcuts").toggleWindow).toBe("Alt+F1");
          writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ shortcuts: { toggleWindow: accelerator, enabled: true } }), "utf8");
          const loaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
          expect(loaded.get("shortcuts")).toEqual({ toggleWindow: null, enabled: true, bindings: {} });
        }
      }
      for (const accelerator of ["Alt+num0", "Alt+numadd", "Alt+numsub", "Alt+End", "Alt+Plus", "Alt+F1", "AltGr+F2"]) {
        await s.patch({ shortcuts: { toggleWindow: accelerator } });
        expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("shortcuts").toggleWindow).toBe(accelerator);
      }
    } finally {
      setProcessPlatform(original);
    }
  });

  it("defaults shortcuts OFF with no accelerator + launch flags false", () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("shortcuts")).toEqual({ toggleWindow: null, enabled: false, bindings: {} });
    expect(s.get("system").launchAtStartup).toBe(false);
    expect(s.get("system").launchMinimized).toBe(false);
  });

  it("persists a valid accelerator + enabled through patch", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { toggleWindow: "CommandOrControl+Shift+Space", enabled: true } });
    expect(s.get("shortcuts")).toEqual({
      toggleWindow: "CommandOrControl+Shift+Space",
      enabled: true,
      bindings: {},
    });
    // Reload from disk to confirm round-trip persistence.
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("shortcuts").toggleWindow).toBe("CommandOrControl+Shift+Space");
    expect(reloaded.get("shortcuts").enabled).toBe(true);
  });

  it("drops an invalid accelerator (lone modifier) but keeps the previous value", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { toggleWindow: "Alt+F1", enabled: true } });
    // Invalid: lone modifier; must be ignored, prior value preserved.
    await s.patch({ shortcuts: { toggleWindow: "Shift" } });
    expect(s.get("shortcuts").toggleWindow).toBe("Alt+F1");
    // enabled sibling still patchable.
    expect(s.get("shortcuts").enabled).toBe(true);
  });

  it("clears the accelerator when patched with null", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { toggleWindow: "Alt+F1", enabled: true } });
    await s.patch({ shortcuts: { toggleWindow: null } });
    expect(s.get("shortcuts").toggleWindow).toBeNull();
    expect(s.get("shortcuts").enabled).toBe(true);
  });

  it("persists launchAtStartup + launchMinimized booleans", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ system: { launchAtStartup: true, launchMinimized: true } });
    expect(s.get("system").launchAtStartup).toBe(true);
    expect(s.get("system").launchMinimized).toBe(true);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").launchAtStartup).toBe(true);
    expect(reloaded.get("system").launchMinimized).toBe(true);
  });

  it("ignores a non-boolean launchAtStartup patch, keeping the prior value", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ system: { launchAtStartup: true } });
    await s.patch({ system: { launchAtStartup: "yes" as unknown as boolean } });
    expect(s.get("system").launchAtStartup).toBe(true);
  });

  it("normalizes a corrupt shortcuts block on load", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ shortcuts: { toggleWindow: 42, enabled: "nope" } }),
      "utf-8",
    );
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    // Corrupt fields fall back to defaults (No-Fallback at boundary).
    expect(s.get("shortcuts")).toEqual({ toggleWindow: null, enabled: false, bindings: {} });
  });

  // app.search has the same default (CommandOrControl+F) on every platform, so these hold on any CI host.
  it("persists a rebind and resets it with null", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { bindings: { "app.search": "CommandOrControl+Shift+Y" } } });
    expect(s.get("shortcuts").bindings).toEqual({ "app.search": "CommandOrControl+Shift+Y" });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("shortcuts").bindings).toEqual({ "app.search": "CommandOrControl+Shift+Y" });

    await reloaded.patch({ shortcuts: { bindings: { "app.search": null } } });
    expect(reloaded.get("shortcuts").bindings).toEqual({});
    const again = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(again.get("shortcuts").bindings).toEqual({});
  });

  it("stores a rebind back to the default as no override", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { bindings: { "app.search": "CommandOrControl+Shift+Y" } } });
    await s.patch({ shortcuts: { bindings: { "app.search": "CommandOrControl+F" } } });
    expect(s.get("shortcuts").bindings).toEqual({});
  });

  it("keeps the other fields when only a binding is patched", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ shortcuts: { toggleWindow: "Alt+F1", enabled: true } });
    await s.patch({ shortcuts: { bindings: { "app.search": "CommandOrControl+Shift+Y" } } });
    expect(s.get("shortcuts")).toEqual({ toggleWindow: "Alt+F1", enabled: true, bindings: { "app.search": "CommandOrControl+Shift+Y" } });
  });

  it("refuses an unknown row, a fixed row, a bare key and a fixed row's key, applying nothing from that patch", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const refused: Record<string, string>[] = [
      { "nope.nothing": "CommandOrControl+J" },
      { "edit.copy": "CommandOrControl+J" },
      { "app.search": "J" },
      { "app.search": "CommandOrControl+C" },
    ];
    for (const bindings of refused) {
      await expect(s.patch({ shortcuts: { enabled: true, bindings } })).rejects.toThrow(/shortcut/);
    }
    expect(s.get("shortcuts")).toEqual({ toggleWindow: null, enabled: false, bindings: {} });
  });

  it("drops stale rebinds on load and keeps the valid ones", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        shortcuts: {
          toggleWindow: null,
          enabled: false,
          bindings: {
            "app.search": "CommandOrControl+Shift+Y",
            "removed.row": "CommandOrControl+J",
            "edit.copy": "CommandOrControl+J",
            "menu.settings": "CommandOrControl+,",
            "app.commandPalette": 7,
          },
        },
      }),
      "utf-8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(s.get("shortcuts").bindings).toEqual({ "app.search": "CommandOrControl+Shift+Y" });
      const logged = JSON.stringify(warn.mock.calls.filter((call) => JSON.stringify(call).includes("shortcuts.bindings: dropped")));
      expect(logged).toContain("dropped 4 stored rebind");
      for (const reason of ["unknown-id", "read-only", "equals-default", "malformed"]) expect(logged).toContain(reason);
      expect(logged).toContain("removed.row");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("SettingsService diagnostics (#1499 E2)", () => {
  let userDataPath: string;
  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-diagnostics-"));
  });
  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("defaults: includeCrashDumps false, logRetentionDays = LOG_RETENTION_DAYS SOT", () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("diagnostics")).toEqual({
      includeCrashDumps: false,
      logRetentionDays: LOG_RETENTION_DAYS,
    });
  });

  it("patch persists valid values", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ diagnostics: { includeCrashDumps: true, logRetentionDays: 30 } });
    expect(s.get("diagnostics")).toEqual({ includeCrashDumps: true, logRetentionDays: 30 });
  });

  it("patch clamps out-of-range retention and drops non-boolean includeCrashDumps", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ diagnostics: { logRetentionDays: 99999 } });
    expect(s.get("diagnostics").logRetentionDays).toBe(LOG_RETENTION_MAX_DAYS); // clamped to max
    await s.patch({ diagnostics: { logRetentionDays: 0 } });
    expect(s.get("diagnostics").logRetentionDays).toBe(LOG_RETENTION_MIN_DAYS); // clamped to min
    await s.patch({ diagnostics: { includeCrashDumps: "yes" as never } });
    expect(s.get("diagnostics").includeCrashDumps).toBe(false); // dropped → prior value kept
  });

  it("corrupt on-disk diagnostics falls back to defaults", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ diagnostics: { includeCrashDumps: 1, logRetentionDays: "seven" } }),
      "utf-8",
    );
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("diagnostics")).toEqual({
      includeCrashDumps: false,
      logRetentionDays: LOG_RETENTION_DAYS,
    });
  });
});

describe("SettingsService telemetry normalization", () => {
  let userDataPath: string;
  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-telemetry-"));
  });
  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("notifies live report consumers after the telemetry write is durable", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const changed = vi.fn(() => expect(service.get("telemetry")).toMatchObject({ level: "off", crashReportingEnabled: false }));
    service.onChanged("telemetry", changed);
    await service.patch({ telemetry: { level: "off" } });
    expect(changed).toHaveBeenCalledOnce();
  });

  it("keeps a legacy crash opt-out until the new level is explicitly confirmed", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ telemetry: { enabled: true, crashReportingEnabled: false } });
    expect(service.get("telemetry")).toMatchObject({ level: "all", crashReportingEnabled: false });
    await service.patch({ telemetry: { level: "all", telemetryPromptAnswered: true } });
    expect(service.get("telemetry")).toMatchObject({ level: "all", crashReportingEnabled: true });
  });

  it("defaults to everything off and no destination", () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("telemetry")).toEqual({ level: "off", enabled: false, crashReportingEnabled: false });
  });

  it("patches one field without disturbing the rest of the block", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ telemetry: { endpoint: "https://metrics.corp.example/v1" } });
    await s.patch({ telemetry: { enabled: true } });
    expect(s.get("telemetry")).toEqual({
      level: "all",
      enabled: true,
      crashReportingEnabled: false,
      endpoint: "https://metrics.corp.example/v1",
    });
  });

  it("trims a submitted address and clears the field when it is emptied", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ telemetry: { endpoint: "  https://metrics.corp.example/v1  " } });
    expect(s.get("telemetry").endpoint).toBe("https://metrics.corp.example/v1");
    await s.patch({ telemetry: { endpoint: "" } });
    expect(s.get("telemetry").endpoint).toBeUndefined();
  });

  it("drops a non-boolean switch and a non-string address, keeping the stored value", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ telemetry: { enabled: true, crashReportEndpoint: "https://reports.example/crash" } });
    await s.patch({ telemetry: { enabled: "yes" as never, crashReportEndpoint: 42 as never } });
    expect(s.get("telemetry")).toEqual({
      level: "all",
      enabled: true,
      crashReportingEnabled: false,
      crashReportEndpoint: "https://reports.example/crash",
    });
  });

  it("corrupt on-disk telemetry falls back to defaults field by field", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        telemetry: {
          enabled: "true",
          crashReportingEnabled: true,
          endpoint: { url: "https://nope.example" },
          crashReportEndpoint: "  https://reports.example/crash  ",
        },
      }),
      "utf-8",
    );
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("telemetry")).toEqual({
      level: "crash",
      enabled: false,
      crashReportingEnabled: true,
      crashReportEndpoint: "https://reports.example/crash",
    });
  });
});

describe("SettingsService chat normalization", () => {
  let userDataPath: string;
  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-chat-"));
  });
  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("defaults processing detail to the existing full transcript", () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("chat").processingDisplayLevel).toBe("full");
  });

  it("persists every valid processing detail level across reload", async () => {
    for (const level of ["tools", "reasoning", "full"] as const) {
      const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      await s.patch({ chat: { processingDisplayLevel: level } });
      const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(reloaded.get("chat").processingDisplayLevel).toBe(level);
    }
  });

  it("falls back to full for a malformed processing detail value", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ chat: { processingDisplayLevel: "everything" } }),
      "utf-8",
    );
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("chat").processingDisplayLevel).toBe("full");
  });

  it("rejects an invalid live processing detail patch without replacing the saved preference", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ chat: { processingDisplayLevel: "tools" } });

    await expect(s.patch({
      chat: { processingDisplayLevel: "everything" as never },
    })).rejects.toMatchObject({
      name: "SettingsPatchValidationError",
      code: "invalid-processing-display-level",
    });

    expect(s.get("chat").processingDisplayLevel).toBe("tools");
    const onDisk = JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf-8")) as {
      chat: { processingDisplayLevel: unknown };
    };
    expect(onDisk.chat.processingDisplayLevel).toBe("tools");
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath })
      .get("chat").processingDisplayLevel).toBe("tools");
  });

  it("keeps the stored processing detail on an unrelated partial chat patch", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ chat: { processingDisplayLevel: "tools" } });
    await s.patch({ chat: { autoCompact: false } });
    expect(s.get("chat")).toMatchObject({
      autoCompact: false,
      processingDisplayLevel: "tools",
    });
  });

  it("rejects fractional sub-agent rounds without changing other fields", async () => {
    const store = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const previous = store.get("chat");
    await expect(store.patch({ chat: { subAgentMaxRounds: 12.7, autoCompact: false } })).rejects.toThrow("Invalid sub-agent round budget");
    expect(store.get("chat")).toEqual(previous);
    await store.patch({ chat: { subAgentMaxRounds: 12, autoCompact: "yes" as never, systemPrompt: 42 as never } });
    expect(store.get("chat")).toMatchObject({ subAgentMaxRounds: 12, autoCompact: previous.autoCompact, systemPrompt: previous.systemPrompt });
  });

  it.each([0, -5, 1001, 300_000])("refuses an out-of-range round budget %s without changing the stored value", async (value) => {
    const store = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const previous = store.get("chat").subAgentMaxRounds;
    await expect(store.patch({ chat: { subAgentMaxRounds: value } })).rejects.toThrow("Invalid sub-agent round budget");
    expect(store.get("chat").subAgentMaxRounds).toBe(previous);
  });

  it("accepts the inclusive maximum round budget", async () => {
    const store = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await store.patch({ chat: { subAgentMaxRounds: 1000 } });
    expect(store.get("chat").subAgentMaxRounds).toBe(1000);
  });

  it("corrupt on-disk chat falls back to defaults", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({
        chat: { subAgentMaxRounds: "many", autoCompact: 1, systemPrompt: [] },
      }),
      "utf-8",
    );
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("chat")).toEqual(DEFAULT_SETTINGS.chat);
  });

  it("rejects a non-finite round budget rather than persisting NaN", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await expect(s.patch({ chat: { subAgentMaxRounds: Number.NaN } })).rejects.toThrow("Invalid sub-agent round budget");
    expect(s.get("chat").subAgentMaxRounds).toBe(
      DEFAULT_SETTINGS.chat.subAgentMaxRounds,
    );
  });

  it("keeps 0 as the off value for the progress-notification cadence", async () => {
    // Unlike the round budget above, 0 is meaningful here: it is how the notification is turned off, so it must not be raised to a minimum.
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ chat: { ...s.get("chat"), progressNudgeRounds: 0 } });
    expect(s.get("chat").progressNudgeRounds).toBe(0);
  });

  it("floors a fractional cadence and reads a negative one as off", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ chat: { ...s.get("chat"), progressNudgeRounds: 7.9 } });
    expect(s.get("chat").progressNudgeRounds).toBe(7);
    await s.patch({ chat: { ...s.get("chat"), progressNudgeRounds: -4 } });
    expect(s.get("chat").progressNudgeRounds).toBe(0);
  });

  it("asks for the one-hour prompt cache by default and keeps an explicit off, ignoring a mistyped value", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(s.get("chat").promptCacheExtendedTtl).toBe(true);
    await s.patch({ chat: { ...s.get("chat"), promptCacheExtendedTtl: false } });
    expect(s.get("chat").promptCacheExtendedTtl).toBe(false);
    await s.patch({ chat: { ...s.get("chat"), promptCacheExtendedTtl: "yes" as never } });
    expect(s.get("chat").promptCacheExtendedTtl).toBe(true);
  });

  it("rejects a mistyped cadence rather than disabling the notification", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await s.patch({ chat: { ...s.get("chat"), progressNudgeRounds: "often" as never } });
    expect(s.get("chat").progressNudgeRounds).toBe(
      DEFAULT_SETTINGS.chat.progressNudgeRounds,
    );
  });
});

describe("SettingsService — persisted main-window location", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "ave-settings-active-view-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("round-trips an inline view key across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { activeView: "work-board" } as SystemSettings });
    expect(service.get("system").activeView).toBe("work-board");

    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").activeView).toBe("work-board");
  });

  it("round-trips a plugin view key, which only the renderer can confirm still exists", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({
      system: { activeView: "plugin:example-plugin:MainView" } as unknown as SystemSettings,
    });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").activeView).toBe(
      "plugin:example-plugin:MainView",
    );
  });

  it.each([
    ["a key an older build shipped and this one retired", "reminders"],
    ["a malformed plugin key", "plugin:"],
    ["a card key that is detach-only by construction", "mcp-app:ab:card"],
    ["a typo", "wrok-board"],
    ["a non-string", 42],
  ])("keeps the default when the stored location is %s", (_label, badValue) => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      JSON.stringify({
        system: { activeView: badValue },
        chat: { systemPrompt: "preserved-prompt", autoCompact: false },
      }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").activeView).toBe("home");
    // The rest of the file is untouched by one bad field.
    expect(service.get("chat").systemPrompt).toBe("preserved-prompt");
  });

  it("refuses to patch an invalid location, keeping the stored one", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { activeView: "work-board" } as SystemSettings });
    // A retired key: valid in an older build, absent from the table now.
    await service.patch({ system: { activeView: "reminders" } as unknown as SystemSettings });
    expect(service.get("system").activeView).toBe("work-board");
  });

  it("folds a retired settings tab id onto its replacement", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    // "general" was split up; a value persisted by an older build must still land somewhere real rather than on a tab that no longer exists.
    await service.patch({ system: { settingsTab: "general" } as unknown as SystemSettings });
    expect(service.get("system").settingsTab).toBe("llm");

    await service.patch({ system: { settingsTab: "permissions" } as SystemSettings });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").settingsTab).toBe("permissions");
  });
});

describe("plugin-worker confinement split migration", () => {
  let userDataPath: string;
  let path: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-worker-split-"));
    path = join(userDataPath, "ave-settings.json");
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  const onDisk = () => JSON.parse(readFileSync(path, "utf-8")) as {
    appliedMigrations?: string[];
    features?: { osToolSandbox?: boolean; pluginWorkerConfinement?: boolean };
  };

  it("keeps an existing sandbox opt-in on for both shells and workers, and persists it", async () => {
    writeFileSync(path, JSON.stringify({ features: { osToolSandbox: true } }), "utf-8");

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.osToolSandbox).toBe(true);
    expect(service.get("features")?.pluginWorkerConfinement).toBe(true);

    await service.patch({} as never);
    expect(onDisk().features).toMatchObject({ osToolSandbox: true, pluginWorkerConfinement: true });
  });

  it.each([
    ["an explicit false", { osToolSandbox: false }, false],
    // A file without the shell value takes the platform shell default; that default is not the user's opt-in, so workers stay unconfined.
    ["no stored value", {}, DEFAULT_SETTINGS.features!.osToolSandbox],
  ])("keeps workers off for a default install (%s)", async (_label, features, shell) => {
    writeFileSync(path, JSON.stringify({ features }), "utf-8");

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.osToolSandbox).toBe(shell);
    expect(service.get("features")?.pluginWorkerConfinement).toBe(false);

    await service.patch({} as never);
    // Written as the user's own value, so a later shell default cannot reach it.
    expect(onDisk().features?.pluginWorkerConfinement).toBe(false);
  });

  it("keeps a worker value already on disk", () => {
    writeFileSync(path, JSON.stringify({ features: { osToolSandbox: true, pluginWorkerConfinement: false } }), "utf-8");

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")?.osToolSandbox).toBe(true);
    expect(service.get("features")?.pluginWorkerConfinement).toBe(false);
  });

  it("does not re-derive after it ran: turning the shell sandbox on later leaves workers alone", async () => {
    writeFileSync(path, JSON.stringify({ features: { osToolSandbox: false } }), "utf-8");
    const first = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await first.patch({ features: { osToolSandbox: true } });

    const rebooted = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(rebooted.get("features")?.osToolSandbox).toBe(true);
    expect(rebooted.get("features")?.pluginWorkerConfinement).toBe(false);
  });

  it("each setting changes only itself", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ features: { pluginWorkerConfinement: true } });
    expect(service.get("features")?.osToolSandbox).toBe(DEFAULT_SETTINGS.features!.osToolSandbox);
    expect(service.get("features")?.pluginWorkerConfinement).toBe(true);

    await service.patch({ features: { osToolSandbox: true, pluginWorkerConfinement: false } });
    await service.patch({ features: { osToolSandbox: false } });
    expect(service.get("features")?.pluginWorkerConfinement).toBe(false);
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("features")).toMatchObject({ osToolSandbox: false, pluginWorkerConfinement: false });
  });

  it("does not rewrite a fresh install's first-session shell opt-in into worker confinement", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ features: { osToolSandbox: true } });
    expect(onDisk().features?.pluginWorkerConfinement).toBe(false);

    const rebooted = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(rebooted.get("features")?.pluginWorkerConfinement).toBe(false);
  });

  it("re-derives after a downgrade dropped the worker key, even when a marker survived", () => {
    // An older build keeps unknown `appliedMigrations` entries but drops the unknown
    // `pluginWorkerConfinement` key on save; the shell opt-in it kept must still confine workers after the re-upgrade.
    writeFileSync(path, JSON.stringify({
      appliedMigrations: ["plugin-worker-confinement-split"],
      features: { osToolSandbox: true },
    }), "utf-8");

    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("features")).toMatchObject({ osToolSandbox: true, pluginWorkerConfinement: true });
  });
});

describe("output token limit: the stored old default becomes the host default", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-output-limit-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  function writeStored(contents: Record<string, unknown>): string {
    const path = join(userDataPath, "ave-settings.json");
    writeFileSync(path, JSON.stringify(contents), "utf-8");
    return path;
  }

  type OnDisk = { appliedMigrations?: string[]; llm: { vendors: Record<string, { outputTokenLimit?: number; outputTokenLimitSetByUser?: true }> } };

  it("drops a stored 32000 an older build wrote, and keeps any other value", async () => {
    const path = writeStored({
      llm: {
        provider: "openai",
        vendors: {
          openai: { model: "gpt-5.4-mini", outputTokenLimit: 32_000 },
          claude: { model: "claude-sonnet-4-6", outputTokenLimit: 64_000 },
        },
      },
    });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("llm").vendors.openai?.outputTokenLimit).toBeUndefined();
    expect(service.get("llm").vendors.claude?.outputTokenLimit).toBe(64_000);
    await service.patch({} as never);
    const onDisk = JSON.parse(readFileSync(path, "utf-8")) as OnDisk;
    expect(onDisk.llm.vendors.openai?.outputTokenLimit).toBeUndefined();
  });

  it("keeps a 32000 the user set, across reloads", async () => {
    const path = writeStored({ llm: { provider: "openai", vendors: { openai: { model: "gpt-5.4-mini" } } } });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { vendors: { openai: { outputTokenLimit: 32_000 } } } } as never);
    expect(service.get("llm").vendors.openai).toMatchObject({ outputTokenLimit: 32_000, outputTokenLimitSetByUser: true });
    expect((JSON.parse(readFileSync(path, "utf-8")) as OnDisk).llm.vendors.openai).toMatchObject({ outputTokenLimit: 32_000, outputTokenLimitSetByUser: true });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").vendors.openai?.outputTokenLimit).toBe(32_000);
    // Clearing the limit clears the stamp with it.
    await reloaded.patch({ llm: { vendors: { openai: { outputTokenLimit: undefined } } } } as never);
    expect(reloaded.get("llm").vendors.openai).not.toHaveProperty("outputTokenLimitSetByUser");
  });

  it("drops the 32000 an older build writes back after a downgrade, even once the old marker is on disk", () => {
    // The updater can offer an older build. It writes 32000 into every block and keeps the marker an earlier
    // version of this migration recorded; a one-time migration would then read those values as the user's.
    writeStored({
      appliedMigrations: ["llm-output-token-limit-default"],
      llm: {
        provider: "openai",
        vendors: {
          openai: { model: "gpt-5.4-mini", outputTokenLimit: 32_000 },
          claude: { model: "claude-sonnet-4-6", outputTokenLimit: 32_000, outputTokenLimitSetByUser: true },
        },
      },
    });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("llm").vendors.openai?.outputTokenLimit).toBeUndefined();
    expect(service.get("llm").vendors.claude?.outputTokenLimit).toBe(32_000);
  });

  it("does not write the default into any vendor block a save persists", async () => {
    // Before, every saved block carried the materialized default, which is how 32000 came to stand for "never chosen".
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { vendors: { openai: { model: "gpt-5.4" } } } } as never);
    const onDisk = JSON.parse(readFileSync(join(userDataPath, "ave-settings.json"), "utf-8")) as OnDisk;
    for (const [vendor, block] of Object.entries(onDisk.llm.vendors)) {
      expect(block.outputTokenLimit, vendor).toBeUndefined();
    }
  });
});

function writePlainSecrets(secretsPath: string, entries: Record<string, string>): void {
  writeFileSync(secretsPath, `${JSON.stringify({
    version: 1,
    entries: Object.fromEntries(
      Object.entries(entries).map(([key, value]) => [key, { encoding: "plain-development", value }]),
    ),
  })}\n`, { mode: 0o600 });
}

describe("retired vendor profile migration", () => {
  let userDataPath: string;
  let settingsPath: string;
  let secretsPath: string;

  function writeCopilotProfile(): void {
    writeFileSync(settingsPath, JSON.stringify({
      llm: {
        provider: "copilot",
        vendors: {
          copilot: { model: "gpt-5.4-mini" },
          claude: { model: "selected-model" },
          openai: { model: "gpt-5.4" },
        },
        fallbackChain: [{ provider: "copilot", model: "gpt-4.1" }, { provider: "claude", model: "selected-model" }],
      },
    }), "utf-8");
  }

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-retired-vendor-"));
    settingsPath = join(userDataPath, "ave-settings.json");
    secretsPath = join(userDataPath, "ave-secrets.json");
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("moves an active copilot profile off it with a marker, keeping the other vendor blocks", async () => {
    writeCopilotProfile();
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const llm = service.get("llm");

    expect(llm.provider).toBe(DEFAULT_LLM_VENDOR);
    expect(llm.retiredProvider).toBe("copilot");
    expect(Object.keys(llm.vendors)).not.toContain("copilot");
    expect(getLlmVendorSettings(llm.vendors, "claude").model).toBe("selected-model");
    expect(getLlmVendorSettings(llm.vendors, "openai").model).toBe("gpt-5.4");
    // A profile from before the mid-conversation mark also has its saved routes marked.
    expect(llm.fallbackChain).toEqual([{ provider: "claude", model: "selected-model", midConversation: true }]);

    // Written back: the file no longer selects copilot, and the marker survives a restart until the user picks a provider.
    await vi.waitFor(() => {
      const onDisk = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(onDisk.llm.provider).toBe(DEFAULT_LLM_VENDOR);
      expect(onDisk.llm.retiredProvider).toBe("copilot");
    });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").retiredProvider).toBe("copilot");
  });

  it("keeps the marker through unrelated patches and clears it when a provider is saved", async () => {
    writeCopilotProfile();
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });

    await service.patch({ llm: { pinnedModels: ["gpt-5.4"] } });
    expect(service.get("llm").retiredProvider).toBe("copilot");

    await service.patch({ llm: { provider: "claude" } });
    expect(service.get("llm").provider).toBe("claude");
    expect(service.get("llm").retiredProvider).toBeUndefined();
  });

  it("loads the pinned models of an older settings file and keeps them beside a pinned subscription model", async () => {
    writeFileSync(settingsPath, JSON.stringify({ llm: { provider: "openai", pinnedModels: ["gpt-5.4", " gpt-5.4 ", 7, "Plan Large"] } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("llm").pinnedModels).toEqual(["gpt-5.4", "Plan Large"]);
    const pinned = ["gpt-5.4", "Plan Large", subscriptionModelPin("codex", "plan-mini"), subscriptionModelPin("claude-code", "")];
    await service.patch({ llm: { pinnedModels: pinned } });
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").pinnedModels).toEqual(pinned);
    expect(pinned.map(parseSubscriptionModelPin)).toEqual([
      null, null, { provider: "codex", modelId: "plan-mini" }, { provider: "claude-code", modelId: "" },
    ]);
  });

  it("keeps favorites beyond what a list shows, so ones of a provider that is gone do not push out new ones", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const pinnedModels = Array.from({ length: MAX_PINNED_MODELS + 1 }, (_, index) => `model-${index}`);
    await service.patch({ llm: { pinnedModels } });
    expect(service.get("llm").pinnedModels).toEqual(pinnedModels);
  });

  it("does not let a patch set the marker", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { retiredProvider: "copilot" } as never });
    expect(service.get("llm").retiredProvider).toBeUndefined();
  });

  it.each([
    { provider: "unknown-provider" },
    { provider: "openai-compatible", marketplaceProviderPresetId: "missing-preset" },
  ])("retains the retirement marker when a provider selection is unavailable: %j", async (llmPatch) => {
    writeCopilotProfile();
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: llmPatch as never });
    expect(service.get("llm").retiredProvider).toBe("copilot");
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").retiredProvider).toBe("copilot");
  });

  it("rechecks candidates through the normal presence gate and propagates access failures", async () => {
    writePlainSecrets(secretsPath, { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const candidates = ["llm.apiKey.claude", "llm.apiKey.openai"];
    const check = vi.spyOn(service, "hasStoredSecret");
    check.mockResolvedValueOnce(false);
    expect(await service.hasAnyStoredSecret(candidates)).toBe(false);
    expect(check).toHaveBeenCalledExactlyOnceWith("llm.apiKey.openai");
    check.mockRejectedValueOnce(new Error("access failed"));
    await expect(service.hasAnyStoredSecret(candidates)).rejects.toThrow("access failed");
    expect(await service.hasAnyStoredSecret(candidates)).toBe(true);
    await service.deleteSecret("llm.apiKey.openai");
    expect(await service.hasAnyStoredSecret(candidates)).toBe(false);
  });

  it("withholds host LLM credentials before reading the secret document until a provider is chosen", async () => {
    writeCopilotProfile();
    writePlainSecrets(secretsPath, { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const read = vi.spyOn(SecretDocumentStore.prototype, "get");
    const readMany = vi.spyOn(SecretDocumentStore.prototype, "getMany");
    const encryptedRead = vi.spyOn(SecretDocumentStore.prototype, "getEncrypted");
    try {
      for (const key of ["llm.apiKey.openai", "llm.apiKey.claude", "llm.marketplaceProvider.example.apiKey"]) {
        expect(await service.getSecret(key)).toBeNull();
        expect(await service.getEncryptedSecret(key)).toBeNull();
      }
      expect(await service.getSecrets(["llm.apiKey.openai", "llm.marketplaceProvider.example.apiKey"]))
        .toEqual(new Map([["llm.apiKey.openai", null], ["llm.marketplaceProvider.example.apiKey", null]]));
      expect(readMany).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(encryptedRead).not.toHaveBeenCalled();
      expect(await service.hasStoredSecret("llm.apiKey.openai")).toBe(true);
      expect(await service.hasStoredSecret("llm.apiKey.claude")).toBe(false);
      expect(read).not.toHaveBeenCalled();
      expect(encryptedRead).not.toHaveBeenCalled();
      await service.patch({ llm: { provider: "openai" } });
      await service.getSecret("llm.apiKey.openai");
      expect(read).toHaveBeenCalledOnce();
      expect(await service.getSecrets(["llm.apiKey.openai"])).toEqual(new Map([["llm.apiKey.openai", "credential-marker"]]));
      expect(readMany).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      readMany.mockRestore();
      encryptedRead.mockRestore();
    }
  });

  it("retries a failed retired credential deletion without blocking boot or logging the credential", async () => {
    writePlainSecrets(secretsPath, { "llm.apiKey.copilot": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const deletion = vi.spyOn(service, "deleteSecret").mockRejectedValueOnce(new Error("credential-marker"));
    try {
      await expect(service.deleteRetiredLlmVendorApiKeys()).resolves.toBeUndefined();
      const logContainsCredential = warn.mock.calls.some((call) => JSON.stringify(call).includes("credential-marker"));
      expect(logContainsCredential).toBe(false);
      await service.deleteRetiredLlmVendorApiKeys();
      expect(await service.getSecret("llm.apiKey.copilot")).toBeNull();
      const afterDelete = statSync(secretsPath).mtimeMs;
      await service.deleteRetiredLlmVendorApiKeys();
      expect(statSync(secretsPath).mtimeMs).toBe(afterDelete);
      expect(deletion).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      deletion.mockRestore();
    }
  });

  it("deletes a retired vendor credential and preserves other keys", async () => {
    writePlainSecrets(secretsPath, { "llm.apiKey.copilot": "gh-models-token", "llm.apiKey.openai": "sk-keep" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(await service.getSecret("llm.apiKey.copilot")).not.toBeNull();

    await service.deleteRetiredLlmVendorApiKeys();

    expect(await service.getSecret("llm.apiKey.copilot")).toBeNull();
    expect(await service.getSecret("llm.apiKey.openai")).toBe("sk-keep");
    expect(readFileSync(secretsPath, "utf-8")).not.toContain("gh-models-token");
  });
});

describe("retired model profile (design model-capability-catalog §6.1)", () => {
  let userDataPath: string;
  let settingsPath: string;

  function writeProfile(llm: Record<string, unknown>): void {
    writeFileSync(settingsPath, JSON.stringify({ llm }), "utf-8");
  }

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-retired-model-"));
    settingsPath = join(userDataPath, "ave-settings.json");
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  /** A complete native OpenAI listing that no longer names `gpt-4o`. */
  const listingWithout = (models: string[]) => ({
    x: { vendor: "openai", endpoint: "https://api.openai.com/v1/models", models, complete: true, fetchedAt: "2026-10-13T00:00:00.000Z" },
  });

  it("does not block a saved model the catalog only deprecates, and keeps the saved id", () => {
    // o4-mini is `deprecated` in the bundled catalog: the deprecated tier.
    writeProfile({ provider: "openai", vendors: { openai: { model: "o4-mini" } } });
    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(llm.provider).toBe("openai");
    expect(getLlmVendorSettings(llm.vendors, "openai").model).toBe("o4-mini");
    expect(llm.retiredProvider).toBeUndefined();
  });

  it("keeps an explicitly picked shipped default when a later catalog deprecates it", async () => {
    const catalog = activeModelCatalog();
    const model = OPENAI_COMPATIBLE_VENDOR_PRESETS.deepseek.defaultModel;
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(getLlmVendorSettings(service.get("llm").vendors, "deepseek").model).toBe("");
    await service.patch({ llm: { provider: "deepseek", vendors: { deepseek: { model } } } });
    expect(modelDeprecationForRoute(service.get("llm"))).toBeUndefined();
    try {
      const models = requiredFixture(catalog.providers.deepseek).models;
      const selected = requiredFixture(models[model]);
      installModelCatalog({ ...catalog, providers: {
        ...catalog.providers, deepseek: { models: { ...models, [model]: { ...selected, status: "deprecated" } } },
      } });
      const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
      expect(getLlmVendorSettings(reloaded.vendors, "deepseek").model).toBe(model);
      expect(reloaded.retiredProvider).toBeUndefined();
      expect(modelDeprecationForRoute(reloaded)).toMatchObject({ model });
    } finally {
      installModelCatalog(catalog);
    }
  });

  it("keeps the host's API credentials for a deprecated model", async () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "o4-mini" } } });
    writePlainSecrets(join(userDataPath, "ave-secrets.json"), { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(await service.getSecret("llm.apiKey.openai")).toBe("credential-marker");
  });

  it("drops a deprecated-tier marker an earlier build stored for the same model, releasing its keys", async () => {
    writeProfile({
      provider: "openai",
      vendors: { openai: { model: "o4-mini" } },
      retiredProvider: { vendor: "openai", model: "o4-mini", reason: "catalog-deprecated" },
    });
    writePlainSecrets(join(userDataPath, "ave-secrets.json"), { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(service.get("llm").retiredProvider).toBeUndefined();
    expect(await service.getSecret("llm.apiKey.openai")).toBe("credential-marker");
  });

  it("retires a deprecated model the vendor's complete listing also dropped: the listing outranks the catalog", () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "o4-mini" } }, modelListCache: listingWithout(["gpt-5.4"]) });
    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(llm.retiredProvider).toEqual({ vendor: "openai", model: "o4-mini", reason: "unlisted" });
  });

  it("marks a saved model the vendor's last complete listing no longer names", () => {
    writeProfile({
      provider: "openai",
      vendors: { openai: { model: "gpt-4o" } },
      modelListCache: {
        x: { vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: ["gpt-5.4"], complete: true, fetchedAt: "2026-10-13T00:00:00.000Z" },
      },
    });
    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(llm.retiredProvider).toEqual({ vendor: "openai", model: "gpt-4o", reason: "unlisted" });
  });

  it("does not mark a model from a listing that is not known to be complete", () => {
    writeProfile({
      provider: "openai",
      vendors: { openai: { model: "gpt-4o" } },
      modelListCache: {
        x: { vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: ["gpt-5.4"], fetchedAt: "2026-10-13T00:00:00.000Z" },
      },
    });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").retiredProvider).toBeUndefined();
  });

  it("re-judges every load: a stored marker for a model the profile no longer names is dropped", () => {
    writeProfile({
      provider: "openai",
      vendors: { openai: { model: "gpt-5.4" } },
      retiredProvider: { vendor: "openai", model: "gpt-4o", reason: "unlisted" },
    });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").retiredProvider).toBeUndefined();
  });

  it("lets a retired vendor win over a retired model", () => {
    writeProfile({ provider: "copilot", vendors: { openai: { model: "o4-mini" } } });
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").retiredProvider).toBe("copilot");
  });

  it("keeps the marker through ordinary saves and clears it when a model is picked", async () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-4o" } }, modelListCache: listingWithout(["gpt-5.4"]) });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { pinnedModels: ["gpt-5.4"] } });
    expect(service.get("llm").retiredProvider).toMatchObject({ model: "gpt-4o" });
    await service.patch({ llm: { provider: "openai", vendors: { openai: { model: "gpt-5.4" } } } as never });
    expect(service.get("llm").retiredProvider).toBeUndefined();
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm").retiredProvider).toBeUndefined();
  });

  it("blocks the selected model when a complete listing lands mid-session", async () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-4o" } } });
    writePlainSecrets(join(userDataPath, "ave-secrets.json"), { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    const missing = listingWithout(["gpt-5.4"]);
    const marker = { vendor: "openai", model: "gpt-4o", reason: "unlisted" };
    const retirementChanges: unknown[] = [];
    service.onChanged("llm", () => retirementChanges.push(JSON.parse(readFileSync(settingsPath, "utf8")).llm.retiredProvider));
    const background = { notifyLlmListeners: true };
    await service.patch({ llm: { modelListCache: { x: { ...missing.x, complete: false } } } } as never, background);
    expect(service.get("llm").retiredProvider).toBeUndefined();
    expect(await service.getSecret("llm.apiKey.openai")).toBe("credential-marker");

    const updated = await service.patch({ llm: { modelListCache: missing } } as never, background);
    expect(updated.llm.retiredProvider).toEqual(marker);
    expect(await service.getSecret("llm.apiKey.openai")).toBeNull();
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).llm.retiredProvider).toEqual(marker);

    await service.patch({ llm: { provider: "openai" } });
    expect(service.get("llm").retiredProvider).toEqual(marker);
    await service.patch({ llm: { modelListCache: listingWithout(["gpt-4o", "gpt-5.4"]) } } as never, background);
    expect(service.get("llm").retiredProvider).toBeUndefined();
    expect(await service.getSecret("llm.apiKey.openai")).toBe("credential-marker");
    expect(retirementChanges).toEqual([undefined, marker, undefined]);
  });

  it("persists deprecation dismissals for individual models across settings reloads", async () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "o4-mini" } } });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const revision = service.getProviderConfigRevision();
    const dismissals = [
      { model: "o4-mini", catalogEntry: "openai/o4-mini", releaseDate: "2025-04-16" },
      { model: "gpt-4", catalogEntry: "openai/gpt-4", releaseDate: "2023-11-06" },
    ];
    await Promise.all(dismissals.map((dismissal) =>
      service.patch({ llm: { dismissedModelDeprecations: [dismissal] } }),
    ));
    expect(service.getProviderConfigRevision()).toBe(revision);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("llm")).toMatchObject({ dismissedModelDeprecations: dismissals });

    const catalog = activeModelCatalog();
    try {
      const models = requiredFixture(catalog.providers.openai).models;
      const { status: _status, ...active } = requiredFixture(models["o4-mini"]);
      installModelCatalog({ ...catalog, providers: {
        ...catalog.providers, openai: { models: { ...models, "o4-mini": active } },
      } });
      const reactivated = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(reactivated.get("llm").dismissedModelDeprecations).toEqual([dismissals[1]]);
      installModelCatalog(catalog);
      const deprecatedAgain = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(deprecatedAgain.get("llm").dismissedModelDeprecations).toEqual([dismissals[1]]);
    } finally {
      installModelCatalog(catalog);
    }
  });

  it("withholds the host's API credentials while a retired model is unresolved", async () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-4o" } }, modelListCache: listingWithout(["gpt-5.4"]) });
    writePlainSecrets(join(userDataPath, "ave-secrets.json"), { "llm.apiKey.openai": "credential-marker" });
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath, secretPolicy: "development" });
    expect(await service.getSecret("llm.apiKey.openai")).toBeNull();
    await service.patch({ llm: { provider: "openai", vendors: { openai: { model: "gpt-5.4" } } } as never });
    expect(await service.getSecret("llm.apiKey.openai")).toBe("credential-marker");
  });

  it("keeps a listing's completeness only while the cache holds every id", () => {
    const entry = (models: string[]) => ({
      vendor: "openai", endpoint: "https://api.openai.com/v1/models", models, complete: true, fetchedAt: "2026-10-13T00:00:00.000Z",
    });
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-5.4" } }, modelListCache: { a: entry(["gpt-5.4"]) } });
    const kept = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").modelListCache ?? {};
    expect(Object.values(kept)[0]).toHaveProperty("complete", true);
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-5.4" } }, modelListCache: { a: { ...entry(["gpt-4o"]), fetchedAt: "" } } });
    const undated = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(Object.values(undated.modelListCache)[0]).not.toHaveProperty("complete");
    expect(undated.retiredProvider).toBeUndefined();
    const many = Array.from({ length: MAX_CACHED_LLM_MODEL_IDS + 1 }, (_, index) => `fixture-${index}`);
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-5.4" } }, modelListCache: { a: entry(many) } });
    const cut = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(Object.values(cut.modelListCache ?? {})[0]).not.toHaveProperty("complete");
    expect(cut.retiredProvider).toBeUndefined();
  });

  it("keeps a saved fallback at a retired model as saved", () => {
    writeProfile({ provider: "openai", vendors: { openai: { model: "gpt-5.4" } }, fallbackChain: [{ provider: "openai", model: "gpt-4o" }] });
    const llm = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm");
    expect(llm.fallbackChain).toEqual([{ provider: "openai", model: "gpt-4o", midConversation: true }]);
  });
});

it("notifies only the written settings key after persistence and releases observers", async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), "settings-observer-"));
  try {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const persistedValues: boolean[] = [];
    const observer = vi.fn(() => {
      const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      persistedValues.push(reloaded.get("alerts").osNotificationsEnabled);
    });
    const other = vi.fn();
    const unsubscribe = service.onChanged("alerts", observer);
    service.onChanged("retiredPluginConfigs", other);
    service.onChanged("alerts", () => { throw new Error("observer failed"); });
    await service.set("alerts", { ...service.get("alerts"), osNotificationsEnabled: false });
    expect(observer).toHaveBeenCalledTimes(1);
    expect(persistedValues).toEqual([false]);
    expect(other).not.toHaveBeenCalled();
    unsubscribe();
    await service.set("alerts", { ...service.get("alerts"), osNotificationsEnabled: true });
    expect(observer).toHaveBeenCalledTimes(1);
  } finally { await cleanupTmpDir(userDataPath); }
});

describe("SettingsService llm.modelCatalogRefresh", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-model-catalog-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  const stored = (llm: Record<string, unknown>) => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ llm }), "utf-8");
    return new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
  };

  it("defaults the refresh on", () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("llm").modelCatalogRefresh).toBe("auto");
  });

  it("keeps a stored off and reads anything unreadable as the default", () => {
    expect(stored({ modelCatalogRefresh: "off" }).get("llm").modelCatalogRefresh).toBe("off");
    expect(stored({ modelCatalogRefresh: "never" }).get("llm").modelCatalogRefresh).toBe("auto");
    expect(stored({ modelCatalogRefresh: { refresh: "off" } }).get("llm").modelCatalogRefresh).toBe("auto");
  });

  it("applies a patch from the settings switch and keeps it across a reload", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ llm: { modelCatalogRefresh: "off" } });
    expect(service.get("llm").modelCatalogRefresh).toBe("off");
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("llm").modelCatalogRefresh).toBe("off");
    await service.patch({ llm: { streamSmoothing: "word" } });
    expect(service.get("llm").modelCatalogRefresh).toBe("off");
  });
});

describe("SettingsService system — main window layout", () => {
  let userDataPath: string;
  const layout = {
    version: 3, panels: {},
    tree: {
      kind: "split",
      axis: "row",
      children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-2" }],
      sizes: [0.5, 0.5],
    },
    focusedId: "group-2",
    surfaces: { "group-2": { kind: "terminal", tabId: "terminal:0000000a-3", ordinal: 1, cwd: "/ws/app", url: null, projectRoot: "/ws" } },
    panelOpenIds: ["main"],
    thumbnailOpenIds: ["group-2"],
    sideTabs: { main: [{ kind: "browser", tabId: "browser:0000000a-4", ordinal: 1, cwd: null, url: "https://example.com/" }] },
    openSurfaces: [{ kind: "terminal", tabId: "terminal:0000000a-3", ordinal: 1, cwd: "/ws/app", url: null, projectRoot: "/ws" }],
  } as const;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-main-layout-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await cleanupTmpDir(userDataPath);
  });

  it("is absent until the window first saves one, then round-trips across restart", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").mainLayout).toBeUndefined();
    await service.patch({ system: { mainLayout: layout } } as never);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").mainLayout).toEqual(layout);
  });

  it("refuses a patch that breaks a layout rule and keeps the saved layout", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    await service.patch({ system: { mainLayout: layout } } as never);
    await service.patch({ system: { mainLayout: { ...layout, focusedId: "group-9" } } } as never);
    expect(service.get("system").mainLayout).toEqual(layout);
  });

  it("drops a corrupt layout on disk whole, leaving the rest of system intact", () => {
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ system: { closeBehavior: "quit", mainLayout: { ...layout, version: 99 } } }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").mainLayout).toBeUndefined();
    expect(service.get("system").closeBehavior).toBe("quit");
  });

  it("refuses a version 1 layout on disk rather than migrating it", () => {
    const { openSurfaces: _none, ...v1 } = layout;
    writeFileSync(
      join(userDataPath, "ave-settings.json"),
      currentSettingsJson({ system: { closeBehavior: "quit", mainLayout: { ...v1, version: 1, surfaces: { "group-2": { ...layout.surfaces["group-2"], projectRoot: undefined } } } } }),
      "utf-8",
    );
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").mainLayout).toBeUndefined();
  });

  it("records the layout as the file held it at load, whatever is written after", async () => {
    const path = join(userDataPath, "ave-settings.json");
    // A fresh install: no file, so nothing is known of a layout on disk.
    const fresh = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(fresh.loadedMainLayout()).toEqual({ kind: "unknown", reason: "no-file" });
    await fresh.patch({ system: { mainLayout: layout } } as never);
    expect(fresh.loadedMainLayout()).toEqual({ kind: "unknown", reason: "no-file" });
    // Read: the layout the file holds, and still that one after a later write.
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.loadedMainLayout()).toEqual({ kind: "read", layout });
    await reloaded.patch({ system: { mainLayout: { ...layout, focusedId: "main" } } } as never);
    expect(reloaded.get("system").mainLayout?.focusedId).toBe("main");
    expect(reloaded.loadedMainLayout()).toEqual({ kind: "read", layout });
    // Read: settings without a layout hold none, with or without a system block.
    for (const settings of [{ system: { closeBehavior: "quit" } }, {}]) {
      writeFileSync(path, currentSettingsJson(settings), "utf-8");
      expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).loadedMainLayout()).toEqual({ kind: "read", layout: undefined });
    }
  });

  it.each([
    ["cannot be parsed", "{ \"system\": {", "unreadable"],
    ["does not hold settings", "[]", "unreadable"],
    ["holds a layout this build refuses", currentSettingsJson({ system: { mainLayout: { ...layout, version: 99 } } }), "layout-refused"],
    ["holds a system block this build refuses", currentSettingsJson({ system: "quit" }), "layout-refused"],
  ] as const)("does not vouch for a layout when the file %s", (_case, file, reason) => {
    writeFileSync(join(userDataPath, "ave-settings.json"), file, "utf-8");
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").mainLayout).toBeUndefined();
    expect(service.loadedMainLayout()).toEqual({ kind: "unknown", reason });
  });

  it("does not vouch for a layout when the settings path cannot be read as a file", () => {
    mkdirSync(join(userDataPath, "ave-settings.json"));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.loadedMainLayout()).toEqual({ kind: "unknown", reason: "unreadable" });
  });
});

describe("SettingsService Files tree width", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-files-tree-width-"));
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("migrates the old file split once, persists pixels, and removes the percent key", async () => {
    const path = join(userDataPath, "ave-settings.json");
    writeFileSync(path, currentSettingsJson({ system: { sidePanelSplitFilePercent: 60 } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(400);
    expect(service.get("system")).not.toHaveProperty("sidePanelSplitFilePercent");
    await vi.waitFor(() => expect(JSON.parse(readFileSync(path, "utf-8")).system.sidePanelFileTreeWidth).toBe(400));
    const stored = JSON.parse(readFileSync(path, "utf-8"));
    expect(stored.system.sidePanelFileTreeWidth).toBe(400);
    expect(stored.system).not.toHaveProperty("sidePanelSplitFilePercent");
    expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("system").sidePanelFileTreeWidth).toBe(400);
  });

  it.each([[45, 300], [5, 180], [95, 520], ["wide", 300]])("normalizes a legacy %s split to %s pixels", (legacy, expected) => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ system: { sidePanelSplitFilePercent: legacy } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(expected);
  });

  it("keeps an explicit pixel width ahead of the retired percent value", () => {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ system: {
      sidePanelSplitFilePercent: 60, sidePanelFileTreeWidth: 241.5,
    } }));
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(242);
  });

  it("round-trips a clamped pixel preference and ignores invalid or retired-key patches", async () => {
    const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(300);
    await service.patch({ system: { ...service.get("system"), sidePanelFileTreeWidth: 420.6 } });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(421);
    await service.patch({ system: { ...service.get("system"), sidePanelFileTreeWidth: 900 } });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(520);
    await service.patch({ system: { ...service.get("system"), sidePanelFileTreeWidth: 1 } });
    expect(service.get("system").sidePanelFileTreeWidth).toBe(180);
    await service.patch({ system: { ...service.get("system"), sidePanelFileTreeWidth: Number.NaN } });
    await service.patch({ system: { sidePanelFileTreeWidth: "wide" } } as never);
    await service.patch({ system: { sidePanelSplitFilePercent: 78 } } as never);
    expect(service.get("system").sidePanelFileTreeWidth).toBe(180);
    const reloaded = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect(reloaded.get("system").sidePanelFileTreeWidth).toBe(180);
    expect(reloaded.get("system")).not.toHaveProperty("sidePanelSplitFilePercent");
  });
});

// One setting for approval cards and question cards, a command-line run's too (owner decisions 2027-01-02): 1, 5 or 10
// minutes, or 0 for never. The setting it replaced, `permissions.ownerAwayAutoSkipMinutes`, is read once and written no more.
describe("the time after which an unanswered card closes", () => {
  it("never closes a card by default and keeps each choice", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-"));
    try {
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("permissions")).toEqual({ unansweredCardCloseMinutes: 0 });
      const changed = vi.fn();
      service.onChanged("permissions", changed);
      for (const minutes of [1, 5, 10, 0] as const) {
        await service.patch({ permissions: { unansweredCardCloseMinutes: minutes } });
        expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("permissions")).toEqual({ unansweredCardCloseMinutes: minutes });
      }
      expect(changed).toHaveBeenCalledTimes(4);
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it.each([2, 30, -1, 0.5, "5", null])("rejects %s as the time after which an unanswered card closes", async (value) => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-invalid-"));
    try {
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      await expect(service.patch({ permissions: { unansweredCardCloseMinutes: value } } as never)).rejects.toMatchObject({ code: "invalid-unanswered-card-close" });
      expect(service.get("permissions")).toEqual({ unansweredCardCloseMinutes: 0 });
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it("refuses a patch that names the setting this one replaced", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-old-patch-"));
    try {
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      await expect(service.patch({ permissions: { ownerAwayAutoSkipMinutes: 5 } } as never)).rejects.toMatchObject({ code: "invalid-unanswered-card-close" });
      await expect(service.patch({ permissions: { ownerAwayAutoSkipMinutes: 5, unansweredCardCloseMinutes: 5 } } as never)).rejects.toMatchObject({ code: "invalid-unanswered-card-close" });
      expect(service.get("permissions")).toEqual({ unansweredCardCloseMinutes: 0 });
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it("reads a stored value outside the choices as never", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-stored-"));
    try {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ permissions: { unansweredCardCloseMinutes: 30 } }));
      expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("permissions")).toEqual({ unansweredCardCloseMinutes: 0 });
    } finally { await cleanupTmpDir(userDataPath); }
  });

  // The nearest choice; 3 stands as near to 1 as to 5 and takes the longer. 0 was "never", and more than 10 waited
  // longer than any choice, so both are "never".
  it.each([
    [0, 0], [1, 1], [2, 1], [3, 5], [4, 5], [5, 5], [6, 5], [7, 5], [8, 10], [9, 10], [10, 10], [11, 0], [60, 0], [10080, 0],
    [-2, 0], [0.5, 0], ["5", 0],
  ] as const)("carries a saved owner-away wait of %s minutes over to %s, once", async (saved, carried) => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-carry-"));
    const filePath = join(userDataPath, "ave-settings.json");
    try {
      writeFileSync(filePath, currentSettingsJson({ permissions: { ownerAwayAutoSkipMinutes: saved, additionalDirectories: ["/workspace/first"] } }));
      const service = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
      expect(service.get("permissions")).toEqual({ unansweredCardCloseMinutes: carried });
      // The first write leaves only the one setting in the file, so nothing is carried over a second time.
      await service.patch({ chat: { autoCompact: !service.get("chat").autoCompact } });
      expect(JSON.parse(readFileSync(filePath, "utf8")).permissions).toEqual({ unansweredCardCloseMinutes: carried });
      expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("permissions")).toEqual({ unansweredCardCloseMinutes: carried });
    } finally { await cleanupTmpDir(userDataPath); }
  });

  it.each([0, 1, 5, 10] as const)("keeps a choice of %s the person already made, whatever the older setting says", async (chosen) => {
    const userDataPath = mkdtempSync(join(tmpdir(), "unanswered-card-chosen-"));
    try {
      writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({ permissions: { ownerAwayAutoSkipMinutes: 8, unansweredCardCloseMinutes: chosen } }));
      expect(new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath }).get("permissions")).toEqual({ unansweredCardCloseMinutes: chosen });
    } finally { await cleanupTmpDir(userDataPath); }
  });
});

describe("legacy onboarding completion evidence", () => {
  it("omits completion for fresh settings and preserves legacy evidence across unrelated saves", async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), "settings-tour-import-"));
    try {
      const options = { encryption: mockedElectron.safeStorage, userDataPath };
      expect(new SettingsService(options).get("features")).not.toHaveProperty("onboardingCompleted");
      const path = join(userDataPath, "ave-settings.json");
      writeFileSync(path, currentSettingsJson({ features: { onboardingCompleted: true } }));
      const service = new SettingsService(options);
      expect(service.get("features")?.onboardingCompleted).toBe(true);
      await service.patch({ features: { idleMemoryConsolidation: true } });
      expect(JSON.parse(readFileSync(path, "utf8")).features.onboardingCompleted).toBe(true);
      expect(new SettingsService(options).get("features")?.onboardingCompleted).toBe(true);
    } finally {
      await cleanupTmpDir(userDataPath);
    }
  });
});

describe("SettingsService shortcuts change notification", () => {
  let userDataPath: string;
  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-store-shortcut-listeners-"));
    mockedElectron.safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);
  });
  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it("tells shortcuts listeners about a rebind, so the native menus can rebuild", async () => {
    const s = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const listener = vi.fn(() => s.get("shortcuts").bindings);
    s.onChanged("shortcuts", listener);
    await s.patch({ shortcuts: { bindings: { "menu.settings": "CommandOrControl+Alt+P" } } });
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.results[0]?.value).toEqual({ "menu.settings": "CommandOrControl+Alt+P" });
    await s.patch({ chat: { autoCompact: false } });
    expect(listener).toHaveBeenCalledOnce();
  });
});

it("persists worktree seed patterns with Git ignore syntax intact", async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), "settings-worktree-seed-"));
  const options = { encryption: mockedElectron.safeStorage, userDataPath };
  try {
    const service = new SettingsService(options);
    expect(service.getSaved("features")).toMatchObject({ worktreeIncludeFiles: [], worktreeSymlinkFolders: [] });
    const patterns = {
      worktreeIncludeFiles: ["/local/*.txt", "!local/cache.txt", "\\#fixture "],
      worktreeSymlinkFolders: ["node_modules/"],
    };
    await service.patch({ features: patterns });
    expect(new SettingsService(options).getSaved("features")).toMatchObject(patterns);
  } finally {
    await cleanupTmpDir(userDataPath);
  }
});

it("exposes a malformed saved seed list and defaults only its absent sibling", async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), "settings-worktree-seed-"));
  const options = { encryption: mockedElectron.safeStorage, userDataPath };
  try {
    writeFileSync(join(userDataPath, "ave-settings.json"), currentSettingsJson({
      features: { worktreeIncludeFiles: [".env", 7] },
    }));
    const service = new SettingsService(options);
    expect(service.get("features")).toMatchObject({ worktreeIncludeFiles: null, worktreeSymlinkFolders: [] });
    expect(service.getSaved("features")).toMatchObject({ worktreeIncludeFiles: null, worktreeSymlinkFolders: [] });
    await service.patch({ features: { worktreeSymlinkFolders: ["deps/"] } });
    expect(new SettingsService(options).getSaved("features")).toMatchObject({ worktreeIncludeFiles: null, worktreeSymlinkFolders: ["deps/"] });
    await service.patch({ features: { worktreeIncludeFiles: [] } });
    expect(new SettingsService(options).getSaved("features")).toMatchObject({ worktreeIncludeFiles: [], worktreeSymlinkFolders: ["deps/"] });
  } finally {
    await cleanupTmpDir(userDataPath);
  }
});

it("rejects a malformed seed patch before applying any fields", async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), "settings-worktree-seed-"));
  const options = { encryption: mockedElectron.safeStorage, userDataPath };
  try {
    const service = new SettingsService(options);
    await service.patch({ features: { worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: ["deps/"] } });
    const malformed = { features: { worktreeIncludeFiles: [], worktreeSymlinkFolders: ["cache/", 7] } };
    await expect(service.patch(malformed as unknown as Parameters<SettingsService["patch"]>[0]))
      .rejects.toThrow("Invalid features.worktreeSymlinkFolders");
    await expect(service.patch({ features: { worktreeIncludeFiles: null } })).rejects.toThrow("Invalid features.worktreeIncludeFiles");
    const original = { worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: ["deps/"] };
    expect(service.get("features")).toMatchObject(original);
    expect(new SettingsService(options).getSaved("features")).toMatchObject(original);
  } finally {
    await cleanupTmpDir(userDataPath);
  }
});
