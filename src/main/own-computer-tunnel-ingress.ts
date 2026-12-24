/** The only server behind the tunnel: loopback, three addresses, bytes in and bytes out. Nothing else of Ave is reachable here. */
import { createServer, type IncomingMessage } from "node:http";
import { createLogger } from "../lib/logger.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { TUNNEL_MESSAGE_MAX_BYTES } from "./own-computer-tunnel-messages.js";
import type { TunnelReceiver } from "./own-computer-tunnel-receiver.js";

const log = createLogger("own-computer-tunnel");

export const TUNNEL_PATH = "/ave/tunnel/v1/";
export const TUNNEL_CONTENT_TYPE = "application/octet-stream";
/** Strangers can fill these for as long as the way is open; paired computers then get no answer, and nothing else suffers. */
const MAX_CONNECTIONS = 64;

export interface TunnelIngress {
  readonly port: number;
  /** Until then, and after `refuse`, everybody hears 404. */
  accept(): void;
  /** Ends running requests too, but keeps the port. */
  refuse(): void;
  close(): Promise<void>;
}

export async function startTunnelIngress(receiver: Pick<TunnelReceiver, "pair" | "startSession" | "request">): Promise<TunnelIngress> {
  const actions = new Map<string | undefined, (message: Buffer) => Buffer | null | Promise<Buffer | null>>([
    [`${TUNNEL_PATH}pair`, receiver.pair],
    [`${TUNNEL_PATH}session`, receiver.startSession],
    [`${TUNNEL_PATH}message`, receiver.request],
  ]);
  const timeout = TOOL_TIMEOUT_POLICY.tailnetOwnComputerRequestMs;
  let isAccepting = false;
  const server = createServer({ headersTimeout: timeout, requestTimeout: timeout, connectionsCheckingInterval: 5_000 }, (req, res) => {
    const end = (status: number, body?: Buffer) => {
      if (res.destroyed) return;
      // What is left of a refused body is not read.
      const isRead = req.complete;
      res.writeHead(status, { "content-type": TUNNEL_CONTENT_TYPE, "cache-control": "no-store", "content-length": body?.length ?? 0, ...(isRead ? {} : { connection: "close" }) });
      res.end(body);
    };
    const action = req.method === "POST" && isAccepting ? actions.get(req.url) : undefined;
    if (action === undefined) {
      end(404);
      return;
    }
    const answer = async () => {
      // A body that breaks off is nothing to report: strangers can do that all day.
      const message = await readMessage(req).catch(() => undefined);
      if (message === undefined) return end(401);
      if (message === null) return end(413);
      const reply = await action(message);
      return reply === null ? end(401) : end(200, reply);
    };
    answer().catch((err: unknown) => {
      log.error({ err }, "a request through the tunnel failed");
      end(401);
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("tunnel-ingress-unavailable");
  return {
    port: address.port,
    accept() { isAccepting = true; },
    refuse() {
      isAccepting = false;
      server.closeAllConnections();
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** Null when it is larger than any message can be. */
function readMessage(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= TUNNEL_MESSAGE_MAX_BYTES) chunks.push(chunk);
      else {
        req.pause();
        resolve(null);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
