// Cache only reusable prefixes, respect breakpoint limits, and preserve role alternation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forbidAmbientFetch } from "../../../../__tests__/support/network-fetch-stubs.js";
import type { LLMVendor } from "../../../../shared/llm-vendor-defaults.js";
import { VercelUnifiedProvider } from "../adapter.js";
import type { GenericMessage, StreamTurnParams } from "../../types.js";
import { projectHostParts } from "../../../turn/host-parts.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";

const TOOLS: NonNullable<StreamTurnParams["tools"]> = [
  { name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: {} } },
  { name: "list_files", description: "List files", inputSchema: { type: "object", properties: {} } },
];

const TURN_CONTEXT = "<turn-context>\nTime: 2026-10-15T09:30+09:00\n</turn-context>";

const USER: GenericMessage = { role: "user", content: "Open the report." };

// The turn's user row as stored once its opening round wrote the turn context into it.
const STAMPED_USER: GenericMessage = { ...USER, meta: { hostParts: [TURN_CONTEXT] } };

const OPENING_ROUND: GenericMessage[] = projectHostParts([STAMPED_USER]);

const TOOL_ROUND: GenericMessage[] = [
  USER,
  { role: "assistant", content: "", toolCalls: [{ id: "toolu_01", name: "read_file", input: {} }] },
  { role: "tool_result", toolUseId: "toolu_01", toolName: "read_file", content: "report body" },
];

async function sentWire(
  vendor: LLMVendor,
  model: string,
  overrides: Partial<StreamTurnParams> = {},
  baseUrl?: string,
): Promise<string> {
  const fetchResponse = vi.fn<typeof fetch>(async () => new Response("refused", { status: 400 }));
  const provider = new VercelUnifiedProvider(vendor, "fixture-key", baseUrl, fetchResponse, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of provider.streamTurn({
    model,
    systemPrompt: "Return the result.",
    messages: TOOL_ROUND,
    tools: TOOLS,
    enableThinking: false,
    promptCacheKey: "session-fixture",
    ...overrides,
  })) {
  }
  expect(fetchResponse).toHaveBeenCalled();
  return String(fetchResponse.mock.calls[0]![1]!.body);
}

async function sentBody(...args: Parameters<typeof sentWire>): Promise<Record<string, unknown>> {
  return JSON.parse(await sentWire(...args)) as Record<string, unknown>;
}

type Block = Record<string, unknown>;

function messageBlocks(body: Record<string, unknown>): Block[][] {
  return (body.messages as Array<{ content: Block[] | string }>).map((m) =>
    typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content,
  );
}

function countBreakpoints(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + countBreakpoints(v), 0);
  if (value === null || typeof value !== "object") return 0;
  let n = "cache_control" in value ? 1 : 0;
  for (const v of Object.values(value)) n += countBreakpoints(v);
  return n;
}

function roles(body: Record<string, unknown>): string[] {
  return (body.messages as Array<{ role: string }>).map((m) => m.role);
}

describe("prompt-prefix cache breakpoints", () => {
  beforeEach(forbidAmbientFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks the last tool, the system block and the two newest messages on a tool round", async () => {
    const body = await sentBody("claude", "claude-haiku-4-5");
    const tools = body.tools as Block[];
    expect(tools.map((t) => t.cache_control)).toEqual([undefined, { type: "ephemeral" }]);
    const system = body.system as Block[];
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ text: "Return the result.", cache_control: { type: "ephemeral" } });

    const blocks = messageBlocks(body).flat();
    const marked = blocks.filter((b) => b.cache_control !== undefined);
    // VS Code's placement: the last block of the tool round's assistant message and of the tool result message.
    expect(marked).toEqual([
      expect.objectContaining({ type: "tool_use", id: "toolu_01" }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_01" }),
    ]);
    expect(countBreakpoints(body)).toBe(4);
  });

  it("puts the stored turn context inside the user message and caches it with the row", async () => {
    const body = await sentBody("claude", "claude-haiku-4-5", { messages: OPENING_ROUND });
    expect(roles(body)).toEqual(["user"]);
    const [blocks] = messageBlocks(body) as [Block[]];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ text: "Open the report." });
    expect(blocks[0]!.cache_control).toBeUndefined();
    expect(blocks[1]).toMatchObject({ type: "text", text: TURN_CONTEXT, cache_control: { type: "ephemeral" } });
  });

  it("repeats the opening round's user message, turn context included, on the next round", async () => {
    const opening = await sentBody("claude", "claude-haiku-4-5", { messages: OPENING_ROUND });
    const next = await sentBody("claude", "claude-haiku-4-5", {
      messages: projectHostParts([STAMPED_USER, ...TOOL_ROUND.slice(1)]),
    });
    const [openingUser] = messageBlocks(opening) as [Block[]];
    const [nextUser] = messageBlocks(next) as [Block[]];
    const strip = ({ cache_control: _c, ...rest }: Block) => rest;
    expect(nextUser.map(strip)).toEqual(openingUser.map(strip));
    expect(opening.system).toEqual(next.system);
    expect(opening.tools).toEqual(next.tools);
  });

  it("marks one block per provider message when many tool results share it", async () => {
    const calls = Array.from({ length: 12 }, (_, i) => ({ id: `toolu_${String(i).padStart(2, "0")}`, name: "read_file", input: {} }));
    const body = await sentBody("claude", "claude-haiku-4-5", {
      messages: [
        USER,
        { role: "assistant", content: "", toolCalls: calls },
        ...calls.map((c) => ({ role: "tool_result" as const, toolUseId: c.id, toolName: "read_file", content: "x" })),
      ],
    });
    const marked = messageBlocks(body).flat().filter((b) => b.cache_control !== undefined);
    expect(marked).toEqual([
      expect.objectContaining({ type: "tool_use", id: "toolu_11" }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_11" }),
    ]);
    expect(countBreakpoints(body)).toBe(4);
  });

  it("never exceeds four breakpoints on a long conversation", async () => {
    const body = await sentBody("claude", "claude-haiku-4-5", {
      messages: [
        ...TOOL_ROUND,
        { role: "assistant", content: "Read it." },
        { role: "user", content: "Now summarize." },
        { role: "assistant", content: "", toolCalls: [{ id: "toolu_02", name: "list_files", input: {} }] },
        { role: "tool_result", toolUseId: "toolu_02", toolName: "list_files", content: "a b" },
      ],
    });
    expect(countBreakpoints(body)).toBe(4);
  });

  it("marks a plain user turn", async () => {
    const body = await sentBody("claude", "claude-haiku-4-5", {
      messages: [{ role: "user", content: "Hello." }],
      tools: undefined,
    });
    const blocks = messageBlocks(body).flat();
    expect(blocks[blocks.length - 1]).toMatchObject({ text: "Hello.", cache_control: { type: "ephemeral" } });
    expect(body.tools).toBeUndefined();
    expect(countBreakpoints(body)).toBe(2);
  });

  it("caches trailing schedule runs like any other row, so the next request hits their prefix", async () => {
    const run = (id: string): GenericMessage => ({ role: "user", content: `<ave-schedule-result>run ${id}</ave-schedule-result>`,
      meta: { requestOnly: true, scheduleRunId: id } });
    const body = await sentBody("claude", "claude-haiku-4-5", {
      messages: [USER, { role: "assistant", content: "Scheduled." }, run("1"), run("2")],
    });
    const marked = messageBlocks(body).flat().filter((b) => b.cache_control !== undefined);
    // The trailing runs merge into one user message; its last block carries the tail mark.
    expect(marked.at(-1)).toMatchObject({ text: "<ave-schedule-result>run 2</ave-schedule-result>" });
    expect(countBreakpoints(body)).toBe(4);
  });

  it("never puts a breakpoint on a trailing assistant row with reasoning", async () => {
    const body = await sentBody("claude", "claude-sonnet-4-5", {
      enableThinking: true,
      thinkingBudgetTokens: 2_000,
      outputTokenLimit: 8_000,
      messages: [
        { role: "user", content: "Continue the analysis." },
        {
          role: "assistant",
          content: "",
          thinkingBlocks: [{ thinking: "Working through it.", signature: "sig-fixture" }],
        },
      ],
    });
    const blocks = messageBlocks(body).flat();
    expect(blocks.filter((b) => b.type === "thinking" || b.type === "redacted_thinking")
      .some((b) => b.cache_control !== undefined)).toBe(false);
    const marked = blocks.filter((b) => b.cache_control !== undefined);
    expect(marked).toEqual([expect.objectContaining({ type: "text", text: "Continue the analysis." })]);
  });

  it("marks the shared part of the system prompt apart from the project's instructions, within four marks", async () => {
    const project = "\n\n<ave-project-agents-context source=\"one\" trust=\"project-provided\">\nUse tabs.\n</ave-project-agents-context>";
    const body = await sentBody("claude", "claude-haiku-4-5", { systemPrompt: `Return the result.${project}` });
    expect(body.system).toEqual([
      { type: "text", text: "Return the result.", cache_control: { type: "ephemeral" } },
      { type: "text", text: project, cache_control: { type: "ephemeral" } },
    ]);
    // The tools come before the system blocks, so the first system mark covers them.
    expect(countBreakpoints(body.tools)).toBe(0);
    expect(countBreakpoints(body)).toBe(4);
  });

  it("puts no breakpoint on an empty system prompt", async () => {
    const body = await sentBody("claude", "claude-haiku-4-5", { systemPrompt: "", tools: undefined });
    expect(countBreakpoints(body.system ?? [])).toBe(0);
  });
});

describe("stored host text never adds a consecutive user message", () => {
  beforeEach(forbidAmbientFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const nudgedAfterReply: GenericMessage[] = projectHostParts(
    [USER, { role: "assistant", content: "Thinking it over.", meta: { hostParts: ["Continue."] } }],
  );

  it.each([
    ["claude", "claude-haiku-4-5", undefined],
    ["openai", "gpt-4o", undefined],
    ["openai-compatible", "local-model", "https://provider.invalid/v1"],
  ] as const)("%s keeps roles alternating", async (vendor, model, baseUrl) => {
    for (const messages of [OPENING_ROUND, nudgedAfterReply, projectHostParts([{ ...USER, meta: { hostParts: [TURN_CONTEXT, "Continue."] } }])]) {
      const body = await sentBody(vendor, model, { messages, tools: undefined }, baseUrl);
      const sent = roles(body).filter((r) => r !== "system" && r !== "developer");
      for (let i = 1; i < sent.length; i++) {
        expect(sent[i - 1] === "user" && sent[i] === "user").toBe(false);
      }
    }
  });
});

describe("prompt cache key", () => {
  beforeEach(forbidAmbientFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["the extended lifetime", "1h", ["1h", "1h", "1h", "5m"]],
    ["no extended lifetime", undefined, ["5m", "5m", "5m", "5m"]],
  ] as const)("asks for the cache lifetime of %s, never a 1h entry after a 5m one", async (_label, promptCacheTtl, expected) => {
    const body = await sentBody("claude", "claude-haiku-4-5", promptCacheTtl ? { promptCacheTtl } : {});
    // In the provider's order: tools, system, then messages.
    const marks: Array<{ type: string; ttl?: string }> = [];
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const child of value) collect(child);
        return;
      }
      if (value === null || typeof value !== "object") return;
      const mark = (value as { cache_control?: { type: string; ttl?: string } }).cache_control;
      if (mark) marks.push(mark);
      for (const [key, child] of Object.entries(value)) if (key !== "cache_control") collect(child);
    };
    collect(body.tools);
    collect(body.system);
    collect(body.messages);
    expect(marks.map((mark) => mark.ttl ?? "5m")).toEqual(expected);
    // The default lifetime is sent as before, without a ttl field.
    for (const mark of marks) expect(mark).toEqual(mark.ttl === undefined ? { type: "ephemeral" } : { type: "ephemeral", ttl: "1h" });
    const firstShort = marks.findIndex((mark) => mark.ttl === undefined);
    expect(firstShort < 0 || marks.slice(firstShort).every((mark) => mark.ttl === undefined)).toBe(true);
  });

  it.each([
    ["Anthropic's endpoint", undefined, true],
    ["Anthropic's endpoint, named", "https://api.anthropic.com", true],
    ["a custom gateway", "https://gateway.invalid/anthropic", false],
  ] as const)("asks %s for the one-hour lifetime only on Anthropic's own endpoint", async (_label, baseUrl, sendsTtl) => {
    const body = await sentBody("claude", "claude-haiku-4-5", { promptCacheTtl: "1h" }, baseUrl);
    expect(countBreakpoints(body)).toBe(4);
    expect(JSON.stringify(body).includes('"ttl":"1h"')).toBe(sendsTtl);
  });

  it.each([
    ["splits the write by lifetime", { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 600 }, 600],
    ["reports only five-minute writes", { ephemeral_5m_input_tokens: 640, ephemeral_1h_input_tokens: 0 }, 0],
    ["does not split the write", undefined, undefined],
  ] as const)("reports the one-hour cache write when the provider %s", async (_label, cacheCreation, expected) => {
    const stream = [
      { type: "message_start", message: { id: "r", model: "fixture", role: "assistant", usage: {
        input_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 640,
        ...(cacheCreation ? { cache_creation: cacheCreation } : {}),
      } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const fetchResponse = vi.fn<typeof fetch>(async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    const provider = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence });
    let usage: Record<string, unknown> | undefined;
    for await (const event of provider.streamTurn({
      model: "claude-haiku-4-5", systemPrompt: "Return the result.", messages: TOOL_ROUND, tools: TOOLS,
      enableThinking: false, promptCacheTtl: "1h",
    })) {
      if (event.type === "message_complete") usage = event.usage as Record<string, unknown> | undefined;
    }
    expect(usage).toMatchObject({ cacheWriteTokens: 640 });
    expect(usage?.cacheWrite1hTokens).toBe(expected);
  });

  it("sends no lifetime to the openai slot, which caches without breakpoints", async () => {
    const body = await sentBody("openai", "gpt-4o", { promptCacheTtl: "1h" });
    expect(countBreakpoints(body)).toBe(0);
    expect(JSON.stringify(body)).not.toContain('"ttl"');
  });

  it("sends the conversation key and no breakpoints on the openai slot", async () => {
    const body = await sentBody("openai", "gpt-4o");
    expect(body.prompt_cache_key).toBe("session-fixture");
    expect(countBreakpoints(body)).toBe(0);
  });

  it("preserves request bytes and cache key when adjacent user rows become one multipart message", async () => {
    const parts = ["a", "b", "c", "d"].map((text) => ({ type: "text" as const, text }));
    const split = await sentWire("openai", "gpt-4o", {
      messages: parts.map(({ text }) => ({ role: "user", content: text })),
    });
    const joined = await sentWire("openai", "gpt-4o", {
      messages: [{ role: "user", content: parts }],
    });
    expect(split).toBe(joined);
    expect(JSON.parse(split)).toHaveProperty("prompt_cache_key", "session-fixture");
  });

  it("does not send the key to an openai-compatible server", async () => {
    const body = await sentBody("openai-compatible", "local-model", {}, "https://provider.invalid/v1");
    expect(body).not.toHaveProperty("prompt_cache_key");
    expect(countBreakpoints(body)).toBe(0);
  });

  it("omits the key when the caller has none", async () => {
    const body = await sentBody("openai", "gpt-4o", { promptCacheKey: undefined });
    expect(body).not.toHaveProperty("prompt_cache_key");
  });
});

describe("Claude through OpenRouter", () => {
  beforeEach(forbidAmbientFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const OPENROUTER = "https://openrouter.ai/api/v1";
  const CLAUDE = "anthropic/claude-opus-5.6";
  const MARK = { type: "ephemeral" };
  type WireRow = { role: string; content: unknown; tool_calls?: unknown };

  /** Rows of a turn after `rounds` tool rounds, each with one bare tool call. */
  const turnAfter = (rounds: number): GenericMessage[] => [USER, ...Array.from({ length: rounds }, (_, i): GenericMessage[] => [
    { role: "assistant", content: "", toolCalls: [{ id: `call_${i}`, name: "read_file", input: { step: i } }] },
    { role: "tool_result", toolUseId: `call_${i}`, toolName: "read_file", content: `result ${i}` },
  ]).flat()];

  const markedRows = (body: Record<string, unknown>): number[] =>
    (body.messages as WireRow[]).flatMap((row, index) => countBreakpoints(row) > 0 ? [index] : []);

  /** The body as the model reads it: no markers, one spelling for text. */
  const unmarked = (body: Record<string, unknown>) => ({
    tools: (body.tools as Block[]).map(({ cache_control: _mark, ...rest }) => rest),
    messages: (body.messages as WireRow[]).map((row) => ({
      ...row,
      content: Array.isArray(row.content) ? (row.content as Block[]).map((part) => part.text).join("") : row.content,
    })),
  });

  it.each([["openrouter"], ["openai-compatible"]] as const)("marks the last tool, the system text and the two newest results (%s slot)", async (slot) => {
    const body = await sentBody(slot, CLAUDE, { messages: turnAfter(2), promptCacheTtl: "1h" }, OPENROUTER);
    expect((body.tools as Block[]).map((entry) => entry.cache_control)).toEqual([undefined, MARK]);
    const rows = body.messages as WireRow[];
    expect(rows[0]).toEqual({ role: "system", content: [{ type: "text", text: "Return the result.", cache_control: MARK }] });
    expect(rows.map((row) => row.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "tool"]);
    expect(rows[3]?.content).toEqual([{ type: "text", text: "result 0", cache_control: MARK }]);
    expect(rows[5]?.content).toEqual([{ type: "text", text: "result 1", cache_control: MARK }]);
    expect(countBreakpoints(body)).toBe(4);
  });

  it("gives the project's instructions their own system part and leaves the tools to the mark before it", async () => {
    const project = "\n\n<ave-project-agents-context source=\"one\" trust=\"project-provided\">\nUse tabs.\n</ave-project-agents-context>";
    const body = await sentBody("openrouter", CLAUDE, { messages: turnAfter(2), systemPrompt: `Return the result.${project}` }, OPENROUTER);
    expect((body.messages as WireRow[])[0]?.content).toEqual([
      { type: "text", text: "Return the result.", cache_control: MARK },
      { type: "text", text: project, cache_control: MARK },
    ]);
    expect(countBreakpoints(body.tools)).toBe(0);
    expect(countBreakpoints(body)).toBe(4);
  });

  it("extends the cached prefix every round of a ten-step turn", async () => {
    const bodies = await Promise.all(Array.from({ length: 11 }, (_, n) => sentBody("openrouter", CLAUDE, { messages: turnAfter(n) }, OPENROUTER)));
    for (const [n, body] of bodies.entries()) {
      expect(countBreakpoints(body)).toBeLessThanOrEqual(4);
      expect(markedRows(body).at(-1)).toBe((body.messages as WireRow[]).length - 1);
      const before = bodies[n - 1];
      if (before === undefined) continue;
      const [now, then] = [unmarked(body), unmarked(before)];
      expect(now.tools).toEqual(then.tools);
      expect(now.messages.slice(0, then.messages.length)).toEqual(then.messages);
      // The older mark reads exactly what the round before wrote.
      expect(markedRows(body)).toContain(markedRows(before).at(-1));
    }
  });

  it("marks parallel results once and an assistant row by its text", async () => {
    const body = await sentBody("openrouter", CLAUDE, { messages: [
      USER,
      { role: "assistant", content: "Reading both.", toolCalls: [
        { id: "call_a", name: "read_file", input: {} }, { id: "call_b", name: "list_files", input: {} },
      ] },
      { role: "tool_result", toolUseId: "call_a", toolName: "read_file", content: "a" },
      { role: "tool_result", toolUseId: "call_b", toolName: "list_files", content: "b" },
    ] }, OPENROUTER);
    expect(markedRows(body)).toEqual([0, 2, 4]);
  });

  it.each(["~anthropic/claude-opus-latest", "qwen/qwen3-coder-plus", "deepseek/deepseek-v3.2"])("marks %s, which needs explicit breakpoints too", async (model) => {
    expect(countBreakpoints(await sentBody("openrouter", model, {}, OPENROUTER))).toBe(4);
  });

  it.each([
    ["another model on OpenRouter", "openai/gpt-5.6", OPENROUTER],
    ["a snapshot id without explicit caching", "qwen/qwen3.5-plus-02-15", OPENROUTER],
    ["a Claude id on another server", CLAUDE, "https://provider.invalid/v1"],
  ])("sends no marker to %s", async (_label, model, baseUrl) => {
    const body = await sentBody("openai-compatible", model, {}, baseUrl);
    expect(countBreakpoints(body)).toBe(0);
    expect((body.messages as WireRow[]).every((row) => row.content === null || typeof row.content === "string")).toBe(true);
  });
});
