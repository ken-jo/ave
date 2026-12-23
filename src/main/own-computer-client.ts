import { Agent, request } from "node:https";
import { isRecord } from "../shared/is-record.js";
import { isTailnetWebOrigin } from "../shared/tailnet-web-origin.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { SendToOwnComputer } from "./own-computer-sender.js";

const MAX_ANSWER_BYTES = 64 * 1024;

/** Straight to the other computer: its own agent, so no web proxy, no kept connection, and no redirect is followed. */
export const sendToOwnComputer: SendToOwnComputer = async (origin, path, body, key) => {
  if (!isTailnetWebOrigin(origin)) return null;
  const agent = new Agent({ keepAlive: false });
  try {
    return await new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = request(`${origin}/tailnet/v4/peers/${path}`, {
        method: "POST",
        agent,
        signal: AbortSignal.timeout(TOOL_TIMEOUT_POLICY.tailnetOwnComputerRequestMs),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) req.destroy(new Error("own-computer-answer-too-large"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(isRecord(parsed) ? { status: res.statusCode ?? 0, body: parsed } : null);
          } catch { resolve(null); }
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  } catch {
    return null;
  } finally {
    agent.destroy();
  }
};
