// A proxy on this computer for the programs Ave starts. It takes every route from the proxy setting and signs in itself,
// so a program gets a random token and never the proxy's password.
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { createLogger } from "../lib/logger.js";
import { isLoopbackAddress } from "../permissions/egress-relay/address-set.js";
import { canonicalRelayHost } from "../permissions/egress-relay/destination.js";
import { forwardedHeaders } from "../permissions/egress-relay/forwarded-headers.js";
import { parseAuthority, type EgressRelayRoute } from "../permissions/egress-relay/relay.js";
import { basicAuthorization, markProxyCredentialsRejected, proxyCredentialsRejected, proxyOrigin } from "../permissions/upstream-proxy.js";
import { errorMessage } from "../shared/error-message.js";
import { proxyPasswordError } from "./provider-transport.js";
import { requestTunnel, TUNNEL_TIMEOUT_MS } from "./proxy-check.js";

const log = createLogger("proxy-door");

export interface ProxyDoorOptions {
  /** A proxy is entered in Ave. While Ave follows the computer, programs keep what they had. */
  inUse(): boolean;
  routes(url: string): Promise<readonly EgressRelayRoute[]>;
}

interface Door { url: string; sockets: Set<Duplex>; close(): Promise<void> }
type ProxyRoute = Exclude<EgressRelayRoute, { kind: "direct" }>;

let options: ProxyDoorOptions | undefined;
let door: Promise<Door> | undefined;

export function configureProxyDoor(next: ProxyDoorOptions): void {
  options = next;
}

/** The entered proxy's answer for one address, or nothing while Ave follows the computer. */
export async function enteredProxyRoutes(url: string): Promise<readonly EgressRelayRoute[] | undefined> {
  return options?.inUse() ? options.routes(url) : undefined;
}

export function enteredProxyInUse(): boolean {
  return options?.inUse() === true;
}

/** The door's address with its token, for an environment variable only: a command line is readable by other programs. */
export async function proxyDoorUrl(): Promise<string | undefined> {
  if (!options?.inUse()) return undefined;
  door ??= openDoor(options);
  try {
    return (await door).url;
  } catch (error) {
    door = undefined;
    throw error;
  }
}

/** Proxy variables for a program Ave starts, or nothing while Ave follows the computer. */
export async function proxyDoorEnvironment(): Promise<Record<string, string> | undefined> {
  const url = await proxyDoorUrl();
  // curl reads only the lower-case name for plain http.
  return url === undefined ? undefined : { HTTPS_PROXY: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: "localhost,127.0.0.1,::1" };
}

/** The setting changed: open connections still use the earlier route. */
export function dropProxyDoorConnections(): void {
  void door?.then(({ sockets }) => { for (const socket of sockets) socket.destroy(); }, () => undefined);
}

export async function closeProxyDoor(): Promise<void> {
  const open = door;
  door = undefined;
  accepted = undefined;
  await open?.then((current) => current.close(), () => undefined);
}

/** What the program is told; never a password. */
export class DoorRefusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function openDoor({ routes }: ProxyDoorOptions): Promise<Door> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(basicAuthorization({ username: "ave", password: token }));
  const admitted = (request: http.IncomingMessage) => {
    const sent = Buffer.from(request.headers["proxy-authorization"] ?? "");
    return sent.length === expected.length && timingSafeEqual(sent, expected);
  };
  const sockets = new Set<Duplex>();
  const own = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  };
  // git signs in only after a 407, and only when the 407 announces the close.
  const signIn = { "Proxy-Authenticate": 'Basic realm="ave"', Connection: "close", "Content-Length": "0" };

  const server = http.createServer((request, response) => {
    if (!admitted(request)) {
      response.writeHead(407, signIn).end();
      return;
    }
    void forward(routes, request, response, own).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else response.writeHead(statusOf(error), { Connection: "close", "Content-Type": "text/plain" }).end(`${errorMessage(error)}\n`);
    });
  });
  server.on("connection", own);
  server.on("connect", (request: http.IncomingMessage, client: Duplex, head: Buffer) => {
    if (!admitted(request)) {
      client.end(`HTTP/1.1 407 Proxy Authentication Required\r\n${Object.entries(signIn).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`);
      return;
    }
    // A program that is gone must not hold up the others.
    const gone = new AbortController();
    client.once("close", () => gone.abort());
    // Without a reader a socket does not tell that the other side has left. Early data stays for the tunnel.
    const notice = () => { if (client.readableLength === 0) client.read(); };
    client.once("end", () => gone.abort()).on("readable", notice);
    void openTunnel(routes, request.url ?? "", gone.signal).then(({ socket, head: first }) => {
      if (client.destroyed) return void socket.destroy();
      own(socket);
      socket.once("close", () => client.destroy());
      client.once("close", () => socket.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (first.length > 0) client.write(first);
      if (head.length > 0) socket.write(head);
      client.off("readable", notice);
      socket.pipe(client).pipe(socket);
    }).catch((error: unknown) => {
      const reason = errorMessage(error);
      log.warn("a program was not connected: %s", reason);
      client.end(`HTTP/1.1 ${statusOf(error)} Refused\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  // Never the reason that Ave does not quit.
  server.unref();
  return {
    url: `http://ave:${token}@127.0.0.1:${(server.address() as AddressInfo).port}`,
    sockets,
    close: () => new Promise((resolve) => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); }),
  };
}

function statusOf(error: unknown): number {
  return error instanceof DoorRefusal ? error.status : 502;
}

/** Programs reach this computer directly; through the door it would look like Ave asking. */
function assertNotThisComputer(host: string): void {
  const canonical = canonicalRelayHost(host) ?? "";
  if (canonical === "" || canonical === "localhost" || canonical.endsWith(".localhost") || isLoopbackAddress(canonical)) {
    throw new DoorRefusal(403, "Ave's proxy does not connect to this computer");
  }
}

/** What a proxy's refusal means. A refused password is held back from now on. */
export function refusedBy(route: ProxyRoute, status: number): Error {
  if (status !== 407) return new DoorRefusal(502, `the configured proxy ${proxyOrigin({ scheme: route.kind, host: route.host, port: route.port })} refused the connection (HTTP ${status})`);
  if (route.auth) markProxyCredentialsRejected(route.host, route.port, basicAuthorization(route.auth));
  return new DoorRefusal(502, proxyPasswordError(proxyOrigin({ scheme: route.kind, host: route.host, port: route.port }), route.auth !== undefined).message);
}

/** The password the proxy has accepted, and the attempt that is finding out. */
let accepted: string | undefined;
let firstAttempt: Promise<void> | undefined;

/** Sends one request with the password. Until the proxy has accepted it once the others wait for that answer: many refusals at once can lock an account. */
export async function signIn<T extends { status: number }>(route: ProxyRoute, send: () => Promise<T>): Promise<T> {
  const { auth } = route;
  if (!auth) return send();
  const password = `${proxyOrigin({ scheme: route.kind, host: route.host, port: route.port })} ${basicAuthorization(auth)}`;
  while (accepted !== password && firstAttempt) await firstAttempt;
  if (proxyCredentialsRejected(route.host, route.port, auth)) throw refusedBy(route, 407);
  if (accepted === password) {
    const answer = await send();
    // It was changed at the proxy.
    if (answer.status === 407) accepted = undefined;
    return answer;
  }
  let answered = () => {};
  const attempt = new Promise<void>((resolve) => { answered = resolve; });
  firstAttempt = attempt;
  const end = () => {
    if (firstAttempt === attempt) firstAttempt = undefined;
    answered();
  };
  // Without an answer the next one tries.
  const timer = setTimeout(end, TUNNEL_TIMEOUT_MS);
  try {
    const answer = await send();
    if (answer.status === 407) markProxyCredentialsRejected(route.host, route.port, basicAuthorization(auth));
    else accepted = password;
    return answer;
  } finally {
    clearTimeout(timer);
    end();
  }
}

async function openTunnel(routes: ProxyDoorOptions["routes"], target: string, signal: AbortSignal): Promise<{ socket: Duplex; head: Buffer }> {
  const destination = parseAuthority(target);
  if (!destination) throw new DoorRefusal(400, "the requested address is not a host and a port");
  assertNotThisComputer(destination.host);
  let last: unknown = new Error("the proxy settings offer no route");
  for (const route of await routes(`https://${target}/`)) {
    try {
      if (route.kind === "direct") return { socket: await dial(destination.host, destination.port), head: Buffer.alloc(0) };
      const { status, socket, head } = await signIn(route, () => requestTunnel({ scheme: route.kind, host: route.host, port: route.port }, route.auth, target, signal));
      if (status >= 200 && status < 300) return { socket, head };
      socket.destroy();
      throw refusedBy(route, status);
    } catch (error) {
      // An answer is final; only a route that does not connect hands over to the next.
      if (error instanceof DoorRefusal || signal.aborted) throw error;
      last = route.kind === "direct" ? error : new Error(`the configured proxy ${proxyOrigin({ scheme: route.kind, host: route.host, port: route.port })} could not be reached`);
    }
  }
  throw last;
}

function dial(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(TUNNEL_TIMEOUT_MS, () => socket.destroy(new Error("the connection timed out")));
    socket.once("error", reject);
    socket.once("connect", () => { socket.setTimeout(0); resolve(socket); });
  });
}

/** One plain http request. Its body goes out once, so only the first route is tried. */
async function forward(routes: ProxyDoorOptions["routes"], request: http.IncomingMessage, response: http.ServerResponse, own: (socket: Duplex) => Duplex): Promise<void> {
  const url = /^http:\/\//iu.test(request.url ?? "") && URL.canParse(request.url ?? "") ? new URL(request.url ?? "") : undefined;
  if (!url) throw new DoorRefusal(400, "an absolute http address is required");
  assertNotThisComputer(url.hostname);
  const [route] = await routes(url.href);
  if (!route) throw new Error("the proxy settings offer no route");
  const headers = forwardedHeaders(request.rawHeaders, request.headers.connection);
  headers.push("Connection", "close");
  const target = route.kind === "direct"
    ? { host: url.hostname.replace(/^\[|\]$/gu, ""), port: url.port || 80, path: `${url.pathname}${url.search}` }
    : { host: route.host, port: route.port, path: url.href };
  if (route.kind !== "direct" && route.auth) headers.push("Proxy-Authorization", basicAuthorization(route.auth));
  const send = () => new Promise<{ status: number; answer: http.IncomingMessage }>((resolve, reject) => {
    const sent = (route.kind === "https" ? https : http).request({
      ...target, method: request.method, headers, setHost: false, agent: false,
      ...(route.kind === "https" && https.globalAgent.options.ca ? { ca: https.globalAgent.options.ca } : {}),
    });
    sent.once("socket", own);
    const gone = () => { sent.destroy(); reject(new Error("the program ended its request")); };
    if (response.destroyed) return void gone();
    response.once("close", gone);
    sent.once("error", reject);
    sent.once("response", (answer) => resolve({ status: answer.statusCode ?? 502, answer }));
    request.pipe(sent);
  });
  const { status, answer } = await (route.kind === "direct" ? send() : signIn(route, send));
  if (route.kind !== "direct" && status === 407) {
    answer.destroy();
    throw refusedBy(route, status);
  }
  response.writeHead(status, answer.statusMessage, forwardedHeaders(answer.rawHeaders, answer.headers.connection));
  // An answer cut short must not look complete.
  answer.once("error", () => response.destroy());
  answer.once("close", () => { if (!answer.complete) response.destroy(); });
  answer.pipe(response);
}
