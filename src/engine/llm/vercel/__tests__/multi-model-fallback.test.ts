import { afterEach, describe, it, expect, vi } from "vitest";
import { collectStreamEvents as collect } from "./test-helpers.js";
import type { LLMProvider, StreamEvent } from "../../types.js";
import { FallbackProvider, streamWithFallback } from "../fallback-chain.js";
import type { FallbackChainEntry, ProviderFactory } from "../fallback-chain.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import { confirmedUnavailable, RetryableStreamEventError } from "../../provider-error-diagnostics.js";
import { RetiredModelError } from "../../retired-model-error.js";

function makeProvider(vendor: string, events: StreamEvent[]): LLMProvider {
  return {
    vendor: vendor as any,
    streamTurn: async function* () {
      for (const ev of events) yield ev;
    },
  };
}

function makeThrowingProvider(vendor: string, error: Error): LLMProvider {
  return {
    vendor: vendor as any,
    streamTurn(): AsyncIterable<StreamEvent> {
      return (async function* (): AsyncGenerator<StreamEvent, void, unknown> {
        throw error;
      })();
    },
  };
}

const GOOD_EVENTS: StreamEvent[] = [
  { type: "text_delta", text: "hello" },
  { type: "message_complete", stopReason: "end_turn" },
];

const BASE_PARAMS = {
  model: "primary-model",
  systemPrompt: "sys",
  messages: [{ role: "user" as const, content: "hi" }],
};

const CHAIN: FallbackChainEntry[] = [
  { provider: "openai", model: "fallback-model" },
];

const getApiKey = (_v: any) => "test-key";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("(a) primary succeeds — no fallback", () => {
  it("yields all primary events without touching chain", async () => {
    const primary = makeProvider("claude", GOOD_EVENTS);
    const factorySpy: ProviderFactory = vi.fn(() => makeProvider("openai", [
      { type: "text_delta", text: "should not appear" },
    ]));

    const events = await collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factorySpy),
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "text_delta", text: "hello" });
    expect(events[1]).toEqual({ type: "message_complete", stopReason: "end_turn" });
    expect(factorySpy).not.toHaveBeenCalled();
  });

  it("waits for a slow first event instead of aborting the primary provider", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "openai" as any,
      streamTurn: vi.fn(async function* () {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        yield* GOOD_EVENTS;
      }),
    };
    const factorySpy: ProviderFactory = vi.fn(() => makeProvider("azure-foundry", [
      { type: "text_delta", text: "fallback should not appear" },
    ]));

    const pending = collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factorySpy),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    expect(primary.streamTurn).toHaveBeenCalledTimes(1);
    expect(factorySpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    const events = await pending;

    expect(events).toEqual(GOOD_EVENTS);
    expect(factorySpy).not.toHaveBeenCalled();
  });
});

describe("(b) primary transient error → fallback succeeds", () => {
  it("retryable error event triggers fallback; fallback yields good events", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "500 internal server error", classification: "network" };
      },
    };
    const fallbackProvider = makeProvider("openai", GOOD_EVENTS);
    const factory: ProviderFactory = vi.fn(() => fallbackProvider);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const pending = collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const events = await pending;

    expect(factory).toHaveBeenCalledOnce();
    expect(events).toEqual(GOOD_EVENTS);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("fallback:"));
  });

  it("rate-limit (429) error event also triggers fallback", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "429 rate limit exceeded", classification: "rate-limit" };
      },
    };
    const fallbackProvider = makeProvider("openai", GOOD_EVENTS);
    const factory: ProviderFactory = vi.fn(() => fallbackProvider);

    const pending = collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const events = await pending;

    expect(factory).toHaveBeenCalledOnce();
    expect(events).toEqual(GOOD_EVENTS);
  });

  it("retries a provider five times before moving to the fallback model", async () => {
    vi.useFakeTimers();
    const statuses: unknown[] = [];
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: vi.fn(async function* () {
        yield { type: "error" as const, error: "500 internal server error", classification: "network" };
      }),
    };
    const fallbackProvider = makeProvider("openai", GOOD_EVENTS);
    const factory: ProviderFactory = vi.fn(() => fallbackProvider);

    const pending = collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory, {
        onStatus: (status) => statuses.push(status),
      }),
    );
    await vi.advanceTimersByTimeAsync(4_999);

    expect(primary.streamTurn).toHaveBeenCalledTimes(5);
    expect(factory).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const events = await pending;

    expect(primary.streamTurn).toHaveBeenCalledTimes(5);
    expect(factory).toHaveBeenCalledOnce();
    expect(events).toEqual(GOOD_EVENTS);
    expect(statuses).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "retry", attempt: 2, maxAttempts: 5 }),
      expect.objectContaining({ phase: "retry", attempt: 5, maxAttempts: 5 }),
      expect.objectContaining({ phase: "fallback", from: "claude/primary-model", to: "openai/fallback-model" }),
      expect.objectContaining({ phase: "attempt", provider: "openai", model: "fallback-model" }),
    ]));
  });

  it("passes vendor-specific endpoint settings to the fallback provider", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "openai" as any,
      streamTurn: vi.fn(async function* () {
        yield { type: "error" as const, error: "500 internal server error", classification: "network" };
      }),
    };
    const fallbackProvider = makeProvider("azure-foundry", GOOD_EVENTS);
    const factory: ProviderFactory = vi.fn(() => fallbackProvider);
    const chain: FallbackChainEntry[] = [{
      provider: "azure-foundry",
      model: "gpt-5.4-nano",
      baseUrl: "https://example.openai.azure.com/openai/deployments/gpt/",
    }];

    const pending = collect(streamWithFallback(primary, BASE_PARAMS, chain, getApiKey, factory));
    await vi.advanceTimersByTimeAsync(5_000);
    const events = await pending;

    expect(factory).toHaveBeenCalledWith({
      vendor: "azure-foundry",
      apiKey: "test-key",
      model: "gpt-5.4-nano",
      baseUrl: "https://example.openai.azure.com/openai/deployments/gpt/",
      // A walk without route evidence still names its choice for the fallback wire.
      getRetiredModelId: noRetirementEvidence,
    });
    expect(events).toEqual(GOOD_EVENTS);
  });

  it("skips a fallback whose model the vendor no longer lists and asks the next one", async () => {
    vi.useFakeTimers();
    const factory = vi.fn<ProviderFactory>(() => makeProvider("openai", GOOD_EVENTS));
    const chain: FallbackChainEntry[] = [
      { provider: "openai", model: "gone-model" },
      { provider: "openai", model: "listed-model" },
    ];
    const provider = new FallbackProvider(
      makeThrowingProvider("claude", new Error("500 internal server error")), chain, getApiKey, factory,
      { getRetiredModelId: ({ model }) => model === "gone-model" ? model : undefined },
    );

    const pending = collect(provider.streamTurn(BASE_PARAMS));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual(GOOD_EVENTS);
    expect(factory.mock.calls.map(([request]) => request.model)).toEqual(["listed-model"]);
  });

  it("does not persist scoped status callbacks onto later plain provider calls", async () => {
    vi.useFakeTimers();
    const statuses: unknown[] = [];
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: vi.fn(async function* () {
        yield { type: "error" as const, error: "500 internal server error", classification: "network" };
      }),
    };
    const fallbackProvider = makeProvider("openai", GOOD_EVENTS);
    const factory: ProviderFactory = vi.fn(() => fallbackProvider);
    const provider = new FallbackProvider(primary, CHAIN, getApiKey, factory);

    const scoped = collect(provider.streamTurnWithCallbacks(BASE_PARAMS, {
      onStatus: (status) => statuses.push(status),
    }));
    await vi.advanceTimersByTimeAsync(5_000);
    await scoped;
    const scopedStatusCount = statuses.length;
    expect(scopedStatusCount).toBeGreaterThan(0);

    const plain = collect(provider.streamTurn(BASE_PARAMS));
    await vi.advanceTimersByTimeAsync(5_000);
    await plain;

    expect(statuses).toHaveLength(scopedStatusCount);
  });
});

describe("(c) auth error → no fallback, re-throws", () => {
  it("error event with classification=api-key is yielded as-is (not retried)", async () => {
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "401 unauthorized", classification: "api-key" };
      },
    };
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    const events = await collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", classification: "api-key" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("a proxy that needs a password is reported at once instead of five times", async () => {
    const primary: LLMProvider = {
      vendor: "claude",
      streamTurn: async function* () {
        yield { type: "error" as const, error: "Cannot connect to API: the configured proxy http://proxy.test:8080 asks for a password that Ave does not have", classification: "network" };
      },
    };
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    const events = await collect(
      streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", classification: "network" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("thrown error matching 401 pattern is re-thrown without fallback", async () => {
    const primary = makeThrowingProvider("claude", new Error("401 unauthorized"));
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    await expect(
      collect(streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory)),
    ).rejects.toThrow("401 unauthorized");

    expect(factory).not.toHaveBeenCalled();
  });

  it("configuration errors such as missing baseUrl are not retried", async () => {
    const primary = makeThrowingProvider(
      "azure-foundry",
      new Error("VercelUnifiedProvider(azure-foundry): baseUrl is required"),
    );
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    await expect(
      collect(streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory)),
    ).rejects.toThrow("baseUrl is required");

    expect(factory).not.toHaveBeenCalled();
  });
});

describe("(d) AbortError → no fallback, re-throws (user cancel sacred)", () => {
  it("AbortError is never retried", async () => {
    const abortErr = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const primary = makeThrowingProvider("claude", abortErr);
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    await expect(
      collect(streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory)),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(factory).not.toHaveBeenCalled();
  });

  it("does not retry or fallback when the request is aborted before a delayed retryable error arrives", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: vi.fn(async function* () {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        yield { type: "error" as const, error: "The operation was aborted", classification: "network" };
      }),
    };
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));
    const params = { ...BASE_PARAMS, abortSignal: controller.signal };

    const pending = expect(
      collect(streamWithFallback(primary, params, CHAIN, getApiKey, factory)),
    ).rejects.toMatchObject({ name: "AbortError" });

    await vi.advanceTimersByTimeAsync(1_200);
    controller.abort();
    await vi.advanceTimersByTimeAsync(300);
    await pending;

    expect(primary.streamTurn).toHaveBeenCalledTimes(1);
    expect(factory).not.toHaveBeenCalled();
  });
});

describe("(e) all chain exhausted → throws last error", () => {
  it.each([
    { scenario: "no fallback", expectedAttempts: 0, confirmed: true },
    { scenario: "another 503", expectedAttempts: 5, confirmed: true },
    { scenario: "429 then retired", expectedAttempts: 2, confirmed: false },
  ])("checks the whole chain before confirming a 503 ($scenario)", async ({ scenario, expectedAttempts, confirmed }) => {
    vi.useFakeTimers();
    const unavailable = {
      type: "error", error: "overloaded",
      providerError: { origin: "provider", statusCode: 503, isRetryable: true, messagePreview: "overloaded" },
    } as const;
    let attempts = 0;
    const fallback: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        attempts++;
        if (scenario === "another 503") yield unavailable;
        else if (attempts === 1) yield {
          type: "error", error: "rate limit", classification: "rate-limit",
          providerError: { origin: "provider", statusCode: 429, isRetryable: true, messagePreview: "rate limit" },
        };
        else throw new RetiredModelError("fallback-model");
      },
    };
    const pending = collect(streamWithFallback(
      makeProvider("claude", [unavailable]), BASE_PARAMS, scenario === "no fallback" ? [] : CHAIN, getApiKey, () => fallback,
    )).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const failure = await pending;
    if (!(failure instanceof RetryableStreamEventError)) throw new Error("Expected a retryable failure", { cause: failure });
    expect(failure.event).toMatchObject(unavailable);
    expect(attempts).toBe(expectedAttempts);
    expect(confirmedUnavailable(failure.event)).toBe(confirmed);
    expect(unavailable).not.toHaveProperty("uncertainPriorAttempt");
  });

  it("throws when every entry in the chain fails", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "connection refused", classification: "network" };
      },
    };
    const alsoFailing: LLMProvider = {
      vendor: "openai" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "second failure", classification: "network" };
      },
    };
    const factory: ProviderFactory = vi.fn(() => alsoFailing);

    const pending = expect(
      collect(streamWithFallback(primary, BASE_PARAMS, CHAIN, getApiKey, factory)),
    ).rejects.toThrow("second failure");
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
  });

  it("throws with no chain — just primary failure", async () => {
    vi.useFakeTimers();
    const primary: LLMProvider = {
      vendor: "claude" as any,
      streamTurn: async function* () {
        yield { type: "error" as const, error: "network error", classification: "network" };
      },
    };

    const pending = expect(
      collect(streamWithFallback(primary, BASE_PARAMS, [], getApiKey)),
    ).rejects.toThrow("network error");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
  });
});

describe("(f) conversation position decides which fallback routes may serve", () => {
  const failingPrimary = (): LLMProvider => ({
    vendor: "claude",
    streamTurn: async function* () {
      yield { type: "error" as const, error: "503 service unavailable", classification: "network" };
    },
  });
  const committedTurn = [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: "", toolCalls: [{ id: "t1", name: "read_file", input: {} }] },
    { role: "tool_result" as const, toolUseId: "t1", content: "ok" },
  ];
  const compacted = [
    { role: "user" as const, content: "summary", meta: { compactBoundary: true, compactNum: 1 } },
    { role: "user" as const, content: "next" },
  ];

  it("falls back through the whole chain before the first model turn is committed", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));
    const onFallback = vi.fn();

    const pending = collect(streamWithFallback(failingPrimary(), BASE_PARAMS, CHAIN, getApiKey, factory, { onFallback }));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual(GOOD_EVENTS);
    expect(factory).toHaveBeenCalledOnce();
    expect(onFallback).toHaveBeenCalledWith("claude/primary-model", "openai/fallback-model");
  });

  it("errors without switching mid-conversation when no entry is marked for mid-conversation use", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));
    const onFallback = vi.fn();

    const pending = expect(collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages: committedTurn }, CHAIN, getApiKey, factory, { onFallback },
    ))).rejects.toThrow("503 service unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(factory).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it.each([
    ["a host stream-error notice", { role: "assistant" as const, content: "Request failed", meta: { systemNotice: "stream-error" as const } }],
    ["a host context-error notice", { role: "assistant" as const, content: "Context too long", meta: { systemNotice: "context-error" as const } }],
    ["an empty interrupted row", { role: "assistant" as const, content: "", meta: { interrupted: true } }],
  ])("does not count %s as a committed model turn", async (_label, hostRow) => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));
    const messages = [{ role: "user" as const, content: "hi" }, hostRow, { role: "user" as const, content: "again" }];

    const pending = collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages }, CHAIN, getApiKey, factory, { onFallback: vi.fn() },
    ));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual(GOOD_EVENTS);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("counts an interrupted row that carries partial model output as a committed model turn", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));
    const messages = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "", thought: "partial reasoning", meta: { interrupted: true } },
      { role: "user" as const, content: "again" },
    ];

    const pending = expect(collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages }, CHAIN, getApiKey, factory, { onFallback: vi.fn() },
    ))).rejects.toThrow("503 service unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(factory).not.toHaveBeenCalled();
  });

  it("treats a compacted history as mid-conversation", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("openai", GOOD_EVENTS));

    const pending = expect(collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages: compacted }, CHAIN, getApiKey, factory,
    ))).rejects.toThrow("503 service unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(factory).not.toHaveBeenCalled();
  });

  it("does not switch mid-conversation where the caller cannot show the switch", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("gemini", GOOD_EVENTS));
    const chain: FallbackChainEntry[] = [{ provider: "gemini", model: "marked-model", midConversation: true }];

    const pending = expect(collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages: committedTurn }, chain, getApiKey, factory, { onStatus: vi.fn() },
    ))).rejects.toThrow("503 service unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(factory).not.toHaveBeenCalled();
  });

  it("switches mid-conversation only to the entry the user marked, and announces the switch", async () => {
    vi.useFakeTimers();
    const factory: ProviderFactory = vi.fn(() => makeProvider("gemini", GOOD_EVENTS));
    const onFallback = vi.fn();
    const chain: FallbackChainEntry[] = [
      { provider: "openai", model: "unmarked-model" },
      { provider: "gemini", model: "marked-model", midConversation: true },
    ];

    const pending = collect(streamWithFallback(
      failingPrimary(), { ...BASE_PARAMS, messages: committedTurn }, chain, getApiKey, factory, { onFallback },
    ));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual(GOOD_EVENTS);
    expect(factory).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ vendor: "gemini", model: "marked-model" }));
    expect(onFallback).toHaveBeenCalledWith("claude/primary-model", "gemini/marked-model");
  });
});
