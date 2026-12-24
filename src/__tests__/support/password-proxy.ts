// A proxy that lets nothing through without its password, and a target that records who reaches it.
import http from "node:http";
import net, { type AddressInfo } from "node:net";

export const PROXY_USER = { username: "someone", password: "s3cret" };

async function listen(server: http.Server) {
  // `closeAllConnections` leaves tunnels open.
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); }),
  };
}

/** Requests that came through the proxy carry `via`; the rest reached the target directly. */
export async function recordingTarget() {
  const direct: string[] = [];
  const proxied: string[] = [];
  const server = http.createServer((request, response) => {
    (request.headers.via === undefined ? direct : proxied).push(`${request.method} ${request.url}`);
    response.end("target");
  });
  return { ...await listen(server), direct, proxied };
}

/** Sends everything to `targetPort`, whatever host was asked for. `asked` has one entry per request: what it sent as its password. */
export async function passwordProxy(targetPort: number, accepts: { username: string; password: string } = PROXY_USER, refusesAfterMs = 0) {
  const state = { authorization: `Basic ${Buffer.from(`${accepts.username}:${accepts.password}`).toString("base64")}` };
  const asked: Array<{ url: string; carried: "none" | "right" | "wrong" }> = [];
  const admitted = (request: http.IncomingMessage) => {
    const sent = request.headers["proxy-authorization"];
    const carried = sent === undefined ? "none" : sent === state.authorization ? "right" : "wrong";
    asked.push({ url: request.url ?? "", carried });
    return carried === "right";
  };
  const server = http.createServer((request, response) => {
    if (!admitted(request)) {
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="proxy"', "content-length": 0 }).end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://target.test");
    const { "proxy-authorization": _password, "proxy-connection": _connection, ...headers } = request.headers;
    const forward = http.request({ host: "127.0.0.1", port: targetPort, method: request.method, path: `${url.pathname}${url.search}`, headers: { ...headers, via: "1.1 test" } }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    forward.on("error", () => response.writeHead(502).end());
    request.pipe(forward);
  });
  server.on("connect", (request, socket) => {
    socket.on("error", () => undefined);
    if (!admitted(request)) {
      setTimeout(() => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\n\r\n'), refusesAfterMs);
      return;
    }
    const upstream = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 OK\r\n\r\n"); socket.pipe(upstream).pipe(socket); });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  return { ...await listen(server), asked, accept: (password: string) => { state.authorization = `Basic ${Buffer.from(`${accepts.username}:${password}`).toString("base64")}`; } };
}

/** A proxy that answers nobody until `answer` is called. */
export async function silentProxy() {
  const sockets = new Set<net.Socket>();
  /** The connections that have sent a request. */
  const asking = new Set<net.Socket>();
  let answering = false;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", () => { asking.add(socket); if (answering) socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"); });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return {
    sockets, asking, port: (server.address() as net.AddressInfo).port, answer: () => { answering = true; },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); }),
  };
}

/** The proxy setting as the settings service answers it, in memory. */
export function proxySettingFake(port: number, password: string | null = PROXY_USER.password) {
  const listeners = new Set<() => void>();
  const origin = `http://127.0.0.1:${port}`;
  const state = {
    setting: { mode: "manual" as "system" | "manual", manualUrl: origin, bypass: "", resolvesNames: false, widenedFrom: null },
    password,
  };
  return {
    state,
    changed: () => { for (const listener of listeners) listener(); },
    get: () => structuredClone(state.setting),
    getSecret: async () => state.password === null ? null : JSON.stringify({ username: PROXY_USER.username, password: state.password, origin }),
    onChanged: (_key: "upstreamProxy", listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
