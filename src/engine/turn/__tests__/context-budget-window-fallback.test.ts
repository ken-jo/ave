// Warn once when compaction uses an unknown-capacity fallback; isolate logger mocks from other suites.
import { readFiles } from "../../../__tests__/support/turn-content.js";
import { MESSAGE } from "../../../__tests__/support/turn-start.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted mocks require hoisted doubles before imports evaluate.
const logged = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
}));

vi.mock("../../../lib/logger.js", () => ({
  createLogger: () => logged,
}));

// A background list read checks the address of the endpoint first.
vi.mock("node:dns", () => ({ promises: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } }));

const requests = vi.hoisted(() => ({ bodies: [] as Record<string, unknown>[] }));

vi.mock("../../llm/provider-factory.js", async (importOriginal) => {
  const { VercelUnifiedProvider } = await import("../../llm/vercel/adapter.js");
  return {
    ...await importOriginal<typeof import("../../llm/provider-factory.js")>(),
    createProvider: (config: { vendor: never; baseUrl?: string; providerMetadata?: never }) => new VercelUnifiedProvider(
      config.vendor, "test-key", config.baseUrl,
      async (_input: unknown, init?: RequestInit) => {
        requests.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("refused", { status: 400 });
      },
      { getRetiredModelId: noRetirementEvidence }, config.providerMetadata,
    ),
  };
});

import { ConversationLoop } from "../../conversation-loop.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { forbidAmbientFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { queryLoop } from "../query-loop.js";
import { contextBudgetForCurrentRuntime, warnUnstatedReasoningOnce } from "../compaction.js";
import { planReasoning } from "../../llm/reasoning-plan.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { FALLBACK_CONTEXT_WINDOW } from "../../../shared/model-host-policy.js";
import { getPreflightThreshold } from "../../../shared/context-budget.js";
import { llmModelListCacheKey } from "../../../shared/llm-model-list.js";
import { resetModelListProbeStateForTesting } from "../../llm/model-list.js";
import anthropicModelsList from "../../llm/__tests__/fixtures/anthropic-models-list.json" with { type: "json" };
import { noRetirementEvidence } from "../../llm/model-wire-gate.js";

function loopOnModel(model: string, contextWindow?: number): ConversationLoop {
  const llm = fakeLlmSettings({ provider: "openai-compatible", model }) as Record<string, unknown>;
  if (contextWindow !== undefined) {
    (llm.vendors as Record<string, Record<string, unknown>>)["openai-compatible"].contextWindow =
      contextWindow;
  }
  return {
    provider: null,
    deps: {
      providerFetch: () => fetch,
      settingsService: {
        get: (key: string) => (key === "llm" ? llm : {}),
      },
    },
  } as unknown as ConversationLoop;
}

beforeEach(() => {
  logged.warn.mockClear();
});

describe("context budget — unknown context window", () => {
  it("warns once per route, naming the model and the setting to declare", () => {
    const loop = loopOnModel("a-model-nothing-knows");

    const budget = contextBudgetForCurrentRuntime(loop);
    contextBudgetForCurrentRuntime(loop);
    contextBudgetForCurrentRuntime(loop);

    expect(budget.contextWindowSource).toBe("fallback");
    expect(budget.preflight).toBe(getPreflightThreshold(FALLBACK_CONTEXT_WINDOW));
    expect(logged.warn).toHaveBeenCalledTimes(1);
    const message = String(logged.warn.mock.calls[0]?.[0]);
    expect(message).toContain("a-model-nothing-knows");
    expect(message).toContain("contextWindow");
  });

  it("says nothing when the route declares its window", () => {
    const budget = contextBudgetForCurrentRuntime(
      loopOnModel("another-model-nothing-knows", 229_376),
    );

    expect(budget.contextWindowSource).toBe("vendor-setting");
    expect(budget.preflight).toBe(getPreflightThreshold(229_376));
    expect(logged.warn).not.toHaveBeenCalled();
  });

  it("warns for a self-hosted model a built-in row used to describe", () => {
    // Self-hosted capacity comes from the endpoint or user, never a guessed name prefix.
    const budget = contextBudgetForCurrentRuntime(loopOnModel("Qwen3.6-35B-A3B-NVFP4"));

    expect(budget.contextWindowSource).toBe("fallback");
    expect(logged.warn).toHaveBeenCalledTimes(1);
  });
});

describe("context budget — a saved Anthropic list without effort levels", () => {
  const key = llmModelListCacheKey("claude");
  const models = ["claude-opus-99", "claude-opus-5-5"];
  /** The user's list was saved a minute ago by a version that kept only the window. */
  function upgraded(model: string, capabilities: unknown) {
    resetModelListProbeStateForTesting();
    const llm = fakeLlmSettings({ provider: "claude", model }) as Record<string, unknown>;
    const cache: Record<string, unknown> = { [key]: {
      vendor: "claude", models, endpoint: "https://api.anthropic.com/v1/models", fetchedAt: new Date(Date.now() - 60_000).toISOString(),
      modelEntries: models.map((id) => ({ id, contextLength: 1_000_000 })),
    } };
    llm.modelListCache = cache;
    const networkFetch = vi.fn(async () => new Response(JSON.stringify({
      has_more: false, data: models.map((id) => ({ ...anthropicModelsList.data[0], id, max_input_tokens: 1_000_000, capabilities })),
    }), { headers: { "content-type": "application/json" } }));
    const loop = { provider: null, deps: { networkFetch, settingsService: {
      get: (name: string) => (name === "llm" ? llm : {}),
      getSecret: () => "fixture-key",
      patch: async (partial: { llm: { modelListCache: Record<string, unknown> } }) => { Object.assign(cache, partial.llm.modelListCache); },
    } } } as unknown as ConversationLoop;
    return { loop, networkFetch, budget: () => contextBudgetForCurrentRuntime(loop) };
  }

  it("reads the list again in the background, once, and uses the levels it states", async () => {
    const { networkFetch, budget } = upgraded("claude-opus-99", anthropicModelsList.data[0]?.capabilities);
    expect(budget().reasoning).toBeUndefined();
    await vi.waitFor(() => expect(budget().reasoning).toMatchObject({ source: "endpoint-report", efforts: ["low", "medium", "high", "xhigh", "max"] }));
    expect(budget().inputModalities).toMatchObject({ input: ["text", "image"] });
    expect(networkFetch).toHaveBeenCalledTimes(1);
  });

  it("asks only once when the provider states nothing", async () => {
    const { networkFetch, budget } = upgraded("claude-opus-99", null);
    budget();
    await vi.waitFor(() => expect(networkFetch).toHaveBeenCalledTimes(1));
    for (let turn = 0; turn < 3; turn++) { budget(); await new Promise((resolve) => setTimeout(resolve, 5)); }
    expect(networkFetch).toHaveBeenCalledTimes(1);
    expect(budget().reasoning).toBeUndefined();
  });

  it("does not ask for a model the catalog knows", async () => {
    const { networkFetch, budget } = upgraded("claude-opus-5-5", null);
    budget();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(networkFetch).not.toHaveBeenCalled();
  });
});

describe("context budget — prompt cap and named catalog entry", () => {
  function loopOn(provider: string, model: string, block: Record<string, unknown> = {}): ConversationLoop {
    const llm = fakeLlmSettings({ provider: provider as never, model }) as Record<string, unknown>;
    Object.assign((llm.vendors as Record<string, Record<string, unknown>>)[provider]!, block);
    return {
      provider: null,
      deps: { settingsService: { get: (key: string) => (key === "llm" ? llm : {}) } },
    } as unknown as ConversationLoop;
  }

  it("bounds the threshold by the model's prompt cap and says so", () => {
    const budget = contextBudgetForCurrentRuntime(loopOn("openai", "gpt-5.2"));
    expect(budget.contextWindowSource).toBe("model-catalog");
    expect(budget.preflight).toBe(217_600);
    expect(budget.usableContext).toBe(272_000);
    expect(budget.thresholdSource).toBe("input-limit");
    expect(budget.inputLimitSource).toBe("model-catalog");
    expect(budget.inputLimit).toBe(272_000);
    expect(budget.catalogEntry).toBe("openai/gpt-5.2");
  });

  it("retains catalog facts when a subscription budget uses the prompt cap", () => {
    const loop = loopOn("openai", "gpt-5.2");
    loop.provider = { subscriptionRuntime: { kind: "subscription", provider: "codex", model: "gpt-5.2" } } as never;
    const budget = contextBudgetForCurrentRuntime(loop);
    expect(budget).toMatchObject({
      preflight: 217_600, thresholdSource: "input-limit", contextWindowSource: "model-catalog",
      inputLimit: 272_000, inputLimitSource: "model-catalog", catalogEntry: "openai/gpt-5.2",
    });
  });

  it("warns once per route when the named catalog entry does not exist", () => {
    const loop = loopOn("openai-compatible", "Qwen3.6-35B-A3B-NVFP4", { catalogModel: "openai/not-a-listed-model" });
    contextBudgetForCurrentRuntime(loop);
    contextBudgetForCurrentRuntime(loop);
    expect(logged.warn).toHaveBeenCalledTimes(1);
    const message = String(logged.warn.mock.calls[0]?.[0]);
    expect(message).toContain("openai/not-a-listed-model");
    expect(message).toContain("catalogModel");
  });

  it("says nothing about a named entry the catalog lists", () => {
    const budget = contextBudgetForCurrentRuntime(loopOn("openai-compatible", "Qwen3.6-35B-A3B-NVFP4", { catalogModel: "openai/gpt-5.2" }));
    expect(budget.contextWindowSource).toBe("model-catalog");
    expect(logged.warn).not.toHaveBeenCalled();
  });
});

describe("reasoning — effort levels nobody states", () => {
  function plan(vendor: "azure-foundry" | "openai" | "claude", model: string, options: { catalogModel?: string; enableThinking?: boolean } = {}) {
    return planReasoning({
      vendor, model, enableThinking: options.enableThinking ?? true, budgetTokens: 10_000,
      ...(options.catalogModel !== undefined ? { catalogModel: options.catalogModel } : {}),
      request: { hasTools: true },
    });
  }

  it("warns once per route when an Azure deployment's levels are unstated", () => {
    // Deployment aliases do not establish reasoning controls without a declared model entry.
    const route = { identity: "azure-foundry/my-gpt54-deployment", vendor: "azure-foundry", model: "my-gpt54-deployment" };
    const unstated = plan("azure-foundry", "my-gpt54-deployment");
    expect(unstated).toMatchObject({ kind: "none", source: "host-fallback" });

    warnUnstatedReasoningOnce(route, unstated);
    warnUnstatedReasoningOnce(route, unstated);

    expect(logged.warn).toHaveBeenCalledTimes(1);
    const message = String(logged.warn.mock.calls[0]?.[0]);
    expect(message).toContain("my-gpt54-deployment");
    expect(message).toContain("llm.vendors.azure-foundry.catalogModel");
  });

  it("says nothing when the levels are stated or thinking is off", () => {
    const route = { identity: "azure-foundry/named-deployment", vendor: "azure-foundry", model: "named-deployment" };
    warnUnstatedReasoningOnce(route, plan("azure-foundry", "named-deployment", { catalogModel: "azure/gpt-5.4" }));
    warnUnstatedReasoningOnce(route, plan("azure-foundry", "named-deployment", { enableThinking: false }));
    warnUnstatedReasoningOnce({ identity: "openai/gpt-5.4", vendor: "openai", model: "gpt-5.4" }, plan("openai", "gpt-5.4"));
    expect(logged.warn).not.toHaveBeenCalled();
  });

  it("warns when only an unlisted model name suggests a reasoning control", () => {
    const route = { identity: "claude/claude-sonnet-4-20250514", vendor: "claude", model: "claude-sonnet-4-20250514" };
    warnUnstatedReasoningOnce(route, plan("claude", route.model));
    expect(logged.warn).toHaveBeenCalledOnce();
    expect(String(logged.warn.mock.calls[0]?.[0])).toContain("llm.vendors.claude.catalogModel");
  });
});

describe("reasoning — a chat round on a model whose levels nobody states", () => {
  async function roundOn(model: string, catalogModel?: string, supportedParameters?: string[]): Promise<Record<string, unknown>> {
    forbidAmbientFetch();
    requests.bodies.length = 0;
    const llm = fakeLlmSettings({ provider: "openai", model });
    llm.vendors.openai.enableThinking = true;
    if (catalogModel !== undefined) llm.vendors.openai.catalogModel = catalogModel;
    if (supportedParameters !== undefined) {
      llm.modelListCache = {
        [llmModelListCacheKey("openai", llm.vendors.openai.baseUrl)]: {
          vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: [model],
          modelEntries: [{ id: model, supportedParameters }], fetchedAt: "2026-10-13T00:00:00.000Z",
        },
      };
    }
    const loop = new ConversationLoop({
      providerFetch: () => fetch,
      settingsService: { get: (key: string) => key === "marketplace" ? { installedProviderPresets: [] } : llm, getSecret: () => "test-key" },
      systemPromptBuilder: { build: () => "system", setToolScope: vi.fn() },
      toolRegistry: new ToolRegistry(),
      memoryManager: { sessions: { saveSession: () => {}, listSessions: () => [] } },
      disableSessionPersistence: true,
    } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
    await loop.whenProviderReady();
    loop.history.append({ role: "user", content: "reply" });
    await queryLoop(loop, "system", loop.resolveToolScope("reply"), undefined, undefined, null, {
      start: MESSAGE, contentNow: () => readFiles({ files: false }), onOtherContent: () => undefined, inputOrigin: "user-keyboard", toolTrustOrigin: "user-keyboard", maxRounds: 1,
    });
    expect(requests.bodies).toHaveLength(1);
    return requests.bodies[0]!;
  }

  const reasoningWarnings = () => logged.warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("reasoning:"));

  it("sends no effort and says so, naming the setting that supplies the levels", async () => {
    const body = await roundOn("gpt-5.1-codex");
    expect(body.reasoning).toBeUndefined();
    expect(reasoningWarnings()).toHaveLength(1);
    expect(reasoningWarnings()[0]).toContain("llm.vendors.openai.catalogModel");
  });

  it("sends the effort and says nothing when the endpoint's report names the parameter", async () => {
    const body = await roundOn("gpt-5.1-codex", undefined, ["tools", "reasoning"]);
    expect(body.reasoning).toMatchObject({ effort: "medium" });
    expect(reasoningWarnings()).toHaveLength(0);
  });

  it("says nothing once the route names the entry it serves", async () => {
    const body = await roundOn("gpt-5.1-codex-named", "openai/gpt-5.3-codex");
    expect(body.reasoning).toMatchObject({ effort: "medium" });
    expect(reasoningWarnings()).toHaveLength(0);
  });
});
