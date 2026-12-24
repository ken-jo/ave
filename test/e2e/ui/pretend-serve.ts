import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { createTestAuthority } from "../../../src/marketplace/__tests__/fixtures/test-certificates.js";

/** Plays Tailscale Serve of the computer `host`: names the caller's account, and the page comes from that computer's own address.
 * With `tls` it answers under a certificate made for this run, as a window that keeps the real address needs it. */
export async function startServe({ to, host, login, tls = false }: { readonly to: number; readonly host: string; readonly login: string; readonly tls?: boolean }) {
  const sockets = new Set<Socket>();
  const down = { now: false };
  const pass = (req: IncomingMessage, res: ServerResponse) => {
    if (down.now) return void req.socket.destroy();
    const headers = { ...req.headers, host, "tailscale-user-login": login };
    if (!tls && headers.origin !== undefined) headers.origin = `https://${host}`;
    const forwarded = httpRequest({ port: to, host: "127.0.0.1", path: req.url, method: req.method, headers }, (answer: IncomingMessage) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    forwarded.on("error", () => res.destroy());
    res.on("close", () => forwarded.destroy());
    req.pipe(forwarded);
  };
  const server = tls ? createTlsServer(createTestAuthority().issue([host]), pass) : createServer(pass);
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `${tls ? "https" : "http"}://127.0.0.1:${port}`,
    cutLine() {
      down.now = true;
      for (const socket of sockets) socket.destroy();
    },
    mend() { down.now = false; },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
