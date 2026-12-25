import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { createRecentlyDeniedReplayResolver } from "../../permissions/reviewer/recently-denied-replay.js";
import { makeBasicConversationLoopDeps, registerHeldBackServer, said, toolRound } from "./support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";

const previousLocale = getLocale();
beforeEach(() => { setLocale("en"); });
const resources = new PermissionTestResources();
afterEach(async () => { vi.restoreAllMocks(); setLocale(previousLocale); await resources.cleanup(); });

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

/** A refused call of an unattended run: what the permission log and the list of refused calls keep, and what a re-run executes. */
async function refusedAndRerun(source: "builtin" | "mcp", through: boolean) {
  const dir = resources.makeTmpDir("call-tool-rerun-");
  const project = join(dir, "project");
  mkdirSync(project);
  const memoryManager = new MemoryManager({ aveDir: dir });
  const refused = makeRecentlyDeniedStore(join(dir, "denied.json"));
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  permissionManager.setMode("strict");
  setReviewerForTest(permissionManager, {
    classifier: { classify: async () => ({ level: "low", reason: "x" }) }, cache: resources.makeVerdictCache(join(dir, "verdicts.jsonl")), recentlyDenied: refused,
  } as never);
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createToolSearchTool());
  toolRegistry.register(createCallTool());
  registerHeldBackServer(toolRegistry);
  toolRegistry.register(createDynamicTool({
    name: "send_note", description: "Sends a note.", category: "network", pathFields: [],
    ...(source === "mcp" ? { source, mcpServerId: "mail" } : { source, onDemand: { when: "send a note", searchWords: "note" } }),
    jsonSchema: { type: "object", required: ["message"], properties: { message: { type: "string" } }, additionalProperties: false },
    execute: async () => ({ output: "sent", isError: false }),
  }));
  const input = { message: "hi" };
  const rounds = [through ? toolRound("one", "call_tool", { name: "send_note", arguments: input }) : toolRound("one", "send_note", input), said("done")];
  patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* rounds.shift() ?? []; } } satisfies LLMProvider);
  const log = collectPermissionEvents();
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, memoryManager, approvalGate: undefined, approvalSurface: "unavailable" }));
  const sessionId = loop.getSessionId();
  await memoryManager.sessions.saveSessionMetadata(sessionId, { projectRoot: project });
  await loop.runTurn("go", {}, undefined, { inputOrigin: "agent-message" });
  log.restore();
  await memoryManager.sessions.saveSession(sessionId, loop.getHistory().getMessages() as never);
  await memoryManager.sessions.saveSessionMetadata(sessionId, { projectRoot: loop.getSessionExecutionCwd() });
  const [entry] = await refused.list();
  if (!entry) throw new Error("the refused call is not in the list");
  const executeAll = vi.fn(async (uses: { id: string; name: string; input: unknown }[]) => uses.map(({ id }) => ({ tool_use_id: id, content: "ok", is_error: false, durationMs: 0 })));
  const outcome = await createRecentlyDeniedReplayResolver({ memoryManager, toolRegistry, executeAll: executeAll as never })(entry);
  return {
    log: log.events.map((event) => ({ ...event, ...Object.fromEntries(CHANGING.filter((key) => key in event).map((key) => [key, "*"])) })),
    entry: { toolName: entry.toolName, source: entry.source, category: entry.category, summary: entry.inputSummary, rerun: entry.rerunAvailable },
    outcome, ran: executeAll.mock.calls.map(([uses]) => uses.map(({ name, input: args }) => ({ name, input: args }))),
  };
}
const CHANGING = ["sessionId", "correlationId", "elapsedMs", "durationMs", "cwd", "invocationRef", "ts", "timestamp"];

it.each(["builtin", "mcp"] as const)("the permission log and the re-run of a refused %s call name the tool that was meant", async (source) => {
  const direct = await refusedAndRerun(source, false);
  const passedOn = await refusedAndRerun(source, true);
  expect(direct.outcome).toEqual({ ok: true });
  expect(direct.ran).toEqual([[{ name: "send_note", input: { message: "hi" } }]]);
  expect(passedOn).toEqual(direct);
  expect(JSON.stringify(passedOn)).not.toContain("call_tool");
}, 60_000);
