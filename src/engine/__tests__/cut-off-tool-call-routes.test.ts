import { afterEach, describe, expect, it, vi } from "vitest";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { t } from "../../i18n/index.js";
import { OPENAI_COMPATIBLE_PRESET_VENDOR_IDS, type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import type { LLMProvider } from "../llm/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";

type Extras = Partial<ConstructorParameters<typeof VercelUnifiedProvider>[4]>;
interface Wire {
  open: unknown[];
  /** A tool call that has opened and has no argument text. */
  call: unknown[];
  cutOff: unknown[];
  complete: unknown[];
  text: unknown[];
}

const chat = (delta: unknown, finish: string | null = null) =>
  ({ id: "r", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const chatCall = chat({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "list_values", arguments: "" } }] });
const responseCall = (status: string) =>
  ({ type: "function_call", id: "fc", call_id: "call_1", name: "list_values", arguments: "", status });
const usage = { input_tokens: 1, output_tokens: 1 };
const candidate = (parts: unknown[], finishReason?: string) => ({ candidates: [{ content: { parts }, finishReason }] });
const messagesEnd = (stop_reason: string) =>
  [{ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
const textBlock = [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
  { type: "content_block_stop", index: 0 },
];

const WIRES = {
  chat: {
    open: [],
    call: [chatCall],
    cutOff: [chat({}, "length")],
    complete: [chat({}, "tool_calls")],
    text: [chat({ content: "done" }), chat({}, "stop")],
  },
  responses: {
    open: [{ type: "response.created", response: { id: "r", created_at: 1, model: "gpt-5" } }],
    call: [{ type: "response.output_item.added", output_index: 0, item: responseCall("in_progress") }],
    cutOff: [
      { type: "response.output_item.done", output_index: 0, item: responseCall("incomplete") },
      { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage } },
    ],
    complete: [
      { type: "response.output_item.done", output_index: 0, item: responseCall("completed") },
      { type: "response.completed", response: { usage } },
    ],
    text: [
      { type: "response.output_item.added", output_index: 0, item: { id: "msg", type: "message", role: "assistant" } },
      { type: "response.output_text.delta", item_id: "msg", output_index: 0, delta: "done" },
      { type: "response.completed", response: { usage } },
    ],
  },
  gemini: {
    open: [],
    call: [candidate([{ functionCall: { name: "list_values", args: {} } }])],
    cutOff: [candidate([], "MAX_TOKENS")],
    complete: [candidate([], "STOP")],
    text: [candidate([{ text: "done" }], "STOP")],
  },
  messages: {
    open: [{ type: "message_start", message: { id: "r", type: "message", role: "assistant", model: "m", content: [], usage } }],
    call: [{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "list_values", input: {} } }],
    cutOff: messagesEnd("max_tokens"),
    complete: [{ type: "content_block_stop", index: 0 }, ...messagesEnd("tool_use")],
    text: [...textBlock, ...messagesEnd("end_turn")],
  },
} satisfies Record<string, Wire>;

interface Route { route: string; vendor: LLMVendor; model: string; wire: keyof typeof WIRES; baseUrl?: string; extras?: Extras }
const BASE = "https://provider.invalid/v1";
const AZURE = "https://fixture.openai.azure.com/openai/v1/";
const custom = (route: string, wire: Route["wire"], extras: Extras = {}): Route =>
  ({ route, vendor: "openai-compatible", model: "fixture-model", wire, baseUrl: BASE, extras });
const ROUTES: Route[] = [
  { route: "claude", vendor: "claude", model: "claude-sonnet-4-5", wire: "messages" },
  { route: "openai chat", vendor: "openai", model: "gpt-4o", wire: "chat" },
  { route: "openai responses", vendor: "openai", model: "gpt-5", wire: "responses" },
  { route: "gemini", vendor: "gemini", model: "gemini-2.5-flash", wire: "gemini" },
  { route: "vertex-ai", vendor: "vertex-ai", model: "gemini-2.5-flash", wire: "gemini", extras: { vertexProject: "fixture" } },
  { route: "azure-foundry", vendor: "azure-foundry", model: "gpt-5", wire: "responses", baseUrl: AZURE },
  custom("custom chat", "chat"),
  custom("custom messages", "messages", { wire: "anthropic-messages" }),
  custom("custom responses", "responses", { wire: "openai-responses" }),
  custom("custom gemini", "gemini", { wire: "google-gemini" }),
  ...OPENAI_COMPATIBLE_PRESET_VENDOR_IDS.map((vendor): Route =>
    ({ route: vendor, vendor, model: "fixture-model", wire: "chat", baseUrl: BASE })),
];

async function runRound(route: Route, ending: "cutOff" | "complete") {
  if (route.vendor === "vertex-ai") vi.stubEnv("GOOGLE_VERTEX_API_KEY", "fixture-key");
  const wire: Wire = WIRES[route.wire];
  let requests = 0;
  const transport = (async () => {
    requests += 1;
    const chunks = [...wire.open, ...(requests === 1 ? [...wire.call, ...wire[ending]] : wire.text)];
    return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  let runs = 0;
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "list_values",
    description: "List values.",
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: { limit: { type: "number" } } },
    execute: async () => {
      runs += 1;
      return { output: "listed", isError: false };
    },
  }));
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry,
    settingsService: { get: () => fakeLlmSettings({ provider: route.vendor, model: route.model }), getSecret: () => "test-key" },
  }));
  (loop as unknown as { provider: LLMProvider }).provider = new VercelUnifiedProvider(
    route.vendor, "fixture-key", route.baseUrl, transport, { getRetiredModelId: noRetirementEvidence, ...route.extras },
  );
  const turn = await loop.runTurn("list them", {}, undefined, { ...userKeyboardTurn() });
  const results = loop.getHistory().getMessages().flatMap((m) => m.role === "tool_result" ? [m.content] : []);
  return { text: turn.text, runs, results };
}

describe("a tool call without argument text", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(ROUTES)("is answered as not usable when the output limit cut it off: $route", async (route) => {
    expect(await runRound(route, "cutOff")).toEqual({
      text: "done", runs: 0, results: [t("be_conversationLoop.toolCallInvalidArguments", { excerpt: "" })],
    });
  });

  it.each(ROUTES)("runs when the round ended normally: $route", async (route) => {
    const { text, runs, results } = await runRound(route, "complete");
    expect({ text, runs }).toEqual({ text: "done", runs: 1 });
    expect(results).toEqual([expect.stringContaining("listed")]);
  });
});
