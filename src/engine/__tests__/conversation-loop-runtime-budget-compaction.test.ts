// In-turn compaction must measure the request against the runtime that will receive it, not the API-key provider in settings.
import { describe, expect, it, vi } from "vitest";

vi.mock("../structured-compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../structured-compact.js")>();
  return { ...actual, compactWithBoundary: vi.fn(actual.compactWithBoundary) };
});

import { compactWithBoundary } from "../structured-compact.js";

import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { getModelPreflightThreshold } from "../auto-compact.js";
import { makeConversationLoopMemoryReviewer, makeSyntheticCompactResult } from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

class KimiSubscriptionToolLoopProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  readonly subscriptionRuntime = { kind: "subscription", provider: "kimi-code" } as const;
  private index = 0;

  constructor(private readonly toolRounds: number) {}

  async *streamTurn(_input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const round = this.index++;
    if (round < this.toolRounds) {
      yield { type: "tool_call", id: `tu-${round}`, name: "probe", input: { n: round } };
      yield { type: "message_complete", stopReason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "done" };
    yield { type: "message_complete", stopReason: "end_turn" };
  }
}

describe("ConversationLoop in-turn compaction budget", () => {
  it("compacts against the active Kimi subscription budget rather than an inactive API-key provider", async () => {
    vi.mocked(compactWithBoundary).mockImplementation(async ({ messages }) => {
      const result = makeSyntheticCompactResult(messages);
      if (!result.boundary) throw new Error("synthetic compaction has a boundary");
      return { ...result, boundary: { ...result.boundary, structuredSummary: { templateVersion: 1, sections: {}, raw: "summary" } } };
    });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "probe", description: "returns a sizeable result", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: { n: { type: "number" } } },
      // Thirty of these cross the Kimi preflight (about 29.6K tokens) but stay far below the Claude one.
      execute: async () => ({ output: `RESULT ${"x".repeat(4_000)}`, isError: false }),
    }));
    const settings = {
      ...fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-6" }),
      activeChatRuntime: { kind: "subscription" as const, provider: "kimi-code" as const },
    };
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: { get: (key: string) => (key === "chat" ? { autoCompact: true } : settings), getSecret: () => "test-key" },
      toolRegistry,
      memoryReviewer: makeConversationLoopMemoryReviewer(),
    }));
    (loop as { provider: LLMProvider | null }).provider = new KimiSubscriptionToolLoopProvider(30);
    const decisions: TurnDecisionEvent[] = [];

    await loop.runTurn("deep tool loop", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });

    // The round check measured the request against the Kimi budget, which these results crossed.
    const checked = decisions.filter((event) => event.kind === "compact.auto");
    expect(checked.length).toBeGreaterThan(0);
    const thresholds = new Set(checked.map((event) => Number(event.data?.threshold)));
    expect(thresholds.size).toBe(1);
    const [kimi] = [...thresholds];
    expect(kimi).toBeLessThan(getModelPreflightThreshold("claude", "claude-sonnet-4-6") / 2);
    expect(Number(checked[0]?.data?.projected)).toBeGreaterThanOrEqual(Number(kimi));
    // Compaction is the only in-turn bound on history, so the check must end in a compaction, not only measure.
    expect(checked).toContainEqual(expect.objectContaining({ branch: "fired" }));
    expect(vi.mocked(compactWithBoundary)).toHaveBeenCalled();
  });
});
