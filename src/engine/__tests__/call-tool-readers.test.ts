import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { HookRunner } from "../../hooks/hook-runner.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { transcriptMarkdownLines } from "../../shared/chat-history.js";
import { createDynamicTool } from "../../tools/base.js";
import { createCallTool } from "../../tools/call-tool.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";

const previousLocale = getLocale();
beforeEach(() => { setLocale("en"); });
afterEach(() => { vi.restoreAllMocks(); setLocale(previousLocale); });

interface Call { name: string; input: Record<string, unknown> }

/** Runs one round of calls, each made directly or through call_tool, and collects what every reader was told. */
async function run(calls: Call[], through: boolean, choice: "allow-once" | "deny-once", stop = false) {
  const rounds: StreamEvent[][] = [
    [...calls.map(({ name, input }, index): StreamEvent => ({ type: "tool_call", id: `c${index}`,
      ...(through ? { name: "call_tool", input: { name, arguments: input } } : { name, input }) })),
    { type: "message_complete", stopReason: "tool_use" }],
    [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
  ];
  let round = 0;
  patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* rounds[round++] ?? []; } } satisfies LLMProvider);
  const seen: Record<string, unknown[]> = { card: [], pre: [], post: [], start: [], end: [], batch: [], ran: [] };
  const note = (reader: string, value: unknown) => { seen[reader]?.push(value); };
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createToolSearchTool());
  toolRegistry.register(createCallTool());
  let running = 0;
  let together = 0;
  let loop: ConversationLoop | undefined;
  for (const [name, category] of [["entry_read", "read"], ["entry_save", "write"]] as const) {
    toolRegistry.register(createDynamicTool({
      name, description: `${name} works on one entry.`, source: "builtin", category, isReadOnly: () => category === "read",
      ...(category === "read" ? { parallelSafe: true } : {}),
      onDemand: { when: name, searchWords: name },
      jsonSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties: false },
      execute: async (input) => {
        note("ran", [name, input]);
        together = Math.max(together, ++running);
        await new Promise((resolve) => setTimeout(resolve, 150));
        running--;
        if (stop) loop?.abortCurrentTurn();
        return { output: `${name} ran`, isError: false };
      },
    }));
  }
  const hookRunner = new HookRunner();
  hookRunner.registerPreHook("probe", async (context) => { note("pre", [context.toolName, context.toolInput]); return { decision: "allow" } as never; });
  hookRunner.registerPostHook("probe", async (context) => { note("post", context.toolName); return undefined; });
  const permissionManager = new PermissionManager();
  permissionManager.setMode("strict");
  loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, hookRunner, permissionManager, approvalSurface: "interactive",
    approvalGate: { requestAndWait: answeringRequestAndWait((request: { toolName?: string; args?: unknown }) => {
      note("card", [request.toolName, request.args]);
      return { choice };
    }) },
  }));
  const result = await loop.runTurn("go", {
    onToolStart: (name: string, input: unknown, meta: { source?: string; category?: string }) => { note("start", [name, input, meta.source, meta.category]); },
    onToolEnd: (name: string, text: string, isError: boolean) => { note("end", [name, text, isError]); },
    onDecision: (event: TurnDecisionEvent) => { if (event.kind === "tool_batch") note("batch", [event.branch, event.data]); },
  } as never, undefined, userKeyboardTurn());
  const rows = loop.getHistory().getMessages();
  return {
    seen, together, turnCalls: result.toolCalls, stopReason: result.stopReason,
    calls: rows.flatMap((row) => row.role === "assistant" ? (row.toolCalls ?? []).map(({ via: _via, ...call }) => call) : []),
    results: rows.flatMap((row) => row.role === "tool_result" ? [[row.toolUseId, row.toolName, row.content, row.isError === true]] : []),
    shown: transcriptMarkdownLines(rows),
  };
}

const READ: Call = { name: "entry_read", input: { id: "a" } };
const SAVE: Call = { name: "entry_save", input: { id: "b" } };

describe("everything after the model's answer sees the tool that was meant", () => {
  it.each<[string, Call[], "allow-once" | "deny-once", boolean]>([
    ["a reading call", [READ], "allow-once", false],
    ["a call with an approval card", [SAVE], "allow-once", false],
    ["a call the person refuses", [SAVE], "deny-once", false],
    ["calls that run together", [READ, { ...READ, input: { id: "z" } }], "allow-once", false],
    ["a turn that is stopped while the tool runs", [READ, SAVE], "allow-once", true],
  ])("%s", async (_case, calls, choice, stop) => {
    const direct = await run(calls, false, choice, stop);
    const passedOn = await run(calls, true, choice, stop);
    expect(direct.calls.map((call) => call.name)).toEqual(calls.map((call) => call.name));
    expect(passedOn).toEqual(direct);
    expect(JSON.stringify(passedOn)).not.toContain("call_tool");
  });

  it("reaches the card, the hooks, the chat rows and the parallel run at all", async () => {
    const saved = await run([SAVE], true, "allow-once");
    expect(saved.seen.card).toEqual([["entry_save", expect.objectContaining({ id: "b" })]]);
    expect(saved.seen.pre).toEqual([["entry_save", { id: "b" }]]);
    expect(saved.seen.post).toEqual(["entry_save"]);
    expect(saved.seen.start).toEqual([["entry_save", { id: "b" }, "builtin", "write"]]);
    expect((await run([READ, { ...READ, input: { id: "z" } }], true, "allow-once")).together).toBe(2);
    expect((await run([SAVE], true, "deny-once")).seen.ran).toEqual([]);
  });
});
