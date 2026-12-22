// Every streamed turn announces its input once so non-submitting surfaces can render the same row.
import { describe, expect, it, vi } from "vitest";
import type { PlatformConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import { projectSharedConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import type { TurnCallbacks, TurnResult } from "../../../engine/turn/types.js";
import { runStreamedTurn } from "../chat-stream.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { streamedKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { makeLoop } from "./chat-stream-test-helpers.js";

function eventsOf(sink: ReturnType<typeof vi.fn>): PlatformConversationEvent[] {
  return sink.mock.calls.map((call) => call[0] as PlatformConversationEvent);
}

it("rejects an intent routed to another caller before publishing the turn", async () => {
  const { loop, runTurn } = makeLoop();
  const sink = vi.fn();
  const send = structuredClone(streamedKeyboardTurn(loop, "Question"));
  await expect(runStreamedTurn(loop, "Question", sink, { ...send, keyboardSurface: testSurface({ isDestroyed: () => false }) }))
    .rejects.toMatchObject({ name: "InputAttestationError", code: "attestation-surface-mismatch" });
  expect(sink).not.toHaveBeenCalled();
  expect(runTurn).not.toHaveBeenCalled();
});

it("rejects a resolved turn without admission even when it reports a normal stop", async () => {
  const { loop } = makeLoop();
  const sink = vi.fn();
  loop.runTurn = async () => ({ text: "", toolCalls: [], route: "general", stopReason: "end_turn" });
  await expect(runStreamedTurn(loop, "hello", sink, streamedKeyboardTurn(loop, "hello")))
    .rejects.toThrow("turn-not-admitted");
  expect(sink).not.toHaveBeenCalled();
});

it("rejects an already cancelled stream without announcing it", async () => {
  const { loop, runTurn } = makeLoop();
  const sink = vi.fn();
  await expect(runStreamedTurn(loop, "hello", sink, { ...streamedKeyboardTurn(loop, "hello"), abortSignal: AbortSignal.abort() }))
    .rejects.toThrow("turn-cancelled-before-start");
  expect(runTurn).not.toHaveBeenCalled();
  expect(sink).not.toHaveBeenCalled();
});

describe("runStreamedTurn answer receipts", () => {
  const round = { roundIndex: 0, text: "Answer", thought: "", stopReason: "end_turn", hasToolCalls: false, messageId: "answer-row" } as const;
  const success: TurnResult = { text: round.text, toolCalls: [], route: "default", stopReason: "end_turn" };

  it.each([
    ["keyboard", undefined],
    ["admitted queue input", { inputOrigin: "queue-auto", queueDelivery: "queue" }],
  ] as const)("announces the canonical answer for %s only after the turn settles", async (_source, options) => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    runTurn.mockImplementation(async (_input, callbacks) => {
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, messageId: "earlier-row", continuesForGuidance: true });
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, roundIndex: 1 });
      expect(eventsOf(sink).find(event => event.kind === "turn.completed")).toBeUndefined();
      return success;
    });
    await runStreamedTurn(loop, "Question", sink, options ?? streamedKeyboardTurn(loop, "Question"));
    const receipt = { kind: "turn.completed", ownerDetail: { answerMessageId: round.messageId } } as const;
    expect(eventsOf(sink).at(-1)).toEqual(receipt);
    expect(projectSharedConversationEvent(receipt)).toEqual({ kind: "turn.completed" });
  });

  it.each([
    ["after a stream failure", { stopReason: "stream-error" }],
    ["after interruption", { stopReason: "interrupted" }],
    ["after a prompt hook block", { stopReason: "blocked" }],
    ["for a command", { route: "command" }],
  ] as const)("omits the receipt %s even when text arrived", async (_reason, outcome) => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    runTurn.mockImplementation(async (_input, callbacks) => {
      (callbacks as TurnCallbacks).onAssistantRound?.(round);
      return { ...success, ...outcome };
    });
    await runStreamedTurn(loop, "Question", sink, streamedKeyboardTurn(loop, "Question"));
    expect(eventsOf(sink).at(-1)).toMatchObject({ kind: "turn.completed" });
    expect(eventsOf(sink).at(-1)).not.toHaveProperty("ownerDetail");
  });

  it.each(["aborted", "no answer text", "sub-agent delivery"] as const)("omits the receipt for %s", async reason => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    const abort = new AbortController();
    runTurn.mockImplementation(async (_input, callbacks) => {
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, text: reason === "no answer text" ? " \n " : round.text });
      if (reason === "aborted") abort.abort();
      return success;
    });
    const origin = reason === "sub-agent delivery"
      ? { inputOrigin: "agent-message", subAgentReport: {} } as const
      : streamedKeyboardTurn(loop, "Question");
    await runStreamedTurn(loop, "Question", sink, { ...origin, abortSignal: abort.signal });
    expect(eventsOf(sink).at(-1)).toEqual({ kind: "turn.completed" });
  });
});

describe("runStreamedTurn on a deleted conversation", () => {
  it("refuses a host-started turn (goal revival) before announcing anything", async () => {
    const { loop, runTurn } = makeLoop();
    Object.assign(loop, { holdsDeletedSession: () => true });
    const sink = vi.fn();

    await expect(runStreamedTurn(loop, "Continue toward the goal", sink, { inputOrigin: "agent-message", hostSubmitted: true }))
      .rejects.toThrow("session-changed");
    expect(sink).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe("runStreamedTurn user.message emission", () => {
  it("publishes the turn input with its host-resolved origin right after turn.started", async () => {
    const { loop } = makeLoop();
    const sink = vi.fn();

    await runStreamedTurn(loop, "안녕, 데스크톱", sink, {
      inputOrigin: "platform-bridge",
    });

    const events = eventsOf(sink);
    expect(events[0]).toEqual({ kind: "turn.started" });
    expect(events[1]).toMatchObject({
      kind: "user.message",
      origin: "platform-bridge",
      ownerDetail: { text: "안녕, 데스크톱" },
    });
    const announced = events[1] as { ownerDetail: { messageId?: unknown } };
    expect(typeof announced.ownerDetail.messageId).toBe("string");
  });

  it("emits uniformly for desktop keyboard turns too — one stream, two origins", async () => {
    const { loop } = makeLoop();
    const sink = vi.fn();

    await runStreamedTurn(loop, "local question", sink, streamedKeyboardTurn(loop, "local question"));

    expect(eventsOf(sink)).toContainEqual(expect.objectContaining({
      kind: "user.message",
      origin: "user-keyboard",
      ownerDetail: expect.objectContaining({ text: "local question" }),
    }));
  });

  it("prefers the caller-supplied displayText so folded replay rows keep what the user saw", async () => {
    const { loop } = makeLoop();
    const sink = vi.fn();

    await runStreamedTurn(loop, "summarize [Resource #1]\n<fenced resource body>", sink, {
      ...streamedKeyboardTurn(loop, "summarize [Resource #1]\n<fenced resource body>"),
      displayText: "summarize [Resource #1]",
    });

    expect(eventsOf(sink)).toContainEqual(expect.objectContaining({
      kind: "user.message",
      origin: "user-keyboard",
      ownerDetail: expect.objectContaining({ text: "summarize [Resource #1]" }),
    }));
  });
});
