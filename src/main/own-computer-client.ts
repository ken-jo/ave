import type { IncomingHttpHeaders } from "node:http";
import { Agent, request } from "node:https";
import { A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER } from "../shared/a2a-wire.js";
import { isRecord } from "../shared/is-record.js";
import { isTailnetWebOrigin } from "../shared/tailnet-web-origin.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { SendToOwnComputer } from "./own-computer-sender.js";
import { TUNNEL_CONTENT_TYPE, TUNNEL_PATH } from "./own-computer-tunnel-ingress.js";
import type { PostToTunnel } from "./own-computer-tunnel-sender.js";
import type { PeerAnswer, PeerRequest } from "./own-computer-way.js";

const MAX_ANSWER_BYTES = 64 * 1024;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** Straight to the other computer: its own agent, so no web proxy, no kept connection, and no redirect is followed. */
async function post(url: string, payload: Buffer, headers: Readonly<Record<string, string>>, method: PeerRequest["method"] = "POST"): Promise<Answer | null> {
  const agent = new Agent({ keepAlive: false });
  try {
    return await new Promise((resolve, reject) => {
      const req = request(url, {
        method,
        agent,
        signal: AbortSignal.timeout(TOOL_TIMEOUT_POLICY.tailnetOwnComputerRequestMs),
        headers: { ...headers, "content-length": payload.length },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) req.destroy(new Error("own-computer-answer-too-large"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end(payload);
    });
  } catch {
    return null;
  } finally {
    agent.destroy();
  }
}

/** Null when no usable answer came in time, which is also all one sees of a computer that is frozen. */
export async function requestOwnComputer(origin: string, { method, path, body }: PeerRequest, key?: string): Promise<(PeerAnswer & { readonly body: Record<string, unknown> }) | null> {
  if (!isTailnetWebOrigin(origin)) return null;
  const answer = await post(`${origin}${path}`, Buffer.from(method === "GET" ? "" : JSON.stringify(body)), {
    "content-type": "application/json",
    [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION,
    ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
  }, method);
  if (answer === null) return null;
  try {
    const parsed: unknown = JSON.parse(answer.body.toString("utf8"));
    return isRecord(parsed) ? { status: answer.status, body: parsed } : null;
  } catch {
    return null;
  }
}

export const sendToOwnComputer: SendToOwnComputer = (origin, path, body, key) =>
  requestOwnComputer(origin, { method: "POST", path: `/tailnet/v4/peers/${path}`, body }, key);

/** ngrok's documented error for an address at which no tunnel runs. */
const NOTHING_OPEN = "ERR_NGROK_3200";

export const postToTunnel: PostToTunnel = async (origin, action, body) => {
  // The second header is the documented way for a program past the page the tunnel service shows to browsers.
  const answer = await post(`${origin}${TUNNEL_PATH}${action}`, body, { "content-type": TUNNEL_CONTENT_TYPE, "ngrok-skip-browser-warning": "1" });
  if (answer?.status === 404 && (answer.headers["ngrok-error-code"] === NOTHING_OPEN || answer.body.includes(NOTHING_OPEN))) return "gone";
  // Any other type comes from the tunnel service and not from the other computer.
  return answer?.headers["content-type"] === TUNNEL_CONTENT_TYPE ? answer : null;
};
