import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { wireJudgeAgent } from "../../boot/steps/judge-wiring.js";
import { LlmReviewerProviderAdapter, wireReviewerAgent } from "../../boot/steps/reviewer-wiring.js";
import type { LLMSettings, SettingsService } from "../../data/settings-store.js";
import { MemoryCaptureService } from "../../memory/memory-capture-service.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { MemoryReviewerService, type MemoryReviewTask } from "../../memory/memory-reviewer-service.js";
import { judgeRequest, judgeSettings } from "../../permissions/judge/__tests__/judge-request-fixture.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { resolveSubscriptionImageTokenRoute } from "../../shared/context-budget.js";
import { llmModelListCacheKey } from "../../shared/llm-model-list.js";
import { freshVendorBlocks } from "../../shared/llm-vendor-defaults.js";
import { estimateMultimodalTokenOverhead } from "../../shared/multimodal-token-estimate.js";
import { setBackgroundUsageRecorder } from "../background-usage.js";
import { BackgroundUsageLog } from "../background-usage-log.js";
import type { LLMProvider, StreamEvent, StreamTurnParams, StructuredOutputRequest } from "../llm/types.js";
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import { generateSuggestedReplies } from "../suggested-replies.js";
import { systemSubagentLlmSettings } from "../system-subagent-route.js";
import { MODEL_CALL_FUNCTION_IDS, type ModelCallFunctionId } from "../telemetry/model-call-ids.js";
import { generateTextForRoute, generateTextOnCachedPrefix } from "../turn/provider.js";
import { getUsageSummary, type BackgroundUsageSources } from "../usage-stats.js";

const MODEL = "gpt-5.4";
const PLAN_MODEL = "claude-sonnet-4-6";
const TURN = { inputTokens: 100, outputTokens: 10 };
const USAGE = { inputTokens: 900, outputTokens: 90 };
const BOTH = { inputTokens: 1000, outputTokens: 100 };
const SESSION = "0b6f3f43-3c5e-4f5f-9a51-2b0b6c1e9d10";
const RATES = { inputPer1M: 1, outputPer1M: 1 };

const planUsage = ({ inputTokens, outputTokens }: typeof TURN) => ({
  provider: "claude-code" as const, model: PLAN_MODEL, source: "provider-reported" as const, billable: false as const,
  inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
});

type Mode = "api" | "subscription";

function savedTurn(mode: Mode, messageId: string) {
  return [
    { role: "user", content: "hello" },
    { role: "assistant", content: "answer", meta: { createdAt: Date.now(), messageId, turnSummary: {
      turnDurationMs: 1, toolCount: 0, cumulativeToolMs: 0, tokensIn: 100, freshInputTokens: 100, tokensOut: 10, usageReported: true,
      ...(mode === "subscription"
        ? { subscriptionUsage: [planUsage(TURN)] }
        : { usageByModel: [{ vendorProvider: "openai", vendorModel: MODEL, tokenUsage: TURN, pricing: { source: "user", rates: RATES } }] }),
    } } },
  ] as never;
}

function fakeProvider(mode: Mode, stream: (params: StreamTurnParams) => AsyncIterable<StreamEvent>): LLMProvider {
  return {
    vendor: mode === "subscription" ? "claude" : "openai",
    ...(mode === "subscription" ? { subscriptionRuntime: { kind: "subscription", provider: "claude-code", model: PLAN_MODEL } } : {}),
    streamTurn: stream,
  } as LLMProvider;
}

async function* answer(mode: Mode): AsyncIterable<StreamEvent> {
  yield { type: "text_delta", text: "{}" };
  yield { type: "message_complete", stopReason: "end_turn", ...(mode === "subscription" ? { subscriptionUsage: planUsage(USAGE) } : { usage: USAGE }) };
}

async function setup(mode: Mode = "api", provider = fakeProvider(mode, () => answer(mode)), maxBytes?: number) {
  const manager = new MemoryManager({ aveDir: mkdtempSync(join(tmpdir(), "usage-main-")) });
  await manager.sessions.saveSession(SESSION, savedTurn(mode, "m1"));
  const vendors = freshVendorBlocks();
  const llm = {
    provider: "openai", vendors: { ...vendors, openai: { ...vendors.openai, model: MODEL } }, pricingOverrides: [{ vendor: "openai", model: MODEL, ...RATES }],
    ...(mode === "subscription" ? { activeChatRuntime: { kind: "subscription", provider: "claude-code", model: PLAN_MODEL } } : {}),
  } as unknown as LLMSettings;
  const dir = join(mkdtempSync(join(tmpdir(), "usage-calls-")), "usage");
  const settings = { get: (key: string) => (key === "llm" ? llm : { installedProviderPresets: [] }) } as unknown as SettingsService;
  const calls = new BackgroundUsageLog({ dir, settings, ...(maxBytes ? { maxBytes } : {}) });
  setBackgroundUsageRecorder((call) => calls.record(call));
  const oneShot = (functionId: ModelCallFunctionId) =>
    (prompt: string, options: { systemPrompt?: string; signal?: AbortSignal; maxTokens?: number } = {}) =>
      generateTextForRoute(provider, llm, prompt, options.systemPrompt, options.signal, {
        functionId, ...(options.maxTokens === undefined ? {} : { outputTokenLimit: options.maxTokens }),
      });
  const shown = async (sources: BackgroundUsageSources = {}) => {
    const summary = await getUsageSummary(manager.sessions, undefined, undefined, { calls, ...sources });
    const account = mode === "subscription" ? summary.subscription : summary;
    const pick = ({ inputTokens, outputTokens }: typeof TURN) => ({ inputTokens, outputTokens });
    return {
      summary,
      today: pick(account.today),
      models: account.perModel.map(pick),
      trend: account.trend.map(pick),
      kinds: summary.background.map((row) => [row.kind, pick(mode === "subscription" ? row.subscription : row.usage)]),
    };
  };
  const recorded = async () => (await calls.read()).map(({ v: _v, at: _at, ...row }) => row);
  return { manager, provider, llm, dir, calls, oneShot, shown, recorded,
    reviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => oneShot(MODEL_CALL_FUNCTION_IDS.memoryReview) }) };
}

afterEach(() => setBackgroundUsageRecorder(undefined));

describe.each(["api", "subscription"] as const)("background calls on the usage page, %s", (mode) => {
  const expectCounted = async (s: Awaited<ReturnType<typeof setup>>, kind: string) => {
    const page = await s.shown();
    expect(page).toMatchObject({ today: BOTH, models: [BOTH], trend: [BOTH], kinds: [[kind, USAGE]] });
    if (mode === "api") {
      expect(page.summary.today.cost).toBeCloseTo(1100 / 1e6);
      expect(page.summary.topConversations).toMatchObject([{ sessionId: SESSION, turns: 1, ...TURN }]);
    }
  };

  it("counts an idle capture call", async () => {
    const s = await setup(mode);
    const capture = new MemoryCaptureService({ memoryManager: s.manager, memoryReviewer: s.reviewer,
      notices: { saved: vi.fn(), skipped: vi.fn() } as never, sessionStore: "main" });
    capture.enqueueAutomatic({ sessionId: SESSION, turnMessageId: "7d1c2a4e-9f0b-4c3d-8e6f-5a4b3c2d1e0f",
      input: "I prefer concise status updates in Korean.", inputOrigin: "user-keyboard", stopReason: "end_turn" });
    await capture.runOnIdle();
    await expectCounted(s, "memory");
  });

  it.each(["write-decision", "consolidation", "preference", "retirement", "harvest"] satisfies MemoryReviewTask[])("counts a %s call", async (task) => {
    const s = await setup(mode);
    await s.reviewer.review(task, "p");
    await expectCounted(s, "memory");
  });

  it("counts a compaction summary, alone and on the cached chat request", async () => {
    const s = await setup(mode);
    await s.reviewer.review("recap", "p", { recapCaller: s.oneShot(MODEL_CALL_FUNCTION_IDS.compaction) });
    await expectCounted(s, "compaction");
    await generateTextOnCachedPrefix(s.provider, s.llm,
      { model: MODEL, systemPrompt: "s", messages: [], functionId: MODEL_CALL_FUNCTION_IDS.compaction }, "p");
    expect((await s.shown()).kinds).toEqual([["compaction", { inputTokens: 1800, outputTokens: 180 }]]);
  });

  it.each([["workReport", "workReport"], ["plugin", "plugin"], ["usageSummary", "usageSummary"], ["unclassified", "other"]] as const)(
    "counts a %s call", async (id, kind) => {
      const s = await setup(mode);
      await s.oneShot(MODEL_CALL_FUNCTION_IDS[id])("p");
      await expectCounted(s, kind);
    });

  it.each(["reviewer", "judge", "selector", "rationaleReview"] as const)("counts a permission %s call and returns the same answer", async (id) => {
    const s = await setup(mode);
    const result = await new LlmReviewerProviderAdapter(s.provider, MODEL_CALL_FUNCTION_IDS[id]).complete({ model: MODEL, systemPrompt: "s", userPrompt: "p" });
    expect(result).toEqual({ text: "{}", costUsd: 0, tokensIn: mode === "api" ? 900 : 0, tokensOut: mode === "api" ? 90 : 0 });
    await expectCounted(s, "permission");
  });

  it("counts side chat and subagent turns, but a message copied from a conversation only once", async () => {
    const s = await setup(mode);
    const side = new MemoryManager({ aveDir: mkdtempSync(join(tmpdir(), "usage-side-")) });
    const sub = new MemoryManager({ aveDir: mkdtempSync(join(tmpdir(), "usage-sub-")) });
    await side.sessions.saveSession("1b6f3f43-3c5e-4f5f-9a51-2b0b6c1e9d10", savedTurn(mode, "m1"));
    await side.sessions.saveSession("2b6f3f43-3c5e-4f5f-9a51-2b0b6c1e9d10", savedTurn(mode, "m2"));
    await sub.sessions.saveSession("3b6f3f43-3c5e-4f5f-9a51-2b0b6c1e9d10", savedTurn(mode, "m3"));
    const page = await s.shown({ sideChat: side.sessions, subagent: sub.sessions });
    expect(page).toMatchObject({ today: { inputTokens: 300, outputTokens: 30 }, kinds: [["sideChat", TURN], ["subagent", TURN]] });
    if (mode === "api") expect(page.summary.topConversationsByTokens).toMatchObject([{ sessionId: SESSION, turns: 1 }]);
  });

  it("records a call cut off in mid-answer", async () => {
    const abort = new AbortController();
    const s = await setup(mode, fakeProvider(mode, async function* () {
      yield { type: "text_delta", text: "partial answer" };
      abort.abort();
      yield { type: "text_delta", text: " more" };
    }));
    await expect(s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p", { signal: abort.signal })).rejects.toThrow("aborted");
    const [row] = (await s.shown()).summary.background;
    if (mode === "api") expect(row?.usage).toMatchObject({ totalTokens: 0, cost: 0, unknownCostTurns: 1 });
    else expect(row?.subscription).toMatchObject({ segments: 1, outputTokens: expect.any(Number) });
    if (mode === "subscription") expect((await s.recorded())[0]?.subscription?.source).toBe("local-estimate");
  });
});

it("estimates the answer that replaced a streamed one", async () => {
  const estimated = async (events: readonly StreamEvent[]) => {
    const s = await setup("subscription", fakeProvider("subscription", async function* () {
      yield* events;
      yield { type: "message_complete", stopReason: "end_turn" };
    }));
    await s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p");
    return (await s.recorded())[0]?.subscription?.outputTokens;
  };
  const final = "The final answer has a few more words than the first one.";
  expect(await estimated([{ type: "text_delta", text: "Draft." }, { type: "text_replaced", text: final }]))
    .toBe(await estimated([{ type: "text_delta", text: final }]));
});

it("estimates the images of an unreported subscription call on the model's own tier", async () => {
  const s = await setup("subscription", fakeProvider("subscription", async function* () {
    yield { type: "text_delta", text: "summary" };
    yield { type: "message_complete", stopReason: "end_turn" };
  }));
  const image = (width: number, height: number) => ({ type: "image" as const, image: "", mimeType: "image/png", width, height });
  const estimated = async (part: ReturnType<typeof image>) => {
    await generateTextOnCachedPrefix(s.provider, s.llm,
      { model: PLAN_MODEL, systemPrompt: "s", messages: [{ role: "user", content: [part] }], functionId: MODEL_CALL_FUNCTION_IDS.compaction }, "p");
    return (await s.recorded()).at(-1)?.subscription?.inputTokens ?? 0;
  };
  const [small, large] = [image(100, 100), image(2000, 1000)];
  const route = resolveSubscriptionImageTokenRoute({ provider: "claude-code", model: PLAN_MODEL });
  expect(await estimated(large) - await estimated(small))
    .toBe(estimateMultimodalTokenOverhead([large], route) - estimateMultimodalTokenOverhead([small], route));
});

it("returns the answer of a subscription call whose size cannot be estimated", async () => {
  const s = await setup("subscription");
  const looped: Record<string, unknown> = {};
  looped.self = looped;
  await expect(generateTextOnCachedPrefix(s.provider, s.llm, {
    model: PLAN_MODEL, systemPrompt: "s", messages: [], functionId: MODEL_CALL_FUNCTION_IDS.compaction,
    tools: [{ name: "looped", description: "d", inputSchema: looped }] as never,
  }, "p")).resolves.toBe("{}");
  expect(await s.recorded()).toEqual([]);
});

it("prices the reviewer and the judge from their own provider when the chat uses another", async () => {
  const s = await setup();
  const baseUrl = "https://review.example/v1";
  const model = { vendor: "openai-compatible" as const, model: "review-model",
    route: { vendor: "openai-compatible" as const, baseUrl, credentialScope: "review-key", marketplaceProviderPresetId: "review-route" } };
  const key = llmModelListCacheKey(model.vendor, baseUrl, "review-route");
  const llm = { ...s.llm, modelListCache: { [key]: { vendor: model.vendor, baseUrl, credentialScope: "review-route", endpoint: `${baseUrl}/models`,
    models: [model.model], modelEntries: [{ id: model.model, pricing: { prompt: "0.000001", completion: "0.000002" } }], fetchedAt: new Date().toISOString() } } };
  const settings = { get: (name: string) => (name === "llm" ? llm : { installedProviderPresets: [{ providerId: "review-route", baseUrl }] }) } as unknown as SettingsService;
  const calls = new BackgroundUsageLog({ dir: s.dir, settings });
  setBackgroundUsageRecorder((call) => calls.record(call));
  const provider = { vendor: model.vendor, streamTurn: () => answer("api") } as LLMProvider;
  const permissionManager = new PermissionManager(join(s.dir, "permissions.json"));
  const reviewer = wireReviewerAgent({
    permissionManager, networkFetch: unusedNetworkFetch, verdictCachePath: join(s.dir, "verdicts.jsonl"),
    readSettings: () => ({ mode: "llm", fallbackOnError: "rule" }),
    readActiveLlm: () => ({ provider: model.vendor, model: model.model }), streamProviderFor: () => provider,
    selectedModel: { label: model.model, available: true }, selectedModelLlm: () => systemSubagentLlmSettings(settings, model),
  });
  for (const consumer of [reviewer.classifier, reviewer.rationaleScopeReviewer, reviewer.approvalSentenceSelector]) {
    await (consumer as unknown as { provider: LlmReviewerProviderAdapter }).provider.complete({ model: model.model, systemPrompt: "s", userPrompt: "p" });
  }
  const { chain } = wireJudgeAgent({
    permissionManager, reviewer, settings: judgeSettings({ chain: [{ id: "selected", provider: "builtin-llm", model }] }),
    providerForModel: () => provider, llmForModel: (selected) => systemSubagentLlmSettings(settings, selected),
    networkFetch: unusedNetworkFetch, resolveRootSessionId: (id) => id,
  });
  // The scripted "{}" is no verdict; only the call's price matters here.
  await chain[0]?.judge?.judge(judgeRequest(), new AbortController().signal).catch(() => undefined);

  const rows = await calls.read();
  expect(rows.map((row) => row.kind)).toEqual(expect.arrayContaining(["ave.reviewer", "ave.rationale-review", "ave.selector", "ave.judge"]));
  for (const row of rows) {
    expect(row.usage).toMatchObject({ vendorModel: model.model, pricing: { source: "endpoint-report", rates: { inputPer1M: 1, outputPer1M: 2 } } });
  }
});

it("counts a suggested replies call", async () => {
  const provider = { ...fakeProvider("api", () => answer("api")),
    generateStructured: async ({ onUsage }: StructuredOutputRequest) => { onUsage?.(USAGE); return { suggestions: [] }; } };
  const s = await setup("api", provider);
  await generateSuggestedReplies({ provider, model: MODEL }, [], "hi", "a long answer", new AbortController().signal, () => true);
  expect(await s.shown()).toMatchObject({ today: BOTH, kinds: [["suggestedReplies", USAGE]] });
});

it("records suggested replies cut off by the user as unknown cost", async () => {
  const abort = new AbortController();
  const provider = { ...fakeProvider("api", () => answer("api")),
    generateStructured: async () => { abort.abort(); throw new DOMException("stopped", "AbortError"); } };
  const s = await setup("api", provider);
  await generateSuggestedReplies({ provider, model: MODEL }, [], "hi", "a long answer", abort.signal, () => true);
  expect((await s.shown()).summary.background).toMatchObject([{ kind: "suggestedReplies", usage: { unknownCostTurns: 1 } }]);
});

it.each([["none", undefined], ["only zeros", { inputTokens: 0, outputTokens: 0 }]])("shows unknown cost when the provider reported %s", async (_name, usage) => {
  const s = await setup("api", fakeProvider("api", async function* () {
    yield { type: "text_delta", text: "ok" };
    yield { type: "message_complete", stopReason: "end_turn", ...(usage ? { usage } : {}) };
  }));
  await s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p");
  const { today, background } = (await s.shown()).summary;
  expect(today.unknownCostTurns).toBe(1);
  expect(background).toMatchObject([{ kind: "plugin", usage: { cost: 0, unknownCostTurns: 1 } }]);
  expect(background[0]?.usage.hasPricedCost).toBeUndefined();
});

it("does not record a request the provider refused before any output", async () => {
  const s = await setup("api", fakeProvider("api", async function* () { yield { type: "error", error: "401" }; }));
  await expect(s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p")).rejects.toThrow("401");
  expect(await s.recorded()).toEqual([]);
});

it("records the fallback model that served the call", async () => {
  const refusing = fakeProvider("api", () => { throw new Error("overloaded"); });
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  try {
    const chain = new FallbackProvider(refusing, [{ provider: "gemini", model: "gemini-2.5-flash" }], () => "key", () => ({ vendor: "gemini", streamTurn: () => answer("api") }) as LLMProvider);
    const s = await setup("api", chain);
    const done = s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p");
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(await s.recorded()).toMatchObject([{ usage: { vendorProvider: "gemini", vendorModel: "gemini-2.5-flash" } }]);
  } finally {
    vi.useRealTimers();
  }
});

it("writes no prompt, answer, conversation or path, and keeps the price of the moment", async () => {
  const s = await setup();
  await s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("secret prompt", { systemPrompt: "secret system" });
  await s.calls.read();
  expect(JSON.parse(readFileSync(join(s.dir, "background.jsonl"), "utf-8"))).toEqual({
    v: 1, at: expect.any(String), kind: "ave.plugin",
    usage: { vendorProvider: "openai", vendorModel: MODEL, tokenUsage: USAGE, pricing: { source: "user", rates: RATES } },
  });
});

it("keeps the newest calls within the size cap and skips a torn line", async () => {
  const s = await setup("api", undefined, 1_000);
  for (let index = 0; index < 12; index += 1) await s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p");
  const rows = await s.calls.read();
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThan(12);
  const path = join(s.dir, "background.jsonl");
  writeFileSync(path, `${readFileSync(path, "utf-8")}{"v":1,"at`);
  expect(await s.calls.read()).toEqual(rows);
});

it("answers the call when the record cannot be written", async () => {
  const s = await setup();
  const calls = new BackgroundUsageLog({ dir: join(s.dir, "\0"), settings: { get: () => { throw new Error("broken"); } } });
  setBackgroundUsageRecorder((call) => calls.record(call));
  await expect(s.oneShot(MODEL_CALL_FUNCTION_IDS.plugin)("p")).resolves.toBe("{}");
});
