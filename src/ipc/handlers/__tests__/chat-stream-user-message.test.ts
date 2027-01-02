// Every streamed turn announces its input once so non-submitting surfaces can render the same row.
import { describe, expect, it, vi } from "vitest";
import type { PlatformConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import { projectSharedConversationEvent } from "../../../engine/conversation-platform-protocol.js";
import type { TurnCallbacks, TurnResult } from "../../../engine/turn/types.js";
import { ConversationInputBinding } from "../conversation-input.js";
import { runStreamedTurn } from "../chat-stream.js";
import { streamedKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as owners from "../../../shared/ave-home-configuration-access.js";
import { SessionCore } from "../../../main/session-core.js";
import * as runtime from "../../../main/session-runtime.js";
import { ConversationInputQueue } from "../../../engine/conversation-input-queue.js";
import { makeLoop, settingsService } from "./chat-stream-test-helpers.js";

function eventsOf(sink: ReturnType<typeof vi.fn>): PlatformConversationEvent[] {
  return sink.mock.calls.map((call) => call[0] as PlatformConversationEvent);
}

it("rejects an already cancelled stream without announcing it", async () => {
  const { loop, runTurn } = makeLoop();
  const sink = vi.fn();
  await expect(runStreamedTurn(loop, "hello", sink, { ...streamedKeyboardTurn(loop), abortSignal: AbortSignal.abort() }))
    .rejects.toThrow("turn-cancelled-before-start");
  expect(runTurn).not.toHaveBeenCalled();
  expect(sink).not.toHaveBeenCalled();
});

describe("new message admission during writer recovery", () => {
  it.each(["same", "replacement", "stopped", "switched", "host lost"] as const)(
    "drains the previous ticket before binding a new keyboard send (%s)", async outcome => {
      const { loop, runTurn } = makeLoop();
      const prior = deferred<void>();
      const stop = new AbortController();
      const old = new AbortController();
      const next = new AbortController();
      const core = new SessionCore(process.execPath, () => { throw new Error("unexpected launch"); }, 1000);
      vi.spyOn(runtime, "sessionCore").mockReturnValue(core);
      vi.spyOn(core, "ownsProfile", "get").mockReturnValue(true);
      const epoch = vi.spyOn(core, "profileEpoch", "get").mockReturnValue(1);
      const signal = vi.spyOn(core, "profileSignal", "get").mockReturnValue(old.signal);
      vi.spyOn(core, "pendingTurnTransfer").mockImplementation(id => id === loop.getSessionId() ? prior.promise : undefined);
      owners.setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
      const sink = vi.fn();
      runTurn.mockImplementation(async (_text, callbacks, active) => {
        expect((active as AbortSignal).aborted).toBe(false);
        (callbacks as TurnCallbacks).onInputAdmitted?.();
        return { text: "done", toolCalls: [], route: "general", stopReason: "end_turn" };
      });
      try {
        const pending = runStreamedTurn(loop, "hello", sink, { ...streamedKeyboardTurn(loop), abortSignal: stop.signal });
        expect(runTurn).not.toHaveBeenCalled();
        expect(sink).not.toHaveBeenCalled();
        if (outcome === "replacement") {
          old.abort();
          epoch.mockReturnValue(2);
          signal.mockReturnValue(next.signal);
        }
        if (outcome === "stopped") stop.abort();
        if (outcome === "switched") Object.defineProperty(loop, "sessionEpoch", { value: 2 });
        if (outcome === "host lost") owners.setAveHomeConfigurationOwner(undefined);
        if (outcome !== "stopped") prior.resolve();
        if (outcome === "same" || outcome === "replacement") {
          await expect(pending).resolves.toMatchObject({ text: "done" });
          expect(runTurn).toHaveBeenCalledOnce();
          expect(eventsOf(sink).map(event => event.kind)).toEqual(["turn.started", "user.message", "turn.completed"]);
        } else {
          await expect(pending).rejects.toThrow(outcome === "stopped" ? "turn-cancelled-before-start"
            : outcome === "switched" ? "session-changed" : "session-owner-unavailable");
          expect(runTurn).not.toHaveBeenCalled();
          expect(sink).not.toHaveBeenCalled();
        }
      } finally {
        prior.resolve();
        owners.setAveHomeConfigurationOwner(undefined);
        vi.restoreAllMocks();
      }
    },
  );

  it.each(["restored", "stopped", "fast"] as const)("announces only a prolonged private reconnection (%s)", async outcome => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    const stop = new AbortController();
    const ready = deferred<AbortSignal>();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(AbortSignal.abort());
    const recover = vi.spyOn(owners, "restoreSessionInputOwner").mockReturnValue(ready.promise);
    runTurn.mockImplementation(async (_text, callbacks) => {
      (callbacks as TurnCallbacks).onInputAdmitted?.();
      return { text: "done", toolCalls: [], route: "general", stopReason: "end_turn" };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = runStreamedTurn(loop, "input", sink, { ...streamedKeyboardTurn(loop), abortSignal: stop.signal });
      await vi.advanceTimersByTimeAsync(99);
      expect(sink).not.toHaveBeenCalled();
      if (outcome !== "fast") {
        await vi.advanceTimersByTimeAsync(1);
        expect(eventsOf(sink)).toEqual([{ kind: "resume.progress", ownerDetail: { stage: "reconnecting" } }]);
        expect(projectSharedConversationEvent(eventsOf(sink)[0])).toBeUndefined();
        expect(runTurn).not.toHaveBeenCalled();
      }
      if (outcome === "stopped") {
        stop.abort();
        await expect(pending).rejects.toThrow("turn-cancelled-before-start");
        expect(sink).toHaveBeenCalledOnce();
        expect(runTurn).not.toHaveBeenCalled();
      } else {
        ready.resolve(new AbortController().signal);
        await pending;
        expect(runTurn).toHaveBeenCalledOnce();
        expect(eventsOf(sink).map(event => event.kind === "resume.progress" ? event.ownerDetail.stage : event.kind)).toEqual([
          ...(outcome === "fast" ? [] : ["reconnecting", "reconnected"]), "turn.started", "user.message", "turn.completed",
        ]);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      owner.mockRestore();
      recover.mockRestore();
    }
  });

  it("asks for manual retry instead of replaying a started claim on a replacement", async () => {
    const { loop, runTurn } = makeLoop();
    const first = new AbortController();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValueOnce(first.signal)
      .mockReturnValue(new AbortController().signal);
    const sink = vi.fn();
    runTurn.mockImplementation(async () => {
      first.abort();
      return { text: "", toolCalls: [], route: "general", stopReason: "interrupted" };
    });
    try {
      await expect(runStreamedTurn(loop, "input", sink, streamedKeyboardTurn(loop))).rejects.toThrow("session-owner-retry");
      expect(runTurn).toHaveBeenCalledOnce();
      expect(sink).not.toHaveBeenCalled();
    } finally {
      owner.mockRestore();
    }
  });

  it.each(["reject", "interrupt"])("keeps a local stop distinct from owner loss before admission (%s)", async end => {
    const { loop, runTurn } = makeLoop();
    const stop = new AbortController();
    const generation = new AbortController();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(generation.signal);
    const sink = vi.fn();
    runTurn.mockImplementation(async () => {
      stop.abort();
      generation.abort();
      if (end === "reject") throw new Error("owner lost");
      return { text: "", toolCalls: [], route: "general", stopReason: "interrupted" };
    });
    try {
      await expect(runStreamedTurn(loop, "input", sink, { ...streamedKeyboardTurn(loop), abortSignal: stop.signal }))
        .rejects.toThrow("turn-cancelled-before-start");
      expect(sink).not.toHaveBeenCalled();
    } finally {
      owner.mockRestore();
    }
  });

  it.each([
    ["session-owner-paused", "session-owner-paused"],
    ["session-owner-retry", "session-owner-retry"],
    ["private details", "send-failed"],
  ])(
    "exposes only safe queue refusal codes (%s)", (message, reason) => {
      let refuse!: (result: unknown) => void;
      const binding = new ConversationInputBinding(() => 1, {
        getSessionId: () => "session", isCurrent: () => true, isReady: () => true, isHeld: () => false,
        isBusy: () => false, isTurnRunning: () => false, publish: () => {},
        send: (_claim, _admission, finish) => { refuse = finish; return true; },
      });
      try {
        binding.current().add("input", "queue");
        binding.reconcile();
        refuse(new Error(message));
        expect(binding.current().snapshot().rows[0]?.delivery).toEqual({ state: "paused", reason });
      } finally {
        binding.retire();
      }
    },
  );

  it.each(["lost", "paused", "returned", "claim", "resume", "error", "accepted"] as const)("only removes an admitted queue row (%s)", async phase => {
    const { loop, runTurn } = makeLoop();
    const queue = new ConversationInputQueue();
    queue.add("queued input", "queue");
    let request = "";
    expect(queue.tryClaim(({ requestId }) => { request = requestId; return true; })).toBe(true);
    const generation = new AbortController();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(generation.signal);
    const recover = vi.spyOn(owners, "restoreSessionInputOwner");
    const paused = vi.spyOn(owners, "sessionTurnOwnerPaused").mockReturnValue(phase === "paused");
    if (phase === "lost" || phase === "paused") generation.abort();
    runTurn.mockImplementation(async (_text, callbacks) => {
      const turn = callbacks as TurnCallbacks;
      if (phase === "resume") turn.onResumeProgress?.({ stage: "reading" });
      if (phase === "error") turn.onError?.("unavailable");
      if (phase !== "accepted") {
        generation.abort();
        if (phase === "returned") owner.mockReturnValue(new AbortController().signal);
        return { text: "", toolCalls: [], route: "general", stopReason: "interrupted" };
      }
      expect(queue.snapshot().rows).toHaveLength(1);
      turn.onInputAdmitted?.();
      return { text: "done", toolCalls: [], route: "general", stopReason: "end_turn" };
    });
    try {
      const events: string[] = [];
      const pending = runStreamedTurn(loop, "queued input", event => {
        events.push(event.kind);
        if (event.kind === "turn.started") queue.admit(request);
      }, {
        ...(phase === "claim" ? streamedKeyboardTurn(loop) : { settingsService, inputOrigin: "queue-auto" as const }),
        hostSubmitted: true, queueDelivery: phase === "claim" ? "interrupt" : "queue",
      });
      if (phase === "accepted") {
        await pending;
        expect(queue.snapshot().rows).toHaveLength(0);
        expect(events).toEqual(["turn.started", "user.message", "turn.completed"]);
      } else {
        await expect(pending).rejects.toThrow(phase === "paused" ? "session-owner-paused"
          : phase === "returned" ? "session-owner-retry" : "session-owner-unavailable");
        expect(queue.refuse(request, "send-failed")).toBe(true);
        expect(queue.snapshot().rows).toMatchObject([{ text: "queued input", delivery: { state: "paused" } }]);
        expect(events).not.toContain("turn.started");
        expect(events).not.toContain("user.message");
      }
      expect(runTurn).toHaveBeenCalledTimes(phase === "lost" || phase === "paused" ? 0 : 1);
      expect(recover).not.toHaveBeenCalled();
    } finally {
      owner.mockRestore();
      recover.mockRestore();
      paused.mockRestore();
    }
  });

  it("requires a fresh proof for this session before requesting a manual recovery", async () => {
    const { loop, runTurn } = makeLoop();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(AbortSignal.abort());
    const recover = vi.spyOn(owners, "restoreSessionInputOwner").mockRejectedValue(new Error("offline"));
    const input = streamedKeyboardTurn(loop);
    const sink = vi.fn();
    const send = (keyboard: typeof input.keyboard) => runStreamedTurn(loop, "input", sink, { ...input, keyboard });
    try {
      await expect(send({ ...input.keyboard, intent: undefined })).rejects.toMatchObject({ code: "keyboard-intent-unavailable" });
      await expect(send({ ...input.keyboard, sessionId: "other" })).rejects.toMatchObject({ code: "keyboard-intent-mismatch" });
      expect(recover).not.toHaveBeenCalled();
      await expect(send(input.keyboard)).rejects.toThrow("session-owner-unavailable");
      await expect(send(input.keyboard)).rejects.toMatchObject({ code: "keyboard-intent-unavailable" });
      expect(recover).toHaveBeenCalledOnce();
      expect(runTurn).not.toHaveBeenCalled();
      expect(sink).not.toHaveBeenCalled();
    } finally {
      owner.mockRestore();
      recover.mockRestore();
    }
  });

  it("never waits for a new writer to resume a previous command", async () => {
    const { loop, runTurn } = makeLoop();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(AbortSignal.abort());
    const recover = vi.spyOn(owners, "restoreSessionInputOwner");
    runTurn.mockResolvedValue({ text: "", toolCalls: [], route: "general", stopReason: "interrupted" });
    try {
      await runStreamedTurn(loop, "/clear", vi.fn(), { ...streamedKeyboardTurn(loop), resumesInterruptedTurn: true });
      expect(recover).not.toHaveBeenCalled();
      expect(runTurn).toHaveBeenCalledOnce();
    } finally {
      owner.mockRestore();
      recover.mockRestore();
    }
  });

  it.each(["restored", "failed", "cancelled", "switched", "lost during claim"] as const)("does not announce or replay a missing input (%s)", async outcome => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    const ready = deferred<AbortSignal>();
    const stop = new AbortController();
    const next = new AbortController();
    const owner = vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(AbortSignal.abort());
    const recover = vi.spyOn(owners, "restoreSessionInputOwner").mockImplementation(async () => {
      const signal = await ready.promise;
      if (outcome === "failed") throw new Error("no replacement");
      return signal;
    });
    runTurn.mockImplementation(async (_text, callbacks) => {
      expect(sink).not.toHaveBeenCalled();
      if (outcome === "lost during claim") {
        next.abort();
        return { text: "", toolCalls: [], route: "general", stopReason: "interrupted" };
      }
      (callbacks as TurnCallbacks).onInputAdmitted?.();
      return { text: "done", toolCalls: [], route: "general", stopReason: "end_turn" };
    });
    try {
      const pending = runStreamedTurn(loop, "new input", sink, { ...streamedKeyboardTurn(loop), abortSignal: stop.signal });
      expect(runTurn).not.toHaveBeenCalled();
      expect(sink).not.toHaveBeenCalled();
      if (outcome === "switched") Object.defineProperty(loop, "sessionEpoch", { value: 2 });
      if (outcome === "cancelled") stop.abort();
      ready.resolve(next.signal);
      if (outcome === "restored") {
        await expect(pending).resolves.toMatchObject({ text: "done" });
        expect(eventsOf(sink).map(event => event.kind)).toEqual(["turn.started", "user.message", "turn.completed"]);
      } else {
        await expect(pending).rejects.toThrow(outcome === "cancelled" ? "turn-cancelled-before-start"
          : outcome === "switched" ? "session-changed" : "session-owner-unavailable");
        expect(sink).not.toHaveBeenCalled();
      }
      expect(runTurn).toHaveBeenCalledTimes(outcome === "restored" || outcome === "lost during claim" ? 1 : 0);
      expect(recover).toHaveBeenCalledTimes(1);
    } finally {
      owner.mockRestore();
      recover.mockRestore();
    }
  });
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
      (callbacks as TurnCallbacks).onInputAdmitted?.();
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, messageId: "earlier-row", continuesForGuidance: true });
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, roundIndex: 1 });
      expect(eventsOf(sink).find(event => event.kind === "turn.completed")).toBeUndefined();
      return success;
    });
    await runStreamedTurn(loop, "Question", sink, options ? { settingsService, ...options } : streamedKeyboardTurn(loop));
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
      (callbacks as TurnCallbacks).onInputAdmitted?.();
      (callbacks as TurnCallbacks).onAssistantRound?.(round);
      return { ...success, ...outcome };
    });
    await runStreamedTurn(loop, "Question", sink, streamedKeyboardTurn(loop));
    expect(eventsOf(sink).at(-1)).toMatchObject({ kind: "turn.completed" });
    expect(eventsOf(sink).at(-1)).not.toHaveProperty("ownerDetail");
  });

  it.each(["aborted", "no answer text", "sub-agent delivery"] as const)("omits the receipt for %s", async reason => {
    const { loop, runTurn } = makeLoop();
    const sink = vi.fn();
    const abort = new AbortController();
    runTurn.mockImplementation(async (_input, callbacks) => {
      (callbacks as TurnCallbacks).onInputAdmitted?.();
      (callbacks as TurnCallbacks).onAssistantRound?.({ ...round, text: reason === "no answer text" ? " \n " : round.text });
      if (reason === "aborted") abort.abort();
      return success;
    });
    const origin = reason === "sub-agent delivery"
      ? { inputOrigin: "agent-message", subAgentReport: {} } as const
      : streamedKeyboardTurn(loop);
    await runStreamedTurn(loop, "Question", sink, { settingsService, ...origin, abortSignal: abort.signal });
    expect(eventsOf(sink).at(-1)).toEqual({ kind: "turn.completed" });
  });
});

describe("runStreamedTurn on a deleted conversation", () => {
  it("refuses a host-started turn (goal revival) before announcing anything", async () => {
    const { loop, runTurn } = makeLoop();
    Object.assign(loop, { holdsDeletedSession: () => true });
    const sink = vi.fn();

    await expect(runStreamedTurn(loop, "Continue toward the goal", sink, { settingsService, inputOrigin: "queue-auto", continuesGoal: true, hostSubmitted: true }))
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
      settingsService,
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

    await runStreamedTurn(loop, "local question", sink, streamedKeyboardTurn(loop));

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
      ...streamedKeyboardTurn(loop),
      displayText: "summarize [Resource #1]",
    });

    expect(eventsOf(sink)).toContainEqual(expect.objectContaining({
      kind: "user.message",
      origin: "user-keyboard",
      ownerDetail: expect.objectContaining({ text: "summarize [Resource #1]" }),
    }));
  });
});
