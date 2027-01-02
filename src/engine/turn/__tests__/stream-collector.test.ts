import { TOO_LONG_REFUSALS } from "../../__tests__/support/too-long-refusals.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LLMProvider, StreamEvent, StreamTurnParams } from "../../llm/types.js";
import { collectActiveRuntimeRoundStream, collectRoundStream } from "../stream-collector.js";
import { VercelUnifiedProvider } from "../../llm/vercel/adapter.js";
import { FallbackProvider } from "../../llm/vercel/fallback-chain.js";
import { RetiredModelError } from "../../llm/retired-model-error.js";
import { classifyProviderError } from "../../llm/error-classifier.js";
import { getLocale, setLocale } from "../../../i18n/index.js";
import { noRetirementEvidence } from "../../llm/model-wire-gate.js";
import { APICallError, RetryError } from "ai";
import { extractProviderErrorDiagnostics, providerErrorMessage } from "../../llm/provider-error-diagnostics.js";

const initialLocale = getLocale();
afterEach(() => setLocale(initialLocale));

const LLM_SETTINGS = {
  streamSmoothing: "none" as const,
  enableThinking: false,
  thinkingBudgetTokens: 0,
};

class ScriptedProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  lastParams: StreamTurnParams | null = null;
  constructor(private readonly events: readonly StreamEvent[]) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lastParams = params;
    yield* this.events;
  }
}

class SubscriptionCapturingProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  readonly subscriptionRuntime = { kind: "subscription", provider: "codex" } as const;
  lastParams: StreamTurnParams | null = null;

  constructor(private readonly events: readonly StreamEvent[]) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lastParams = params;
    yield* this.events;
  }
}

async function collect(events: readonly StreamEvent[]) {
  return collectRoundStream({
    provider: new ScriptedProvider(events),
    model: "test-model",
    systemPrompt: "system",
    messages: [],
    toolSchemas: [],
    llmSettings: LLM_SETTINGS,
  });
}

describe("image capability refusal", () => {
  it.each([
    ["en", "Images in this conversation cannot be sent to the selected model. Switch to an image-capable model, or start a new conversation without images. If this custom model supports images, set Image input to Supported under Settings → Model → Image input."],
    ["ko", "대화에 포함된 이미지를 선택한 모델로 보낼 수 없습니다. 이미지를 받는 모델로 바꾸거나, 이미지가 없는 새 대화를 시작해 주세요. 이 사용자 지정 모델이 이미지를 지원한다면 설정 → 모델 → 이미지 입력에서 이미지 입력을 지원으로 설정해 주세요."],
  ] as const)("localizes retained-image recovery in %s", async (locale, userMessage) => {
    setLocale(locale);
    const fetchResponse = vi.fn<typeof fetch>();
    const result = await collectRoundStream({
      provider: new VercelUnifiedProvider("openai", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence }),
      model: "gpt-4", systemPrompt: "Describe the image.", toolSchemas: [], llmSettings: LLM_SETTINGS,
      // A user-authored image is still refused; tool-result images are withheld as text at the wire instead.
      messages: [
        { role: "user", content: [{ type: "image", image: "data:image/png;base64,QUJD", mimeType: "image/png" }] },
        { role: "assistant", content: "It is a picture." },
        { role: "user", content: "Describe it." },
      ],
    });
    expect(fetchResponse).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "stream_error", classification: "model", userMessage });
    expect(result).not.toHaveProperty("toolCalls");
  });
});

describe("declined provider round", () => {
  function declinedStream(partialText: string | null): string {
    const events = [
      { type: "message_start", message: { id: "response", model: "fixture", role: "assistant", usage: { input_tokens: 1 } } },
      ...(partialText === null ? [] : [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: partialText } },
        { type: "content_block_stop", index: 0 },
      ]),
      { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  }

  it.each([
    ["en", null, "The model declined to answer, or the provider's filter stopped the answer, so nothing from this response was kept. Rephrase the request or start a new conversation to try again."],
    ["ko", "partial answer", "모델이 답변을 거절했거나 제공자의 필터가 답변을 중단해 이번 응답은 저장하지 않았습니다. 다시 시도하려면 요청을 바꿔 쓰거나 새 대화를 시작해 주세요."],
  ] as const)("reports the decline in %s without keeping output or retrying (partial: %s)", async (locale, partialText, userMessage) => {
    setLocale(locale);
    const fetchResponse = vi.fn<typeof fetch>(async () => new Response(declinedStream(partialText), {
      headers: { "content-type": "text/event-stream" },
    }));
    const adapter = new VercelUnifiedProvider("claude", "fixture-key", "https://provider.invalid/v1", fetchResponse, { getRetiredModelId: noRetirementEvidence });
    const result = await collectRoundStream({
      provider: new FallbackProvider(adapter, [], () => "fixture-key"),
      model: "fixture-model", systemPrompt: "", toolSchemas: [], llmSettings: LLM_SETTINGS,
      messages: [{ role: "user", content: "Answer." }],
    });
    expect(fetchResponse).toHaveBeenCalledOnce();
    expect(result).toEqual({
      kind: "stream_error",
      classification: "refusal",
      userMessage,
      providerError: expect.objectContaining({ classification: "refusal" }),
      // The decline is billed; its usage still reaches the turn total.
      usage: expect.objectContaining({ inputTokens: 1, outputTokens: 1 }),
    });
  });
});

describe("provider failure presentation", () => {
  it.each((["en", "ko"] as const).flatMap(locale =>
    (["event", "throw"] as const).flatMap(delivery =>
      ["401 unauthorized", "429 rate_limit", "404 model_not_found", "fetch failed", "Model fixture is unavailable"].map(raw => ({ locale, delivery, raw })))),
  )("preserves the complete classified message for $locale $delivery $raw", async ({ locale, delivery, raw }) => {
    setLocale(locale);
    const classified = classifyProviderError(raw);
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        if (delivery === "throw") throw new Error(raw);
        yield { type: "error", error: raw };
      },
    };
    const result = await collectRoundStream({ provider, model: "test-model", systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
    expect(result).toMatchObject({ kind: "stream_error", classification: classified.category, userMessage: classified.userMessage });
    expect(classified.rawError).toBe(raw);
  });
});

describe("provider reason behind a retry wrapper", () => {
  it("keeps a verified provider 503 across fallback exhaustion", async () => {
    const adapter = new ScriptedProvider([{
      type: "error", error: "overloaded",
      providerError: { origin: "provider", statusCode: 503, isRetryable: true, messagePreview: "overloaded" },
    }]);
    const provider = new FallbackProvider(adapter, [], () => "fixture-key");
    vi.useFakeTimers();
    try {
      const pending = collectRoundStream({ provider, model: "test-model", systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ kind: "stream_error", unavailableBeforeOutput: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["429 first", "429 last", "429 between", "unconfirmed", "usage"])("does not treat mixed attempts as a clean refusal (%s)", async scenario => {
    let attempts = 0;
    const adapter: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        const initial = ++attempts === 1;
        if (initial && scenario === "unconfirmed") throw new Error("unconfirmed");
        const limited = (scenario === "429 first" && initial)
          || (scenario === "429 between" && attempts === 2)
          || (scenario === "429 last" && !initial);
        yield {
          type: "error", error: "overloaded",
          providerError: { origin: "provider", statusCode: limited ? 429 : 503, isRetryable: true, messagePreview: "overloaded" },
          ...(initial && scenario === "usage" ? { usage: { inputTokens: 1, outputTokens: 0 } } : {}),
        };
      },
    };
    const provider = new FallbackProvider(adapter, [], () => "fixture-key");
    vi.useFakeTimers();
    try {
      const pending = collectRoundStream({ provider, model: "test-model", systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(attempts).toBeGreaterThan(1);
      expect(result.kind).toBe("stream_error");
      expect(result).not.toHaveProperty("unavailableBeforeOutput");
    } finally {
      vi.useRealTimers();
    }
  });

  /** The shape OpenRouter returned on 429: a generic top-level message, the upstream reason in `metadata.raw`. */
  function rateLimitedAfterRetries(): RetryError {
    const lastError = new APICallError({
      message: "Provider returned error", url: "https://gateway.example.test/v1/chat/completions", requestBodyValues: {},
      statusCode: 429, isRetryable: true,
      responseBody: JSON.stringify({
        error: { message: "Provider returned error", code: 429,
          metadata: { raw: "fixture-model is temporarily rate-limited upstream. Please retry shortly.", provider_name: "Fixture" } },
        user_id: "user_fixture",
      }),
    });
    return new RetryError({ message: "Failed after 3 attempts. Last error: Provider returned error", reason: "maxRetriesExceeded", errors: [lastError, lastError, lastError] });
  }

  it.each((["en", "ko"] as const).flatMap(locale => (["event", "throw", "fallback chain"] as const).map(delivery => ({ locale, delivery }))))(
    "names the upstream rate-limit reason for $locale $delivery", async ({ locale, delivery }) => {
      setLocale(locale);
      const err = rateLimitedAfterRetries();
      // The adapter turns a stream error part into this event.
      const adapter: LLMProvider = {
        vendor: "openai",
        async *streamTurn() {
          if (delivery === "throw") throw err;
          yield { type: "error", error: providerErrorMessage(err), providerError: extractProviderErrorDiagnostics(err) };
        },
      };
      // The chat path retries a retryable event and then throws what it kept.
      const provider = delivery === "fallback chain" ? new FallbackProvider(adapter, [], () => "fixture-key") : adapter;
      vi.useFakeTimers();
      const pending = collectRoundStream({ provider, model: "test-model", systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      vi.useRealTimers();
      expect(result).toMatchObject({
        kind: "stream_error",
        classification: "unknown",
        userMessage: locale === "ko"
          ? "프로바이더가 요청 한도로 거절했습니다 — 잠시 후 다시 시도하세요. 프로바이더 메시지: fixture-model is temporarily rate-limited upstream. Please retry shortly."
          : "The provider refused the request for a rate limit — retry shortly. Provider message: fixture-model is temporarily rate-limited upstream. Please retry shortly.",
      });
      expect(result.kind === "stream_error" ? result.userMessage : "").not.toContain("user_fixture");
    });

  it.each([
    ["ko", "Upstream stopped", "오류가 발생했습니다: Upstream stopped"],
    ["en", "Upstream stopped", "An error occurred: Upstream stopped"],
    ["ko", "fetch failed", undefined],
    ["en", "fetch failed", undefined],
  ] as const)("shows a repeated failure once classified (%s, %s)", async (locale, message, expected) => {
    setLocale(locale);
    const shown = classifyProviderError(message).userMessage;
    // The adapter's event: `error` is already the classified text, the preview is the provider's own.
    const adapter: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        yield { type: "error", error: shown, providerError: { origin: "unknown", messagePreview: message } };
      },
    };
    vi.useFakeTimers();
    try {
      const pending = collectRoundStream({ provider: new FallbackProvider(adapter, [], () => "fixture-key"), model: "test-model",
        systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ kind: "stream_error", userMessage: expected ?? shown });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the provider's own message when the failure is not a rate limit", async () => {
    setLocale("en");
    const err = new APICallError({
      message: "Bad Request", url: "https://gateway.example.test/v1/chat/completions", requestBodyValues: {},
      statusCode: 400, isRetryable: false,
      responseBody: JSON.stringify({ error: { message: "tools are not supported by fixture-model", code: 400 } }),
    });
    const provider: LLMProvider = { vendor: "openai", streamTurn: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }) }) };
    const result = await collectRoundStream({ provider, model: "test-model", systemPrompt: "", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS });
    expect(result).toMatchObject({ kind: "stream_error", userMessage: "An error occurred: tools are not supported by fixture-model" });
  });
});

describe("provider completion boundary", () => {
  it.each([
    ["en", "subscription-model-not-supported", "model", "The selected model could not be found. Please check the model in your settings."],
    ["en", "subscription-runtime-unauthenticated", "unknown", "The subscription runtime publisher could not be verified. Follow the official setup guide to verify or reinstall it, then check again."],
    ["ko", "subscription-runtime-unauthenticated", "unknown", "구독 실행 환경의 배포자를 확인할 수 없습니다. 공식 설치 안내에 따라 서명을 확인하거나 다시 설치한 뒤 다시 확인하세요."],
    ["ko", "subscription-model-not-supported", "model", "선택한 모델을 찾을 수 없습니다. 설정에서 모델을 확인해주세요."],
    ["en", "subscription-runtime-native-required", "unknown", "This subscription needs the provider's native program, not its npm package. For Claude Code, run claude install or use its official installer; for Kimi Code, use its official installer and choose the new file. Then remove the npm copy and check again."],
    ["en", "subscription-runtime-release-metadata-unavailable", "unknown", "The subscription runtime release could not be verified: on Linux, Ave checks Anthropic's signed release manifest from downloads.claude.ai, and that host could not be reached. Allow HTTPS access to downloads.claude.ai (directly or through the system proxy), then check again. Verification has no offline bypass."],
    ["ko", "subscription-runtime-release-metadata-unavailable", "unknown", "구독 실행 환경의 릴리스를 확인하지 못했습니다. Linux에서는 downloads.claude.ai에서 Anthropic이 서명한 릴리스 매니페스트를 받아 확인하는데, 이 호스트에 연결할 수 없었습니다. downloads.claude.ai로의 HTTPS 연결(직접 또는 시스템 프록시 경유)을 허용한 뒤 다시 확인하세요. 오프라인으로 확인을 건너뛰는 방법은 없습니다."],
    ["ko", "subscription-runtime-native-required", "unknown", "이 구독에는 npm 패키지가 아니라 제공사의 네이티브 프로그램이 필요합니다. Claude Code는 claude install 또는 공식 설치 프로그램으로 설치하고, Kimi Code는 공식 설치 프로그램으로 설치한 뒤 새 파일을 선택하세요. 그다음 npm으로 설치한 복사본을 제거하고 다시 확인하세요."],
    ["en", "subscription-runtime-incompatible", "unknown", "The installed CLI answered in a way this version of Ave does not accept, so Ave stopped. Trying again will not help. Update Ave and the CLI, or choose another provider in Settings."],
    ["en", "subscription-sign-in-rejected", "unknown", "The subscription service rejected the sign-in. Open Settings, sign in to the subscription again, and check that the account and plan are active."],
    ["en", "subscription-usage-limit", "rate-limit", "The usage limit of your subscription is reached, or its billing needs attention. Wait until the limit resets, check the account, or choose another provider in Settings."],
    ["ko", "subscription-runtime-incompatible", "unknown", "설치된 CLI의 응답 형식을 이 버전의 Ave가 받아들이지 못해 중단했습니다. 다시 시도해도 해결되지 않습니다. Ave와 CLI를 업데이트하거나 설정에서 다른 제공자를 선택하세요."],
    ["ko", "subscription-sign-in-rejected", "unknown", "구독 서비스가 로그인을 거부했습니다. 설정에서 구독에 다시 로그인하고, 계정과 요금제가 활성 상태인지 확인하세요."],
    ["ko", "subscription-usage-limit", "rate-limit", "구독 사용 한도에 도달했거나 결제 확인이 필요합니다. 한도가 초기화될 때까지 기다리거나, 계정을 확인하거나, 설정에서 다른 제공자를 선택하세요."],
    ["en", "subscription-model-changed", "unknown", "Claude wanted to continue this answer with another model, and Ave does not change your model on its own. Rephrase the request or choose another model, then send it again."],
    ["ko", "subscription-model-changed", "unknown", "Claude가 다른 모델로 답변을 이어가려 했지만 Ave는 모델을 임의로 바꾸지 않습니다. 요청을 바꿔 쓰거나 다른 모델을 선택한 뒤 다시 보내세요."],
  ] as const)("localizes %s %s without exposing diagnostics", async (locale, code, classification, userMessage) => {
    setLocale(locale);
    const result = await collectRoundStream({
      provider: new SubscriptionCapturingProvider([{
        type: "error", error: code,
        providerError: { origin: "unknown", providerCode: code,
          messagePreview: "private runtime diagnostic", isRetryable: false },
      }]),
      model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS,
    });
    expect(result).toMatchObject({ kind: "stream_error", classification, userMessage });
  });

  it.each(Object.entries(TOO_LONG_REFUSALS))("reads a refusal as too long from its %s", async (_name, refusal) => {
    const collectAfter = (...before: StreamEvent[]) => collectRoundStream({
      provider: new SubscriptionCapturingProvider([...before, refusal]),
      model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS,
    });
    expect(await collectAfter()).toMatchObject({ kind: "context_error", began: false });
    expect(await collectAfter({ type: "text_delta", text: "Half" })).toMatchObject({ kind: "context_error", began: true });
  });

  it("does not take a number inside an identifier for the size status", async () => {
    const result = await collectRoundStream({
      provider: new SubscriptionCapturingProvider([{ type: "error", error: "Upstream failed (request req_84139f)" }]),
      model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS,
    });
    expect(result).toMatchObject({ kind: "stream_error" });
  });

  it.each([
    [undefined, "Per-minute rate limit exceeded"], [90, "Try again in about 2 min."],
  ])("names the rate limit of a subscription that is still there after the repeats (named wait: %s s)", async (retryAfterSeconds, text) => {
    setLocale("en");
    const result = await collectRoundStream({
      provider: new SubscriptionCapturingProvider([{
        type: "error", error: "Subscription runtime could not complete.",
        providerError: { origin: "provider", providerCode: "subscription-rate-limit", classification: "rate-limit",
          messagePreview: "subscription runtime rate limit", rateLimit: { kind: "unknown", ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } },
      }]),
      model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [], llmSettings: LLM_SETTINGS,
    });
    expect(result).toMatchObject({ kind: "stream_error", classification: "rate-limit", userMessage: expect.stringContaining(text) });
  });

  it.each(["started", "cancelled", "runtime-switched"] as const)(
    "records dispatch only after the guards pass: %s", async (state) => {
      const provider = new ScriptedProvider([{ type: "message_complete", stopReason: "end_turn" }]);
      const controller = new AbortController();
      if (state === "cancelled") controller.abort();
      const onRequestStarted = vi.fn();
      await collectActiveRuntimeRoundStream({ provider, model: "test-model", systemPrompt: "system", messages: [],
        toolSchemas: [], llmSettings: LLM_SETTINGS, abortSignal: controller.signal, onRequestStarted },
        {
          getLlm: () => ({ activeChatRuntime: state === "runtime-switched"
            ? { kind: "subscription", provider: "codex", model: "gpt-5.5-codex" }
            : { kind: "api" } }),
          onMismatch: () => {},
        });
      expect(onRequestStarted).toHaveBeenCalledTimes(state === "started" ? 1 : 0);
      expect(provider.lastParams === null).toBe(state !== "started");
    },
  );

  it("blocks a cached API provider when the saved route retires before dispatch", async () => {
    const provider = new ScriptedProvider([{ type: "message_complete", stopReason: "end_turn" }]);
    const onRuntimeMismatch = vi.fn();
    const activeLlm = {
      activeChatRuntime: { kind: "api" },
      retiredProvider: { vendor: "openai", model: "test-model", reason: "unlisted" },
    } as const;
    const result = await collectActiveRuntimeRoundStream({
      provider, model: "test-model", systemPrompt: "system", messages: [],
      toolSchemas: [], llmSettings: LLM_SETTINGS,
    }, { getLlm: () => activeLlm, onMismatch: onRuntimeMismatch });
    expect(result.kind).toBe("interrupted");
    expect(onRuntimeMismatch).toHaveBeenCalledOnce();
    expect(provider.lastParams).toBeNull();
  });

  it.each([
    ["en", "test-model is retired"],
    ["ko", "test-model 모델은 더 이상 제공되지 않습니다"],
  ] as const)("names retirement after dispatch in %s", async (locale, userMessage) => {
    setLocale(locale);
    const provider: LLMProvider = {
      vendor: "openai",
      streamTurn: () => { throw new RetiredModelError("test-model"); },
    };

    await expect(collectRoundStream({
      provider, model: "test-model", systemPrompt: "system", messages: [],
      toolSchemas: [], llmSettings: LLM_SETTINGS,
    })).resolves.toMatchObject({
      kind: "stream_error", classification: "model", userMessage,
      providerError: { providerCode: "model-retired" },
    });
  });

  it.each<{ label: string; events: StreamEvent[] }>([
    { label: "empty stream", events: [] },
    { label: "partial text", events: [{ type: "text_delta", text: "partial-response" }] },
    { label: "reasoning only", events: [{ type: "reasoning_delta", text: "private-thought" }] },
    {
      label: "tool call",
      events: [{ type: "tool_call", id: "pending-call", name: "bash", input: { command: "pwd" } }],
    },
  ])("rejects EOF after $label without committing a successful round", async ({ events }) => {
    const result = await collect(events);

    expect(result).toMatchObject({
      kind: "stream_error",
      classification: "unknown",
      providerError: { messagePreview: "model stream ended without message_complete" },
    });
    expect(result).not.toHaveProperty("toolCalls");
    expect(result).not.toHaveProperty("stopReason");
    expect(JSON.stringify(result)).not.toMatch(/partial-response|private-thought/);
  });

  it("accepts an explicitly completed empty response", async () => {
    expect(await collect([{ type: "message_complete", stopReason: "end_turn" }])).toMatchObject({
      kind: "ok", text: "", thought: "", toolCalls: [], stopReason: "end_turn",
    });
  });

  it("keeps caller cancellation distinct from unexpected provider termination", async () => {
    const controller = new AbortController();
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        yield { type: "text_delta", text: "visible-prefix" };
        controller.abort();
      },
    };
    expect(await collectRoundStream({
      provider, model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [],
      llmSettings: LLM_SETTINGS, abortSignal: controller.signal,
    })).toEqual({ kind: "interrupted", text: "visible-prefix" });
  });

  it("reports an unsolicited provider abort as a stream error", async () => {
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        yield { type: "text_delta", text: "visible-prefix" };
        throw new DOMException("Provider request aborted unexpectedly", "AbortError");
      },
    };
    expect(await collectRoundStream({
      provider, model: "test-model", systemPrompt: "system", messages: [], toolSchemas: [],
      llmSettings: LLM_SETTINGS,
    })).toMatchObject({ kind: "stream_error" });
  });
});

describe("collectRoundStream tool call IDs", () => {
  it("forwards thinking controls to a marked subscription runtime", async () => {
    const provider = new SubscriptionCapturingProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);

    await collectRoundStream({
      provider,
      model: "subscription-model",
      systemPrompt: "subscription-system",
      messages: [],
      toolSchemas: [],
      llmSettings: {
        streamSmoothing: "none",
        enableThinking: true,
        thinkingBudgetTokens: 10_000,
      },
    });

    expect(provider.lastParams).toMatchObject({
      enableThinking: true,
      thinkingBudgetTokens: 10_000,
    });
  });

  it.each([
    ["empty", ""],
    ["over UTF-8 byte limit", "😀".repeat(65)],
    ["NUL", "raw-secret\u0000invalid-id"],
    ["C0", "raw-secret\ninvalid-id"],
    ["C1", "raw-secret\u0085invalid-id"],
  ])("rejects an %s ID without exposing it or tool input", async (_label, id) => {
    const result = await collect([
      {
        type: "tool_call",
        id,
        name: "bash",
        input: { command: "raw-secret-tool-input" },
      },
      { type: "message_complete", stopReason: "tool_use" },
    ]);

    expect(result).toMatchObject({
      kind: "stream_error",
      classification: "unknown",
      providerError: {
        messagePreview: "invalid tool_call id in assistant response",
      },
    });
    expect(JSON.stringify(result)).not.toContain("raw-secret");
    expect(result).not.toHaveProperty("toolCalls");
  });

  it("accepts a valid tool event from a subscription runtime", async () => {
    const provider = new SubscriptionCapturingProvider([
      {
        type: "tool_call",
        id: "subscription-tool",
        name: "read_file",
        input: { path: "src/index.ts" },
      },
      { type: "message_complete", stopReason: "tool_use" },
    ]);

    const result = await collectRoundStream({
      provider,
      model: "subscription-model",
      systemPrompt: "subscription-system",
      messages: [],
      toolSchemas: [],
      llmSettings: LLM_SETTINGS,
    });

    expect(result).toMatchObject({
      kind: "ok",
      stopReason: "tool_use",
      toolCalls: [{
        id: "subscription-tool",
        name: "read_file",
        input: { path: "src/index.ts" },
      }],
    });
  });

  it("accepts a distinct ID at exactly 256 UTF-8 bytes", async () => {
    const id = "😀".repeat(64);
    const result = await collect([
      { type: "tool_call", id, name: "read_file", input: { path: "one" } },
      { type: "message_complete", stopReason: "tool_use" },
    ]);

    expect(result).toMatchObject({
      kind: "ok",
      toolCalls: [{ id, name: "read_file", input: { path: "one" } }],
    });
  });

  it("rejects duplicate IDs without exposing tool inputs in diagnostics", async () => {
    const secret = "raw-secret-tool-input";
    const result = await collect([
      { type: "tool_call", id: "duplicate", name: "read_file", input: { path: "safe" } },
      { type: "tool_call", id: "duplicate", name: "bash", input: { command: secret } },
      { type: "message_complete", stopReason: "tool_use" },
    ]);

    expect(result).toMatchObject({
      kind: "stream_error",
      classification: "unknown",
      providerError: {
        origin: "unknown",
        classification: "unknown",
        messagePreview: "duplicate tool_call id in one assistant response",
      },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result).not.toHaveProperty("toolCalls");
  });

  it("preserves distinct tool calls in provider order", async () => {
    const result = await collect([
      { type: "tool_call", id: "first", name: "read_file", input: { path: "one" } },
      { type: "tool_call", id: "second", name: "bash", input: { command: "pwd" } },
      { type: "message_complete", stopReason: "tool_use" },
    ]);

    expect(result).toMatchObject({
      kind: "ok",
      stopReason: "tool_use",
      toolCalls: [
        { id: "first", name: "read_file", input: { path: "one" } },
        { id: "second", name: "bash", input: { command: "pwd" } },
      ],
    });
  });
});
describe("per-vendor output ceiling", () => {
  // Gateways may reserve credit against maximum output; a request ceiling can make capped keys usable.
  it("forwards a configured ceiling to the provider", async () => {
    const provider = new ScriptedProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await collectRoundStream({
      provider,
      model: "test-model",
      systemPrompt: "system",
      messages: [],
      toolSchemas: [],
      llmSettings: { ...LLM_SETTINGS, outputTokenLimit: 2048 },
    });
    expect(provider.lastParams?.outputTokenLimit).toBe(2048);
  });

  it("sends nothing when no ceiling is configured", async () => {
    const provider = new ScriptedProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await collectRoundStream({
      provider,
      model: "test-model",
      systemPrompt: "system",
      messages: [],
      toolSchemas: [],
      llmSettings: LLM_SETTINGS,
    });
    expect(provider.lastParams).not.toHaveProperty("outputTokenLimit");
  });
});
