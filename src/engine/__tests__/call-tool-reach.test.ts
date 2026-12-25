import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { createCallTool } from "../../tools/call-tool.js";
import { createDynamicTool, isUnattendedReadTool, type DynamicToolSpec } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { EAGER_TOOL_EXPOSURE_CEILING } from "../../shared/tool-exposure-policy.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { SubAgentRunner } from "../subagent-runner.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { makeBasicConversationLoopDeps, makeTurnJournalStore } from "./support/conversation-loop-fixtures.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";

const previousLocale = getLocale();
beforeEach(() => { setLocale("en"); });
afterEach(() => { vi.restoreAllMocks(); setLocale(previousLocale); });

const executed: string[] = [];
const tool = (name: string, over: Partial<DynamicToolSpec> = {}) => createDynamicTool({
  name, description: `${name} reads one record.`, source: "mcp", mcpServerId: "records", category: "read", isReadOnly: () => true,
  jsonSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties: false },
  execute: async () => { executed.push(name); return { output: `${name} ran`, isError: false }; }, ...over,
});

/** Makes the scripted calls, one per request, and then answers. */
class CallingProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  readonly requests: StreamTurnParams[] = [];
  constructor(private readonly calls: { name: string; input: Record<string, unknown> }[]) {}
  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    const call = this.calls[this.requests.length];
    this.requests.push(params);
    if (call) yield { type: "tool_call", id: `call-${this.requests.length}`, ...call } as StreamEvent;
    else yield { type: "text_delta", text: "done" } as StreamEvent;
    yield { type: "message_complete", stopReason: call ? "tool_use" : "end_turn" } as StreamEvent;
  }
}

const via = (name: string, args: unknown = { id: "7" }) => ({ name: "call_tool", input: { name, arguments: args } as Record<string, unknown> });
const WRITTEN = { inputOrigin: "agent-message" as const };

function start(calls: { name: string; input: Record<string, unknown> }[], extra: ReturnType<typeof tool>[] = [], deps: Record<string, unknown> = {}) {
  executed.length = 0;
  const provider = new CallingProvider(calls);
  patchLoopProvider(provider);
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createToolSearchTool());
  toolRegistry.register(createCallTool());
  toolRegistry.register(tool("record_read"));
  // Over the exposure limit, so that extension tools are not in the list.
  for (let index = 0; index < EAGER_TOOL_EXPOSURE_CEILING; index++) toolRegistry.register(tool(`filler_${index}`));
  for (const each of extra) toolRegistry.register(each);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, ...deps }));
  const results = () => loop.getHistory().getMessages().flatMap((row) => row.role === "tool_result" ? [String(row.content)] : []);
  return { loop, provider, results };
}

const NOT_OFFERED = "is not a tool of this conversation";

describe("call_tool reaches what this run is offered, and nothing else", () => {
  it("runs an offered tool that is not in the list", async () => {
    const { loop, provider, results } = start([via("record_read")]);
    await loop.runTurn("go", {}, undefined, WRITTEN);
    expect(provider.requests[0]?.tools?.map((each) => each.name)).toEqual(["tool_search", "call_tool"]);
    expect(executed).toEqual(["record_read"]);
    expect(results()).toEqual(["record_read ran"]);
  });

  const plugin = { source: "plugin", mcpServerId: undefined, pluginId: "helper" } as const;
  it.each<[string, ReturnType<typeof tool>, Record<string, unknown>]>([
    ["a tool hidden from the model", tool("secret", { modelVisible: false }), {}],
    ["a tool not offered in this conversation", tool("elsewhere", { source: "builtin", mcpServerId: undefined, offeredInSession: () => false }), {}],
    ["a tool of an extension that is switched off", tool("off", plugin), {
      pluginRuntime: { listPluginIds: () => ["helper"], isPluginEnabled: () => false, clearSessionActivated: () => undefined } }],
    ["a tool of an extension that is not allowed", tool("unlisted", plugin), {
      allowedPluginIds: new Set(["other"]), pluginRuntime: { listPluginIds: () => ["helper"], isPluginEnabled: () => true, clearSessionActivated: () => undefined } }],
    ["a server tool in a run without a person", tool("server_record"), { headless: true }],
    ["a sending tool in a run without a person", tool("sender", { source: "builtin", mcpServerId: undefined, arbitraryEgress: true }), { headless: true }],
  ])("refuses %s", async (_case, target, deps) => {
    const { loop, results } = start([via(target.name)], [target], deps);
    await loop.runTurn("go", {}, undefined, WRITTEN);
    expect(executed).toEqual([]);
    expect(results()[0]).toContain(NOT_OFFERED);
  });

  it("refuses what a sub-agent with a fixed list was not given", async () => {
    const other = tool("other_read");
    const { provider } = start([via("other_read"), via("record_read")]);
    const toolRegistry = new ToolRegistry();
    for (const each of [createToolSearchTool(), createCallTool(), tool("record_read"), other]) toolRegistry.register(each);
    const runner = new SubAgentRunner({
      parentDeps: makeSubagentLoopDeps(toolRegistry, { permissionManager: makeBasicConversationLoopDeps({}).permissionManager }), toolRegistry,
      subAgentMemoryManager: {
        ...makePromptMemorySource(),
        sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] },
        load: () => undefined,
      } as never,
    });
    const outcome = await runner.spawn({ title: "reader", instructions: "read", toolScope: { kind: "exactly", names: ["record_read", "call_tool", "tool_search"] } } as never);
    expect(outcome.error).toBeUndefined();
    expect(provider.requests[0]?.tools?.map((each) => each.name)).not.toContain("other_read");
    expect(executed).toEqual(["record_read"]);
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain(NOT_OFFERED);
  });

  it("is not offered to an unattended stage, which refuses it like any tool it was not shown", async () => {
    expect(isUnattendedReadTool(createCallTool())).toBe(false);
    const { loop } = start([via("record_read")], [], { headless: true });
    await turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true, headless: true }, () => loop.runTurn("go", {}, undefined, WRITTEN));
    expect(executed).toEqual([]);
  });

  it.each(["call_tool", "tool_search"])("does not pass on to %s", async (name) => {
    const { loop, results } = start([via(name, name === "call_tool" ? { name: "record_read", arguments: { id: "7" } } : { query: "record" })]);
    await loop.runTurn("go", {}, undefined, WRITTEN);
    expect(executed).toEqual([]);
    expect(results()[0]).toContain("cannot be called through call_tool");
  });

  it("answers an unknown name with near names and runs none of them", async () => {
    const { loop, results } = start([via("record_reed")]);
    await loop.runTurn("go", {}, undefined, WRITTEN);
    expect(executed).toEqual([]);
    expect(results()[0]).toContain(NOT_OFFERED);
    expect(results()[0]).toContain("`record_read`");
  });

  it("gives the executor the same call for a turn from a phone as a direct call", async () => {
    const seen: unknown[] = [];
    for (const call of [{ name: "record_read", input: { id: "7" } }, via("record_read")]) {
      const { loop } = start([call]);
      const remoteControllerAuthority = bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet-owner" } as never, loop.getSessionId());
      const executor = (loop as unknown as { toolExecutor: { executeAll: (...args: unknown[]) => Promise<unknown> } }).toolExecutor;
      const execute = vi.spyOn(executor, "executeAll");
      await loop.runTurn("go", {}, undefined, { inputOrigin: "tailnet-surface", remoteControllerAuthority } as never);
      const [uses, options] = execute.mock.calls[0] as [unknown, { permissionContext: { remoteControllerAuthority?: { kind: string }; headless?: boolean; trustOrigin?: string } }];
      seen.push({ uses, kind: options.permissionContext.remoteControllerAuthority?.kind, headless: options.permissionContext.headless, origin: options.permissionContext.trustOrigin });
    }
    expect(seen[0]).toMatchObject({ uses: [{ name: "record_read", input: { id: "7" } }], kind: "tailnet-controller" });
    expect(seen[1]).toEqual(seen[0]);
  });
});
