import { strict as assert } from "node:assert";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { ToolRegistry } from "../../tools/registry.js";
import { conversationRouteWithModel } from "../conversation-route.js";
import { ConversationLoop } from "../conversation-loop.js";
import { createProvider } from "../llm/provider-factory.js";
import type { GenericMessage, LLMProvider, ProviderConfig, StreamTurnParams } from "../llm/types.js";
import { getLlmVendorSettings, type LLMVendor, type LLMVendorSettings } from "../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import type { SubscriptionChatRuntimeSelection, SubscriptionRuntimeId } from "../../shared/subscription-runtime.js";
import { readSecretsThrough } from "../../__tests__/support/settings-secrets.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";
import { SUMMARY_TEMPLATE_HEADERS_V1 } from "../structured-compact.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { contextBudgetForCurrentRuntime } from "../turn/compaction.js";
import { applyTranscriptFrame } from "../../lib/chat-stream-state.js";
import { serializeHistoryMessage } from "../../shared/chat-history.js";
import { historyToEntries } from "../../ui/renderer/utils/history.js";
import type { TurnCallbacks } from "../turn/types.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

vi.mock("../llm/provider-factory.js", async (original) => ({
  ...await original<typeof import("../llm/provider-factory.js")>(),
  createProvider: vi.fn(),
}));

function makeLoop(selected = false) {
  const llm = structuredClone(DEFAULT_SETTINGS.llm);
  llm.provider = "openai";
  llm.vendors.openai = { ...getLlmVendorSettings(llm.vendors, "openai"), model: "chat-model", baseUrl: "https://chat.example.test/v1" };
  llm.vendors.claude = { ...getLlmVendorSettings(llm.vendors, "claude"), model: "summary-model", baseUrl: "https://summary.example.test/v1" };
  const summaryRoute = systemSubagentRouteIdentity(llm, "claude");
  assert(summaryRoute);
  llm.compactionModelSelection = selected ? { vendor: "claude", model: "summary-model", route: summaryRoute } : null;
  const requests: Array<{ vendor: string; params: StreamTurnParams }> = [];
  const providerFor = (vendor: string, subscriptionRuntime?: LLMProvider["subscriptionRuntime"]): LLMProvider => ({
    vendor: vendor as LLMProvider["vendor"],
    ...(subscriptionRuntime ? { subscriptionRuntime } : {}),
    async *streamTurn(params) {
      requests.push({ vendor, params });
      yield { type: "text_delta", text: "summary" };
      yield { type: "message_complete", stopReason: "end_turn" };
    },
  });
  vi.mocked(createProvider).mockImplementation((config: ProviderConfig) => providerFor(config.vendor));
  const subscriptionProviderFactory = vi.fn((selection: SubscriptionChatRuntimeSelection) => providerFor("openai", selection));
  const sessions = {
    saveSession: vi.fn(), listSessions: vi.fn(() => []), readSessionMetadataStrict: vi.fn(() => storedMetadata(null)), updateSessionMetadata: vi.fn(async () => undefined),
  };
  const loop = new ConversationLoop({
    settingsService: { get: (key: string) => key === "llm" ? llm : DEFAULT_SETTINGS.marketplace, getSecret: vi.fn(() => "route-secret"), getSecrets(keys: readonly string[]) { return readSecretsThrough(this, keys); }, },
    systemPromptBuilder: { build: () => "system" },
    toolRegistry: new ToolRegistry(),
    memoryManager: { sessions },
    networkFetch: fetch,
    providerFetch: () => fetch,
    subscriptionProviderFactory,
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  return { loop, llm, requests, sessions, subscriptionProviderFactory };
}

beforeEach(() => vi.clearAllMocks());

describe("hidden compaction instance routing", () => {
  it.each(["codex", "chatgpt-plan", "claude-code", "kimi-code", "grok-build"] satisfies SubscriptionRuntimeId[])(
    "uses the selected separate route with a %s main runtime", async (provider) => {
      const { loop, llm, requests, sessions, subscriptionProviderFactory } = makeLoop(true);
      llm.activeChatRuntime = { kind: "subscription", provider };
      await loop.refreshProvider();
      expect(loop.provider?.subscriptionRuntime).toEqual(llm.activeChatRuntime);
      const mainProvider = loop.provider;
      const subscriptionCalls = subscriptionProviderFactory.mock.calls.length;
      sessions.saveSession.mockClear();
      await expect(loop.generateCompactionText("history", "recap", undefined, 1_200)).resolves.toBe("summary");
      expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({
        vendor: "claude", model: "summary-model", apiKey: "route-secret", baseUrl: "https://summary.example.test/v1",
      }));
      expect(requests).toEqual([{ vendor: "claude", params: expect.objectContaining({ model: "summary-model", tools: [], systemPrompt: "recap", outputTokenLimit: 1_200 + 8_192, requestedOutputTokenLimit: 1_200 }) }]);
      expect(loop.provider).toBe(mainProvider);
      expect(subscriptionProviderFactory).toHaveBeenCalledTimes(subscriptionCalls);
      expect(sessions.saveSession).not.toHaveBeenCalled();
      expect(sessions.listSessions()).toEqual([]);
      expect(loop.history.getMessages()).toEqual([]);
    },
  );

  it("follows the current session model through a fresh instance when unset", async () => {
    const { loop, requests } = makeLoop();
    const route = conversationRouteWithModel(loop, "session-model");
    assert(route);
    await loop.setConversationRoute(route);
    const mainProvider = loop.provider;
    const builds = vi.mocked(createProvider).mock.calls.length;
    await loop.generateCompactionText("history");
    expect(requests[0]?.params.model).toBe("session-model");
    expect(createProvider).toHaveBeenCalledTimes(builds + 1);
    expect(loop.provider).toBe(mainProvider);
  });

  it.each(["chatgpt-plan", "claude-code"] as const)("follows %s when unset", async (provider) => {
    const { loop, llm, requests, subscriptionProviderFactory } = makeLoop();
    llm.activeChatRuntime = { kind: "subscription", provider, model: "chat-native-model" };
    await loop.refreshProvider();
    expect(loop.provider?.subscriptionRuntime).toEqual(llm.activeChatRuntime);
    await loop.generateCompactionText("history");
    expect(subscriptionProviderFactory).toHaveBeenLastCalledWith(llm.activeChatRuntime);
    expect(requests[0]?.params.model).toBe("chat-native-model");
  });

  it("fails clearly when the selected provider disconnects", async () => {
    const { loop } = makeLoop(true);
    vi.spyOn(loop.deps.settingsService, "getSecret").mockResolvedValue(null);
    await expect(loop.generateCompactionText("history")).rejects.toThrow("System subagent model is unavailable: claude/summary-model");
  });

  it("fails clearly when the selected model disappears", async () => {
    const { loop, llm, requests } = makeLoop(true);
    assert(llm.compactionModelSelection);
    llm.compactionModelSelection = { ...llm.compactionModelSelection, model: "missing-summary-model" };
    await expect(loop.generateCompactionText("history")).rejects.toThrow("System subagent model is unavailable: claude/missing-summary-model");
    expect(requests).toEqual([]);
  });

  it("keeps ordinary generations on the main route", async () => {
    const { loop, requests, llm } = makeLoop(true);
    await loop.generateCompactionText("history");
    await loop.generateText("normal");
    expect(requests.map(({ vendor, params }) => [vendor, params.model])).toEqual([["claude", "summary-model"], ["openai", "chat-model"]]);
    expect(llm.vendors.openai?.model).toBe("chat-model");
  });
});

describe("turn-start compaction after a model switch", () => {
  const pending = "pending question for the new provider";
  const guidance = "post-switch attached context";
  type OldRoute = "openai" | "openai-compatible" | "ollama" | "vertex-ai" | "preset";
  const longHistory = (turns = 70) => Array.from({ length: turns }, (_, i) => [
    { role: "user" as const, content: `history request ${i} ${"x".repeat(8800)}` },
    { role: "assistant" as const, content: `history answer ${i}` },
  ]).flat();
  let dir: string;

  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    vi.stubEnv("GCLOUD_PROJECT", "");
    dir = mkdtempSync(join(tmpdir(), "ave-model-switch-"));
    vi.stubEnv("AVE_HOME", dir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(dir);
  });

  async function session({ oldWindow = 1_000_000, turns = 70, selected = false, old = "openai" as OldRoute, stopLastAnswer = false } = {}) {
    const llm = structuredClone(DEFAULT_SETTINGS.llm);
    const presets = ["old", "new"].map((name) => ({
      providerId: `${name}-gateway`, label: name, baseUrl: `https://${name}-gateway.example.test/v1`,
      defaultModel: "default", modelOptions: ["default"], requiresApiKey: true,
    }));
    const configure = (vendor: LLMVendor, block: Partial<LLMVendorSettings>) => {
      llm.vendors[vendor] = { ...getLlmVendorSettings(llm.vendors, vendor), ...block };
    };
    const oldVendor = old === "preset" ? "openai-compatible" : old;
    const newVendor = old === "openai-compatible" ? "openai" : "openai-compatible";
    llm.provider = oldVendor;
    configure(oldVendor, {
      model: "old-large", contextWindow: oldWindow,
      ...(old === "openai-compatible" ? { baseUrl: "https://old.example.test/v1" } : {}),
      ...(old === "vertex-ai" ? { vertexProject: "old-project" } : {}),
      ...(old === "preset" ? { presetModels: { "old-gateway": "default", "new-gateway": "default" } } : {}),
    });
    if (old === "preset") llm.marketplaceProviderPresetId = "old-gateway";
    llm.vendors.claude = { ...getLlmVendorSettings(llm.vendors, "claude"), model: "summary-model", contextWindow: 1_000_000 };
    const route = systemSubagentRouteIdentity(llm, "claude");
    assert(route);
    llm.compactionModelSelection = selected ? { vendor: "claude", model: "summary-model", route } : null;
    const chat = { autoCompact: false, progressNudgeRounds: 0 };
    const secrets = vi.fn((key: string): string | null => key);
    const requests: Array<{ config: ProviderConfig; request: StreamTurnParams }> = [];
    let previousReply: "failed" | "unparsable" | undefined;
    let onHeld: (() => void) | undefined;
    const recap = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nRecorded`).join("\n\n");
    const providerFor = (config: ProviderConfig, subscriptionRuntime?: LLMProvider["subscriptionRuntime"]): LLMProvider => ({
      vendor: config.vendor,
      ...(subscriptionRuntime ? { subscriptionRuntime } : {}),
      async *streamTurn(request) {
        requests.push({ config, request });
        const summary = request.functionId === MODEL_CALL_FUNCTION_IDS.compaction;
        if (onHeld) {
          onHeld();
          yield { type: "text_delta", text: "partial" };
          await new Promise((_, reject) => request.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        }
        const failure = summary && config.vendor === "openai" ? previousReply : undefined;
        if (failure === "failed") throw new Error("Provider unavailable");
        yield { type: "text_delta", text: failure === "unparsable" ? "Incomplete recap" : summary ? recap : "Done." };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    });
    vi.mocked(createProvider).mockImplementation((config) => providerFor(config));
    const loop = new ConversationLoop(makeConversationLoopDeps({
      subscriptionProviderFactory: (selection) => providerFor({ vendor: "openai", apiKey: "", model: selection.model ?? "", getRetiredModelId: () => undefined }, selection),
      settingsService: {
        get: (key: string) => key === "llm" ? structuredClone(llm) : key === "chat" ? chat
          : { ...DEFAULT_SETTINGS.marketplace, installedProviderPresets: structuredClone(presets) },
        getSecret: secrets,
        getSecrets: (keys: readonly string[]) => readSecretsThrough({ getSecret: secrets }, keys),
      } as unknown as ConstructorParameters<typeof ConversationLoop>[0]["settingsService"],
      memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    }));
    /** Start work, interrupt it while its first request is being answered, and wait for it to end. */
    const stopDuringRequest = async (start: (signal: AbortSignal) => Promise<unknown>, stop?: () => Promise<unknown>) => {
      const controller = new AbortController();
      const held = new Promise<void>((resolve) => { onHeld = resolve; });
      const run = start(controller.signal);
      await held;
      onHeld = undefined;
      if (stop) await stop();
      else controller.abort();
      await run;
    };
    loop.history.restore(longHistory(turns));
    await loop.refreshProvider();
    await loop.runTurn("Last question on the old provider.", undefined, undefined, userKeyboardTurn());
    expect(requests.at(-1)?.config.vendor).toBe(oldVendor);
    if (stopLastAnswer) {
      await stopDuringRequest((signal) => loop.runTurn("One more on the old provider.", undefined, signal, userKeyboardTurn()));
    }
    requests.length = 0;
    vi.mocked(createProvider).mockClear();
    llm.provider = newVendor;
    configure(newVendor, {
      model: "chat-small", contextWindow: 128_000,
      ...(newVendor === "openai-compatible" ? { baseUrl: "https://chat.example.test/v1" } : {}),
    });
    if (old === "preset") llm.marketplaceProviderPresetId = "new-gateway";
    await loop.refreshProvider();
    chat.autoCompact = true;
    const runNewTurn = (callbacks?: TurnCallbacks, signal?: AbortSignal) => loop.runTurn(
      pending, callbacks, signal, { ...userKeyboardTurn(), initialGuidance: guidance },
    );
    const summaries = () => requests.filter(({ request }) => request.functionId === MODEL_CALL_FUNCTION_IDS.compaction);
    return { loop, llm, presets, configure, stopDuringRequest, chat, requests, secrets, runNewTurn, summaries, setPreviousReply: (reply: typeof previousReply) => { previousReply = reply; } };
  }

  it("sends one complete recap to the last serving route, skipping a model that never ran", async () => {
    const made = await session();
    const unused = conversationRouteWithModel(made.loop, "unused-model");
    assert(unused);
    await made.loop.setConversationRoute(unused);
    await made.loop.setConversationRoute(undefined);
    await made.runNewTurn();

    const [summary] = made.summaries();
    expect(made.summaries()).toHaveLength(1);
    expect(summary?.config).toMatchObject({ vendor: "openai", model: "old-large", apiKey: "llm.apiKey.openai" });
    expect(summary?.request.model).toBe("old-large");
    const serialized = JSON.stringify(summary?.request);
    expect(serialized).toContain("history request 0");
    expect(serialized).not.toContain(pending);
    expect(serialized).not.toContain(guidance);
    expect(made.loop.history.getMessages().find((row) => row.meta?.checkpointMeta)?.meta?.checkpointMeta?.summaryCounts?.dropped).toBe(0);
    expect(made.requests.at(-1)?.config.vendor).toBe("openai-compatible");
  });

  it("keeps the ordinary route after the smaller model has run a turn", async () => {
    const made = await session();
    made.chat.autoCompact = false;
    await made.runNewTurn();
    made.chat.autoCompact = true;
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai-compatible"]);
  });

  it.each([
    { oldWindow: 128_000, turns: 70, expected: ["openai-compatible"] },
    { oldWindow: 1_000_000, turns: 8, expected: [] },
  ])("keeps normal compaction for a $oldWindow-token old window and $turns history turns", async ({ oldWindow, turns, expected }) => {
    const made = await session({ oldWindow, turns });
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(expected);
  });

  it("gives the configured larger summary model priority and fits the resulting chat request", async () => {
    const made = await session({ selected: true });
    await made.runNewTurn();
    const [summary] = made.summaries();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["claude"]);
    expect(JSON.stringify(summary?.request.messages)).toContain("history request 0");
    const final = made.requests.at(-1)?.request;
    assert(final);
    expect(made.loop.projectProviderRequestInput({
      systemPrompt: final.systemPrompt, messages: final.messages, toolSchemas: final.tools ?? [],
    }).totalTokens).toBeLessThan(contextBudgetForCurrentRuntime(made.loop).preflight);
  });

  it("uses the previous budget for manual Compact after a switch", async () => {
    const made = await session();
    await expect(made.loop.manualCompact()).resolves.toMatchObject({ compacted: true });
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai"]);
  });

  it("uses the larger budget when two presets share a model ID", async () => {
    const made = await session({ old: "preset" });
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => [config.baseUrl, config.model, config.apiKey])).toEqual([
      ["https://old-gateway.example.test/v1", "default", marketplaceProviderPresetSecretKey("old-gateway")],
    ]);
  });

  it("keeps the ordinary route when an update moved the previous preset to another address", async () => {
    const made = await session({ old: "preset" });
    assert(made.presets[0]);
    made.presets[0].baseUrl = "https://moved-gateway.example.test/v1";
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.baseUrl)).toEqual(["https://new-gateway.example.test/v1"]);
  });

  it.each([
    { old: "openai-compatible", cleared: { baseUrl: undefined } },
    // The address in use is the vendor's default, which clearing removes as well.
    { old: "ollama", cleared: { baseUrl: undefined } },
    { old: "vertex-ai", cleared: { vertexProject: undefined } },
  ] as const)("uses the previous $old route only while its destination is configured", async ({ old, cleared }) => {
    const kept = await session({ old });
    await kept.runNewTurn();
    expect(kept.summaries().map(({ config }) => config.vendor)).toEqual([old]);

    const made = await session({ old });
    made.configure(old, cleared);
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual([made.llm.provider]);
    expect(vi.mocked(createProvider).mock.calls.map(([config]) => config.vendor)).not.toContain(old);
  });

  it.each(["before the turn", "while the key is read"])("never sends history or the new key to an address replaced %s", async (when) => {
    const made = await session({ old: "openai-compatible" });
    let key = "old-server-key";
    const replaceServer = () => {
      made.configure("openai-compatible", { model: "chat-small", contextWindow: 128_000, baseUrl: "https://chat.example.test/v1" });
      key = "new-server-key";
    };
    if (when === "before the turn") {
      replaceServer();
      made.llm.provider = "openai-compatible";
      await made.loop.refreshProvider();
    }
    made.secrets.mockImplementation((name) => {
      if (name !== "llm.apiKey.openai-compatible") return name;
      if (when === "while the key is read") replaceServer();
      return key;
    });
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual([made.llm.provider]);
    expect(vi.mocked(createProvider).mock.calls.map(([config]) => config.baseUrl)).not.toContain("https://old.example.test/v1");
  });

  it("uses the previous model again after its summary was stopped", async () => {
    const made = await session();
    await made.stopDuringRequest((signal) => made.runNewTurn(undefined, signal));
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai", "openai"]);
    expect(made.loop.history.getMessages().find((row) => row.meta?.checkpointMeta)?.meta?.checkpointMeta?.summaryCounts?.dropped).toBe(0);
  });

  it("uses the previous model when its last answer was stopped before the switch", async () => {
    const made = await session({ stopLastAnswer: true });
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai"]);
  });

  it("uses the previous Codex model when switching to a smaller one stopped its answer", async () => {
    const made = await session();
    made.chat.autoCompact = false;
    made.llm.activeChatRuntime = { kind: "subscription", provider: "codex", model: "gpt-5.4" };
    await made.loop.refreshProvider();
    await made.stopDuringRequest((signal) => made.runNewTurn(undefined, signal), async () => {
      made.loop.abortCurrentTurn();
      made.llm.activeChatRuntime = { kind: "subscription", provider: "codex", model: "gpt-5.3-codex-spark" };
      await made.loop.refreshProvider();
    });
    made.chat.autoCompact = true;
    await made.runNewTurn();
    expect(made.summaries().map(({ request }) => request.model)).toEqual(["gpt-5.4"]);
  });

  it("keeps the ordinary route after the first turn on the smaller model was stopped", async () => {
    const made = await session();
    made.chat.autoCompact = false;
    await made.stopDuringRequest((signal) => made.runNewTurn(undefined, signal));
    made.chat.autoCompact = true;
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai-compatible"]);
  });

  it.each(["automatic", "manual"])("does not carry the previous model into a new chat opened during %s compaction", async (trigger) => {
    const made = await session();
    vi.spyOn(made.loop.deps.memoryManager.sessions, "saveSession").mockResolvedValue(undefined);
    if (trigger === "manual") {
      await made.stopDuringRequest(() => made.loop.manualCompact(), () => made.loop.newConversation());
    } else {
      await made.stopDuringRequest((signal) => made.runNewTurn(undefined, signal));
      await made.loop.newConversation();
    }
    made.loop.history.restore(longHistory());
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai", "openai-compatible"]);
  });

  it.each(["disconnected", "failed", "unparsable"] as const)("uses the active route once when the previous route is %s", async (reason) => {
    const made = await session();
    if (reason === "disconnected") made.secrets.mockImplementation((key) => key === "llm.apiKey.openai" ? null : key);
    else made.setPreviousReply(reason);
    await made.runNewTurn();
    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(
      reason === "disconnected" ? ["openai-compatible"] : ["openai", "openai-compatible"],
    );
  });

  it("leaves the oldest messages out in one call and restores the live counts", async () => {
    const made = await session({ oldWindow: 150_000, turns: 500 });
    const onCompactOccurred = vi.fn<NonNullable<TurnCallbacks["onCompactOccurred"]>>();
    await made.runNewTurn({ onCompactOccurred });

    expect(made.summaries().map(({ config }) => config.vendor)).toEqual(["openai"]);
    expect(JSON.stringify(made.summaries()[0]?.request.messages)).not.toContain("history request 0 ");
    const notice = onCompactOccurred.mock.calls[0]?.[0];
    assert(notice);
    const live = applyTranscriptFrame([], { type: "compact_notice", ...notice }).find((entry) => entry.kind === "checkpoint");
    const saved = made.loop.deps.memoryManager.sessions.loadSession(made.loop.sessionId) as GenericMessage[] | null;
    assert(saved);
    const reopened = historyToEntries(saved.map(serializeHistoryMessage)).find((entry) => entry.kind === "checkpoint");
    expect(live?.summaryCounts?.dropped).toBeGreaterThan(0);
    expect(live?.summaryCounts).toEqual(reopened?.summaryCounts);
    expect(live?.removedMessages).toBe(reopened?.removedMessages);
  });
});
