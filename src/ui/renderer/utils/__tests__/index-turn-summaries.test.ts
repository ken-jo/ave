import { describe, expect, it } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { indexTurnSummaries } from "../index-turn-summaries.js";

const subscriptionUsage = [{ provider: "example" }];
const entries = [
  { kind: "user", text: "hi" },
  { kind: "turn_summary", turnDurationMs: 1, toolCount: 0, cumulativeToolMs: 0, tokensIn: 1, freshInputTokens: 1, tokensOut: 1, subscriptionUsage },
] as unknown as ChatEntry[];

describe("indexTurnSummaries", () => {
  it("keeps subscription usage by default", () => {
    expect(indexTurnSummaries(entries).get(0)?.subscriptionUsage).toBe(subscriptionUsage);
  });

  it("drops subscription usage when asked", () => {
    const summary = indexTurnSummaries(entries, { includeSubscriptionUsage: false }).get(0);
    expect(summary).toBeDefined();
    expect(summary).not.toHaveProperty("subscriptionUsage");
  });
});
