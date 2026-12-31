import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hasExactKeys, isRecord } from "../../../src/shared/is-record.js";
import { modelToolCall } from "./browser-execute-call.js";

/** One model turn: call a tool (a browser action is sent as its one-call browser_execute script), answer with text, or reject the request. */
export type ScriptedStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { error: { status: number; code: string; message: string; metadata?: Record<string, string> } };

type ScriptedRequestMessage = { role: string; content: unknown; tool_call_id?: string };

// Keep assertions on the complete original payload, including any unintended write content.
// Only unwrap the exact one-item response for a call this fixture converted. requests() keeps the raw wire.
function resultText(message: ScriptedRequestMessage, grouped: ReadonlySet<string>): string {
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  if (!message.tool_call_id || !grouped.has(message.tool_call_id)) return text;
  let result: unknown;
  try { result = JSON.parse(text); } catch { return text; }
  if (!isRecord(result) || !hasExactKeys(result, ["items"]) || !Array.isArray(result.items) || result.items.length !== 1) return text;
  const [item] = result.items;
  return isRecord(item) && hasExactKeys(item, ["index", "ok", "content"]) && item.index === 0 &&
    typeof item.ok === "boolean" && typeof item.content === "string" ? item.content : text;
}

export interface ScriptedModel {
  model: string;
  baseUrl: string;
  /** Tool results in script order, with single-item file envelopes removed. */
  toolResults(): string[];
  /** Messages in each request that offered tools, in dispatch order. */
  requests(): readonly (readonly ScriptedRequestMessage[])[];
  /** The tool list of each of those requests, as sent. */
  toolLists(): string[];
  close(): Promise<void>;
}

/**
 * A loopback OpenAI-compatible endpoint that plays a fixed script, so a spec drives REAL tool calls
 * (real permission decisions, real tool results, real cards) without a network model.
 * The step is chosen by how many tool results the request already carries, so a retried or repeated
 * request gets the same answer. Requests that offer no tools (titles, summaries) get a short text.
 */
export async function startScriptedModel(steps: readonly (ScriptedStep | Promise<ScriptedStep>)[], model = "scripted-e2e-model"): Promise<ScriptedModel> {
  const toolResults: string[] = [];
  const grouped = new Set<string>();
  const requests: ScriptedRequestMessage[][] = [];
  const toolLists: string[] = [];
  const send = (response: ServerResponse, delta: Record<string, unknown>, finish: string | null) => {
    response.write(`data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0,
      model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  };
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: ScriptedRequestMessage[]; tools?: unknown[];
    };
    const messages = body.messages ?? [];
    if (body.tools?.length) {
      requests.push(messages);
      toolLists.push(JSON.stringify(body.tools));
    }
    const results = messages.filter((message) => message.role === "tool")
      .map((message) => resultText(message, grouped));
    if (body.tools?.length && results.length > toolResults.length) toolResults.splice(0, toolResults.length, ...results);
    const step: ScriptedStep = !body.tools?.length ? { text: "ok" } : await (steps[results.length] ?? { text: "Done." });
    if ("error" in step) {
      const { status, code, message, metadata } = step.error;
      response.writeHead(status, { "content-type": "application/json" });
      // `metadata` carries a gateway's upstream detail, as OpenRouter sends it.
      response.end(JSON.stringify({ error: { code, message, ...(metadata ? { metadata } : {}) } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if ("tool" in step) {
      const call = modelToolCall(step.tool, step.args, body.tools);
      const id = `scripted-call-${results.length}`;
      if (call.name !== step.tool && Array.isArray(call.args.items)) grouped.add(id);
      else grouped.delete(id);
      send(response, { role: "assistant", tool_calls: [{ index: 0, id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null);
      send(response, {}, "tool_calls");
    } else {
      send(response, { role: "assistant", content: step.text }, null);
      send(response, {}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    model,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    toolResults: () => [...toolResults],
    requests: () => [...requests],
    toolLists: () => [...toolLists],
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
