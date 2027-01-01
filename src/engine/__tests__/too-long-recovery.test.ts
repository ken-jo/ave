import { describe, expect, it, vi } from "vitest";
import { ConversationLoop, type ConversationLoopDeps } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import type { RunTurnOptions, TurnCallbacks } from "../turn/types.js";
import { createCallTool } from "../../tools/call-tool.js";
import { CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, ToolRegistry } from "../../tools/registry.js";
import { EAGER_TOOL_EXPOSURE_CEILING } from "../../shared/tool-exposure-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { t } from "../../i18n/index.js";
import { freezeBoundary, renderBoundaryAsPreamble, SUMMARY_TEMPLATE_HEADERS_V1, withSummaryBoundary } from "../structured-compact.js";
import { TOO_LONG_REFUSALS } from "./support/too-long-refusals.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import {
  makeConversationLoopDeps as makeDeps,
  makeConversationLoopMemoryManager as makeMemoryManager,
  makeConversationLoopSettings as makeSettings,
} from "./conversation-loop-test-helpers.js";

const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nThe user asked for text and got it.`).join("\n\n");
const SESSION_ID = "0d7d8e0a-8f0c-4f27-9f0e-6d5b1a3c2e41";
const TOO_LONG = TOO_LONG_REFUSALS.code;

const requestChars = (params: StreamTurnParams) =>
  params.systemPrompt.length + JSON.stringify(params.messages.map(({ meta: _meta, ...sent }) => sent)).length;

/** Refuses every request over its size, whatever Ave believes the window is, and answers the others from the script. */
class SizeLimitedProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  readonly requests: StreamTurnParams[] = [];
  readonly refused: number[] = [];
  answered = 0;

  constructor(
    private readonly maxChars: number,
    private readonly answers: StreamEvent[][] = [],
    private readonly refusal: StreamEvent[] = [TOO_LONG],
  ) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.requests.push(params);
    if (requestChars(params) > this.maxChars) {
      this.refused.push(this.requests.length);
      yield* this.refusal;
      return;
    }
    yield* this.answers[this.answered++] ?? [
      { type: "text_delta", text: "done" },
      { type: "message_complete", stopReason: "end_turn" },
    ];
  }
}

// gpt-4o shortens at 78,400 tokens; this conversation is about 45,000.
const HISTORY: GenericMessage[] = Array.from({ length: 15 }, (_, turn): GenericMessage[] => [
  { role: "user", content: `question ${turn} ${"word ".repeat(300)}` },
  { role: "assistant", content: `answer ${turn} ${"text ".repeat(2_100)}` },
]).flat();
const HISTORY_CHARS = JSON.stringify(HISTORY).length;

const toolCall = (n: number): StreamEvent[] => [
  { type: "tool_call", id: `call-${n}`, name: "probe", input: { n } },
  { type: "message_complete", stopReason: "tool_use" },
];

async function setup(provider: LLMProvider, options: {
  history?: GenericMessage[];
  review?: ReturnType<typeof vi.fn>;
  autoCompact?: boolean;
  deps?: Partial<ConversationLoopDeps>;
} = {}) {
  const review = options.review ?? vi.fn(async () => SUMMARY);
  const registry = new ToolRegistry();
  registry.register(createDynamicTool({
    name: "probe", description: "returns text", source: "builtin", category: "read", isReadOnly: () => true,
    jsonSchema: { type: "object", properties: { n: { type: "number" } } },
    execute: async () => ({ output: "R".repeat(24_000), isError: false }),
  }));
  const loop = new ConversationLoop(makeDeps({
    settingsService: makeSettings(options.autoCompact ?? true, "gpt-4o", "openai"),
    memoryManager: makeMemoryManager(options.history ?? structuredClone(HISTORY), SESSION_ID),
    memoryReviewer: { review } as unknown as NonNullable<ConversationLoopDeps["memoryReviewer"]>,
    toolRegistry: registry,
    permissionManager: new PermissionManager(),
    ...options.deps,
  }));
  await loop.resetAndResume(SESSION_ID);
  (loop as unknown as { provider: LLMProvider }).provider = provider;
  const events: string[] = [];
  const callbacks: TurnCallbacks = {
    onCompactStarted: () => events.push("started"),
    onCompactOccurred: () => events.push("shortened"),
    onError: (_message, notice, _category, operation) => events.push(operation ? `notice:${operation}` : `error:${notice}`),
  };
  const run = (signal?: AbortSignal, turnOptions: Partial<RunTurnOptions> = {}) =>
    loop.runTurn("the newest question", callbacks, signal, { ...userKeyboardTurn(), ...turnOptions });
  const notices = () => loop.getHistory().getMessages().filter((row) => row.meta?.systemNotice !== undefined);
  return { loop, run, events, review, notices };
}

describe("a request the provider refuses as too long", () => {
  it.each(Object.entries(TOO_LONG_REFUSALS))("is shortened and sent once more below the own threshold (%s)", async (_name, refusal) => {
    const provider = new SizeLimitedProvider(HISTORY_CHARS * 0.6, [], [refusal]);
    const { run, events, review, notices } = await setup(provider);

    const result = await run();

    expect(result).toMatchObject({ stopReason: "end_turn", text: "done" });
    expect(provider.requests).toHaveLength(2);
    expect(provider.refused).toEqual([1]);
    expect(review).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["started", "shortened"]);
    expect(notices()).toEqual([]);
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("the newest question");
  });

  it("asks for the summary with less text than was refused", async () => {
    const provider = new SizeLimitedProvider(HISTORY_CHARS * 0.6);
    const { run, review } = await setup(provider);

    await run();

    expect(String(review.mock.calls[0]?.[1]).length).toBeLessThan(HISTORY_CHARS / 1.6);
  });

  it("recovers in the middle of a turn and repeats what the turn needs", async () => {
    const provider = new SizeLimitedProvider(HISTORY_CHARS + 60_000, [toolCall(0), toolCall(1), toolCall(2)]);
    const { run, events } = await setup(provider, { deps: { systemPromptBuilder: {
      build: () => "system",
      setActiveRolePrompt: vi.fn(),
      turnContextItems: () => [{ key: "fixture", text: "context of this turn" }],
    } as unknown as ConversationLoopDeps["systemPromptBuilder"] } });

    const result = await run();

    expect(result.stopReason).toBe("end_turn");
    expect(provider.refused).toHaveLength(1);
    expect(events).toEqual(["started", "shortened"]);
    const [refused, repeat] = provider.requests.slice((provider.refused[0] ?? 0) - 1);
    if (!refused || !repeat) throw new Error("the refused request was not repeated");
    expect(requestChars(repeat)).toBeLessThan(requestChars(refused));
    expect(JSON.stringify(repeat.messages)).toContain("the newest question");
    expect(JSON.stringify(repeat.messages)).toContain("context of this turn");
  });

  it("still passes calls on to a tool that was looked up before the shortening of the same turn", async () => {
    const plugin = "com.example.meeting";
    const execute = vi.fn(async () => ({ output: "R".repeat(24_000), isError: false }));
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: TOOL_SEARCH_TOOL_NAME, description: "finds tools", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
      execute: async () => ({ output: "unreachable", isError: false }),
    }));
    registry.register(createCallTool());
    // More extension tools than are offered in full, so all of them are looked up.
    for (let n = 0; n <= EAGER_TOOL_EXPOSURE_CEILING; n += 1) registry.register(createDynamicTool({
      name: `meeting_${n}`, description: `meeting ${n}`, source: "plugin", pluginId: plugin, category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      execute,
    }));
    const round = (id: string, name: string, input: Record<string, unknown>): StreamEvent[] => [
      { type: "tool_call", id, name, input }, { type: "message_complete", stopReason: "tool_use" },
    ];
    const call = (id: string) => round(id, CALL_TOOL_NAME, { name: "meeting_0", arguments: { id } });
    const provider = new SizeLimitedProvider(HISTORY_CHARS + 30_000, [round("find", TOOL_SEARCH_TOOL_NAME, { query: "meeting_0" }), call("a"), call("b"), call("c")]);
    const { run, events, loop } = await setup(provider, { deps: {
      toolRegistry: registry, forcedActivePluginIds: new Set([plugin]),
      pluginRuntime: { listPluginIds: () => [plugin], isPluginEnabled: () => true } as unknown as ConversationLoopDeps["pluginRuntime"],
    } });

    const result = await run();

    expect(result.stopReason).toBe("end_turn");
    expect(provider.refused).toHaveLength(1);
    expect(events).toEqual(["started", "shortened"]);
    const [refused, repeat] = provider.requests.slice((provider.refused[0] ?? 0) - 1);
    expect(refused?.tools?.map((tool) => tool.name)).not.toContain("meeting_0");
    expect(repeat?.tools).toEqual(refused?.tools);
    expect(JSON.stringify(repeat?.messages)).toContain("meeting_0");
    // Refused after the lookup and a first call, with calls still to come.
    expect([3, 4]).toContain(provider.refused[0]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(loop.getHistory().getMessages().filter((row) => row.role === "tool_result" && row.isError)).toEqual([]);
  });

  it("recovers a turn whose own tool results are all there is to shorten", async () => {
    const provider = new SizeLimitedProvider(130_000, Array.from({ length: 7 }, (_, n) => toolCall(n)));
    const { run, events } = await setup(provider, { history: [] });

    const result = await run();

    expect(result.stopReason).toBe("end_turn");
    expect(provider.refused).toHaveLength(1);
    // One round lies outside the kept ones; the kept results become stubs, and the question stays.
    expect(events[0]).toBe("started");
    expect(events.filter((event) => event.startsWith("error"))).toEqual([]);
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain("the newest question");
  });

  it("ends with the clear error when the repeat is refused too", async () => {
    const provider = new SizeLimitedProvider(0);
    const { run, events, review, notices } = await setup(provider);

    const result = await run();

    expect(result.stopReason).toBe("context-error");
    expect(provider.requests).toHaveLength(2);
    expect(review).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["started", "shortened", "error:context-error"]);
    expect(notices()).toHaveLength(1);
  });

  it("does not repeat a shortening that failed", async () => {
    const provider = new SizeLimitedProvider(0);
    const { run, events, review } = await setup(provider, { review: vi.fn(async () => { throw new Error("summary failed"); }) });

    const result = await run();

    expect(result.stopReason).toBe("context-error");
    expect(provider.requests).toHaveLength(1);
    expect(events).toEqual(["started", "notice:compaction", "error:context-error"]);
    expect(review.mock.calls.length).toBeGreaterThan(0);
  });

  it("keeps a conversation over the limit whose summary fails twice each time: a notice, an end to the requests, and a way out by hand", async () => {
    const provider = new SizeLimitedProvider(HISTORY_CHARS * 0.6);
    const { run, events, review, loop } = await setup(provider, { review: vi.fn(async () => "OK") });
    const original = structuredClone(HISTORY).map(({ content }) => content);
    const exhausted = vi.fn();
    const requests: number[] = [];

    for (let turn = 0; turn < 6; turn += 1) {
      const from = review.mock.calls.length;
      events.length = 0;
      const { stopReason } = await loop.runTurn("the newest question", {
        onError: (_message, notice, _category, operation) => events.push(operation ? `notice:${operation}` : `error:${notice}`),
        onRecoveryExhausted: exhausted,
      }, undefined, userKeyboardTurn());
      expect(stopReason).toBe("context-error");
      expect(events.at(-1)).toBe("error:context-error");
      expect(events.includes("notice:compaction")).toBe(review.mock.calls.length > from);
      requests.push(review.mock.calls.length - from);
    }

    expect(requests).toEqual([2, 2, 2, 0, 0, 0]);
    expect(exhausted).toHaveBeenCalled();
    expect(loop.getHistory().getMessages().slice(0, original.length).map(({ content }) => content)).toEqual(original);

    const failed = await loop.manualCompact();
    expect(failed.compacted).toBe(false);
    expect(failed.summary).toContain(t("be_conversationLoop.summaryIncomplete"));
    review.mockResolvedValue(SUMMARY);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect((await run()).stopReason).toBe("end_turn");
  });

  it("shortens a conversation over the limit with a model that always leaves out a section", async () => {
    const { run, review } = await setup(new SizeLimitedProvider(HISTORY_CHARS * 0.6), {
      review: vi.fn(async () => SUMMARY.replace("## Open Blockers\n", "")),
    });
    expect((await run()).stopReason).toBe("end_turn");
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("opens a stored conversation whose summary is a text without sections, and sends that text as before", async () => {
    const raw = "The person plans a harbour trip in May.";
    const boundary = freezeBoundary({
      templateVersion: 1, structuredSummary: { templateVersion: 1, sections: {}, raw }, recentVerbatim: [],
      pinnedArtifacts: [], toolBoundaryLedger: [], createdAt: "2026-12-01T00:00:00.000Z", compactNum: 1,
    });
    const stored: GenericMessage[] = JSON.parse(JSON.stringify([
      ...withSummaryBoundary([], { compactNum: 1, summary: renderBoundaryAsPreamble(boundary), trigger: "auto-compact", createdAt: boundary.createdAt })
        .map((row) => ({ ...row, meta: { ...row.meta, boundary } })),
      { role: "user", content: "a later question" }, { role: "assistant", content: "a later answer" },
    ]));
    const provider = new SizeLimitedProvider(Infinity);
    const { run, loop } = await setup(provider, { history: structuredClone(stored) });

    expect(loop.getHistory().getMessages()[0]).toMatchObject({ content: stored[0]?.content, meta: { boundary: { structuredSummary: { raw } } } });
    expect((await run()).stopReason).toBe("end_turn");
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain(raw);
  });

  it("ends as stopped, without an error, when the person stops during the shortening", async () => {
    const stop = new AbortController();
    const provider = new SizeLimitedProvider(0);
    const { run, events, notices } = await setup(provider, {
      review: vi.fn(async () => { stop.abort(); throw new DOMException("stopped", "AbortError"); }),
    });

    const result = await run(stop.signal);

    expect(result.stopReason).toBe("interrupted");
    expect(provider.requests).toHaveLength(1);
    expect(events).toEqual(["started"]);
    expect(notices()).toEqual([]);
  });

  it.each([
    ["text", { type: "text_delta", text: "Half an answer" }],
    ["reasoning", { type: "reasoning_delta", text: "Thinking" }],
    ["a tool call", { type: "tool_call", id: "call-0", name: "probe", input: { n: 0 } }],
  ] satisfies [string, StreamEvent][])("is not repeated after %s of the round went out", async (_name, first) => {
    const provider = new SizeLimitedProvider(0, [], [first, TOO_LONG]);
    const { run, events } = await setup(provider);

    const result = await run();

    expect(result.stopReason).toBe("context-error");
    expect(provider.requests).toHaveLength(1);
    expect(events).toEqual(["error:context-error"]);
  });

  it("does not repeat after a provider retracts the text it streamed", async () => {
    const provider = new SizeLimitedProvider(0, [], [
      { type: "text_delta", text: "Partial answer" },
      { type: "text_replaced", text: "" },
      TOO_LONG,
    ]);
    const { run, events } = await setup(provider);

    expect((await run()).stopReason).toBe("context-error");
    expect(provider.requests).toHaveLength(1);
    expect(events).toEqual(["error:context-error"]);
  });

  it("spends no second shortening in a turn that began with one", async () => {
    const provider = new SizeLimitedProvider(0);
    const { loop, run, events } = await setup(provider);
    loop.contextErrorPending = true;

    const result = await run();

    expect(result.stopReason).toBe("context-error");
    expect(provider.requests).toHaveLength(1);
    expect(events).toEqual(["started", "shortened", "error:context-error"]);
  });

  it("recovers with automatic shortening off and with a single round left", async () => {
    const provider = new SizeLimitedProvider(HISTORY_CHARS * 0.6);
    const { run, events } = await setup(provider, { autoCompact: false });

    const result = await run(undefined, { maxRounds: 1 });

    expect(result).toMatchObject({ stopReason: "end_turn", text: "done" });
    expect(events).toEqual(["started", "shortened"]);
  });
});

describe("a fixed part over the threshold", () => {
  // The instructions alone are about 85,000 tokens; gpt-4o shortens at 78,400.
  const FIXED = "rule ".repeat(68_000);
  const systemPromptBuilder = { build: () => FIXED, setActiveRolePrompt: vi.fn() } as unknown as ConversationLoopDeps["systemPromptBuilder"];

  it("is shortened once, and again only after the conversation grew by a quarter of the threshold", async () => {
    const provider = new SizeLimitedProvider(Number.POSITIVE_INFINITY);
    const { loop, run, events } = await setup(provider, { deps: { systemPromptBuilder } });
    for (let turn = 0; turn < 5; turn += 1) expect((await run()).stopReason).toBe("end_turn");
    expect(events).toEqual(["started", "shortened"]);

    loop.getHistory().append({ role: "assistant", content: "text ".repeat(16_000) });
    await run();
    expect(events.filter((event) => event === "started")).toHaveLength(2);
    expect(provider.requests).toHaveLength(6);
  });

  it("is not shortened every other turn when it ends just below the threshold", async () => {
    // About 58,000 tokens are fixed, so the shortening of the first turn ends near 76,000, and each turn adds 2,000.
    const almost = { build: () => "rule ".repeat(46_400), setActiveRolePrompt: vi.fn() } as unknown as ConversationLoopDeps["systemPromptBuilder"];
    const provider = new SizeLimitedProvider(Number.POSITIVE_INFINITY);
    const { loop, run, events } = await setup(provider, { deps: { systemPromptBuilder: almost } });
    for (let turn = 0; turn < 8; turn += 1) {
      loop.getHistory().append({ role: "assistant", content: "text ".repeat(1_600) });
      await run();
    }
    expect(events.filter((event) => event === "started")).toHaveLength(1);
  });

  it("is still shortened when the provider refuses it while it is held", async () => {
    const provider = new SizeLimitedProvider(Number.POSITIVE_INFINITY);
    const { run, events } = await setup(provider, { deps: { systemPromptBuilder } });
    await run();
    await run();
    expect(events).toEqual(["started", "shortened"]);
    vi.spyOn(provider, "streamTurn").mockImplementationOnce(async function* () { yield TOO_LONG; });
    await run();
    expect(events.filter((event) => event === "started")).toHaveLength(2);
  });
});
