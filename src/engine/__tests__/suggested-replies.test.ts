import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import { generateSuggestedReplies, suggestedReplySkipReason } from "../suggested-replies.js";
import type { StructuredOutputRequest } from "../llm/types.js";
import { TransientStructuredOutputError } from "../llm/structured-output-error.js";

const noStream = async function* () {};
const transient = () => new TransientStructuredOutputError(
  new APICallError({ message: "overloaded", url: "https://provider.invalid", requestBodyValues: {}, statusCode: 503 }),
);

describe("suggested reply output", () => {
  it.each([
    { suggestions: [] },
    { suggestions: ["One", "Two", "Three", "Four"] },
    { suggestions: ["Keep looking", "🔹".repeat(81)] },
    { suggestions: ["Keep looking", "/clear"] },
    { suggestions: ["  "] },
    { suggestions: ["Two\nlines"] },
    { suggestions: [1] },
    { suggestions: ["Keep looking"], unexpected: true },
    ["Wrong root type"],
    undefined,
  ])("publishes nothing for %j", async (output) => {
    const generateStructured = vi.fn(async () => output);
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    const signal = new AbortController().signal;
    await expect(generateSuggestedReplies({ provider, model: "model" }, [], "question", "answer", signal, () => true))
      .resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it("bounds both input fields by code points and uses one schema across attempts and turns", async () => {
    const output = { suggestions: ["🔹".repeat(80), "Explain the example", "Show a comparison"] };
    const generateStructured = vi.fn<(request: StructuredOutputRequest) => Promise<unknown>>()
      .mockRejectedValueOnce(transient())
      .mockResolvedValue(output);
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    const signal = new AbortController().signal;
    const route = { provider, model: "model" };
    await expect(generateSuggestedReplies(route, [], "🔹".repeat(2_001), "a".repeat(4_001), signal, () => true))
      .resolves.toEqual(output.suggestions);
    await expect(generateSuggestedReplies(route, [], "another", "different answer", signal, () => true))
      .resolves.toEqual(output.suggestions);
    const [first, retry, next] = generateStructured.mock.calls.map(([request]) => request);
    expect(first?.prompt).toBe(JSON.stringify({ userMessage: "🔹".repeat(2_000), answer: "a".repeat(4_000) }));
    expect(retry).toBe(first);
    expect(next?.schema).toBe(first?.schema);
    expect(next?.prompt).not.toBe(first?.prompt);
  });

  it("makes no text or tool call on a provider without schema mode", async () => {
    const streamTurn = vi.fn(noStream);
    const provider = { vendor: "openai" as const, streamTurn };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => true,
    )).resolves.toEqual([]);
    expect(streamTurn).not.toHaveBeenCalled();
  });

  it("rechecks enablement before retrying a failed attempt", async () => {
    let enabled = true;
    const generateStructured = vi.fn(async () => {
      enabled = false;
      throw transient();
    });
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => enabled,
    )).resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it("stops after one retry on a transient failure", async () => {
    const generateStructured = vi.fn(async () => { throw transient(); });
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => true,
    )).resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a non-API failure", () => new Error("egress policy refused the request")],
    ["a raw SDK error the adapter did not mark transient", () => new APICallError({ message: "overloaded", url: "https://provider.invalid", requestBodyValues: {}, statusCode: 503 })],
  ])("makes one attempt on %s", async (_label, failure) => {
    const generateStructured = vi.fn(async () => { throw failure(); });
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => true,
    )).resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it("asks for the lowest reasoning level", async () => {
    const generateStructured = vi.fn<(request: StructuredOutputRequest) => Promise<unknown>>(async () => ({ suggestions: [] }));
    const provider = { vendor: "claude" as const, streamTurn: noStream, generateStructured };
    await generateSuggestedReplies({ provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => true);
    expect(generateStructured.mock.calls[0]?.[0]).toMatchObject({
      reasoningEffort: "low", functionId: "ave.suggested-replies", outputTokenLimit: 1_024 + 8_192,
    });
  });
});

describe("suggested reply skip rule", () => {
  it.each([
    { answer: "Done.", endedOnToolError: false, reason: "short-answer" },
    { answer: "  네, 알겠습니다.  ", endedOnToolError: false, reason: "short-answer" },
    { answer: "x".repeat(39), endedOnToolError: false, reason: "short-answer" },
    { answer: "🔹".repeat(39), endedOnToolError: false, reason: "short-answer" },
    { answer: "x".repeat(40), endedOnToolError: false, reason: undefined },
    { answer: "가".repeat(19), endedOnToolError: false, reason: "short-answer" },
    { answer: "가".repeat(20), endedOnToolError: false, reason: undefined },
    { answer: "安".repeat(20), endedOnToolError: false, reason: undefined },
    { answer: "안녕하세요! 무엇을 도와드릴까요?", endedOnToolError: false, reason: "short-answer" },
    { answer: "그 함수는 입력이 비어 있으면 빈 배열을 돌려줍니다.", endedOnToolError: false, reason: undefined },
    { answer: "x".repeat(400), endedOnToolError: true, reason: "tool-error" },
  ])("skips $answer (tool error $endedOnToolError) for $reason", ({ answer, endedOnToolError, reason }) => {
    expect(suggestedReplySkipReason({ answer, endedOnToolError })).toBe(reason);
  });
});
