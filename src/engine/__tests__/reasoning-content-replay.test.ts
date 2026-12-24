// Plain reasoning through the whole loop and the installed SDK, back into the next requests of the vendor that wrote it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { LLM_VENDORS, type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { estimateMessageTokensForWire } from "../auto-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import type { GenericMessage, LLMProvider } from "../llm/types.js";
import { genericToModelMessages, VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";

type WireRow = { role: string; content: unknown; reasoning_content?: string; tool_calls?: unknown[] };

function answer(delta: Record<string, unknown>, finish: string): Response {
  const chunk = (d: Record<string, unknown>, reason: string | null) => `data: ${JSON.stringify({
    id: "r", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: d, finish_reason: reason }],
  })}\n\n`;
  return new Response(`${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** One message with a tool round, then a second message; returns the assistant rows of every request. */
async function twoMessages(vendor: LLMVendor): Promise<WireRow[][]> {
  const requests: WireRow[][] = [];
  const answers = [
    () => answer({ reasoning_content: "I need the file.", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "look", arguments: "{}" } }] }, "tool_calls"),
    () => answer({ reasoning_content: "Now I know.", content: "Done." }, "stop"),
    () => answer({ content: "Again." }, "stop"),
  ];
  const transport = vi.fn<typeof fetch>(async (_url, init) => {
    requests.push((JSON.parse(String(init?.body)) as { messages: WireRow[] }).messages.filter((row) => row.role === "assistant"));
    return answers[requests.length - 1]?.() ?? new Response(null, { status: 500 });
  });
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "look", description: "look", source: "builtin", category: "read", jsonSchema: { type: "object", properties: {} },
    isReadOnly: () => true, execute: async () => ({ output: "ok", isError: false }),
  }));
  const settings = fakeLlmSettings({ provider: vendor, model: "fixture-model" });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    settingsService: { get: () => settings, getSecret: () => "fixture-key" }, toolRegistry,
  }));
  (loop as unknown as { provider: LLMProvider | null }).provider = new VercelUnifiedProvider(
    vendor, "fixture-key", "https://provider.invalid/v1", transport, { getRetiredModelId: noRetirementEvidence },
  );
  for (const text of ["go", "again"]) await loop.runTurn(text, {}, undefined, { ...userKeyboardTurn() });
  return requests;
}

beforeEach(forbidAmbientFetch);
afterEach(() => vi.unstubAllGlobals());

describe("reasoning_content in later requests", () => {
  it.each(["moonshot", "deepseek"] as const)("goes back to %s in the tool round and with the next message", async (vendor) => {
    const [first, toolRound, nextMessage] = await twoMessages(vendor);
    expect(first).toEqual([]);
    expect(toolRound).toEqual([expect.objectContaining({ reasoning_content: "I need the file.", tool_calls: [expect.anything()] })]);
    expect(nextMessage?.map((row) => row.reasoning_content)).toEqual(["I need the file.", "Now I know."]);
  });

  it.each(["openai-compatible", "openrouter"] as const)("is never sent to %s, whose documentation is not on the list", async (vendor) => {
    const requests = await twoMessages(vendor);
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests)).not.toContain("reasoning");
  });

  /** The assistant rows of one finished request for a conversation of mixed origin. */
  async function mixedHistory(vendor: LLMVendor, model: string): Promise<WireRow[]> {
    let rows: WireRow[] = [];
    const provider = new VercelUnifiedProvider(vendor, "fixture-key", "https://provider.invalid/v1", async (_url, init) => {
      rows = (JSON.parse(String(init?.body)) as { messages: WireRow[] }).messages;
      return answer({ content: "ok" }, "stop");
    }, { getRetiredModelId: noRetirementEvidence });
    const call = { id: "call_1", name: "look", input: {} };
    const messages: GenericMessage[] = [
      { role: "user", content: "one" },
      { role: "assistant", content: "stopped", thought: "unmarked words", meta: { interrupted: true } },
      { role: "user", content: "two" },
      { role: "assistant", content: "from Claude", thought: "Claude words", thinkingBlocks: [{ thinking: "Claude words", signature: "sig" }] },
      { role: "user", content: "three" },
      { role: "assistant", content: "own", thought: "own words", thoughtVendor: vendor },
      { role: "user", content: "four" },
      { role: "assistant", content: "", thought: "tool words", thoughtVendor: vendor, toolCalls: [call] },
      { role: "tool_result", toolUseId: "call_1", content: "ok" },
    ];
    for await (const _event of provider.streamTurn({ model, systemPrompt: "s", messages })) { /* the request is what counts */ }
    expect(rows.filter((entry) => entry.role !== "assistant").some((entry) => "reasoning_content" in entry)).toBe(false);
    return rows.filter((entry) => entry.role === "assistant");
  }

  it.each(["deepseek-flash", "deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-next"])("tells %s that a row without its own reasoning has none", async (model) => {
    expect((await mixedHistory("deepseek", model)).map((entry) => entry.reasoning_content)).toEqual(["", "", "own words", "tool words"]);
  });

  it.each(["deepseek-chat", "deepseek-reasoner", "deepseek-v3.2"])("sends %s, an older model, only the reasoning of the open turn", async (model) => {
    expect((await mixedHistory("deepseek", model)).map((entry) => entry.reasoning_content)).toEqual([undefined, undefined, undefined, "tool words"]);
  });

  it("sends no empty reasoning to Moonshot, and no field at all to another vendor with a DeepSeek model", async () => {
    expect((await mixedHistory("moonshot", "kimi-k3")).map((entry) => entry.reasoning_content)).toEqual([undefined, undefined, "own words", "tool words"]);
    for (const vendor of ["openai-compatible", "openrouter"] as const) {
      expect(JSON.stringify(await mixedHistory(vendor, "deepseek-v4-pro"))).not.toContain("reasoning_content");
    }
  });

  const row = (thoughtVendor?: LLMVendor): GenericMessage => ({
    role: "assistant", content: "ok", thought: "private words ".repeat(200), ...(thoughtVendor ? { thoughtVendor } : {}),
  });

  it.each(LLM_VENDORS)("another vendor's reasoning, or one of unknown origin, does not reach %s", (vendor) => {
    for (const other of [undefined, ...LLM_VENDORS.filter((name) => name !== vendor)]) {
      expect(JSON.stringify(genericToModelMessages([row(other)], vendor))).not.toContain("private words");
    }
  });

  it("counts toward the context only where it is sent", () => {
    const size = (thoughtVendor: LLMVendor, vendor: LLMVendor) =>
      estimateMessageTokensForWire(row(thoughtVendor), { vendor, imageRoute: { kind: "openai" } });
    expect(size("deepseek", "deepseek")).toBeGreaterThan(size("deepseek", "moonshot") + 200);
  });
});
