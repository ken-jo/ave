import "../../../../../test/renderer/setup.js";

/** Use min(contextBudget, tpmLimit) for the ring; retain TPM separately in the tooltip for diagnosis. */
import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { estimateOutgoingUserMessageTokens } from "../../../../shared/multimodal-token-estimate.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useContextBudget, useContextUsage } from "../use-context-budget.js";
import { FALLBACK_CONTEXT_WINDOW } from "../../../../shared/model-host-policy.js";
import { getUsableContext, resolveContextWindowForRoute } from "../../../../shared/context-budget.js";
import { freshAllVendorBlocks } from "../../../../shared/llm-vendor-defaults.js";

describe("useContextBudget — effectiveBudget (Issue #912)", () => {
  it("uses the resolved prompt cap and clears it when the route changes", () => {
    const vendors = freshAllVendorBlocks();
    vendors.openai.model = "gpt-5.2";
    const route = resolveContextWindowForRoute({ provider: "openai", vendors });
    const { result, rerender } = renderHook(
      ({ inputLimit }: { inputLimit: number | undefined }) => useContextBudget({
        entries: [{ kind: "context_usage", tokensIn: 136_000, source: "compact-estimate" }],
        contextWindow: route.contextWindow, inputLimit,
      }),
      { initialProps: { inputLimit: route.inputLimit } },
    );
    expect(result.current.contextBudget).toBe(272_000);
    expect(result.current.contextOverflowPct).toBe(0.5);
    rerender({ inputLimit: undefined });
    expect(result.current.contextBudget).toBe(360_000);
  });

  it("uses turn_summary.tokensIn as the context-fill SOT", () => {
    const { result } = renderHook(() =>
      useContextBudget({
        entries: [
          {
            kind: "turn_summary",
            turnDurationMs: 100,
            toolCount: 1,
            cumulativeToolMs: 10,
            tokensIn: 320_000,
            freshInputTokens: 120_000,
            tokensOut: 4_000,
          },
        ],
        contextWindow: 400_000,
        llmVendor: "azure-foundry",
        llmModel: "gpt-5.4-mini",
      }),
    );

    expect(result.current.usedTokens).toBe(320_000);
    expect(result.current.contextBudget).toBe(360_000);
  });

  it("uses compact context_usage as the latest post-compact carrier", () => {
    const { result } = renderHook(() =>
      useContextBudget({
        entries: [
          {
            kind: "turn_summary",
            turnDurationMs: 100,
            toolCount: 0,
            cumulativeToolMs: 0,
            tokensIn: 320_000,
            freshInputTokens: 100_000,
            tokensOut: 4_000,
          },
          {
            kind: "context_usage",
            tokensIn: 42_000,
            source: "compact-estimate",
          },
        ],
        contextWindow: 400_000,
        llmVendor: "azure-foundry",
        llmModel: "gpt-5.4-mini",
      }),
    );

    expect(result.current.usedTokens).toBe(42_000);
  });

  it("adds the canonical composed draft estimate without recreating attachment policy", () => {
    const attachments = [
      { type: "text" as const, text: "<resource>서버 리소스 본문</resource>" },
      {
        type: "image" as const,
        image: "data:image/png;base64,abc",
        mimeType: "image/png",
        width: 2048,
        height: 512,
      },
    ];
    const draftTokenEstimate = estimateOutgoingUserMessageTokens("한글 초안", attachments, { kind: "conservative" });
    const { result } = renderHook(() =>
      useContextBudget({
        entries: [{ kind: "context_usage", tokensIn: 42_000, source: "compact-estimate" }],
        contextWindow: 400_000,
        llmVendor: "azure-foundry",
        llmModel: "gpt-5.4-mini",
        draftTokenEstimate,
      }),
    );

    expect(result.current.usedTokens).toBe(42_000 + draftTokenEstimate);
  });
  it("uses tpmLimit when smaller than contextBudget (nano)", () => {
    // gpt-5.4-nano: contextWindow=400K, host TPM default=200K → effectiveBudget=200K
    const { result } = renderHook(() =>
      useContextBudget({ entries: [], contextWindow: 400_000, llmVendor: "openai", llmModel: "gpt-5.4-nano" }),
    );
    expect(result.current.tpmLimit).toBe(200_000);
    expect(result.current.effectiveBudget).toBe(200_000);
    expect(result.current.effectiveBudget).toBeLessThan(result.current.contextBudget);
  });

  it("falls back to contextBudget when tpmLimit unset (most models)", () => {
    // claude-sonnet-4-6: no host TPM default → effectiveBudget == contextBudget
    const { result } = renderHook(() =>
      useContextBudget({ entries: [], contextWindow: 1_000_000, llmVendor: "claude", llmModel: "claude-sonnet-4-6" }),
    );
    expect(result.current.tpmLimit).toBeUndefined();
    expect(result.current.effectiveBudget).toBe(result.current.contextBudget);
  });

  it("uses OpenAI model spec for Azure OpenAI deployment ids", () => {
    const { result } = renderHook(() =>
      useContextBudget({ entries: [], contextWindow: 400_000, llmVendor: "azure-foundry", llmModel: "gpt-5.4-mini" }),
    );
    // gpt-5.4-mini now carries a host TPM default of 200K (org Tier-1, empirically grounded by the indexer-turn 429);
    // azure-foundry deployment ids inherit the full OpenAI spec incl. tpm → effectiveBudget = min(contextBudget, tpmLimit).
    expect(result.current.tpmLimit).toBe(200_000);
    expect(result.current.contextBudget).toBe(360_000);
    expect(result.current.effectiveBudget).toBe(200_000);
  });

  it("keeps contextBudget when tpmLimit happens to exceed it (defensive)", () => {
    // Synthetic scenario via unknown model at the host's fallback window. Even if a future model's host TPM default exceeded
    // its window, the ring stays bounded by the smaller value.
    const { result } = renderHook(() =>
      useContextBudget({ entries: [], contextWindow: FALLBACK_CONTEXT_WINDOW, llmVendor: "openai", llmModel: "nonexistent-model" }),
    );
    // unknown model has no host TPM default — fall through to contextBudget.
    expect(result.current.effectiveBudget).toBe(result.current.contextBudget);
  });

  it("divides by the window the route resolved, not by a second lookup of its own", () => {
    // The engine budgets compaction against `resolveContextWindowForRoute`.
    // A gateway-served model the pricing catalog has never heard of is exactly
    // the case where a renderer-side lookup would answer 128K while the engine
    // was working from the 229,376 the provider reported.
    const vendors = freshAllVendorBlocks();
    vendors["openai-compatible"].model = "a-model-no-catalog-knows";
    vendors["openai-compatible"].contextWindow = 229_376;
    const route = resolveContextWindowForRoute({
      provider: "openai-compatible",
      vendors,
    });
    expect(route).toMatchObject({ contextWindow: 229_376, source: "vendor-setting" });

    const { result } = renderHook(() =>
      useContextBudget({
        entries: [],
        contextWindow: route.contextWindow,
        llmVendor: "openai-compatible",
        llmModel: route.model,
      }),
    );

    expect(result.current.contextBudget).toBe(getUsableContext(229_376));
    // And a renderer-side pricing lookup would have said otherwise.
    expect(getUsableContext(FALLBACK_CONTEXT_WINDOW))
      .not.toBe(result.current.contextBudget);
  });

  it("does not project API context or TPM limits when the runtime has no verified usage contract", () => {
    const { result } = renderHook(() =>
      useContextBudget({
        entries: [],
        // These deliberately stale API values must be ignored.
        contextWindow: 400_000,
        llmVendor: "openai",
        llmModel: "gpt-5.4-nano",
        draftTokenEstimate: 99_999,
        enabled: false,
      }),
    );

    expect(result.current).toMatchObject({
      usedTokens: 0,
      contextBudget: 0,
      effectiveBudget: 0,
      contextOverflowPct: 0,
      isTpmOverflow: false,
    });
    expect(result.current.tpmLimit).toBeUndefined();
    expect(result.current.tpmPct).toBeUndefined();
  });
});

it("shares numeric usage across assistant edits but recomputes corrected or evicted summaries", () => {
  const summary = (tokensOut: number): ChatEntry => ({
    kind: "turn_summary", turnDurationMs: 100, toolCount: 1, cumulativeToolMs: 10,
    tokensIn: 900, freshInputTokens: 800, tokensOut,
  });
  const first = summary(12);
  const old: ChatEntry[] = [first, { kind: "assistant", text: "discarded" }];
  const hook = renderHook(({ entries, enabled }) => useContextUsage(entries, enabled), {
    initialProps: { entries: old, enabled: true },
  });
  const initial = hook.result.current;
  expect(initial).toEqual({ lastCarrier: 0, contextCarrierTokens: 900, completedTurnOutputs: [12] });
  const live: ChatEntry[] = [first, { kind: "assistant", text: "edited" }];
  hook.rerender({ entries: live, enabled: true });
  expect(hook.result.current).toBe(initial);
  const compact: ChatEntry = { kind: "context_usage", tokensIn: 0, source: "compact-estimate" };
  const next = [...live, summary(44), compact];
  hook.rerender({ entries: next, enabled: true });
  expect(hook.result.current).toMatchObject({ contextCarrierTokens: 0, completedTurnOutputs: [12, 44] });
  expect(initial.completedTurnOutputs).toEqual([12]);
  hook.rerender({ entries: [summary(55), ...next.slice(1)], enabled: true });
  expect(hook.result.current.completedTurnOutputs).toEqual([55, 44]);
  hook.rerender({ entries: [compact], enabled: true });
  expect(hook.result.current).toMatchObject({ contextCarrierTokens: 0, completedTurnOutputs: [] });
  hook.rerender({ entries: next, enabled: false });
  expect(hook.result.current).toMatchObject({ contextCarrierTokens: null, completedTurnOutputs: [] });
  hook.rerender({ entries: next, enabled: true });
  expect(hook.result.current.completedTurnOutputs).toEqual([12, 44]);
  hook.unmount();
});
