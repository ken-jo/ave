import { describe, expect, it } from "vitest";
import { SubscriptionEventQueue } from "../subscription-event-queue.js";

const delta = (text: string) => ({ type: "text_delta" as const, text });

describe("SubscriptionEventQueue", () => {
  it("preserves order across partial drains, refills, and a direct handoff", async () => {
    const queue = new SubscriptionEventQueue(() => new Error("overflow"));
    const reader = queue[Symbol.asyncIterator]();
    for (let i = 0; i < 4096; i++) queue.push(delta(String(i)));
    const received: string[] = [];
    for (let i = 0; i < 6144; i++) {
      if (i === 2200) {
        for (let j = 4096; j < 6144; j++) queue.push(delta(String(j)));
      }
      const next = await reader.next();
      if (next.done || next.value.type !== "text_delta") throw new Error("missing delta");
      received.push(next.value.text);
    }
    expect(received).toEqual(Array.from({ length: 6144 }, (_, i) => String(i)));
    const waiting = reader.next();
    queue.push(delta("direct"));
    await expect(waiting).resolves.toEqual({ value: delta("direct"), done: false });
    queue.push(delta("last"));
    queue.finish();
    await expect(reader.next()).resolves.toEqual({ value: delta("last"), done: false });
    await expect(reader.next()).resolves.toMatchObject({ done: true });
  });

  it("charges only unread UTF-8 bytes and discards the backlog on overflow", async () => {
    const overflow = new Error("overflow");
    const queue = new SubscriptionEventQueue(() => overflow);
    const reader = queue[Symbol.asyncIterator]();
    const event = delta("가".repeat(1024));
    const size = Buffer.byteLength(JSON.stringify(event));
    const capacity = Math.floor((8 * 1024 * 1024) / size);
    for (let i = 0; i < capacity; i++) queue.push(event);
    await reader.next();
    expect(queue.push(event)).toBe(true);
    expect(queue.push(event)).toBe(false);
    await expect(reader.next()).rejects.toBe(overflow);
  });

  it("withdraws a queued call even if the failure arrives after finish", async () => {
    const queue = new SubscriptionEventQueue(() => new Error("overflow"));
    const reader = queue[Symbol.asyncIterator]();
    queue.push(delta("before"));
    queue.push({ type: "tool_call", id: "call", name: "read", input: {} });
    await reader.next();
    queue.finish();
    const reason = new Error("late refusal");
    queue.fail(reason);
    await expect(reader.next()).rejects.toBe(reason);
  });
});
