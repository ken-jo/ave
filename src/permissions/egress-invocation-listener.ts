// The kernel-bound listener supplies invocation identity; drop client authorization and re-stamp every parsed HTTP request, including pipelined requests and CONNECT. Refuse loopback/unspecified destinations before forwarding so one listener cannot impersonate another through proxy chaining.
// SOCKS fails HTTP parsing; exclude shared extension proxy ports from binds. Destination policy remains the runtime's decision under the host-stamped identity.
import { chmodSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { isTailnetListenerPort, TAILNET_LOOPBACK_DESTINATION } from "../shared/tailnet-listener-port.js";
import { getWindowsProxyPortRange } from "./os-sandbox.js";
import { forwardedHeaders } from "./egress-relay/forwarded-headers.js";

// An ended profile can still address its port. Keep it unavailable for reuse while late traffic is dropped.
const INVOCATION_LISTENER_QUARANTINE_MS = 30 * 60 * 1_000;
let listenerQuarantineMsForTest: number | undefined;

export function _setListenerQuarantineForTest(ms: number | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("Quarantine clock overrides require the test runner");
  listenerQuarantineMsForTest = ms;
}

// Where the listener forwards, and as whom. Read once per forwarded request.
interface InvocationProxyUpstream {
  readonly host: string;
  readonly port: number;
  // The complete `Proxy-Authorization` header value naming this invocation.
  readonly proxyAuthorization: string;
}

export interface InvocationProxyListener {
  // The loopback port the confined process is pinned to.
  readonly port: number;
  // The proxy URL to hand to the confinement layer (no userinfo).
  readonly url: string;
  // Stop forwarding and drop every open connection. Unbind unless the port must be retained. Idempotent.
  close(): Promise<void>;
}

/** The same listener on a Unix socket file, for a holder whose bridge forwards its own loopback port to it. */
export interface InvocationProxySocketListener {
  readonly socketPath: string;
  // Stop accepting, drop every open connection, unbind and remove the socket file. Idempotent.
  close(): Promise<void>;
}

/** The longest Unix socket path `sockaddr_un` holds, without its terminating NUL: 107 bytes on Linux, 103 on macOS. */
export const UNIX_SOCKET_PATH_MAX = process.platform === "linux" ? 107 : 103;

class ProxySocketPathTooLong extends Error {
  readonly code = "proxy-socket-path-too-long";

  constructor(readonly path: string) {
    super(`Invocation proxy socket path ${JSON.stringify(path)} is ${Buffer.byteLength(path)} bytes, over ${UNIX_SOCKET_PATH_MAX}`);
    this.name = "ProxySocketPathTooLong";
  }
}

export interface InvocationProxyAdmission {
  // Aborting it drops every open connection and refuses new ones at once; the port stays bound until close.
  readonly signal: AbortSignal;
  assertCanBind(): void;
  acceptsConnections(): boolean;
  // Receives the listener's close as soon as the listener exists; the caller then owns it.
  adopt(close: () => Promise<void>): void;
}

export interface OpenInvocationProxyListenerOptions {
  // The upstream for the next request, or undefined when the proxy is gone (the request is then refused with 502 rather than sent anywhere else).
  readonly upstream: () => InvocationProxyUpstream | undefined;
  readonly admission?: InvocationProxyAdmission;
  // A profile may still authorize this TCP port when the invocation ends.
  readonly retainPort?: () => "quarantine" | "until-quit" | undefined;
  // POSIX shell listeners give a reserved port precedence over the loopback check.
  readonly interceptReservedPorts?: true;
  /** Whether the user wrote this loopback host and port in the conversation of the command; the relay still decides the connection. */
  readonly allowsLoopback?: (host: string, port: number) => boolean;
  // Called for each destination refused here, with the reason. Never throws into the listener.
  readonly onRefused?: (destination: string, reason: string, port?: number) => void;
  // Upper bound on the CONNECT response head read back from the upstream.
  readonly maxUpstreamHeadBytes?: number;
}

// Why a destination is refused at the listener, or undefined to forward it.
export function refusedInvocationProxyDestination(hostname: string): string | undefined {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host.length === 0) return "empty destination host";
  if (host === "localhost" || host.endsWith(".localhost")) return LOOPBACK_DESTINATION;
  const family = net.isIP(host);
  if (family === 4) return refusedIPv4(host);
  if (family === 6) return refusedIPv6(host);
  return undefined;
}

const LOOPBACK_DESTINATION = "loopback destination";

function refusedIPv4(address: string): string | undefined {
  const first = Number(address.split(".")[0]);
  if (first === 127) return LOOPBACK_DESTINATION;
  if (first === 0) return "unspecified destination";
  return undefined;
}

function refusedIPv6(address: string): string | undefined {
  const blocked = new net.BlockList();
  blocked.addAddress("::1", "ipv6");
  blocked.addAddress("::", "ipv6");
  if (blocked.check(address, "ipv6")) return address === "::" ? "unspecified destination" : LOOPBACK_DESTINATION;
  // An IPv4-mapped or IPv4-compatible spelling reaches the IPv4 address it carries; judge that address too.
  const embedded = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (embedded !== null) return refusedIPv4(embedded[1]!);
  // The same in hex (`::ffff:7f00:1`, `::7f00:1`), as WHATWG URL parsing serializes `[::127.0.0.1]` and `[::ffff:127.0.0.1]`.
  const embeddedHex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (embeddedHex !== null) {
    const high = parseInt(embeddedHex[1]!, 16);
    const low = parseInt(embeddedHex[2]!, 16);
    return refusedIPv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  return undefined;
}

// The hostname a client asked for, in the WHATWG spelling a resolver would act on (`2130706433` and `0x7f.1` become `127.0.0.1`), or undefined when the authority does not parse.
export function canonicalDestinationHost(authorityOrUrl: string): string | undefined {
  return parseInvocationProxyDestination(authorityOrUrl)?.hostname;
}

function parseInvocationProxyDestination(authorityOrUrl: string): URL | undefined {
  try {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(authorityOrUrl)
      ? new URL(authorityOrUrl)
      : new URL(`http://${authorityOrUrl}`);
    return url;
  } catch {
    return undefined;
  }
}

function refuse(socketOrResponse: http.ServerResponse | Duplex, status: number, reason: string): void {
  const phrase = http.STATUS_CODES[status] ?? "Refused";
  // Windows PowerShell shows a refusal's text only when its length is given.
  const body = `${reason}\n`;
  if (socketOrResponse instanceof http.ServerResponse) {
    if (!socketOrResponse.headersSent) {
      socketOrResponse.writeHead(status, { "content-type": "text/plain", "content-length": Buffer.byteLength(body), connection: "close", "x-ave-egress-refused": reason });
    }
    socketOrResponse.end(body);
    return;
  }
  socketOrResponse.end(`HTTP/1.1 ${status} ${phrase}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nx-ave-egress-refused: ${reason}\r\nconnection: close\r\n\r\n${body}`);
}

/** The status a destination refused at the listener is answered with, beside its `x-ave-egress-refused` reason. */
export const INVOCATION_PROXY_REFUSED_STATUS = 403;

const DEFAULT_MAX_UPSTREAM_HEAD_BYTES = 16 * 1024;
const MAX_LISTENER_BIND_ATTEMPTS = 16;
// Count live binds too: each launch must have room to keep both sockets if its exit is uncertain.
export const MAX_RETAINABLE_PROXY_SOCKETS = 512;
let retainableProxySockets = 0;

export class InvocationProxySocketLimitError extends Error {
  readonly code = "invocation-proxy-socket-limit";

  constructor() {
    super("Contained shell proxy socket limit reached. Wait for quarantined ports to expire or restart Ave.");
    this.name = "InvocationProxySocketLimitError";
  }
}

const log = createLogger("egress-invocation-listener");
// The bind failures that mean this host has no such address (or no IPv6 sockets at all), as opposed to someone else having the port.
const IPV6_LOOPBACK_ABSENT: ReadonlySet<string> = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);
const MAX_IPV6_HOLD_RETRIES = 4;
let ipv6HoldNoticeLogged = false;

export function __resetIpv6HoldNoticeForTest(): void {
  ipv6HoldNoticeLogged = false;
}

export function openInvocationProxyListener(options: OpenInvocationProxyListenerOptions): Promise<InvocationProxyListener> {
  return openListener(options) as Promise<InvocationProxyListener>;
}

export function openInvocationProxySocketListener(
  options: OpenInvocationProxyListenerOptions & { readonly socketPath: string },
): Promise<InvocationProxySocketListener> {
  return openListener(options) as Promise<InvocationProxySocketListener>;
}

async function openListener(
  options: OpenInvocationProxyListenerOptions & { readonly socketPath?: string },
): Promise<InvocationProxyListener | InvocationProxySocketListener> {
  // Measured before anything binds: never shortened through a link, never moved elsewhere.
  if (options.socketPath !== undefined && Buffer.byteLength(options.socketPath) > UNIX_SOCKET_PATH_MAX) {
    throw new ProxySocketPathTooLong(options.socketPath);
  }
  const [excludedStart, excludedEnd] = getWindowsProxyPortRange();
  if (!Number.isInteger(excludedStart) || !Number.isInteger(excludedEnd) ||
      excludedStart < 1 || excludedEnd > 65535 || excludedStart > excludedEnd) {
    throw new Error("invalid shared proxy port range");
  }
  let socketSlots = options.socketPath === undefined && options.retainPort !== undefined ? 2 : 0;
  if (socketSlots > 0 && retainableProxySockets + socketSlots > MAX_RETAINABLE_PROXY_SOCKETS) {
    throw new InvocationProxySocketLimitError();
  }
  retainableProxySockets += socketSlots;
  const sockets = new Set<Duplex>();
  const forwards = new Set<http.ClientRequest>();
  let accepting = false;
  const maxHead = options.maxUpstreamHeadBytes ?? DEFAULT_MAX_UPSTREAM_HEAD_BYTES;
  const refuseDestination = (target: URL, response: http.ServerResponse | Duplex): boolean => {
    const port = target.port === "" ? (target.protocol === "https:" ? 443 : 80) : Number(target.port);
    const reserved = options.interceptReservedPorts === true && isTailnetListenerPort(port);
    const reason = reserved ? TAILNET_LOOPBACK_DESTINATION : refusedInvocationProxyDestination(target.hostname);
    if (reason === undefined || reason === LOOPBACK_DESTINATION && options.allowsLoopback?.(target.hostname, port)) return false;
    try {
      options.onRefused?.(target.hostname, reason, reserved ? port : undefined);
    } catch {
      // A reporting failure must not change the refusal.
    }
    refuse(response, INVOCATION_PROXY_REFUSED_STATUS, reason);
    return true;
  };

  const server = http.createServer((req, res) => {
    const target = req.url ?? "";
    const destination = parseInvocationProxyDestination(target);
    if (destination === undefined || !/^https?:\/\//i.test(target)) {
      refuse(res, 400, "absolute http URL required");
      return;
    }
    if (refuseDestination(destination, res)) return;
    const upstream = options.upstream();
    if (upstream === undefined) {
      refuse(res, 502, "proxy unavailable");
      return;
    }
    const headers = forwardedHeaders(req.rawHeaders, req.headers.connection);
    headers.push("Proxy-Authorization", upstream.proxyAuthorization);
    const forward = http.request({
      host: upstream.host,
      port: upstream.port,
      method: req.method,
      path: target,
      headers,
      setHost: false,
    });
    forwards.add(forward);
    forward.once("close", () => forwards.delete(forward));
    forward.on("response", (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, forwardedHeaders(upRes.rawHeaders, upRes.headers.connection));
      upRes.pipe(res);
    });
    forward.on("error", () => refuse(res, 502, "proxy unavailable"));
    req.pipe(forward);
  });

  server.on("connect", (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const authority = req.url ?? "";
    const destination = parseInvocationProxyDestination(authority);
    if (destination === undefined || !/:\d+$/.test(authority)) {
      refuse(client, 400, "CONNECT needs host:port");
      return;
    }
    if (refuseDestination(destination, client)) return;
    const upstream = options.upstream();
    if (upstream === undefined) {
      refuse(client, 502, "proxy unavailable");
      return;
    }
    const up = net.connect(upstream.port, upstream.host);
    sockets.add(up);
    const dropClient = (): void => { client.destroy(); };
    const refuseClient = (): void => {
      if (!client.destroyed) refuse(client, 502, "proxy unavailable");
    };
    up.on("close", () => sockets.delete(up));
    up.on("close", dropClient);
    client.on("close", () => up.destroy());
    up.on("error", refuseClient);
    up.once("connect", () => {
      up.write(
        `CONNECT ${authority} HTTP/1.1\r\n` +
          `Host: ${authority}\r\n` +
          `Proxy-Authorization: ${upstream.proxyAuthorization}\r\n\r\n`,
      );
    });
    // Read the upstream's response head, relay it verbatim, then splice.
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffered.length > maxHead) {
          up.destroy();
          refuse(client, 502, "proxy response too large");
        }
        return;
      }
      up.off("data", onData);
      const responseHead = buffered.subarray(0, end + 4);
      const rest = buffered.subarray(end + 4);
      const ok = /^HTTP\/1\.[01] 200\b/.test(responseHead.toString("latin1"));
      client.write(responseHead);
      if (!ok) {
        // The upstream refused (403, 407, 502…): relay its whole answer, which it ends by closing.
        up.off("close", dropClient).off("error", refuseClient);
        up.on("error", () => up.destroy());
        up.on("close", () => client.end());
        client.write(rest);
        up.pipe(client);
        return;
      }
      if (rest.length > 0) client.write(rest);
      if (head.length > 0) up.write(head);
      up.pipe(client);
      client.pipe(up);
    };
    up.on("data", onData);
  });

  server.prependListener("connection", (socket: net.Socket) => {
    // A tentative bind inside the shared range must never accept a request.
    if (!accepting || options.admission?.acceptsConnections() === false) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  // Drop every open connection and forward; the port stays bound.
  const revoke = (): void => {
    accepting = false;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    for (const forward of forwards) forward.destroy();
    forwards.clear();
  };
  // A contained client reaches this port number on both loopback addresses, so the IPv6 one is held as well: nothing else can listen
  // there, and whatever connects is dropped.
  const hold = net.createServer((socket) => socket.destroy());
  hold.on("error", () => {});
  // An already-unbound server is closed; any other close failure is the caller's.
  const unbind = (bound: net.Server = server): Promise<void> => new Promise<void>((resolve, reject) => {
    bound.close((error) => {
      if (error === undefined || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") resolve();
      else reject(error);
    });
  });
  let binding: Promise<void> | undefined;
  let port: number | undefined;
  const release = async (): Promise<void> => {
    try {
      if (server.listening) await unbind();
      if (options.socketPath !== undefined) rmSync(options.socketPath, { force: true });
    } finally {
      if (hold.listening) await unbind(hold);
    }
    retainableProxySockets -= socketSlots;
    socketSlots = 0;
  };
  let closing: Promise<void> | undefined;
  // Unlike `closing`, never cleared: a failed close must not let a bind in progress finish.
  let closeRequested = false;
  const close = (): Promise<void> => {
    closeRequested = true;
    revoke();
    options.admission?.signal.removeEventListener("abort", revoke);
    closing ??= (async () => {
      // A bind still in progress finishes first, so its port is closed rather than left behind.
      await binding?.catch(() => {});
      const retention = port === undefined ? undefined : options.retainPort?.();
      if (retention === undefined) return release();
      // Shed the HTTP callbacks and their invocation authority. The bound sockets only drop connections.
      server.removeAllListeners("request");
      server.removeAllListeners("connect");
      server.removeAllListeners("connection");
      server.on("connection", socket => socket.destroy());
      server.unref();
      hold.unref();
      if (retention === "quarantine") {
        const timer = setTimeout(() => {
          void release().catch((error: unknown) => log.error(`Could not release quarantined invocation proxy sockets: ${errorMessage(error)}`));
        }, listenerQuarantineMsForTest ?? INVOCATION_LISTENER_QUARANTINE_MS);
        timer.unref();
      }
    })().catch((error: unknown) => {
      // The port may still be bound: a later close tries again.
      closing = undefined;
      throw error;
    });
    return closing;
  };
  options.admission?.adopt(close);
  options.admission?.signal.addEventListener("abort", revoke, { once: true });
  try {
    if (options.socketPath !== undefined) {
      const socketPath = options.socketPath;
      options.admission?.assertCanBind();
      if (closeRequested) throw new Error("invocation proxy listener closed while binding");
      binding = new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        // The folder is private to Ave; the socket is narrowed to its owner before anything is accepted.
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      await binding;
      chmodSync(socketPath, 0o600);
      options.admission?.assertCanBind();
      if (closeRequested) throw new Error("invocation proxy listener closed while binding");
      accepting = true;
      return { socketPath, close };
    }
    // Each pass binds a fresh port pair. Where the IPv6 bind fails for a reason that is neither a taken port nor an absent
    // address, both ports are released and another pair is tried.
    for (let retry = 0; port === undefined; retry++) {
      let candidate: number | undefined;
      for (let attempt = 0; attempt < MAX_LISTENER_BIND_ATTEMPTS; attempt++) {
        options.admission?.assertCanBind();
        if (closeRequested) throw new Error("invocation proxy listener closed while binding");
        binding = new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        await binding;
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("invocation proxy listener has no TCP address");
        if (address.port < excludedStart || address.port > excludedEnd) {
          candidate = address.port;
          break;
        }
        await unbind();
      }
      if (candidate === undefined) throw new Error("invocation proxy listener could not bind outside shared proxy port range");
      const held = candidate;
      let failure: string | undefined;
      if (process.platform === "win32") {
        options.admission?.assertCanBind();
        if (closeRequested) throw new Error("invocation proxy listener closed while binding");
      }
      binding = new Promise<void>((resolve) => {
        const failed = (error: NodeJS.ErrnoException): void => {
          failure = error.code ?? "bind failed";
          resolve();
        };
        hold.once("error", failed);
        hold.listen({ host: "::1", port: held, ipv6Only: true, exclusive: true }, () => {
          hold.off("error", failed);
          resolve();
        });
      });
      await binding;
      if (failure === undefined) {
        port = held;
      } else if (IPV6_LOOPBACK_ABSENT.has(failure)) {
        // The host has no such address, so there is nothing there to own: the endpoint opens without the hold.
        if (!ipv6HoldNoticeLogged) {
          ipv6HoldNoticeLogged = true;
          log.warn(`This host has no IPv6 loopback address (${failure}): contained egress endpoints hold their IPv4 port only`);
        }
        if (socketSlots > 0) {
          socketSlots--;
          retainableProxySockets--;
        }
        port = held;
      } else if (failure === "EADDRINUSE") {
        // Someone else has it: no other port is tried and no IPv4-only endpoint is left.
        throw new Error(`invocation proxy listener could not hold [::1]:${held} (${failure})`);
      } else {
        await unbind();
        if (retry >= MAX_IPV6_HOLD_RETRIES) {
          throw new Error(`invocation proxy listener could not hold an IPv6 loopback port after ${MAX_IPV6_HOLD_RETRIES} retries (${failure})`);
        }
      }
    }
    options.admission?.assertCanBind();
    if (closeRequested) throw new Error("invocation proxy listener closed while binding");
  } catch (error) {
    // An admission's owner closes the listener it adopted; without one it is closed here.
    if (options.admission === undefined) await close();
    throw error;
  }
  accepting = true;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close,
  };
}
