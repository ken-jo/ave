import "../../../../../test/renderer/setup.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { syncPricingOverrides } from "../use-pricing-overrides.js";
import { estimateOutgoingUserMessageTokens } from "../../../../shared/multimodal-token-estimate.js";
import * as tokens from "../../../../shared/multimodal-token-estimate.js";
import { useCostEstimate } from "../use-cost-estimate.js";
import { costTier, estimateTokens } from "../../../../lib/cost-estimator.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";

function renderDraftCost(overrides: Partial<Omit<Parameters<typeof useCostEstimate>[0], "enabled">> = {}) {
  return renderHook(() => useCostEstimate({ imageRoute: { kind: "openai" },
    entries: [],
    draft: { text: "hi" },
    llmVendor: "azure-foundry",
    llmModel: "gpt-5.4-mini",
    maxOutputTokens: 1_000,
    ...overrides,
  }));
}

describe("useCostEstimate", () => {
  it("shares a single draft estimate across history updates and skips disabled projections", () => {
    const count = vi.spyOn(tokens, "estimateOutgoingUserMessageTokens");
    const imageRoute = { kind: "openai" } as const;
    try {
      const { result, rerender } = renderHook(({ enabled, text, tokensIn }) => useCostEstimate({
        enabled, imageRoute, draft: { text }, maxOutputTokens: 500,
        entries: [{ kind: "context_usage", tokensIn, source: "compact-estimate" }],
      }), { initialProps: { enabled: false, text: "first", tokensIn: 10 } });
      expect(result.current.draftTokenEstimate).toBe(0);
      expect(count).not.toHaveBeenCalled();
      rerender({ enabled: true, text: "first", tokensIn: 10 });
      rerender({ enabled: true, text: "first", tokensIn: 20 });
      expect(count).toHaveBeenCalledOnce();
      expect(result.current.costEstimate?.inputTokens).toBe(20 + result.current.draftTokenEstimate);
      rerender({ enabled: true, text: "second", tokensIn: 20 });
      expect(count).toHaveBeenCalledTimes(2);
    } finally {
      count.mockRestore();
    }
  });

  it("counts repeated rows, edited tool results and replaced usage carriers with a stable tail", () => {
    const group = (result: string): ChatEntry => ({
      kind: "tool_group", groupId: "group", groupIds: ["group"], status: "done",
      tools: [{ toolUseId: "call", name: "read", displayOrder: 0, status: "done", input: { file: "test" }, result }],
    });
    const tail: ChatEntry = { kind: "assistant", text: "answer", streaming: true };
    const row = group("short");
    const { result, rerender } = renderHook((entries: ChatEntry[]) => useCostEstimate({
      entries, draft: { text: "" }, imageRoute: { kind: "openai" }, maxOutputTokens: 500,
    }), { initialProps: [row, row, tail] as ChatEntry[] });
    const tool = (output: string) => estimateTokens(JSON.stringify({
      kind: "tool_group", tools: [{ input: { file: "test" }, result: output }],
    }));
    const answer = estimateTokens(JSON.stringify({ kind: "assistant", text: "answer" }));
    expect(result.current.costEstimate.inputTokens).toBe(2 * tool("short") + answer);
    const updated = "updated".repeat(500);
    rerender([row, group(updated), tail]);
    expect(result.current.costEstimate.inputTokens).toBe(tool("short") + tool(updated) + answer);
    rerender([row, { kind: "context_usage", tokensIn: 123, source: "compact-estimate" }, tail]);
    expect(result.current.costEstimate.inputTokens).toBe(123);
    rerender([row, { kind: "context_usage", tokensIn: 456, source: "compact-estimate" }, tail]);
    expect(result.current.costEstimate.inputTokens).toBe(456);
    rerender([row, row, tail]);
    expect(result.current.costEstimate.inputTokens).toBe(2 * tool("short") + answer);
  });

  it("uses the latest context carrier instead of reserializing stale visible history", () => {
    const staleVisibleHistory = "x".repeat(2_000_000);
    const entries: ChatEntry[] = [
      { kind: "assistant", text: staleVisibleHistory, streaming: false },
      { kind: "context_usage", tokensIn: 42_000, source: "compact-estimate" },
    ];

    const { result } = renderDraftCost({ entries });

    expect(result.current.costEstimate.inputTokens).toBe(
      42_000 + estimateOutgoingUserMessageTokens("hi", [], { kind: "openai" }),
    );
    expect(result.current.costEstimate.inputTokens).toBeLessThan(50_000);
  });

  it("adds image attachment token estimates to the pre-send input cost", () => {
    const image = {
      type: "image" as const,
      image: "data:image/png;base64,abc",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      bytes: 4096,
    };
    const { result: withoutImage } = renderDraftCost({ draft: { text: "inspect" } });
    const { result: withImage } = renderDraftCost({ draft: { text: "inspect", attachments: [image] } });

    expect(withImage.current.costEstimate.inputTokens)
      .toBeGreaterThan(withoutImage.current.costEstimate.inputTokens);
  });

  it("uses the same Korean and resource-text draft estimate as the provider-wire path", () => {
    const attachments = [
      { type: "text" as const, text: "<resource>서버가 제공한 긴 리소스 본문</resource>" },
      {
        type: "image" as const,
        image: "data:image/png;base64,abc",
        mimeType: "image/png",
        width: 2048,
        height: 512,
      },
    ];
    const entries: ChatEntry[] = [{ kind: "context_usage", tokensIn: 7_000, source: "compact-estimate" }];
    const draft = "한글 사용자 질문";

    const { result } = renderDraftCost({ entries, draft: { text: draft, attachments } });

    expect(result.current.draftTokenEstimate).toBe(estimateOutgoingUserMessageTokens(draft, attachments, { kind: "openai" }));
    expect(result.current.costEstimate.inputTokens).toBe(
      7_000 + estimateOutgoingUserMessageTokens(draft, attachments, { kind: "openai" }),
    );
  });

  it("marks zero-price placeholder models as pricing unknown instead of showing a fake zero cost", () => {
    const { result } = renderDraftCost({
      llmVendor: "openai",
      // A zero row in the hand-kept table that the catalog does not price.
      llmModel: "o1-mini",
    });

    expect(result.current.costEstimate.inputTokens).toBeGreaterThan(0);
    expect(result.current.costEstimate.total).toBeUndefined();
    expect(result.current.costEstimate.pricingKnown).toBe(false);
    expect(result.current.costBadgeClass).toBe("text-muted-foreground");
  });

  it("does not derive an API cost estimate when the runtime has no verified billing contract", () => {
    const { result } = renderHook(() =>
      useCostEstimate({ imageRoute: { kind: "openai" },
        entries: [],
        draft: { text: "subscription runtime draft" },
        // These deliberately stale API values must be ignored.
        llmVendor: "openai",
        llmModel: "gpt-5.4-nano",
        maxOutputTokens: 1_000,
        enabled: false,
      }),
    );

    expect(result.current.costEstimate).toBeUndefined();
    expect(result.current.costBadgeClass).toBeUndefined();
  });
});
describe("useCostEstimate — the output limit is the range's upper end, not the tier", () => {
  // About 2K tokens of input, an effective output limit of 32,000.
  const carrier = (outputs: number[]): ChatEntry[] => [
    ...outputs.map((tokensOut) => ({ kind: "turn_summary", tokensIn: 2_000, tokensOut } as unknown as ChatEntry)),
    { kind: "context_usage", tokensIn: 2_000, source: "compact-estimate" },
  ];
  const estimate = (vendor: string, model: string, outputs: number[]) =>
    renderHook(() => useCostEstimate({ imageRoute: { kind: "openai" }, entries: carrier(outputs), draft: { text: "" }, llmVendor: vendor, llmModel: model, maxOutputTokens: 32_000 })).result.current;

  it.each([
    // [vendor, model, most a turn may cost, tier before (from the most)]
    ["claude", "claude-sonnet-4-6", 0.486, "ave-mark-warning"],
    ["openai", "gpt-5.4-mini", 0.1455, "ave-mark-warning"],
  ] as const)("%s %s: shows up to $%f, and tiers on the input before any turn has completed", (vendor, model, most, before) => {
    const { costEstimate, costBadgeClass } = estimate(vendor, model, []);
    if (costEstimate.pricingKnown === false) throw new Error("Expected a priced estimate");
    expect(costEstimate.total).toBeCloseTo(most, 3);
    // The tier the maximum alone would give, which colored every draft.
    expect(costTierClassFor(costEstimate.total)).toBe(before);
    expect(costEstimate.expected).toMatchObject({ tokens: 0, basis: "none" });
    expect(costEstimate.expected!.total).toBeCloseTo(costEstimate.inputCost, 6);
    expect(costBadgeClass).toBe("text-muted-foreground");
  });

  it.each([
    // Recent turns averaged 1,500 output tokens.
    ["claude", "claude-sonnet-4-6", 0.0285, "ave-mark-success"],
    ["openai", "gpt-5.4-mini", 0.0082, "text-muted-foreground"],
  ] as const)("%s %s: tiers on the output this conversation's turns produced", (vendor, model, expectedTotal, tier) => {
    const { costEstimate, costBadgeClass } = estimate(vendor, model, [1_000, 2_000]);
    if (costEstimate.pricingKnown === false) throw new Error("Expected a priced estimate");
    expect(costEstimate.expected).toMatchObject({ tokens: 1_500, basis: "recent-turns" });
    expect(costEstimate.expected!.total).toBeCloseTo(expectedTotal, 3);
    expect(costBadgeClass).toBe(tier);
  });
});

function costTierClassFor(total: number): string {
  const tier = costTier(total);
  return tier === "trivial" ? "text-muted-foreground" : tier === "low" ? "ave-mark-success" : tier === "medium" ? "ave-mark-warning" : "ave-mark-destructive";
}

describe("useCostEstimate — prices through the catalog, with provenance", () => {
  const atPrompt = (tokensIn: number): ChatEntry[] => [{ kind: "context_usage", tokensIn, source: "compact-estimate" }];
  const estimateFor = (vendor: string, model: string, entries: ChatEntry[], maxOutputTokens = 0) =>
    renderHook(() => useCostEstimate({ imageRoute: { kind: "openai" }, entries, draft: { text: "" }, llmVendor: vendor, llmModel: model, maxOutputTokens })).result.current.costEstimate;

  afterEach(async () => {
    await syncPricingOverrides({ getPricingOverrides: async () => [] });
  });

  it("names the catalog as the source of the rates", () => {
    expect(estimateFor("gemini", "gemini-2.5-pro", atPrompt(1_000))).toMatchObject({ pricingKnown: true, pricingSource: "model-catalog" });
  });

  it("prices a prompt past a tier boundary at the tier's rates, input and output alike", () => {
    const draftTokens = estimateOutgoingUserMessageTokens("", [], { kind: "openai" });
    // Claude Haiku 5.5: $0.10 / $0.50 up to 100,000 prompt tokens, $0.50 / $2.50 above.
    const within = estimateFor("claude", "claude-haiku-5-5", atPrompt(100_000 - draftTokens), 10_000);
    const over = estimateFor("claude", "claude-haiku-5-5", atPrompt(100_001 - draftTokens), 10_000);
    expect(within.inputCost).toBeCloseTo(0.1 * 0.1, 9);
    expect(within.outputCost).toBeCloseTo(0.01 * 0.5, 9);
    expect(over.inputCost).toBeCloseTo((100_001 / 1_000_000) * 0.5, 9);
    expect(over.outputCost).toBeCloseTo(0.01 * 2.5, 9);
  });

  it("applies the price correction main reports, as the usage dashboard does", async () => {
    await act(async () => {
      await syncPricingOverrides({
        getPricingOverrides: async () => [{ vendor: "gemini", model: "gemini-2.5-pro", inputPer1M: 1, outputPer1M: 2 }],
      });
    });
    const corrected = estimateFor("gemini", "gemini-2.5-pro", atPrompt(1_000_000), 1_000_000);
    // Taken whole: no catalog tier lifts the corrected rates past 200K.
    expect(corrected).toMatchObject({ pricingSource: "user", inputCost: 1, outputCost: 2 });
  });

  it("prices from the route's own price report where the catalog cannot", () => {
    const { result } = renderHook(() => useCostEstimate({ imageRoute: { kind: "openai" },
      entries: atPrompt(1_000_000), draft: { text: "" }, llmVendor: "openrouter", llmModel: "lab/unlisted-reasoner", maxOutputTokens: 1_000_000,
      pricingRoute: { reported: { prompt: "0.000001", completion: "0.000002" }, reportedAt: "https://openrouter.ai/api/v1/models" },
    }));
    expect(result.current.costEstimate).toMatchObject({ pricingKnown: true, pricingSource: "endpoint-report" });
    expect(result.current.costEstimate.outputCost).toBeCloseTo(2, 9);
  });

  it("shows no price from a model list read at another address than the route it is filed under", () => {
    const { result } = renderHook(() => useCostEstimate({ imageRoute: { kind: "openai" },
      entries: atPrompt(1_000_000), draft: { text: "" }, llmVendor: "openrouter", llmModel: "lab/unlisted-reasoner", maxOutputTokens: 1_000_000,
      pricingRoute: { reported: { prompt: "0.000001", completion: "0.000002" }, reportedAt: "https://proxy.invalid/v1/models" },
    }));
    expect(result.current.costEstimate).toMatchObject({ pricingKnown: false });
    expect(result.current.costEstimate.pricingSource).toBeUndefined();
  });

  it("says the catalog listed a zero instead of showing $0", () => {
    const listedZero = estimateFor("zai", "glm-4.7-flash", atPrompt(1_000), 1_000);
    expect(listedZero).toMatchObject({ pricingKnown: false, catalogListsZero: "zai/glm-4.7-flash" });
    expect(listedZero.pricingSource).toBeUndefined();
  });
});
