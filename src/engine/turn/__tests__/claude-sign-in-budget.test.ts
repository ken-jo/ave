import { describe, expect, it } from "vitest";
import { getModelPreflightThreshold } from "../../auto-compact.js";
import type { ConversationLoop } from "../../conversation-loop.js";
import { contextBudgetForCurrentRuntime, type RouteRuntime } from "../compaction.js";
import type { SubscriptionChatRuntimeSelection } from "../../../shared/subscription-runtime.js";

const budget = (
  selection: Omit<SubscriptionChatRuntimeSelection, "kind">,
  reported: ConversationLoop["lastReportedSubscriptionContextWindow"] = null,
) => contextBudgetForCurrentRuntime({
  provider: { subscriptionRuntime: { kind: "subscription", ...selection } },
  lastReportedSubscriptionContextWindow: reported,
} as unknown as RouteRuntime);

describe("context budget of the Claude sign-in", () => {
  it.each([
    ["a listed model of 1,000,000 tokens", "claude-opus-5-5", undefined, 104_857, 131_072],
    ["a listed model of 200,000 tokens", "claude-haiku-4-5", undefined, 104_857, 131_072],
    ["a smaller window the runtime stated", "claude-opus-5-5", 128_000, 78_400, 98_000],
    ["a larger window the runtime stated", "claude-opus-5-5", 1_000_000, 104_857, 131_072],
    ["a model nobody knows", "claude-unlisted-model", undefined, 29_600, 37_000],
    ["a model only the runtime knows", "claude-unlisted-model", 200_000, 104_857, 131_072],
    ["the runtime's own default", undefined, undefined, 29_600, 37_000],
    ["the runtime's own default once stated", undefined, 1_000_000, 104_857, 131_072],
  ])("%s", (_name, model, contextWindow, preflight, usableContext) => {
    const reported = contextWindow === undefined
      ? null : { provider: "claude-code" as const, model: model ?? "claude-opus-5-5", contextWindow };
    expect(budget({ provider: "claude-code", ...(model ? { model } : {}) }, reported)).toMatchObject({ preflight, usableContext });
  });

  it("does not use a window stated for another model or by another runtime", () => {
    for (const reported of [
      { provider: "claude-code" as const, model: "claude-haiku-4-5", contextWindow: 64_000 },
      { provider: "codex" as const, model: "claude-opus-5-5", contextWindow: 64_000 },
    ]) expect(budget({ provider: "claude-code", model: "claude-opus-5-5" }, reported).preflight).toBe(104_857);
  });

  it("leaves the other sign-ins and an own Claude key as they are", () => {
    expect(budget({ provider: "kimi-code", model: "claude-opus-5-5" }).preflight).toBe(29_600);
    expect(getModelPreflightThreshold("claude", "claude-opus-5-5")).toBe(768_000);
    expect(getModelPreflightThreshold("claude", "claude-haiku-4-5")).toBe(128_000);
  });
});
