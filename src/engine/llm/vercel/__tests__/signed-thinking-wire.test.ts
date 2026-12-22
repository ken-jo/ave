// Signed thinking from the provider's own stream bytes, through the installed SDK, back into the next request.
import { describe, expect, it, vi } from "vitest";
import { VercelUnifiedProvider } from "../adapter.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import type { GenericMessage, StreamEvent, StreamTurnParams } from "../../types.js";
import { collectStreamEvents as collect } from "./test-helpers.js";

type Block = Record<string, unknown> & { type: string };
type Body = { system: unknown; tools: unknown; messages: Array<{ role: string; content: Block[] }> };

const thinking = (text: string, signature: string): Block => ({ type: "thinking", thinking: text, signature });
const redacted = (data: string): Block => ({ type: "redacted_thinking", data });
const text = (value: string): Block => ({ type: "text", text: value });
const call = (id: string): Block => ({ type: "tool_use", id, name: "read_file", input: { path: id } });

/** The Messages API event order: the signature is a `signature_delta` just before its block stops. */
function sse(blocks: Block[], options: { cutAfterBlocks?: boolean } = {}): Response {
  const events: Array<Record<string, unknown> & { type: string }> = [{
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
  }];
  blocks.forEach((block, index) => {
    const delta = (value: Record<string, unknown>) => events.push({ type: "content_block_delta", index, delta: value });
    const start = block.type === "thinking" ? { type: "thinking", thinking: "", signature: "" }
      : block.type === "text" ? { type: "text", text: "" }
      : block.type === "tool_use" ? { ...block, input: {} } : block;
    events.push({ type: "content_block_start", index, content_block: start });
    if (block.type === "thinking") {
      for (const piece of String(block.thinking).match(/.{1,5}/gsu) ?? [""]) delta({ type: "thinking_delta", thinking: piece });
      if (block.signature) delta({ type: "signature_delta", signature: block.signature });
    } else if (block.type === "text") delta({ type: "text_delta", text: block.text });
    else if (block.type === "tool_use") delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) });
    events.push({ type: "content_block_stop", index });
  });
  if (!options.cutAfterBlocks) {
    events.push({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" });
  }
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function exchange(messages: GenericMessage[], response: Response, overrides: Partial<StreamTurnParams> = {}): Promise<{ body: Body; events: StreamEvent[] }> {
  const fetchResponse = vi.fn<typeof fetch>(async () => response);
  const provider = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence });
  const events = await collect(provider.streamTurn({
    model: "claude-opus-5-5", systemPrompt: "Return the result.", messages, enableThinking: true, streamSmoothing: "word",
    tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    ...overrides,
  }));
  return { body: JSON.parse(String(fetchResponse.mock.calls[0]?.[1]?.body)) as Body, events };
}

/** The rows the conversation loop stores for one tool round. */
function roundRows(events: StreamEvent[]): GenericMessage[] {
  const calls = events.flatMap((event) => event.type === "tool_call" ? [{ id: event.id, name: event.name, input: event.input }] : []);
  const done = events.find((event) => event.type === "message_complete");
  return [
    {
      role: "assistant",
      content: events.map((event) => event.type === "text_delta" ? event.text : "").join(""),
      toolCalls: calls,
      ...(done?.type === "message_complete" && done.thinkingBlocks ? { thinkingBlocks: done.thinkingBlocks } : {}),
    },
    ...calls.map(({ id, name }): GenericMessage => ({ role: "tool_result", toolUseId: id, toolName: name, content: `result of ${id}` })),
  ];
}

const withoutMarkers = <T>(value: T): T => JSON.parse(JSON.stringify(value, (key, child: unknown) => key === "cache_control" ? undefined : child)) as T;
const USER: GenericMessage = { role: "user", content: "Open the reports." };

async function replayed(blocks: Block[], overrides: Partial<StreamTurnParams> = {}): Promise<Block[]> {
  const { events } = await exchange([USER], sse(blocks));
  const { body } = await exchange([USER, ...roundRows(events)], sse([text("done")]), overrides);
  return withoutMarkers(body.messages[1]?.content ?? []);
}

describe("signed thinking between tool rounds", () => {
  it.each([
    ["a signed block", [thinking("weigh the two options", "sig-1"), call("toolu_1")]],
    ["a block whose text is omitted", [thinking("", "sig-1"), call("toolu_1")]],
    ["a redacted block among signed ones", [thinking("first", "sig-1"), redacted("ENCRYPTED"), thinking("second", "sig-2"), call("toolu_1")]],
    ["blocks interleaved with text", [thinking("plan", "sig-1"), text("I will read it."), thinking("which one", "sig-2"), text(" Now."), call("toolu_1")]],
    ["blocks interleaved with calls", [thinking("plan", "sig-1"), call("toolu_1"), thinking("and the other", "sig-2"), call("toolu_2")]],
    ["text before the first block", [text("Let me see."), thinking("plan", "sig-1"), call("toolu_1")]],
  ])("sends %s back exactly as the response had it", async (_label, blocks) => {
    expect(await replayed(blocks)).toEqual(blocks);
  });

  it("keeps the blocks when the model changes in the middle of the conversation", async () => {
    const blocks = [thinking("plan", "sig-1"), call("toolu_1")];
    expect(await replayed(blocks, { model: "claude-sonnet-5-5" })).toEqual(blocks);
  });

  it("replays no thinking from a response with an unsigned block, since a gap invalidates the rest", async () => {
    expect(await replayed([thinking("plan", "sig-1"), thinking("unsigned", ""), call("toolu_1")])).toEqual([call("toolu_1")]);
  });

  it("replays no thinking after blank text, which would go back as a block the provider rejects", async () => {
    expect(await replayed([text("\n\n"), thinking("plan", "sig-1"), text("I will read it."), call("toolu_1")]))
      .toEqual([text("\n\nI will read it."), call("toolu_1")]);
  });

  it("hands over no thinking from a stream that stopped after a signed block", async () => {
    const { events } = await exchange([USER], sse([thinking("plan", "sig-1"), text("Partial")], { cutAfterBlocks: true }));
    expect(events.some((event) => event.type === "reasoning_delta")).toBe(true);
    expect(events.some((event) => event.type === "message_complete")).toBe(false);
  });

  it("puts every block of a ten-step turn after exactly what it was produced after", async () => {
    let rows: GenericMessage[] = [USER];
    let expected: Body["messages"] | undefined;
    for (let step = 0; step <= 10; step++) {
      const response = [thinking(`step ${step}`, `sig-${step}`), call(`toolu_${step}`)];
      const { body, events } = await exchange(rows, sse(response));
      const sent = withoutMarkers(body.messages);
      if (expected) expect(sent.slice(0, expected.length)).toEqual(expected);
      expect(sent.flatMap((message) => message.content).filter((block) => block.type === "thinking")).toHaveLength(step);
      expected = [...sent, { role: "assistant", content: response }];
      rows = [...rows, ...roundRows(events)];
    }
  });
});
