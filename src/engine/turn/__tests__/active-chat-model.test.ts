import { holdUntilSettingsRead, settingsWereRead } from "../../../data/settings-read-state.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import type { AppSettings, LLMSettings, SettingsService } from "../../../data/settings-store.js";
import { getLlmVendorSettings, LLM_VENDOR_DEFAULTS } from "../../../shared/llm-vendor-defaults.js";
import {
  marketplaceProviderPresetSecretKey,
  type MarketplaceInstalledProviderPreset,
} from "../../../shared/marketplace-package-assets.js";
import { rendererSettingsSnapshot } from "../../../ipc/domains/settings.js";
import { noteSubscriptionConnection, resolveMainActiveChatModel } from "../active-chat-model.js";
import { buildProvider, generateText } from "../provider.js";
import type { ConversationLoopDeps } from "../types.js";

vi.mock("electron", () => ({
  dialog: {},
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  shell: {},
  BrowserWindow: { getAllWindows: () => [] },
}));

const PRESET: MarketplaceInstalledProviderPreset = {
  providerId: "example-gateway",
  label: "Example Gateway",
  baseUrl: "https://gateway.example.test/v1",
  defaultModel: "example-model",
  modelOptions: ["example-model"],
  requiresApiKey: true,
};

interface FakeSettingsInput {
  llm?: Partial<LLMSettings>;
  secrets?: Record<string, string>;
  presets?: MarketplaceInstalledProviderPreset[];
  withheld?: string;
}

function fakeSettings(input: FakeSettingsInput) {
  const settings: AppSettings = structuredClone(DEFAULT_SETTINGS);
  settings.llm = { ...settings.llm, ...input.llm };
  settings.marketplace = { ...settings.marketplace, installedProviderPresets: input.presets ?? [] };
  const secrets = new Map(Object.entries(input.secrets ?? {}));
  return {
    get: vi.fn(<K extends keyof AppSettings>(key: K) => settings[key]),
    getAll: vi.fn(() => settings),
    getSecret: vi.fn((key: string) => secrets.get(key) ?? null),
    hasStoredSecret: vi.fn((key: string) => secrets.has(key)),
    isMarketplaceContentWithheld: vi.fn((_kind: string, name: string) => name === input.withheld),
  } as unknown as SettingsService;
}

function providerFor(settingsService: SettingsService) {
  return buildProvider({ settingsService, providerFetch: () => fetch } as unknown as ConversationLoopDeps);
}

describe("main's active chat model", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    vi.stubEnv("GCLOUD_PROJECT", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is none on a fresh profile with no selected model", async () => {
    const settingsService = fakeSettings({});
    expect(DEFAULT_SETTINGS.llm.vendors.openai?.model).toBe("");
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({
      kind: "none",
      reason: "no-connected-provider",
    });
  });

  it("groups fallback presence checks anew for each disconnected model query", async () => {
    const service = fakeSettings({});
    service.hasAnyStoredSecret = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await resolveMainActiveChatModel(service)).toMatchObject({ reason: "no-connected-provider" });
    expect(await resolveMainActiveChatModel(service)).toMatchObject({ reason: "no-model-selected" });
    expect(service.hasAnyStoredSecret).toHaveBeenCalledTimes(2);
    expect(service.hasAnyStoredSecret).toHaveBeenCalledWith(expect.arrayContaining(["llm.apiKey.openai", "llm.apiKey.claude"]));
    expect(service.hasStoredSecret).toHaveBeenCalledTimes(2);
    expect(service.getSecret).not.toHaveBeenCalled();
  });

  it("retains failures before a keyless route and stops checking after that route", async () => {
    const service = fakeSettings({ llm: { vendors: {
      "vertex-ai": { ...getLlmVendorSettings({}, "vertex-ai"), vertexProject: "example-project" },
    } } });
    const check = vi.fn().mockRejectedValueOnce(new Error("read failed")).mockResolvedValue(false);
    service.hasAnyStoredSecret = check;
    await expect(resolveMainActiveChatModel(service)).rejects.toThrow("read failed");
    expect(await resolveMainActiveChatModel(service)).toMatchObject({ reason: "no-model-selected" });
    expect(check).toHaveBeenLastCalledWith(["llm.apiKey.claude", "llm.apiKey.openai", "llm.apiKey.gemini", "llm.apiKey.azure-foundry"]);
  });

  it("projects the typed none into the renderer snapshot instead of the vendor default", async () => {
    const snapshot = await rendererSettingsSnapshot(fakeSettings({}));
    expect(snapshot.activeChatModel).toEqual({ kind: "none", reason: "no-connected-provider" });
    expect("a2aRemote" in snapshot).toBe(false);
  });

  it("requires a model choice after connecting a fresh route", async () => {
    const settingsService = fakeSettings({ secrets: { "llm.apiKey.openai": "sk-test" } });
    expect((await rendererSettingsSnapshot(settingsService)).activeChatModel).toEqual({
      kind: "none",
      reason: "no-model-selected",
    });
  });

  it("reports generation as unconfigured if the selection was cleared after provider construction", async () => {
    const settingsService = fakeSettings({ secrets: { "llm.apiKey.openai": "fixture-key" } });
    const streamTurn = vi.fn(async function* () { yield { type: "message_complete" as const, stopReason: "end_turn" as const }; });
    await expect(generateText({ vendor: "openai", streamTurn }, settingsService, "hello")).rejects.toThrow("LLM provider not configured");
    expect(streamTurn).not.toHaveBeenCalled();
  });

  it.each(["claude", "openai", "gemini", "azure-foundry", "vertex-ai"] as const)(
    "leaves an empty %s route unconfigured even with credentials",
    async (provider) => {
      const settingsService = fakeSettings({
        llm: {
          provider,
          vendors: { [provider]: { ...DEFAULT_SETTINGS.llm.vendors.openai!, model: "", vertexProject: "example-project" } },
        },
        secrets: { [`llm.apiKey.${provider}`]: "fixture-key" },
      });
      expect(await resolveMainActiveChatModel(settingsService)).toEqual({ kind: "none", reason: "no-model-selected" });
      expect(await providerFor(settingsService)).toBeNull();
    },
  );

  it("asks for a model, and picks none itself, when only a vendor that is not active has a credential", async () => {
    const settingsService = fakeSettings({ secrets: { "llm.apiKey.claude": "sk-ant-test" } });
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({ kind: "none", reason: "no-model-selected" });
    expect(await providerFor(settingsService)).toBeNull();
  });

  it("asks for a model when an installed gateway has a key or needs none", async () => {
    const keyed = fakeSettings({ presets: [PRESET], secrets: { [marketplaceProviderPresetSecretKey(PRESET.providerId)]: "fixture-key" } });
    expect(await resolveMainActiveChatModel(keyed)).toEqual({ kind: "none", reason: "no-model-selected" });
    const keyless = fakeSettings({ presets: [{ ...PRESET, requiresApiKey: false }] });
    expect(await resolveMainActiveChatModel(keyless)).toEqual({ kind: "none", reason: "no-model-selected" });
    expect(await resolveMainActiveChatModel(fakeSettings({ presets: [PRESET] }))).toEqual({ kind: "none", reason: "no-connected-provider" });
  });

  it("reports a connected handshake-only route with no model as no-model-selected", async () => {
    const settingsService = fakeSettings({
      llm: {
        provider: "openai-compatible",
        vendors: { "openai-compatible": { ...DEFAULT_SETTINGS.llm.vendors.openai!, model: "", baseUrl: "http://127.0.0.1:8000/v1" } },
      },
      secrets: { "llm.apiKey.openai-compatible": "sk-local" },
    });
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({ kind: "none", reason: "no-model-selected" });
  });

  it("treats a selected preset that is no longer installed as not connected", async () => {
    const settingsService = fakeSettings({
      llm: { provider: "openai-compatible", marketplaceProviderPresetId: PRESET.providerId },
    });
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({
      kind: "none",
      reason: "no-connected-provider",
    });
  });

  it("names the settings file while it cannot be read, whatever the defaults would say", async () => {
    holdUntilSettingsRead("/home/example/.ave/config/ave-settings.json");
    try {
      expect(await resolveMainActiveChatModel(fakeSettings({ secrets: { "llm.apiKey.openai": "fixture-key" } })))
        .toEqual({ kind: "none", reason: "settings-not-read", path: "/home/example/.ave/config/ave-settings.json" });
    } finally { settingsWereRead(); }
  });

  it("names the withheld provider before a missing model, and only while that provider is the one selected", async () => {
    const secrets = { "llm.apiKey.openai": "fixture-key" };
    const llm = { provider: "openai-compatible", marketplaceProviderPresetId: PRESET.providerId } as const;
    const reasonOf = async (input: FakeSettingsInput) => resolveMainActiveChatModel(fakeSettings(input));
    expect(await reasonOf({ llm, secrets, withheld: PRESET.providerId })).toEqual({ kind: "none", reason: "provider-withheld" });
    expect(await reasonOf({ llm, withheld: PRESET.providerId })).toEqual({ kind: "none", reason: "provider-withheld" });
    expect(await reasonOf({ llm, secrets, withheld: "another-gateway" })).toEqual({ kind: "none", reason: "no-model-selected" });
    expect(await reasonOf({ secrets: { "llm.apiKey.claude": "fixture-key" }, withheld: PRESET.providerId }))
      .toEqual({ kind: "none", reason: "no-model-selected" });
  });

  it("exposes the saved subscription model only while its provider is connected", async () => {
    const selection = { kind: "subscription", provider: "codex", model: "example-model" } as const;
    const settingsService = fakeSettings({
      llm: { activeChatRuntime: selection },
    });
    const isSubscriptionConnected = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await rendererSettingsSnapshot(settingsService, undefined, isSubscriptionConnected)).activeChatModel)
      .toEqual({ kind: "none", reason: "no-connected-provider" });
    expect((await rendererSettingsSnapshot(settingsService, undefined, isSubscriptionConnected)).activeChatModel).toEqual({
      kind: "subscription",
      provider: "codex",
      model: "example-model",
    });
    expect(isSubscriptionConnected.mock.calls).toEqual([["codex"], ["codex"]]);
    expect(settingsService.get("llm").activeChatRuntime).toEqual(selection);
  });

  it("asks for a model when the active subscription is signed out and another provider is connected", async () => {
    const selection = { kind: "subscription", provider: "codex", model: "example-model" } as const;
    const keyed = fakeSettings({ llm: { activeChatRuntime: selection }, secrets: { "llm.apiKey.openai": "sk-test" } });
    expect(await resolveMainActiveChatModel(keyed, undefined, async () => false)).toEqual({ kind: "none", reason: "no-model-selected" });
    noteSubscriptionConnection("codex", true);
    try {
      // A stale answer about the signed-out subscription itself is no other provider.
      expect(await resolveMainActiveChatModel(fakeSettings({ llm: { activeChatRuntime: selection } }), undefined, async () => false))
        .toEqual({ kind: "none", reason: "no-connected-provider" });
    } finally {
      noteSubscriptionConnection("codex", false);
    }
  });

  it("asks for a model when an endpoint that needs no key is set up", async () => {
    const settingsService = fakeSettings({ llm: { vendors: {
      "openai-compatible": { ...getLlmVendorSettings({}, "openai-compatible"), model: "", baseUrl: "http://127.0.0.1:8000/v1" },
    } } });
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({ kind: "none", reason: "no-model-selected" });
  });

  it.each([
    ["only built-in local addresses", {}, "no-connected-provider"],
    ["a local server with a chosen model", { ollama: { model: "llama3.3" } }, "no-model-selected"],
    ["a local server at another address", { lmstudio: { baseUrl: "http://127.0.0.1:4321/v1" } }, "no-model-selected"],
  ] as const)("tells a missing key from a missing model: %s", async (_label, changes, reason) => {
    // Loaded settings hold every vendor's defaults, addresses of local servers included.
    const vendors: LLMSettings["vendors"] = structuredClone(LLM_VENDOR_DEFAULTS);
    for (const [vendor, change] of Object.entries(changes)) Object.assign(vendors[vendor as keyof typeof vendors] ?? {}, change);
    expect(await resolveMainActiveChatModel(fakeSettings({ llm: { provider: "openai", vendors } }))).toEqual({ kind: "none", reason });
  });

  it("reports a retired provider as its own reason", async () => {
    const settingsService = fakeSettings({
      llm: { retiredProvider: "copilot" },
      secrets: { "llm.apiKey.openai": "sk-test" },
    });
    expect(await resolveMainActiveChatModel(settingsService)).toEqual({ kind: "none", reason: "retired-provider" });
  });

  // Composer model selection must agree with the model the transport can reach.
  it.each<[string, "none" | "api", FakeSettingsInput]>([
    ["fresh profile", "none", {}],
    ["active vendor with a key and no model", "none", { secrets: { "llm.apiKey.openai": "sk-test" } }],
    ["saved model with a key", "api", { secrets: { "llm.apiKey.openai": "sk-test" }, llm: { vendors: { openai: { ...DEFAULT_SETTINGS.llm.vendors.openai!, model: "saved-model" } } } }],
    ["key for an inactive vendor", "none", { secrets: { "llm.apiKey.claude": "sk-ant-test" } }],
    ["vertex without a project", "none", { llm: { provider: "vertex-ai" } }],
    ["vertex with a project", "api", {
      llm: {
        provider: "vertex-ai",
        vendors: { "vertex-ai": { ...DEFAULT_SETTINGS.llm.vendors.openai!, model: "gemini-3.5-flash", vertexProject: "example-project" } },
      },
    }],
    ["installed preset with a key", "api", {
      llm: {
        provider: "openai-compatible",
        marketplaceProviderPresetId: PRESET.providerId,
        vendors: {
          "openai-compatible": {
            ...DEFAULT_SETTINGS.llm.vendors.openai!,
            model: "",
            presetModels: { [PRESET.providerId]: PRESET.defaultModel },
          },
        },
      },
      presets: [PRESET],
      secrets: { [marketplaceProviderPresetSecretKey(PRESET.providerId)]: "sk-gw" },
    }],
    ["installed preset without a key", "none", {
      llm: { provider: "openai-compatible", marketplaceProviderPresetId: PRESET.providerId },
      presets: [PRESET],
    }],
  ])("agrees with buildProvider: %s", async (_label, expectedKind, input) => {
    const settingsService = fakeSettings(input);
    const active = await resolveMainActiveChatModel(settingsService);
    const provider = await providerFor(settingsService);
    expect(active.kind).toBe(expectedKind);
    expect(provider === null).toBe(expectedKind === "none");
  });
});
