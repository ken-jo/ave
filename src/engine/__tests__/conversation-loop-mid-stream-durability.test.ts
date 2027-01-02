// Completed rounds and partial streams must survive process exit without relying on finally.
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams, StructuredOutputRequest } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { turnInflightPath } from "../../memory/session-turn-journal.js";
import * as journalStorage from "../../memory/session-turn-journal.js";
import * as atomicFile from "../../lib/atomic-file.js";
import { answeredModelList, fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { getLlmVendorSettings } from "../../shared/llm-vendor-defaults.js";
import { SessionOwnerLostError } from "../../shared/host-exit-abort.js";
import { serializeHistoryMessage } from "../../shared/chat-history.js";
import { historyToEntries, interruptedTurnOffer } from "../../ui/renderer/utils/history.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { interruptRunningTurnsForExit } from "../turn/turn-journal.js";
import { SubAgentRunner, exactToolScope } from "../subagent-runner.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { makeConversationPermissionDeps } from "./support/conversation-loop-fixtures.js";
import { streamedKeyboardTurn, userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

import { deferTurnCompletion, runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import { legacyChatSink } from "../../__tests__/support/legacy-chat-sink.js";
import type { ChatStreamEvent } from "../../lib/chat-stream-state.js";
import type { PlatformConversationEvent } from "../conversation-platform-protocol.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { SettingsService, type LLMSettings } from "../../data/settings-store.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { readSecretsThrough } from "../../__tests__/support/settings-secrets.js";
import { TransientStructuredOutputError } from "../llm/structured-output-error.js";

const SESSION_ID = "5d1e2f3a-46a9-493a-8a3e-f277ba673230";

type Step = StreamEvent[] | "block" | ((params: StreamTurnParams) => AsyncIterable<StreamEvent>);

class ScriptedProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private index = 0;
  readonly seen: GenericMessage[][] = [];

  constructor(
    private readonly steps: Step[],
    private readonly onStreamStart?: (round: number) => void,
  ) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    const round = this.index++;
    this.seen.push(structuredClone(params.messages) as GenericMessage[]);
    this.onStreamStart?.(round);
    const step = this.steps[round];
    if (step === "block") {
      yield* waitForAbort(params);
      return;
    }
    if (typeof step === "function") {
      yield* step(params);
      return;
    }
    yield* step ?? [{ type: "text_delta", text: "(out of script)" }, { type: "message_complete", stopReason: "end_turn" }];
  }
}

async function* waitForAbort(params: StreamTurnParams): AsyncIterable<StreamEvent> {
  await new Promise<never>((_resolve, reject) => {
    const abort = () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (params.abortSignal?.aborted) return abort();
    params.abortSignal?.addEventListener("abort", abort, { once: true });
  });
}

function streamThenBlock(text: string, onStreamed: () => void): Step {
  return async function* (params) {
    yield { type: "text_delta", text };
    onStreamed();
    yield* waitForAbort(params);
  };
}

function okTool(name: string, output: string, parallelSafe = false) {
  return createDynamicTool({
    name,
    description: name,
    parallelSafe,
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output, isError: false }),
  });
}

// Long enough to earn a suggestion call (shorter answers are skipped by rule).
const ANSWER = "An answer long enough to earn a suggested follow-up reply.";

function toolRound(text: string, id: string, name: string): StreamEvent[] {
  return [
    { type: "text_delta", text },
    { type: "tool_call", id, name, input: {} },
    { type: "message_complete", stopReason: "tool_use" },
  ];
}

function buildLoop(
  memoryManager: MemoryManager,
  toolRegistry: ToolRegistry,
  provider: LLMProvider,
  settings: ReturnType<typeof fakeLlmSettings> & Pick<LLMSettings, "compactionModelSelection"> = fakeLlmSettings(),
  suggestedRepliesEnabled = true,
  overrides: Partial<ConstructorParameters<typeof ConversationLoop>[0]> = {},
): ConversationLoop {
  const loop = new ConversationLoop({
    settingsService: {
      get: (key: string) => key === "features" ? { suggestedRepliesEnabled } : settings,
      getSaved: () => ({ suggestedRepliesEnabled }),
      onChanged: () => () => {},
      getSecret: () => "test-key",
      getSecrets(keys: readonly string[]) { return readSecretsThrough(this, keys); },
    },
    systemPromptBuilder: { build: () => "system" },
    toolRegistry,
    memoryManager,
    ...makeConversationPermissionDeps(),
    ...overrides,
  } as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
  (loop as { provider: LLMProvider | null }).provider = provider;
  loop.replaceSessionIdentity(SESSION_ID);
  return loop;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-mid-stream-"));
});

afterEach(async () => {
  // A turn left running would be counted by the next test's quit, so stop it here and fail the test that leaked it.
  const leaked = await interruptRunningTurnsForExit(3_000);
  vi.restoreAllMocks();
  await cleanupTmpDir(dir);
  expect(leaked, "a test left a conversation turn running").toEqual({ turns: 0, settled: true });
});

/** A one-shot event a test can await; firing it before anyone waits is fine. */
function signal(): { fire: () => void; fired: Promise<void> } {
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => { fire = resolve; });
  return { fire, fired };
}

/** Waits for a test event, failing at once with a clear message if the run settles before it fires. */
function beforeSettled(event: Promise<void>, run: Promise<unknown>, name: string): Promise<void> {
  return Promise.race([event, run.then(() => { throw new Error(`turn settled before ${name}`); })]);
}

/**
 * Polls on-disk state that no callback announces. It has no deadline of its own: the test timeout bounds it, and it
 * stops polling once the test finishes, so a slow host cannot fail it early.
 */
function waitFor(predicate: () => boolean): Promise<void> {
  let finished = false;
  onTestFinished(() => { finished = true; });
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (finished) return reject(new Error("test finished before the condition held"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("mid-stream durability", () => {
  it.each([false, true])("recovers a completed call while its sibling is still running (later call completes first: %s)", async (laterFirst) => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const registry = new ToolRegistry();
    registry.register(okTool("finished_tool", "finished output", true));
    // Made before the turn starts, so the finally below releases the tool even when it starts late.
    const started = signal();
    const release = signal();
    registry.register(createDynamicTool({
      name: "waiting_tool",
      description: "waits for release",
      source: "builtin",
      category: "read",
      parallelSafe: true,
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => {
        started.fire();
        await release.fired;
        return { output: "second output", isError: false };
      },
    }));
    // Reverse completion order covers insertion ahead of an already persisted sibling.
    const calls: StreamEvent[] = [
      { type: "tool_call", id: "finished", name: "finished_tool", input: {} },
      { type: "tool_call", id: "waiting", name: "waiting_tool", input: {} },
    ];
    if (laterFirst) calls.reverse();
    const provider = new ScriptedProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = buildLoop(memoryManager, registry, provider);
    const turn = loop.runTurn("batch question", undefined, undefined, { ...userKeyboardTurn() });
    const crashed = mkdtempSync(join(tmpdir(), "ave-batch-crashed-"));
    let passed = false;
    try {
      const transcript = join(dir, "sessions", SESSION_ID + ".jsonl");
      await beforeSettled(started.fired, turn, "waiting_tool started");
      await waitFor(() => existsSync(transcript)
        && readFileSync(transcript, "utf8").includes('"toolUseId":"finished"'));
      cpSync(join(dir, "sessions"), join(crashed, "sessions"), { recursive: true });
      const restored = (new MemoryManager({ aveDir: crashed }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
      const results = restored.filter((row) => row.role === "tool_result");
      expect(results.map((row) => row.toolUseId)).toEqual(laterFirst ? ["waiting", "finished"] : ["finished", "waiting"]);
      expect(results.find((row) => row.toolUseId === "finished")).toMatchObject({ content: "finished output" });
      expect(results.find((row) => row.toolUseId === "finished")?.isError).not.toBe(true);
      expect(results.find((row) => row.toolUseId === "waiting")).toMatchObject({ isError: true, meta: { toolDisplay: { cancelled: true } } });
      expect(restored[1]).toMatchObject({ role: "assistant", toolCalls: calls.map((call) => expect.objectContaining({ id: "id" in call ? call.id : "" })) });
      passed = true;
    } finally {
      release.fire();
      if (passed) {
        await turn;
      } else {
        // Keep the first failure; stop the turn so it cannot outlive this test.
        loop.abortCurrentTurn();
        await turn.catch(() => undefined);
      }
      await cleanupTmpDir(crashed);
    }
    const saved = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(saved.filter((row) => row.role === "tool_result").map((row) => row.toolUseId))
      .toEqual(laterFirst ? ["waiting", "finished"] : ["finished", "waiting"]);
    expect(provider.seen[1].filter((row) => row.role === "tool_result").map((row) => row.toolUseId))
      .toEqual(laterFirst ? ["waiting", "finished"] : ["finished", "waiting"]);
  });

  it.each(["append", "rewrite"] as const)("restores partial text after EACCES blocks the transcript %s and final save", async (writeKind) => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const streamed = signal();
    const loop = buildLoop(memoryManager, new ToolRegistry(), new ScriptedProvider([
      streamThenBlock("partial text survives denied write", streamed.fire),
    ]));
    const turn = loop.runTurn("write failure", undefined, undefined, { ...userKeyboardTurn() });
    const sidecar = turnInflightPath(join(dir, "sessions"), SESSION_ID);
    try {
      await beforeSettled(streamed.fired, turn, "the partial text streamed");
      await waitFor(() => existsSync(sidecar) && JSON.parse(readFileSync(sidecar, "utf8")).partial !== undefined);
      const transcript = join(dir, "sessions", SESSION_ID + ".jsonl");
      const denied = Object.assign(new Error("transcript write denied"), { code: "EACCES" });
      const write = atomicFile.writeUtf8FileAtomic;
      const rewrite = vi.spyOn(atomicFile, "writeUtf8FileAtomic").mockImplementation((path, ...args) => {
        if (path === transcript) throw denied;
        return write(path, ...args);
      });
      const append = vi.spyOn(journalStorage, "appendJsonlRecords").mockRejectedValue(denied);
      if (writeKind === "rewrite") appendFileSync(transcript, "\n");
      loop.abortCurrentTurn();
      await expect(turn).rejects.toMatchObject({ code: "EACCES" });
      expect(rewrite.mock.calls.some(([path]) => path === transcript)).toBe(true);
      if (writeKind === "append") expect(append).toHaveBeenCalled();
      expect(existsSync(sidecar)).toBe(true);
      expect(JSON.parse(readFileSync(sidecar, "utf8")).partial.content).toBe("partial text survives denied write");
      vi.restoreAllMocks();
      const restarted = new MemoryManager({ aveDir: dir });
      const restored = restarted.sessions.loadSession(SESSION_ID) as GenericMessage[];
      expect(restored.at(-1)).toMatchObject({ role: "assistant", content: "partial text survives denied write", meta: { interrupted: true, interruptedBy: "host-exit" } });
      await restarted.sessions.saveSession(SESSION_ID, restored);
      expect(existsSync(sidecar)).toBe(false);
    } finally {
      loop.abortCurrentTurn();
      await turn.catch(() => undefined);
    }
  });

  it("has every completed round and tool_result on disk while the turn is still running, without a save per round", async () => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const saveSpy = vi.spyOn(memoryManager.sessions, "saveSession");
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("probe_tool", "probe output"));
    let onDiskAtRound2: GenericMessage[] = [];
    let savesBeforeRound2 = -1;
    const provider = new ScriptedProvider(
      [
        toolRound("라운드 1", "call-1", "probe_tool"),
        toolRound("라운드 2", "call-2", "probe_tool"),
        [{ type: "text_delta", text: "마무리" }, { type: "message_complete", stopReason: "end_turn" }],
      ],
      (round) => {
        if (round !== 2) return;
        onDiskAtRound2 = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
        savesBeforeRound2 = saveSpy.mock.calls.length;
      },
    );

    await buildLoop(memoryManager, toolRegistry, provider).runTurn("세 라운드", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(onDiskAtRound2.map((m) => [m.role, m.role === "tool_result" ? m.toolUseId : m.content])).toEqual([
      ["user", "세 라운드"],
      ["assistant", "라운드 1"],
      ["tool_result", "call-1"],
      ["assistant", "라운드 2"],
      ["tool_result", "call-2"],
    ]);
    expect(savesBeforeRound2).toBe(1);
  });

  it("leaves exactly one copy of each row and no in-flight marker after a normal completion", async () => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("probe_tool", "probe output"));
    const provider = new ScriptedProvider([
      toolRound("도구 먼저", "call-1", "probe_tool"),
      [{ type: "text_delta", text: "완료" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    await buildLoop(memoryManager, toolRegistry, provider).runTurn("정상 완료", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    const messages = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    const ids = messages.map((m) => m.meta?.messageId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "assistant"]);
    expect(messages.some((m) => m.meta?.interrupted)).toBe(false);
    expect(existsSync(turnInflightPath(join(dir, "sessions"), SESSION_ID))).toBe(false);
  });

  it.each(["", "Accepted "])("settles a stopped schema retry with accepted prefill %j", async (prefill) => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("probe_tool", "probe output"));
    const error = "400 Invalid schema for function 'probe_tool'";
    const abort = new AbortController();
    const provider = new ScriptedProvider([
      ...(prefill ? [[
        { type: "text_delta", text: prefill },
        { type: "message_complete", stopReason: "max_tokens" },
      ] satisfies StreamEvent[]] : []),
      [
        { type: "text_delta", text: "Draft " },
        {
          type: "error",
          error,
          providerError: {
            origin: "provider",
            statusCode: 400,
            providerCode: "invalid_function_parameters",
            messagePreview: error,
          },
        },
      ],
      streamThenBlock("Final", () => abort.abort()),
    ]);
    const loop = buildLoop(
      new MemoryManager({ aveDir: dir }), toolRegistry, provider, fakeLlmSettings({ provider: "openai-compatible" }),
    );
    const frames: ChatStreamEvent[] = [];
    const sink = legacyChatSink((_channel, event) => { frames.push(event as ChatStreamEvent); }, { streamId: 1 });
    const result = await runStreamedTurn(loop, "write", sink, { ...streamedKeyboardTurn(loop), abortSignal: abort.signal });

    const textFrames = frames.filter((frame) => frame.type === "text_delta" || frame.type === "text_replaced");
    expect(textFrames).toEqual([
      ...(prefill ? [{ type: "text_delta", streamId: 1, text: prefill }] : []),
      { type: "text_delta", streamId: 1, text: "Draft " },
      { type: "text_replaced", streamId: 1, text: prefill },
      { type: "text_delta", streamId: 1, text: "Final" },
    ]);
    expect(frames).toContainEqual({ type: "done", streamId: 1, interrupted: true });
    const finalText = `${prefill}Final`;
    expect(result).toMatchObject({ text: finalText, stopReason: "interrupted" });
    const reloaded = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(historyToEntries(reloaded.map(serializeHistoryMessage)).at(-1)).toMatchObject({
      kind: "assistant", text: finalText, interrupted: true,
    });
  });

  it.each(["", "Accepted "])("shows and saves only the kept text when a provider takes a part back after prefill %j", async (prefill) => {
    const provider = new ScriptedProvider([
      ...(prefill ? [[
        { type: "text_delta", text: prefill },
        { type: "message_complete", stopReason: "max_tokens" },
      ] satisfies StreamEvent[]] : []),
      [
        { type: "text_delta", text: "Kept. " }, { type: "text_delta", text: "Draft" },
        { type: "text_replaced", text: "Kept. " }, { type: "text_delta", text: "Final" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = buildLoop(
      new MemoryManager({ aveDir: dir }), new ToolRegistry(), provider, fakeLlmSettings({ provider: "openai-compatible" }),
    );
    const frames: ChatStreamEvent[] = [];
    const sink = legacyChatSink((_channel, event) => { frames.push(event as ChatStreamEvent); }, { streamId: 1 });
    const result = await runStreamedTurn(loop, "write", sink, streamedKeyboardTurn(loop));

    expect(frames).toContainEqual({ type: "text_replaced", streamId: 1, text: `${prefill}Kept. ` });
    const text = `${prefill}Kept. Final`;
    expect(result).toMatchObject({ text, stopReason: "end_turn" });
    const reloaded = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(reloaded.at(-1)).toMatchObject({ role: "assistant", content: text });
  });

  it("settles the same literal answer with suggestions enabled or disabled and retries only the auxiliary call", async () => {
    const chunks = ["  시작합니다. 이 답변은 후속 제안을 받을 만큼 충분히 긴 한국어 문장입니다. ", "\n<suggested_", "replies>literal</suggested_replies>", "  \n"];
    const text = chunks.join("");
    const results = [];
    for (const enabled of [true, false]) {
      const provider = new ScriptedProvider([[
        ...chunks.map(text => ({ type: "text_delta" as const, text })),
        { type: "message_complete", stopReason: "end_turn" },
      ]]);
      const generateStructured = vi.fn<(request: StructuredOutputRequest) => Promise<unknown>>()
        .mockRejectedValueOnce(new TransientStructuredOutputError(new Error("overloaded")))
        .mockResolvedValueOnce({ suggestions: ["Show another example"] });
      const loop = buildLoop(
        new MemoryManager({ aveDir: dir }), new ToolRegistry(),
        Object.assign(provider, { generateStructured }), fakeLlmSettings(), enabled,
      );
      const events: PlatformConversationEvent[] = [];
      const result = await runStreamedTurn(loop, "Question", event => { events.push(event); }, {
        ...streamedKeyboardTurn(loop), suggestionInput: "Question",
      });
      if (enabled) {
        await vi.waitFor(() => expect(events.at(-1)).toEqual({ kind: "suggestions.updated", reply: "Show another example" }));
        expect(generateStructured).toHaveBeenCalledTimes(2);
        expect(events.map(event => event.kind).indexOf("turn.completed")).toBeLessThan(
          events.map(event => event.kind).indexOf("suggestions.updated"),
        );
        expect(generateStructured.mock.calls[0]?.[0].prompt).toBe(JSON.stringify({ userMessage: "Question", answer: text }));
      } else {
        expect(generateStructured).not.toHaveBeenCalled();
        expect(events.some(event => event.kind === "suggestions.updated")).toBe(false);
      }
      expect(provider.seen).toHaveLength(1);
      expect(events.flatMap(event => event.kind === "assistant.text.delta" ? [event.text] : [])).toEqual(chunks);
      expect(result.text).toBe(text);
      const persisted = loop.getHistory().getMessages().findLast(message => message.role === "assistant");
      expect(persisted?.content).toBe(text);
      results.push(events.filter(event => event.kind === "assistant.text.delta" || event.kind === "assistant.round.completed"));
    }
    expect(results[0]?.filter(event => event.kind === "assistant.text.delta")).toEqual(
      results[1]?.filter(event => event.kind === "assistant.text.delta"),
    );
  });

  it.each(["stop", "switch", "new message"] as const)("cancels a pending auxiliary request on %s", async (action) => {
    const calls = signal();
    const aborted = signal();
    const provider = new ScriptedProvider([
      [{ type: "text_delta", text: ANSWER }, { type: "message_complete", stopReason: "end_turn" }],
      [{ type: "text_delta", text: `A later ${ANSWER}` }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const generateStructured = vi.fn(async ({ abortSignal }: StructuredOutputRequest) => {
      calls.fire();
      await new Promise<void>(resolve => abortSignal.addEventListener("abort", () => {
        aborted.fire();
        resolve();
      }, { once: true }));
      // Even a transport that resolves a valid object after an abort cannot publish it.
      return { suggestions: ["Stale reply"] };
    });
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), new ToolRegistry(), Object.assign(provider, { generateStructured }));
    const events: PlatformConversationEvent[] = [];
    const emit = (event: PlatformConversationEvent) => { events.push(event); };
    await runStreamedTurn(loop, "First", emit, { ...streamedKeyboardTurn(loop), suggestionInput: "First" });
    await calls.fired;
    switch (action) {
      case "stop": loop.abortCurrentTurn(); break;
      case "switch": loop.replaceSessionIdentity("96bf7d15-f2a0-42c1-ad5f-83c189813ca0"); break;
      case "new message": await runStreamedTurn(loop, "Second", emit, streamedKeyboardTurn(loop)); break;
    }
    await aborted.fired;
    await Promise.resolve();
    expect(events.some(event => event.kind === "suggestions.updated")).toBe(false);
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it.each(["interrupted", "failed"] as const)("does not start suggestions for a %s answer", async (outcome) => {
    const abort = new AbortController();
    const provider = new ScriptedProvider(outcome === "interrupted"
      ? [streamThenBlock("Partial", () => abort.abort())]
      : [[{ type: "text_delta", text: "Partial" }, { type: "error", error: "model failed" }]]);
    const generateStructured = vi.fn();
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), new ToolRegistry(), Object.assign(provider, { generateStructured }));
    await runStreamedTurn(loop, "Question", () => {}, {
      ...streamedKeyboardTurn(loop), suggestionInput: "Question", abortSignal: abort.signal,
    });
    expect(generateStructured).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a short answer", failFirst: false, rounds: [[{ type: "text_delta", text: "Done." }, { type: "message_complete", stopReason: "end_turn" }]] },
    { label: "an answer after a failed tool", failFirst: true, rounds: [
      toolRound("", "failing", "failing_tool"),
      [{ type: "text_delta", text: ANSWER }, { type: "message_complete", stopReason: "end_turn" }],
    ] },
  ] as { label: string; failFirst: boolean; rounds: StreamEvent[][] }[])("makes no suggestion call for $label", async ({ rounds }) => {
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "failing_tool", description: "fails", source: "builtin", category: "read", parallelSafe: true,
      isReadOnly: () => true, jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: "failed", isError: true }),
    }));
    const generateStructured = vi.fn(async () => ({ suggestions: ["Unused"] }));
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), registry, Object.assign(new ScriptedProvider(rounds), { generateStructured }));
    const events: PlatformConversationEvent[] = [];
    await runStreamedTurn(loop, "Question", event => { events.push(event); }, { ...streamedKeyboardTurn(loop), suggestionInput: "Question" });
    await Promise.resolve();
    expect(events.some(event => event.kind === "turn.completed")).toBe(true);
    expect(generateStructured).not.toHaveBeenCalled();
  });

  it("asks for suggestions again once a later tool batch succeeds", async () => {
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "failing_tool", description: "fails", source: "builtin", category: "read", parallelSafe: true,
      isReadOnly: () => true, jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: "failed", isError: true }),
    }));
    registry.register(okTool("finished_tool", "finished output", true));
    const generateStructured = vi.fn(async (_request: StructuredOutputRequest) => ({ suggestions: ["Next step"] }));
    const provider = new ScriptedProvider([
      toolRound("", "failing", "failing_tool"),
      toolRound("", "finished", "finished_tool"),
      [{ type: "text_delta", text: ANSWER }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), registry, Object.assign(provider, { generateStructured }));
    const events: PlatformConversationEvent[] = [];
    await runStreamedTurn(loop, "Question", event => { events.push(event); }, { ...streamedKeyboardTurn(loop), suggestionInput: "Question" });
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ kind: "suggestions.updated", reply: "Next step" }));
    expect(generateStructured).toHaveBeenCalledOnce();
  });

  it("aborts a held request when opt-out is saved and makes no further attempt", async () => {
    const settingsService = new SettingsService({ userDataPath: dir, encryption: unavailableSecretEncryption });
    await settingsService.patch({ llm: { modelListCache: answeredModelList(settingsService.get("llm").provider) } });
    const started = signal();
    const fail = signal();
    const provider = new ScriptedProvider([[
      { type: "text_delta", text: ANSWER },
      { type: "message_complete", stopReason: "end_turn" },
    ]]);
    const generateStructured = vi.fn(async (_request: StructuredOutputRequest) => {
      started.fire();
      await fail.fired;
      throw new TransientStructuredOutputError(new Error("overloaded"));
    });
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), new ToolRegistry(),
      Object.assign(provider, { generateStructured }), undefined, true, { settingsService });
    const events: PlatformConversationEvent[] = [];
    await runStreamedTurn(loop, "Question", event => { events.push(event); }, {
      ...streamedKeyboardTurn(loop), suggestionInput: "Question",
    });
    await started.fired;
    try {
      await settingsService.patch({ features: { suggestedRepliesEnabled: false } });
      const reloaded = new SettingsService({ userDataPath: dir, encryption: unavailableSecretEncryption });
      expect(reloaded.getSaved("features")?.suggestedRepliesEnabled).toBe(false);
      expect(generateStructured.mock.calls[0]?.[0].abortSignal.aborted).toBe(true);
    } finally {
      fail.fire();
      await Promise.allSettled(generateStructured.mock.results.map(result => result.value));
    }
    expect(generateStructured).toHaveBeenCalledOnce();
    expect(events.some(event => event.kind === "suggestions.updated")).toBe(false);
  });

  it("sends the configured deployment with native schema output after deferred completion", async () => {
    const vendor = "azure-foundry";
    const model = "deployment-alias";
    const baseUrl = "https://fixture.openai.azure.com/openai/v1";
    const settingsService = new SettingsService({ userDataPath: dir, encryption: unavailableSecretEncryption });
    vi.spyOn(settingsService, "getSecret").mockImplementation(async key =>
      key === "llm.apiKey.azure-foundry" ? "fixture-key" : null);
    vi.spyOn(settingsService, "getSecrets").mockImplementation((keys) => readSecretsThrough(settingsService, keys));
    const llm = structuredClone(DEFAULT_SETTINGS.llm);
    llm.vendors[vendor] = { ...getLlmVendorSettings(llm.vendors, vendor), model, baseUrl, catalogModel: "azure/gpt-5.4-mini" };
    const route = systemSubagentRouteIdentity(llm, vendor);
    if (!route) throw new Error("Missing fixture deployment route");
    llm.modelListCache = answeredModelList(llm.provider);
    llm.compactionModelSelection = { vendor, model, route };
    await settingsService.set("llm", llm);
    const llmFetch = vi.fn<typeof fetch>(async () => Response.json({
      id: "response-fixture", created_at: 1, model,
      output: [{ type: "message", role: "assistant", id: "message-fixture", content: [
        { type: "output_text", text: '{"suggestions":["Keep looking"]}', annotations: [] },
      ] }],
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    }));
    const provider = new ScriptedProvider([[
      { type: "text_delta", text: ANSWER },
      { type: "message_complete", stopReason: "end_turn" },
    ]]);
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), new ToolRegistry(), provider,
      undefined, true, { settingsService, providerFetch: () => llmFetch });
    const events: PlatformConversationEvent[] = [];
    const completion = deferTurnCompletion(event => { events.push(event); });
    await runStreamedTurn(loop, "Question", completion.sink, {
      ...streamedKeyboardTurn(loop), suggestionInput: "Question", afterCompletion: completion.afterPublish,
    });
    expect(llmFetch).not.toHaveBeenCalled();
    completion.publish();
    expect(events.at(-1)).toMatchObject({ kind: "turn.completed" });
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ kind: "suggestions.updated", reply: "Keep looking" }));
    expect(llmFetch).toHaveBeenCalledOnce();
    const [[url, init] = []] = llmFetch.mock.calls;
    expect(new URL(String(url)).pathname).toBe("/openai/v1/responses");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model, store: false, text: { format: { type: "json_schema", name: "suggested_replies", strict: true } },
    });
    expect(provider.seen).toHaveLength(1);
  });

  it("cancels deferred suggestion startup if the conversation changes before publication", async () => {
    const provider = new ScriptedProvider([[
      { type: "text_delta", text: ANSWER },
      { type: "message_complete", stopReason: "end_turn" },
    ]]);
    const generateStructured = vi.fn();
    const loop = buildLoop(new MemoryManager({ aveDir: dir }), new ToolRegistry(), Object.assign(provider, { generateStructured }));
    const completion = deferTurnCompletion(() => {});
    await runStreamedTurn(loop, "Question", completion.sink, {
      ...streamedKeyboardTurn(loop), suggestionInput: "Question", afterCompletion: completion.afterPublish,
    });
    loop.replaceSessionIdentity("96bf7d15-f2a0-42c1-ad5f-83c189813ca0");
    completion.publish();
    expect(generateStructured).not.toHaveBeenCalled();
  });

  it("snapshots the streaming text, which a reload after a death folds back in under the round's id", async () => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("probe_tool", "probe output"));
    const streamed = signal();
    const provider = new ScriptedProvider([
      toolRound("라운드 1", "call-1", "probe_tool"),
      streamThenBlock("스트리밍 중인 두 번째 답변", streamed.fire),
    ]);
    const loop = buildLoop(memoryManager, toolRegistry, provider);
    const turn = loop.runTurn("부분 응답", undefined, undefined, { ...userKeyboardTurn() });
    const sidecar = turnInflightPath(join(dir, "sessions"), SESSION_ID);
    await beforeSettled(streamed.fired, turn, "the second answer streamed");
    // The first stream snapshot must not wait for the throttle interval.
    await waitFor(() => existsSync(sidecar) && JSON.parse(readFileSync(sidecar, "utf-8")).partial !== undefined);

    // Read copied files without the original process holding their journal.
    const crashed = mkdtempSync(join(tmpdir(), "ave-mid-stream-crashed-"));
    try {
      cpSync(join(dir, "sessions"), join(crashed, "sessions"), { recursive: true });
      const recovered = (new MemoryManager({ aveDir: crashed }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
      expect(recovered.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "assistant"]);
      expect(recovered[3]).toMatchObject({
        content: "스트리밍 중인 두 번째 답변",
        meta: { interrupted: true, interruptedBy: "host-exit" },
      });
      const entries = historyToEntries(recovered.map((m, i) => serializeHistoryMessage(m, i)));
      expect(interruptedTurnOffer(entries)).toBe("resume");
    } finally {
      await cleanupTmpDir(crashed);
    }

    loop.abortCurrentTurn();
    await turn;
  });

  it.each([true, false])("keeps a typed core loss distinct from a lookalike abort after reload (%s)", async lost => {
    const manager = new MemoryManager({ aveDir: dir });
    const owner = new AbortController();
    Object.defineProperty(manager.sessions, "turnOwnerSignal", { get: () => owner.signal });
    const streamed = signal();
    const provider = new ScriptedProvider([streamThenBlock("partial answer", streamed.fire)]);
    const loop = buildLoop(manager, new ToolRegistry(), provider);
    const turn = loop.runTurn("question", undefined, undefined, userKeyboardTurn());
    await beforeSettled(streamed.fired, turn, "the partial answer streamed");
    owner.abort(lost ? new SessionOwnerLostError() : new Error("Profile owner lost"));
    const result = await turn;
    const expected = lost ? "core-lost" : undefined;
    expect(result.stopReason).toBe("interrupted");
    expect(result.interruptedBy).toBe(expected);

    const reloaded = new MemoryManager({ aveDir: dir });
    const rows = (reloaded.sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(rows.at(-1)?.content).toBe("partial answer");
    const entries = historyToEntries(rows.map((row, i) => serializeHistoryMessage(row, i)));
    const partial = entries.find(e => e.kind === "assistant" && e.text === "partial answer");
    expect(partial).toMatchObject({ interrupted: true });
    expect(partial?.kind === "assistant" && partial.interruptedBy).toBe(expected);
    expect(interruptedTurnOffer(entries)).toBeNull();
  });

  it("stops running turns as host-exit on quit, keeps the partial answer, and offers Continue that resumes from it", async () => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("probe_tool", "probe output"));
    const streamed = signal();
    const provider = new ScriptedProvider([
      toolRound("라운드 1", "call-1", "probe_tool"),
      streamThenBlock("종료 직전까지 쓴 답변", streamed.fire),
      [{ type: "text_delta", text: "이어서 끝냈습니다" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = buildLoop(memoryManager, toolRegistry, provider);
    const turn = loop.runTurn("종료 테스트", undefined, undefined, { ...userKeyboardTurn() });
    await beforeSettled(streamed.fired, turn, "the partial answer streamed");

    const outcome = await interruptRunningTurnsForExit(3_000);
    expect(outcome).toEqual({ turns: 1, settled: true });
    const result = await turn;
    expect(result.stopReason).toBe("interrupted");

    const relaunched = new MemoryManager({ aveDir: dir });
    const onDisk = (relaunched.sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(onDisk[onDisk.length - 1]).toMatchObject({
      role: "assistant",
      content: "종료 직전까지 쓴 답변",
      meta: { interrupted: true, interruptedBy: "host-exit" },
    });
    expect(existsSync(turnInflightPath(join(dir, "sessions"), SESSION_ID))).toBe(false);

    const reopened = buildLoop(relaunched, toolRegistry, provider);
    expect(await reopened.loadSession(SESSION_ID)).toBe(true);
    const entries = historyToEntries(reopened.getHistory().getMessages().map((m, i) => serializeHistoryMessage(m, i)));
    const partial = entries.find((e) => e.kind === "assistant" && e.text === "종료 직전까지 쓴 답변");
    expect(partial).toMatchObject({ interrupted: true, interruptedBy: "host-exit" });
    expect(interruptedTurnOffer(entries)).toBe("resume");
  });

  it("records a quit during tool execution as an interrupted host-exit stop", async () => {
    const memoryManager = new MemoryManager({ aveDir: dir });
    const toolRegistry = new ToolRegistry();
    const toolStarted = signal();
    toolRegistry.register(createDynamicTool({
      name: "slow_tool",
      description: "waits for abort",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (_input, context) => {
        toolStarted.fire();
        await new Promise<void>((resolve) => {
          const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 2_000);
        });
        return { output: "never mind", isError: false };
      },
    }));
    const provider = new ScriptedProvider([toolRound("느린 도구 실행", "call-slow", "slow_tool")]);
    const turn = buildLoop(memoryManager, toolRegistry, provider).runTurn("도구 중 종료", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    await beforeSettled(toolStarted.fired, turn, "slow_tool started");
    await interruptRunningTurnsForExit(3_000);
    await turn;

    const onDisk = (new MemoryManager({ aveDir: dir }).sessions.loadSession(SESSION_ID) ?? []) as GenericMessage[];
    expect(onDisk[0]).toMatchObject({ role: "user", content: "도구 중 종료" });
    expect(onDisk.some((m) => m.role === "assistant" && m.toolCalls?.[0]?.id === "call-slow")).toBe(true);
    expect(onDisk[onDisk.length - 1]).toMatchObject({
      role: "assistant",
      meta: { interrupted: true, interruptedBy: "host-exit" },
    });
  });

  it("journals a sub-agent child's rounds into the sub-agent store and stops it on quit", async () => {
    const prevHome = process.env.AVE_HOME;
    process.env.AVE_HOME = dir;
    const subStore = new MemoryManager({ aveDir: openFeatureNamespace("subagent", undefined, { role: "ordinary" }).dir });
    subStore.load();
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(okTool("noop", "ok"));
    const blocked = signal();
    const provider = new ScriptedProvider([
      toolRound("child round 0", "child-call-0", "noop"),
      streamThenBlock("child partial", blocked.fire),
    ]);
    vi.spyOn(ConversationLoop.prototype as unknown as { hasProvider: () => boolean }, "hasProvider").mockReturnValue(true);
    vi.spyOn(ConversationLoop.prototype as unknown as { refreshProvider: () => Promise<void> }, "refreshProvider")
      .mockImplementation(async function (this: ConversationLoop) {
        (this as { provider: LLMProvider | null }).provider = provider;
      });
    const runner = new SubAgentRunner({
      parentDeps: {
        settingsService: { get: () => fakeLlmSettings(), getSecret: () => "test-key", getSecrets(keys: readonly string[]) { return readSecretsThrough(this, keys); }, },
        systemPromptBuilder: {
          build: () => "system",
          createIsolated: () => ({ build: () => "system" }),
        },
        toolRegistry,
        memoryManager: { sessions: { saveSession: () => Promise.resolve(), listSessions: () => [] } },
        ...makeConversationPermissionDeps(),
      } as unknown as ConstructorParameters<typeof ConversationLoop>[0],
      toolRegistry,
      subAgentMemoryManager: subStore,
    });
    try {
      const spawned = runner.spawn({
        title: "durable child",
        instructions: "work",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 4,
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        toolUseId: "tool-use-1",
        spawnId: "spawn-1",
      });
      await beforeSettled(blocked.fired, spawned, "the child streamed its partial");

      const childFiles = readdirSync(join(openFeatureNamespace("subagent", undefined, { role: "ordinary" }).dir, "sessions")).filter((f) => f.endsWith(".jsonl"));
      expect(childFiles).toHaveLength(1);
      const childId = childFiles[0].slice(0, -".jsonl".length);
      const midRun = (new MemoryManager({ aveDir: openFeatureNamespace("subagent", undefined, { role: "ordinary" }).dir }).sessions.loadSession(childId) ?? []) as GenericMessage[];
      expect(midRun.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
      expect(midRun[1].content).toBe("child round 0");

      await interruptRunningTurnsForExit(3_000);
      await spawned;
      const final = (subStore.sessions.loadSession(childId) ?? []) as GenericMessage[];
      expect(final[final.length - 1]).toMatchObject({
        role: "assistant",
        content: "child partial",
        meta: { interrupted: true, interruptedBy: "host-exit" },
      });
    } finally {
      subStore.sessions.closeSearchIndex();
      if (prevHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = prevHome;
    }
  });
});
