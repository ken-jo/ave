import { describe, expect, it, vi } from "vitest";
import { createSubscriptionUsageCollector, recordSubscriptionRoundTelemetry, type SubscriptionContextTelemetryTarget } from "../subscription-usage-telemetry.js";
import type { StreamCollectResult } from "../stream-collector.js";

const info = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger.js", () => ({ createLogger: () => ({ info }) }));

describe("the provider's count of the context", () => {
  const completed: Extract<StreamCollectResult, { kind: "ok" }> = {
    kind: "ok", text: "Done.", thought: "", thinkingBlocks: [], toolCalls: [], stopReason: "tool_use",
  };
  const record = (provider: "claude-code" | "codex", stream: typeof completed, isTerminal: boolean) => {
    const target: SubscriptionContextTelemetryTarget = {
      lastRoundInputProjection: { totalTokens: 100 }, lastRoundProviderInputTokens: 0,
      lastContextInputTokens: 0, lastContextInputProjectionTokens: 0, lastReportedSubscriptionContextWindow: null,
    };
    const collector = createSubscriptionUsageCollector();
    recordSubscriptionRoundTelemetry(target, collector, { kind: "subscription", provider, model: "fixture-model" }, stream, isTerminal);
    return { target, usage: collector.values };
  };

  it("is taken on a tool round, and usage stays the local estimate", () => {
    const { target, usage } = record("claude-code", {
      ...completed, subscriptionContext: { model: "fixture-model", inputTokens: 140, contextWindow: 200_000 },
    }, false);
    expect(target).toMatchObject({
      lastRoundProviderInputTokens: 140, lastContextInputTokens: 140, lastContextInputProjectionTokens: 100,
      lastReportedSubscriptionContextWindow: { provider: "claude-code", model: "fixture-model", contextWindow: 200_000 },
    });
    expect(usage).toMatchObject([{ source: "local-estimate", inputTokens: 100 }]);
  });

  it("logs the cache counts a runtime stated, and never turns them into usage", () => {
    info.mockClear();
    const { usage } = record("claude-code", {
      ...completed, subscriptionContext: { model: "fixture-model", inputTokens: 140, cacheReadTokens: 90, cacheWriteTokens: 0 },
    }, false);
    expect(info.mock.calls).toEqual([["subscription round: provider=claude-code model=fixture-model input=140 cacheRead=90 cacheWrite=0"]]);
    expect(usage).toMatchObject([{ source: "local-estimate", billable: false, inputTokens: 100 }]);
    expect(usage[0]).not.toHaveProperty("cacheReadTokens");
    expect(usage[0]).not.toHaveProperty("cacheWriteTokens");

    info.mockClear();
    record("claude-code", { ...completed, subscriptionContext: { model: "fixture-model", inputTokens: 140 } }, false);
    expect(info.mock.calls).toEqual([["subscription round: provider=claude-code model=fixture-model input=140 cacheRead=unstated cacheWrite=unstated"]]);
  });

  it("updates Codex input counts without losing a previously reported window", () => {
    const runtime = { kind: "subscription", provider: "codex", model: "fixture-model" } as const;
    const subscriptionUsage = {
      provider: "codex", model: runtime.model, source: "provider-reported", billable: false, inputTokens: 140, outputTokens: 1, totalTokens: 141,
    } as const;
    const { target } = record("codex", {
      ...completed, subscriptionUsage: { ...subscriptionUsage, contextWindow: 128_000 },
    }, true);
    recordSubscriptionRoundTelemetry(target, createSubscriptionUsageCollector(), runtime, {
      ...completed, subscriptionUsage: { ...subscriptionUsage, inputTokens: 210, totalTokens: 211 },
    }, true);
    expect(target.lastContextInputTokens).toBe(210);
    expect(target.lastReportedSubscriptionContextWindow).toEqual({
      provider: "codex", model: runtime.model, contextWindow: 128_000,
    });
  });

  it("is not taken from an estimate, nor from Codex usage in the middle of a turn", () => {
    const subscriptionUsage = {
      provider: "codex", model: "fixture-model", source: "provider-reported", billable: false, inputTokens: 140, outputTokens: 1, totalTokens: 141,
    } as const;
    expect(record("claude-code", completed, true).target.lastContextInputTokens).toBe(0);
    expect(record("codex", { ...completed, subscriptionUsage }, false).target.lastContextInputTokens).toBe(0);
    expect(record("codex", { ...completed, subscriptionUsage }, true).target.lastContextInputTokens).toBe(140);
  });
});

describe("local subscription output accounting", () => {
  it("counts generated reasoning even when it is not replayed in later inputs", () => {
    const collector = createSubscriptionUsageCollector();
    const runtime = { kind: "subscription", provider: "codex", model: "fixture-model" } as const;
    const completed: Extract<StreamCollectResult, { kind: "ok" }> = {
      kind: "ok", text: "Done.", thought: "", thinkingBlocks: [], toolCalls: [], stopReason: "end_turn",
    };
    const visibleOnly = collector.record(runtime, completed, 100);
    const withReasoning = collector.record(runtime, {
      ...completed, thought: "Inspect the dependency graph before changing the implementation. ".repeat(100),
    }, 100);

    expect(visibleOnly).toBeDefined();
    expect(withReasoning).toMatchObject({
      source: "local-estimate", billable: false, inputTokens: 100,
    });
    expect(withReasoning!.outputTokens).toBeGreaterThan(visibleOnly!.outputTokens + 100);
    expect(withReasoning!.totalTokens).toBe(withReasoning!.inputTokens + withReasoning!.outputTokens);
  });
});
