// Image token estimates follow the provider that receives the image.
import { describe, expect, it } from "vitest";
import {
  anthropicImageTokens,
  estimateMultimodalTokenOverhead,
  estimateUserMessageTokens,
} from "../multimodal-token-estimate.js";
import { resolveImageTokenRoute, resolveSubscriptionImageTokenRoute } from "../context-budget.js";

const HIGH = { kind: "anthropic", tier: "high-resolution" } as const;
const STANDARD = { kind: "anthropic", tier: "standard" } as const;

const image = (width: number, height: number) => ({ type: "image", width, height });

describe("Claude image tokens (docs table, build-with-claude/vision)", () => {
  it.each([
    [200, 200, 64, 64],
    [1000, 1000, 1_296, 1_296],
    [1092, 1092, 1_521, 1_521],
    [1920, 1080, 1_560, 2_691],
    [2000, 1500, 1_564, 3_888],
    [3840, 2160, 1_560, 4_784],
  ])("%ix%i costs %i on the standard tier and %i on the high-resolution tier", (width, height, standard, high) => {
    expect(anthropicImageTokens(width, height, "standard")).toBe(standard);
    expect(anthropicImageTokens(width, height, "high-resolution")).toBe(high);
  });

  it("resizes on the token budget even when both edges fit (A4 scan example)", () => {
    // 1075x1520 resizes to 924x1307 on the standard tier: 33 x 47 patches.
    expect(anthropicImageTokens(1075, 1520, "standard")).toBe(33 * 47);
    expect(anthropicImageTokens(1075, 1520, "high-resolution")).toBe(39 * 55);
  });
});

describe("route-correct image estimate", () => {
  it("uses Claude patches on the Claude route, not the OpenAI tile formula", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], HIGH)).toBe(37 * 37);
    expect(estimateMultimodalTokenOverhead([image(1920, 1080)], HIGH)).toBe(2_691);
  });

  it("keeps the OpenAI tile formula on OpenAI routes", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], { kind: "openai" })).toBe(85 + 4 * 170);
    expect(estimateMultimodalTokenOverhead([image(512, 512)], { kind: "openai" })).toBe(85 + 170);
  });

  it("takes the larger estimate for a custom endpoint whose wire is not known here", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], { kind: "conservative" })).toBe(37 * 37);
    expect(estimateMultimodalTokenOverhead([image(100, 100)], { kind: "conservative" })).toBe(85 + 170);
  });

  it("counts a standard-tier Claude model on the standard tier", () => {
    expect(estimateMultimodalTokenOverhead([image(1920, 1080)], STANDARD)).toBe(1_560);
    expect(estimateMultimodalTokenOverhead([image(1920, 1080)], HIGH)).toBe(2_691);
  });

  it("applies the route to user messages", () => {
    const content = [{ type: "text", text: "see" }, image(1024, 1024)];
    expect(estimateUserMessageTokens(content, HIGH) - estimateUserMessageTokens(content, { kind: "openai" })).toBe(37 * 37 - 765);
  });
});

describe("image tokenizer per route (catalog-resolved Claude tier)", () => {
  it.each([
    // "Claude 4.7 and later models" are high-resolution.
    ["claude-opus-4-7", HIGH],
    ["claude-opus-4-8", HIGH],
    ["claude-opus-5-5", HIGH],
    ["claude-sonnet-5", HIGH],
    ["claude-fable-5-1", HIGH],
    ["claude-haiku-5-5", HIGH],
    // "All other models" are standard, dated ids included.
    ["claude-opus-4-6", STANDARD],
    ["claude-sonnet-4-6", STANDARD],
    ["claude-sonnet-4-5-20250929", STANDARD],
    ["claude-haiku-4-5-20251001", STANDARD],
  ] as const)("Claude route on %s", (model, expected) => {
    expect(resolveImageTokenRoute({ vendor: "claude", model })).toEqual(expected);
  });

  it("counts a Claude model the catalog cannot name on the standard tier", () => {
    expect(resolveImageTokenRoute({ vendor: "claude", model: "claude-opus-9-9-unreleased" })).toEqual(STANDARD);
    // A custom endpoint cannot establish model identity from the id alone.
    expect(resolveImageTokenRoute({ vendor: "claude", model: "claude-opus-5-5", baseUrl: "https://proxy.example.test" }))
      .toEqual(STANDARD);
  });

  it("follows a named catalog entry", () => {
    expect(resolveImageTokenRoute({ vendor: "claude", model: "my-deployment", catalogModel: "anthropic/claude-opus-4-7" }))
      .toEqual(HIGH);
  });

  it("keeps tiles on other vendors and the conservative maximum on custom endpoints", () => {
    expect(resolveImageTokenRoute({ vendor: "openai", model: "gpt-5.2" })).toEqual({ kind: "openai" });
    expect(resolveImageTokenRoute({ vendor: "gemini", model: "gemini-3-pro" })).toEqual({ kind: "openai" });
    expect(resolveImageTokenRoute({ vendor: "openai-compatible", model: "claude-opus-5-5" })).toEqual({ kind: "conservative" });
  });

  it("gives Claude Code the tier of the model it runs and other runtimes the tile formula", () => {
    expect(resolveSubscriptionImageTokenRoute({ provider: "claude-code", model: "claude-opus-5-5" })).toEqual(HIGH);
    expect(resolveSubscriptionImageTokenRoute({ provider: "claude-code", model: "claude-sonnet-4-5" })).toEqual(STANDARD);
    expect(resolveSubscriptionImageTokenRoute({ provider: "claude-code" })).toEqual(STANDARD);
    expect(resolveSubscriptionImageTokenRoute({ provider: "codex", model: "gpt-5.2" })).toEqual({ kind: "openai" });
  });
});
