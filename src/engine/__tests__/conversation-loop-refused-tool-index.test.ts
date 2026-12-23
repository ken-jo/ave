// A provider that refuses one tool's schema by its position in the request must cost that tool only, not the round.
import { createAnthropic } from "@ai-sdk/anthropic";
import { jsonSchema, streamText, tool } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import { extractProviderErrorDiagnostics } from "../llm/provider-error-diagnostics.js";
import { rejectedToolNameFromError } from "../llm/rejected-tool-schema.js";
import type { LLMProvider } from "../llm/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { FallbackProvider } from "../llm/vercel/fallback-chain.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";

const MODEL = "claude-haiku-4-5";
const TOP_LEVEL = "input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level";
const PROPERTY_KEYS = "input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{1,64}$'";

function refusal(message: string, status = 400): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function completion(): Response {
  const events = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** Runs one turn over the real adapter and request serialization; `answer` sees the tool names of each sent body. */
async function runTurn(toolNames: string[], answer: (sent: string[]) => Response, source: "builtin" | "mcp" = "mcp") {
  const sentPerRequest: string[][] = [];
  const transport = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { tools?: Array<{ name: string }> };
    const sent = (body.tools ?? []).map((entry) => entry.name);
    sentPerRequest.push(sent);
    return answer(sent);
  });
  const toolRegistry = new ToolRegistry();
  for (const name of toolNames) {
    toolRegistry.register(createDynamicTool({
      name,
      description: `${name} description`,
      source,
      category: "read",
      ...(source === "mcp" ? { mcpServerId: "test-server" } : {}),
      jsonSchema: { type: "object", properties: { q: { type: "string" } }, required: [] },
      isReadOnly: () => true,
      execute: async () => ({ output: "ok", isError: false }),
    }));
  }
  const settings = fakeLlmSettings({ provider: "claude", model: MODEL });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    settingsService: { get: () => settings, getSecret: () => "test-key" },
    toolRegistry,
  }));
  const primary = new VercelUnifiedProvider(
    "claude", "fixture-key", undefined, transport, { getRetiredModelId: noRetirementEvidence },
  );
  // A configured fallback route must not take over: the refusal is the request's fault, not the route's.
  (loop as unknown as { provider: LLMProvider | null }).provider = new FallbackProvider(
    primary, [{ provider: "openai", model: "fallback-model" }], () => "fixture-key",
  );
  const decisions: TurnDecisionEvent[] = [];
  const result = await loop.runTurn("go", { onDecision: (event) => { decisions.push(event); } }, undefined, { ...userKeyboardTurn() });
  const drops = decisions.filter((event) => event.kind === "tool_schema.drop");
  return { result, sentPerRequest, drops };
}

/** Refuses the first bad tool still in the request, by its position there. */
const refuseBad = (field: string) => (sent: string[]): Response => {
  const index = sent.findIndex((name) => name.startsWith("bad_"));
  return index < 0 ? completion() : refusal(`tools.${index}.custom.${field}`);
};

beforeEach(forbidAmbientFetch);
afterEach(() => vi.unstubAllGlobals());

describe("a tool schema refused by its position in the request", () => {
  it.each([
    ["mcp", TOP_LEVEL],
    ["mcp", PROPERTY_KEYS],
    ["builtin", TOP_LEVEL],
  ] as const)("leaves out that %s tool and answers the round (%s)", async (source, field) => {
    const { result, sentPerRequest, drops } = await runTurn(["alpha", "bad_one", "omega"], refuseBad(field), source);
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toContain("done");
    expect(sentPerRequest).toHaveLength(2);
    expect(sentPerRequest[0]).toContain("bad_one");
    expect(sentPerRequest[1]).toEqual(sentPerRequest[0]?.filter((name) => name !== "bad_one"));
    expect(drops).toEqual([expect.objectContaining({ branch: "dropped", reason: "bad_one" })]);
  });

  it("leaves out each of several refused tools once, though the positions move", async () => {
    const { result, sentPerRequest, drops } = await runTurn(["bad_a", "alpha", "bad_b", "bad_c", "omega"], refuseBad(TOP_LEVEL));
    expect(result.stopReason).toBe("end_turn");
    expect(sentPerRequest).toHaveLength(4);
    expect(drops.map((event) => event.reason).sort()).toEqual(["bad_a", "bad_b", "bad_c"]);
    expect(sentPerRequest.at(-1)).toEqual(expect.arrayContaining(["alpha", "omega"]));
  });

  it("stops at the turn's limit when every request is refused", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `bad_${i}`);
    const { result, sentPerRequest, drops } = await runTurn(names, refuseBad(TOP_LEVEL));
    expect(result.stopReason).toBe("stream-error");
    expect(sentPerRequest).toHaveLength(6);
    expect(drops.map((event) => event.branch)).toEqual([...Array<string>(5).fill("dropped"), "ceiling"]);
  });

  it.each([
    ["a position past the list", `tools.99.custom.${TOP_LEVEL}`, 400],
    ["another field of the tool entry", "tools.0.custom.cache_control.ttl: Extra inputs are not permitted", 400],
    ["a path under messages", "messages.0.content.0.tool_use.input: tools.0.custom.input_schema is not valid", 400],
    ["another status", `tools.0.custom.${TOP_LEVEL}`, 403],
  ])("reports the error and drops nothing for %s", async (_case, message, status) => {
    const { result, sentPerRequest, drops } = await runTurn(["alpha", "omega"], () => refusal(message, status));
    expect(result.stopReason).toBe("stream-error");
    expect(sentPerRequest).toHaveLength(1);
    expect(drops).toEqual([]);
  });
});

describe("a request that also carries a provider-side tool", () => {
  // The SDK serializes provider-side tools in place, so they take a position of their own.
  async function refusedName(index: number) {
    let sent: string[] = [];
    let error: unknown;
    const sdk = createAnthropic({
      apiKey: "fixture-key",
      fetch: async (_url, init) => {
        sent = (JSON.parse(String(init?.body)) as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name);
        return refusal(`tools.${index}.custom.${TOP_LEVEL}`);
      },
    });
    const local = () => tool({ description: "local", inputSchema: jsonSchema({ type: "object", properties: {} }) });
    const { fullStream } = streamText({
      model: sdk(MODEL),
      prompt: "go",
      maxRetries: 0,
      tools: { alpha: local(), web_search: sdk.tools.webSearch_20250305({}), bad_one: local() },
      onError: () => {},
    });
    for await (const part of fullStream) if (part.type === "error") error = part.error;
    return { sent, name: rejectedToolNameFromError(extractProviderErrorDiagnostics(error), ["alpha", "bad_one"]) };
  }

  it("resolves the position against the sent list, not the host's own list", async () => {
    expect(await refusedName(2)).toEqual({ sent: ["alpha", "web_search", "bad_one"], name: "bad_one" });
  });

  it("does not resolve the provider-side tool to a host tool", async () => {
    expect((await refusedName(1)).name).toBeUndefined();
  });
});
