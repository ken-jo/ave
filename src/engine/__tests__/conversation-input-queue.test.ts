import { describe, expect, it, vi } from "vitest";
import { formatQueueInject } from "../../shared/conversation-input-grouping.js";
import { CONVERSATION_INPUT_MAX_CHARS } from "../../shared/conversation-input-limits.js";
import { pastedAttachmentSpans } from "../../shared/file-mention-reference.js";
import { formatAppMessageEnvelope } from "../../shared/mcp-app-message-source.js";
import { createConversationInputSteerer } from "../../ipc/handlers/conversation-input.js";
import type { ConversationLoop } from "../conversation-loop.js";
import { type ConversationInputClaim, ConversationInputQueue } from "../conversation-input-queue.js";

it("bounds the text of all rows together, for a new row and for an edit", () => {
  const queue = new ConversationInputQueue();
  const largest = "x".repeat(CONVERSATION_INPUT_MAX_CHARS);
  for (let row = 0; row < 3; row += 1) queue.add(largest, "queue");
  const short = queue.add("short", "queue");
  if (!short) throw new Error("Row was not added");
  expect(queue.add(largest, "queue")).toBeUndefined();
  expect(queue.edit(short, largest)).toBeUndefined();
  expect(queue.edit(short, `${largest.slice(1)}y`)).toBeUndefined();
  expect(queue.add("one more", "queue")).toBeUndefined();
  queue.edit(short, "short");
  const last = queue.add("one more", "queue");
  if (!last) throw new Error("Row was not added");
  expect(queue.edit(last, largest)).toBe("queue-full");
  expect(queue.snapshot().rows.at(-1)?.text).toBe("one more");
});

describe("steering a running turn", () => {
  const long = "x".repeat(8_001);

  function runningTurn(refusal?: string) {
    const queue = new ConversationInputQueue();
    const accepted: string[] = [];
    const inject: (() => void)[] = [];
    const active = Promise.resolve();
    const queueGuidanceWithDisposition: ConversationLoop["queueGuidanceWithDisposition"] = (text, options) => {
      if (text.length > 8_000) return "too-long";
      if (refusal !== undefined) return refusal as "queue-full";
      accepted.push(text);
      inject.push(() => options.onInjected?.());
      return "queued";
    };
    const loop = { hasActiveTurn: () => true, getSessionId: () => "session", queueGuidanceWithDisposition };
    const steerer = createConversationInputSteerer(loop as unknown as ConversationLoop, () => active, input => input, () => steerer(queue));
    const steer = () => steerer(queue);
    const add = (text: string) => {
      const id = queue.add(text, "steer");
      if (id === undefined) throw new Error("Row was not added");
      steer();
      return id;
    };
    const refusals = () => queue.snapshot().rows.map(row => row.delivery.state === "pending" ? row.delivery.steerRefusal : row.delivery.state);
    return { queue, accepted, inject, steer, add, refusals };
  }

  it("keeps the app's name on the shown text when several of its drafts go out together", () => {
    const queue = new ConversationInputQueue();
    const shown: (string | undefined)[] = [];
    const active = Promise.resolve();
    const queueGuidanceWithDisposition: ConversationLoop["queueGuidanceWithDisposition"] = (_text, options) => {
      shown.push(options.displayText);
      return "queued";
    };
    const loop = { hasActiveTurn: () => true, getSessionId: () => "session", queueGuidanceWithDisposition };
    queue.add("First draft", "steer", "app:invoices");
    queue.add("Second draft", "steer", "app:invoices");
    createConversationInputSteerer(loop as unknown as ConversationLoop, () => active, input => input, () => undefined)(queue);
    expect(shown).toEqual([formatAppMessageEnvelope("First draft\n\nSecond draft", "app:invoices")]);
  });

  it("lets a short steer pass one that is too long, and tries that one again after an edit", () => {
    const { queue, accepted, inject, steer, add, refusals } = runningTurn();
    const refused = add(long);
    expect(refusals()).toEqual(["too-long"]);
    add("stop, do not touch config");
    expect(accepted).toEqual(["stop, do not touch config"]);
    expect(refusals()).toEqual(["too-long", "handed-off"]);
    inject[0]();
    expect(queue.snapshot().rows.map(row => row.id)).toEqual([refused]);
    expect(refusals()).toEqual(["too-long"]);

    expect(queue.edit(refused, "shorter")).toBeUndefined();
    steer();
    expect(accepted.at(-1)).toBe("shorter");
  });

  it("sends waiting steers one by one when only their joined text is too long", () => {
    const { queue, accepted, inject, steer } = runningTurn();
    const texts = ["a".repeat(5_000), long, "b".repeat(5_000)];
    for (const text of texts) queue.add(text, "steer");
    steer();
    expect(accepted).toEqual([texts[0]]);
    inject[0]();
    expect(accepted).toEqual([texts[0], texts[2]]);
    inject[1]();
    expect(queue.snapshot().rows.map(row => row.text)).toEqual([long]);
  });

  it("holds later steers for the turn after any other refusal", () => {
    const { accepted, add, refusals } = runningTurn("queue-full");
    add("first");
    add("second");
    expect(accepted).toEqual([]);
    expect(refusals()).toEqual(["queue-full", undefined]);
  });
});

describe("what a waiting row knows about who typed it", () => {
  const typedRows = (queue: ConversationInputQueue) => queue.snapshot().rows.map(row => row.typed ?? false);

  it("keeps the mark through an edit only when both the row and the edit were typed", () => {
    const queue = new ConversationInputQueue();
    const typed = queue.add("mine", "queue", undefined, false, true) ?? "";
    const chosen = queue.add("a suggestion", "queue") ?? "";
    expect(typedRows(queue)).toEqual([true, false]);
    queue.edit(typed, "mine, longer", true);
    queue.edit(chosen, "a suggestion, longer", true);
    expect(typedRows(queue)).toEqual([true, false]);
    queue.edit(typed, "put there by something else");
    expect(typedRows(queue)).toEqual([false, false]);
  });

  it("never marks an app's text", () => {
    const queue = new ConversationInputQueue();
    queue.add("draft", "queue", "mcp:notes", false, true);
    expect(typedRows(queue).includes(true)).toBe(false);
  });
});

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
      queue.add("expired", "steer", "app:demo");
      now.mockReturnValue(2_000);
      const live = queue.add("live", "steer");
      const [expiring] = queue.snapshot().rows;
      expect(queue.tryClaim(claim => queue.handOff(claim.requestId, "handoff"), { turnId: "turn" })).toBe(true);
      now.mockReturnValue(expiring.expiresAt ?? 0);
      queue.settleHandoff("turn", "handoff", false);
      expect(queue.snapshot().rows).toEqual([expect.objectContaining({ id: live, delivery: { state: "pending" } })]);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps a message the user typed however long the turn runs", () => {
    const queue = new ConversationInputQueue();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const steer = queue.add("typed steer", "steer");
      const later = queue.add("typed later", "queue");
      queue.add("from an app", "queue", "app:demo");
      now.mockReturnValue(1_000 + 24 * 60 * 60 * 1000);
      expect(queue.isFull("next")).toBe(false);
      expect(queue.snapshot().rows.map(row => row.id)).toEqual([steer, later]);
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
