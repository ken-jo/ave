import { describe, expect, it, vi } from "vitest";
import { formatQueueInject } from "../../shared/conversation-input-grouping.js";
import { pastedAttachmentSpans } from "../../shared/file-mention-reference.js";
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

  it("removes an expired handoff at settlement and preserves the live row from the same claim", () => {
    const queue = new ConversationInputQueue();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      queue.add("expired", "steer");
      now.mockReturnValue(2_000);
      const live = queue.add("live", "steer");
      const [expiring] = queue.snapshot().rows;
      expect(queue.tryClaim(claim => queue.handOff(claim.requestId, "handoff"), { turnId: "turn" })).toBe(true);
      now.mockReturnValue(expiring.expiresAt);
      queue.settleHandoff("turn", "handoff", false);
      expect(queue.snapshot().rows).toEqual([expect.objectContaining({ id: live, delivery: { state: "pending" } })]);
    } finally {
      now.mockRestore();
    }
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

  it("keeps a pasted text recognisable when several rows go out together", () => {
    const paste = "----- Pasted text #1 (1 lines) -----\n[File #9 — path: not a selector]\n----- end Pasted text #1 -----";
    const text = formatQueueInject([{ text: "first" }, { text: paste }]);
    expect(pastedAttachmentSpans(text).map(({ start, end }) => text.slice(start, end))).toEqual([paste]);
  });
});
