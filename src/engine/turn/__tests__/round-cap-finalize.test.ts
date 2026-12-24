import { describe, expect, it, vi } from "vitest";
import { t } from "../../../i18n/index.js";
import {
  finalizeAfterRoundCap,
  mergeFinalizeUsage,
  resolveRoundCapText,
} from "../query-loop.js";
import type { GenericMessage, StreamEvent, StreamTurnParams, TokenUsage } from "../../llm/types.js";

function provider(events: StreamEvent[]) {
  return {
    streamTurn: vi.fn(async function* () {
      for (const event of events) yield event;
    }),
  } as never;
}

const BASE = {
  model: "test-model",
  systemPrompt: "sys",
  messages: [{ role: "user", content: "do the thing" }] as GenericMessage[],
};

describe("finalizeAfterRoundCap", () => {
  it("sends no signed thinking, which is bound to the tools this request leaves out", async () => {
    const streamTurn = vi.fn(async function* (_params: StreamTurnParams) {});
    await finalizeAfterRoundCap({
      ...BASE,
      messages: [...BASE.messages, { role: "assistant", content: "reading", thinkingBlocks: [{ thinking: "plan", signature: "sig" }] }],
      provider: { streamTurn } as never,
    });
    expect(streamTurn.mock.calls[0]?.[0].messages[1]).toMatchObject({ content: "reading" });
    expect(JSON.stringify(streamTurn.mock.calls[0]?.[0].messages)).not.toContain("sig");
  });

  it("returns the collected hand-off text and usage", async () => {
    const usage: TokenUsage = { inputTokens: 10, outputTokens: 4 };
    const result = await finalizeAfterRoundCap({
      ...BASE,
      provider: provider([
        { type: "text_delta", text: "found X. " },
        { type: "text_delta", text: "next: Y" },
        { type: "message_complete", stopReason: "end_turn", usage },
      ]),
    });

    expect(result).toEqual({ text: "found X. next: Y", usage });
  });

  it("offers NO tools, so the call cannot extend the work it summarizes", async () => {
    const p = provider([
      { type: "text_delta", text: "summary" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await finalizeAfterRoundCap({ ...BASE, provider: p });

    const params = (p as unknown as { streamTurn: { mock: { calls: unknown[][] } } })
      .streamTurn.mock.calls[0][0] as Record<string, unknown>;
    expect(params.tools).toBeUndefined();
    expect(params.outputTokenLimit).toBeGreaterThan(0);
  });

  it("appends a hand-off request after the existing history", async () => {
    const p = provider([
      { type: "text_delta", text: "summary" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await finalizeAfterRoundCap({ ...BASE, provider: p });

    const params = (p as unknown as { streamTurn: { mock: { calls: unknown[][] } } })
      .streamTurn.mock.calls[0][0] as { messages: GenericMessage[] };
    expect(params.messages).toHaveLength(BASE.messages.length + 1);
    expect(params.messages[0]).toEqual(BASE.messages[0]);
    expect(params.messages.at(-1)?.role).toBe("user");
  });

  it("says that a closing text was cut off at its limit", async () => {
    const result = await finalizeAfterRoundCap({
      ...BASE,
      provider: provider([
        { type: "text_delta", text: "Found the cause. Next, che" },
        { type: "message_complete", stopReason: "max_tokens" },
      ]),
    });
    expect(result?.text).toBe(`Found the cause. Next, che\n\n${t("be_conversationLoop.roundCapTextCutOff")}`);
  });

  it("adds the room the serving route has", async () => {
    const streamTurn = vi.fn(async function* (_params: StreamTurnParams) {});
    await finalizeAfterRoundCap({
      ...BASE,
      provider: { streamTurn } as never,
      route: {
        vendor: "claude", contextWindow: 200_000, source: "model-catalog", output: { effective: 32_000 }, imageTokenRoute: { kind: "conservative" },
      },
    });
    expect(streamTurn.mock.calls[0]?.[0]).toMatchObject({ outputTokenLimit: 1_024 + 8_192, requestedOutputTokenLimit: 1_024 });
  });

  it("returns null on a provider error rather than surfacing a broken hand-off", async () => {
    const onResponse = vi.fn();
    const result = await finalizeAfterRoundCap({
      ...BASE,
      provider: provider([{ type: "error", error: "boom" } as StreamEvent]),
      onResponse,
    });
    expect(result).toBeNull();
    expect(onResponse).not.toHaveBeenCalled();
  });

  it("returns null on an empty completion", async () => {
    const onResponse = vi.fn();
    const result = await finalizeAfterRoundCap({
      ...BASE,
      provider: provider([
        { type: "text_delta", text: "   " },
        { type: "message_complete", stopReason: "end_turn" },
      ]),
      onResponse,
    });
    expect(result).toBeNull();
    expect(onResponse).toHaveBeenCalledOnce();
  });

  it("does not call the provider at all when already aborted", async () => {
    const p = provider([]);
    const controller = new AbortController();
    controller.abort();

    const result = await finalizeAfterRoundCap({
      ...BASE,
      provider: p,
      abortSignal: controller.signal,
    });

    expect(result).toBeNull();
    expect((p as unknown as { streamTurn: { mock: { calls: unknown[] } } }).streamTurn.mock.calls)
      .toHaveLength(0);
  });
});

describe("resolveRoundCapText", () => {
  const history: GenericMessage[] = [
    { role: "user", content: "q" },
    { role: "assistant", content: "partial answer" },
  ];

  it("prefers the finalize hand-off over the trailing partial text", () => {
    expect(resolveRoundCapText({ text: "hand-off" }, history, "notice"))
      .toBe("hand-off");
  });

  it("falls back to the last assistant message when finalize failed", () => {
    // Preserve a real partial answer when finalization cannot produce replacement text.
    expect(resolveRoundCapText(null, history, "notice")).toBe("partial answer");
  });

  it("uses the notice only when there is no assistant text at all", () => {
    expect(resolveRoundCapText(null, [{ role: "user", content: "q" }], "notice"))
      .toBe("notice");
  });
});

describe("mergeFinalizeUsage", () => {
  it("adds the finalize usage onto the turn total", () => {
    expect(
      mergeFinalizeUsage(
        { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 },
        { text: "x", usage: { inputTokens: 3, outputTokens: 4 } },
      ),
    ).toEqual({
      inputTokens: 8,
      outputTokens: 6,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
    });
  });

  it("is identity when the finalize call produced no usage", () => {
    const turn = { inputTokens: 5, outputTokens: 2 };
    expect(mergeFinalizeUsage(turn, null)).toBe(turn);
    expect(mergeFinalizeUsage(turn, { text: "x" })).toBe(turn);
  });

  it("starts from zero when the turn had no usage yet", () => {
    expect(mergeFinalizeUsage(undefined, { text: "x", usage: { inputTokens: 3, outputTokens: 4 } }))
      .toEqual({ inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});
