import { describe, expect, it } from "vitest";
import { type ConversationInputClaim, ConversationInputQueue } from "../conversation-input-queue.js";

describe("conversation input queue claims", () => {
  it("preserves FIFO and distinguishes identical rows by ID", () => {
    const queue = new ConversationInputQueue();
    const first = queue.add("same", "queue");
    const second = queue.add("same", "queue");
    expect(first).toBeDefined();
    expect(second).not.toBe(first);
    let claim: ConversationInputClaim | undefined;
    expect(queue.tryClaim(value => {
      claim = value;
      expect(value.rows.map(row => row.id)).toEqual([first]);
      expect(queue.tryClaim(() => true)).toBe(false);
      return true;
    })).toBe(true);
    if (!claim) throw new Error("Missing first claim");
    const oldRequestId = claim.requestId;
    expect(queue.admit(oldRequestId)).toBe(true);
    expect(queue.snapshot().rows.map(row => row.id)).toEqual([second]);
    expect(queue.tryClaim(value => {
      expect(value.rows.map(row => row.id)).toEqual([second]);
      expect(queue.admit(oldRequestId)).toBe(false);
      expect(queue.admit(value.requestId)).toBe(true);
      return true;
    })).toBe(true);
    expect(queue.snapshot().rows).toEqual([]);
  });

  it("claims late steering ahead of queued rows and ignores a stale disposition", () => {
    const queue = new ConversationInputQueue();
    const fifo = queue.add("later", "queue");
    const steering = queue.add("steer", "steer");
    expect(queue.tryClaim(claim => {
      expect(claim.rows.map(row => row.id)).toEqual([steering]);
      expect(queue.handOff(claim.requestId, "first")).toBe(true);
      return true;
    }, { turnId: "current" })).toBe(true);

    queue.settleHandoff("current", "first", false);
    expect(queue.tryClaim(() => true, { turnId: "current" })).toBe(false);
    expect(queue.tryClaim(claim => {
      expect(queue.handOff(claim.requestId, "second")).toBe(true);
      return true;
    }, { turnId: "next" })).toBe(true);
    queue.settleHandoff("current", "first", true);
    expect(queue.snapshot().rows.map(row => row.id)).toEqual([fifo, steering]);
    queue.settleHandoff("next", "second", true);
    expect(queue.snapshot().rows.map(row => row.id)).toEqual([fifo]);
  });

  it("keeps rows through refused acquisition and retires a replaced generation", () => {
    const queue = new ConversationInputQueue();
    const first = queue.add("first", "queue");
    const second = queue.add("second", "queue");
    expect(queue.tryClaim(() => false)).toBe(false);
    expect(queue.snapshot().rows.map(row => [row.id, row.delivery.state])).toEqual([
      [first, "pending"], [second, "pending"],
    ]);
    queue.pause();
    expect(queue.tryClaim(() => true)).toBe(false);
    queue.resume();
    expect(queue.tryClaim(() => true)).toBe(true);
    queue.retire();
    expect(queue.snapshot()).toMatchObject({ retired: true, rows: [] });
    expect(queue.add("late", "queue")).toBeUndefined();
    expect(queue.tryClaim(() => true)).toBe(false);
    expect(new ConversationInputQueue().generation).not.toBe(queue.generation);
  });
});
