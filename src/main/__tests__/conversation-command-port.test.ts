import { deferred } from "../../__tests__/support/deferred.js";
import { receivedKeyboardIntent } from "../../__tests__/support/user-keyboard-turn.js";
import { isRemoteConnection, isRemoteControllerBoundToSession, type RemoteControllerAuthority } from "../../shared/chat-origin.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as owners from "../../shared/ave-home-configuration-access.js";
import type { TurnCallbacks } from "../../engine/turn/types.js";
import * as windows from "../windows-paths/query-core.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { SessionGoalStore } from "../session-goal-store.js";
import { createConversationSurfaceRuntime, type SendFromPage } from "../../engine/conversation-surface-runtime.js";
import type { IpcDeps } from "../../ipc/types.js";
import { formatStagedEnvelope, STAGED_ORIGIN_KINDS } from "../../shared/staged-origins.js";
import { turnOptions } from "../../ipc/handlers/__tests__/chat-test-helpers.js";
import {
  bindMessageSendPayload,
  createConversationCommandPort,
  createTailnetControllerActor,
  createPlatformBridgeActor,
  DESKTOP_CONVERSATION_ACTOR,
  LOOPBACK_CONVERSATION_ACTOR,
} from "../conversation-command-port.js";

const completedTurn = {
  text: "done",
  toolCalls: [],
  route: "default",
  stopReason: "end_turn",
} as const;

function makeFixture(
  runTurnOverride?: (...args: unknown[]) => Promise<typeof completedTurn>,
  sessionGoalStore?: SessionGoalStore,
) {
  const runTurn = vi.fn(async (...args: unknown[]) => {
    (args[1] as TurnCallbacks | undefined)?.onInputAdmitted?.();
    return runTurnOverride ? runTurnOverride(...args) : completedTurn;
  });
  const markMainActiveFresh = vi.fn(async () => {});
  const deps = {
    sessionGoalStore,
    conversationLoop: {
      getSessionId: () => "surface-command-session",
      getSessionEpoch: () => 1,
      getSessionKind: () => "main",
      getHistory: () => [],
      runTurn,
    },
    settingsService: { get: () => ({ piiRedactEnabled: false }) },
    memoryManager: {
      sessions: {
        markMainActiveFresh,
        markMainActiveResume: vi.fn(async () => {}),
      },
    },
  } as unknown as IpcDeps;
  const runtime = createConversationSurfaceRuntime();
  return { port: createConversationCommandPort(deps, runtime), runtime, runTurn, markMainActiveFresh, loop: deps.conversationLoop };
}

function bridgeBindingFixture() {
  return Object.freeze({
    bridgeId: "11111111-1111-4111-8111-111111111111",
    bridgeEpoch: 1,
    routeId: "22222222-2222-4222-8222-222222222222",
    routeEpoch: 2,
    scope: "33333333-3333-4333-8333-333333333333",
  });
}

function pairedShareFixture() {
  return Object.freeze({
    pairingId: "11111111-1111-4111-8111-111111111111",
    pairingEpoch: 1,
    shareId: "22222222-2222-4222-8222-222222222222",
    shareEpoch: 2,
    scope: "33333333-3333-4333-8333-333333333333",
  });
}

describe("ConversationCommandPort", () => {
  it("publishes the exact desktop send correlation on the accepted owner message", async () => {
    const { port, runtime } = makeFixture();
    const events: unknown[] = [];
    runtime.timeline.subscribe((event) => { events.push(event); });
    await port.execute(DESKTOP_CONVERSATION_ACTOR, {
      kind: "message.send", payload: { input: "queued", inputOrigin: "queue-auto", sendRequestId: "queued-request" },
    });
    expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      kind: "user.message", ownerDetail: expect.objectContaining({ sendRequestId: "queued-request" }),
    }) }));
  });

  it("mints surface-user provenance and discards external elevation claims", async () => {
    const { port, runTurn } = makeFixture();

    await expect(port.execute(LOOPBACK_CONVERSATION_ACTOR, {
      kind: "message.send",
      payload: {
        input: "summarize this request",
        attachments: [{ type: "text", text: "attached context" }],
        inputOrigin: "user-keyboard",
        userActivation: true,
        personaPromptId: "operator",
        remoteControllerAuthority: { kind: "tailnet-controller", actorId: `tailnet:${"a".repeat(64)}` },
      },
    })).resolves.toEqual(completedTurn);

    expect(runTurn).toHaveBeenCalledOnce();
    expect(turnOptions(runTurn)).toMatchObject({
      inputOrigin: "surface-user",
      attachments: [{ type: "text", text: "attached context" }],
    });
    expect(turnOptions(runTurn)).not.toHaveProperty("remoteControllerAuthority");
    expect(turnOptions(runTurn)).not.toHaveProperty("requestAnchorRawIntent");
    expect(turnOptions(runTurn)).not.toHaveProperty("rolePrompt");
  });

  it("reserves the common lease for a Tailnet controller while minting its own provenance and host authority", async () => {
    const { port, runTurn } = makeFixture();
    const actor = createTailnetControllerActor("a".repeat(64));
    expect(port.submit).toBeTypeOf("function");
    const submission = port.submit!(actor, {
      kind: "message.send",
      payload: {
        input: "remote controller input",
        inputOrigin: "user-keyboard",
        userActivation: true,
        personaPromptId: "operator",
        remoteControllerAuthority: { kind: "tailnet-controller", actorId: `tailnet:${"b".repeat(64)}` },
      },
    });

    expect(submission).not.toBeNull();
    await expect(submission!.completion).resolves.toEqual(completedTurn);
    expect(turnOptions(runTurn)).toMatchObject({
      inputOrigin: "tailnet-surface",
      remoteControllerAuthority: {
        kind: "tailnet-controller",
        actorId: `tailnet:${"a".repeat(64)}`,
      },
    });
    expect(turnOptions(runTurn)).toHaveProperty("requestAnchorRawIntent", "remote controller input");
    const authority = turnOptions(runTurn).remoteControllerAuthority as RemoteControllerAuthority;
    expect(isRemoteControllerBoundToSession(authority, "surface-command-session")).toBe(true);
    expect(isRemoteControllerBoundToSession(authority, "another-session")).toBe(false);
    expect(isRemoteControllerBoundToSession({ ...authority }, "surface-command-session")).toBe(false);
    expect(turnOptions(runTurn)).not.toHaveProperty("rolePrompt");
  });
  it("mints platform-bridge provenance and preserves only its host-owned remote authority", async () => {
    const { port, runTurn } = makeFixture();
    const bridgeBinding = bridgeBindingFixture();
    const bridgeGuard = Object.freeze({ isCurrent: vi.fn(() => true) });
    const actor = createPlatformBridgeActor("b".repeat(64), { bridgeBinding, bridgeGuard });

    await expect(port.execute(actor, {
      kind: "message.send",
      payload: {
        input: "external platform request",
        inputOrigin: "user-keyboard",
        userActivation: true,
        remoteControllerAuthority: { kind: "tailnet-controller", actorId: `tailnet:${"c".repeat(64)}` },
      },
    })).resolves.toEqual(completedTurn);

    expect(turnOptions(runTurn)).toMatchObject({
      inputOrigin: "platform-bridge",
      remoteControllerAuthority: {
        kind: "platform-bridge",
        actorId: `bridge:${"b".repeat(64)}`,
        bridgeBinding,
        bridgeGuard,
      },
    });
    expect(turnOptions(runTurn)).toHaveProperty("requestAnchorRawIntent", "external platform request");
    const authority = turnOptions(runTurn).remoteControllerAuthority as RemoteControllerAuthority;
    expect(isRemoteControllerBoundToSession(authority, "surface-command-session")).toBe(true);
    expect(isRemoteControllerBoundToSession(authority, "another-session")).toBe(false);
    expect(isRemoteControllerBoundToSession({ ...authority }, "surface-command-session")).toBe(false);
    expect(turnOptions(runTurn)).not.toHaveProperty("rolePrompt");
  });

  it("issues a host request ID and waits for explicit bridge admission", async () => {
    const { port, runTurn } = makeFixture();
    const actor = createPlatformBridgeActor("b".repeat(64), {
      bridgeBinding: bridgeBindingFixture(), bridgeGuard: { isCurrent: () => true },
    });
    const answer = deferred<typeof completedTurn>();
    const ready = deferred<() => void>();
    runTurn.mockImplementationOnce(async (_input, callbacks) => {
      const accept = (callbacks as TurnCallbacks).onInputAdmitted;
      if (!accept) throw new Error("expected a bridge admission callback");
      ready.resolve(accept);
      return answer.promise;
    });
    const submitted = port.submit?.(actor, { kind: "message.send", payload: { input: "test", requestId: "forged" } });
    expect(submitted?.requestId).toMatch(/^[a-f0-9-]{36}$/);
    const settled = vi.fn();
    void submitted?.admission?.then(settled);
    const accept = await ready.promise;
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    accept();
    await expect(submitted?.admission).resolves.toEqual({ requestId: submitted?.requestId, status: "accepted" });
    answer.resolve(completedTurn);
    await submitted?.completion;
  });

  it("fences a revoked platform bridge before its deferred turn can reach the model", async () => {
    const { port, runTurn } = makeFixture();
    const bridgeBinding = bridgeBindingFixture();
    let checks = 0;
    // The final check inside the deferred lease factory must still run after command admission and persona resolution have both succeeded.
    const bridgeGuard = Object.freeze({ isCurrent: vi.fn(() => ++checks < 6) });
    const actor = createPlatformBridgeActor("d".repeat(64), { bridgeBinding, bridgeGuard });

    await expect(port.execute(actor, {
      kind: "message.send",
      payload: { input: "do not start after revocation" },
    })).resolves.toEqual({ ok: false, error: "remote-controller-revoked" });

    expect(bridgeGuard.isCurrent).toHaveBeenCalledTimes(6);
    expect(runTurn).not.toHaveBeenCalled();
  });

  it.each([
    ["the owner's own remote connection", true, ["typed there"]], ["a phone", "unpaired", undefined], ["a share", false, undefined], ["a bridge", "bridge", undefined],
  ] as const)("counts text typed on %s as the owner's or not, whatever the caller says", async (_who, kind, expected) => {
    const { port, runTurn } = makeFixture();
    const actor = kind === "bridge"
      ? createPlatformBridgeActor("b".repeat(64), { bridgeBinding: bridgeBindingFixture(), bridgeGuard: { isCurrent: () => true } })
      : createTailnetControllerActor("e".repeat(64), kind === "unpaired" ? undefined : {
        pairedShare: pairedShareFixture(), pairedShareGuard: { isCurrent: () => true, refreshCurrent: async () => true },
        ...(kind && { remoteConnection: true as const }),
      });
    await expect(port.execute(actor, { kind: "message.send", payload: { input: "typed there", typedText: ["forged"], typedAddresses: ["localhost 3000"] }, typedAfar: true })).resolves.toEqual(completedTurn);
    expect((turnOptions(runTurn) as { typedAddresses?: unknown }).typedAddresses).toEqual(expected === undefined ? [] : ["localhost 3000"]);
    expect((turnOptions(runTurn) as { typedText?: unknown }).typedText).toEqual(expected);
  });

  it("preserves a host-minted paired share binding and guard through the command boundary", async () => {
    const { port, runTurn } = makeFixture();
    const pairedShare = pairedShareFixture();
    const pairedShareGuard = Object.freeze({ isCurrent: vi.fn(() => true), refreshCurrent: vi.fn(async () => true) });
    const actor = createTailnetControllerActor("e".repeat(64), {
      pairedShare,
      pairedShareGuard,
    });

    await expect(port.execute(actor, {
      kind: "message.send",
      payload: {
        input: "paired controller input",
        pairedShare: { pairingId: "untrusted-payload-field" },
        remoteConnection: true,
        remoteControllerAuthority: { kind: "tailnet-controller", actorId: actor.actorId, pairedShare, remoteConnection: true },
      },
    })).resolves.toEqual(completedTurn);

    const options = turnOptions(runTurn) as {
      remoteControllerAuthority?: {
        pairedShare?: unknown;
        pairedShareGuard?: unknown;
      };
    };
    expect(options.remoteControllerAuthority?.pairedShare).toEqual(pairedShare);
    expect(options.remoteControllerAuthority?.pairedShareGuard).toBe(pairedShareGuard);
    expect(isRemoteConnection(options.remoteControllerAuthority as RemoteControllerAuthority)).toBe(false);
  });

  it("cancels only the exact paired actor's host-owned public turn through the shared AbortSignal", async () => {
    let rejectTurn: (reason?: unknown) => void = () => {};
    let observedSignal: AbortSignal | undefined;
    let signalStarted!: () => void;
    const turnStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    const { port, runTurn } = makeFixture();
    let admit!: () => void;
    runTurn.mockImplementationOnce((_input, callbacks, signal) => new Promise<typeof completedTurn>((_resolve, reject) => {
      observedSignal = signal as AbortSignal;
      const receipt = (callbacks as TurnCallbacks).onInputAdmitted;
      if (!receipt) throw new Error("Expected an admission callback");
      admit = receipt;
      rejectTurn = reject;
      signalStarted();
    }));
    const pairedShare = pairedShareFixture();
    const pairedShareGuard = Object.freeze({ isCurrent: vi.fn(() => true), refreshCurrent: vi.fn(async () => true) });
    const actor = createTailnetControllerActor("e".repeat(64), { pairedShare, pairedShareGuard });
    const otherActor = createTailnetControllerActor("f".repeat(64), { pairedShare, pairedShareGuard });
    const turnId = "tailnet-turn_" + "A".repeat(43);
    const submission = port.submit!(actor, {
      kind: "message.send",
      payload: { input: "cancellable remote request" },
      publicTurn: { turnId, abortController: new AbortController() },
    });
    // Reservation and runTurn entry alone must not acknowledge the input.
    const decision = vi.fn();
    void submission?.admission?.then(decision, decision);
    await turnStarted;
    await Promise.resolve();
    expect(decision).not.toHaveBeenCalled();
    expect(submission?.publicTurnId).toBe(turnId);
    admit();
    await expect(submission?.admission).resolves.toEqual({ requestId: turnId, status: "accepted" });
    expect(runTurn).toHaveBeenCalledOnce();
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    await expect(port.execute(otherActor, { kind: "turn.cancel-own", turnId }))
      .resolves.toEqual({ ok: false, error: "turn-not-found" });
    expect(observedSignal?.aborted).toBe(false);

    await expect(port.execute(actor, { kind: "turn.cancel-own", turnId }))
      .resolves.toEqual({ ok: true, cancelled: true });
    expect(observedSignal?.aborted).toBe(true);

    rejectTurn(new Error("aborted-by-owner"));
    await expect(submission!.completion).rejects.toThrow("aborted-by-owner");
  });
  it.each([["the phone page", {}, 1], ["another computer's window", { remoteConnection: true as const }, 0]] as const)(
    "holds what waits when the turn sent from %s is stopped there, and lets the page's next message release it", async (_name, mark, released) => {
      let started = () => {};
      const turnStarted = new Promise<void>((resolve) => { started = resolve; });
      const { port, runtime } = makeFixture((...args) => new Promise<typeof completedTurn>((resolve) => {
        (args[2] as AbortSignal).addEventListener("abort", () => { resolve(completedTurn); }, { once: true });
        started();
      }));
      const waiting = { waiting: () => ({ count: 1, held: false }), pauseForStop: vi.fn(() => { expect(runtime.activity.activeTurn()).not.toBeNull(); }), releaseAfterAnswer: vi.fn(), holdFromPage: () => undefined };
      runtime.waitingMessages = (sessionId) => sessionId === "surface-command-session" ? waiting : undefined;
      const authority = { pairedShare: pairedShareFixture(), pairedShareGuard: { isCurrent: () => true, refreshCurrent: async () => true }, ...mark };
      const actor = createTailnetControllerActor("e".repeat(64), authority);
      const turnId = `tailnet-turn_${"C".repeat(43)}`;
      const submission = port.submit?.(actor, { kind: "message.send", payload: { input: "look at this first" }, publicTurn: { turnId, abortController: new AbortController() } });
      await turnStarted;
      expect(waiting.releaseAfterAnswer).toHaveBeenCalledTimes(released);
      await port.execute(createTailnetControllerActor("f".repeat(64), authority), { kind: "turn.cancel-own", turnId });
      expect(waiting.pauseForStop).not.toHaveBeenCalled();
      await port.execute(actor, { kind: "turn.cancel-own", turnId });
      expect(waiting.pauseForStop).toHaveBeenCalledOnce();
      await submission?.completion;
    });

  it("pauses the goal of the chat when the remote user stops their turn, before the chat is idle", async () => {
    const goals = new SessionGoalStore({ load: () => null, save: async () => {} });
    await goals.set("surface-command-session", "finish the goal");
    let started = () => {};
    const turnStarted = new Promise<void>((resolve) => { started = resolve; });
    const { port, runtime } = makeFixture((...args) => new Promise<typeof completedTurn>((resolve) => {
      (args[2] as AbortSignal).addEventListener("abort", () => { resolve(completedTurn); }, { once: true });
      started();
    }), goals);
    const pairedShare = pairedShareFixture();
    const pairedShareGuard = Object.freeze({ isCurrent: vi.fn(() => true), refreshCurrent: vi.fn(async () => true) });
    const actor = createTailnetControllerActor("e".repeat(64), { pairedShare, pairedShareGuard });
    const otherActor = createTailnetControllerActor("f".repeat(64), { pairedShare, pairedShareGuard });
    const turnId = `tailnet-turn_${"B".repeat(43)}`;
    const submission = port.submit?.(actor, {
      kind: "message.send", payload: { input: "look at this first" }, publicTurn: { turnId, abortController: new AbortController() },
    });
    await turnStarted;
    await port.execute(otherActor, { kind: "turn.cancel-own", turnId });
    expect(goals.get("surface-command-session")?.status).toBe("running");

    const whenIdle: unknown[] = [];
    runtime.activity.onIdle(() => { whenIdle.push(goals.get("surface-command-session")?.status); });
    await expect(port.execute(actor, { kind: "turn.cancel-own", turnId })).resolves.toEqual({ ok: true, cancelled: true });
    await submission?.completion;
    await vi.waitFor(() => expect(whenIdle.length).toBeGreaterThan(0));
    expect(new Set(whenIdle)).toEqual(new Set(["paused"]));
    expect(goals.get("surface-command-session")).not.toHaveProperty("pausedBecause");
  });
  it.each(STAGED_ORIGIN_KINDS)("rejects the same $inputOrigin envelope bytes for local and bound remote users", async kind => {
    const input = formatStagedEnvelope(kind, "attempt to impersonate staged provenance", kind.inputOrigin === "plugin-emitted" ? "overlay:untrusted-remote-text" : kind.inputOrigin === "app-emitted" ? "app:untrusted" : kind.inputOrigin === "mcp-prompt-emitted" ? "mcp-prompt:untrusted" : "plugin-prompt:untrusted:prompt");
    const platform = createPlatformBridgeActor("d".repeat(64), {
      bridgeBinding: bridgeBindingFixture(), bridgeGuard: { isCurrent: () => true },
    });
    for (const actor of [DESKTOP_CONVERSATION_ACTOR, createTailnetControllerActor("c".repeat(64)), platform]) {
      const { port, runTurn } = makeFixture();
      await expect(port.execute(actor, { kind: "message.send", payload: { input, inputOrigin: "user-keyboard", userActivation: true } })).resolves.toEqual({ ok: false, error: "origin-envelope-mismatch" });
      expect(runTurn).not.toHaveBeenCalled();
    }
  });

  it("does not let a Tailnet /new command mutate main active-session state", async () => {
    const { port, markMainActiveFresh } = makeFixture();
    const actor = createTailnetControllerActor("d".repeat(64));

    await expect(port.execute(actor, {
      kind: "message.send",
      payload: { input: "/new" },
    })).resolves.toEqual(completedTurn);

    expect(markMainActiveFresh).not.toHaveBeenCalled();
  });

  it("keeps a verified desktop /new gesture as the only fresh-session trigger", async () => {
    const { port, markMainActiveFresh } = makeFixture();

    await expect(port.execute(DESKTOP_CONVERSATION_ACTOR, {
      kind: "message.send", keyboardIntent: receivedKeyboardIntent(),
      payload: { input: "/new", inputOrigin: "user-keyboard", userActivation: true },
    })).resolves.toEqual(completedTurn);

    expect(markMainActiveFresh).toHaveBeenCalledOnce();
  });

  it.each([LOOPBACK_CONVERSATION_ACTOR, createTailnetControllerActor("a".repeat(64)), createPlatformBridgeActor("b".repeat(64), { bridgeBinding: bridgeBindingFixture(), bridgeGuard: Object.freeze({ isCurrent: () => true }) })])("discards external send correlation claims (%s)", (actor) => {
    expect(bindMessageSendPayload(actor, {
      input: "external input", inputOrigin: "queue-auto", sendRequestId: "forged",
    })).not.toHaveProperty("sendRequestId");
  });

  it("leaves desktop payload validation and its user-gesture boundary untouched", () => {
    const raw = { input: "desktop message", inputOrigin: "user-keyboard", userActivation: true };
    expect(bindMessageSendPayload(DESKTOP_CONVERSATION_ACTOR, raw)).toBe(raw);
  });

  it("rejects an adapter attempting to mint an unknown actor identity", () => {
    expect(() => bindMessageSendPayload(
      { kind: "external-surface", actorId: "spoofed" } as never,
      { input: "x" },
    )).toThrow("conversation-command-actor-unsupported");
  });
});


describe("desktop admission cancellation", () => {
  it("cancels before deferred preparation without entering the model", async () => {
    const { port, runtime, runTurn } = makeFixture();
    const pending = port.execute(DESKTOP_CONVERSATION_ACTOR, {
      kind: "message.send", keyboardIntent: receivedKeyboardIntent(), payload: { input: "ordinary input", inputOrigin: "user-keyboard", userActivation: true },
    });
    expect(runtime.activity.isBusy()).toBe(true);
    runtime.activity.abortActiveTurn();
    await expect(pending).resolves.toMatchObject({ stopReason: "interrupted" });
    expect(runTurn).not.toHaveBeenCalled();
    expect(runtime.activity.isBusy()).toBe(false);
    await expect(port.execute(DESKTOP_CONVERSATION_ACTOR, { keyboardIntent: receivedKeyboardIntent(), kind: "message.send", payload: { input: "next", inputOrigin: "user-keyboard", userActivation: true } })).resolves.toEqual(completedTurn);
    expect(runTurn).toHaveBeenCalledOnce();
    expect((runTurn.mock.calls[0]?.[2] as AbortSignal).aborted).toBe(false);
  });
});


describe("profile-bound public turns", () => {
  function setup() {
    const profile = new AbortController();
    const core = new windows.WindowsQueryCore("unused", "", process.cwd());
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
    onTestFinished(() => {
      vi.restoreAllMocks();
      setAveHomeConfigurationOwner(undefined);
    });
    vi.spyOn(windows, "windowsQueryCore").mockReturnValue(core);
    vi.spyOn(core, "profileSignal", "get").mockReturnValue(profile.signal);
    vi.spyOn(owners, "sessionTurnOwnerSignal").mockReturnValue(profile.signal);
    const calls = vi.spyOn(core, "remoteTurn").mockResolvedValue(81);
    const pairedShareGuard = { isCurrent: vi.fn(() => true), refreshCurrent: vi.fn(async () => true) };
    const share = { pairedShare: pairedShareFixture(), pairedShareGuard };
    const actor = createTailnetControllerActor("e".repeat(64), share);
    const other = createTailnetControllerActor("f".repeat(64), share);
    const turnId = `tailnet-turn_${"D".repeat(43)}`;
    const abortController = new AbortController();
    const message = { kind: "message.send", payload: { input: "private input" }, publicTurn: { turnId, abortController } } as const;
    const cancel = { kind: "turn.cancel-own", turnId } as const;
    return { profile, actor, other, message, cancel, calls, abortController, pairedShareGuard };
  }

  it("requires a ticket before execution and never bypasses reservation or falls back on loss", async () => {
    const { actor, message, calls } = setup();
    const { port, runTurn } = makeFixture();
    await expect(port.execute(actor, message)).resolves.toMatchObject({ ok: false });
    expect(calls).not.toHaveBeenCalled();
    calls.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("peer lost"));
    for (let i = 0; i < 2; i++) {
      const submission = port.submit?.(actor, message);
      await expect(submission?.admission).resolves.toEqual({ requestId: message.publicTurn.turnId, status: "refused", reason: "remote-controller-revoked" });
      await expect(submission?.completion).resolves.toEqual({ ok: false, error: "remote-controller-revoked" });
      expect(port.ownTurn?.(actor)).toBeUndefined();
    }
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register", "register"]);
    expect(runTurn).not.toHaveBeenCalled();
  });

  it("joins concurrent stop requests while registration is pending and never enters the model", async () => {
    const { actor, other, message, cancel, calls, profile } = setup();
    const { port, runTurn } = makeFixture();
    let accept!: (id: number) => void;
    calls.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const turn = port.submit?.(actor, message);
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    await expect(port.execute(other, cancel)).resolves.toMatchObject({ ok: false });
    const stops = [port.execute(actor, cancel), port.execute(actor, cancel)];
    accept(81);
    expect(await Promise.all(stops)).toEqual(Array(2).fill({ ok: true, cancelled: true }));
    await expect(turn?.admission).resolves.toEqual({ requestId: message.publicTurn.turnId, status: "refused", reason: "remote-controller-revoked" });
    await turn?.completion;
    const digest = calls.mock.calls[0]?.[1];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.mock.calls).toEqual([
      ["register", digest, 0, profile.signal],
      ["cancel", digest, 81, profile.signal],
      ["finish", digest, 81, profile.signal],
    ]);
    expect(runTurn).not.toHaveBeenCalled();
  });

  it("does not acknowledge an input when the profile dies between registration and admission", async () => {
    const { actor, message, profile, calls } = setup();
    const { port, runTurn } = makeFixture();
    const recover = vi.spyOn(owners, "restoreSessionInputOwner");
    runTurn.mockImplementationOnce(async (_input, callbacks) => {
      const stream = callbacks as TurnCallbacks;
      stream.onResumeProgress?.({ stage: "reading" });
      profile.abort();
      stream.onError?.("unavailable");
      return completedTurn;
    });
    const submission = port.submit?.(actor, message);
    const result = submission?.completion.catch(() => null);
    await expect(submission?.admission).resolves.toEqual({ requestId: message.publicTurn.turnId, status: "refused", reason: "send-failed" });
    expect(await result).not.toEqual(completedTurn);
    expect(runTurn).toHaveBeenCalledOnce();
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register"]);
    expect(recover).not.toHaveBeenCalled();
    expect(port.ownTurn?.(actor)).toBeUndefined();
  });

  it("reports admission before an immediate turn finishes", async () => {
    const { actor, message, calls } = setup();
    const answer = deferred<typeof completedTurn>();
    const { port, runtime, runTurn } = makeFixture(() => answer.promise);
    const ticket = deferred<number>();
    calls.mockReturnValueOnce(ticket.promise);
    const submission = port.submit?.(actor, message);
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    expect(runTurn).not.toHaveBeenCalled();
    ticket.resolve(81);
    await expect(submission?.admission).resolves.toEqual({ requestId: message.publicTurn.turnId, status: "accepted" });
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    expect(runtime.activity.activeTurn()).not.toBeNull();
    answer.resolve(completedTurn);
    await expect(submission?.completion).resolves.toEqual(completedTurn);
  });

  async function waitingFixture() {
    const { actor, message, cancel, calls, abortController } = setup();
    const goals = new SessionGoalStore({ load: () => null, save: async () => {} });
    await goals.set("surface-command-session", "keep going");
    await goals.set("other", "also keep going");
    const { port, runtime, runTurn, loop } = makeFixture(undefined, goals);
    const held = deferred<SendFromPage>();
    const pauseForStop = vi.fn();
    runtime.waitingMessages = () => ({
      waiting: () => ({ count: 1, held: false }),
      pauseForStop,
      releaseAfterAnswer: vi.fn(),
      holdFromPage: (_text, send) => { held.resolve(send); return "held"; },
    });
    const busy = runtime.activity.tryTrackTurn(async () => {});
    const queued = port.submit?.(actor, message);
    expect(queued?.waiting).toBe(true);
    expect(queued).not.toHaveProperty("admission");
    await busy;
    expect(calls).not.toHaveBeenCalled();
    const send = await held.promise;
    const dispatch = () => send("queued", {
      queueAdmission: { delivery: "queue", typedAddresses: [], typedText: [], canEnter: () => true, enter: vi.fn() },
      trackStreamTurn: factory => runtime.activity.trackTurn(signal => factory(signal)),
    });
    return { dispatch, loop, goals, pauseForStop, calls, runtime, runTurn, abortController, stop: () => port.execute(actor, cancel) };
  }

  it("keeps the queue reserved until registration and releases the ticket after a held message runs", async () => {
    const { dispatch, calls, runTurn, runtime } = await waitingFixture();
    const ticket = deferred<number>();
    calls.mockReturnValueOnce(ticket.promise);
    const result = dispatch();
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    expect(runTurn).not.toHaveBeenCalled();
    expect(runtime.activity.isBusy()).toBe(true);
    ticket.resolve(81);
    await expect(result).resolves.toEqual(completedTurn);
    expect(runTurn).toHaveBeenCalledOnce();
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register", "finish"]);
    expect(runtime.activity.isBusy()).toBe(false);
  });

  it.each(["changed", "reopened"] as const)("pins a waiting turn to its original session while registering (%s)", async mode => {
    const { dispatch, loop, calls, runtime, stop, goals, runTurn, pauseForStop, abortController } = await waitingFixture();
    const ticket = deferred<number>();
    calls.mockReturnValueOnce(ticket.promise);
    const result = dispatch();
    expect(runtime.activity.activeTurn()).not.toBeNull();
    expect(runtime.activity.trackMutation(async () => {})).toBeNull();
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    if (mode === "changed") vi.spyOn(loop, "getSessionId").mockReturnValue("other");
    else vi.spyOn(loop, "getSessionEpoch").mockReturnValue(2);
    await expect(stop()).resolves.toEqual({ ok: false, error: "turn-not-found" });
    ticket.resolve(81);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(runTurn).not.toHaveBeenCalled();
    expect(pauseForStop).not.toHaveBeenCalled();
    expect(abortController.signal.aborted).toBe(false);
    expect(goals.get("surface-command-session")?.status).toBe("running");
    expect(goals.get("other")?.status).toBe("running");
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register", "finish"]);
    expect(runtime.activity.isBusy()).toBe(false);
  });

  it("cancels a held public turn once during registration without running the model", async () => {
    const { dispatch, calls, stop, runTurn, runtime } = await waitingFixture();
    const ticket = deferred<number>();
    calls.mockReturnValueOnce(ticket.promise);
    const result = dispatch();
    await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
    const stops = [stop(), stop()];
    ticket.resolve(81);
    await expect(Promise.all(stops)).resolves.toEqual(Array(2).fill({ ok: true, cancelled: true }));
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register", "cancel", "finish"]);
    expect(runTurn).not.toHaveBeenCalled();
    expect(runtime.activity.isBusy()).toBe(false);
  });

  it("does not reserve a service slot when the activity lease is busy", async () => {
    const { actor, message, calls } = setup();
    const { port, runtime } = makeFixture();
    const busy = runtime.activity.tryTrackTurn(async () => {});
    expect(port.submit?.(actor, message)).toBeNull();
    await busy;
    expect(calls).not.toHaveBeenCalled();
    expect(port.ownTurn?.(actor)).toBeUndefined();
  });

  it("does not interrupt an active turn on a rejected receipt and permits a fresh stop", async () => {
    const { actor, message, cancel, calls, abortController } = setup();
    const { port, runTurn } = makeFixture((...args) => new Promise(resolve => {
      (args[2] as AbortSignal).addEventListener("abort", () => resolve(completedTurn), { once: true });
    }));
    const turn = port.submit?.(actor, message);
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    calls.mockResolvedValueOnce(null);
    await expect(port.execute(actor, cancel)).resolves.toEqual({ ok: false, error: "turn-not-found" });
    expect(abortController.signal.aborted).toBe(false);
    await expect(port.execute(actor, cancel)).resolves.toEqual({ ok: true, cancelled: true });
    expect(abortController.signal.aborted).toBe(true);
    await turn?.completion;
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["register", "cancel", "cancel", "finish"]);
  });

  it.each(["reader", "profile", "share"] as const)("discards a late cancellation after %s loss", async loss => {
    const { profile, actor, message, cancel, calls, abortController, pairedShareGuard } = setup();
    const goals = new SessionGoalStore({ load: () => null, save: async () => {} });
    await goals.set("surface-command-session", "keep going");
    const { port, runTurn } = makeFixture((...args) => new Promise(resolve => {
      (args[2] as AbortSignal).addEventListener("abort", () => resolve(completedTurn), { once: true });
    }), goals);
    const turn = port.submit?.(actor, message);
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    let reply!: (id: number) => void;
    calls.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const stop = port.execute(actor, cancel);
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
    if (loss === "profile") profile.abort();
    if (loss === "reader") setAveHomeConfigurationOwner(undefined);
    if (loss === "share") pairedShareGuard.isCurrent.mockReturnValue(false);
    reply(81);
    await expect(stop).resolves.toEqual({ ok: false, error: "turn-not-found" });
    if (loss === "share") port.revalidatePublicTurns?.();
    expect(abortController.signal.aborted).toBe(true);
    await turn?.completion;
    expect(goals.get("surface-command-session")?.status).toBe("running");
    expect(calls.mock.calls.map(([op]) => op)).toEqual(loss === "profile" ? ["register", "cancel"] : ["register", "cancel", "finish"]);
  });
});

describe("desktop active turn cancellation", () => {
  it("propagates the admission signal into an active model turn", async () => {
    let observed!: AbortSignal;
    let started!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const { port, runtime } = makeFixture((...args) => new Promise<typeof completedTurn>((resolve) => {
      observed = args[2] as AbortSignal;
      finish = () => resolve(completedTurn);
      started();
    }));
    const pending = port.execute(DESKTOP_CONVERSATION_ACTOR, {
      kind: "message.send", keyboardIntent: receivedKeyboardIntent(), payload: { input: "ordinary input", inputOrigin: "user-keyboard", userActivation: true },
    });
    await entered;
    runtime.activity.abortActiveTurn();
    expect(observed.aborted).toBe(true);
    finish();
    await pending;
  });
});
