import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPublicHttpResponse } from "../network-guard.js";

describe("fetchPublicHttpResponse streamed body", () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
  });

  it("skips authorization when already cancelled", async () => {
    const caller = new AbortController();
    caller.abort();
    const authorizeTarget = vi.fn(async () => {});
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchPublicHttpResponse("https://example.test", {
      authorizeTarget, fetchImpl, signal: caller.signal,
    })).rejects.toThrow();
    expect(authorizeTarget).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("stops waiting for authorization on cancellation", async () => {
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>();
    const response = fetchPublicHttpResponse("https://example.test", {
      authorizeTarget: async (_url, signal) => {
        caller.abort();
        expect(signal.aborted).toBe(true);
        await new Promise<never>(() => {});
      },
      fetchImpl, signal: caller.signal,
    });
    await expect(response).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cancels a discarded redirect response body", async () => {
    const cancel = vi.fn();
    const moved = new Response(new ReadableStream({ cancel }), {
      status: 302, headers: { location: "/next" },
    });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(moved)
      .mockResolvedValueOnce(new Response("done"));
    const response = await fetchPublicHttpResponse("http://127.0.0.1/start", {
      fetchImpl, allowLoopback: true,
    });
    expect(await response.text()).toBe("done");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("closes the connection when the caller aborts after the headers arrive", async () => {
    let written = 0;
    let closed: (() => void) | undefined;
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
    const local = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => {
        written += 1;
        res.write(`data: ${written}\n\n`);
        if (written === 40) { clearInterval(timer); res.end(); }
      }, 100);
      res.on("close", () => { clearInterval(timer); closed?.(); });
    });
    server = local;
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const { port } = local.address() as AddressInfo;
    const caller = new AbortController();

    const response = await fetchPublicHttpResponse(`http://127.0.0.1:${port}/v1/chat/completions`, {
      fetchImpl: fetch, allowLoopback: true, signal: caller.signal, timeoutMs: 30_000,
    });
    const body = response.body;
    if (!body) throw new Error("expected a streamed body");
    const reader = body.getReader();
    await reader.read();
    caller.abort();

    const outcome = await Promise.race([
      connectionClosed.then(() => "closed" as const),
      new Promise<"open">((resolve) => setTimeout(() => resolve("open"), 1_500)),
    ]);
    expect(outcome).toBe("closed");
    expect(written).toBeLessThan(40);
    await expect(reader.read()).rejects.toThrow();
  });
});
