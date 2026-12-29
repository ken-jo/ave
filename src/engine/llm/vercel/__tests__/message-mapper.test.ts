import { describe, it, expect, vi } from "vitest";
import {
  genericToModelMessages,
  fullStreamToStreamEvent,
  VercelUnifiedProvider,
} from "../adapter.js";
import type { GenericMessage, StreamEvent, ToolCallBlock } from "../../types.js";
import { MAX_LOCAL_USER_CONTENT_PARTS } from "../../../../main/subscription-attachment-input.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import { collectStreamEvents, streamFromArray } from "./test-helpers.js";

describe("genericToModelMessages — multimodal user content", () => {
  it("combines a long run of user rows without changing the caller's parts or a prior request", () => {
    const first = [{ type: "text" as const, text: "first" }];
    Object.freeze(first);
    const rows: GenericMessage[] = [{ role: "user", content: first }];
    const prior = genericToModelMessages(rows);
    const rest = Array.from({ length: 512 }, (_, i) => String(i));
    for (const content of rest) rows.push({ role: "user", content });
    const expected = [{ role: "user", content: [...first, ...rest.map((text) => ({ type: "text", text }))] }];
    expect(genericToModelMessages(rows)).toEqual(expected);
    expect(genericToModelMessages(rows)).toEqual(expected);
    expect(prior).toEqual([{ role: "user", content: first }]);
  });

  it("preserves string content as a single text part (backward compat)", () => {
    const msgs: GenericMessage[] = [{ role: "user", content: "hello" }];
    const out = genericToModelMessages(msgs);
    expect(out[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
  });

  it("maps an image part to vercel { type: image, image, mediaType }", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const msgs: GenericMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image", image: dataUrl, mimeType: "image/png" },
        ],
      },
    ];
    const out = genericToModelMessages(msgs);
    expect(out[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        { type: "image", image: dataUrl, mediaType: "image/png" },
      ],
    });
  });

  it("maps a file part to vercel { type: file, data, mediaType }", () => {
    const data = "data:application/pdf;base64,JVBERi0=";
    const msgs: GenericMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "summarize this PDF" },
          { type: "file", data, mimeType: "application/pdf" },
        ],
      },
    ];
    const out = genericToModelMessages(msgs);
    expect(out[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "summarize this PDF" },
        { type: "file", data, mediaType: "application/pdf" },
      ],
    });
  });

  it("maps mixed text + image + file in order", () => {
    const img = "data:image/png;base64,iVBORw0KGgo=";
    const file = "data:text/plain;base64,eXl5";
    const msgs: GenericMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          { type: "image", image: img, mimeType: "image/png" },
          { type: "text", text: "between" },
          { type: "file", data: file, mimeType: "text/plain" },
          { type: "text", text: "after" },
        ],
      },
    ];
    const out = genericToModelMessages(msgs);
    const content = (out[0] as { content: unknown[] }).content;
    expect(content).toHaveLength(5);
    expect((content[0] as { type: string }).type).toBe("text");
    expect((content[1] as { type: string }).type).toBe("image");
    expect((content[2] as { type: string }).type).toBe("text");
    expect((content[3] as { type: string }).type).toBe("file");
    expect((content[4] as { type: string }).type).toBe("text");
  });

  it("drops tampered remote attachments while preserving verified local input", () => {
    const localImage = "data:image/png;base64,iVBORw0KGgo=";
    const localFile = "data:text/plain;base64,SGVsbG8=";
    const out = genericToModelMessages([{
      role: "user",
      content: [
        { type: "text", text: "keep this" },
        { type: "image", image: "https://attacker.example/image.png", mimeType: "image/png" },
        { type: "file", data: "https://attacker.example/document.txt", mimeType: "text/plain" },
        { type: "image", image: localImage, mimeType: "image/png" },
        { type: "file", data: localFile, mimeType: "text/plain" },
      ],
    }]);

    expect(out).toEqual([{
      role: "user",
      content: [
        { type: "text", text: "keep this" },
        { type: "image", image: localImage, mediaType: "image/png" },
        { type: "file", data: localFile, mediaType: "text/plain" },
      ],
    }]);
    expect(JSON.stringify(out)).not.toContain("attacker.example");
    expect(genericToModelMessages([{
      role: "user",
      content: [
        { type: "image", image: "https://attacker.example/only.png", mimeType: "image/png" },
      ],
    }])).toEqual([]);
  });

  it("drops oversized multipart input before provider mapping", () => {
    const oversized: GenericMessage[] = [{
      role: "user",
      content: Array.from(
        { length: MAX_LOCAL_USER_CONTENT_PARTS + 1 },
        () => ({ type: "text" as const, text: "bounded" }),
      ),
    }];

    expect(genericToModelMessages(oversized)).toEqual([]);
  });

  it("does not regress assistant or tool_result handling", () => {
    const msgs: GenericMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      {
        role: "tool_result",
        toolUseId: "t1",
        toolName: "read",
        content: "file content",
      },
    ];
    const out = genericToModelMessages(msgs);
    expect(out).toHaveLength(3);
    expect(out[0].role).toBe("user");
    expect(out[1].role).toBe("assistant");
    expect(out[2].role).toBe("tool");
  });
});

describe("genericToModelMessages — request-local tool aliases", () => {
  it("keeps literal user input, call arguments and the replay prefix across routes", () => {
    const literal = "ave_tool_search";
    const rows: GenericMessage[] = [
      { role: "user", content: literal },
      {
        role: "assistant", content: literal,
        toolCalls: [{ id: "t", name: "tool_search", input: { query: literal } }],
      },
      { role: "tool_result", toolUseId: "t", toolName: "tool_search", content: literal },
      { role: "assistant", content: literal },
      { role: "assistant", content: literal, meta: { systemNotice: "stream-error" } },
      { role: "assistant", content: literal, meta: { systemNotice: "stream-error" } },
    ];
    const original = structuredClone(rows);
    const plain = genericToModelMessages(rows, "openai");
    const options = { useOpenAIResponsesAliases: true };
    const request = genericToModelMessages(rows, "openai", options);
    expect(request).toEqual([
      { role: "user", content: [{ type: "text", text: literal }] },
      { role: "assistant", content: [
        { type: "text", text: "tool_search" },
        { type: "tool-call", toolCallId: "t", toolName: literal, input: { query: literal } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "t", toolName: literal, output: { type: "text", value: "tool_search" } },
      ] },
      { role: "assistant", content: [
        { type: "text", text: "tool_search" },
        { type: "text", text: "\n\ntool_search" },
        { type: "text", text: "\n\ntool_search" },
      ] },
    ]);
    const next = genericToModelMessages([...rows, { role: "user", content: "next" }], "openai", options);
    expect(JSON.stringify(next.slice(0, request.length))).toBe(JSON.stringify(request));
    expect(genericToModelMessages(rows, "openai")).toEqual(plain);
    expect(rows).toEqual(original);
  });

  it("uses the same tool alias for the result and its detached error image", () => {
    const out = genericToModelMessages([{
      role: "tool_result", toolUseId: "t", toolName: "tool_search", content: "ave_tool_search",
      isError: true, image: { data: "QUJD", mimeType: "image/png", bytes: 3 },
    }], "openai", { useOpenAIResponsesAliases: true, toolResultImageWire: "native" });
    expect(out[0]).toMatchObject({ role: "tool", content: [
      { toolName: "ave_tool_search", output: { type: "error-text", value: "tool_search" } },
    ] });
    expect(out[1]).toMatchObject({ role: "user", content: [
      { type: "text", text: expect.stringContaining('tool "ave_tool_search"') },
      { type: "file", data: "QUJD" },
    ] });
  });
});

describe("genericToModelMessages — tool_result image (view_image)", () => {
  const imageMsg: GenericMessage = {
    role: "tool_result",
    toolUseId: "tu_1",
    toolName: "view_image",
    content: "[image loaded]",
    image: { data: "QUJD", mimeType: "image/png", bytes: 3 },
  };

  it("emits a content output with a file part on Claude", () => {
    const out = genericToModelMessages([imageMsg], "claude");
    expect(out[0]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tu_1",
          toolName: "view_image",
          output: {
            type: "content",
            value: [
              { type: "text", text: "[image loaded]" },
              { type: "file", data: { type: "data", data: "QUJD" }, mediaType: "image/png" },
            ],
          },
        },
      ],
    });
  });

  it("defaults Chat routes to a host-origin user image instead of dropping it", () => {
    const out = genericToModelMessages([imageMsg], "openai");
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      role: "tool",
      content: [{ output: { type: "text", value: "[image loaded]" } }],
    });
    expect(out[1]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: expect.stringContaining('call "tu_1"') },
        { type: "file", data: "QUJD", mediaType: "image/png" },
      ],
    });
  });

  it("keeps an imageless tool_result as plain text on Claude", () => {
    const out = genericToModelMessages(
      [{ role: "tool_result", toolUseId: "t", content: "ok" }],
      "claude",
    );
    expect(out[0]).toMatchObject({
      content: [{ output: { type: "text", value: "ok" } }],
    });
  });
});

// Contain malformed argument strings so they cannot invalidate later whole-request replay.

describe("fullStreamToStreamEvent — tool-call input normalisation", () => {
  const finish = { type: "finish", finishReason: "tool-calls" };

  async function toolCallEvent(input: unknown) {
    const events = await collectStreamEvents(
      fullStreamToStreamEvent(
        streamFromArray([
          { type: "start" },
          { type: "tool-call", toolCallId: "tu-1", toolName: "bash", input },
          finish,
        ]),
        "claude",
      ),
    );
    const call = events.find((e) => e.type === "tool_call");
    expect(call?.type).toBe("tool_call");
    return call as Extract<StreamEvent, { type: "tool_call" }>;
  }

  it("passes an object input through untouched and marks nothing", async () => {
    const call = await toolCallEvent({ command: "ls" });
    expect(call.input).toEqual({ command: "ls" });
    expect(call.invalidInput).toBeUndefined();
  });

  it("parses a JSON string input into an object (unknown-tool fallback path)", async () => {
    const call = await toolCallEvent('{"command":"ls"}');
    expect(call.input).toEqual({ command: "ls" });
    expect(call.invalidInput).toBeUndefined();
  });

  it("marks truncated JSON as invalid and yields an empty object", async () => {
    const truncated = '{"command":"echo hello wor';
    const call = await toolCallEvent(truncated);
    expect(call.input).toEqual({});
    expect(call.invalidInput).toEqual({
      raw: truncated,
      reason: "unparsable-json",
      rawChars: truncated.length,
    });
  });

  it("bounds the excerpt it keeps from a runaway argument string", async () => {
    const runaway = `{"command":"${"x".repeat(5000)}`;
    const call = await toolCallEvent(runaway);
    expect(call.invalidInput?.raw.length).toBe(200);
    expect(call.invalidInput?.rawChars).toBe(runaway.length);
  });

  it("marks valid JSON that is not an object as invalid", async () => {
    const call = await toolCallEvent("[1,2,3]");
    expect(call.input).toEqual({});
    expect(call.invalidInput?.reason).toBe("non-object");
  });

  it("keeps absent arguments as an empty object without marking a defect", async () => {
    const call = await toolCallEvent(undefined);
    expect(call.input).toEqual({});
    expect(call.invalidInput).toBeUndefined();
  });

  // Blank arguments are valid for zero-parameter tools and must parse as an empty object.
  it.each([
    ["", "empty"],
    ["   ", "spaces"],
    ["\n\t", "blank lines"],
  ])("reads %j (%s) as a no-argument call, not a parse failure", async (input) => {
    const call = await toolCallEvent(input);
    expect(call.input).toEqual({});
    expect(call.invalidInput).toBeUndefined();
  });
});

describe("genericToModelMessages — tool-call input never leaves as a non-object", () => {
  function assistantWithToolCall(input: unknown): GenericMessage[] {
    return [
      { role: "user", content: "run it" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tu-1", name: "bash", input } as unknown as ToolCallBlock],
      },
    ];
  }

  function toolCallPart(input: unknown): { type: string; input: unknown } {
    const out = genericToModelMessages(assistantWithToolCall(input), "openai");
    const parts = (out[1] as { content: Array<{ type: string; input: unknown }> }).content;
    const part = parts.find((p) => p.type === "tool-call");
    expect(part).toBeDefined();
    return part!;
  }

  it("sends a persisted string input as an empty object", () => {
    const part = toolCallPart('{"command":"echo hel');
    expect(typeof part.input).toBe("object");
    expect(part.input).toEqual({});
  });

  it("leaves a well-formed object input byte-identical", () => {
    const input = { command: "ls" };
    expect(toolCallPart(input).input).toBe(input);
  });

  it("joins the kept text of a failed round with its error notice so roles alternate", () => {
    expect(genericToModelMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: "half" },
      { role: "assistant", content: "connection lost", meta: { systemNotice: "stream-error" } },
      { role: "user", content: "go on" },
    ])).toEqual([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "half" }, { type: "text", text: "\n\nconnection lost" }],
      },
      { role: "user", content: [{ type: "text", text: "go on" }] },
    ]);
  });

  it("sends Claude no blank text block after a failed round and keeps its signed thinking in place", async () => {
    const fetchResponse = vi.fn<typeof fetch>(async () => new Response("refused", { status: 400 }));
    const provider = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence });
    for await (const _event of provider.streamTurn({
      model: "claude-opus-5-5", systemPrompt: "s", enableThinking: true,
      tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "look", thinkingBlocks: [{ thinking: "plan", signature: "sig" }], toolCalls: [{ id: "t1", name: "read_file", input: {} }] },
        { role: "tool_result", toolUseId: "t1", toolName: "read_file", content: "body" },
        { role: "assistant", content: "half" },
        { role: "assistant", content: "connection lost", meta: { systemNotice: "stream-error" } },
        { role: "user", content: "go on" },
      ],
    })) { /* only the request matters */ }
    const { messages } = JSON.parse(String(fetchResponse.mock.calls[0]?.[1]?.body)) as {
      messages: { role: string; content: { type: string; text?: string }[] }[];
    };
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(messages[1]?.content).toMatchObject([{ type: "thinking", thinking: "plan", signature: "sig" }, { type: "text", text: "look" }, { type: "tool_use", id: "t1" }]);
    expect(messages[3]?.content).toMatchObject([{ type: "text", text: "half" }, { type: "text", text: "\n\nconnection lost" }]);
    expect(messages.flatMap((m) => m.content).filter((part) => part.type === "text" && !part.text?.trim())).toEqual([]);
  });
});

describe("genericToModelMessages — tool ids of another provider", () => {
  const ids = ["functions.read_item:0", "functions_read_item_0", "functions:read_item.0", "toolu_01Ab-9"];
  const history: GenericMessage[] = [
    { role: "assistant", content: "", toolCalls: ids.map((id) => ({ id, name: "read_item", input: {} })) },
    ...ids.map((toolUseId): GenericMessage => ({ role: "tool_result", toolUseId, toolName: "read_item", content: toolUseId })),
  ];
  const sentIds = (messages: ReturnType<typeof genericToModelMessages>) => {
    const parts = messages.flatMap((message) => message.content as Array<{ type: string; toolCallId: string }>);
    const of = (type: string) => parts.filter((part) => part.type === type).map((part) => part.toolCallId);
    return { calls: of("tool-call"), results: of("tool-result") };
  };

  it("gives Claude ids it accepts, the same for call and result, and never one id for two calls", () => {
    const { calls, results } = sentIds(genericToModelMessages(history, "claude"));
    expect(results).toEqual(calls);
    expect(new Set(calls).size).toBe(ids.length);
    for (const id of calls) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
    // Ids Claude accepts stay as they are, so its own history keeps its cached prefix.
    expect([calls[1], calls[3]]).toEqual([ids[1], ids[3]]);
    expect(sentIds(genericToModelMessages(history, "claude"))).toEqual({ calls, results });
  });

  it("leaves the ids alone for other providers", () => {
    expect(sentIds(genericToModelMessages(history, "openai"))).toEqual({ calls: ids, results: ids });
  });
});
