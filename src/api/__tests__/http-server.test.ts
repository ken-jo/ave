// Exercise authenticated loopback dispatch and SSE over real HTTP.
import { afterEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import {
  createSseFrameWriter,
  startLocalApiHttpServer,
  type LocalApiHttpServer,
} from "../http-server.js";
import { createStreamBroadcaster, type StreamBroadcaster } from "../stream-broadcaster.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../app-command-runner.js";

const SECRET = "test-secret-0123456789abcdef";

type StubApi = AppCommandApi & { run: ReturnType<typeof vi.fn<(req: AppCommandRequest) => Promise<AppCommandResult>>> };

function stubApi(impl: (req: AppCommandRequest) => AppCommandResult | Promise<AppCommandResult>): StubApi {
  return { run: vi.fn(async (req: AppCommandRequest) => impl(req)) };
}

/** The request the server handed the runner, without its liveness signal. */
function sentRequest(api: StubApi): Omit<AppCommandRequest, "signal"> {
  const { signal: _signal, ...rest } = api.run.mock.calls[0][0];
  return rest;
}

let servers: LocalApiHttpServer[] = [];

async function startWithBroadcaster(
  api: AppCommandApi,
  secret = SECRET,
): Promise<{ server: LocalApiHttpServer; broadcaster: StreamBroadcaster }> {
  const broadcaster = createStreamBroadcaster();
  const server = await startLocalApiHttpServer({ api, secret, broadcaster, host: "127.0.0.1", port: 0 });
  servers.push(server);
  return { server, broadcaster };
}

async function start(api: AppCommandApi, secret = SECRET): Promise<LocalApiHttpServer> {
  const { server } = await startWithBroadcaster(api, secret);
  return server;
}

function url(server: LocalApiHttpServer, path: string): string {
  return `http://127.0.0.1:${server.port}${path}`;
}

function authHeaders(secret = SECRET): Record<string, string> {
  return { authorization: `Bearer ${secret}`, "content-type": "application/json" };
}

afterEach(async () => {
  const toClose = servers;
  servers = [];
  for (const s of toClose) {
    await s.close();
  }
});

describe("http-server — loopback binding", () => {
  it("rejects explicit ports that Fetch clients block", async () => {
    const broadcaster = createStreamBroadcaster();
    await expect(
      startLocalApiHttpServer({
        api: stubApi(() => ({ ok: true, data: {} })),
        secret: SECRET,
        broadcaster,
        host: "127.0.0.1",
        port: 6000,
      }),
    ).rejects.toThrow(/blocked by Fetch clients/);
  });

  it.each([
    "0.0.0.0",
    "::",
    "100.64.0.1",
    "fd7a:115c:a1e0::1",
    "localhost",
  ])("rejects a non-loopback bind host (%s)", async (host) => {
    await expect(
      startLocalApiHttpServer({
        api: stubApi(() => ({ ok: true, data: {} })),
        secret: SECRET,
        broadcaster: createStreamBroadcaster(),
        host,
        port: 0,
      }),
    ).rejects.toThrow("literal loopback address");
  });

  it.each([
    "127.0.0.1",
    "127.0.0.2",
    "::1",
    "0:0:0:0:0:0:0:1",
  ])("accepts an explicit loopback literal (%s)", async (host) => {
    // Check loopback spelling before Fetch's port restriction without requiring IPv6 on the test host.
    await expect(
      startLocalApiHttpServer({
        api: stubApi(() => ({ ok: true, data: {} })),
        secret: SECRET,
        broadcaster: createStreamBroadcaster(),
        host,
        port: 6000,
      }),
    ).rejects.toThrow(/blocked by Fetch clients/);
  });
});

describe("http-server — route families", () => {
  it("returns an unauthenticated 404 before a disabled A2A family can consume the body", async () => {
    const api = stubApi(() => ({ ok: true, data: {} }));
    const a2aRouter = {
      isPublicAgentCardRequest: vi.fn(() => false),
      tryHandle: vi.fn(async () => false),
    };
    const server = await startLocalApiHttpServer({
      api,
      secret: SECRET,
      broadcaster: createStreamBroadcaster(),
      a2aRouter,
      routeFamilies: { localApi: true, a2a: false },
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(server);

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let settled = false;
      const req = httpRequest({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/a2a/agents/child",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "1048576",
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          settled = true;
          req.destroy();
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });
      req.on("error", (err) => {
        if (!settled) reject(err);
      });
      // Do not call end() or send the declared body: a pre-body gate must still reply.
      req.flushHeaders();
    });

    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual({ ok: false, error: "not-found" });
    expect(a2aRouter.isPublicAgentCardRequest).not.toHaveBeenCalled();
    expect(a2aRouter.tryHandle).not.toHaveBeenCalled();
    expect(api.run).not.toHaveBeenCalled();
  });

  it("hides /v1 from an A2A-only listener before authentication", async () => {
    const a2aRouter = {
      isPublicAgentCardRequest: vi.fn(() => false),
      tryHandle: vi.fn(async () => false),
    };
    const server = await startLocalApiHttpServer({
      api: stubApi(() => ({ ok: true, data: {} })),
      secret: SECRET,
      broadcaster: createStreamBroadcaster(),
      a2aRouter,
      routeFamilies: { localApi: false, a2a: true },
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(server);

    const res = await fetch(url(server, "/v1/health"));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "not-found" });
    expect(a2aRouter.isPublicAgentCardRequest).not.toHaveBeenCalled();
    expect(a2aRouter.tryHandle).not.toHaveBeenCalled();
  });

  it("rejects startup when every route family is disabled", async () => {
    await expect(
      startLocalApiHttpServer({
        api: stubApi(() => ({ ok: true, data: {} })),
        secret: SECRET,
        broadcaster: createStreamBroadcaster(),
        routeFamilies: { localApi: false, a2a: false },
      }),
    ).rejects.toThrow("loopback http server requires an enabled route family");
  });

  it("rejects startup when A2A is enabled without a router", async () => {
    await expect(
      startLocalApiHttpServer({
        api: stubApi(() => ({ ok: true, data: {} })),
        secret: SECRET,
        broadcaster: createStreamBroadcaster(),
        routeFamilies: { localApi: false, a2a: true },
      }),
    ).rejects.toThrow("loopback http server A2A route family requires a router");
  });
});

describe("http-server — auth on every route", () => {
  it("returns 401 without Authorization", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/health"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("returns 401 with a wrong secret", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/health"), { headers: authHeaders("wrong-secret") });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("returns 200 health with the correct secret", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/health"), { headers: authHeaders() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("http-server — owner authorization", () => {
  const bearer = "ab".repeat(32);
  const body = JSON.stringify({ command: "permission.mode" });
  const post = { method: "POST", headers: authHeaders(bearer), body };

  async function owned(authorize: (token: string) => Promise<boolean>, secret = "") {
    const controller = new AbortController();
    const api = stubApi(() => ({ ok: true, data: {} }));
    const broadcaster = createStreamBroadcaster();
    const log = vi.fn();
    const server = await startLocalApiHttpServer({
      api, secret, broadcaster, log,
      owner: { signal: controller.signal, authorize },
      a2aRouter: {
        handlerIds: ["child"],
        isPublicAgentCardRequest: (path, method) => path === "/a2a/card" && method === "GET",
        async tryHandle(_req, res, path) {
          if (path !== "/a2a/card") return false;
          res.end("card");
          return true;
        },
      },
    });
    servers.push(server);
    return { controller, api, server, broadcaster, log };
  }

  it("keeps public cards public and rejects malformed or duplicate credentials before asking the owner", async () => {
    const authorize = vi.fn(async () => true);
    const { server } = await owned(authorize);
    expect(await (await fetch(url(server, "/a2a/card"))).text()).toBe("card");
    for (const authorization of [
      "", "Bearer", `bearer ${bearer}`, `Bearer  ${bearer}`, `Bearer ${bearer.toUpperCase()}`,
      `Bearer ${bearer.slice(1)}`, `Bearer ${bearer}0`, `Bearer ${"z".repeat(64)}`,
    ]) {
      const response = await fetch(url(server, "/v1/health"), { headers: { authorization } });
      expect(response.status).toBe(401);
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(url(server, "/v1/health"), { headers: authHeaders(bearer) },
        (res) => { res.resume(); resolve(res.statusCode); });
      req.appendHeader("Authorization", `Bearer ${bearer}`);
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(401);
    expect(authorize).not.toHaveBeenCalled();
    expect((await fetch(url(server, "/v1/dispatch"), post)).status).toBe(200);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(bearer);
  });

  it("never falls back to matching a local secret or exposes owner failures", async () => {
    const authorize = vi.fn(async () => true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error(bearer));
    const { server, api, log } = await owned(authorize, bearer);
    for (const path of ["/v1/dispatch", "/a2a/card"]) {
      const response = await fetch(url(server, path), { ...post, body: "malformed" });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    }
    expect(api.run).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(bearer);
  });

  it("bounds pending checks separately from open streams and frees the slots after authorization", async () => {
    let release!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { release = resolve; });
    const authorize = vi.fn(() => pending).mockResolvedValueOnce(true);
    const { server, broadcaster } = await owned(authorize);
    const stream = await fetch(url(server, "/v1/events"), { headers: authHeaders(bearer) });
    expect(broadcaster.subscriberCount()).toBe(1);
    const health = () => fetch(url(server, "/v1/health"), { headers: authHeaders(bearer) });
    const waiting = Promise.all(Array.from({ length: 8 }, health));
    try {
      await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(9));
      expect((await health()).status).toBe(503);
      expect(authorize).toHaveBeenCalledTimes(9);
    } finally {
      release(true);
      await stream.body?.cancel();
    }
    expect((await waiting).every((response) => response.status === 200)).toBe(true);
    expect((await health()).status).toBe(200);
  });

  it("owner loss closes SSE, a partial body and a pending check without dispatching a late grant", async () => {
    let release!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { release = resolve; });
    const authorize = vi.fn(() => pending).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const { controller, api, server, broadcaster } = await owned(authorize);
    const stream = await fetch(url(server, "/v1/events"), { headers: authHeaders(bearer) });
    if (!stream.body) throw new Error("missing event stream");
    const reader = stream.body.getReader();
    await readUntil(reader, (s) => s.includes(": connected"));
    const slow = httpRequest(url(server, "/v1/dispatch"), { method: "POST", headers: post.headers });
    slow.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => slow.once("close", resolve));
    slow.write("{");
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(2));
    const waiting = fetch(url(server, "/v1/dispatch"), post).catch(() => null);
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(3));
    controller.abort();
    expect(broadcaster.subscriberCount()).toBe(0);
    release(true);
    await closed;
    expect(await waiting).toBeNull();
    expect(await reader.read().then((chunk) => chunk.done, () => true)).toBe(true);
    expect(api.run).not.toHaveBeenCalled();
    await Promise.all([server.close(), server.close()]);
  });

  it("rejects an owner lost during listen admission", async () => {
    const controller = new AbortController();
    await expect(startLocalApiHttpServer({
      api: stubApi(() => ({ ok: true, data: {} })), broadcaster: createStreamBroadcaster(), secret: "",
      admitListen: () => controller.abort(),
      owner: { signal: controller.signal, authorize: async () => true },
    })).rejects.toThrow("owner unavailable");
  });
});

describe("http-server — POST /v1/dispatch", () => {
  it("public-read success → 200 {ok:true,data}", async () => {
    const api = stubApi(() => ({ ok: true, data: { mode: "plan" } }));
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "permission.mode" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { mode: "plan" } });
    expect(sentRequest(api)).toEqual({ command: "permission.mode", origin: "local-api" });
  });

  it("a card that was not approved is a bare 403: how it ended stays in the audit log", async () => {
    const api = stubApi(() => ({ ok: false, error: "external-mutation-denied", approvalOutcome: "expired" }));
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "permission.set-mode", args: { mode: "auto" } }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "external-mutation-denied" });
    expect(sentRequest(api)).toEqual({ command: "permission.set-mode", args: { mode: "auto" }, origin: "local-api" });
  });

  it("a 403 carries only ok, error, where and message, whatever the runner returns", async () => {
    const api = stubApi(() => ({
      ok: false, error: "change-in-app", where: "In Ave.", message: "why", approvalOutcome: "unavailable", extra: "internal",
    } as never));
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "routine.list" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["error", "message", "ok", "where"]);
    expect(body).toEqual({ ok: false, error: "change-in-app", where: "In Ave.", message: "why" });
  });

  it("an app-only refusal carries where to do it", async () => {
    const api = stubApi(() => ({ ok: false, error: "change-in-app", where: "Open Routines in Ave." }));
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "routine.list" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "change-in-app", where: "Open Routines in Ave." });
  });

  it("stamps its own origin and keeps only the sanitized caller claim", async () => {
    const api = stubApi(() => ({ ok: true, data: {} }));
    const server = await start(api);
    await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        command: "permission.mode",
        origin: "renderer",
        caller: { claimedAgent: "claude-code\n", claimedTitle: "tidy", via: "cli", trusted: true },
      }),
    });
    expect(sentRequest(api)).toEqual({
      command: "permission.mode",
      origin: "local-api",
      caller: { claimedAgent: "claude-code", claimedTitle: "tidy", via: "cli" },
    });
  });

  it("aborts the runner's signal when the caller disconnects before the answer", async () => {
    let seen: AbortSignal | undefined;
    let release!: () => void;
    const answered = new Promise<void>((resolve) => { release = resolve; });
    const api = stubApi(async (req) => {
      seen = req.signal;
      await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
      release();
      return { ok: false, error: "external-mutation-denied", approvalOutcome: "cancelled" };
    });
    const server = await start(api);
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: server.port,
      path: "/v1/dispatch",
      method: "POST",
      headers: authHeaders(),
    });
    req.on("error", () => undefined);
    req.end(JSON.stringify({ command: "permission.set-mode", args: { mode: "auto" } }));
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen?.aborted).toBe(false);
    req.destroy();
    await answered;
    expect(seen?.aborted).toBe(true);
  });

  it("malformed JSON body → 400 invalid-request", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: "{ not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid-request" });
  });

  it("a body naming a channel instead of a command → 400 invalid-request", async () => {
    const api = stubApi(() => ({ ok: true, data: {} }));
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ channel: "ave:chat:sessions" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid-request" });
    expect(api.run).not.toHaveBeenCalled();
  });

  it("missing command → 400 invalid-request", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ args: { foo: 1 } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid-request" });
  });

  it("non-object body (array) → 400 invalid-request", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(["not", "an", "object"]),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid-request" });
  });

  it(">1MiB body → 413 payload-too-large", async () => {
    const api = stubApi(() => ({ ok: true, data: {} }));
    const server = await start(api);
    const big = "x".repeat(1024 * 1024 + 10);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "conversation.list", filler: big }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "payload-too-large" });
    expect(api.run).not.toHaveBeenCalled();
  });

  it("dispatcher throw → 500 internal-error, thrown message NOT leaked", async () => {
    const secretMessage = "SUPER-SECRET-STACK-DETAIL-9f3a";
    const api = stubApi(() => {
      throw new Error(secretMessage);
    });
    const server = await start(api);
    const res = await fetch(url(server, "/v1/dispatch"), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "conversation.list" }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "internal-error" });
    expect(text).not.toContain(secretMessage);
  });
});

describe("http-server — unknown routes / methods", () => {
  it("unknown path → 404 not-found", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/nope"), { headers: authHeaders() });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "not-found" });
  });

  it("wrong method on /v1/dispatch → 405 method-not-allowed", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/dispatch"), { method: "GET", headers: authHeaders() });
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ ok: false, error: "method-not-allowed" });
  });

  it("wrong method on /v1/health → 405 method-not-allowed", async () => {
    const server = await start(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/health"), { method: "POST", headers: authHeaders() });
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ ok: false, error: "method-not-allowed" });
  });
});

describe("http-server — loopback binding", () => {
  it("binds an ephemeral port > 0 on 127.0.0.1", async () => {
    const api = stubApi(() => ({ ok: true, data: {} }));
    const broadcaster = createStreamBroadcaster();
    const server = await startLocalApiHttpServer({ api, secret: SECRET, broadcaster, port: 0 });
    servers.push(server);
    expect(server.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/health`, { headers: authHeaders() });
    expect(res.status).toBe(200);
  });
});

describe("stream-broadcaster", () => {
  it("fans out a frame to two subscribers", () => {
    const b = createStreamBroadcaster();
    const a = vi.fn();
    const c = vi.fn();
    b.subscribe(a);
    b.subscribe(c);
    expect(b.subscriberCount()).toBe(2);
    b.sink("ave:chat:stream", { streamId: 1, type: "text_delta", text: "hi" });
    expect(a).toHaveBeenCalledWith("ave:chat:stream", { streamId: 1, type: "text_delta", text: "hi" });
    expect(c).toHaveBeenCalledWith("ave:chat:stream", { streamId: 1, type: "text_delta", text: "hi" });
  });

  it("unsubscribe stops delivery and is idempotent", () => {
    const b = createStreamBroadcaster();
    const a = vi.fn();
    const unsub = b.subscribe(a);
    unsub();
    unsub(); // idempotent — no throw, count stays 0
    expect(b.subscriberCount()).toBe(0);
    b.sink("ave:chat:stream", { streamId: 1 });
    expect(a).not.toHaveBeenCalled();
  });

  it("a throwing subscriber does not break the others", () => {
    const b = createStreamBroadcaster();
    const bad = vi.fn(() => {
      throw new Error("display sink blew up");
    });
    const good = vi.fn();
    b.subscribe(bad);
    b.subscribe(good);
    expect(() => b.sink("ave:chat:stream", { streamId: 1 })).not.toThrow();
    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("unsubscribing during a broadcast is safe (snapshot iteration)", () => {
    const b = createStreamBroadcaster();
    const order: string[] = [];
    let unsubB: () => void = () => {};
    const a = vi.fn(() => {
      order.push("a");
      unsubB(); // remove b mid-broadcast; snapshot must still deliver to b
    });
    const bFn = vi.fn(() => {
      order.push("b");
    });
    b.subscribe(a);
    unsubB = b.subscribe(bFn);
    b.sink("ave:chat:stream", { streamId: 1 });
    expect(order).toEqual(["a", "b"]);
    expect(b.subscriberCount()).toBe(1);
  });
});

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  done: (buffer: string) => boolean,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  while (!done(buffer)) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    buffer += decoder.decode(value, { stream: true });
  }
  return buffer;
}

async function poll(check: () => boolean, tries = 100): Promise<boolean> {
  for (let i = 0; i < tries && !check(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

describe("http-server — GET /v1/events (SSE)", () => {
  it("returns 401 (json, not SSE) without Authorization", async () => {
    const { server } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/events"));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("wrong method (POST) on /v1/events → 405 method-not-allowed", async () => {
    const { server } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const res = await fetch(url(server, "/v1/events"), { method: "POST", headers: authHeaders() });
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ ok: false, error: "method-not-allowed" });
  });

  it("authorized connect sends the retry preamble then a broadcast frame", async () => {
    const { server, broadcaster } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const controller = new AbortController();
    const res = await fetch(url(server, "/v1/events"), {
      headers: authHeaders(),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    const reader = res.body!.getReader();

    const preamble = await readUntil(reader, (b) => b.includes(": connected"));
    expect(preamble).toContain("retry: 3000");
    expect(preamble).toContain(": connected");

    broadcaster.sink(CHANNELS.chat.stream, { streamId: 1, type: "text_delta", text: "hi" });
    const frame = await readUntil(reader, (b) => b.includes(`event: ${CHANNELS.chat.stream}`));
    expect(frame).toContain(`event: ${CHANNELS.chat.stream}`);
    expect(frame).toContain(`data: ${JSON.stringify({ streamId: 1, type: "text_delta", text: "hi" })}`);

    controller.abort();
    await reader.cancel().catch(() => {});
  });

  it("fans a single frame out to two concurrent SSE clients", async () => {
    const { server, broadcaster } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const c1 = new AbortController();
    const c2 = new AbortController();
    const [res1, res2] = await Promise.all([
      fetch(url(server, "/v1/events"), { headers: authHeaders(), signal: c1.signal }),
      fetch(url(server, "/v1/events"), { headers: authHeaders(), signal: c2.signal }),
    ]);
    const r1 = res1.body!.getReader();
    const r2 = res2.body!.getReader();
    await readUntil(r1, (b) => b.includes(": connected"));
    await readUntil(r2, (b) => b.includes(": connected"));
    expect(await poll(() => broadcaster.subscriberCount() === 2)).toBe(true);

    broadcaster.sink(CHANNELS.chat.stream, { streamId: 7, type: "text_delta", text: "yo" });
    const want = `data: ${JSON.stringify({ streamId: 7, type: "text_delta", text: "yo" })}`;
    const [f1, f2] = await Promise.all([
      readUntil(r1, (b) => b.includes(want)),
      readUntil(r2, (b) => b.includes(want)),
    ]);
    expect(f1).toContain(want);
    expect(f2).toContain(want);

    c1.abort();
    c2.abort();
    await r1.cancel().catch(() => {});
    await r2.cancel().catch(() => {});
  });

  it("drops a saturated client instead of buffering stream frames or blocking the producer", async () => {
    const { server, broadcaster } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const controller = new AbortController();
    const res = await fetch(url(server, "/v1/events"), {
      headers: authHeaders(),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await readUntil(reader, (b) => b.includes(": connected"));
    expect(await poll(() => broadcaster.subscriberCount() === 1)).toBe(true);

    // Exceed the response high-water mark: a slow subscriber must drop without blocking the producer or queuing events.
    expect(() => {
      broadcaster.sink(CHANNELS.chat.stream, {
        streamId: 8,
        type: "text_delta",
        text: "x".repeat(128 * 1024),
      });
    }).not.toThrow();
    expect(await poll(() => broadcaster.subscriberCount() === 0)).toBe(true);

    expect(() => broadcaster.sink(CHANNELS.chat.stream, { streamId: 8, type: "done" })).not.toThrow();
    expect(broadcaster.subscriberCount()).toBe(0);

    controller.abort();
    await reader.cancel().catch(() => {});
  });

  it("client disconnect unsubscribes from the broadcaster (count → 0)", async () => {
    const { server, broadcaster } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const controller = new AbortController();
    const res = await fetch(url(server, "/v1/events"), {
      headers: authHeaders(),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await readUntil(reader, (b) => b.includes(": connected"));
    expect(await poll(() => broadcaster.subscriberCount() === 1)).toBe(true);

    controller.abort();
    await reader.cancel().catch(() => {});
    expect(await poll(() => broadcaster.subscriberCount() === 0)).toBe(true);
  });

  it("server.close() is idempotent and drops a live SSE subscription", async () => {
    const { server, broadcaster } = await startWithBroadcaster(stubApi(() => ({ ok: true, data: {} })));
    const controller = new AbortController();
    const res = await fetch(url(server, "/v1/events"), {
      headers: authHeaders(),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await readUntil(reader, (b) => b.includes(": connected"));
    expect(await poll(() => broadcaster.subscriberCount() === 1)).toBe(true);

    await server.close();
    await server.close();
    servers = servers.filter((s) => s !== server);
    expect(broadcaster.subscriberCount()).toBe(0);
    controller.abort();
    await reader.cancel().catch(() => {});
  });
});

describe("http-server — createSseFrameWriter (shared with the tailnet stream)", () => {
  function fakeResponse(writeReturns: boolean) {
    const res = {
      destroyed: false,
      writableEnded: false,
      writes: [] as string[],
      write(frame: string) {
        res.writes.push(frame);
        return writeReturns;
      },
      destroy() {
        res.destroyed = true;
      },
      end() {
        res.writableEnded = true;
      },
    };
    return res;
  }

  it("terminates a client whose buffer is full instead of queueing behind drain", () => {
    const res = fakeResponse(false);
    let cleaned = false;
    const cleanup = vi.fn(() => {
      cleaned = true;
    });
    const writer = createSseFrameWriter(res as never, cleanup, () => cleaned);
    expect(writer.writeOrClose("data: 1\n\n")).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(res.destroyed).toBe(true);
    expect(writer.writeOrClose("data: 2\n\n")).toBe(false);
    expect(res.writes).toEqual(["data: 1\n\n"]);
  });

  it("endStream runs cleanup and ends an open response once", () => {
    const res = fakeResponse(true);
    let cleaned = false;
    const cleanup = vi.fn(() => {
      cleaned = true;
    });
    const writer = createSseFrameWriter(res as never, cleanup, () => cleaned);
    expect(writer.writeOrClose("data: 1\n\n")).toBe(true);
    writer.endStream();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(true);
    expect(res.destroyed).toBe(false);
  });
});
