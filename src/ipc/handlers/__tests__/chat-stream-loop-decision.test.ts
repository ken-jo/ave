import { describe, expect, it, vi } from "vitest";

import type { PlatformConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import { projectSharedConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import type { TurnCallbacks, TurnDecisionEvent } from "../../../engine/turn/types.js";
import { runStreamedTurn } from "../chat-stream.js";
import { streamedKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { admittedTurn } from "./chat-test-helpers.js";
import { makeLoop } from "./chat-stream-test-helpers.js";

const DECISION: TurnDecisionEvent = {
  kind: "early_exit",
  branch: "round-cap",
  data: { assistantRoundsRun: 30, effectiveMaxRounds: 30, toolCalls: 41 },
};

describe("runStreamedTurn loop.decision emission", () => {
  it("publishes the session work revocation on completion", async () => {
    const { loop, runTurn } = makeLoop();
    runTurn.mockImplementation(admittedTurn({ text: "", toolCalls: [], route: "default", stopReason: "interrupted", projectWorkRevoked: true } as const));
    const sink = vi.fn();
    await runStreamedTurn(loop, "go", sink, streamedKeyboardTurn(loop));
    expect(sink).toHaveBeenCalledWith({ kind: "turn.completed", projectWorkRevoked: true, interrupted: true });
    expect(projectSharedConversationEvent({ kind: "turn.completed", projectWorkRevoked: true }))
      .toEqual({ kind: "turn.completed" });
  });
  it("publishes each decision the turn reports, verbatim", async () => {
    const { loop, runTurn } = makeLoop();
    runTurn.mockImplementation(async (..._args: unknown[]) => {
      (_args[1] as TurnCallbacks).onInputAdmitted?.();
      (_args[1] as TurnCallbacks).onDecision?.(DECISION);
      return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" };
    });
    const sink = vi.fn();

    await runStreamedTurn(loop, "go", sink, streamedKeyboardTurn(loop));

    const events = sink.mock.calls.map((call) => call[0] as PlatformConversationEvent);
    expect(events).toContainEqual({ kind: "loop.decision", decision: DECISION });
  });

  it("carries the per-kind counts through the usage report", async () => {
    const { loop, runTurn } = makeLoop();
    runTurn.mockImplementation(async (..._args: unknown[]) => {
      (_args[1] as TurnCallbacks).onInputAdmitted?.();
      (_args[1] as TurnCallbacks).onTurnSummary?.({
        turnDurationMs: 12,
        toolCount: 1,
        cumulativeToolMs: 4,
        tokensIn: 100,
        freshInputTokens: 90,
        tokensOut: 10,
        decisionCounts: { tool_batch: 2, early_exit: 1 },
      });
      return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" };
    });
    const sink = vi.fn();

    await runStreamedTurn(loop, "go", sink, streamedKeyboardTurn(loop));

    const events = sink.mock.calls.map((call) => call[0] as PlatformConversationEvent);
    expect(events).toContainEqual(expect.objectContaining({
      kind: "usage.reported",
      ownerDetail: expect.objectContaining({
        decisionCounts: { tool_batch: 2, early_exit: 1 },
      }),
    }));
  });

  it("stays out of the shared projection — a remote observer watches a conversation, not control flow", () => {
    expect(projectSharedConversationEvent({
      kind: "loop.decision",
      decision: DECISION,
    })).toBeUndefined();
  });
});


describe("nonterminal compaction failure delivery", () => {
  it("publishes a closed maintenance notice and still completes the chat turn", async () => {
    const { loop, runTurn } = makeLoop();
    runTurn.mockImplementation(async (...args: unknown[]) => {
      const callbacks = args[1] as TurnCallbacks;
      callbacks.onInputAdmitted?.();
      callbacks.onError?.("private provider failure", undefined, undefined, "compaction");
      callbacks.onTextDelta?.("normal answer");
      return { text: "done", toolCalls: [], route: "default", stopReason: "end_turn" };
    });
    const sink = vi.fn();
    await runStreamedTurn(loop, "go", sink, streamedKeyboardTurn(loop));
    const events = sink.mock.calls.map((call) => call[0] as PlatformConversationEvent);
    expect(events).toContainEqual({ kind: "compaction.failed" });
    expect(events.some((event) => event.kind === "turn.error")).toBe(false);
    expect(events).toContainEqual({ kind: "assistant.text.delta", text: "normal answer" });
    expect(events.some((event) => event.kind === "turn.completed")).toBe(true);
    expect(projectSharedConversationEvent({ kind: "compaction.failed" })).toBeUndefined();
  });
});
