import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  releaseAsrtSandboxForExit,
  resetAsrtSandbox,
  subscribeAsrtViolations,
  type AsrtViolationRecord,
} from "../asrt-sandbox.js";
import { startEgressDenyMonitor } from "../egress-deny-monitor.js";
import { openEgressRelay, startEgressRelayService } from "../egress-relay/relay.js";

vi.mock("@anthropic-ai/sandbox-runtime", () => {
  throw new Error("Relay-only observation must not load the legacy sandbox runtime");
});

type ViolationTail = readonly AsrtViolationRecord[];
const platformDescriptor: PropertyDescriptor = Object.getOwnPropertyDescriptor(process, "platform") ?? {
  value: process.platform,
  configurable: true,
  enumerable: true,
  writable: false,
};

async function startRelay() {
  startEgressRelayService({ ask: async () => false });
  return openEgressRelay("fixture-violation-subscription");
}

describe.each(["win32", "linux"] as const)("relay violation subscription on %s", (platform) => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
  });

  afterEach(async () => {
    try {
      await resetAsrtSandbox();
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("receives relay denials when subscribed before startup", async () => {
    const listener = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(listener);
    expect(listener).toHaveBeenCalledExactlyOnceWith([]);

    const relay = await startRelay();
    relay.recordRefusal("early.example", 443, "blocked\u0007 by policy");
    expect(listener).toHaveBeenLastCalledWith([
      expect.objectContaining({ line: "deny network-outbound early.example:443 (blocked  by policy)" }),
    ]);
  });

  it("immediately replays the newest 100 records to a late subscriber", async () => {
    const relay = await startRelay();
    for (let port = 1; port <= 102; port++) relay.recordRefusal("tail.example", port, "blocked");

    const listener = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(listener);
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      Array.from({ length: 100 }, (_, index) =>
        expect.objectContaining({ line: `deny network-outbound tail.example:${index + 3} (blocked)` })),
    );
  });

  it("preserves record identity and audits each denial once", async () => {
    const listener = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(listener);
    const auditedHosts: string[] = [];
    await startEgressDenyMonitor({
      subscribe: subscribeAsrtViolations,
      emit: async (row) => {
        if (row.entryKind === "egress-deny") auditedHosts.push(row.deny.host);
      },
      capability: () => ({ kind: "asrt", confidence: "verified" }),
    });
    const relay = await startRelay();
    relay.recordRefusal("first.example", 443, "blocked");
    relay.recordRefusal("second.example", 443, "blocked");

    const firstRecord = listener.mock.calls[1]?.[0][0];
    expect(firstRecord).toBeDefined();
    expect(listener.mock.lastCall?.[0][0]).toBe(firstRecord);
    expect(auditedHosts).toEqual(["first.example", "second.example"]);
  });

  it("removes an unsubscribed listener from delivery and exit teardown", async () => {
    const listener = vi.fn<(tail: ViolationTail) => void>();
    const off = await subscribeAsrtViolations(listener);
    off();
    off();
    const relay = await startRelay();
    relay.recordRefusal("after-off.example", 443, "blocked");
    expect(listener).toHaveBeenCalledExactlyOnceWith([]);

    await releaseAsrtSandboxForExit();
    const fresh = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(fresh);
    expect(fresh.mock.lastCall?.[0]).toHaveLength(1);
  });

  it("detaches old listeners and clears the tail before a retry", async () => {
    const old = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(old);
    const first = await startRelay();
    first.recordRefusal("before-reset.example", 443, "blocked");

    await resetAsrtSandbox();
    const retry = await startRelay();
    retry.recordRefusal("after-reset.example", 443, "blocked");
    expect(old).toHaveBeenCalledTimes(2);

    // With no tracked subscriptions, exit leaves this standalone relay alone.
    await releaseAsrtSandboxForExit();
    const fresh = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(fresh);
    expect(fresh).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ line: "deny network-outbound after-reset.example:443 (blocked)" }),
    ]);
  });

  it("rolls back a failed replay before reset and re-init", async () => {
    const first = await startRelay();
    first.recordRefusal("before-reset.example", 443, "blocked");
    const failed = vi.fn<(tail: ViolationTail) => void>(() => { throw new Error("replay failed"); });
    await expect(subscribeAsrtViolations(failed)).rejects.toThrow("replay failed");
    expect(failed).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ line: "deny network-outbound before-reset.example:443 (blocked)" }),
    ]);
    await resetAsrtSandbox();

    const fresh = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(fresh);
    const retry = await startRelay();
    retry.recordRefusal("after-reset.example", 443, "blocked");
    expect(fresh).toHaveBeenLastCalledWith([
      expect.objectContaining({ line: "deny network-outbound after-reset.example:443 (blocked)" }),
    ]);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("tears down a live subscription on exit before sandbox initialization", async () => {
    const listener = vi.fn<(tail: ViolationTail) => void>();
    await subscribeAsrtViolations(listener);
    await releaseAsrtSandboxForExit();

    const relay = await startRelay();
    relay.recordRefusal("after-exit.example", 443, "blocked");
    expect(listener).toHaveBeenCalledExactlyOnceWith([]);
  });
});
