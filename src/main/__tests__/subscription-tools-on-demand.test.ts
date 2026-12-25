import { afterEach, expect, it, vi } from "vitest";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import type { LLMProvider } from "../../engine/llm/types.js";
import { makeBasicConversationLoopDeps, said, toolRound } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { createDynamicTool } from "../../tools/base.js";
import { createCallTool } from "../../tools/call-tool.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { createSubscriptionLlmProvider } from "../subscription-llm-provider.js";

afterEach(() => { vi.restoreAllMocks(); });

it.each(["codex", "claude-code"] as const)("opens every %s session of a conversation with the same tools, through a lookup and the call", async (provider) => {
  const rounds = [
    toolRound("look", "tool_search", { query: "record_open" }), toolRound("act", "call_tool", { name: "record_open", arguments: { id: "7" } }), said("done"), said("done"),
  ];
  const opened: string[] = [];
  const sent: string[] = [];
  const service = {
    openTextSession: async (_runtime: unknown, options: { tools?: unknown }) => {
      const events = rounds[opened.length] ?? [];
      opened.push(JSON.stringify(options.tools));
      return {
        provider, cancelActiveTurn: async () => undefined, stop: async () => undefined,
        async *streamTurn(text: string) { sent.push(text); yield* events; },
      };
    },
  };
  const ran: unknown[] = [];
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createToolSearchTool());
  toolRegistry.register(createCallTool());
  toolRegistry.register(createDynamicTool({
    name: "record_open", description: "Opens one record.", source: "builtin", category: "read", isReadOnly: () => true,
    onDemand: { when: "open a record", searchWords: "record" },
    jsonSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    execute: async (input) => { ran.push(input); return { output: "record 7", isError: false }; },
  }));
  patchLoopProvider(createSubscriptionLlmProvider({ selection: { kind: "subscription", provider }, service } as never) as LLMProvider);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, settingsService: { get: () => ({ ...fakeLlmSettings(), activeChatRuntime: { kind: "subscription", provider } }), getSecret: () => "test-key" },
  }));
  await loop.runTurn("open record 7", {}, undefined, userKeyboardTurn());
  await loop.runTurn("thanks", {}, undefined, userKeyboardTurn());

  expect(ran).toEqual([{ id: "7" }]);
  expect(opened).toHaveLength(4);
  expect(new Set(opened).size).toBe(1);
  expect(opened[0]).not.toContain("record_open");
  // What the model wrote is what it is shown again.
  expect(sent[2]).toContain("call_tool");
  expect(sent[2]).not.toContain('"via"');
  expect(sent[2]).not.toMatch(/"name":"record_open","input"/);
});
