import { describe, expect, it } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import { finalizeAfterRoundCap } from "../turn/query-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams,
} from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { BACKGROUND_OUTPUT_ROOM_TOKENS, MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT } from "../llm/output-token-limit.js";
import { generateTextForRoute, generateTextOnCachedPrefix } from "../turn/provider.js";
import { getPreflightThreshold, getSummaryOutputLimit } from "../../shared/context-budget.js";
import { budgetTokens, estimateTokens } from "../../shared/token-estimate.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

class FakeProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  lastParams: StreamTurnParams | null = null;

  constructor(private readonly events: StreamEvent[]) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lastParams = params;
    yield* this.events;
  }
}
class SubscriptionFakeProvider extends FakeProvider {
  readonly subscriptionRuntime = { kind: "subscription", provider: "codex" } as const;
}

class OutputCapAbortProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  lastParams: StreamTurnParams | null = null;
  streamClosed = false;
  observedOutputLimitAbort = false;

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lastParams = params;
    try {
      yield { type: "text_delta", text: "bounded output ".repeat(120) };
      yield { type: "message_complete", stopReason: "end_turn" };
    } finally {
      this.streamClosed = true;
      this.observedOutputLimitAbort = params.abortSignal?.aborted === true;
      if (this.observedOutputLimitAbort) {
        throw new Error("transport aborted at output cap");
      }
    }
  }
}

class CallerAbortProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  lastParams: StreamTurnParams | null = null;

  constructor(private readonly callerAbort: AbortController) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lastParams = params;
    yield { type: "text_delta", text: "first" };
    this.callerAbort.abort();
    yield { type: "text_delta", text: "must-not-return" };
  }
}

function buildLoop(
  provider: LLMProvider | null,
  activeChatRuntime: { kind: "api" } | { kind: "subscription"; provider: "codex"; model?: string } = { kind: "api" },
): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  const llm = { ...fakeLlmSettings({ model: "gpt-5.4-mini" }), activeChatRuntime };
  const loop = new ConversationLoop({
    settingsService: {
      get: () => llm,
      getSecret: () => "test-key",
    },
    systemPromptBuilder: { build: () => "system" },
    toolRegistry,
    memoryManager: { sessions: { saveSession: () => {}, listSessions: () => [] } },
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  (loop as { provider: LLMProvider | null }).provider = provider;
  return loop;
}

describe("ConversationLoop.generateText", () => {
  it("provider가 설정되지 않은 경우 명시적 에러를 던진다", async () => {
    const loop = buildLoop(null);
    await expect(loop.generateText("hello")).rejects.toThrow(
      "LLM provider not configured",
    );
  });

  it("text_delta 이벤트들을 집계해 문자열로 반환한다", async () => {
    const provider = new FakeProvider([
      { type: "text_delta", text: "안녕" },
      { type: "text_delta", text: "하세요" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);
    const result = await loop.generateText("prompt");
    expect(result).toBe("안녕하세요");
  });

  it("returns the final text when the provider takes a part back", async () => {
    const events: StreamEvent[] = [
      { type: "text_delta", text: "draft" },
      { type: "text_replaced", text: "" },
      { type: "text_delta", text: "answer" },
      { type: "message_complete", stopReason: "end_turn" },
    ];
    await expect(buildLoop(new FakeProvider(events)).generateText("prompt")).resolves.toBe("answer");
    await expect(finalizeAfterRoundCap({ provider: new FakeProvider(events), model: "m", systemPrompt: "s", messages: [] }))
      .resolves.toMatchObject({ text: "answer" });
  });

  it("결과의 선후행 공백을 trim 한다", async () => {
    const provider = new FakeProvider([
      { type: "text_delta", text: "  답변" },
      { type: "text_delta", text: " 입니다.  " },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);
    const result = await loop.generateText("prompt");
    expect(result).toBe("답변 입니다.");
  });

  it("error 이벤트가 오면 부분 텍스트를 반환하지 않고 throw 한다", async () => {
    const provider = new FakeProvider([
      { type: "text_delta", text: "부분 응답" },
      { type: "error", error: "rate_limit" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);
    await expect(loop.generateText("prompt")).rejects.toThrow(
      /LLM stream error: rate_limit/,
    );
  });

  it("message_complete 이후 이벤트는 집계하지 않는다 (stream break)", async () => {
    const provider = new FakeProvider([
      { type: "text_delta", text: "first" },
      { type: "message_complete", stopReason: "end_turn" },
      { type: "text_delta", text: "-should-not-appear" },
    ]);
    const loop = buildLoop(provider);
    const result = await loop.generateText("prompt");
    expect(result).toBe("first");
  });

  it("generateText abortSignal을 provider streamTurn에 전달한다", async () => {
    const provider = new FakeProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);
    const controller = new AbortController();

    await loop.generateText("prompt", "system", controller.signal);
    expect(provider.lastParams?.abortSignal).toBe(controller.signal);
    expect(provider.lastParams).not.toHaveProperty("outputTokenLimit");
  });

  it("clamps a requested host output cap before the provider stream request", async () => {
    const provider = new FakeProvider([
      { type: "text_delta", text: "small response" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);

    await loop.generateText("prompt", "system", undefined, {
      outputTokenLimit: MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT * 2,
    });

    expect(provider.lastParams).toMatchObject({
      requestedOutputTokenLimit: MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT,
      outputTokenLimit: MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT + BACKGROUND_OUTPUT_ROOM_TOKENS,
    });
  });

  it("bounds a non-Vercel stream and treats its own output-cap abort as completion", async () => {
    const provider = new OutputCapAbortProvider();
    const loop = buildLoop(provider);

    const result = await loop.generateText("prompt", "system", undefined, {
      outputTokenLimit: 12,
    });

    expect(provider.lastParams?.outputTokenLimit).toBe(12 + BACKGROUND_OUTPUT_ROOM_TOKENS);
    expect(provider.streamClosed).toBe(true);
    expect(provider.observedOutputLimitAbort).toBe(true);
    expect(budgetTokens(result)).toBeLessThanOrEqual(12);
  });

  it.each([
    ["a cloud model the model data does not list", { provider: "claude", model: "claude-not-listed-yet" }, 40, 800 + 8_192],
    ["a local model with an 8k window", { provider: "ollama", contextWindow: 8_192 }, 40, 800 + 1_024],
    ["a local model with a 4k window", { provider: "ollama", contextWindow: 4_096 }, 40, 800 + 512],
    ["a long input on an 8k window", { provider: "ollama", contextWindow: 8_192 }, 16_000, 8_192 - 6_405],
    ["an input that leaves less than the wanted length", { provider: "ollama", contextWindow: 8_192 }, 32_000, 800],
    ["a model whose own output limit is lower", { provider: "openai", model: "gpt-4-turbo" }, 40, 4_096],
    ["an output limit the person set", { provider: "openai", outputTokenLimit: 2_000 }, 40, 2_000],
    ["an output limit the person set below the wanted length", { provider: "openai", outputTokenLimit: 500 }, 40, 800],
    ["a local server with an unknown window", { provider: "ollama" }, 40, 800],
    ["a local server at its default address", { provider: "lmstudio", baseUrl: "" }, 40, 800],
    ["a local server whose loaded window may be smaller than the model's", { provider: "ollama", catalogModel: "openai/gpt-4o" }, 40, 800],
    ["a server on the person's network with an unknown window", { provider: "openai-compatible", baseUrl: "http://192.168.0.20:8000/v1" }, 40, 800],
  ] as const)("sends an answer of 800 tokens with the room there is: %s", async (_case, route, promptLength, sent) => {
    const { provider: vendor, ...block } = route;
    const settings = fakeLlmSettings({ provider: vendor });
    Object.assign(settings.vendors[vendor], { model: "some-model" }, block);
    const llm = settings as unknown as Parameters<typeof generateTextForRoute>[1];
    const provider = new FakeProvider([{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }]);
    await generateTextForRoute(provider, llm, "x".repeat(promptLength), "system", undefined, { outputTokenLimit: 800 });
    // A fallback model has other limits, so it is asked for the wanted length alone.
    expect(provider.lastParams).toMatchObject({ outputTokenLimit: sent, requestedOutputTokenLimit: 800 });
  });

  it.each([
    ["leaves a compaction that fills a 32k window its margin for dense text", 32_000, 0, "x"],
    ["leaves the same margin when the digest is Korean", 32_000, 0, "결제 모듈의 재시도 횟수는 세 번이다. "],
    ["leaves the same margin when the digest is a table of numbers", 32_000, 0, "| 4,812.50 | 97.3% |\n"],
    ["gives a compaction that fills a 200k window the full room", 200_000, BACKGROUND_OUTPUT_ROOM_TOKENS, "x"],
  ])("%s", async (_case, contextWindow, room, unit) => {
    const settings = fakeLlmSettings({ provider: "claude" });
    Object.assign(settings.vendors.claude, { model: "claude-not-listed-yet", contextWindow });
    const provider = new FakeProvider([{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }]);
    const wanted = getSummaryOutputLimit(contextWindow, "vendor-setting");
    // A digest takes up to 90% of the prompt size at which a turn compacts.
    const digest = unit.repeat(Math.floor(getPreflightThreshold(contextWindow) * 0.9 / (estimateTokens(unit.repeat(1_000)) / 1_000)));
    await generateTextForRoute(provider, settings as unknown as Parameters<typeof generateTextForRoute>[1], digest, "system", undefined,
      { outputTokenLimit: wanted, rejectCutOff: true, strictLength: true });
    expect(provider.lastParams).toMatchObject({ outputTokenLimit: wanted + room, requestedOutputTokenLimit: wanted });
  });

  it("keeps a whole answer that only runs past the wanted length, unless the length is strict", async () => {
    const text = "word ".repeat(80).trim();
    const loop = () => buildLoop(new FakeProvider([{ type: "text_delta", text }, { type: "message_complete", stopReason: "end_turn" }]));
    const options = { outputTokenLimit: 50, rejectCutOff: true };
    await expect(loop().generateText("prompt", "system", undefined, options)).resolves.toBe(text);
    await expect(loop().generateText("prompt", "system", undefined, { ...options, strictLength: true }))
      .rejects.toMatchObject({ name: "CutOffAnswerError" });
  });

  it("rejects an answer the provider ended at its limit when the caller needs a whole one", async () => {
    const events: StreamEvent[] = [{ type: "text_delta", text: "- 결론부터\n- 금요일" }, { type: "message_complete", stopReason: "max_tokens" }];
    await expect(buildLoop(new FakeProvider(events)).generateText("prompt", "system", undefined, { outputTokenLimit: 1_600, rejectCutOff: true }))
      .rejects.toMatchObject({ name: "CutOffAnswerError", text: "- 결론부터\n- 금요일" });
    await expect(buildLoop(new FakeProvider(events)).generateText("prompt", "system", undefined, { outputTokenLimit: 1_600 })).resolves.toContain("금요일");
    await expect(buildLoop(new OutputCapAbortProvider()).generateText("prompt", "system", undefined, { outputTokenLimit: 5, rejectCutOff: true, strictLength: true }))
      .rejects.toMatchObject({ name: "CutOffAnswerError" });
  });

  it("carries the cut-off request through both compaction transports", async () => {
    const events: StreamEvent[] = [{ type: "text_delta", text: "## Goal\n보고서" }, { type: "message_complete", stopReason: "max_tokens" }];
    const provider = new FakeProvider(events);
    const llm = fakeLlmSettings({ model: "gpt-5.4-mini" }) as unknown as Parameters<typeof generateTextForRoute>[1];
    const cut = { name: "CutOffAnswerError", text: "## Goal\n보고서" };
    await expect(generateTextOnCachedPrefix(provider, llm,
      { systemPrompt: "system", messages: [], tools: [], model: "gpt-5.4-mini" }, "summarize", undefined, 4_000, undefined, true)).rejects.toMatchObject(cut);
    await expect(generateTextForRoute(provider, llm, "summarize", "system", undefined,
      { outputTokenLimit: 4_000, rejectCutOff: true })).rejects.toMatchObject(cut);
  });

  it("still throws when the caller-owned signal aborts a capped generation", async () => {
    const controller = new AbortController();
    const provider = new CallerAbortProvider(controller);
    const loop = buildLoop(provider);

    await expect(loop.generateText("prompt", "system", controller.signal, {
      outputTokenLimit: 64,
    })).rejects.toThrow("LLM generation aborted");
    expect(provider.lastParams?.abortSignal).not.toBe(controller.signal);
    expect(provider.lastParams?.abortSignal?.aborted).toBe(true);
  });

  it("pre-aborted generateText는 provider 호출 전에 중단한다", async () => {
    const provider = new FakeProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider);
    const controller = new AbortController();
    controller.abort();

    await expect(
      loop.generateText("prompt", "system", controller.signal),
    ).rejects.toThrow("LLM generation aborted");
    expect(provider.lastParams).toBeNull();
  });
  it("runs plugin one-shot generation through a subscription runtime", async () => {
    const provider = new SubscriptionFakeProvider([
      { type: "text_delta", text: "subscription answer" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider, { kind: "subscription", provider: "codex" });

    await expect(loop.generateText("prompt")).resolves.toBe("subscription answer");
    expect(provider.lastParams).toMatchObject({
      model: "default",
      tools: [],
    });
  });
  it("refuses a stale API provider after subscription activation before it can stream", async () => {
    const provider = new FakeProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider, { kind: "subscription", provider: "codex" });

    await expect(loop.generateText("prompt")).rejects.toThrow("LLM provider not configured");
    expect(provider.lastParams).toBeNull();
  });
  it("refuses a stale API provider at the chat execution boundary before streaming", async () => {
    const provider = new FakeProvider([
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    const loop = buildLoop(provider, { kind: "subscription", provider: "codex" });

    await expect(
      loop.runTurn("hello", undefined, undefined, {
        ...userKeyboardTurn(),
      }),
    ).rejects.toThrow(/provider|프로바이더/i);
    expect(provider.lastParams).toBeNull();
  });
});
