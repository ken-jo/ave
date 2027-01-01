import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reserveTailnetListenerPort, TAILNET_LOOPBACK_DESTINATION } from "../../shared/tailnet-listener-port.js";
import * as osSandbox from "../os-sandbox.js";
import * as relayService from "../egress-relay/relay.js";
import { openMxcEgressLease } from "../egress-host-listener.js";
import { openEgressInvocation } from "../egress-invocations.js";
import { createContainedShellLifecycle } from "../../tools/contained-shell-lifecycle.js";
import { openShellEgressAdmission } from "../../tools/shell-egress-admission.js";

import {
  _setListenerQuarantineForTest,
  canonicalDestinationHost,
  InvocationProxySocketLimitError,
  MAX_RETAINABLE_PROXY_SOCKETS,
  openInvocationProxyListener,
  refusedInvocationProxyDestination,
  type InvocationProxyListener,
} from "../egress-invocation-listener.js";

// A fake upstream proxy that records the Proxy-Authorization of every request.
async function startRecordingUpstream(): Promise<{
  port: number;
  seen: Array<{ kind: string; target: string; auth: string | undefined }>;
  close(): Promise<void>;
}> {
  const seen: Array<{ kind: string; target: string; auth: string | undefined }> = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    seen.push({ kind: "http", target: req.url ?? "", auth: req.headers["proxy-authorization"] });
    res.end(`upstream saw ${req.url}`);
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.on("connect", (req, socket: net.Socket) => {
    seen.push({ kind: "connect", target: req.url ?? "", auth: req.headers["proxy-authorization"] });
    if (req.url?.startsWith("denied.example")) {
      // The text comes in a packet of its own.
      socket.write("HTTP/1.1 403 Forbidden\r\ncontent-length: 12\r\nconnection: close\r\n\r\n");
      setTimeout(() => socket.end("denied there"), 50);
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.on("data", (d: Buffer) => socket.write(Buffer.concat([Buffer.from("echo:"), d])));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    seen,
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(payload));
    let out = "";
    socket.on("data", (d) => { out += d.toString("latin1"); });
    socket.on("end", () => resolve(out));
    socket.on("close", () => resolve(out));
    socket.on("error", reject);
    setTimeout(() => socket.destroy(), 1500);
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

it.each([
  { bindFact: "paired binds", ipv6Available: true, capacity: MAX_RETAINABLE_PROXY_SOCKETS / 2 },
  { bindFact: "IPv4-only binds", ipv6Available: false, capacity: MAX_RETAINABLE_PROXY_SOCKETS - 1 },
])("refuses another launch when quarantined $bindFact exhaust admission headroom", async ({ ipv6Available, capacity }) => {
  const listen = net.Server.prototype.listen;
  const peerBinds = vi.fn();
  vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
    const [target, callback] = args as [net.ListenOptions | number, () => void];
    if (typeof target !== "object" || target.host !== "::1") return Reflect.apply(listen, this, args);
    peerBinds();
    // Use a second real socket without requiring the host to provide IPv6 loopback.
    if (ipv6Available) return listen.call(this, { host: "127.0.0.1", port: 0 }, callback);
    queueMicrotask(() => this.emit("error", Object.assign(new Error("IPv6 loopback unavailable"), { code: "EADDRNOTAVAIL" })));
    return this;
  });
  const options = {
    upstream: () => undefined,
    retainPort: () => "quarantine" as const,
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = await openInvocationProxyListener(options);
    await first.close();
    // Even on an IPv4-only host the next launch must reserve two slots before attempting its binds.
    for (let i = 1; i < capacity; i++) {
      const listener = await openInvocationProxyListener(options);
      await listener.close();
    }
    await expect(openInvocationProxyListener(options)).rejects.toBeInstanceOf(InvocationProxySocketLimitError);
    expect(peerBinds).toHaveBeenCalledTimes(capacity);
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(first.port, "127.0.0.1", () => { socket.destroy(); resolve(); });
      socket.once("error", reject);
    });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    // The close callbacks return the budget only after the sockets unbind.
    await new Promise<void>(resolve => setImmediate(resolve));
    const next = await openInvocationProxyListener({ ...options, retainPort: () => undefined });
    await next.close();
  } finally {
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    vi.useRealTimers();
  }
});

async function setup(identity: string): Promise<{ listener: InvocationProxyListener; upstream: Awaited<ReturnType<typeof startRecordingUpstream>>; refused: string[] }> {
  const upstream = await startRecordingUpstream();
  cleanups.push(upstream.close);
  const refused: string[] = [];
  const listener = await openInvocationProxyListener({
    upstream: () => ({ host: "127.0.0.1", port: upstream.port, proxyAuthorization: identity }),
    onRefused: (destination, reason) => refused.push(`${destination}|${reason}`),
  });
  cleanups.push(listener.close);
  return { listener, upstream, refused };
}

it("passes on only the loopback host and port that the user wrote, and never a reserved port", async () => {
  const upstream = await startRecordingUpstream();
  cleanups.push(upstream.close);
  const release = reserveTailnetListenerPort(4100);
  cleanups.push(async () => release());
  const listener = await openInvocationProxyListener({
    interceptReservedPorts: true,
    allowsLoopback: (host, port) => host === "127.0.0.1" && (port === 4000 || port === 4100),
    upstream: () => ({ host: "127.0.0.1", port: upstream.port, proxyAuthorization: "one" }),
  });
  cleanups.push(listener.close);
  const get = (authority: string) => rawRequest(listener.port, `GET http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
  expect(await get("127.0.0.1:4000")).toContain("upstream saw http://127.0.0.1:4000/");
  for (const authority of ["127.0.0.1:4001", "127.0.0.1", "localhost:4000", "0.0.0.0:4000", "127.0.0.1:4100"]) {
    expect(await get(authority), authority).toMatch(/^HTTP\/1\.1 403 /u);
  }
  expect(upstream.seen).toHaveLength(1);
});

it.each(["Windows extension holder", "POSIX shell"] as const)("attributes reserved ports through the %s proxy", async (route) => {
  const upstream = await startRecordingUpstream();
  cleanups.push(upstream.close);
  const openRelay = relayService.openEgressRelay;
  const localRefusal = vi.fn();
  vi.spyOn(relayService, "openEgressRelay").mockImplementation(async (...args) => {
    const relay = await openRelay(...args);
    return { ...relay, recordRefusal: (...refusal) => {
      localRefusal(...refusal);
      relay.recordRefusal(...refusal);
    } };
  });
  const ask = vi.fn(async () => true as const);
  relayService.startEgressRelayService({ ask });
  cleanups.push(relayService.stopEgressRelayService);
  const invocation = openEgressInvocation(route === "Windows extension holder"
    ? { kind: "worker", role: "hook", pluginId: "fixture" }
    : { kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
      context: { sessionId: undefined, workspaceRoot: process.cwd(), approvalSurface: "unavailable" } });
  cleanups.push(async () => invocation.release());
  let port: number;
  if (route === "Windows extension holder") {
    const listener = await openMxcEgressLease(invocation.token);
    cleanups.push(listener.close);
    port = listener.port;
  } else {
    const lifecycle = createContainedShellLifecycle();
    cleanups.push(async () => { expect(await lifecycle.dispose()).toEqual([]); });
    const shell = openShellEgressAdmission({
      token: invocation.token, lifecycle, isRouteCurrent: () => true,
      interceptReservedPorts: true,
    });
    ({ port } = await shell.openProxy());
    shell.activate();
  }
  const release = reserveTailnetListenerPort(upstream.port);
  try {
    const host = "public.example.invalid";
    const authority = `${host}:${upstream.port}`;
    for (const request of [`GET http://${authority}/ HTTP/1.1`, `CONNECT ${authority} HTTP/1.1`]) {
      const response = await rawRequest(port, `${request}\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
      expect(response).toMatch(/^HTTP\/1\.1 403 /u);
      expect(response).toContain(TAILNET_LOOPBACK_DESTINATION);
    }
    expect(localRefusal.mock.calls).toEqual(route === "Windows extension holder" ? [] :
      Array(2).fill([host, upstream.port, TAILNET_LOOPBACK_DESTINATION]));
    expect(relayService.egressRelayViolationLines(invocation.token)).toEqual(
      Array(2).fill(`deny network-outbound ${authority} (${TAILNET_LOOPBACK_DESTINATION})`));
    expect(ask).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it("closes and attributes a Windows holder tunnel when its destination port becomes reserved", async () => {
  const upstream = await startRecordingUpstream();
  cleanups.push(upstream.close);
  const host = "public.example.invalid";
  const port = upstream.port;
  const authority = `${host}:${port}`;
  const ask = vi.fn(async () => true as const);
  relayService.startEgressRelayService({
    ask,
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port }] }),
  });
  cleanups.push(relayService.stopEgressRelayService);
  const invocation = openEgressInvocation({ kind: "worker", role: "hook", pluginId: "fixture" });
  cleanups.push(async () => invocation.release());
  const listener = await openMxcEgressLease(invocation.token);
  cleanups.push(listener.close);
  const socket = net.connect(listener.port, "127.0.0.1");
  cleanups.push(async () => { socket.destroy(); });
  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("latin1"); });
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  await expect.poll(() => data).toContain("\r\n\r\n");
  expect(data).toMatch(/^HTTP\/1\.[01] 200 /u);
  socket.write("holder-ping");
  await expect.poll(() => data).toContain("echo:holder-ping");
  expect(socket.destroyed).toBe(false);
  expect(relayService.egressRelayViolationLines(invocation.token)).toEqual([]);
  ask.mockClear();

  const release = reserveTailnetListenerPort(port);
  try {
    await expect.poll(() => socket.destroyed).toBe(true);
    expect(relayService.egressRelayViolationLines(invocation.token)).toEqual([
      `deny network-outbound ${authority} (${TAILNET_LOOPBACK_DESTINATION})`,
    ]);
    expect(ask).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

describe("refusedInvocationProxyDestination", () => {
  it.each([
    ["127.0.0.1", "loopback destination"],
    ["127.5.6.7", "loopback destination"],
    ["localhost", "loopback destination"],
    ["LOCALHOST.", "loopback destination"],
    ["foo.localhost", "loopback destination"],
    ["[::1]", "loopback destination"],
    ["::ffff:127.0.0.1", "loopback destination"],
    ["::ffff:7f00:1", "loopback destination"],
    // IPv4-compatible spellings, as URL parsing serializes `[::127.0.0.1]`.
    ["::127.0.0.1", "loopback destination"],
    ["::7f00:1", "loopback destination"],
    ["[::7f00:1]", "loopback destination"],
    ["::7f12:3456", "loopback destination"],
    ["::ffff:0:0", "unspecified destination"],
    ["0.0.0.0", "unspecified destination"],
    ["::", "unspecified destination"],
  ])("refuses %s", (host, reason) => {
    expect(refusedInvocationProxyDestination(host)).toBe(reason);
  });

  it.each(["example.com", "10.0.0.5", "192.168.1.10", "1.1.1.1", "[2606:4700::1111]", "::ffff:808:808", "::a00:5"])("forwards %s to the proxy's own policy", (host) => {
    expect(refusedInvocationProxyDestination(host)).toBeUndefined();
  });

  it("canonicalizes numeric spellings a resolver would treat as loopback", () => {
    expect(canonicalDestinationHost("2130706433:80")).toBe("127.0.0.1");
    expect(canonicalDestinationHost("0x7f.1:443")).toBe("127.0.0.1");
    expect(canonicalDestinationHost("http://2130706433/x")).toBe("127.0.0.1");
    expect(canonicalDestinationHost("http://[::ffff:127.0.0.1]/")).toBe("[::ffff:7f00:1]");
    expect(canonicalDestinationHost("http://[::127.0.0.1]/")).toBe("[::7f00:1]");
    expect(refusedInvocationProxyDestination(canonicalDestinationHost("http://[::127.0.0.1]/")!)).toBe("loopback destination");
    expect(refusedInvocationProxyDestination(canonicalDestinationHost("2130706433:80")!)).toBe("loopback destination");
  });
});

describe("openInvocationProxyListener", () => {
  it.each([60080, 60088, 60089])("releases a tentative bind on shared port %i before retrying", async (blockedPort) => {
    const originalAddress = http.Server.prototype.address;
    const close = vi.spyOn(http.Server.prototype, "close");
    let first = true;
    vi.spyOn(http.Server.prototype, "address").mockImplementation(function (this: http.Server) {
      const address = originalAddress.call(this);
      if (first && address !== null && typeof address !== "string") {
        first = false;
        return { ...address, port: blockedPort };
      }
      return address;
    });
    const listener = await openInvocationProxyListener({ upstream: () => undefined });
    cleanups.push(listener.close);
    expect(close).toHaveBeenCalled();
    const [start, end] = osSandbox.DEFAULT_WINDOWS_PROXY_PORT_RANGE;
    expect(listener.port < start || listener.port > end).toBe(true);
  });

  it("excludes the configured shared range instead of only the default", async () => {
    vi.spyOn(osSandbox, "getWindowsProxyPortRange").mockReturnValue([41000, 41009]);
    const originalAddress = http.Server.prototype.address;
    let first = true;
    const close = vi.spyOn(http.Server.prototype, "close");
    vi.spyOn(http.Server.prototype, "address").mockImplementation(function (this: http.Server) {
      const address = originalAddress.call(this);
      if (first && address !== null && typeof address !== "string") {
        first = false;
        return { ...address, port: 41005 };
      }
      return address;
    });
    const listener = await openInvocationProxyListener({ upstream: () => undefined });
    cleanups.push(listener.close);
    expect(close).toHaveBeenCalled();
    expect(listener.port < 41000 || listener.port > 41009).toBe(true);
  });

  it("fails closed after bounded shared-range binds and leaves no listener open", async () => {
    const originalAddress = http.Server.prototype.address;
    const servers = new Set<http.Server>();
    vi.spyOn(http.Server.prototype, "address").mockImplementation(function (this: http.Server) {
      servers.add(this);
      const address = originalAddress.call(this);
      return address !== null && typeof address !== "string" ? { ...address, port: 60088 } : address;
    });
    const close = vi.spyOn(http.Server.prototype, "close");
    await expect(openInvocationProxyListener({ upstream: () => undefined }).then((listener) => {
      cleanups.push(listener.close);
      return listener;
    })).rejects.toThrow(/outside shared proxy port range/);
    expect(close.mock.calls.length).toBeGreaterThan(1);
    expect(close.mock.calls.length).toBeLessThanOrEqual(16);
    expect([...servers].every((server) => !server.listening)).toBe(true);
  });

  it("fails with a tentative bind's unbind failure instead of binding again", async () => {
    const originalAddress = http.Server.prototype.address;
    const servers = new Set<http.Server>();
    let first = true;
    vi.spyOn(http.Server.prototype, "address").mockImplementation(function (this: http.Server) {
      servers.add(this);
      const address = originalAddress.call(this);
      if (first && address !== null && typeof address !== "string") {
        first = false;
        return { ...address, port: 60088 };
      }
      return address;
    });
    const failure = new Error("tentative unbind failed");
    const close = http.Server.prototype.close;
    vi.spyOn(http.Server.prototype, "close").mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      queueMicrotask(() => callback?.(failure));
      return this;
    }).mockImplementation(function (this: http.Server, callback?: (error?: Error) => void) {
      return close.call(this, callback);
    });
    await expect(openInvocationProxyListener({ upstream: () => undefined }).then((listener) => {
      cleanups.push(listener.close);
      return listener;
    })).rejects.toBe(failure);
    // Its own close, once the open failed, unbound the port the failed unbind left.
    expect([...servers].every((server) => !server.listening)).toBe(true);
  });

  it("rejects a close whose unbind failed, keeps it retryable, and treats an unbound port as closed", async () => {
    const { listener } = await setup("Basic aWQ=");
    const failure = new Error("listener unbind failed");
    const close = http.Server.prototype.close;
    const spy = vi.spyOn(http.Server.prototype, "close").mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      queueMicrotask(() => callback?.(failure));
      return this;
    });
    await expect(listener.close()).rejects.toBe(failure);
    const connect = () => new Promise((resolve, reject) => {
      const s = net.connect(listener.port, "127.0.0.1", () => { s.destroy(); resolve("connected"); });
      s.on("error", reject);
    });
    // Still bound, dropping what connects, until a close succeeds.
    await expect(connect()).resolves.toBe("connected");
    spy.mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      close.call(this);
      queueMicrotask(() => callback?.(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })));
      return this;
    });
    await expect(listener.close()).resolves.toBeUndefined();
    await expect(connect()).rejects.toThrow();
  });

  it("stays closed when a close requested during a bind fails to unbind", async () => {
    const originalAddress = http.Server.prototype.address;
    const servers = new Set<http.Server>();
    let first = true;
    vi.spyOn(http.Server.prototype, "address").mockImplementation(function (this: http.Server) {
      servers.add(this);
      const address = originalAddress.call(this);
      if (first && address !== null && typeof address !== "string") {
        first = false;
        return { ...address, port: 60088 };
      }
      return address;
    });
    const failure = new Error("listener unbind failed");
    const close = http.Server.prototype.close;
    let releaseTentative = (): void => { throw new Error("the tentative unbind never ran"); };
    vi.spyOn(http.Server.prototype, "close").mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      // The tentative bind's unbind is still in flight when the owner's close runs.
      releaseTentative = () => close.call(this, callback);
      return this;
    }).mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      queueMicrotask(() => callback?.(failure));
      return this;
    }).mockImplementation(function (this: http.Server, callback?: (error?: Error) => void) {
      return close.call(this, callback);
    });
    let adopted = (): Promise<void> => Promise.reject(new Error("the listener was never adopted"));
    const opening = openInvocationProxyListener({
      upstream: () => undefined,
      admission: { signal: new AbortController().signal, assertCanBind: () => {}, acceptsConnections: () => true, adopt: (c) => { adopted = c; } },
    });
    opening.then((listener) => cleanups.push(listener.close), () => {});
    await expect(adopted()).rejects.toBe(failure);
    releaseTentative();
    await expect(opening).rejects.toThrow(/closed while binding/);
    await expect(adopted()).resolves.toBeUndefined();
    expect([...servers].every((server) => !server.listening)).toBe(true);
  });

  it("does not expose the shell listener to a client restricted to the shared allow range", async () => {
    const { listener, upstream } = await setup("Basic aWQ=");
    const [start, end] = osSandbox.getWindowsProxyPortRange();
    const reachablePorts = Array.from({ length: end - start + 1 }, (_, index) => start + index);
    expect(reachablePorts).not.toContain(listener.port);
    expect(upstream.seen).toEqual([]);
    // An admitted client needs no credential: the OS channel supplies identity.
    const reply = await rawRequest(listener.port, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    expect(upstream.seen[0]?.auth).toBe("Basic aWQ=");
  });

  it("stamps its own identity on a plain request and drops the client's", async () => {
    const { listener, upstream } = await setup("Basic aW52b2NhdGlvbi1h");
    const reply = await rawRequest(
      listener.port,
      "GET http://example.com/a HTTP/1.1\r\nHost: example.com\r\n" +
        "Proxy-Authorization: Basic c3RvbGVuLWlkLWI6dG9rZW4=\r\nConnection: close\r\n\r\n",
    );
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    expect(upstream.seen).toEqual([{ kind: "http", target: "http://example.com/a", auth: "Basic aW52b2NhdGlvbi1h" }]);
  });

  it("drops hop-by-hop and Connection-named headers in both directions, like the relay", async () => {
    let received: http.IncomingHttpHeaders | undefined;
    const origin = http.createServer((req, res) => {
      received = req.headers;
      res.writeHead(200, ["Connection", "X-Origin-Hop", "X-Origin-Hop", "1", "Keep-Alive", "timeout=5", "X-Origin-Kept", "yes"]);
      res.end("ok");
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => { origin.closeAllConnections(); origin.close(() => r()); }));
    const listener = await openInvocationProxyListener({
      upstream: () => ({ host: "127.0.0.1", port: (origin.address() as net.AddressInfo).port, proxyAuthorization: "Basic aWQ=" }),
    });
    cleanups.push(listener.close);
    const reply = await rawRequest(
      listener.port,
      "GET http://example.com/h HTTP/1.1\r\nHost: example.com\r\nConnection: close, X-Client-Hop\r\nX-Client-Hop: 1\r\n" +
        "Keep-Alive: timeout=5\r\nTE: trailers\r\nUpgrade: websocket\r\nProxy-Connection: keep-alive\r\nX-Client-Kept: yes\r\n\r\n",
    );
    expect(received).toMatchObject({ "x-client-kept": "yes", "proxy-authorization": "Basic aWQ=" });
    for (const name of ["x-client-hop", "keep-alive", "te", "upgrade", "proxy-connection"]) expect(received).not.toHaveProperty(name);
    expect(received?.connection).not.toMatch(/x-client-hop/i);
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    expect(reply).toMatch(/\r\nX-Origin-Kept: yes\r\n/);
    expect(reply).not.toMatch(/x-origin-hop|keep-alive/i);
    expect(reply).toMatch(/\r\nok\r\n/);
  });

  it("re-stamps every pipelined request on one connection", async () => {
    const { listener, upstream } = await setup("Basic aWQtYQ==");
    await rawRequest(
      listener.port,
      "GET http://example.com/1 HTTP/1.1\r\nHost: example.com\r\n\r\n" +
        "GET http://example.com/2 HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic Zm9yZ2Vk\r\nConnection: close\r\n\r\n",
    );
    expect(upstream.seen.map((s) => [s.target, s.auth])).toEqual([
      ["http://example.com/1", "Basic aWQtYQ=="],
      ["http://example.com/2", "Basic aWQtYQ=="],
    ]);
  });

  it("stamps a CONNECT and splices the tunnel after the upstream's 200", async () => {
    const { listener, upstream } = await setup("Basic aWQtYw==");
    const reply = await rawRequest(
      listener.port,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic Zm9yZ2Vk\r\n\r\nhello",
    );
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    expect(reply).toContain("echo:hello");
    expect(upstream.seen).toEqual([{ kind: "connect", target: "example.com:443", auth: "Basic aWQtYw==" }]);
  });

  it("relays an upstream CONNECT refusal and closes", async () => {
    const { listener } = await setup("Basic aWQ=");
    const reply = await rawRequest(listener.port, "CONNECT denied.example:443 HTTP/1.1\r\nHost: denied.example:443\r\n\r\n");
    expect(reply).toMatch(/^HTTP\/1\.1 403/);
    expect(reply.endsWith("\r\n\r\ndenied there")).toBe(true);
  });

  it.each([
    "CONNECT 127.0.0.1:5883 HTTP/1.1\r\nHost: 127.0.0.1:5883\r\n\r\n",
    "CONNECT localhost:5883 HTTP/1.1\r\nHost: localhost:5883\r\n\r\n",
    "CONNECT 2130706433:5883 HTTP/1.1\r\nHost: x\r\n\r\n",
    "GET http://127.0.0.1:5883/ HTTP/1.1\r\nHost: 127.0.0.1:5883\r\nConnection: close\r\n\r\n",
    "GET http://[::1]:5883/ HTTP/1.1\r\nHost: [::1]:5883\r\nConnection: close\r\n\r\n",
    "CONNECT [::127.0.0.1]:5883 HTTP/1.1\r\nHost: x\r\n\r\n",
    "GET http://[::127.0.0.1]:5883/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
  ])("refuses a loopback destination before the proxy sees it: %s", async (payload) => {
    const { listener, upstream, refused } = await setup("Basic aWQ=");
    const reply = await rawRequest(listener.port, payload);
    expect(reply).toMatch(/^HTTP\/1\.1 403/);
    expect(reply.toLowerCase()).toContain("x-ave-egress-refused: loopback destination");
    expect(reply.toLowerCase()).toContain("\r\ncontent-length: 21\r\n");
    expect(reply.endsWith("\r\n\r\nloopback destination\n")).toBe(true);
    expect(upstream.seen).toEqual([]);
    expect(refused).toHaveLength(1);
  });

  it("answers 502 and sends nothing when the proxy is gone", async () => {
    const listener = await openInvocationProxyListener({ upstream: () => undefined });
    cleanups.push(listener.close);
    const reply = await rawRequest(listener.port, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
    expect(reply).toMatch(/^HTTP\/1\.1 502/);
  });

  it("does not serve SOCKS or origin-form requests", async () => {
    const { listener, upstream } = await setup("Basic aWQ=");
    const socks = await rawRequest(listener.port, "\x05\x01\x00");
    expect(socks).not.toMatch(/^HTTP\/1\.1 200/);
    const origin = await rawRequest(listener.port, "GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
    expect(origin).toMatch(/^HTTP\/1\.1 400/);
    expect(upstream.seen).toEqual([]);
  });

  it("binds loopback only and stops accepting on close", async () => {
    const { listener } = await setup("Basic aWQ=");
    expect(listener.url).toBe(`http://127.0.0.1:${listener.port}`);
    await listener.close();
    await listener.close();
    await expect(new Promise((resolve, reject) => {
      const s = net.connect(listener.port, "127.0.0.1", () => { s.destroy(); resolve("connected"); });
      s.on("error", reject);
    })).rejects.toThrow();
  });
});

it("drops late clients and releases a quarantined port when its timer expires", async () => {
  const proxy = await openInvocationProxyListener({ upstream: () => undefined, retainPort: () => "quarantine" });
  vi.useFakeTimers();
  _setListenerQuarantineForTest(25);
  try {
    await proxy.close();
    const socket = net.connect(proxy.port, "127.0.0.1");
    const closed = new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", () => resolve());
    });
    await closed;
    await vi.advanceTimersByTimeAsync(25);
    await expect(new Promise<number | undefined>((resolve) => {
      const next = net.connect(proxy.port, "127.0.0.1");
      next.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED" ? 0 : undefined));
      next.once("connect", () => { next.destroy(); resolve(undefined); });
    })).resolves.toBe(0);
  } finally {
    _setListenerQuarantineForTest(undefined);
    vi.useRealTimers();
  }
});
