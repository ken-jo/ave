import { describe, expect, it } from "vitest";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { t } from "../../../../i18n/runtime.js";
import { fakeLlmSettings } from "../../../../shared/__tests__/fake-llm-settings.js";
import type { LlmModelListCache } from "../../../../shared/llm-model-list.js";
import type { LLMVendor } from "../../../../shared/llm-vendor-defaults.js";
import { subscriptionRuntimeDescriptor, type SubscriptionRuntimeId } from "../../../../shared/subscription-runtime.js";
import type { SubscriptionProviderView } from "../../tabs/SubscriptionProvidersSection.js";
import {
  apiModelOption,
  apiModelOptions,
  apiRowRequiresApiKey,
  configuredApiRoutes,
  favoriteModelOptions,
  modelListStatesFromCache,
  modelProviderTabs,
  rememberedSubscriptionModels,
  rowModelChoices,
  subscriptionModelOptions,
  toggledModelPins,
  unlistedSavedModel,
  type ApiModelCatalog,
} from "../model-options.js";

describe("unlistedSavedModel", () => {
  const catalogue = ["qwen3.8-27b-gguf", "qwen3.8-27b-nvfp4", "all-proxy-models"];

  it("names a saved model the endpoint no longer lists", () => {
    expect(unlistedSavedModel("qwen3.8-27b", catalogue)).toBe("qwen3.8-27b");
  });

  it("is quiet while the saved model is still served", () => {
    expect(unlistedSavedModel("qwen3.8-27b-gguf", catalogue)).toBeNull();
  });

  it("has nothing to say before a catalogue has landed", () => {
    expect(unlistedSavedModel("qwen3.8-27b", undefined)).toBeNull();
    expect(unlistedSavedModel("qwen3.8-27b", [])).toBeNull();
  });

  it("ignores an empty selection", () => {
    expect(unlistedSavedModel("  ", catalogue)).toBeNull();
  });
});

const NOW = "2026-11-01T00:00:00Z";
const listing = (vendor: LLMVendor, models: string[], baseUrl = ""): LlmModelListCache => ({
  [`${vendor}\n${baseUrl}\n`]: { vendor, ...(baseUrl ? { baseUrl } : {}), endpoint: `${baseUrl || "https://api.example.test/v1"}/models`, models, complete: true, fetchedAt: NOW },
});

function apiCatalog(overrides: Partial<ApiModelCatalog> & { cache?: LlmModelListCache } = {}): ApiModelCatalog {
  const { cache = {}, ...rest } = overrides;
  return {
    vendors: fakeLlmSettings({ provider: "openai", model: "gpt-5.4" }).vendors,
    presets: new Map(),
    modelLists: modelListStatesFromCache(cache),
    modelListCache: cache,
    credentialedIds: new Set(["openai"]),
    activeRowId: "openai",
    activeModel: "gpt-5.4",
    ...rest,
  };
}
const OPENAI_ROW = { label: "OpenAI", apiVendorId: "openai", modelListKey: "openai\n\n" };
const offered = (catalog: ApiModelCatalog) => apiModelOptions(catalog, [OPENAI_ROW], { t });

function planView(id: SubscriptionRuntimeId, status?: SubscriptionProviderView["status"]): SubscriptionProviderView {
  const descriptor = subscriptionRuntimeDescriptor(id);
  return {
    descriptor: { ...descriptor, description: "", supportsLogout: descriptor.supportsManagedLogout },
    ...(status === undefined ? {} : { status }),
  };
}
const CONNECTED = { runtime: "ready", connection: "connected" } as const;

describe("apiRowRequiresApiKey", () => {
  it("does not take a preset that is not installed for the keyless generic endpoint", () => {
    const catalog = { vendors: { "openai-compatible": { baseUrl: "http://127.0.0.1:4000/v1" } }, presets: new Map() };
    expect(apiRowRequiresApiKey(catalog, { apiVendorId: "openai-compatible" })).toBe(false);
    expect(apiRowRequiresApiKey(catalog, { apiVendorId: "openai-compatible", presetId: "gone-router" })).toBe(true);
  });
});

describe("offered API models", () => {
  it("leaves out a retired or deprecated model, saved or pinned", () => {
    // o4-mini is deprecated in the bundled catalog; gpt-4o is missing from the provider's complete listing.
    const options = offered(apiCatalog({ activeModel: "o4-mini", cache: listing("openai", ["gpt-5.4", "o4-mini"]) }));
    expect(options.map((option) => option.modelId)).toEqual(["gpt-5.4"]);
    expect(favoriteModelOptions(options, ["gpt-4o", "o4-mini", "gpt-5.4"]).map((option) => option.modelId)).toEqual(["gpt-5.4"]);
  });

  it("does not offer a favorite that only another endpoint of the provider lists", () => {
    const cache = { ...listing("openai", ["gpt-5.4"]), ...listing("openai", ["gpt-4o"], "https://gateway.invalid/v1") };
    const routes = configuredApiRoutes(apiCatalog({ cache }), null);
    expect(routes).toEqual([{ vendorId: "openai", modelListKey: "openai\n\n" }]);
    expect(favoriteModelOptions(offered(apiCatalog({ cache })), ["gpt-4o"])).toEqual([]);
  });
});

describe("models a route lists for other jobs", () => {
  const cache = listing("openai", ["gpt-5.4"]);
  for (const listed of Object.values(cache)) listed.modelEntries = [{ id: "gpt-5.4", outputModalities: ["text"] }, { id: "vectors", outputModalities: ["embeddings"] }];

  it("stay out of the chat list, and join it only where a row asks for them", () => {
    const catalog = apiCatalog({ cache });
    expect(offered(catalog).map((option) => option.modelId)).toEqual(["gpt-5.4"]);
    expect(apiModelOptions(catalog, [OPENAI_ROW], { otherKinds: true, t }).map((option) => [option.modelId, option.kinds]))
      .toEqual([["gpt-5.4", ["chat"]], ["vectors", ["embedding"]]]);
  });

  it("carry the reason where a row cannot save them, beside the row's own choices", () => {
    const options = apiModelOptions(apiCatalog({ cache }), [OPENAI_ROW], { otherKinds: true, t });
    const elsewhere = apiModelOption({ vendor: "groq", model: "own" });
    const choices = rowModelChoices({ options, tabs: [{ id: "api:openai", label: "OpenAI", kind: "API key" }] },
      [apiModelOption({ vendor: "openai", model: "vectors" }), elsewhere], () => "no");
    expect(choices.options.map((option) => [option.modelId, option.blocked])).toEqual([["own", undefined], ["gpt-5.4", "no"], ["vectors", undefined]]);
    expect(choices.options[2]?.kinds).toEqual(["embedding"]);
    expect(choices.tabs.map((tab) => tab.id)).toEqual(["api:openai", "api:groq"]);
  });
});

describe("subscription models", () => {
  it("offers a connected runtime's models with its default first", () => {
    const options = subscriptionModelOptions([
      planView("claude-code", { ...CONNECTED, models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }] }),
      planView("codex", { runtime: "ready", connection: "signed-out" }),
    ], { t });
    expect(options.map((option) => [option.value, option.modelId, option.pin])).toEqual([
      ["claude-code::", t("llmTab.cliDefaultModel"), "subscription:claude-code:"],
      ["claude-code::claude-sonnet-5-5", "Sonnet 5.5", "subscription:claude-code:claude-sonnet-5-5"],
    ]);
  });

  it("offers what settings remember only until the runtime has answered", () => {
    const remembered = rememberedSubscriptionModels(["gpt-5.4", "subscription:codex:plan-mini"], { provider: "codex", model: "plan-large" });
    const values = (view: SubscriptionProviderView) => subscriptionModelOptions([view], { remembered, t }).map((option) => option.value);
    expect(values(planView("codex"))).toEqual(["codex::plan-large", "codex::plan-mini"]);
    expect(values(planView("codex", { ...CONNECTED, models: [{ id: "plan-large", label: "Plan Large" }] }))).toContain("codex::plan-large");
    expect(values(planView("codex", { ...CONNECTED, models: [{ id: "plan-large", label: "Plan Large" }] }))).not.toContain("codex::plan-mini");
    expect(values(planView("codex", { runtime: "ready", connection: "signed-out" }))).toEqual([]);
  });
});

describe("provider tabs", () => {
  it("gives a company's subscription and API key a tab each and keeps an unconnected provider's", () => {
    const catalog = apiCatalog({ credentialedIds: new Set() });
    const tabs = modelProviderTabs(catalog, [OPENAI_ROW], [
      planView("codex", { ...CONNECTED, models: [{ id: "plan-large", label: "Plan Large" }] }),
      planView("claude-code", { runtime: "ready", connection: "signed-out" }),
      planView("kimi-code", { runtime: "not-configured", connection: "signed-out" }),
    ], { t });
    expect(tabs).toEqual([
      expect.objectContaining({ id: "claude-code", problem: "not-connected" }),
      { id: "codex", label: "OpenAI", kind: t("modelPicker.kindSubscription", { plan: "ChatGPT" }) },
      { id: "api:openai", label: "OpenAI", kind: t("modelPicker.kindApiKey"), problem: "not-connected" },
    ]);
  });
});

describe("a provider whose model list failed", () => {
  const FAILED = { "openai\n\n": { status: "error" as const, error: "HTTP 500" } };
  const tabOf = (catalog: ApiModelCatalog) => modelProviderTabs(catalog, [OPENAI_ROW], [], { t })[0];

  it("keeps its built-in chat models and is marked as failed", () => {
    const catalog = apiCatalog({ modelLists: FAILED });
    expect(offered(catalog)).not.toHaveLength(0);
    expect(tabOf(catalog)).toMatchObject({ listFailed: true });
    expect(tabOf(catalog)).not.toHaveProperty("problem");
  });
});

describe("favorites of both kinds in one list", () => {
  const api = offered(apiCatalog());
  const plan = subscriptionModelOptions([planView("codex", { ...CONNECTED, models: [{ id: "plan-large", label: "Plan Large" }, { id: "gpt-5.4", label: "gpt-5.4" }] })], { t });
  const all = [...api, ...plan];
  const find = (value: string) => requiredFixture(all.find((option) => option.value === value));

  it("stores a subscription model apart from an API model of the same name", () => {
    const withApi = toggledModelPins([], find("api:openai::gpt-5.4"), all);
    expect(withApi).toEqual(["gpt-5.4"]);
    const both = toggledModelPins(withApi, find("codex::gpt-5.4"), all);
    expect(both).toEqual(["gpt-5.4", "subscription:codex:gpt-5.4"]);
    expect(favoriteModelOptions(all, both).map((option) => option.value)).toEqual(["api:openai::gpt-5.4", "codex::gpt-5.4"]);
    expect(toggledModelPins(both, find("api:openai::gpt-5.4"), all)).toEqual(["subscription:codex:gpt-5.4"]);
  });

  it("still finds and removes a subscription model that settings pinned by its label", () => {
    expect(favoriteModelOptions(all, ["Plan Large"]).map((option) => option.value)).toEqual(["codex::plan-large"]);
    expect(toggledModelPins(["Plan Large", "gone"], find("codex::plan-large"), all)).toEqual(["gone"]);
  });

  it("does not take a favorite of an API model nothing offers now for a subscription model of the same id", () => {
    const plansOnly = all.filter((option) => option.providerId === "codex");
    const same = find("codex::gpt-5.4");
    expect(favoriteModelOptions(plansOnly, ["gpt-5.4"])).toEqual([]);
    const both = toggledModelPins(["gpt-5.4"], same, plansOnly);
    expect(both).toEqual(["gpt-5.4", "subscription:codex:gpt-5.4"]);
    expect(toggledModelPins(both, same, plansOnly)).toEqual(["gpt-5.4"]);
  });
});
