import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { modelToolCall } from "./browser-execute-call.js";

export const MODEL = "remote-environment-model";
/** `begin` is said at once, `text` when it is there. */
export type Answer = { readonly begin?: string; readonly text: string | Promise<string>; readonly call?: readonly [name: string, args: Record<string, unknown>] };

/** Answers each message by its text, and knows whether the app still waits for the answer. */
export async function startModel(answers: Readonly<Record<string, Answer>>) {
  const asked = new Set<string>();
  const dropped = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const { messages = [], tools = [] } = JSON.parse(Buffer.concat(parts).toString("utf8")) as { messages?: { role: string; content: unknown }[]; tools?: unknown[] };
    const typed = JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)?.content ?? "");
    const name = tools.length === 0 ? undefined : Object.keys(answers).find((text) => typed.includes(text));
    const answer: Answer = (name === undefined ? undefined : answers[name]) ?? { text: "ok" };
    const send = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (name !== undefined) {
      asked.add(name);
      res.on("close", () => { if (!res.writableEnded) dropped.add(name); });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (answer.call && messages.at(-1)?.role !== "tool") {
      const call = modelToolCall(...answer.call, tools);
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null);
      send({}, "tool_calls");
    } else {
      if (answer.begin) send({ role: "assistant", content: answer.begin }, null);
      send({ role: "assistant", content: await answer.text }, null);
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    asked: (name: string) => asked.has(name),
    dropped: (name: string) => dropped.has(name),
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

export function later<T>() {
  let settle: (value: T) => void = () => undefined;
  const value = new Promise<T>((resolve) => { settle = resolve; });
  return { value, settle };
}
