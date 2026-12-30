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

  it("reuses TurnSummary identity for unchanged turn_summary entries across appends", () => {
    const beforeWithSub = indexTurnSummaries(entries);
    const beforeWithoutSub = indexTurnSummaries(entries, { includeSubscriptionUsage: false });
    const extended: ChatEntry[] = [
      ...entries,
      { kind: "user", text: "next" },
      {
        kind: "turn_summary",
        turnDurationMs: 2,
        toolCount: 1,
        cumulativeToolMs: 1,
        tokensIn: 10,
        freshInputTokens: 8,
        tokensOut: 2,
      },
    ];
    const afterWithSub = indexTurnSummaries(extended);
    const afterWithoutSub = indexTurnSummaries(extended, { includeSubscriptionUsage: false });

    expect(afterWithSub.get(0)).toBe(beforeWithSub.get(0));
    expect(afterWithoutSub.get(0)).toBe(beforeWithoutSub.get(0));
    expect(afterWithSub.get(0)).not.toBe(afterWithoutSub.get(0));
    expect(afterWithSub.get(2)?.turnDurationMs).toBe(2);
  });
});
