import { describe, expect, it, vi } from "vitest";
import { generateSuggestedReplies } from "../suggested-replies.js";
import type { StructuredOutputRequest } from "../llm/types.js";

const noStream = async function* () {};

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
      .mockRejectedValueOnce(new Error("connection lost"))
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
      throw new Error("connection lost");
    });
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => enabled,
    )).resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it("stops after one retry on transport failure", async () => {
    const generateStructured = vi.fn(async () => { throw new Error("connection lost"); });
    const provider = { vendor: "openai" as const, streamTurn: noStream, generateStructured };
    await expect(generateSuggestedReplies(
      { provider, model: "model" }, [], "question", "answer", new AbortController().signal, () => true,
    )).resolves.toEqual([]);
    expect(generateStructured).toHaveBeenCalledTimes(2);
  });
});
