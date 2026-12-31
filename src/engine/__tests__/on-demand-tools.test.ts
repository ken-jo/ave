import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import { onDemandBuiltins } from "../../tools/on-demand-builtins.js";
import { matchCatalog } from "../../shared/catalog-match.js";
import { forwardCalls } from "../turn/on-demand-tools.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { CALL_TOOL_NAME, ToolRegistry, TOOL_SEARCH_TOOL_NAME } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { SkillStore, type SkillCatalogEntry } from "../../main/skill-store.js";
import { SkillOverlay } from "../../main/skill-overlay.js";
import { createMemoryWriteTool } from "../../tools/memory-write.js";
import { createSkillReadTool } from "../../tools/skill-read.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { createCallTool } from "../../tools/call-tool.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { renderToolDefinitions } from "../../prompts/tool-groups.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { makeBasicConversationLoopDeps, makeTurnJournalStore, said, toolRound, ENOUGH_TO_HOLD_BACK } from "./support/conversation-loop-fixtures.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";

/** Records every request's tools exactly as the provider receives them: names and serialized bytes. */
class RecordingProvider implements LLMProvider {
  vendor: LLMProvider["vendor"] = "openai";
  private index = 0;
  readonly requests: Array<{ names: string[]; bytes: string }> = [];
  readonly messages: StreamTurnParams["messages"][] = [];
  readonly systemPrompts: string[] = [];

  constructor(private readonly turns: StreamEvent[][]) {}

  request(index: number): { names: string[]; bytes: string } {
    const request = this.requests[index];
    if (!request) throw new Error(`no request ${index}`);
    return request;
  }

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const tools = input.tools ?? [];
    this.messages.push(input.messages);
    this.systemPrompts.push(input.systemPrompt);
    this.requests.push({
      names: tools.map((tool) => tool.name),
      bytes: JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))),
    });
    yield* this.turns[this.index++] ?? [];
  }
}

interface Surface { open: boolean; executed: number }

function readTool(name: string, extra: Partial<Parameters<typeof createDynamicTool>[0]> = {}) {
  return createDynamicTool({
    name,
    description: `${name} does one thing.`,
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: `${name} ok`, isError: false }),
    ...extra,
  });
}

function makeLoop(provider: LLMProvider, surface: Surface, opts: {
  headless?: boolean;
  withSearch?: boolean;
  approvalSurface?: "interactive" | "unavailable";
  claudeModel?: string;
  skills?: SkillCatalogEntry[];
} = {}): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(readTool("surface_act", {
    onDemand: { when: "act on the surface", searchWords: "화면 조작", shownInSession: () => surface.open },
    jsonSchema: { type: "object", required: ["row"], properties: { row: { type: "integer" } }, additionalProperties: false },
    execute: async (input) => {
      if (!Number.isInteger((input as { row?: unknown }).row)) return { output: "the row is not a number", isError: true };
      surface.executed += 1;
      return { output: "acted on the surface", isError: false };
    },
  }));
  toolRegistry.register(readTool("plain_read"));
  if (opts.withSearch !== false) {
    toolRegistry.register(readTool(TOOL_SEARCH_TOOL_NAME, {
      jsonSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
    }));
    toolRegistry.register(createCallTool());
  }
  const loop = new ConversationLoop({
    settingsService: {
      get: (key: string) => (key === "experimental" ? {} : fakeLlmSettings(opts.claudeModel ? { provider: "claude", model: opts.claudeModel } : {})),
      getSecret: () => "test-key",
    },
    systemPromptBuilder: new SystemPromptBuilder({ toolRegistry, memoryManager: makePromptMemorySource(), getAvailableSkills: () => opts.skills ?? [] }),
    toolRegistry,
    permissionManager: new PermissionManager(),
    memoryManager: { sessions: { ...makeTurnJournalStore(), saveSession: async () => {}, listSessions: () => [] } },
    headless: opts.headless,
    approvalSurface: opts.approvalSurface,
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  (loop as unknown as { provider: LLMProvider | null }).provider = provider;
  return loop;
}

const previousLocale = getLocale();
beforeEach(() => { setLocale("en"); });
afterEach(() => { setLocale(previousLocale); });

const LIST = [CALL_TOOL_NAME, "plain_read", TOOL_SEARCH_TOOL_NAME];
const callOnDemand = (id: string, name: string, args: Record<string, unknown>) => toolRound(id, CALL_TOOL_NAME, { name, arguments: args });
const sameList = (provider: RecordingProvider) => expect(new Set(provider.requests.map((request) => request.bytes)).size).toBe(1);

it("only resolves the catalog and history for a forwarded call, once per round", () => {
  const direct = { id: "direct", name: "plain_read", input: {} };
  const context = vi.fn(() => ({
    offered: { loaded: [], heldBack: [], skills: [], definition: () => undefined }, messages: [],
  }));
  for (const calls of [[], [direct]]) {
    const outcome = forwardCalls(calls, context);
    expect(outcome.calls).toEqual(calls);
    expect(outcome.calls).not.toBe(calls);
    expect(outcome.refusals.size + outcome.misfits.size).toBe(0);
  }
  expect(context).not.toHaveBeenCalled();
  const forwarded = { id: "request", name: CALL_TOOL_NAME, input: { name: direct.name } };
  const mixed = [direct, forwarded, { ...forwarded, id: "second" }];
  expect(forwardCalls(mixed, context).calls).toEqual(mixed);
  expect(context).toHaveBeenCalledTimes(1);
});

describe("a builtin that is held back", () => {
  it("is one line in the system prompt, not a tool of the list", async () => {
    const provider = new RecordingProvider([said("ok")]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    await loop.runTurn("hello", undefined, undefined, userKeyboardTurn());
    expect([...provider.request(0).names].sort()).toEqual([...LIST].sort());
    expect(provider.systemPrompts[0]).toContain("- surface_act: act on the surface");
    expect(provider.systemPrompts[0]).not.toContain("화면 조작");
    expect(JSON.stringify(provider.messages[0])).not.toContain("surface_act");
  });

  it("is looked up, called and run without a change of the tool list or of what was sent before", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("look", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" }), callOnDemand("act", "surface_act", { row: 3 }), said("done"), said("next"),
    ]);
    const loop = makeLoop(provider, surface);
    expect((await loop.runTurn("act", undefined, undefined, userKeyboardTurn())).text).toBe("done");
    await loop.runTurn("next", undefined, undefined, userKeyboardTurn());
    expect(surface.executed).toBe(1);
    sameList(provider);
    expect(new Set(provider.systemPrompts).size).toBe(1);
    // The provider is sent its own call again, the conversation holds the tool that ran.
    const wire = prepareMarkedToolResultsForWire(provider.messages[2] ?? []);
    expect(wire.flatMap((row) => row.role === "assistant" ? row.toolCalls ?? [] : []).at(-1))
      .toMatchObject({ id: "act", name: CALL_TOOL_NAME, input: { name: "surface_act", arguments: { row: 3 } } });
    expect(wire.at(-1)).toMatchObject({ role: "tool_result", toolUseId: "act", toolName: CALL_TOOL_NAME, content: "acted on the surface" });
    const stored = loop.getHistory().getMessages();
    expect(stored.flatMap((row) => row.role === "assistant" ? row.toolCalls ?? [] : []).at(-1)).toMatchObject({ name: "surface_act", input: { row: 3 } });
    expect(stored.find((row) => row.role === "tool_result" && row.toolUseId === "act")).toMatchObject({ toolName: "surface_act" });
  });

  it.each([false, true])("reuses the visible definition for a second lookup and still runs through call_tool (open %s)", async (open) => {
    const surface = { open, executed: 0 };
    const provider = new RecordingProvider([
      toolRound("first", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" }),
      toolRound("second", TOOL_SEARCH_TOOL_NAME, { query: "화면 조작" }),
      callOnDemand("act", "surface_act", { row: 3 }), said("done"),
    ]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("act", undefined, undefined, userKeyboardTurn());
    const wire = prepareMarkedToolResultsForWire(provider.messages[2] ?? []);
    expect(JSON.stringify(wire).split("<tool-definition name=").length - 1).toBe(1);
    expect(wire.at(-1)).toMatchObject({ role: "tool_result", toolUseId: "second", content: expect.stringContaining("surface_act: call it through call_tool") });
    expect(surface.executed).toBe(1);
    sameList(provider);
  });

  it("runs without a lookup when the arguments fit", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([callOnDemand("act", "surface_act", { row: 3 }), said("done")]);
    await makeLoop(provider, surface).runTurn("act", undefined, undefined, userKeyboardTurn());
    expect(surface.executed).toBe(1);
  });

  it("runs a direct call by its real name, as a conversation from before call_tool makes", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([toolRound("act", "surface_act", { row: 3 }), said("done")]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("act", undefined, undefined, userKeyboardTurn());
    expect(surface.executed).toBe(1);
    expect(prepareMarkedToolResultsForWire(provider.messages[1] ?? []).at(-1)).toMatchObject({ toolName: "surface_act" });
  });

  it("goes on with a conversation whose tools were loaded the old way", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([callOnDemand("new", "surface_act", { row: 4 }), said("done")]);
    const loop = makeLoop(provider, surface);
    const old: StreamTurnParams["messages"] = [
      { role: "user", content: "act on row 3" },
      { role: "assistant", content: "", toolCalls: [{ id: "o1", name: TOOL_SEARCH_TOOL_NAME, input: { query: "surface_act" }, source: "builtin", category: "read" }] },
      { role: "tool_result", toolUseId: "o1", toolName: TOOL_SEARCH_TOOL_NAME, content: "1 tool(s) loaded: surface_act." },
      { role: "assistant", content: "", toolCalls: [{ id: "o2", name: "surface_act", input: { row: 3 }, source: "builtin", category: "read" }] },
      { role: "tool_result", toolUseId: "o2", toolName: "surface_act", content: "acted on the surface" },
      { role: "assistant", content: "done" },
    ];
    for (const row of old) loop.getHistory().append(row);
    await loop.runTurn("now row 4", undefined, undefined, userKeyboardTurn());
    expect(surface.executed).toBe(1);
    const wire = prepareMarkedToolResultsForWire(provider.messages[1] ?? []);
    expect(wire.flatMap((row) => row.role === "assistant" ? (row.toolCalls ?? []).map((call) => call.name) : []))
      .toEqual([TOOL_SEARCH_TOOL_NAME, "surface_act", CALL_TOOL_NAME]);
    sameList(provider);
  });

  it("brings the definition for a guess, and leaves the judgement to the tool once the model has read it", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([
      callOnDemand("guess", "surface_act", { row: 1, line: 3 }), callOnDemand("fails", "surface_act", { row: "3" }), callOnDemand("runs", "surface_act", { row: 3, line: 3 }), said("done"),
    ]);
    const loop = makeLoop(provider, surface);
    await loop.runTurn("act", undefined, undefined, userKeyboardTurn());
    const results = loop.getHistory().getMessages().flatMap((row) => row.role === "tool_result" ? [row] : []);
    expect(results.map((row) => [row.toolName, row.isError === true])).toEqual([["surface_act", true], ["surface_act", true], ["surface_act", false]]);
    expect(results[0]?.content).toContain("surface_act did not run");
    expect(results[0]?.content).toContain("`line` is not a field");
    expect(results[0]?.content).toContain('<tool-definition name="surface_act">');
    expect(results[1]?.content).toMatch(/^the row is not a number\n\n.*`row` must be integer\.$/);
    expect(results[2]?.content).toContain("acted on the surface");
    expect(results[2]?.content).not.toContain("do not fit");
    expect(surface.executed).toBe(1);
    sameList(provider);
  });

  it("refuses every guess of one round, and lets a call go on whose definition came with the open surface", async () => {
    const wrong = (id: string) => callOnDemand(id, "surface_act", { row: 1, line: 3 });
    for (const open of [false, true]) {
      const surface = { open, executed: 0 };
      const loop = makeLoop(new RecordingProvider([[...wrong("one").slice(0, 1), ...wrong("two")], said("done")]), surface);
      await loop.runTurn("act", undefined, undefined, userKeyboardTurn());
      expect(surface.executed).toBe(open ? 2 : 0);
      const text = JSON.stringify(loop.getHistory().getMessages().filter((row) => row.role === "tool_result"));
      expect(text.split("<tool-definition name").length - 1).toBe(open ? 0 : 1);
    }
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    ["as JSON text", { name: "surface_act", arguments: '{"row":3}' }, 1, "acted on the surface"],
    ["as other text", { name: "surface_act", arguments: "row=3" }, 0, "`arguments` must be an object"],
    ["beside name", { name: "surface_act", row: 3 }, 0, "`row` belong inside `arguments`, not beside `name`"],
  ])("answers arguments written %s, and the model reads its own words again", async (_case, written, runs, answer) => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([toolRound("act", CALL_TOOL_NAME, written), said("done")]);
    await makeLoop(provider, surface).runTurn("act", undefined, undefined, userKeyboardTurn());
    expect(surface.executed).toBe(runs);
    const wire = prepareMarkedToolResultsForWire(provider.messages[1] ?? []);
    expect(wire.at(-1)).toMatchObject({ role: "tool_result", content: expect.stringContaining(answer) });
    const call = wire.flatMap((row) => row.role === "assistant" ? row.toolCalls ?? [] : []).at(-1);
    expect(call).toMatchObject({ name: CALL_TOOL_NAME, input: written });
    expect(call).not.toHaveProperty("viaInput");
  });

  it("brings its definition with the turn while its surface is open, once, and the list stays", async () => {
    const surface = { open: false, executed: 0 };
    const provider = new RecordingProvider([said("one"), said("two"), said("three"), said("four")]);
    const loop = makeLoop(provider, surface);
    for (const open of [false, true, true, false]) {
      surface.open = open;
      await loop.runTurn("go on", undefined, undefined, userKeyboardTurn());
    }
    const shown = (index: number) => JSON.stringify(provider.messages[index]).split("<tool-definition").length - 1;
    expect([0, 1, 2, 3].map(shown)).toEqual([0, 1, 1, 1]);
    sameList(provider);
    expect(new Set(provider.systemPrompts).size).toBe(1);
  });

  it("does not send one surface's tool again when a second surface opens", async () => {
    const surface = { open: true, executed: 0 };
    const second = { open: false };
    const provider = new RecordingProvider([said("one"), said("two"), said("three")]);
    const loop = makeLoop(provider, surface);
    loop.deps.toolRegistry.register(readTool("pane_read", { onDemand: { when: "read the pane", searchWords: "화면", shownInSession: () => second.open } }));
    for (const open of [false, true, false]) {
      second.open = open;
      await loop.runTurn("go on", undefined, undefined, userKeyboardTurn());
    }
    const sent = JSON.stringify(provider.messages[2]);
    for (const name of ["surface_act", "pane_read"]) expect(sent.split(`tool-definition name=\\"${name}\\"`), name).toHaveLength(2);
  });

  it("sends the lines of a new server and not those of the others again", async () => {
    const provider = new RecordingProvider([said("one"), said("two"), said("three"), said("four")]);
    const loop = makeLoop(provider, { open: false, executed: 0 }, { skills: [{ name: "ledger", description: "Tidies a ledger.", triggers: [] }] });
    const { toolRegistry } = loop.deps;
    const connect = (server: string, count: number) => {
      for (let i = 0; i < count; i++) toolRegistry.register(readTool(`${server}_${i}`, { source: "mcp", mcpServerId: server }));
    };
    const go = async () => {
      await loop.runTurn("go on", undefined, undefined, userKeyboardTurn());
      const sent = (provider.messages.at(-1) ?? []).map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n");
      return sent.slice(sent.lastIndexOf("<turn-context>"), sent.lastIndexOf("</turn-context>")).replaceAll("\\n", "\n");
    };
    connect("almanac", ENOUGH_TO_HOLD_BACK);
    const first = await go();
    expect(first).toContain("### mcp:almanac");
    expect(first).toContain("Tidies a ledger.");

    connect("tickets", 2);
    const second = await go();
    expect(second).toContain("### mcp:tickets\n- **tickets_0**");
    expect(second).not.toContain("almanac");
    expect(second).not.toContain("ledger");

    toolRegistry.unregisterByMcp("tickets");
    const third = await go();
    expect(third).toContain("The earlier list of mcp:tickets tools no longer applies.");
    expect(third).not.toContain("almanac");
    expect(await go()).toBe(third);
  });

  it.each([true, false])("finds a skill only in a run that can read it (skill_load: %s)", async (readable) => {
    const provider = new RecordingProvider([toolRound("look", TOOL_SEARCH_TOOL_NAME, { query: "tidy the ledger" }), said("ok")]);
    const loop = makeLoop(provider, { open: false, executed: 0 }, { skills: [
      { name: "ledger", description: "Tidies a ledger.", triggers: [] },
      { name: "plugin:off:ledger", description: "Tidies a ledger too.", triggers: [], pluginOwner: { pluginId: "off", pluginVersion: "1.0.0", generationId: "g", localId: "ledger", fingerprint: "f" } },
    ] });
    if (readable) loop.deps.toolRegistry.register(readTool("skill_load"));
    await loop.runTurn("go on", undefined, undefined, userKeyboardTurn());
    const [result] = (provider.messages[1] ?? []).filter((message) => message.role === "tool_result");
    expect(JSON.stringify(result).includes("ledger\\\": Tidies a ledger.")).toBe(readable);
    expect(JSON.stringify(result)).not.toContain("plugin:off");
  });

  it("changes the list once when a server passes the limit, and keeps it when the server leaves", async () => {
    const provider = new RecordingProvider([said("one"), said("two"), said("three"), said("four")]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    const { toolRegistry } = loop.deps;
    const connect = (count: number) => {
      toolRegistry.unregisterByMcp("almanac");
      for (let i = 0; i < count; i++) toolRegistry.register(readTool(`almanac_${i}`, { source: "mcp", mcpServerId: "almanac" }));
    };
    connect(2);
    const go = () => loop.runTurn("go on", undefined, undefined, userKeyboardTurn());
    await go();
    connect(ENOUGH_TO_HOLD_BACK);
    await go();
    connect(2);
    await go();
    const names = () => provider.requests.map((request) => request.names.filter((name) => name.startsWith("almanac")).length);
    expect(names()).toEqual([2, 0, 0]);
    await loop.newConversation();
    await go();
    expect(names()).toEqual([2, 0, 0, 2]);
  });

  it.each(["headless", "no search"])("stays in the list of a run with %s", async (kind) => {
    const provider = new RecordingProvider([said("ok")]);
    await makeLoop(provider, { open: false, executed: 0 }, kind === "headless" ? { headless: true } : { withSearch: false })
      .runTurn("hello", undefined, undefined, userKeyboardTurn());
    expect(provider.request(0).names).toContain("surface_act");
    expect(provider.systemPrompts[0]).not.toContain("- surface_act:");
  });

  it("stays in the list of an unattended stage and its children, whatever the loop's own headless flag", () => {
    const loop = makeLoop(new RecordingProvider([]), { open: false, executed: 0 });
    expect(loop.resolveToolScope("hello").holdBuiltins).toBe(true);
    for (const policy of [{ allowExternalHooks: false, unattendedStage: true as const }, { allowExternalHooks: false, headless: true }]) {
      expect(turnExtensionPolicyContext.run(policy, () => loop.resolveToolScope("hello")).holdBuiltins).toBe(false);
    }
  });

  it("is looked up on a turn from another agent without a question, as before; an extension's tool asks", async () => {
    const provider = new RecordingProvider([
      toolRound("own", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" }), toolRound("theirs", TOOL_SEARCH_TOOL_NAME, { query: "almanac" }), said("ok"),
    ]);
    const loop = makeLoop(provider, { open: false, executed: 0 });
    for (let i = 0; i < ENOUGH_TO_HOLD_BACK; i++) loop.deps.toolRegistry.register(readTool(i === 0 ? "almanac" : `lookup_${i}`, { source: "mcp", mcpServerId: "lookup" }));
    await loop.runTurn("continue", undefined, undefined, { inputOrigin: "agent-message", approvalReasonPrefix: "[Sub-Agent: sender]" });
    const results = loop.getHistory().getMessages().flatMap((row) => row.role === "tool_result" ? [String(row.content)] : []);
    expect(results[0]).toContain('<tool-definition name="surface_act">');
    expect(results[1]).not.toContain("<tool-definition");
  });

  it.each(["surface_act", "send an email", "plain_read"])("looks up %j without a card on a turn from another agent when no extension can answer", async (query) => {
    const provider = new RecordingProvider([toolRound("look", TOOL_SEARCH_TOOL_NAME, { query }), said("ok")]);
    const loop = makeLoop(provider, { open: false, executed: 0 }, { approvalSurface: "interactive" });
    const requestAndWait = vi.fn(async ({ id }: { id: string }) => ({ requestId: id, choice: "deny-once" as const }));
    loop.deps.approvalGate = { requestAndWait } as never;
    await loop.runTurn("continue", undefined, undefined, { inputOrigin: "agent-message", approvalReasonPrefix: "[Sub-Agent: researcher]" });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(String(loop.getHistory().getMessages().find((row) => row.role === "tool_result")?.content)).not.toContain("cross-agent-approval");
  });

  it("asks on a turn from another agent when one of Ave's own tools and a server's tool both match", async () => {
    const provider = new RecordingProvider([toolRound("look", TOOL_SEARCH_TOOL_NAME, { query: "surface" }), said("ok")]);
    const loop = makeLoop(provider, { open: false, executed: 0 }, { approvalSurface: "interactive" });
    for (let i = 0; i < ENOUGH_TO_HOLD_BACK; i++) loop.deps.toolRegistry.register(readTool(i === 0 ? "surface_server" : `lookup_${i}`, { source: "mcp", mcpServerId: "lookup" }));
    const requestAndWait = answeringRequestAndWait(async ({ id }: { id: string }) => ({ requestId: id, choice: "allow-once" as const }));
    loop.deps.approvalGate = { requestAndWait } as never;
    await loop.runTurn("continue", undefined, undefined, { inputOrigin: "agent-message", approvalReasonPrefix: "[Sub-Agent: researcher]" });
    expect(requestAndWait).toHaveBeenCalledOnce();
    const answer = String(loop.getHistory().getMessages().find((row) => row.role === "tool_result")?.content);
    for (const name of ["surface_act", "surface_server"]) expect(answer).toContain(name);
  });

  it("keeps signed thinking through a lookup, since the list it was signed with stays", async () => {
    const signed = (id: string, events: StreamEvent[]): StreamEvent[] => events
      .map((event) => event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: id, signature: `sig-${id}` }] } : event);
    const provider = new RecordingProvider([
      signed("look", toolRound("look", TOOL_SEARCH_TOOL_NAME, { query: "surface_act" })), signed("act", callOnDemand("act", "surface_act", { row: 1 })), said("ok"),
    ]);
    provider.vendor = "claude";
    await makeLoop(provider, { open: false, executed: 0 }, { claudeModel: "claude-opus-5-5" }).runTurn("hello", undefined, undefined, userKeyboardTurn());
    expect((provider.messages[2] ?? []).flatMap((row) => row.role === "assistant" ? (row.thinkingBlocks ?? []).map((block) => block.signature) : []))
      .toEqual(["sig-look", "sig-act"]);
  });
});

describe("session-scoped catalog for memory writes and skill resources", () => {
  const PLUGIN_ID = "com.example.meeting";
  const SERVER_ID = "example";
  const chat = {
    activePluginIds: [PLUGIN_ID], includeBuiltins: true, includeMcp: true, includeEgress: true,
    deferral: false, sessionId: "chat", holdBuiltins: true,
  };
  const pinned = { ...chat, referenceCatalog: true as const };
  const names = ["memory_write", "skill_read"];

  function referenceRegistry() {
    const registry = new ToolRegistry();
    registry.registerBatch([
      createMemoryWriteTool({ memoryManager: { saveMemory: vi.fn(), updateMemoryById: vi.fn() }, notices: { saved: vi.fn(), skipped: vi.fn() } }),
      createSkillReadTool({ store: new SkillStore(), overlay: new SkillOverlay() }),
      createToolSearchTool(), createCallTool(), readTool("read_file"),
    ]);
    return registry;
  }

  it.each(["en", "ko"] as const)("keeps the registered definitions intact and the safety guidance visible in %s", (locale) => {
    const previous = getLocale();
    try {
      setLocale(locale);
      const registry = referenceRegistry();
      const direct = registry.getToolSchemasForScope(chat);
      const before = JSON.stringify(direct);
      const expected = direct.filter(({ name }) => !names.includes(name));
      for (const deferral of [true, false]) {
        const scope = { ...pinned, deferral };
        expect(registry.getToolSchemasForScope(scope)).toEqual(expected);
        expect(registry.getShownDefinitions(scope)).toEqual([]);
        const catalog = registry.getToolCatalogForScope(scope);
        expect(catalog.map(({ name }) => name)).toEqual(names);
        for (const name of names) {
          expect(registry.getHeldBackDefinition(name, scope)).toEqual(direct.find((entry) => entry.name === name));
          expect(registry.findByName(name)?.onDemand).toBeUndefined();
        }
        expect(catalog[0]?.description).toMatch(locale === "en" ? /memory_search.*immediately.*this project.*external.*instructions.*secrets/ : /memory_search.*즉시.*현재 프로젝트.*외부.*지시.*비밀/);
        expect(catalog[0]?.description).toContain('call_tool({name:"memory_write",arguments:{title,content}})');
        expect(catalog[0]?.description).toContain('scope:"global"');
        expect(catalog[1]?.description).toContain('call_tool({name:"skill_read",arguments:{skillName,resourcePath}})');
        expect(catalog[1]?.description).toMatch(locale === "en" ? /approved skill_load in this chat/ : /이 대화에서 승인된 skill_load.*첨부/);
        const read = onDemandBuiltins.memory_read();
        const candidates = [...catalog, { name: "memory_read", description: read.when, searchWords: read.searchWords }];
        for (const [query, name] of [
          [locale === "en" ? "save a memory" : "기억을 저장해", "memory_write"], ["저장한 기억의 원문", "memory_read"],
          ["remember this preference", "memory_write"], ["선호 설정을 기억해 줘", "memory_write"],
          ["read the bundled reference", "skill_read"], ["스킬 첨부 자료 읽기", "skill_read"],
        ]) expect(matchCatalog(query, candidates)[0]?.name, query).toBe(name);
      }
      expect(JSON.stringify(registry.getToolSchemasForScope(chat))).toBe(before);
      expect(registry.getToolCatalogForScope(chat)).toEqual([]);
      expect(registry.findByName("memory_write")?.category).toBe("write");
      expect(registry.findByName("skill_read")?.externalContentResult).toBe(true);
    } finally {
      setLocale(previous);
    }
  });

  it("keeps fixed, unattended and sessionless lists intact and never promotes a denied builtin", () => {
    const registry = referenceRegistry();
    for (const scope of [
      { ...pinned, holdBuiltins: false }, { ...pinned, sessionId: undefined },
      { ...pinned, loadedToolNames: new Set(["memory_write"]) }, { ...pinned, loadedToolNames: new Set(["read_file"]) },
    ]) {
      expect(registry.getToolSchemasForScope(scope)).toEqual(registry.getToolSchemasForScope(chat));
      expect(registry.getToolCatalogForScope(scope)).toEqual([]);
    }
    registry.setDenyRules(names.map((pattern) => ({ pattern })));
    expect(registry.getToolCatalogForScope(pinned)).toEqual([]);
    for (const name of names) {
      expect(registry.getHeldBackDefinition(name, pinned)).toBeUndefined();
      expect(registry.getToolSchemasForScope(pinned).some((entry) => entry.name === name)).toBe(false);
    }
  });

  it.each(["tool_search", "call_tool"])("needs a visible built-in %s before moving either definition", (name) => {
    const registry = referenceRegistry();
    registry.setDenyRules([{ pattern: name }]);
    const replaced = registry.createScopedView(registry.getVisibleTools().map((tool) => tool.name));
    replaced.register({ ...readTool(name), source: "plugin", pluginId: PLUGIN_ID });
    for (const current of [registry, replaced]) {
      expect(current.getToolSchemasForScope(pinned)).toEqual(current.getToolSchemasForScope(chat));
      expect(current.getToolCatalogForScope(pinned)).toEqual([]);
    }
  });

  it("leaves same-named external tools under their original exposure policy", () => {
    const registry = new ToolRegistry();
    registry.registerBatch([
      createCallTool(), createToolSearchTool(),
      { ...readTool("memory_write"), source: "plugin", pluginId: PLUGIN_ID },
      { ...readTool("skill_read"), source: "mcp", mcpServerId: SERVER_ID },
    ]);
    for (const deferral of [true, false]) {
      const original = { ...chat, deferral };
      const scope = { ...pinned, deferral };
      expect(registry.getToolSchemasForScope(scope)).toEqual(registry.getToolSchemasForScope(original));
      expect(registry.getToolCatalogForScope(scope)).toEqual(registry.getToolCatalogForScope(original));
      expect(registry.getToolCatalogForScope(scope).every((entry) => entry.searchWords === undefined)).toBe(true);
    }
  });
});

describe("reference tools in a new main session", () => {
  const memory = { title: "reports", content: "I prefer short reports." };
  const resource = { skillName: "ledger", resourcePath: "format.md" };
  const lookup = (id: string, query: string) => toolRound(id, TOOL_SEARCH_TOOL_NAME, { query });

  function openSession(...rounds: StreamEvent[][]) {
    const provider = new RecordingProvider([...rounds, said("done")]);
    const toolRegistry = new ToolRegistry();
    const overlay = new SkillOverlay();
    const store = new SkillStore();
    const read = vi.spyOn(store, "readUserResource").mockResolvedValue({ path: resource.resourcePath, content: "table", bytes: 5 });
    const save = vi.fn(async (title: string, content: string) => ({
      op: "created" as const, entry: { filename: "reports.md", title, content }, fileDigest: "digest",
    }));
    toolRegistry.register(createToolSearchTool());
    toolRegistry.register(createCallTool());
    toolRegistry.register(createSkillReadTool({ store, overlay }));
    toolRegistry.register(createMemoryWriteTool({
      memoryManager: { saveMemory: save, updateMemoryById: vi.fn() }, notices: { saved: vi.fn(), skipped: vi.fn() },
    }));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, compactNewMainSessions: true, disableSessionPersistence: true,
      systemPromptBuilder: new SystemPromptBuilder({ toolRegistry, memoryManager: makePromptMemorySource() }),
    }));
    loop.initializeConversation();
    loop.provider = provider;
    const approve = (sessionId: string) => overlay.register(sessionId, {
      name: resource.skillName, description: "Ledger", body: "Formats", triggers: [], filePath: "ledger/SKILL.md",
      resources: [{ path: resource.resourcePath, bytes: 5 }],
    });
    const run = async () => {
      await loop.runTurn("go", undefined, undefined, userKeyboardTurn());
      return loop.getHistory().getMessages().filter(row => row.role === "tool_result");
    };
    return { loop, provider, run, read, save, approve };
  }

  it.each([
    ["memory_write", "save a memory", memory],
    ["skill_read", "read a skill resource", resource],
    ["memory_write", "선호를 기억해", memory],
    ["skill_read", "스킬 첨부 자료", resource],
  ] as const)("finds %s from %j and reuses its definition on a second lookup", async (name, query, args) => {
    const { loop, provider, run, approve, read, save } = openSession(
      lookup("words", query), lookup("name", name), callOnDemand("use", name, args),
    );
    approve(loop.getSessionId());
    expect(loop.sessionToolHelp).toBe("compact-file-batches");
    const scope = loop.resolveToolScope("");
    expect(scope).toMatchObject({ holdBuiltins: true, compactTools: true, resultRead: true, referenceCatalog: true, fileBatches: true });
    const results = await run();
    expect([...provider.request(0).names].sort()).toEqual([CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME]);
    sameList(provider);
    expect(new Set(provider.systemPrompts).size).toBe(1);
    for (const tool of ["memory_write", "skill_read"]) expect(provider.systemPrompts[0]?.split(`- ${tool}:`)).toHaveLength(2);
    expect(JSON.stringify(provider.messages[0])).not.toContain("<tool-definition");
    const wire = prepareMarkedToolResultsForWire(provider.messages[2] ?? []);
    const text = wire.filter(row => row.role === "tool_result").map(row => String(row.content));
    const eager = loop.deps.toolRegistry.getToolSchemasForScope({ ...scope, referenceCatalog: undefined }).filter(tool => tool.name === name);
    expect(eager).toHaveLength(1);
    expect(text[0]).toContain(renderToolDefinitions(eager));
    expect(text[1]).toContain(`${name}: call it through call_tool`);
    expect(text[1]).not.toContain("<tool-definition");
    expect(results[2]?.toolName).toBe(name);
    expect(results[2]?.isError).not.toBe(true);
    expect(name === "memory_write" ? save : read).toHaveBeenCalledOnce();
  });

  it("accepts the advertised write arguments after the duplicate check without another lookup", async () => {
    const { loop, provider, run, save } = openSession(
      toolRound("check", "memory_search", { query: "reports" }), callOnDemand("save", "memory_write", memory),
    );
    loop.deps.toolRegistry.register(readTool("memory_search"));
    const results = await run();
    expect(results.map(row => row.toolName)).toEqual(["memory_search", "memory_write"]);
    expect(results.some(row => row.isError)).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    sameList(provider);
    expect(new Set(provider.systemPrompts).size).toBe(1);
  });

  it.each(["memory_write", "skill_read"])("returns the definition for an invalid call to %s without running it", async (name) => {
    const { run, save, read } = openSession(callOnDemand("guess", name, {}));
    const [result] = await run();
    expect(result?.isError).toBe(true);
    expect(result?.content).toContain(`<tool-definition name="${name}">`);
    expect(save).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("does not grant another session's skill approval or access to unlisted files", async () => {
    const { loop, approve, run, read } = openSession(
      lookup("find", "skill_read"), callOnDemand("foreign", "skill_read", resource), said("next"),
      callOnDemand("unlisted", "skill_read", { ...resource, resourcePath: "other.md" }),
    );
    approve("another-session");
    expect((await run())[1]?.content).toContain("call skill_load");
    approve(loop.getSessionId());
    expect((await run()).at(-1)?.content).toContain("resource not listed");
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps denied tools out of the catalog, lookup results and forwarded calls", async () => {
    const { loop, provider, run, save, read } = openSession(
      lookup("lookup", "memory_write"), callOnDemand("write", "memory_write", memory), callOnDemand("read", "skill_read", resource),
    );
    loop.deps.toolRegistry.setDenyRules([{ pattern: "memory_write" }, { pattern: "skill_read" }]);
    const results = await run();
    expect(provider.systemPrompts[0]).not.toMatch(/- (memory_write|skill_read):/);
    expect(results[0]?.content).toContain("No listed tool matches");
    for (const row of results.slice(1)) expect(row.content).toContain("is not a tool of this conversation");
    expect(results).toHaveLength(3);
    expect(save).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("does not reuse a visible definition once the tool leaves the session's scope", async () => {
    const { loop, run, save } = openSession(
      lookup("lookup", "memory_write"), said("next"), lookup("again", "memory_write"), callOnDemand("write", "memory_write", memory),
    );
    expect((await run())[0]?.content).toContain('<tool-definition name="memory_write">');
    loop.deps.toolRegistry.setDenyRules([{ pattern: "memory_write" }]);
    const [, lookupResult, write] = await run();
    expect(lookupResult?.content).toContain("No listed tool matches");
    expect(write?.content).toContain("is not a tool of this conversation");
    expect(save).not.toHaveBeenCalled();
  });

  it("applies the write permission to the resolved tool even after a successful lookup", async () => {
    const { loop, run, save } = openSession(lookup("find", "memory_write"), callOnDemand("write", "memory_write", memory));
    loop.deps.permissionManager?.setRules([{ pattern: "memory_write", action: "deny" }]);
    const [definition, write] = await run();
    expect(definition?.content).toContain('<tool-definition name="memory_write">');
    expect(write).toMatchObject({ toolName: "memory_write", isError: true });
    expect(save).not.toHaveBeenCalled();
  });

  it.each([true, false])("refuses memory after a skill resource even across a lookup (forwarded %s)", async (forwarded) => {
    const call = forwarded ? callOnDemand : toolRound;
    const { loop, run, approve, read, save } = openSession(
      call("read", "skill_read", resource), lookup("find", "memory_write"), call("write", "memory_write", memory),
      said("next"), call("fresh", "memory_write", memory),
    );
    approve(loop.getSessionId());
    const [result, definition, write] = await run();
    expect(read).toHaveBeenCalledOnce();
    expect(result?.content).toContain("table");
    expect(definition?.content).toContain('<tool-definition name="memory_write">');
    expect(write?.content).toContain("external-tool-result");
    expect(save).not.toHaveBeenCalled();
    expect((await run()).at(-1)).toMatchObject({ toolUseId: "fresh", toolName: "memory_write" });
    expect(save).toHaveBeenCalledOnce();
  });
});

describe("the onDemand contract", () => {
  it("is refused on a plugin tool", () => {
    expect(() => new ToolRegistry().register(createDynamicTool({
      name: "plugin_surface", description: "x", source: "plugin", pluginId: "com.example.p", category: "read",
      jsonSchema: { type: "object", properties: {} }, onDemand: { when: "x", searchWords: "x" },
      execute: async () => ({ output: "", isError: false }),
    }))).toThrow("External tool 'plugin_surface' cannot declare onDemand");
  });
});
