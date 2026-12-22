import { describe, expect, it, vi } from "vitest";
import { createLoopbackCalls, loopbackRequest } from "../loopback-method.js";
import { LoopbackTransport } from "../loopback-transport.js";

describe("private loopback calls", () => {
  it("dispatches main requests and rejects a method in the wrong direction", async () => {
    const ping = loopbackRequest("main", "core/ping", () => null);
    await expect(ping({ deadlineMs: 1000 })).resolves.toBeNull();
    const wrong = loopbackRequest("main", "secret/available" as "core/ping", () => null);
    await expect(wrong({ deadlineMs: 1000 })).rejects.toThrow();
  });

  it("keeps the final check within the caller's safe-integer deadline", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(2.25);
    try {
      const clear = loopbackRequest("core", "ui/partition.clear", async (_params, _signal, check) => {
        await check();
        return null;
      });
      await expect(clear({ deadlineMs: Number.MAX_SAFE_INTEGER, partition: "fixture" }, undefined, () => {})).resolves.toBeNull();
    } finally { clock.mockRestore(); }
  });

  it("does not start cancelled or expired calls", async () => {
    const receive = vi.fn(() => null);
    const controller = new AbortController();
    const ping = loopbackRequest("core", "core/ping", receive);
    const cancelled = ping({ deadlineMs: 1000 }, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    await expect(ping({ deadlineMs: 0 })).rejects.toMatchObject({ code: "timeout" });
    expect(receive).not.toHaveBeenCalled();
  });

  it("lets the receiver settle a call stopped before, during or after its delivery", async () => {
    const receive = vi.fn(async (_params: unknown, signal: AbortSignal) => {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { seconds: 7 };
    });
    const read = loopbackRequest("core", "power/idleTime", receive, { settleAfterCancel: true });
    const params = { deadlineMs: 1000 };
    await expect(read(params, AbortSignal.abort())).resolves.toEqual({ seconds: 7 });
    const during = new AbortController();
    const delivered = read(params, during.signal);
    during.abort();
    await expect(delivered).resolves.toEqual({ seconds: 7 });
    const after = new AbortController();
    const running = read(params, after.signal);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(3));
    after.abort();
    await expect(running).resolves.toEqual({ seconds: 7 });
  });

  it("does not dispatch a duplicate frame and assigns different ids to separate calls", async () => {
    const send = LoopbackTransport.prototype.send;
    const ids: number[] = [];
    const duplicate = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, text) {
      send.call(this, text);
      const frame = JSON.parse(text);
      if (frame.method !== "core/ping") return;
      ids.push(frame.id);
      send.call(this, text);
    });
    try {
      const receive = vi.fn(() => null);
      const ping = loopbackRequest("core", "core/ping", receive);
      await Promise.allSettled([ping({ deadlineMs: 1000 }), ping({ deadlineMs: 1000 })]);
      expect(receive).toHaveBeenCalledTimes(2);
      expect(new Set(ids).size).toBe(2);
    } finally {
      duplicate.mockRestore();
    }
  });

  it.each(["main", "core"] as const)("aborts both directions when %s disconnects", async (side) => {
    const calls = createLoopbackCalls();
    const observed: AbortSignal[] = [];
    const receive = (_params: unknown, signal: AbortSignal): Promise<null> => {
      observed.push(signal);
      return new Promise(() => {});
    };
    const pending = Promise.allSettled([
      calls.request("main", "core/ping", receive)({ deadlineMs: 1000 }),
      calls.request("core", "core/ping", receive)({ deadlineMs: 1000 }),
    ]);
    await Promise.resolve();
    calls.close(side);
    for (const result of await pending) expect(result).toMatchObject({ status: "rejected", reason: { code: "peer-lost" } });
    expect(observed.map(signal => signal.aborted)).toEqual([true, true]);
  });
});
