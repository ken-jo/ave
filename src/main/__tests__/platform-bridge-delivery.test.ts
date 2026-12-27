import { readFileSync } from "node:fs";
import { getLocale, loadLocaleMessages, setLocale, t } from "../../i18n/index.js";
import { HEADLESS_HOST_RULE_REQUIRED_CODE, HEADLESS_HOST_RULE_REQUIRED_MESSAGE } from "../../permissions/decision-pipeline.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createPlatformBridgeDeliveryAdapter,
  platformBridgeDeliverySendFailureError,
  type PlatformBridgeOutboundMessage,
} from "../platform-bridge-delivery.js";
import {
  createPlatformConversationTimeline,
} from "../../engine/conversation-platform-protocol.js";
import {
  createSharedConversationProjectionStore,
  SHARED_CONVERSATION_PROTOCOL_VERSION,
  type SharedConversationEventEnvelope,
  type SharedConversationSnapshot,
} from "../../engine/shared-conversation-projection.js";

import { ClaudeCodeStream } from "../claude-code-stream.js";
import { coalesceTelegramDeliveryQueue } from "../telegram-platform-adapter.js";

const CONVERSATION_ID = "private-main-conversation";

function snapshot(overrides: Partial<SharedConversationSnapshot> = {}): SharedConversationSnapshot {
  return {
    version: SHARED_CONVERSATION_PROTOCOL_VERSION,
    conversationId: CONVERSATION_ID,
    cursor: 0,
    updatedAt: null,
    busy: false,
    awaitingLocalApproval: false,
    assistantText: "",
    ...overrides,
  };
}

function event(
  cursor: number,
  value: SharedConversationEventEnvelope["event"],
): SharedConversationEventEnvelope {
  return {
    version: SHARED_CONVERSATION_PROTOCOL_VERSION,
    conversationId: CONVERSATION_ID,
    cursor,
    emittedAt: 1_700_000_000_000 + cursor,
    event: value,
  };
}

function recordingAdapter(
  options: Omit<Parameters<typeof createPlatformBridgeDeliveryAdapter>[0], "transport"> = {},
) {
  const sent: PlatformBridgeOutboundMessage[] = [];
  const adapter = createPlatformBridgeDeliveryAdapter({
    transport: { send: async (_channel: string, message) => void sent.push(message) },
    ...options,
  });
  return { sent, adapter };
}

function rejectedDeferred(): {
  readonly promise: Promise<void>;
  reject(error: Error): void;
} {
  let rejectPromise: ((error: Error) => void) | undefined;
  const promise = new Promise<void>((_resolve, reject) => {
    rejectPromise = reject;
  });
  return {
    promise,
    reject: (error) => rejectPromise?.(error),
  };
}

describe("PlatformBridgeDeliveryAdapter", () => {
  it("accepts only shared snapshot/events and never serializes private envelope fields", async () => {
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("telegram:paired-chat", CONVERSATION_ID);

    channel.enqueueSnapshot({
      ...snapshot({
        cursor: 7,
        busy: true,
        assistantText: "safe snapshot\u0000 text",
      }),
      // A runtime cast models an accidental future field; this adapter must destructure only the public projection contract.
      ownerDetail: { path: "C:\\private\\secret.txt", token: "not-for-provider" },
    } as unknown as SharedConversationSnapshot);
    channel.enqueueEvent({
      ...event(8, { kind: "assistant.text.delta", text: "safe reply" }),
      ownerDetail: { rawTimeline: "never-forward" },
    } as unknown as SharedConversationEventEnvelope);
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 7, status: "running", text: "safe snapshot text" },
      { kind: "text", cursor: 8, text: "safe reply" },
    ]);
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain(CONVERSATION_ID);
    expect(wire).not.toContain("secret.txt");
    expect(wire).not.toContain("not-for-provider");
    expect(wire).not.toContain("never-forward");
  });

  it("carries the share-safe failure summary on a failed turn and drops a forged one", async () => {
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("telegram:failed-chat", CONVERSATION_ID);

    channel.enqueueEvent(event(1, {
      kind: "turn.failed",
      failure: { category: "rate-limit", summary: "The model rate limit was hit. Retry shortly." },
    }));
    channel.enqueueEvent(event(2, {
      kind: "turn.failed",
      failure: {
        category: "stack-trace",
        summary: "at C:\\private\\secret.ts:1 token sk-FAKE-TOKEN-123",
      } as unknown as { category: "provider"; summary: string },
    }));
    channel.enqueueEvent(event(3, { kind: "turn.failed" }));
    await channel.waitForIdle();

    expect(sent).toEqual([
      {
        kind: "status",
        cursor: 1,
        status: "turn-failed",
        failure: { category: "rate-limit", summary: "The model rate limit was hit. Retry shortly." },
      },
      { kind: "status", cursor: 2, status: "turn-failed" },
      { kind: "status", cursor: 3, status: "turn-failed" },
    ]);
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("secret.ts");
    expect(wire).not.toContain("sk-FAKE-TOKEN-123");
  });

  it("bounds text by UTF-16 unit and keeps the newest end of a snapshot", async () => {
    const { sent, adapter } = recordingAdapter({ maxTextChars: 8 });

    // The projection retains the TAIL of a long reply, so a head-bounded snapshot delivers its oldest retained words and drops the newest.
    const tail = adapter.openChannel("telegram:tail-chat", CONVERSATION_ID);
    tail.enqueueSnapshot(snapshot({ cursor: 1, assistantText: "oldest-middle-newest" }));
    // Six emoji are twelve UTF-16 units: a code-point bound would send all six.
    tail.enqueueEvent(event(2, { kind: "assistant.text.delta", text: "😀".repeat(6) }));
    await tail.waitForIdle();

    // Neither end may be cut through the middle of a surrogate pair.
    const pairs = adapter.openChannel("telegram:pair-chat", CONVERSATION_ID);
    pairs.enqueueSnapshot(snapshot({ cursor: 1, assistantText: `${"😀".repeat(4)}a` }));
    pairs.enqueueEvent(event(2, { kind: "assistant.text.delta", text: `a${"😀".repeat(4)}` }));
    await pairs.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 1, status: "idle", text: "e-newest" },
      { kind: "text", cursor: 2, text: "😀".repeat(4) },
      { kind: "snapshot", cursor: 1, status: "idle", text: `${"😀".repeat(3)}a` },
      { kind: "text", cursor: 2, text: `a${"😀".repeat(3)}` },
    ]);
    for (const message of sent) {
      if (message.kind === "status") continue;
      expect(message.text.length).toBeLessThanOrEqual(8);
    }
  });

  it("suppresses duplicate and out-of-order cursors before provider delivery", async () => {
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("discord:paired-channel", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("accepted");
    expect(channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "first" }))).toBe("accepted");
    expect(channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "duplicate" }))).toBe("duplicate");
    expect(channel.enqueueEvent(event(0, { kind: "turn.started" }))).toBe("invalid");
    expect(channel.enqueueEvent(event(2, { kind: "turn.completed" }))).toBe("accepted");
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 0, status: "idle", text: "" },
      { kind: "text", cursor: 1, text: "first" },
      { kind: "status", cursor: 2, status: "turn-completed" },
    ]);
    expect(channel.state()).toEqual({ lastAcceptedCursor: 2, pendingMessages: 0, closed: false });
  });

  it("forwards the coarse approval tool identifier and resumes with plain tool status after the decision", async () => {
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("telegram:approval-wait", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("accepted");
    expect(channel.enqueueEvent(
      event(1, { kind: "approval.waiting-local", tool: "builtin:list_files" }),
    )).toBe("accepted");
    // A malformed identifier is dropped at this boundary, never forwarded.
    expect(channel.enqueueEvent(
      event(2, { kind: "approval.waiting-local", tool: "unsafe tool C:\\private\\path" }),
    )).toBe("accepted");
    // The local decision resumes the turn through the ordinary tool status.
    expect(channel.enqueueEvent(event(3, { kind: "tool.state", state: "running" }))).toBe("accepted");
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 0, status: "idle", text: "" },
      { kind: "status", cursor: 1, status: "awaiting-local-approval", tool: "builtin:list_files" },
      { kind: "status", cursor: 2, status: "awaiting-local-approval" },
      { kind: "status", cursor: 3, status: "tool-running" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("private");
  });

  it.each([
    ["en", HEADLESS_HOST_RULE_REQUIRED_MESSAGE],
    ["ko", "승인할 사람이 없고 일치하는 저장된 허용 규칙도 없어 호스트 명령을 건너뛰었습니다. 다시 시도하지 마세요. 승인할 수 있는 세션에서 실행하거나 적용할 허용 규칙을 저장하세요."],
  ] as const)("sends one saved-rule notice to the paired recipient (%s)", async (locale, notice) => {
    await loadLocaleMessages(locale);
    const previousLocale = getLocale();
    setLocale(locale);
    onTestFinished(() => { setLocale(previousLocale); });
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("paired-notice", CONVERSATION_ID);
    const denial = event(1, { kind: "tool.state", state: "failed", hostDenial: HEADLESS_HOST_RULE_REQUIRED_CODE });
    channel.enqueueSnapshot(snapshot());
    channel.enqueueEvent(denial);
    channel.enqueueEvent(denial);
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 0, status: "idle", text: "" },
      { kind: "text", cursor: 1, text: notice },
    ]);
  });

  it("sends one no-approver notice to the paired recipient", async () => {
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("paired-no-approver", CONVERSATION_ID);
    const denial = event(1, { kind: "tool.state", state: "failed", hostDenial: "no-approver" });
    channel.enqueueSnapshot(snapshot());
    channel.enqueueEvent(denial);
    channel.enqueueEvent(denial);
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 0, status: "idle", text: "" },
      { kind: "text", cursor: 1, text: t("be_executor.headlessNoApprover") },
    ]);
  });

  it("lets a provider compact only queued safe messages and retain split current-cursor chunks", async () => {
    const firstSend = deferred<void>();
    const sent: PlatformBridgeOutboundMessage[] = [];
    const queuedCursors: number[][] = [];
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async (_channel: string, message) => {
          sent.push(message);
          if (message.kind === "snapshot") await firstSend.promise;
        },
      },
      maxPendingMessagesPerChannel: 3,
      coalesceQueuedMessages: (queued, incoming) => {
        queuedCursors.push(queued.map((entry) => entry.cursor));
        if (incoming.cursor === 2) {
          return [{
            cursor: 2,
            message: { kind: "text", cursor: 2, text: "merged latest text" },
          }];
        }
        if (incoming.cursor === 3) {
          return [
            { cursor: 3, message: { kind: "text", cursor: 3, text: "chunk one" } },
            { cursor: 3, message: { kind: "text", cursor: 3, text: "chunk two" } },
          ];
        }
        return [...queued, incoming];
      },
    });
    const channel = adapter.openChannel("telegram:coalesced", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("accepted");
    expect(channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "first" }))).toBe("accepted");
    expect(channel.enqueueEvent(event(2, { kind: "assistant.text.delta", text: "second" }))).toBe("accepted");
    expect(channel.enqueueEvent(event(3, { kind: "assistant.text.delta", text: "third" }))).toBe("accepted");
    // Cursor 0 is in flight and therefore never reaches provider compaction.
    expect(queuedCursors[2]).toEqual([1]);
    expect(channel.state().pendingMessages).toBe(3);

    firstSend.resolve();
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 0, status: "idle", text: "" },
      { kind: "text", cursor: 3, text: "chunk one" },
      { kind: "text", cursor: 3, text: "chunk two" },
    ]);
  });

  it("contains a malformed provider coalescer result without throwing into the projection producer", () => {
    const onDeliveryFailure = vi.fn();
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: { send: async () => undefined },
      onDeliveryFailure,
      coalesceQueuedMessages: (_queued, incoming) => {
        const valid = [{
          cursor: incoming.cursor,
          message: incoming.message,
        }];
        // Validation can read this array safely, but normalization must also be guarded because provider code is an extension boundary.
        return new Proxy(valid, {
          get(target, property, receiver) {
            if (property === "map") throw new Error("provider-map-failure");
            return Reflect.get(target, property, receiver);
          },
        }) as unknown as readonly typeof incoming[];
      },
    });
    const channel = adapter.openChannel("telegram:bad-coalescer", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("closed");
    expect(channel.state().closed).toBe(true);
    expect(onDeliveryFailure).toHaveBeenCalledOnce();
  });

  it("closes only a slow channel when its bounded pending queue fills", async () => {
    const firstSend = deferred<void>();
    const onBackpressure = vi.fn();
    const send = vi.fn(async () => firstSend.promise);
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: { send },
      maxPendingMessagesPerChannel: 2,
      onBackpressure,
    });
    const channel = adapter.openChannel("slow-provider-channel", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("accepted");
    expect(channel.enqueueEvent(event(1, { kind: "turn.started" }))).toBe("accepted");
    expect(channel.enqueueEvent(event(2, { kind: "assistant.text.delta", text: "must-not-buffer" }))).toBe("backpressure");
    expect(channel.state()).toEqual({ lastAcceptedCursor: 2, pendingMessages: 0, closed: true });
    expect(onBackpressure).toHaveBeenCalledOnce();
    expect(onBackpressure).toHaveBeenCalledWith("slow-provider-channel");

    firstSend.resolve();
    await channel.waitForIdle();
    // This mock deliberately ignores its AbortSignal; queued turn status and overflowing text are still discarded for this one slow channel.
    expect(send).toHaveBeenCalledTimes(1);
    expect(adapter.channelCount()).toBe(0);
  });

  it("aborts an in-flight provider send and resolves closed idle waits immediately", async () => {
    const neverSettles = new Promise<void>(() => {});
    let observedSignal: AbortSignal | undefined;
    let observedGeneration: number | undefined;
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async (
          _channel: string,
          _message,
          delivery,
        ) => {
          observedSignal = delivery.signal;
          observedGeneration = delivery.generation;
          return neverSettles;
        },
      },
    });
    const channel = adapter.openChannel("revoked-provider-channel", CONVERSATION_ID);

    expect(channel.enqueueSnapshot(snapshot())).toBe("accepted");
    expect(observedSignal?.aborted).toBe(false);
    expect(observedGeneration).toBe(1);
    channel.close();

    expect(observedSignal?.aborted).toBe(true);
    await expect(channel.waitForIdle()).resolves.toBeUndefined();
  });

  it("does not let an old rejected send affect a newly paired destination", async () => {
    const oldSend = rejectedDeferred();
    const onDeliveryFailure = vi.fn();
    const generations: number[] = [];
    let sends = 0;
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async (
          _channel: string,
          _message,
          delivery,
        ) => {
          generations.push(delivery.generation);
          sends += 1;
          return sends === 1 ? oldSend.promise : undefined;
        },
      },
      onDeliveryFailure,
    });
    const oldChannel = adapter.openChannel("same-provider-destination", CONVERSATION_ID);
    expect(oldChannel.enqueueSnapshot(snapshot())).toBe("accepted");

    const replacement = adapter.openChannel("same-provider-destination", CONVERSATION_ID);
    expect(replacement.enqueueSnapshot(snapshot())).toBe("accepted");
    oldSend.reject(new Error("old provider request rejected"));
    await replacement.waitForIdle();
    await Promise.resolve();

    expect(generations).toEqual([1, 2]);
    expect(onDeliveryFailure).not.toHaveBeenCalled();
    expect(replacement.state().closed).toBe(false);
  });

  it("retries a transiently failing send in place and preserves per-channel ordering", async () => {
    const sent: string[] = [];
    const delays: number[] = [];
    const onDeliveryFailure = vi.fn();
    let failuresRemaining = 1;
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async (_channel: string, message) => {
          if (failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw platformBridgeDeliverySendFailureError("telegram-delivery-failed", {
              transient: true,
              reason: "network",
            });
          }
          sent.push(message.kind === "text" ? message.text : message.kind);
        },
      },
      maxTransientSendRetries: 2,
      retryBackoffBaseMs: 7,
      wait: async (milliseconds) => void delays.push(milliseconds),
      onDeliveryFailure,
    });
    const channel = adapter.openChannel("paired-chat", CONVERSATION_ID);

    expect(channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "first" }))).toBe("accepted");
    expect(channel.enqueueEvent(event(2, { kind: "assistant.text.delta", text: "second" }))).toBe("accepted");
    await channel.waitForIdle();

    // The blip cost one backoff wait, not the channel or the turn's ordering.
    expect(sent).toEqual(["first", "second"]);
    expect(delays).toEqual([7]);
    expect(onDeliveryFailure).not.toHaveBeenCalled();
    expect(channel.state().closed).toBe(false);
  });

  it("closes with an exhaustion reason after bounded transient retries with doubling backoff", async () => {
    const delays: number[] = [];
    const failures: Array<string | undefined> = [];
    let attempts = 0;
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async () => {
          attempts += 1;
          throw platformBridgeDeliverySendFailureError("telegram-delivery-failed", {
            transient: true,
            reason: "http-502",
          });
        },
      },
      maxTransientSendRetries: 2,
      retryBackoffBaseMs: 3,
      wait: async (milliseconds) => void delays.push(milliseconds),
      onDeliveryFailure: (_channel, reason) => void failures.push(reason),
    });
    const channel = adapter.openChannel("paired-chat", CONVERSATION_ID);

    expect(channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "reply" }))).toBe("accepted");
    await channel.waitForIdle();

    expect(attempts).toBe(3);
    expect(delays).toEqual([3, 6]);
    expect(failures).toEqual(["http-502-retries-exhausted"]);
    expect(channel.state().closed).toBe(true);
  });

  it("closes immediately with the classified reason on a permanent failure and treats unmarked throws as permanent", async () => {
    const runCase = async (error: Error): Promise<{ attempts: number; reason: string | undefined }> => {
      const failures: Array<string | undefined> = [];
      let attempts = 0;
      const adapter = createPlatformBridgeDeliveryAdapter({
        transport: {
          send: async () => {
            attempts += 1;
            throw error;
          },
        },
        wait: async () => undefined,
        onDeliveryFailure: (_channel, reason) => void failures.push(reason),
      });
      const channel = adapter.openChannel("paired-chat", CONVERSATION_ID);
      channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "reply" }));
      await channel.waitForIdle();
      expect(channel.state().closed).toBe(true);
      return { attempts, reason: failures[0] };
    };

    expect(await runCase(
      platformBridgeDeliverySendFailureError("telegram-delivery-failed", {
        transient: false,
        reason: "api-403",
      }),
    )).toEqual({ attempts: 1, reason: "api-403" });
    // Fail closed: a transport that throws without classifying gets no retries.
    expect(await runCase(new Error("unmarked provider throw"))).toEqual({
      attempts: 1,
      reason: "unclassified",
    });
  });

  it("honors a provider retry-after hint but caps every retry delay", async () => {
    const delays: number[] = [];
    let failuresRemaining = 2;
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async () => {
          if (failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw platformBridgeDeliverySendFailureError("telegram-delivery-failed", {
              transient: true,
              reason: "api-429",
              retryAfterMs: failuresRemaining === 1 ? 5_000 : 100,
            });
          }
        },
      },
      maxTransientSendRetries: 2,
      retryBackoffBaseMs: 1,
      maxRetryDelayMs: 2_000,
      wait: async (milliseconds) => void delays.push(milliseconds),
    });
    const channel = adapter.openChannel("paired-chat", CONVERSATION_ID);

    channel.enqueueEvent(event(1, { kind: "assistant.text.delta", text: "reply" }));
    await channel.waitForIdle();

    // First hint (5s) is capped to 2s; second hint (100ms) beats the backoff.
    expect(delays).toEqual([2_000, 100]);
    expect(channel.state().closed).toBe(false);
  });

  it("subscribes through SharedConversationProjectionStore and maps only safe projected output", async () => {
    const timeline = createPlatformConversationTimeline();
    const store = createSharedConversationProjectionStore(timeline);
    store.start();
    const { sent, adapter } = recordingAdapter();
    const channel = adapter.openChannel("discord:bridge", CONVERSATION_ID);

    timeline.publish({
      conversationId: CONVERSATION_ID,
      event: {
        kind: "assistant.reasoning.delta",
        ownerDetail: { text: "private chain-of-thought" },
      },
    });
    timeline.publish({
      conversationId: CONVERSATION_ID,
      event: { kind: "assistant.text.delta", text: "before attach" },
    });

    channel.attach(store, () => ({ busy: true }));
    timeline.publish({
      conversationId: CONVERSATION_ID,
      event: {
        kind: "tool.started",
        tool: { name: "shell", groupId: "private", toolUseId: "private", displayOrder: 1 },
        ownerDetail: { input: { command: "cat C:\\private\\secret.txt" } },
      },
    });
    timeline.publish({
      conversationId: CONVERSATION_ID,
      event: { kind: "assistant.text.delta", text: "after attach" },
    });
    await channel.waitForIdle();

    expect(sent).toEqual([
      { kind: "snapshot", cursor: 1, status: "running", text: "before attach" },
      { kind: "status", cursor: 2, status: "tool-running" },
      { kind: "text", cursor: 3, text: "after attach" },
    ]);
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("chain-of-thought");
    expect(wire).not.toContain("secret.txt");
    expect(wire).not.toContain(CONVERSATION_ID);
  });

  it.each([
    { name: "retried", phone: "again whole answer", abandoned: "first part ", corrected: "again whole answer" },
    { name: "resumed", phone: "done block again whole answer", abandoned: "done block second ", corrected: "done block again whole answer" },
    { name: "repeatedWhole", phone: "non-stream answer", abandoned: "first part ", corrected: "non-stream answer" },
  ])("shows the corrected answer of a $name Claude reply on the phone page and in Telegram", async ({ name, phone, abandoned, corrected }) => {
    const recorded = JSON.parse(readFileSync(
      new URL("./fixtures/claude-code-partial-stream-2.1.351.json", import.meta.url), "utf8",
    )) as Record<string, Record<string, unknown>[]>;
    const records = recorded[name] ?? [];
    const timeline = createPlatformConversationTimeline();
    const store = createSharedConversationProjectionStore(timeline);
    store.start();
    const firstSend = deferred<void>();
    const sent: string[] = [];
    const adapter = createPlatformBridgeDeliveryAdapter({
      transport: {
        send: async (_channel: string, message) => {
          if (message.kind === "text") sent.push(message.text);
          else await firstSend.promise;
        },
      },
      coalesceQueuedMessages: coalesceTelegramDeliveryQueue,
    });
    const channel = adapter.openChannel("telegram:bridge", CONVERSATION_ID);
    channel.attach(store, () => ({ busy: true }));
    const publish = (value: Parameters<typeof timeline.publish>[0]["event"]) =>
      timeline.publish({ conversationId: CONVERSATION_ID, event: value });
    publish({ kind: "turn.started" });
    const stream = new ClaudeCodeStream([]);
    stream.accept({ type: "system", subtype: "init", session_id: records[0]?.session_id, tools: [], mcp_servers: [] });
    for (const record of records) {
      for (const output of stream.accept(record)) {
        if (output.type === "text_delta") publish({ kind: "assistant.text.delta", text: output.text });
        if (output.type === "text_replaced") publish({ kind: "assistant.text.replaced", ownerDetail: { text: output.text } });
      }
    }
    firstSend.resolve();
    await channel.waitForIdle();

    expect(store.snapshot(CONVERSATION_ID, { busy: false }).assistantText).toBe(phone);
    expect(sent.join("")).toBe(`${abandoned}\n\n${t("be_platformBridge.answerRestarted")}\n\n${corrected}`);
  });

  it("keeps a replaced answer within the text bound and keeps its newest end", async () => {
    const { sent, adapter } = recordingAdapter({ maxTextChars: 100 });
    const channel = adapter.openChannel("telegram:bounded", CONVERSATION_ID);
    channel.enqueueEvent(event(1, { kind: "assistant.text.replaced", text: `${"x".repeat(200)}end` }));
    await channel.waitForIdle();

    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.kind === "text" ? message.text : "").toMatch(/^\n\nAve: .*\n\nx+end$/);
    expect(message?.kind === "text" ? message.text.length : 0).toBe(100);
  });
});
