import { describe, expect, it, vi } from "vitest";
import { BrowserCodeCaptures } from "../browser-code-captures.js";

const metadata = (result: { isError: boolean }) => !result.isError;

describe("per-execution screenshot queue", () => {
  it("holds one image at a time and drops it before the next capture starts", async () => {
    const captures = new BrowserCodeCaptures();
    const { signal } = new AbortController();
    const order: number[] = [];
    const results = await Promise.all([1, 2, 3, 4, 5].map(index => captures.run(signal, async () => {
      expect(captures.image).toBeUndefined();
      order.push(index);
      return { isError: false, image: { mimeType: "image/png", data: String(index) } };
    }, result => {
      expect(captures.image).toBe(result.image);
      return result.image.data.length;
    })));
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(results).toEqual([1, 1, 1, 1, 1]);
    expect(captures.image?.data).toBe("5");
  });

  it("recovers after failed captures without returning a stale image", async () => {
    const captures = new BrowserCodeCaptures();
    const { signal } = new AbortController();
    const capture = async () => ({ isError: false, image: { mimeType: "image/png", data: "new" } });
    await captures.run(signal, capture, metadata);
    await expect(captures.run(signal, async () => { throw new Error("capture failed"); }, metadata)).rejects.toThrow("capture failed");
    expect(captures.image).toBeUndefined();
    expect(await captures.run(signal, async () => ({ isError: true }), metadata)).toBe(false);
    expect(await captures.run(signal, capture, metadata)).toBe(true);
    expect(captures.image?.data).toBe("new");
  });

  it.each(["cancel", "refuse"])("discards queued work on %s", async cause => {
    const captures = new BrowserCodeCaptures();
    const control = new AbortController();
    const waiting = vi.fn(async () => ({ isError: false }));
    const first = captures.run(control.signal, async () => {
      if (cause === "cancel") control.abort();
      return { isError: true, hostRefused: true as const };
    }, metadata);
    const next = captures.run(control.signal, waiting, metadata);
    const results = await Promise.allSettled([first, next]);
    expect(results[1]?.status).toBe("rejected");
    expect(waiting).not.toHaveBeenCalled();
    expect(captures.image).toBeUndefined();
  });
});
