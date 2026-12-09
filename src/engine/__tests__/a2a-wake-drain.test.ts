import type { GuidanceDropReason } from "../../shared/chat-origin.js";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { A2ASubAgentMessageBus } from "../a2a-subagent-message-bus.js";
import type { DeliverToParentInput } from "../a2a-subagent-message-bus.js";
import type { ConversationLoop } from "../conversation-loop.js";
import type { SubAgentMessageMailbox } from "../subagent-message-mailbox.js";
import { A2A_ROLE_AGENT } from "../../shared/a2a.js";

// Spend the per-parent dirty token before dispatch; an unconsumed mailbox entry must not trigger another wake.
const PARENT = "parent-session";

function makeMessage(messageId = "message-1") {
  return {
    messageId,
    role: A2A_ROLE_AGENT,
    parts: [{ text: "child finished" }],
    contextId: PARENT,
    taskId: "sub-child",
  } as never;
}

function delivery(messageId?: string): DeliverToParentInput {
  return {
    parentSessionId: PARENT,
    childSessionId: "sub-child",
    message: makeMessage(messageId),
  };
}

async function settleDetachedWork(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

type ParentWake = (parentSessionId: string) => Promise<void>;

interface GuidanceCallbacks {
  onInjected?: () => void;
  onDropped?: (reason: GuidanceDropReason) => void;
}

interface DrainFixture {
  bus: A2ASubAgentMessageBus;
  lastGuidance: () => GuidanceCallbacks | undefined;
}

function makeBus(options: {
  entries: unknown[];
  wake: ParentWake;
  activeSession?: () => string;
  hasActiveTurn?: () => boolean;
  queueGuidance?: () => string;
  peek?: ReturnType<typeof vi.fn>;
  acknowledge?: () => Promise<number>;
}): DrainFixture {
  let lastGuidance: GuidanceCallbacks | undefined;
  const bus = new A2ASubAgentMessageBus({
    parentLoop: {
      getSessionId: () => options.activeSession?.() ?? PARENT,
      hasActiveTurn: () => options.hasActiveTurn?.() ?? false,
      queueGuidanceWithDisposition: (_text: string, callbacks: GuidanceCallbacks) => {
        lastGuidance = callbacks;
        return options.queueGuidance?.() ?? "queued";
      },
    } as unknown as ConversationLoop,
    mailbox: {
      enqueue: vi.fn(async (entry: unknown) => {
        options.entries.push(entry);
        return { ok: true };
      }),
      peek: options.peek ?? vi.fn(async () => options.entries),
      acknowledge: vi.fn(options.acknowledge ?? (async () => 0)),
    } as unknown as SubAgentMessageMailbox,
    settingsService: { get: () => ({ subAgentAutonomousWake: true }) } as never,
    resolveChildAddress: async () => ({
      parentSessionId: PARENT,
      childSessionId: "sub-child",
      childTitle: "worker",
    }),
  });
  bus.setWakeHandler(options.wake);
  return { bus, lastGuidance: () => lastGuidance };
}

describe("wake drain", () => {
  let entries: unknown[];
  beforeEach(() => {
    entries = [];
  });

  it("does not loop on a poisoned entry the woken turn cannot consume", async () => {
    // A surviving mailbox entry must not cause an endless wake loop.
    const peek = vi.fn(async () => entries);
    // Record failures outside the handler because the bus swallows handler rejections.
    const mailboxSizeDuringWake: number[] = [];
    const wake = vi.fn(async () => {
      mailboxSizeDuringWake.push(entries.length);
    });
    const { bus } = makeBus({ entries, wake, peek });

    await expect(bus.deliverToParent(delivery())).resolves.toMatchObject({
      ok: true,
      disposition: "wake-requested",
    });
    expect(wake).toHaveBeenCalledTimes(1);

    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(peek).not.toHaveBeenCalled();
    expect(mailboxSizeDuringWake).toEqual([1]);
    expect(entries).toHaveLength(1);

    // Turn settlement cannot renew a spent token; only a new delivery can.
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("drains at turn end a delivery that reached the mailbox mid-turn", async () => {
    let activeTurn = true;
    const wake = vi.fn(async () => undefined);
    const { bus } = makeBus({
      entries,
      wake,
      hasActiveTurn: () => activeTurn,
      queueGuidance: () => "queued",
    });

    await expect(bus.deliverToParent(delivery())).resolves.toMatchObject({
      ok: true,
      disposition: "queued",
    });
    expect(wake).not.toHaveBeenCalled();

    // A crashing turn can detach guidance without a drop callback; settlement must deliver it.
    activeTurn = false;
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith(PARENT);
    expect(entries).toHaveLength(1);
  });

  it("spends the token on injection, so turn end does not wake an empty mailbox", async () => {
    let activeTurn = true;
    const wake = vi.fn(async () => undefined);
    const { bus, lastGuidance } = makeBus({
      entries,
      wake,
      hasActiveTurn: () => activeTurn,
      queueGuidance: () => "queued",
      acknowledge: async () => {
        entries.pop();
        return 1;
      },
    });

    await expect(bus.deliverToParent(delivery())).resolves.toMatchObject({
      disposition: "queued",
    });
    lastGuidance()?.onInjected?.();
    await settleDetachedWork();
    expect(entries).toHaveLength(0);

    // Consumed guidance must not acquire another turn lease for an empty mailbox.
    activeTurn = false;
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).not.toHaveBeenCalled();
  });

  it("coalesces a completion re-drain and a turn-end trigger into one wake", async () => {
    const wakeResolvers: Array<() => void> = [];
    const wake = vi.fn(() => new Promise<void>((resolve) => {
      wakeResolvers.push(resolve);
    }));
    const { bus } = makeBus({ entries, wake });

    await expect(bus.deliverToParent(delivery("message-1"))).resolves.toMatchObject({
      disposition: "wake-requested",
    });
    expect(wake).toHaveBeenCalledTimes(1);

    // Overlapping deliveries share one token while a wake is in flight.
    await expect(bus.deliverToParent(delivery("message-2"))).resolves.toMatchObject({
      disposition: "mailbox",
    });
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(1);

    wakeResolvers.shift()?.();
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2));

    wakeResolvers.shift()?.();
    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(entries).toHaveLength(2);
  });

  it("fails closed when the loop switched sessions, and keeps the token", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    let activeSession = PARENT;
    let activeTurn = true;
    const wake = vi.fn(async () => undefined);
    const { bus } = makeBus({
      entries,
      wake,
      activeSession: () => activeSession,
      hasActiveTurn: () => activeTurn,
      queueGuidance: () => "queued",
    });

    await expect(bus.deliverToParent(delivery())).resolves.toMatchObject({
      disposition: "queued",
    });

    // Navigation must not wake a session that did not request the message.
    activeSession = "other-session";
    activeTurn = false;
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).not.toHaveBeenCalled();
    expect(capture.events.at(-1)).toMatchObject({ event: "subagent_message_delivery", operation: "wake", outcome: "refused", reasonCode: "session-mismatch", sessionId: PARENT });

    // Inactive sessions hold their token until they become active again.
    activeSession = PARENT;
    bus.notifyTurnSettled(PARENT);
    await settleDetachedWork();
    expect(wake).toHaveBeenCalledTimes(1);
  });
});
