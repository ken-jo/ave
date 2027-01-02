import { describe, it, expect, vi } from "vitest";
import { PostTurnHookChain } from "../../hooks/post-turn-hook-chain.js";
import type { SessionMetadata } from "../../memory/session-repository.js";

import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams,
} from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { createCallTool } from "../../tools/call-tool.js";
import { TOOL_SEARCH_TOOL_NAME } from "../../tools/registry.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import type { ScheduleRunRecord } from "../../shared/routines-types.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { makeTurnJournalStore, ENOUGH_TO_HOLD_BACK } from "./support/conversation-loop-fixtures.js";
import { endTurnScript } from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

class RecordingProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private index = 0;
  readonly observedToolNames: string[][] = [];

  constructor(private readonly turns: StreamEvent[][]) {}

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.observedToolNames.push((input.tools ?? []).map((t) => t.name));
    yield* this.turns[this.index++] ?? [];
  }
}

function readonlyPluginTool(name: string, pluginId: string) {
  return createDynamicTool({
    name,
    description: `${name} desc`,
    source: "plugin" as const,
    category: "read" as const,
    pluginId,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  });
}

function makeLoop(opts: {
  provider: LLMProvider;
  headless?: boolean;
  inactivePluginIds?: Set<string>;
  extraMeetingTools?: number;
  listScheduleRunRecords?: () => ScheduleRunRecord[];
  listedSkills?: () => { name: string; description: string }[];
}): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(
    createDynamicTool({
      name: TOOL_SEARCH_TOOL_NAME,
      description: "도구 검색",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: {
        type: "object",
        required: ["query"],
        properties: { query: { type: "string" } },
      },
      execute: async () => ({ output: "unreachable", isError: false }),
    }),
  );
  toolRegistry.register(createCallTool());
  if (opts.listedSkills) {
    toolRegistry.register(createDynamicTool({
      name: "skill_load", source: "builtin", category: "read", description: "Read a skill",
      jsonSchema: { type: "object", properties: {} }, isReadOnly: () => true,
      execute: async () => ({ output: "ok", isError: false }),
    }));
  }
  toolRegistry.register(
    readonlyPluginTool("meeting_start", "com.example.meeting"),
  );
  toolRegistry.register(
    readonlyPluginTool("meeting_stop", "com.example.meeting"),
  );
  toolRegistry.register(readonlyPluginTool("email_list", "com.example.email"));
  toolRegistry.register(
    readonlyPluginTool("samplemail_email_list", "com.example.samplemail"),
  );
  toolRegistry.register(
    createDynamicTool({
      name: "mcp_fetch",
      description: "MCP fetch",
      source: "mcp",
      category: "read",
      mcpServerId: "browser",
      jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: "mcp", isError: false }),
    }),
  );
  for (let i = 0; i < (opts.extraMeetingTools ?? 0); i += 1) {
    toolRegistry.register(
      readonlyPluginTool(`meeting_extra_${i}`, "com.example.meeting"),
    );
  }

  const inactive = opts.inactivePluginIds ?? new Set<string>();

  const loop = new ConversationLoop({
    settingsService: {
      get: (key: string) => (key === "experimental" ? {} : fakeLlmSettings()),
      getSecret: () => "test-key",
    },
    systemPromptBuilder: {
      build: () => "system",
      setToolScope: () => {},
      listedSkills: opts.listedSkills,
    },
    toolRegistry,
    memoryManager: {
      sessions: {
        ...makeTurnJournalStore(),
        saveSession: () => {},
        listSessions: () => [],
        listScheduleRunRecords: opts.listScheduleRunRecords,
      },
    },
    pluginRuntime: {
      listPluginIds: () => [
        "com.example.meeting",
        "com.example.email",
        "com.example.samplemail",
      ],
      isPluginEnabled: (pluginId: string) => !inactive.has(pluginId),
    },
    // Plugin scope is host-selected; natural-language keywords cannot activate tools.
    forcedActivePluginIds: ["com.example.meeting"],
    headless: opts.headless,
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  (loop as unknown as { provider: LLMProvider | null }).provider =
    opts.provider;
  return loop;
}

describe("ConversationLoop — eager active-plugin tool exposure (#1176)", () => {
  it("exposes the active plugin's whole suite eagerly with zero tool_search (indexer-like)", async () => {
    const provider = new RecordingProvider([
      [
        { type: "tool_call", id: "tu-1", name: "meeting_stop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "완료" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const listedSkills = vi.fn(() => []);
    const loop = makeLoop({ provider, listedSkills });
    loop.deps.toolRegistry.register(createDynamicTool({
      name: "large_builtin", description: "x ".repeat(40_000), source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "", isError: false }),
    }));
    const result = await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(result.text).toBe("완료");

    expect(provider.observedToolNames[0]).toContain("meeting_start");
    expect(provider.observedToolNames[0]).toContain("meeting_stop");
    expect(provider.observedToolNames[0]).not.toContain("email_list");
    const searchCalls = loop
      .getHistory()
      .getMessages()
      .filter(
        (m) => m.role === "tool_result" && m.toolName === TOOL_SEARCH_TOOL_NAME,
      );
    expect(searchCalls).toHaveLength(0);
    expect(listedSkills).not.toHaveBeenCalled();
  });

  it("keeps a reopened conversation's tools held back after its catalog shrinks, until a new conversation", async () => {
    const first = makeLoop({ provider: new RecordingProvider(endTurnScript("ok")), extraMeetingTools: ENOUGH_TO_HOLD_BACK });
    const { memoryManager } = first.deps;
    let saved: SessionMetadata = { title: "Notes" };
    Object.assign(memoryManager.sessions, {
      readSessionMetadataStrict: () => storedMetadata(saved),
      updateSessionMetadata: async (_id: string, edit: (current: SessionMetadata | null) => SessionMetadata | undefined) => {
        saved = edit(saved) ?? saved;
      },
    });
    first.deps.postTurnHookChain = new PostTurnHookChain({ memoryManager });
    await first.runTurn("Take notes", undefined, undefined, { ...userKeyboardTurn() });
    expect(first.extensionToolsHeldBack).toBe(true);
    expect(saved.title).toBe("Notes");
    expect(saved.extensionToolsHeldBack).toBe(true);

    const resumed = makeLoop({ provider: new RecordingProvider(endTurnScript("ok")) });
    Object.assign(resumed.deps.memoryManager.sessions, {
      readSessionMetadataStrict: () => storedMetadata(saved),
      loadSession: () => first.getHistory().getMessages(),
      saveSession: async () => {},
    });
    expect(await resumed.loadSession(first.getSessionId())).toBe(true);
    expect(resumed.resolveToolScope("").deferral).toBe(true);
    await resumed.newConversation();
    expect(resumed.resolveToolScope("").deferral).toBe(false);
  });
});

describe("ConversationLoop — active/inactive plugin gating (#1176)", () => {
  it("hides a disabled plugin's tools from both schema and catalog", async () => {
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop({
      provider,
      inactivePluginIds: new Set(["com.example.meeting"]),
    });
    await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(provider.observedToolNames[0]).not.toContain("meeting_start");
    expect(provider.observedToolNames[0]).not.toContain("meeting_stop");
    expect(provider.observedToolNames[0]).toContain(TOOL_SEARCH_TOOL_NAME);
  });

  it("re-exposes the suite once the plugin is active again", async () => {
    const provider = new RecordingProvider(endTurnScript("ok"));
    const loop = makeLoop({ provider });
    await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(provider.observedToolNames[0]).toContain("meeting_start");
    expect(provider.observedToolNames[0]).toContain("meeting_stop");
  });

  // Forced scope bypasses carry-forward; only the per-turn enabled check can drop disabled tools.
  it("re-disabling a forced-active plugin drops its tools even though onPluginDisabled cannot prune forced scope", async () => {
    const provider = new RecordingProvider([
      [
        { type: "text_delta", text: "meeting scoped" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "after disable" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const inactivePluginIds = new Set<string>();
    const loop = makeLoop({ provider, inactivePluginIds });
    await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(provider.observedToolNames[0]).toContain("meeting_start");

    inactivePluginIds.add("com.example.meeting");
    loop.onPluginDisabled("com.example.meeting");
    await loop.runTurn("계속 진행해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(provider.observedToolNames[1]).not.toContain("meeting_start");
    expect(provider.observedToolNames[1]).not.toContain("meeting_stop");
  });
});

describe("ConversationLoop — the limit for extension tools", () => {
  it("holds the tools of a large extension back", async () => {
    const extra = ENOUGH_TO_HOLD_BACK;
    const provider = new RecordingProvider([
      [
        {
          type: "tool_call",
          id: "tu-1",
          name: TOOL_SEARCH_TOOL_NAME,
          input: { query: "meeting_stop" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "tool_call", id: "tu-2", name: "call_tool", input: { name: "meeting_stop", arguments: {} } },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "완료" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop({
      provider,
      extraMeetingTools: extra,
      headless: true,
    });
    const result = await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(result.text).toBe("완료");

    expect(provider.observedToolNames[0]).not.toContain("meeting_start");
    expect(provider.observedToolNames[0]).not.toContain("meeting_stop");
    expect(provider.observedToolNames[0]).toContain(TOOL_SEARCH_TOOL_NAME);
    expect(result.toolCalls.at(-1)).toMatchObject({ name: "meeting_stop", input: {} });
    expect(provider.observedToolNames[1]).toEqual(provider.observedToolNames[0]);
  });

  it("includes a schedule result recorded during the final tool round in the cap finalizer", async () => {
    const requests: StreamTurnParams[] = [];
    const records: ScheduleRunRecord[] = [];
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(params) {
        requests.push(params);
        if (requests.length === 1) {
          records.push({
            kind: "schedule-run", id: "busy-result", title: "Status check", recordedAt: Date.now(),
            run: { routineId: "status", firedAt: new Date().toISOString(), status: "skipped", reason: { code: "chat-busy" } },
          });
          yield { type: "tool_call", id: "search", name: TOOL_SEARCH_TOOL_NAME, input: { query: "meeting_stop" } };
          yield { type: "message_complete", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", text: "Final summary" };
          yield { type: "message_complete", stopReason: "end_turn" };
        }
      },
    };
    const loop = makeLoop({
      provider, extraMeetingTools: ENOUGH_TO_HOLD_BACK, headless: true,
      listScheduleRunRecords: () => records,
    });

    const result = await loop.runTurn("Summarize the meeting", undefined, undefined, { ...userKeyboardTurn(), maxRounds: 1 });
    expect(result).toMatchObject({ text: "Final summary", stopReason: "round-cap" });
    expect(requests).toHaveLength(2);
    expect(requests.map(({ messages }) => messages.flatMap(({ meta }) =>
      meta?.scheduleRunId === undefined ? [] : [meta.scheduleRunId]))).toEqual([[], ["busy-result"]]);
    expect(JSON.stringify(requests[1]?.messages)).toContain("chat-busy");
    expect(requests[1]?.tools).toBeUndefined();
  });

  it("finalizes a skill-only lookup at the round cap just like a successful tool lookup", async () => {
    const provider = new RecordingProvider([
      [
        { type: "tool_call", id: "search", name: TOOL_SEARCH_TOOL_NAME, input: { query: "changelog" } },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      ...endTurnScript("Found the skill"),
    ]);
    const loop = makeLoop({ provider, listedSkills: () => [{ name: "changelog", description: "Release notes" }] });
    const result = await loop.runTurn("Find the changelog skill", undefined, undefined, { ...userKeyboardTurn(), maxRounds: 1 });
    expect(result).toMatchObject({ text: "Found the skill", stopReason: "round-cap" });
    expect(provider.observedToolNames).toHaveLength(2);
  });

  it("reports the lookup as a loop decision so the round it bought is attributable", async () => {
    const provider = new RecordingProvider([
      [
        {
          type: "tool_call",
          id: "tu-1",
          name: TOOL_SEARCH_TOOL_NAME,
          input: { query: "meeting_stop" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "완료" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop({
      provider,
      extraMeetingTools: ENOUGH_TO_HOLD_BACK,
      headless: true,
    });
    const decisions: TurnDecisionEvent[] = [];

    await loop.runTurn("회의 정리해줘", {
      onDecision: (event) => { decisions.push(event); },
    }, undefined, { ...userKeyboardTurn() });

    expect(decisions).toContainEqual(expect.objectContaining({
      kind: "tool_search",
      branch: "found",
      data: expect.objectContaining({ requested: 1 }),
    }));
  });

  it("keeps the tools of a small extension in the list, however large the builtins are", async () => {
    const extra = 3;
    const provider = new RecordingProvider([
      [
        { type: "tool_call", id: "tu-1", name: "meeting_stop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "완료" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = makeLoop({
      provider,
      extraMeetingTools: extra,
      headless: true,
    });
    const result = await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(result.text).toBe("완료");

    expect(provider.observedToolNames[0]).toContain("meeting_start");
    expect(provider.observedToolNames[0]).toContain("meeting_stop");
    const searchCalls = loop
      .getHistory()
      .getMessages()
      .filter(
        (m) => m.role === "tool_result" && m.toolName === TOOL_SEARCH_TOOL_NAME,
      );
    expect(searchCalls).toHaveLength(0);
  });
});

describe("ConversationLoop — headless MCP scope (#1176 eager)", () => {
  it("keeps MCP tools out of a headless turn (eager mode, no MCP in scope)", async () => {
    const provider = new RecordingProvider(endTurnScript("no mcp"));
    const loop = makeLoop({ provider, headless: true });
    const result = await loop.runTurn("회의 정리해줘", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(result.text).toBe("no mcp");
    expect(provider.observedToolNames[0]).not.toContain("mcp_fetch");
    expect(provider.observedToolNames[0]).toContain("meeting_start");
    expect(provider.observedToolNames[0]).toContain("meeting_stop");
  });
});
