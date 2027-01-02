import { describe, expect, it, vi } from "vitest";
import { hookInfluenceContext } from "../../hooks/hook-influence.js";
import { SessionOwnerLostError } from "../../shared/host-exit-abort.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { NotificationService } from "../../main/notification-service.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { BashTool } from "../../tools/shell-tools.js";
import { endWaitingShell, keepShellWaiting } from "../../tools/waiting-shells.js";

vi.mock("../../tools/waiting-shells.js", () => ({ endWaitingShell: vi.fn(), keepShellWaiting: vi.fn() }));

function makeHarness(notificationService?: NotificationService): { loop: ConversationLoop; toolRegistry: ToolRegistry } {
  const toolRegistry = new ToolRegistry();

  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    notificationService,
    toolRegistry,
  }));

  return { loop, toolRegistry };
}

function makeLoop(): ConversationLoop {
  return makeHarness().loop;
}

describe("ConversationLoop currentAbortController lifecycle", () => {
  it("settles a silent provider after Stop and ignores a late delta", async () => {
    const loop = makeLoop();
    const waiting = deferred<void>();
    const late = deferred<void>();
    const finished = deferred<void>();
    const text: string[] = [];
    loop.provider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        try {
          yield { type: "text_delta", text: "partial" };
          waiting.resolve();
          await late.promise;
          yield { type: "text_delta", text: "late" };
        } finally { finished.resolve(); }
      },
    };
    const notify = vi.spyOn(loop, "emitTurnSettled");
    const pending = loop.runTurn("ask", { onTextDelta: part => text.push(part) }, undefined, userKeyboardTurn());
    try {
      await waiting.promise;
      loop.abortCurrentTurn();
      await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 3000 });
      await expect(pending).resolves.toMatchObject({ text: "partial", stopReason: "interrupted" });
      expect(loop.currentAbortController).toBeNull();
    } finally {
      late.resolve();
      await finished.promise;
      await pending;
    }
    expect(notify).toHaveBeenCalledOnce();
    expect(text).toEqual(["partial"]);
    expect(loop.getHistory().getMessages().at(-1)?.meta?.interrupted).toBe(true);
  });

  it("never dispatches a cancelled command", async () => {
    const loop = makeLoop();
    await loop.whenProviderReady();
    loop.provider = { vendor: "openai", streamTurn: vi.fn(async function* () {}) };
    const command = vi.spyOn(loop, "handleCommand");
    const stop = new AbortController();
    stop.abort();
    await expect(loop.runTurn("/new", undefined, stop.signal, userKeyboardTurn())).resolves.toMatchObject({ stopReason: "interrupted" });
    expect(command).not.toHaveBeenCalled();
  });

  it("notifies listeners once even when final cleanup fails", async () => {
    const loop = makeLoop();
    const notify = vi.spyOn(loop, "emitTurnSettled");
    vi.spyOn(loop, "dropPendingGuidance").mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(loop.runTurn("/help", undefined, undefined, userKeyboardTurn())).rejects.toThrow("cleanup failed");
    expect(notify).toHaveBeenCalledOnce();
  });

  it("keeps a replacement session's controller when revoked admission settles late", async () => {
    const loop = makeLoop();
    loop.initializeConversation("main", { projectRoot: "/workspace/alpha" });
    loop.provider = { vendor: "openai", streamTurn: vi.fn(async function* () {}) };
    const ready = deferred<void>();
    const pending = vi.spyOn(loop, "providerPending", "get").mockReturnValue(true);
    const waiting = vi.spyOn(loop, "whenProviderReady").mockImplementation(() => ready.promise);
    const oldTurn = loop.runTurn("old work", undefined, undefined, userKeyboardTurn());
    loop.revokeWorkspaceRoot("/workspace/alpha");
    loop.replaceSessionIdentity("4a23693e-9040-44d4-8c4e-e144eb98fe7d");
    loop.sessionProjectRoot = "/workspace/beta";
    const replacement = new AbortController();
    loop.currentAbortController = replacement;
    loop.addTurnAdditionalDirectory("/workspace/beta/scratch");
    try {
      ready.resolve();
      await oldTurn;
      expect(loop.currentAbortController).toBe(replacement);
      expect(loop.getTurnAdditionalDirectories()).toContain("/workspace/beta/scratch");
      expect(replacement.signal.aborted).toBe(false);
    } finally {
      ready.resolve();
      await oldTurn;
      pending.mockRestore();
      waiting.mockRestore();
    }
  });
  it("clears currentAbortController and surfaces a stream error when provider iteration throws", async () => {
    const loop = makeLoop();
    // Mid-stream provider throws must emit stream_error rather than reject the IPC turn.
    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      // eslint-disable-next-line require-yield
      async *streamTurn(): AsyncIterable<StreamEvent> {
        throw new Error("synthetic provider failure");
      },
    };

    const errors: string[] = [];
    const result = await loop.runTurn("ask", { onError: (message) => errors.push(message) }, undefined, { ...userKeyboardTurn() },
    );
    expect(result.text).toContain("synthetic provider failure");
    expect(errors[0]).toContain("synthetic provider failure");
    expect(loop.currentAbortController).toBeNull();
  });

  it.each<{ label: string; events: StreamEvent[] }>([
    { label: "empty response", events: [] },
    { label: "partial text", events: [{ type: "text_delta", text: "I will update the files." }] },
    { label: "partial reasoning", events: [{ type: "reasoning_delta", text: "I need to run a command." }] },
    { label: "pending tool", events: [{ type: "tool_call", id: "t1", name: "noop_tool", input: {} }] },
  ])("surfaces a stream error for $label without message_complete", async ({ events }) => {
    const loop = makeLoop();
    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn(): AsyncIterable<StreamEvent> {
        yield* events;
      },
    };

    const errors: string[] = [];
    const result = await loop.runTurn("ask", { onError: (message) => errors.push(message) }, undefined, { ...userKeyboardTurn() },
    );

    expect(result.stopReason).toBe("stream-error");
    expect(result.text).toContain("모델 응답이 완료 신호 없이 종료");
    expect(errors[0]).toContain("모델 응답이 완료 신호 없이 종료");
    expect(loop.getHistory().getMessages().some((message) => message.role === "tool"),
    ).toBe(false);
  });
});

describe("turn owner lifetime", () => {
  function attachOwner(loop: ConversationLoop) {
    let owner = new AbortController();
    Object.defineProperty(loop.deps.memoryManager.sessions, "turnOwnerSignal", { get: () => owner.signal });
    return {
      lose() { owner.abort(new SessionOwnerLostError()); },
      restoreOwner() { owner = new AbortController(); },
    };
  }

  it.each(["before", "pending", "lost"] as const)("never starts a cancelled command (%s)", async phase => {
    const loop = makeLoop();
    const owner = attachOwner(loop);
    const stop = new AbortController();
    const release = vi.fn(async () => {});
    const admitted = deferred<void>();
    const claim = vi.fn(async () => {
      await admitted.promise;
      if (phase === "lost") throw new Error("lost");
      return release;
    });
    Object.defineProperty(loop.deps.memoryManager.sessions, "beginOwnedTurn", { value: claim });
    if (phase === "before") stop.abort();
    const onInputAdmitted = vi.fn();
    const run = loop.runTurn("/clear", { onInputAdmitted }, stop.signal, userKeyboardTurn());
    expect(claim).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    if (phase === "lost") owner.lose();
    else stop.abort();
    if (phase === "pending") {
      expect(claim).toHaveBeenCalledWith(loop.getSessionId(), expect.objectContaining({ aborted: true }));
    }
    admitted.resolve();
    await expect(run).resolves.toMatchObject({ stopReason: "interrupted", route: "general" });
    expect(onInputAdmitted).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(phase === "pending" ? 1 : 0);
    expect(loop.currentAbortController).toBeNull();
  });

  it("does not let a delayed child turn cross into a replacement profile", async () => {
    const loop = makeLoop();
    loop.sessionKind = "subagent";
    const owner = attachOwner(loop);
    const parent = loop.deps.memoryManager.sessions.turnOwnerSignal;
    const claim = vi.fn(async () => async () => {});
    Object.defineProperty(loop.deps.memoryManager.sessions, "beginOwnedTurn", { value: claim });
    owner.lose();
    owner.restoreOwner();
    const result = await turnExtensionPolicyContext.run({ allowExternalHooks: true, ownerSignal: parent },
      () => loop.runTurn("ask", undefined, undefined, userKeyboardTurn()));
    expect(result.stopReason).toBe("interrupted");
    expect(claim).not.toHaveBeenCalled();
  });

  it("notifies settlement even when the live writer refuses a release", async () => {
    const loop = makeLoop();
    attachOwner(loop);
    const notify = vi.spyOn(loop, "emitTurnSettled");
    const stop = new AbortController();
    Object.defineProperty(loop.deps.memoryManager.sessions, "beginOwnedTurn", { value: async () => {
      stop.abort();
      return async () => { throw new Error("release refused"); };
    } });
    await expect(loop.runTurn("ask", undefined, stop.signal, userKeyboardTurn())).rejects.toThrow("release refused");
    expect(notify).toHaveBeenCalledOnce();
    expect(loop.currentAbortController).toBeNull();
  });

  it("stops a silent stream without replay, rejects entry during recovery and accepts a new turn after confirmation", async () => {
    const loop = makeLoop();
    const owner = attachOwner(loop);
    const waiting = deferred<void>();
    const late = deferred<void>();
    const finished = deferred<void>();
    const text: string[] = [];
    const owners: Array<AbortSignal | undefined> = [];
    const requests: Array<AbortSignal | undefined> = [];
    loop.provider = {
      vendor: "openai",
      async *streamTurn(params): AsyncIterable<StreamEvent> {
        owners.push(turnExtensionPolicyContext.getStore()?.ownerSignal);
        requests.push(params.abortSignal);
        if (requests.length === 1) {
          try {
            yield { type: "text_delta", text: "partial" };
            waiting.resolve();
            await late.promise;
            yield { type: "text_delta", text: "late" };
          } finally { finished.resolve(); }
        } else yield { type: "text_delta", text: "next" };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    const onInputAdmitted = vi.fn();
    const run = () => loop.runTurn("ask", { onInputAdmitted, onTextDelta: part => text.push(part) }, undefined, userKeyboardTurn());
    try {
      const pending = run();
      await waiting.promise;
      expect(onInputAdmitted).toHaveBeenCalledOnce();
      owner.lose();
      expect(requests[0]?.aborted).toBe(true);
      expect(await pending).toMatchObject({ text: "partial", stopReason: "interrupted", interruptedBy: "core-lost" });
      expect(loop.currentAbortController).toBeNull();
      expect(loop.getHistory().getMessages().at(-1)?.meta).toMatchObject({ interrupted: true, interruptedBy: "core-lost" });
      expect(await run()).toMatchObject({ stopReason: "interrupted", interruptedBy: "core-lost" });
      expect(requests).toHaveLength(1);
      owner.restoreOwner();
      expect(await run()).toMatchObject({ text: "next", stopReason: "end_turn" });
      expect(owners[0]?.aborted).toBe(true);
      expect(owners[1]?.aborted).toBe(false);
      expect(requests[1]?.aborted).toBe(false);
      expect(requests[0]?.aborted).toBe(true);
    } finally { late.resolve(); }
    await finished.promise;
    expect(text).toEqual(["partial", "next"]);
    expect(requests).toHaveLength(2);
  });

  it("withdraws an outstanding approval without executing the tool", async () => {
    const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send: () => {} }));
    const registry = new ToolRegistry();
    const execute = vi.fn(async () => ({ output: "unused", isError: false }));
    registry.register(createDynamicTool({
      name: "change_note", description: "Change a note", source: "builtin", category: "write",
      jsonSchema: { type: "object", properties: {} }, execute,
    }));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ approvalGate: gate, toolRegistry: registry }));
    loop.deps.permissionManager?.setMode("strict");
    const owner = attachOwner(loop);
    loop.provider = new ScriptedTurnProvider([toolCallRound("change_note")]);
    const pending = loop.runTurn("edit", undefined, undefined, userKeyboardTurn());
    try {
      await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
      owner.lose();
      expect((await pending).stopReason).toBe("interrupted");
      expect(gate.pendingCount).toBe(0);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      owner.lose();
      gate.disposeAll();
      await pending;
    }
  });

  it("aborts a running tool without cancelling the caller or issuing another round", async () => {
    const { loop, toolRegistry } = makeHarness();
    const owner = attachOwner(loop);
    const parent = new AbortController();
    const entered = deferred<AbortSignal | undefined>();
    toolRegistry.register(createDynamicTool({
      name: "read_note", description: "Read a note", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (_input, ctx) => {
        entered.resolve(ctx.abortSignal);
        return new Promise<never>(() => {});
      },
    }));
    const provider = new ScriptedTurnProvider([toolCallRound("read_note")]);
    const requests = vi.spyOn(provider, "streamTurn");
    loop.provider = provider;
    const pending = loop.runTurn("read", undefined, parent.signal, userKeyboardTurn());
    const tool = await entered.promise;
    owner.lose();
    expect(await pending).toMatchObject({ stopReason: "interrupted", interruptedBy: "core-lost" });
    expect(loop.getHistory().getMessages().at(-1)).toMatchObject({
      role: "assistant", content: "", meta: { interrupted: true, interruptedBy: "core-lost" },
    });
    expect(tool?.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(requests).toHaveBeenCalledOnce();
    expect(loop.currentAbortController).toBeNull();
  });
});

describe("ConversationLoop abort (B4)", () => {
  it("abort mid-stream saves partial text and returns stopReason=interrupted", async () => {
    const loop = makeLoop();

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn(params) {
        yield { type: "text_delta", text: "Hello " } as StreamEvent;
        yield { type: "text_delta", text: "world" } as StreamEvent;
        yield { type: "message_complete", stopReason: "end_turn",
        } as StreamEvent;
      },
    };

    const ac = new AbortController();
    ac.abort();

    const textDeltas: string[] = [];
    const result = await loop.runTurn("hi", {
      onTextDelta: (t) => textDeltas.push(t),
    }, ac.signal, { ...userKeyboardTurn() },
    );

    expect(result.stopReason).toBe("interrupted");
    // Preserve streamed prose; interruption belongs in renderer metadata.
    expect(result.text).not.toContain("[중단됨]");

    const history = loop.getHistory().getMessages();
    const assistant = history.find((m) => m.role === "assistant");
    expect(assistant?.content).not.toContain("[중단됨]");
    expect(assistant?.meta?.interrupted).toBe(true);
  });

  it("abort before tool_use via abortCurrentTurn → no tool executed", async () => {
    const loop = makeLoop();
    let toolExecuted = false;

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn() {
        yield { type: "tool_call", id: "t1", name: "noop_tool", input: {},
        } as StreamEvent;
        yield { type: "message_complete", stopReason: "tool_use",
        } as StreamEvent;
        toolExecuted = true;
      },
    };

    const ac = new AbortController();
    ac.abort();

    const result = await loop.runTurn("go", undefined, ac.signal, { ...userKeyboardTurn(),
    });
    expect(result.stopReason).toBe("interrupted");
    expect(toolExecuted).toBe(false);
  });

  it("abort during tool execution records cancelled tool_result and stops before another LLM round", async () => {
    const { loop, toolRegistry } = makeHarness();
    let streamCalls = 0;
    let toolEntered = false;

    toolRegistry.register(createDynamicTool({
      name: "stuck_tool",
      description: "A tool that ignores abort for regression coverage.",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => {
        toolEntered = true;
        loop.abortCurrentTurn();
        return new Promise<never>(() => {});
      },
    }),
    );

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn(): AsyncIterable<StreamEvent> {
        streamCalls += 1;
        yield { type: "tool_call", id: "t1", name: "stuck_tool", input: {},
        } as StreamEvent;
        yield { type: "message_complete", stopReason: "tool_use",
        } as StreamEvent;
      },
    };

    const textDeltas: string[] = [];
    const result = await loop.runTurn("go", {
      onTextDelta: (delta) => textDeltas.push(delta),
    }, undefined, { ...userKeyboardTurn() },
    );

    expect(toolEntered).toBe(true);
    expect(streamCalls).toBe(1);
    expect(result.stopReason).toBe("interrupted");
    // Tool-phase interruptions persist an empty assistant row with metadata, never synthetic prose.
    expect(result.text).toBe("");
    expect(textDeltas.join("")).not.toContain("[중단됨]");

    const history = loop.getHistory().getMessages();
    const toolResult = history.find((message) => message.role === "tool_result",
    );
    expect(toolResult?.content).toContain("취소");
    const lastAssistant = history.filter((message) => message.role === "assistant").at(-1);
    expect(lastAssistant?.content).toBe("");
    expect(lastAssistant?.meta?.interrupted).toBe(true);
  });

  it("abort after stream complete → no-op, normal result", async () => {
    const loop = makeLoop();

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn() {
        yield { type: "text_delta", text: "Done." } as StreamEvent;
        yield { type: "message_complete", stopReason: "end_turn",
        } as StreamEvent;
      },
    };

    const result = await loop.runTurn("hi", undefined, undefined, { ...userKeyboardTurn(),
    });
    loop.abortCurrentTurn();

    expect(result.text).toContain("Done.");
    expect(result.stopReason).not.toBe("interrupted");
  });

  it("reports a provider AbortError when the caller has not cancelled", async () => {
    const loop = makeLoop();

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn() {
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        throw err;
      },
    };

    const errors: string[] = [];
    const result = await loop.runTurn("hi", { onError: (message) => errors.push(message) }, undefined, { ...userKeyboardTurn(),
    });
    expect(result.stopReason).toBe("stream-error");
    expect(errors).toHaveLength(1);
    expect(loop.currentAbortController).toBeNull();
  });

  it("Issue 3: error with 'abort' substring but wrong name is NOT treated as abort", async () => {
    const loop = makeLoop();

    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai" as const,
      async *streamTurn() {
        const err = new Error("Surgical abortion operation timeout");
        err.name = "TimeoutError";
        throw err;
      },
    };

    let errorCalled = false;
    const result = await loop.runTurn("hi", { onError: () => { errorCalled = true; },
      }, undefined, { ...userKeyboardTurn() },
    );
    expect(result.stopReason).not.toBe("interrupted");
    expect(result.text).toContain("네트워크 연결 문제");
    expect(errorCalled).toBe(true);
  });

  it("abortCurrentTurn() aborts in-flight controller", () => {
    const loop = makeLoop();

    expect(() => loop.abortCurrentTurn()).not.toThrow();

    const ac = new AbortController();
    (loop as { currentAbortController: AbortController | null }).currentAbortController = ac;
    loop.abortCurrentTurn();
    expect(ac.signal.aborted).toBe(true);
  });
});

describe("turn completion notification delivery", () => {
  // The turn-end banner is always silent: the renderer's turn-finished accessibility signal owns the sound.
  it.each([
    { outcome: "complete", masterEnabled: true, focused: false, count: 1 },
    { outcome: "complete", masterEnabled: false, focused: false, count: 0 },
    { outcome: "complete", masterEnabled: true, focused: true, count: 0 },
    { outcome: "interrupted", masterEnabled: true, focused: false, count: 0 },
    { outcome: "stream-error", masterEnabled: true, focused: false, count: 1 },
    { outcome: "stream-error", masterEnabled: false, focused: false, count: 0 },
    { outcome: "stream-error", masterEnabled: true, focused: true, count: 0 },
    { outcome: "context-error", masterEnabled: true, focused: false, count: 1 },
    { outcome: "context-error", masterEnabled: false, focused: false, count: 0 },
    { outcome: "context-error", masterEnabled: true, focused: true, count: 0 },
    { outcome: "empty", masterEnabled: true, focused: false, count: 0 },
  ])("$outcome, master=$masterEnabled, focused=$focused", async ({ outcome, masterEnabled, focused, count }) => {
    const show = vi.fn();
    const notificationFactory = vi.fn(() => ({ show, on: vi.fn() }));
    const notificationService = new NotificationService({
      getMainWindow: () => ({ isDestroyed: () => false, isMinimized: () => false }) as Electron.BrowserWindow,
      notificationFactory,
      isOsNotificationsEnabled: () => masterEnabled,
      isAnyWindowFocused: () => focused,
      isReady: () => true,
      isTestEnv: () => false,
    });
    const { loop } = makeHarness(notificationService);
    const abort = new AbortController();
    (loop as { provider: LLMProvider }).provider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        if (outcome !== "empty") yield { type: "text_delta", text: "Completed response" };
        if (outcome === "interrupted") { abort.abort(); return; }
        if (outcome === "stream-error") { yield { type: "error", error: "synthetic stream failure" }; return; }
        if (outcome === "context-error") {
          yield { type: "error", error: "prompt is too long for this model" };
          return;
        }
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    const result = await loop.runTurn("hi", {}, abort.signal, { ...userKeyboardTurn() });
    if (["interrupted", "stream-error", "context-error"].includes(outcome)) expect(result.stopReason).toBe(outcome);
    expect(notificationFactory).toHaveBeenCalledTimes(count);
    expect(show).toHaveBeenCalledTimes(count);
    if (count) expect(notificationFactory).toHaveBeenCalledWith(expect.objectContaining({ silent: true, urgency: "normal" }));
  });
});

describe("the first transcript receipt", () => {
  it.each(["committed", "no-space", "unknown"] as const)("settles input before model work (%s)", async outcome => {
    const fire = vi.fn();
    const { loop } = makeHarness({ fire } as unknown as NotificationService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const events: string[] = [];
    const save = vi.fn(async (_id: string, _rows: unknown[], hint?: string) => {
      if (hint !== "before-journal") return;
      events.push("saving");
      entered.resolve();
      await release.promise;
      if (outcome === "unknown") throw new Error("lost receipt");
      if (outcome === "no-space") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      events.push("committed");
    });
    const claim = vi.fn().mockReturnValueOnce(outcome !== "committed").mockReturnValue(false);
    Object.assign(loop.deps.memoryManager.sessions, { saveSession: save, claimUnsavedNotice: claim });
    vi.spyOn(loop, "fireUserPromptSubmit").mockImplementation(async () => {
      hookInfluenceContext.getStore()?.context.push({ text: "hook note", origin: "outside" });
      return { decision: "allow", reason: "" };
    });
    loop.provider = { vendor: "openai", async *streamTurn(): AsyncIterable<StreamEvent> {
      events.push("model");
      yield { type: "text_delta", text: "response" };
      yield { type: "message_complete", stopReason: "end_turn" };
    } };
    const pending = loop.runTurn("private prompt", {
      onInputAdmitted: () => events.push("receipt"),
      onGuidanceInjected: text => events.push(text),
    }, undefined, userKeyboardTurn());
    await entered.promise;
    expect(events).toEqual(["saving"]);
    release.resolve();
    expect((await pending).text).toBe("response");
    expect(events).toEqual(["saving", ...(outcome === "committed" ? ["committed"] : []), "receipt", "hook note", "model"]);
    const firstWrites = save.mock.calls.filter(call => call[2] === "before-journal");
    expect(firstWrites).toHaveLength(1);
    expect(firstWrites[0][1]).toContainEqual(expect.objectContaining({ content: "hook note" }));
    expect(loop.getHistory().getMessages().filter(row => row.content === "private prompt")).toHaveLength(1);
    const notices = fire.mock.calls.filter(([cue]) => cue.kind === "system");
    expect(notices).toHaveLength(outcome === "committed" ? 0 : 1);
    expect(JSON.stringify(notices)).not.toContain("private prompt");
  });
});

describe("a conversation that is not being saved", () => {
  it("is named in the turn's own notice, without anything the turn said", async () => {
    const fire = vi.fn();
    const { loop } = makeHarness({ fire } as unknown as NotificationService);
    loop.provider = { vendor: "openai", streamTurn: async function* () {
      yield { type: "text_delta", text: "secret answer" };
      yield { type: "message_complete", stopReason: "end_turn" };
    } } as unknown as typeof loop.provider;
    const sessions = loop.deps.memoryManager.sessions;
    const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    Object.assign(sessions, { claimUnsavedNotice: claim });
    await loop.runTurn("my private question", undefined, undefined, userKeyboardTurn());
    await loop.runTurn("another question", undefined, undefined, userKeyboardTurn());
    expect(claim).toHaveBeenCalledTimes(2);
    const notices = fire.mock.calls.filter(([cue]) => cue.kind === "system");
    expect(notices).toEqual([[expect.objectContaining({ contextRef: { sessionId: loop.sessionId }, sticky: true })]]);
    expect(JSON.stringify(notices)).not.toMatch(/private question|secret answer/);
  });
});

describe("a failed turn's notification", () => {
  const run = async (streamTurn: (() => AsyncGenerator<unknown>) | null, stop?: AbortController) => {
    const fire = vi.fn();
    const { loop } = makeHarness({ fire } as unknown as NotificationService);
    loop.provider = streamTurn && { vendor: "openai", streamTurn } as unknown as typeof loop.provider;
    await loop.runTurn("my private question", undefined, stop?.signal, userKeyboardTurn()).catch(() => {});
    return { cues: fire.mock.calls.map(([cue]) => cue as { kind: string; title: string; body: string }), sessionId: loop.sessionId };
  };

  it("is sent once, names the conversation and carries nothing the turn said", async () => {
    const { cues, sessionId } = await run(async function* () { yield { type: "error", error: "secret provider detail" }; });
    expect(cues).toEqual([expect.objectContaining({ kind: "turn-failed", contextRef: { sessionId } })]);
    expect(JSON.stringify(cues)).not.toMatch(/private question|secret provider/);
  });

  it("is sent when the turn cannot start", async () => {
    expect((await run(null)).cues.map(({ kind }) => kind)).toEqual(["turn-failed"]);
  });

  it("is not sent when the person stops the turn", async () => {
    const stop = new AbortController();
    const { cues } = await run(async function* () { stop.abort(); yield { type: "error", error: "aborted" }; }, stop);
    expect(cues).toEqual([]);
  });
});

describe("the shell that waits with a request", () => {
  async function turn(bash: boolean, stream: () => AsyncIterable<StreamEvent>) {
    vi.clearAllMocks();
    const { loop, toolRegistry } = makeHarness();
    if (bash) toolRegistry.register(new BashTool());
    const order: string[] = [];
    vi.mocked(keepShellWaiting).mockImplementation(() => { order.push("keep"); });
    vi.mocked(endWaitingShell).mockImplementation(() => { order.push("end"); });
    (loop as { provider: LLMProvider }).provider = { vendor: "openai" as const, streamTurn: stream };
    await loop.runTurn("ask", undefined, undefined, { ...userKeyboardTurn() });
    return { loop, order };
  }

  it.each<[string, () => AsyncIterable<StreamEvent>]>([
    ["answered", async function* () {
      yield { type: "text_delta", text: "Done." };
      yield { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } } as StreamEvent;
    }],
    ["failed", async function* () { yield { type: "text_delta", text: "So" }; throw new Error("synthetic provider failure"); }],
  ])("starts with the request and ends with the turn that %s", async (_name, stream) => {
    const { loop, order } = await turn(true, stream);
    expect(order[0]).toBe("keep");
    expect(order.at(-1)).toBe("end");
    expect(keepShellWaiting).toHaveBeenCalledWith(expect.objectContaining({ sessionId: loop.getSessionId(), cwd: loop.getSessionExecutionCwd() }));
    expect(endWaitingShell).toHaveBeenLastCalledWith(loop.getSessionId());
  });

  it("ends at once when a folder is withdrawn from the conversation", () => {
    const { loop } = makeHarness();
    loop.initializeConversation("main", { projectRoot: "/workspace/alpha" });
    const sessionId = loop.getSessionId();
    vi.mocked(endWaitingShell).mockClear();
    loop.revokeWorkspaceRoot("/workspace/alpha");
    expect(endWaitingShell).toHaveBeenCalledWith(sessionId, "folder");
    vi.mocked(endWaitingShell).mockClear();
    loop.planWorkspaceRootRevocation("/workspace/alpha")();
    expect(endWaitingShell).toHaveBeenCalledWith(sessionId, "folder");
  });

  it("does not start for a turn that has no shell", async () => {
    await turn(false, async function* () { yield { type: "text_delta", text: "So" }; throw new Error("synthetic provider failure"); });
    expect(keepShellWaiting).not.toHaveBeenCalled();
  });
});
