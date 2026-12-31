// Compaction's summary request repeats the last chat request as a cached prefix when that prefix can really hit the
// provider's prompt cache, and otherwise sends today's digest alone. Requests are recorded from the real loop and replayed
// through the real Claude adapter, so "repeats" is judged on the content blocks the provider receives. The chat provider
// is always the production FallbackProvider (each turn wraps it with its own callbacks), and one case builds it through
// buildProvider over the real Claude adapter.
import { stubbedGlobalProviderFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const routing = vi.hoisted(() => ({ separateModel: false }));
vi.mock("../../shared/compaction-model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/compaction-model.js")>();
  return {
    ...actual,
    compactionModelSelection: (...args: Parameters<typeof actual.compactionModelSelection>) => routing.separateModel
      ? { model: { vendor: "claude", model: "summary-model" } } as unknown as ReturnType<typeof actual.compactionModelSelection>
      : actual.compactionModelSelection(...args),
  };
});
vi.mock("../structured-compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../structured-compact.js")>();
  return { ...actual, compactWithBoundary: vi.fn(actual.compactWithBoundary) };
});

import { t } from "../../i18n/index.js";
import { compactWithBoundary, SUMMARY_TEMPLATE_HEADERS_V1, summaryInputKey } from "../structured-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { makeConversationLoopDeps, toolCallRound } from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { UnsearchedSessionRepository } from "../../__tests__/support/unsearched-session-repository.js";
import { promptCacheLifetimeMs } from "../llm/vercel/prompt-cache.js";

const PROMPT_CACHE_LIFETIME_MS = promptCacheLifetimeMs(undefined);
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import { RetiredModelError } from "../llm/retired-model-error.js";
import { buildProvider } from "../turn/provider.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { compactionInputBudget, contextBudgetForCurrentRuntime } from "../turn/compaction.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { CompressionStatus } from "../../shared/compact-status.js";
import type { ReasoningPlan } from "../llm/reasoning-plan.js";

const SESSION_ID = "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b";
const RESULT = "result line of a source file\n".repeat(60);
const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nrecorded`).join("\n\n");

type Recorded = Pick<StreamTurnParams, "systemPrompt" | "messages" | "tools">;

/** Plays the chat script; while `compacting`, answers the summary request instead. Chat rounds report cache use. */
class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly chat: Recorded[] = [];
  readonly summaries: Recorded[] = [];
  /** Each summary request's call class and usage keys (telemetry only, not on the wire). */
  readonly summaryTelemetry: Array<Pick<StreamTurnParams, "functionId" | "usageContext">> = [];
  readonly script: StreamEvent[][] = [];
  compacting = false;
  reportCache = true;
  /** Ends a chat round as a subscription sign-in does: a token count for the window, no `usage`. */
  subscription = false;
  summaryReply: "summary" | "fail" | "empty" | "partial" = "summary";
  /** Chat requests to refuse as a retired model, so the fallback route answers them. */
  retireNext = 0;
  summaryUsage = { inputTokens: 300, outputTokens: 40, cacheReadTokens: 2_000, cacheWriteTokens: 300 };

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    if (!this.compacting && this.retireNext > 0) {
      this.retireNext -= 1;
      throw new RetiredModelError(input.model);
    }
    const recorded = structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages, tools: input.tools });
    if (this.compacting) {
      this.summaries.push(recorded);
      this.summaryTelemetry.push(structuredClone({ functionId: input.functionId, usageContext: input.usageContext }));
      if (this.summaryReply === "fail") throw new Error("provider connection reset");
      if (this.summaryReply === "partial") yield { type: "text_delta", text: SUMMARY.replace("## Open Blockers\n", "") };
      if (this.summaryReply === "summary") yield { type: "text_delta", text: SUMMARY };
      yield { type: "message_complete", stopReason: "end_turn", usage: this.summaryUsage };
      return;
    }
    this.chat.push(recorded);
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    for (const event of next) {
      if (event.type === "message_complete" && this.subscription) {
        yield { ...event, subscriptionContext: { model: input.model, inputTokens: 1_000 } };
        continue;
      }
      yield event.type === "message_complete" && this.reportCache
        ? { ...event, usage: { inputTokens: 1_000, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 400 } }
        : event;
    }
  }
}

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(createDynamicTool({
    name: "probe", description: "probe", source: "builtin", category: "read", isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: RESULT, isError: false }),
  }));
  return tools;
}

function makeLoop(repository: SessionRepository, provider: RecordingProvider, model = "claude-sonnet-4-5") {
  const memory = {
    ...makePromptMemorySource(),
    sessions: repository,
    getMemoryIndex: () => "",
    getUserPreferences: () => "",
    listMemoryEntries: () => [],
    getMemoryContext: () => "",
  };
  const settings = {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact: false, progressNudgeRounds: 0 };
      if (key === "llm") return fakeLlmSettings({ provider: "claude", model });
      return {};
    },
    getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
  };
  const loop = new ConversationLoop(makeConversationLoopDeps({
    settingsService: settings as never,
    systemPromptBuilder: new SystemPromptBuilder({ memoryManager: memory as never, toolRegistry: registry() }),
    memoryManager: memory as never,
    memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    toolRegistry: registry(),
    permissionManager: new PermissionManager(),
  }));
  // The production chat provider: each turn wraps it with that turn's callbacks. Its one fallback route serves the same
  // script, as a different model, when the primary refuses a request.
  const fallbackRoute = { vendor: "claude" as const, streamTurn: (input: StreamTurnParams) => provider.streamTurn(input) };
  (loop as unknown as { provider: LLMProvider }).provider = new FallbackProvider(
    provider, [{ provider: "claude", model: "claude-fallback", midConversation: true }], () => "fallback-key", () => fallbackRoute,
  );
  // The digest-only summarizer builds its own provider; record its prompt instead.
  const digest = vi.fn(async (_prompt: string) => SUMMARY);
  (loop as unknown as { generateCompactionText: typeof digest }).generateCompactionText = digest;
  return { loop, digest };
}

async function wireBlocks(request: Recorded): Promise<string[]> {
  const fetchResponse = vi.fn<typeof fetch>(async () => new Response("refused", { status: 400 }));
  const adapter = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of adapter.streamTurn({
    model: "claude-sonnet-4-5", systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools,
    enableThinking: false, promptCacheKey: SESSION_ID,
  })) {
    // The refused response ends the stream; only the request body matters.
  }
  const body = JSON.parse(String(fetchResponse.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, v]) => [key, strip(v)]));
  };
  const blocks = [`tools:${JSON.stringify(strip(body.tools ?? null))}`, `system:${JSON.stringify(strip(body.system ?? null))}`];
  for (const message of body.messages as Array<Record<string, unknown>>) {
    const { content, ...rest } = message;
    blocks.push(`${String(message.role)}:${JSON.stringify(strip(rest))}`);
    const parts = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
    for (const part of parts) blocks.push(`${String(message.role)}>${JSON.stringify(strip(part))}`);
  }
  return blocks;
}

describe("compaction summary request on the cached prefix", () => {
  let dir: string;
  let repository: SessionRepository;
  let provider: RecordingProvider;

  const turnCallbacks = { onModelAttempt: vi.fn(), onFallback: vi.fn(), onLlmStatus: vi.fn() };

  async function session(turns: number, model?: string) {
    const made = makeLoop(repository, provider, model);
    await made.loop.resetAndResume(SESSION_ID);
    for (let turn = 0; turn < turns; turn++) {
      provider.script.push(toolCallRound(`toolu_probe_${turn}`, "probe"), [
        { type: "text_delta", text: `Pass ${turn}: the probe shows ${turn + 1} handles.` },
        { type: "message_complete", stopReason: "end_turn" },
      ]);
      await made.loop.runTurn(`Check the probe, pass ${turn}.`, turnCallbacks, undefined, { ...userKeyboardTurn() });
      expect(provider.script).toEqual([]);
    }
    provider.compacting = true;
    for (const callback of Object.values(turnCallbacks)) callback.mockClear();
    return made;
  }

  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-cached-prefix-"));
    repository = new UnsearchedSessionRepository({ aveDir: dir });
    provider = new RecordingProvider();
    routing.separateModel = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T10:00:00+09:00"));
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "2000";
  });
  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    vi.mocked(compactWithBoundary).mockClear();
    await cleanupTmpDir(dir);
  });

  it("repeats the last chat request byte for byte and appends only the instruction, covering each summarized row once", async () => {
    const { loop, digest } = await session(8);
    const result = await loop.manualCompact();
    expect(result.compacted).toBe(true);
    expect(digest).not.toHaveBeenCalled();
    expect(provider.summaries).toHaveLength(1);

    const lastChat = provider.chat.at(-1) as Recorded;
    const summary = provider.summaries[0] as Recorded;
    const before = await wireBlocks(lastChat);
    const after = await wireBlocks(summary);
    // Every block of the last chat request is repeated in order; the summary request only adds after it.
    expect(after.slice(0, before.length)).toEqual(before);
    const added = after.slice(before.length).join("\n");
    // The reviewer contract, the summary template and its 12 headers open the appended message.
    expect(added).toContain("Memory Reviewer");
    for (const header of SUMMARY_TEMPLATE_HEADERS_V1) expect(added).toContain(`## ${header}`);
    // The prefix also carries the verbatim tail, so the instruction quotes where the summarized part ends.
    expect(added).toMatch(/«Check the probe, pass \d\.»/);
    expect(after.length - before.length).toBe(1);

    const compacted = await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value;
    const input = compacted?.summaryInput;
    expect(input?.mode).toBe("cached-prefix");
    const keys = (rows: Parameters<typeof summaryInputKey>[0][]) => rows.map(summaryInputKey);
    const prefixKeys = keys(input?.prefixRows ?? []);
    const digestKeys = keys(input?.digestRows ?? []);
    // Each summarized row is covered once: by the prefix or by the digest, never both, and every key is known.
    expect(prefixKeys.length).toBeGreaterThan(0);
    expect(new Set([...prefixKeys, ...digestKeys]).size).toBe(prefixKeys.length + digestKeys.length);
    expect([...prefixKeys, ...digestKeys].every((key) => key !== undefined)).toBe(true);
    // The prefix rows are the ones the last chat request carried (judged on its sent text); the digest holds the rest.
    const sent = JSON.stringify(lastChat.messages);
    const text = (row: { content: unknown }) => typeof row.content === "string" ? row.content : JSON.stringify(row.content);
    expect((input?.prefixRows ?? []).every((row: { content: unknown }) => sent.includes(JSON.stringify(text(row)).slice(1, -1)))).toBe(true);
    expect(input?.digestRows ?? []).toEqual([]);

    // Sent on the primary route alone: the finished turn's callbacks never fire again, and the cache use the provider
    // reported for the summary request is kept.
    for (const callback of Object.values(turnCallbacks)) expect(callback).not.toHaveBeenCalled();
    expect(loop.lastCompactionPrefixUsage).toEqual({ cacheReadTokens: 2_000, cacheWriteTokens: 300, inputTokens: 300 });
    // Recorded as compaction, keyed by the session alone: the chat round's turn, round and projection are not this request's.
    expect(provider.summaryTelemetry).toEqual([{ functionId: MODEL_CALL_FUNCTION_IDS.compaction, usageContext: { sessionId: loop.sessionId } }]);
  });

  it("sends the digest alone when a fallback model answered the last chat request", async () => {
    const { loop, digest } = await session(7);
    provider.compacting = false;
    // The last turn's final round is refused by the primary and served by the fallback route.
    provider.script.push(toolCallRound("toolu_probe_7", "probe"), [
      { type: "text_delta", text: "Pass 7: the probe shows 8 handles." },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    provider.retireNext = 0;
    const runTurn = loop.runTurn.bind(loop);
    let rounds = 0;
    turnCallbacks.onModelAttempt.mockImplementation(() => {
      rounds += 1;
      // The second round (after the tool result) is the turn's last request.
      // The turn's first request was sent before this; the second is sent a minute later.
      if (rounds === 1) vi.setSystemTime(Date.now() + 60_000);
      if (rounds === 2) provider.retireNext = 1;
    });
    await runTurn("Check the probe, pass 7.", turnCallbacks, undefined, { ...userKeyboardTurn() });
    expect(turnCallbacks.onFallback).toHaveBeenCalledTimes(1);
    // The cache clock keeps the primary's last send, not the round the fallback model served a minute later.
    expect(loop.promptCacheWarmUntil).toBe(Date.now() - 60_000 + PROMPT_CACHE_LIFETIME_MS);
    provider.compacting = true;
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
    turnCallbacks.onModelAttempt.mockReset();
  });

  it("sends the digest alone when the last request's open turn sent thinking a non-adaptive route may strip", async () => {
    const made = makeLoop(repository, provider);
    await made.loop.resetAndResume(SESSION_ID);
    const withThinking = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    for (let turn = 0; turn < 8; turn++) {
      provider.script.push(withThinking(toolCallRound(`toolu_probe_${turn}`, "probe"), `call-${turn}`), [
        { type: "text_delta", text: `Pass ${turn}: the probe shows ${turn + 1} handles.` },
        { type: "message_complete", stopReason: "end_turn" },
      ]);
      await made.loop.runTurn(`Check the probe, pass ${turn}.`, turnCallbacks, undefined, { ...userKeyboardTurn() });
    }
    // The last request ends with the tool result after a call that carried signed thinking.
    expect(made.loop.lastCachedChatRequest?.appendKeepsThinking).toBe(false);
    provider.compacting = true;
    expect((await made.loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(made.digest).toHaveBeenCalledTimes(1);
  });

  it("lets the kept request go once the cache lifetime ends", async () => {
    const { loop } = await session(2);
    const request = loop.lastCachedChatRequest;
    expect(request).toBeDefined();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    loop.rememberCachedChatRequest(request);
    vi.advanceTimersByTime(PROMPT_CACHE_LIFETIME_MS - 1);
    expect(loop.lastCachedChatRequest).toBe(request);
    vi.advanceTimersByTime(2);
    expect(loop.lastCachedChatRequest).toBeUndefined();
  });

  it("keeps a live prefix through an unrelated deletion, then releases its timer on a session swap", async () => {
    const { loop } = await session(1);
    const request = loop.lastCachedChatRequest;
    expect(request).toBeDefined();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    loop.rememberCachedChatRequest(request);
    loop.discardDeletedSession("another-session");
    expect(vi.getTimerCount()).toBe(1);
    expect(loop.lastCachedChatRequest).toBe(request);
    loop.replaceSessionIdentity("replacement");
    expect(vi.getTimerCount()).toBe(0);
    expect(loop.lastCachedChatRequest).toBeUndefined();
    expect(loop.promptCacheWarmUntil).toBeUndefined();
    loop.rememberCachedChatRequest(request);
    expect(vi.getTimerCount()).toBe(1);
    loop.discardDeletedSession("replacement");
    expect(vi.getTimerCount()).toBe(0);
    expect(loop.lastCachedChatRequest).toBeUndefined();
  });

  it("releases a discarded loop immediately and ignores a late provider response", async () => {
    const { loop } = await session(1);
    const request = loop.lastCachedChatRequest;
    expect(request).toBeDefined();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    loop.rememberCachedChatRequest(request);
    expect(vi.getTimerCount()).toBe(1);
    await loop.cleanupSession();
    expect(vi.getTimerCount()).toBe(0);
    loop.rememberCachedChatRequest(request);
    expect(loop.lastCachedChatRequest).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves sent rows only on a reload of the same conversation", async () => {
    const { loop } = await session(1);
    const current = loop.getSessionId();
    const target = "2607e5c1-3fd3-4000-b031-e9e92498f780";
    const history = loop.getHistory();
    const row = history.getMessages().find(message => history.wasSent(message));
    if (!row) throw new Error("The first turn sent no rows");
    const request = loop.lastCachedChatRequest;
    expect(await loop.loadSession(target)).toBe(false);
    expect(loop.lastCachedChatRequest).toBe(request);
    expect(history.wasSent(row)).toBe(true);

    await repository.saveSession(current, history.getMessages());
    await repository.saveSession(target, history.getMessages());
    expect(await loop.loadSession(current)).toBe(true);
    expect(history.wasSent(row)).toBe(true);
    expect(await loop.loadSession(target)).toBe(true);
    expect(history.wasSent(row)).toBe(false);
    history.noteRequestSent(history.getMessages());
    expect(history.wasSent(row)).toBe(true);
    await loop.newConversation();
    expect(history.wasSent(row)).toBe(false);
  });

  it("sends the digest alone for a compaction forced by a rate limit", async () => {
    const { loop, digest } = await session(8);
    const guard = loop as unknown as { runPreflightGuard: (...args: unknown[]) => Promise<boolean> };
    const projection = {
      systemPrompt: "", toolSchemas: [],
      estimateCurrent: () => (loop as unknown as { projectProviderRequestInput: (input: unknown) => { totalTokens: number } }).projectProviderRequestInput({
        systemPrompt: "", messages: (loop as unknown as { history: { getMessages: () => unknown[] } }).history.getMessages(), toolSchemas: [],
      }),
    };
    const refused = projection.estimateCurrent().totalTokens;
    expect(await guard.runPreflightGuard(projection, undefined, undefined, { forceReason: "rate-limit" })).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
    // The refused request says how much is too much for the summary as well.
    expect(vi.mocked(compactWithBoundary).mock.calls[0]?.[0].summaryInputTokens).toBeLessThan(refused);
    expect(vi.mocked(compactWithBoundary).mock.calls[0]?.[0].smallSummary).toBe(true);
  });

  it.each([
    ["the provider reported no prompt-cache use", (p: RecordingProvider) => { p.reportCache = false; }],
    ["compaction routes to a separate model", () => { routing.separateModel = true; }],
  ] as const)("sends the digest alone when %s", async (_label, arrange) => {
    arrange(provider);
    const { loop, digest } = await session(8);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("digest");
  });

  it("sends the digest alone once the cache lifetime has passed", async () => {
    const { loop, digest } = await session(8);
    vi.setSystemTime(Date.now() + PROMPT_CACHE_LIFETIME_MS + 1_000);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it("sends the digest alone on a subscription sign-in, whose answers carry no usage to prove a cached prefix", async () => {
    provider.subscription = true;
    const { loop, digest } = await session(8);
    expect(loop.lastCachedChatRequest).toBeUndefined();
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "claude-haiku-5-5"])("holds a summary on the Claude sign-in to what its CLI takes as one prompt: model %s", async (model) => {
    const { loop } = await session(1);
    const signedIn = Object.assign(loop as unknown as Parameters<typeof compactionInputBudget>[0], {
      provider: { vendor: "claude", subscriptionRuntime: { provider: "claude-code", ...(model ? { model } : {}) } },
    });
    expect(compactionInputBudget(signedIn, contextBudgetForCurrentRuntime(signedIn)).summaryMaxPromptBytes).toBe(512 * 1024);
  });

  it("knows the price step of the model that writes the summary", async () => {
    const { loop } = await session(8, "claude-haiku-5-5");
    await loop.manualCompact();
    expect(vi.mocked(compactWithBoundary).mock.calls[0]?.[0].summaryPriceSteps).toEqual([100_000]);
  });

  it("sends the digest alone when a row the last request carried has changed since", async () => {
    const { loop, digest } = await session(8);
    const history = (loop as unknown as { history: { getMessages: () => Array<{ role: string }>; updateRowMeta: (row: object, patch: object) => void } }).history;
    const firstResult = history.getMessages().find((row) => row.role === "tool_result");
    if (!firstResult) throw new Error("missing tool result");
    history.updateRowMeta(firstResult, { compactedAt: "2026-12-21T01:00:00.000Z" });
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it.each(["fail", "empty"] as const)("falls back to the digest alone when the cached-prefix request returns %s", async (reply) => {
    provider.summaryReply = reply;
    const { loop, digest } = await session(8);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(1);
    expect(digest).toHaveBeenCalledTimes(1);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("digest");
  });

  it("asks twice at most when the digest's answer is unusable too, and leaves the conversation as it is", async () => {
    provider.summaryReply = "empty";
    const { loop, digest } = await session(8);
    digest.mockResolvedValue("OK");
    const before = structuredClone(loop.history.getMessages());
    expect((await loop.manualCompact()).compacted).toBe(false);
    expect(provider.summaries).toHaveLength(1);
    const rules = t("be_structuredCompact.summaryRulesAfter", { sections: SUMMARY_TEMPLATE_HEADERS_V1.join("; ") });
    expect(String(provider.summaries[0]?.messages.at(-1)?.content).endsWith(rules)).toBe(true);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(digest.mock.calls[0]?.[0].endsWith(t("be_structuredCompact.summaryLacked", { sections: SUMMARY_TEMPLATE_HEADERS_V1.join("; ") }))).toBe(true);
    expect(loop.history.getMessages()).toEqual(before);
  });

  it("names the digest's rows when the digest gave the full summary after an incomplete one", async () => {
    provider.summaryReply = "partial";
    const { loop } = await session(8);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("digest");
  });

  it("uses an incomplete answer from the cached prefix when the digest's answer is worse, with the rows that request read", async () => {
    provider.summaryReply = "partial";
    const { loop, digest } = await session(8);
    digest.mockResolvedValue("OK");
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(digest).toHaveBeenCalledTimes(1);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("cached-prefix");
  });
});

describe("compaction summary request on the cached prefix, through buildProvider and the Claude adapter", () => {
  let dir: string;
  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-cached-prefix-built-"));
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "2000";
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    await cleanupTmpDir(dir);
  });

  function sse(events: readonly unknown[]): Response {
    return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const answer = (text: string, usage: Record<string, number>) => sse([
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], usage } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ]);

  it("replays the chat request the real provider sent, on its primary route, and records the summary's cache use", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const llmFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const isSummary = JSON.stringify(body.messages).includes("Memory Reviewer");
      return isSummary
        ? answer(SUMMARY, { input_tokens: 300, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 200 })
        : answer(`Noted, pass ${bodies.length}. ${RESULT}`, { input_tokens: 400, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 600 });
    });
    const memory = { ...makePromptMemorySource(), sessions: new UnsearchedSessionRepository({ aveDir: dir }), getMemoryIndex: () => "", getUserPreferences: () => "", listMemoryEntries: () => [], getMemoryContext: () => "" };
    const settings = {
      get: (key: string) => {
        if (key === "chat") return { systemPrompt: "", autoCompact: false, progressNudgeRounds: 0 };
        if (key === "llm") return fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-5" });
        return {};
      },
      getAll: () => ({}), patch: vi.fn(), getSecret: (key: string) => key === "llm.apiKey.claude" ? "sk-ant-fixture" : null, setSecret: vi.fn(), deleteSecret: vi.fn(),
    };
    const deps = makeConversationLoopDeps({
      providerFetch: stubbedGlobalProviderFetch,
      settingsService: settings as never,
      systemPromptBuilder: new SystemPromptBuilder({ memoryManager: memory as never, toolRegistry: registry() }),
      memoryManager: memory as never,
      memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
      toolRegistry: registry(),
      permissionManager: new PermissionManager(),
    });
    // The Claude route sends through the process fetch (selectProviderRuntimeFetch picks no transport for it).
    vi.stubGlobal("fetch", llmFetch);
    const loop = new ConversationLoop(deps);
    const built = await buildProvider(deps);
    expect(built).toBeInstanceOf(FallbackProvider);
    (loop as unknown as { provider: LLMProvider }).provider = built as LLMProvider;
    const digest = vi.fn(async (_prompt: string) => SUMMARY);
    (loop as unknown as { generateCompactionText: typeof digest }).generateCompactionText = digest;
    await loop.resetAndResume(SESSION_ID);
    const onModelAttempt = vi.fn();
    for (let turn = 0; turn < 8; turn++) {
      await loop.runTurn(`Remember note ${turn}: ${RESULT}`, { onModelAttempt }, undefined, { ...userKeyboardTurn() });
    }
    const attempts = onModelAttempt.mock.calls.length;
    const chatBodies = bodies.length;

    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(digest).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(chatBodies + 1);
    expect(onModelAttempt).toHaveBeenCalledTimes(attempts);
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, v]) => [key, strip(v)]));
    };
    const chat = strip(bodies[chatBodies - 1]) as Record<string, unknown>;
    const summary = strip(bodies[chatBodies]) as Record<string, unknown>;
    // Content blocks in order: the adapter joins the appended user text to a final user message.
    const blocks = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; content: unknown }>).flatMap((message) =>
      (Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }]).map((part) => ({ role: message.role, part })));
    const chatBlocks = blocks(chat);
    const summaryBlocks = blocks(summary);
    // Same model, controls, system prompt and tools; every chat block repeated in order; one text block appended.
    expect({ ...summary, messages: undefined }).toEqual({ ...chat, messages: undefined });
    expect(summaryBlocks.slice(0, chatBlocks.length)).toEqual(chatBlocks);
    expect(summaryBlocks).toHaveLength(chatBlocks.length + 1);
    expect(JSON.stringify(summaryBlocks.at(-1))).toContain("Memory Reviewer");
    expect(loop.lastCompactionPrefixUsage).toMatchObject({ cacheReadTokens: 5_000, cacheWriteTokens: 200 });
  });
});

describe("preflight compaction fit inside a turn, per route (compaction changed nothing)", () => {
  let dir: string;
  let repository: SessionRepository;

  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-compaction-fit-"));
    repository = new UnsearchedSessionRepository({ aveDir: dir });
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "2000";
  });
  afterEach(async () => {
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    vi.mocked(compactWithBoundary).mockClear();
    await cleanupTmpDir(dir);
  });

  /**
   * A1(think, call) R1(sent) A2(think, call) R2(not yet sent), the turn in progress. Each full result counts 1,500 tokens
   * against a 2,000 threshold, so one stub fits. The last request went to `identity` with reasoning control `kind`.
   */
  async function fitOnce(kind: ReasoningPlan["kind"], sameRoute = true) {
    const { loop } = makeLoop(repository, new RecordingProvider());
    await loop.resetAndResume(SESSION_ID);
    const history = loop.history;
    history.append({ role: "user", content: "Check both probes." });
    for (const label of ["a1", "a2"]) {
      history.append({ role: "assistant", content: "", thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }], toolCalls: [{ id: `toolu_${label}`, name: "probe", input: {} }] });
      if (label === "a2") history.noteRequestSent(history.getMessages());
      history.appendToolResult({ role: "tool_result", toolUseId: `toolu_${label}`, toolName: "probe", content: "a line of a large source file, past the preview stub\n".repeat(label === "a1" ? 120 : 100) });
    }
    const identity = contextBudgetForCurrentRuntime(loop).identity;
    loop.lastRequestReasoning = { identity: sameRoute ? identity : `${identity}-other`, kind };
    vi.mocked(compactWithBoundary).mockResolvedValueOnce({ status: CompressionStatus.NOOP } as never);
    const full = () => history.getMessages().filter((row) => row.role === "tool_result" && row.meta?.truncated === undefined).length;
    const compacted = await loop.runPreflightGuard(
      { systemPrompt: "", toolSchemas: [], estimateCurrent: () => ({ totalTokens: 1_500 * full() }) as never },
      undefined, undefined, { forceReason: "rate-limit", intraTurn: true },
    );
    expect(compacted).toBe(true);
    const wire = prepareMarkedToolResultsForWire(loop.buildProviderMessages(history.getMessages(), SESSION_ID, { hostParts: false }));
    return {
      stubbed: history.getMessages().flatMap((row) => row.role === "tool_result" && row.meta?.truncated !== undefined ? [row.toolUseId] : []),
      thinkingSent: wire.flatMap((row) => row.role === "assistant" ? (row.thinkingBlocks ?? []).map((block) => block.signature) : []),
      // The same route rule decides what a summary that did apply keeps (withoutReplayedReasoning).
      summaryPrefixChecked: vi.mocked(compactWithBoundary).mock.calls.at(-1)?.[0].prefixCheckedThinking,
    };
  }

  it("on an adaptive route, stubs the result not yet sent and keeps every block's prefix", async () => {
    expect(await fitOnce("anthropic-adaptive")).toEqual({ stubbed: ["toolu_a2"], thinkingSent: ["sig-a1", "sig-a2"], summaryPrefixChecked: true });
  });

  it("on a numeric (extended) route, stubs the sent result and keeps the open round's thinking", async () => {
    expect(await fitOnce("anthropic-numeric")).toEqual({ stubbed: ["toolu_a1"], thinkingSent: ["sig-a1", "sig-a2"], summaryPrefixChecked: false });
  });

  it("treats a control the last request sent to another route as unknown, and so as prefix-checked", async () => {
    expect(await fitOnce("anthropic-numeric", false)).toEqual({ stubbed: ["toolu_a2"], thinkingSent: ["sig-a1", "sig-a2"], summaryPrefixChecked: true });
  });
});
