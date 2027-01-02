import { admittedTurn } from "./chat-test-helpers.js";
import { receivedKeyboardIntent } from "../../../__tests__/support/user-keyboard-turn.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import type { IpcDeps } from "../../types.js";
import { deferTurnCompletion } from "../chat-stream.js";
import { handleChatSend, type ChatSendContext } from "../chat.js";

const completedTurn = {
  text: "done",
  toolCalls: [],
  route: "default",
  stopReason: "end_turn",
} as const;

function deferred<T>() {
  let resolve = (_value: T) => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fixture(markMainActiveResume: () => Promise<void>) {
  const runTurn = vi.fn(admittedTurn(completedTurn));
  const sink = vi.fn();
  const activity = createConversationActivityCoordinator();
  let streamId = 0;
  const deps = {
    conversationLoop: {
      getSessionId: () => "session-completion",
      getSessionKind: () => "main",
      getHistory: () => [{ role: "user", content: "first" }],
      getSessionProjectIsDefault: () => true,
      runTurn,
    },
    settingsService: { get: () => undefined },
    memoryManager: { sessions: { markMainActiveResume } },
  } as unknown as IpcDeps;
  const context: ChatSendContext = {
    keyboardIntent: receivedKeyboardIntent(),
    createStreamEventSink: () => sink,
    allocateStreamId: () => ++streamId,
    trackStreamTurn: activity.trackTurn,
    onTurnSettled: activity.onTurnSettled,
  };
  return { activity, context, deps, runTurn, sink };
}

function completedEvents(sink: ReturnType<typeof vi.fn>) {
  return sink.mock.calls.filter(([event]) => (event as { kind?: unknown }).kind === "turn.completed");
}

describe("chat turn admission", () => {
  it.each(["accepted", "stopped", "revoked"] as const)("settles a bound request once when %s", async outcome => {
    const f = fixture(async () => {});
    const settle = vi.fn();
    const context = { ...f.context, inputAdmission: { requestId: "host-request", settle } };
    const abort = new AbortController();
    if (outcome === "stopped") abort.abort();
    if (outcome === "revoked") Object.assign(f.deps.conversationLoop, {
      runTurn: async () => ({ ...completedTurn, stopReason: "interrupted", projectWorkRevoked: true }),
    });
    const result = await handleChatSend(f.deps, {
      input: "new message", inputOrigin: "user-keyboard", userActivation: true, sendRequestId: "renderer-request",
    }, { ...context, abortSignal: abort.signal });
    expect(settle).toHaveBeenCalledOnce();
    if (outcome === "accepted") {
      expect(settle).toHaveBeenCalledWith({ requestId: "host-request", status: "accepted" });
      expect(result).toEqual(completedTurn);
    } else {
      const reason = outcome === "stopped" ? "turn-cancelled-before-start" : "project-scope-changed";
      expect(settle).toHaveBeenCalledWith({ requestId: "host-request", status: "refused", reason });
      expect(result).toEqual({ ok: false, error: reason });
      expect(f.sink.mock.calls.some(([event]) => event.kind === "user.message")).toBe(false);
    }
  });

  it("refuses a turn while the loop still holds a conversation that was deleted", async () => {
    const f = fixture(vi.fn(async () => undefined));
    Object.assign(f.deps.conversationLoop, { holdsDeletedSession: () => true });

    await expect(handleChatSend(f.deps, { input: "after the delete", inputOrigin: "user-keyboard", userActivation: true }, f.context))
      .resolves.toEqual({ ok: false, error: "session-changed" });
    expect(f.runTurn).not.toHaveBeenCalled();
    expect(f.activity.isBusy()).toBe(false);
  });
});

describe("chat turn completion ordering", () => {
  it("publishes completion after post-turn work so queue-auto can acquire the released turn", async () => {
    const postTurn = deferred<void>();
    const markMainActiveResume = vi.fn(() => postTurn.promise);
    const f = fixture(markMainActiveResume);
    let queued: ReturnType<typeof handleChatSend> | undefined;
    let busyWhenCompleted: boolean | undefined;
    f.sink.mockImplementation((event: { kind?: unknown }) => {
      if (event.kind !== "turn.completed" || queued !== undefined) return;
      busyWhenCompleted = f.activity.isBusy();
      queued = handleChatSend(f.deps, {
        input: "queued after done",
        inputOrigin: "queue-auto",
      }, f.context);
    });
    const first = handleChatSend(f.deps, {
      input: "first",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, f.context);

    await vi.waitFor(() => expect(markMainActiveResume).toHaveBeenCalledOnce());
    expect(completedEvents(f.sink)).toHaveLength(0);
    await expect(handleChatSend(f.deps, {
      input: "queued too early",
      inputOrigin: "queue-auto",
    }, f.context)).rejects.toThrow("streaming-active");
    expect(completedEvents(f.sink)).toHaveLength(0);

    postTurn.resolve();
    await expect(first).resolves.toEqual(completedTurn);
    expect(busyWhenCompleted).toBe(false);
    if (!queued) throw new Error("completion did not trigger queue-auto");
    await expect(queued).resolves.toEqual(completedTurn);
    expect(f.runTurn).toHaveBeenCalledTimes(2);
    expect(completedEvents(f.sink)).toHaveLength(2);
  });

  it.each([
    ["project", "Could not update the project metadata after a completed turn"],
    ["resume", "Could not record the active conversation after a completed turn"],
  ])("keeps the result and releases the lease when %s storage fails", async (stage, message) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => { warn.mockRestore(); });
    const write = async (part: string) => {
      if (part === stage) throw new Error("private storage details");
    };
    const f = fixture(vi.fn(() => write("resume")));
    const updateSessionMetadata = vi.fn(() => write("project"));
    Object.assign(f.deps.memoryManager.sessions, { updateSessionMetadata });
    Object.assign(f.deps.conversationLoop, {
      getSessionProjectIsDefault: () => false,
      getSessionProjectContext: () => ({ projectName: "selected" }),
    });

    await expect(handleChatSend(f.deps, {
      input: "first",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, f.context)).resolves.toEqual(completedTurn);

    expect(warn.mock.calls).toEqual([[`[chat] ${message}`]]);
    expect(updateSessionMetadata).toHaveBeenCalledTimes(1);
    expect(f.deps.memoryManager.sessions.markMainActiveResume).toHaveBeenCalledExactlyOnceWith("session-completion");
    expect(f.runTurn).toHaveBeenCalledTimes(1);

    expect(completedEvents(f.sink)).toHaveLength(1);
    expect(f.activity.isBusy()).toBe(false);
  });

  it("removes its one-shot settled listener and never synthesizes an empty completion", () => {
    const sink = vi.fn();
    const completion = deferTurnCompletion(sink);
    const unsubscribe = vi.fn();
    let listener: (() => void) | undefined;
    completion.publishAfterTurnSettles((registered) => {
      listener = registered;
      return unsubscribe;
    });
    if (!listener) throw new Error("settled listener was not registered");

    listener();
    listener();

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(sink).not.toHaveBeenCalled();
  });
});
