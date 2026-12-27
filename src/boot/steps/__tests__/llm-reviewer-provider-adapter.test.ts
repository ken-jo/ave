/** Check stream-to-completion behavior across every supported provider, including aborts, errors, ignored events, and usage defaults. */
import { describe, it, expect } from "vitest";
import { LlmReviewerProviderAdapter } from "../reviewer-wiring.js";
import { MODEL_CALL_FUNCTION_IDS } from "../../../engine/telemetry/model-call-ids.js";
import type {
  LLMProvider,
  StreamEvent,
  StreamTurnParams,
} from "../../../engine/llm/types.js";

const VENDORS = [
  "openai",
  "claude",
  "gemini",
  "azure-foundry",
  "vertex-ai",
] as const;

type Vendor = (typeof VENDORS)[number];

function makeStreamProvider(events: StreamEvent[], vendor: Vendor = "openai"): LLMProvider {
  return {
    vendor,
    streamTurn(_params: StreamTurnParams): AsyncIterable<StreamEvent> {
      return {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
      };
    },
  };
}

describe.each(VENDORS)("LlmReviewerProviderAdapter [vendor=%s]", (vendor) => {
  it("accumulates text_delta chunks into the final text", async () => {
    const provider = makeStreamProvider(
      [
        { type: "text_delta", text: '{"level":"' },
        { type: "text_delta", text: "low" },
        { type: "text_delta", text: '","reason":"safe"}' },
        {
          type: "message_complete",
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30 },
        },
      ],
      vendor,
    );
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    const result = await adapter.complete({
      model: "gpt-5",
      systemPrompt: "system",
      userPrompt: "user",
    });

    expect(result.text).toBe('{"level":"low","reason":"safe"}');
    expect(result.tokensIn).toBe(120);
    expect(result.tokensOut).toBe(30);
    expect(result.costUsd).toBe(0);
  });

  it("judges by the final text when the provider takes a part back", async () => {
    const provider = makeStreamProvider([
      { type: "text_delta", text: '{"level":' }, { type: "text_replaced", text: "" },
      { type: "text_delta", text: '{"level":"low"}' }, { type: "message_complete", stopReason: "end_turn" },
    ], vendor);
    const result = await new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer)
      .complete({ model: "gpt-5", systemPrompt: "system", userPrompt: "user" });
    expect(result.text).toBe('{"level":"low"}');
  });

  it("returns zero tokens when message_complete carries no usage", async () => {
    const provider = makeStreamProvider(
      [
        { type: "text_delta", text: "ok" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
      vendor,
    );
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    const result = await adapter.complete({
      model: "gpt-5",
      systemPrompt: "s",
      userPrompt: "u",
    });

    expect(result.text).toBe("ok");
    expect(result.tokensIn).toBe(0);
    expect(result.tokensOut).toBe(0);
  });

  it("throws on error events with the provider error message", async () => {
    const provider = makeStreamProvider(
      [
        { type: "text_delta", text: "partial" },
        { type: "error", error: "upstream 429 rate-limit" },
      ],
      vendor,
    );
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    await expect(
      adapter.complete({ model: "gpt-5", systemPrompt: "s", userPrompt: "u" }),
    ).rejects.toThrow(/reviewer provider error: upstream 429 rate-limit/);
  });

  it("keeps a provider decline's code on the thrown error", async () => {
    // The retry policy reads the code: a declined request is declined again.
    const provider = makeStreamProvider(
      [{ type: "error", error: "declined", code: "provider-refusal", classification: "refusal" }],
      vendor,
    );
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    const thrown = await adapter.complete({ model: "gpt-5", systemPrompt: "s", userPrompt: "u" })
      .then(() => undefined, (error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("reviewer provider error: declined");
    expect((thrown as { code?: unknown }).code).toBe("provider-refusal");
  });

  it("throws when aborted mid-stream", async () => {
    const controller = new AbortController();
    const provider: LLMProvider = {
      vendor,
      streamTurn(): AsyncIterable<StreamEvent> {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "text_delta", text: "first" };
            controller.abort();
            yield { type: "text_delta", text: "second" };
          },
        };
      },
    };
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    await expect(
      adapter.complete({
        model: "gpt-5",
        systemPrompt: "s",
        userPrompt: "u",
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow(/reviewer LLM call aborted/);
  });

  it("ignores reasoning_delta and tool_call events", async () => {
    const provider = makeStreamProvider(
      [
        { type: "reasoning_delta", text: "thinking aloud..." },
        { type: "text_delta", text: "real" },
        {
          type: "tool_call",
          id: "t1",
          name: "stray_tool",
          input: { x: 1 },
        },
        { type: "text_delta", text: " answer" },
        {
          type: "message_complete",
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      ],
      vendor,
    );
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    const result = await adapter.complete({
      model: "gpt-5",
      systemPrompt: "s",
      userPrompt: "u",
    });

    expect(result.text).toBe("real answer");
    expect(result.tokensIn).toBe(10);
    expect(result.tokensOut).toBe(5);
  });

  it("forwards systemPrompt + userPrompt + model + abortSignal to the provider streamTurn call", async () => {
    const captured: StreamTurnParams[] = [];
    const controller = new AbortController();
    const provider: LLMProvider = {
      vendor,
      streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
        captured.push(params);
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "text_delta", text: "x" };
            yield { type: "message_complete", stopReason: "end_turn" };
          },
        };
      },
    };
    const adapter = new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer);

    await adapter.complete({
      model: "claude-sonnet-4-6",
      systemPrompt: "reviewer-system",
      userPrompt: "reviewer-user",
      abortSignal: controller.signal,
    });

    expect(captured).toHaveLength(1);
    const params = captured[0];
    expect(params.model).toBe("claude-sonnet-4-6");
    expect(params.systemPrompt).toBe("reviewer-system");
    expect(params.messages).toEqual([
      { role: "user", content: "reviewer-user" },
    ]);
    expect(params.abortSignal).toBe(controller.signal);
  });

  it("names its call class on the provider request and keeps cache and reasoning usage", async () => {
    let params: StreamTurnParams | undefined;
    const provider: LLMProvider = {
      vendor,
      streamTurn(p: StreamTurnParams): AsyncIterable<StreamEvent> {
        params = p;
        return (async function* () {
          yield { type: "text_delta", text: "{}" } as StreamEvent;
          yield {
            type: "message_complete",
            stopReason: "end_turn",
            usage: { inputTokens: 2_400, outputTokens: 310, cacheReadTokens: 1_900, cacheWriteTokens: 120, reasoningTokens: 260 },
          } as StreamEvent;
        })();
      },
    };

    const result = await new LlmReviewerProviderAdapter(provider, MODEL_CALL_FUNCTION_IDS.reviewer).complete({
      model: "m", systemPrompt: "s", userPrompt: "u",
    });

    expect(params?.functionId).toBe("ave.reviewer");
    expect(result).toMatchObject({
      tokensIn: 2_400, tokensOut: 310, cacheReadTokens: 1_900, cacheWriteTokens: 120, reasoningTokens: 260,
    });
  });
});
