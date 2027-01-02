import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfigurationFile } from "../../shared/ave-home-configuration-access.js";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { readSecretsThrough } from "../../__tests__/support/settings-secrets.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { SettingsService, type LLMSettings } from "../../data/settings-store.js";
import { t } from "../../i18n/index.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import type { ChatRouteRef } from "../../shared/chat-route.js";
import { llmModelListCacheKey } from "../../shared/llm-model-list.js";
import { getLlmVendorSettings, type LLMVendor, type LLMVendorSettings } from "../../shared/llm-vendor-defaults.js";
import type { SubscriptionChatRuntimeSelection } from "../../shared/subscription-runtime.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import { observeQueueReadiness } from "../../ipc/handlers/conversation-input.js";
import { conversationLlmSettings } from "../conversation-route.js";
import { createProvider } from "../llm/provider-factory.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { genericToModelMessages } from "../llm/vercel/adapter.js";
import { SUMMARY_TEMPLATE_HEADERS_V1 } from "../structured-compact.js";
import { PARENT_ALL_TOOL_SCOPE, SubAgentRunner } from "../subagent-runner.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { contextBudgetForCurrentRuntime } from "../turn/compaction.js";
import type { TurnCallbacks } from "../turn/types.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";
import { settingsFilePath } from "../../data/settings-file-path.js";

vi.mock("../llm/provider-factory.js", async (original) => ({
  ...await original<typeof import("../llm/provider-factory.js")>(),
  createProvider: vi.fn(),
}));

interface SentRequest {
  /** The API vendor, or `plan:<id>` for a subscription. */
  to: string;
  apiKey?: string;
  baseUrl?: string;
  params: StreamTurnParams;
}

const EASY = "claude-sonnet-4-5";
const HARD = "gpt-5.4";
const PLAN: SubscriptionChatRuntimeSelection = { kind: "subscription", provider: "claude-code", model: "claude-opus-4-5" };
const RECAP = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nRecorded`).join("\n\n");
const USED_TOOL: StreamEvent[] = [
  { type: "text_delta", text: "Reading." },
  { type: "tool_call", id: "call-1", name: "read_item", input: { id: "one" } },
  {
    type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 4 },
    thinkingBlocks: [{ thinking: "private reasoning", signature: "signed-by-the-first-provider" }],
  },
];

let dir: string;

beforeEach(() => {
  vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
  vi.stubEnv("GCLOUD_PROJECT", "");
  dir = mkdtempSync(join(tmpdir(), "ave-conversation-route-"));
  vi.stubEnv("AVE_HOME", dir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTmpDir(dir);
});

/** Settings on the easy provider, a second API provider and a plan connected beside it, and a real session store. */
function host() {
  const llm: LLMSettings = structuredClone(DEFAULT_SETTINGS.llm);
  const configure = (vendor: LLMVendor, block: Partial<LLMVendorSettings>) => {
    llm.vendors[vendor] = { ...getLlmVendorSettings(llm.vendors, vendor), ...block };
  };
  llm.provider = "claude";
  llm.compactionModelSelection = null;
  configure("claude", { model: EASY });
  configure("openai", { model: "another-model" });
  const chat = { autoCompact: false, progressNudgeRounds: 0 };
  const secrets = new Map<string, string>([["llm.apiKey.claude", "claude-key"], ["llm.apiKey.openai", "openai-key"]]);
  const requests: SentRequest[] = [];
  const script: StreamEvent[][] = [];
  const answer = async function* (sent: SentRequest): AsyncIterable<StreamEvent> {
    requests.push(sent);
    if (sent.params.functionId === MODEL_CALL_FUNCTION_IDS.compaction) {
      yield { type: "text_delta", text: RECAP };
      yield { type: "message_complete", stopReason: "end_turn" };
      return;
    }
    yield* script.shift() ?? [
      { type: "text_delta", text: "Done." },
      { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } },
    ];
  };
  vi.mocked(createProvider).mockReset().mockImplementation(({ vendor, apiKey, baseUrl }) => ({
    vendor, streamTurn: (params) => answer({ to: vendor, apiKey, baseUrl, params }),
  }));
  const plan = vi.fn((selection: SubscriptionChatRuntimeSelection, _fallback?: SubscriptionChatRuntimeSelection): LLMProvider => ({
    vendor: "openai", subscriptionRuntime: selection, streamTurn: (params) => answer({ to: `plan:${selection.provider}`, params }),
  }));
  const duringTool: { run?: () => Promise<void> } = {};
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "read_item", description: "Read an item", source: "builtin", category: "read",
    jsonSchema: { type: "object", properties: { id: { type: "string" } } },
    execute: async () => {
      await duringTool.run?.();
      return { output: "item text", isError: false };
    },
  }));
  const settingsService = {
    get: (key: string) => key === "llm" ? structuredClone(llm) : key === "chat" ? chat
      : key === "features" ? { suggestedRepliesEnabled: false } : structuredClone(DEFAULT_SETTINGS.marketplace),
    getSecret: (key: string) => secrets.get(key) ?? null,
    getSecrets: (keys: readonly string[]) => readSecretsThrough({ getSecret: (key) => secrets.get(key) ?? null }, keys),
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]["settingsService"];
  const deps = () => makeConversationLoopDeps({
    settingsService, toolRegistry, subscriptionProviderFactory: plan,
    memoryManager: new MemoryManager({ aveDir: dir }),
    memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
  });
  const openLoop = async () => {
    const loop = new ConversationLoop(deps());
    await loop.whenProviderReady();
    return loop;
  };
  const api = (vendor: LLMVendor, model: string): ChatRouteRef => {
    const route = systemSubagentRouteIdentity(llm, vendor);
    assert(route);
    return { kind: "api", vendor, model, route };
  };
  const last = (): SentRequest => {
    const request = requests.at(-1);
    assert(request);
    return request;
  };
  return { llm, configure, chat, secrets, requests, script, plan, duringTool, deps, openLoop, api, last };
}

const send = (loop: ConversationLoop, text: string, callbacks?: TurnCallbacks) =>
  loop.runTurn(text, callbacks, undefined, userKeyboardTurn());

/** The reasoning parts the transport would put on the wire for these rows. */
const wireReasoning = (params: StreamTurnParams, vendor: LLMVendor) =>
  JSON.stringify(genericToModelMessages(params.messages, vendor)).match(/"type":"reasoning"/g)?.length ?? 0;

describe("a model route per conversation", () => {
  it("moves a conversation with tool calls from one provider to another at the next turn", async () => {
    const { llm, script, api, last, requests, openLoop } = host();
    const saved = structuredClone(llm);
    const loop = await openLoop();
    script.push(USED_TOOL);
    await send(loop, "Look at item one.");
    expect(requests.map(({ to, params }) => [to, params.model])).toEqual([["claude", EASY], ["claude", EASY]]);
    expect(wireReasoning(last().params, "claude")).toBe(1);

    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "Now the hard part.");

    expect(last()).toMatchObject({ to: "openai", apiKey: "openai-key", params: { model: HARD } });
    const rows = last().params.messages;
    expect(rows.filter(({ role }) => role !== "user").map(({ role }) => role)).toEqual(["assistant", "tool_result", "assistant"]);
    expect(JSON.stringify(rows)).toContain("item text");
    expect(wireReasoning(last().params, "openai")).toBe(0);
    expect(JSON.stringify(genericToModelMessages(rows, "openai"))).not.toContain("private reasoning");
    // The conversation's choice never reaches Settings.
    expect(llm).toEqual(saved);
  });

  it("moves from an API provider to a plan and back", async () => {
    const { script, api, last, plan, openLoop } = host();
    const loop = await openLoop();
    script.push(USED_TOOL);
    await send(loop, "Look at item one.");

    await loop.setConversationRoute(PLAN);
    await send(loop, "Continue on the plan.");
    expect(last().to).toBe("plan:claude-code");
    expect(last().params.model).toBe(PLAN.model);
    expect(JSON.stringify(last().params.messages)).toContain("item text");
    // One selection, no second one a plan could quietly fall back to.
    expect(plan.mock.lastCall).toEqual([PLAN]);

    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "And back to a key.");
    expect(last()).toMatchObject({ to: "openai", apiKey: "openai-key", params: { model: HARD } });
    expect(JSON.stringify(last().params.messages)).toContain("Continue on the plan.");
  });

  it("runs on an API route while Settings hold a plan", async () => {
    const { llm, api, last, openLoop } = host();
    llm.activeChatRuntime = PLAN;
    const loop = await openLoop();
    await send(loop, "First, on the plan.");
    expect(last().to).toBe("plan:claude-code");
    await loop.setConversationRoute(api("openai", HARD));
    await expect(send(loop, "Then on a key.")).resolves.toMatchObject({ text: "Done.", stopReason: "end_turn" });
    expect(last().to).toBe("openai");
  });

  it("thinks as the route's provider is set, not as the one in Settings", async () => {
    const { configure, api, last, openLoop } = host();
    configure("claude", { enableThinking: true, thinkingBudgetTokens: 4_000 });
    configure("openai", { enableThinking: false });
    const loop = await openLoop();
    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "Without thinking.");
    expect(last().params.enableThinking).toBe(false);
    configure("openai", { enableThinking: true, thinkingBudgetTokens: 8_000 });
    await send(loop, "And with it.");
    expect(last().params).toMatchObject({ enableThinking: true, thinkingBudgetTokens: 8_000 });
  });

  it("lets a running turn finish where it started", async () => {
    const { script, duringTool, requests, openLoop } = host();
    const loop = await openLoop();
    script.push(USED_TOOL);
    duringTool.run = () => loop.setConversationRoute(PLAN);
    await expect(send(loop, "Look at item one.")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(requests.map(({ to }) => to)).toEqual(["claude", "claude"]);
    await send(loop, "Next.");
    expect(requests.at(-1)?.to).toBe("plan:claude-code");
  });

  it("keeps the route with the session across a restart, and a session without one on Settings", async () => {
    const { api, last, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "No route here.");
    const plain = loop.getSessionId();
    await loop.newConversation();
    const pinned = loop.getSessionId();
    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "Pinned.");

    const reopened = await openLoop();
    await expect(reopened.loadSession(pinned)).resolves.toBe(true);
    await send(reopened, "Still there?");
    expect(last()).toMatchObject({ to: "openai", params: { model: HARD } });

    await expect(reopened.loadSession(plain)).resolves.toBe(true);
    await send(reopened, "And here?");
    expect(last()).toMatchObject({ to: "claude", params: { model: EASY } });

    await reopened.loadSession(pinned);
    await reopened.newConversation();
    expect(reopened.conversationRoute).toBeUndefined();
    await send(reopened, "Fresh.");
    expect(last().to).toBe("claude");
  });

  it("keeps a `/model` choice with the session, on the provider it was made for", async () => {
    const { llm, configure, last, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Hello.");
    await send(loop, "/model claude-opus-4-5");
    configure("openai", { model: HARD });
    llm.provider = "openai";
    const reopened = await openLoop();
    await reopened.loadSession(loop.getSessionId());
    await send(reopened, "Still on the chosen model?");
    expect(last()).toMatchObject({ to: "claude", params: { model: "claude-opus-4-5" } });
  });

  it("stores no secret and ignores a stored route it cannot read", async () => {
    const { api, last, openLoop, deps } = host();
    const loop = await openLoop();
    await send(loop, "Pinned.");
    await loop.setConversationRoute(api("openai", HARD));
    const files = readdirSync(join(dir, "sessions")).filter((name) => name.endsWith(".meta.json"));
    expect(readFileSync(join(dir, "sessions", files[0] ?? ""), "utf8")).not.toContain("openai-key");

    const { sessions } = deps().memoryManager;
    const id = loop.getSessionId();
    await sessions.saveSessionMetadata(id, { ...metadataIfReadable(sessions.readSessionMetadataStrict(id)), chatRoute: { kind: "api", vendor: "openai" } as never });
    const reopened = await openLoop();
    await reopened.loadSession(id);
    await send(reopened, "Again.");
    expect(last().to).toBe("claude");
  });

  it("reads the same limits and address as Settings when both name the same model", async () => {
    const { llm, configure, api, openLoop } = host();
    configure("openai", { model: HARD, contextWindow: 200_000 });
    llm.provider = "openai";
    const loop = await openLoop();
    const settingsBudget = contextBudgetForCurrentRuntime(loop);
    const settingsBuild = vi.mocked(createProvider).mock.lastCall?.[0];
    await loop.setConversationRoute(api("openai", HARD));
    expect(contextBudgetForCurrentRuntime(loop)).toEqual(settingsBudget);
    expect(JSON.stringify(vi.mocked(createProvider).mock.lastCall?.[0])).toBe(JSON.stringify(settingsBuild));
    expect(conversationLlmSettings(loop).vendors.openai).toEqual(llm.vendors.openai);
  });

  it("records usage and price for the model that answered", async () => {
    const { api, openLoop } = host();
    const loop = await openLoop();
    const onTurnSummary = vi.fn<NonNullable<TurnCallbacks["onTurnSummary"]>>();
    await send(loop, "Easy.", { onTurnSummary });
    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "Hard.", { onTurnSummary });
    await loop.setConversationRoute(PLAN);
    await send(loop, "On the plan.", { onTurnSummary });
    const [easy, hard, planned] = onTurnSummary.mock.calls.map(([summary]) => summary);
    expect(easy).toMatchObject({ vendorProvider: "claude", vendorModel: EASY });
    expect(hard).toMatchObject({ vendorProvider: "openai", vendorModel: HARD });
    const price = (summary: typeof easy) => summary?.modelSettings?.pricing;
    expect(price(easy)?.source).toBe("model-catalog");
    expect(price(hard)?.source).toBe("model-catalog");
    expect(price(hard)).not.toEqual(price(easy));
    expect(planned?.usageByModel).toBeUndefined();
    expect(planned?.modelSettings).toBeUndefined();
  });

  it("recaps once with the larger model when the next one is smaller, then compacts on the conversation's own", async () => {
    const { configure, chat, api, requests, openLoop } = host();
    configure("claude", { contextWindow: 1_000_000 });
    configure("openai", { contextWindow: 128_000 });
    const loop = await openLoop();
    loop.history.restore(Array.from({ length: 70 }, (_, i) => [
      { role: "user" as const, content: `request ${i} ${"x".repeat(8800)}` },
      { role: "assistant" as const, content: `answer ${i}` },
    ]).flat());
    await send(loop, "Last on the larger model.");
    await loop.setConversationRoute(api("openai", HARD));
    chat.autoCompact = true;
    requests.length = 0;
    await send(loop, "First on the smaller model.");
    const recaps = () => requests.filter(({ params }) => params.functionId === MODEL_CALL_FUNCTION_IDS.compaction);
    expect(recaps().map(({ to, params }) => [to, params.model])).toEqual([["claude", EASY]]);
    expect(requests.at(-1)?.to).toBe("openai");

    await loop.generateCompactionText("history", "recap");
    expect(recaps().at(-1)).toMatchObject({ to: "openai", params: { model: HARD } });
  });

  it("leaves a sub-agent on its own model", async () => {
    const { api, last, openLoop } = host();
    const loop = await openLoop();
    const parentDeps = loop.deps;
    Object.assign(parentDeps.systemPromptBuilder, { createIsolated: () => ({ ...parentDeps.systemPromptBuilder }) });
    await loop.setConversationRoute(api("openai", HARD));
    const runner = new SubAgentRunner({
      parentDeps, toolRegistry: parentDeps.toolRegistry, subAgentMemoryManager: new MemoryManager({ aveDir: join(dir, "subagent") }),
    });
    const spawn = (profileModel?: string) => runner.spawn({
      toolScope: PARENT_ALL_TOOL_SCOPE, title: "child", instructions: "finish", maxRounds: 1, originSessionId: loop.getSessionId(),
      ...(profileModel ? { profileModel } : {}),
    });
    await expect(spawn("claude-haiku-4-5")).resolves.toMatchObject({ ok: true });
    expect(last()).toMatchObject({ to: "claude", params: { model: "claude-haiku-4-5" } });
    await expect(spawn()).resolves.toMatchObject({ ok: true });
    expect(last()).toMatchObject({ to: "claude", params: { model: EASY } });
  });

  it("keeps work outside the conversation on Settings", async () => {
    const { api, last, openLoop } = host();
    const loop = await openLoop();
    await loop.setConversationRoute(api("openai", HARD));
    await loop.generateText("Summarize for an extension.", undefined, undefined, { functionId: MODEL_CALL_FUNCTION_IDS.plugin });
    expect(last()).toMatchObject({ to: "claude", params: { model: EASY } });
  });

  it("carries the route into a branch", async () => {
    const { api, openLoop, deps } = host();
    const loop = await openLoop();
    await send(loop, "Before the checkpoint.");
    const route = api("openai", HARD);
    await loop.setConversationRoute(route);
    const { sessions } = deps().memoryManager;
    const id = loop.getSessionId();
    const messages = loop.history.getMessages();
    await sessions.saveCheckpointSnapshot(id, 1, messages);
    await sessions.saveSessionMetadata(id, sessions.appendCheckpoint(metadataIfReadable(sessions.readSessionMetadataStrict(id)) ?? {}, {
      id: "checkpoint", triggeredAt: new Date().toISOString(), trigger: "manual", ctxUsageAtTrigger: 0.5, summary: null,
      messageCountAtTrigger: messages.length, compactNum: 1,
    }));
    const { newSessionId } = await loop.branchFromCheckpoint(1);
    expect(metadataIfReadable(sessions.readSessionMetadataStrict(newSessionId))?.chatRoute).toEqual(route);
  });
});

describe("a conversation route that cannot be used", () => {
  const chain = [{ provider: "claude" as const, model: EASY }];

  it("names the model when its key is gone, asks no other model, and works once the key is back", async () => {
    const { llm, secrets, api, requests, openLoop } = host();
    llm.fallbackChain = chain;
    const loop = await openLoop();
    secrets.delete("llm.apiKey.openai");
    await loop.setConversationRoute(api("openai", HARD));
    const message = t("be_conversationLoop.conversationModelUnavailable", { model: `openai/${HARD}` });
    const onError = vi.fn();
    await expect(send(loop, "Hello?", { onError })).rejects.toThrow(message);
    expect(onError).toHaveBeenCalledWith(message);
    expect(requests).toEqual([]);

    secrets.set("llm.apiKey.openai", "new-key");
    await send(loop, "Now?");
    expect(requests.at(-1)).toMatchObject({ to: "openai", apiKey: "new-key" });
  });

  it("names a retired model, asks no other model, and `/model default` returns to Settings", async () => {
    const { llm, api, requests, openLoop } = host();
    llm.fallbackChain = chain;
    const loop = await openLoop();
    await loop.setConversationRoute(api("openai", HARD));
    const { baseUrl } = getLlmVendorSettings(llm.vendors, "openai");
    llm.modelListCache[llmModelListCacheKey("openai", baseUrl)] = {
      vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: ["newer-model"], complete: true, fetchedAt: new Date().toISOString(),
    };
    await expect(send(loop, "Hello?")).rejects.toThrow(t("be_conversationLoop.conversationModelRetired", { model: HARD }));
    expect(requests).toEqual([]);

    await expect(send(loop, "/model default")).resolves.toMatchObject({
      route: "command", text: t("be_conversationLoop.cmdModelReset", { model: EASY }),
    });
    await send(loop, "Hello?");
    expect(requests.at(-1)).toMatchObject({ to: "claude", params: { model: EASY } });
  });

  it("does not let a retired model in Settings stop a conversation on another route", async () => {
    const { llm, api, last, openLoop } = host();
    llm.retiredProvider = { vendor: "claude", model: EASY, reason: "unlisted" };
    const loop = await openLoop();
    await loop.setConversationRoute(api("openai", HARD));
    await send(loop, "Hello?");
    expect(last().to).toBe("openai");
  });

  describe("with the real settings store", () => {
    setupCommittedAveHome("ave-conversation-route-home-");
    const store = (settings: object) => {
      const home = process.env.AVE_HOME as string;
      writeFileSync(settingsFilePath(), JSON.stringify(settings));
      const plain = (value: string) => ({ encoding: "plain-development", value });
      writeFileSync(resolveConfigurationFile(join(home, "ave-secrets.json")), JSON.stringify({
        version: 1, entries: { "llm.apiKey.claude": plain("claude-key"), "llm.apiKey.openai": plain("openai-key") },
      }), { mode: 0o600 });
      return new SettingsService({ userDataPath: home, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    };
    const routed = async (settingsService: SettingsService) => {
      const { requests, deps } = host();
      const loop = new ConversationLoop({ ...deps(), settingsService });
      await loop.whenProviderReady();
      const route = systemSubagentRouteIdentity(settingsService.get("llm"), "openai");
      assert(route);
      await loop.setConversationRoute({ kind: "api", vendor: "openai", model: HARD, route });
      return { loop, requests };
    };

    it("reads the key of a routed conversation while the Settings model is retired, and of nothing else", async () => {
      const settingsService = store({ llm: {
        provider: "claude", vendors: { claude: { model: EASY }, openai: { model: HARD } },
        modelListCache: { x: {
          vendor: "claude", endpoint: "https://api.anthropic.com/v1/models", models: ["newer-model"], complete: true, fetchedAt: "2026-10-13T00:00:00.000Z",
        } },
      } });
      expect(settingsService.get("llm").retiredProvider).toMatchObject({ reason: "unlisted" });
      const { loop, requests } = await routed(settingsService);
      await send(loop, "Hello?");
      expect(requests.at(-1)).toMatchObject({ to: "openai", apiKey: "openai-key", params: { model: HARD } });

      await expect(settingsService.getSecret("llm.apiKey.openai")).resolves.toBeNull();
      await loop.setConversationRoute(undefined);
      expect(loop.hasProvider()).toBe(false);
    });

    it("keeps every key back while the provider in Settings was removed", async () => {
      const settingsService = store({ llm: { provider: "copilot", vendors: { openai: { model: HARD } } } });
      expect(settingsService.get("llm").retiredProvider).toBe("copilot");
      const { loop, requests } = await routed(settingsService);
      await expect(send(loop, "Hello?")).rejects.toThrow(`openai/${HARD}`);
      expect(requests).toEqual([]);
    });
  });

  it("sends neither the conversation nor the key once the provider's address changed", async () => {
    const { configure, secrets, api, requests, openLoop } = host();
    const loop = await openLoop();
    await loop.setConversationRoute(api("openai", HARD));
    configure("openai", { baseUrl: "https://other.example.test/v1" });
    secrets.set("llm.apiKey.openai", "key-of-the-other-server");
    vi.mocked(createProvider).mockClear();
    await loop.refreshProvider();
    await expect(send(loop, "Hello?")).rejects.toThrow(`openai/${HARD}`);
    expect(createProvider).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("reports a signed-out plan as the plan does, and asks no API provider", async () => {
    const { llm, plan, requests, openLoop } = host();
    llm.fallbackChain = chain;
    plan.mockImplementation((selection) => ({
      vendor: "openai", subscriptionRuntime: selection,
      async *streamTurn(): AsyncIterable<StreamEvent> { yield { type: "error", error: "The plan is signed out.", classification: "subscription-chat-unavailable" }; },
    }));
    const loop = await openLoop();
    await loop.setConversationRoute(PLAN);
    const onError = vi.fn();
    await expect(send(loop, "Hello?", { onError })).resolves.toMatchObject({ stopReason: "stream-error" });
    expect(onError).toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("lets a queued message through so its turn can say what is missing", async () => {
    const { llm, api, openLoop, deps } = host();
    llm.activeChatRuntime = PLAN;
    const loop = await openLoop();
    const readiness = observeQueueReadiness(
      loop, { settingsService: deps().settingsService, isSubscriptionConnected: async () => false } as never, () => undefined,
    );
    try {
      readiness.probe();
      await Promise.resolve();
      expect(readiness.isReady()).toBe(false);
      await loop.setConversationRoute(api("openai", HARD));
      expect(readiness.isReady()).toBe(true);
      await loop.setConversationRoute(undefined);
      expect(readiness.isReady()).toBe(false);
    } finally {
      readiness.dispose();
    }
  });

  it("leaves a plan whose model cannot be named with `/model default`", async () => {
    const { last, openLoop } = host();
    const loop = await openLoop();
    await loop.setConversationRoute({ kind: "subscription", provider: "grok-build" });
    await expect(send(loop, "/model other")).resolves.toMatchObject({ text: t("be_conversationLoop.cmdModelUnsupported") });
    await send(loop, "/model default");
    await send(loop, "Hello?");
    expect(last().to).toBe("claude");
  });
});
