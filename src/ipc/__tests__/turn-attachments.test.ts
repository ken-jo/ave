import { expect, it } from "vitest";
import type { CoreTurnAttachments } from "../../core-protocol/messages.js";
import { sendWithAttachments, takeAttachments } from "../turn-attachments.js";

const IMAGE = { type: "image", image: "x".repeat(4096), mimeType: "image/png" };
const PAYLOAD = { input: "look", attachments: [IMAGE, { type: "text", text: "note" }] };

it("sends references instead of bytes, and the core gets the same parts back in order", async () => {
  await sendWithAttachments(7, "main", PAYLOAD, async (payload, attachments) => {
    expect(payload).toEqual({ input: "look" });
    expect(JSON.stringify(attachments).length).toBeLessThan(200);
    const taken = takeAttachments("main", payload, attachments) as typeof PAYLOAD;
    expect(taken).toEqual(PAYLOAD);
    // Handed over, not copied.
    expect(taken.attachments[0]).toBe(IMAGE);
    expect(() => takeAttachments("main", payload, attachments)).toThrow("attachment-unavailable");
  });
});

it("refuses a reference from another window or for another chat, and spends it", async () => {
  await sendWithAttachments(7, "main", PAYLOAD, async (payload, attachments) => {
    expect(() => takeAttachments("main", payload, attachments && { ...attachments, senderId: 8 })).toThrow("attachment-unavailable");
    expect(() => takeAttachments("main", payload, attachments)).toThrow("attachment-unavailable");
  });
  await sendWithAttachments(7, "main", PAYLOAD, async (payload, attachments) => {
    expect(() => takeAttachments("side", payload, attachments)).toThrow("attachment-unavailable");
  });
});

it.each(["answers", "fails"])("drops what the core never took when the request %s", async (end) => {
  let refs: CoreTurnAttachments | undefined;
  const request = sendWithAttachments(7, "main", PAYLOAD, async (_payload, attachments) => {
    refs = attachments;
    if (end === "fails") throw new Error("closed");
  });
  await (end === "fails" ? expect(request).rejects.toThrow("closed") : request);
  expect(refs?.refs).toHaveLength(2);
  expect(() => takeAttachments("main", {}, refs)).toThrow("attachment-unavailable");
});

it("sends a payload without attachments as it is", async () => {
  await sendWithAttachments(7, "main", { input: "hi", attachments: [] }, async (payload, attachments) => {
    expect(attachments).toBeUndefined();
    expect(takeAttachments("main", payload, attachments)).toEqual({ input: "hi" });
  });
});
