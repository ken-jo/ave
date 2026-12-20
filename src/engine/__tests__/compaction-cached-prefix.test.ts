// Compaction's summary request repeats the last chat request as a cached prefix when that prefix can really hit the
// provider's prompt cache, and otherwise sends today's digest alone. Requests are recorded from the real loop and replayed
// through the real Claude adapter, so "repeats" is judged on the content blocks the provider receives.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const routing = vi.hoisted(() => ({ separateModel: false }));
vi.mock("../../shared/compaction-model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/compaction-model.js")>();
  return {
    ...actual,
    compactionModelSelection: (...args: Parameters<typeof actual.compactionModelSelection>) => routing.separateModel
      ? { model: { vendor: "claude", model: "summary-model" } } as unknown as ReturnType<typeof actual.compactionModelSelection>
      : actual.compactionModelSelection(...args),
  };
});
vi.mock("../structured-compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../structured-compact.js")>();
  return { ...actual, compactWithBoundary: vi.fn(actual.compactWithBoundary) };
});

import { compactWithBoundary, SUMMARY_TEMPLATE_HEADERS_V1, summaryInputKey } from "../structured-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { MemoryReviewerService } from "../../memory/memory-reviewer-service.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { makeConversationLoopDeps, toolCallRound } from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PROMPT_CACHE_LIFETIME_MS } from "../auto-compact.js";

const SESSION_ID = "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b";
const RESULT = "result line of a source file\n".repeat(60);
const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nrecorded`).join("\n\n");

type Recorded = Pick<StreamTurnParams, "systemPrompt" | "messages" | "tools">;

/** Plays the chat script; while `compacting`, answers the summary request instead. Chat rounds report cache use. */
class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly chat: Recorded[] = [];
  readonly summaries: Recorded[] = [];
  readonly script: StreamEvent[][] = [];
  compacting = false;
  reportCache = true;
  summaryReply: "summary" | "fail" | "empty" = "summary";

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const recorded = structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages, tools: input.tools });
    if (this.compacting) {
      this.summaries.push(recorded);
      if (this.summaryReply === "fail") throw new Error("provider connection reset");
      if (this.summaryReply === "summary") yield { type: "text_delta", text: SUMMARY };
      yield { type: "message_complete", stopReason: "end_turn" };
      return;
    }
    this.chat.push(recorded);
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    for (const event of next) {
      yield event.type === "message_complete" && this.reportCache
        ? { ...event, usage: { inputTokens: 1_000, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 400 } }
        : event;
    }
  }
}

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(createDynamicTool({
    name: "probe", description: "probe", source: "builtin", category: "read", isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: RESULT, isError: false }),
  }));
  return tools;
}

function makeLoop(repository: SessionRepository, provider: RecordingProvider) {
  const memory = {
    ...makePromptMemorySource(),
    sessions: repository,
    getMemoryIndex: () => "",
    getUserPreferences: () => "",
    listMemoryEntries: () => [],
    getMemoryContext: () => "",
  };
  const settings = {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact: false, progressNudgeRounds: 0 };
      if (key === "llm") return fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-5" });
      return {};
    },
    getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
  };
  const loop = new ConversationLoop(makeConversationLoopDeps({
    settingsService: settings as never,
    systemPromptBuilder: new SystemPromptBuilder({ memoryManager: memory as never, toolRegistry: registry() }),
    memoryManager: memory as never,
    memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    toolRegistry: registry(),
    permissionManager: new PermissionManager(),
  }));
  (loop as unknown as { provider: LLMProvider }).provider = provider;
  // The digest-only summarizer builds its own provider; record its prompt instead.
  const digest = vi.fn(async (_prompt: string) => SUMMARY);
  (loop as unknown as { generateCompactionText: typeof digest }).generateCompactionText = digest;
  return { loop, digest };
}

async function wireBlocks(request: Recorded): Promise<string[]> {
  const fetchResponse = vi.fn<typeof fetch>(async () => new Response("refused", { status: 400 }));
  const adapter = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchResponse, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of adapter.streamTurn({
    model: "claude-sonnet-4-5", systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools,
    enableThinking: false, promptCacheKey: SESSION_ID,
  })) {
    // The refused response ends the stream; only the request body matters.
  }
  const body = JSON.parse(String(fetchResponse.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, v]) => [key, strip(v)]));
  };
  const blocks = [`tools:${JSON.stringify(strip(body.tools ?? null))}`, `system:${JSON.stringify(strip(body.system ?? null))}`];
  for (const message of body.messages as Array<Record<string, unknown>>) {
    const { content, ...rest } = message;
    blocks.push(`${String(message.role)}:${JSON.stringify(strip(rest))}`);
    const parts = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
    for (const part of parts) blocks.push(`${String(message.role)}>${JSON.stringify(strip(part))}`);
  }
  return blocks;
}

describe("compaction summary request on the cached prefix", () => {
  let dir: string;
  let repository: SessionRepository;
  let provider: RecordingProvider;

  async function session(turns: number) {
    const made = makeLoop(repository, provider);
    await made.loop.resetAndResume(SESSION_ID);
    for (let turn = 0; turn < turns; turn++) {
      provider.script.push(toolCallRound(`toolu_probe_${turn}`, "probe"), [
        { type: "text_delta", text: `Pass ${turn}: the probe shows ${turn + 1} handles.` },
        { type: "message_complete", stopReason: "end_turn" },
      ]);
      await made.loop.runTurn(`Check the probe, pass ${turn}.`, undefined, undefined, { ...userKeyboardTurn() });
      expect(provider.script).toEqual([]);
    }
    provider.compacting = true;
    return made;
  }

  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-cached-prefix-"));
    repository = new SessionRepository({ aveDir: dir });
    provider = new RecordingProvider();
    routing.separateModel = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T10:00:00+09:00"));
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "2000";
  });
  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    vi.mocked(compactWithBoundary).mockClear();
    await cleanupTmpDir(dir);
  });

  it("repeats the last chat request byte for byte and appends only the instruction, covering each summarized row once", async () => {
    const { loop, digest } = await session(8);
    const result = await loop.manualCompact();
    expect(result.compacted).toBe(true);
    expect(digest).not.toHaveBeenCalled();
    expect(provider.summaries).toHaveLength(1);

    const lastChat = provider.chat.at(-1) as Recorded;
    const summary = provider.summaries[0] as Recorded;
    const before = await wireBlocks(lastChat);
    const after = await wireBlocks(summary);
    // Every block of the last chat request is repeated in order; the summary request only adds after it.
    expect(after.slice(0, before.length)).toEqual(before);
    const added = after.slice(before.length).join("\n");
    // The reviewer contract, the summary template and its 12 headers open the appended message.
    expect(added).toContain("Memory Reviewer");
    for (const header of SUMMARY_TEMPLATE_HEADERS_V1) expect(added).toContain(`## ${header}`);
    // The prefix also carries the verbatim tail, so the instruction quotes where the summarized part ends.
    expect(added).toMatch(/«Check the probe, pass \d\.»/);
    expect(after.length - before.length).toBe(1);

    const compacted = await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value;
    const input = compacted?.summaryInput;
    expect(input?.mode).toBe("cached-prefix");
    const keys = (rows: Parameters<typeof summaryInputKey>[0][]) => rows.map(summaryInputKey);
    const prefixKeys = keys(input?.prefixRows ?? []);
    const digestKeys = keys(input?.digestRows ?? []);
    // Each summarized row is covered once: by the prefix or by the digest, never both, and every key is known.
    expect(prefixKeys.length).toBeGreaterThan(0);
    expect(new Set([...prefixKeys, ...digestKeys]).size).toBe(prefixKeys.length + digestKeys.length);
    expect([...prefixKeys, ...digestKeys].every((key) => key !== undefined)).toBe(true);
    // The prefix rows are the ones the last chat request carried (judged on its sent text); the digest holds the rest.
    const sent = JSON.stringify(lastChat.messages);
    const text = (row: { content: unknown }) => typeof row.content === "string" ? row.content : JSON.stringify(row.content);
    expect((input?.prefixRows ?? []).every((row: { content: unknown }) => sent.includes(JSON.stringify(text(row)).slice(1, -1)))).toBe(true);
    expect(input?.digestRows ?? []).toEqual([]);
  });

  it.each([
    ["the provider reported no prompt-cache use", (p: RecordingProvider) => { p.reportCache = false; }],
    ["compaction routes to a separate model", () => { routing.separateModel = true; }],
  ] as const)("sends the digest alone when %s", async (_label, arrange) => {
    arrange(provider);
    const { loop, digest } = await session(8);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("digest");
  });

  it("sends the digest alone once the cache lifetime has passed", async () => {
    const { loop, digest } = await session(8);
    vi.setSystemTime(Date.now() + PROMPT_CACHE_LIFETIME_MS + 1_000);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it("sends the digest alone when a row the last request carried has changed since", async () => {
    const { loop, digest } = await session(8);
    const history = (loop as unknown as { history: { getMessages: () => Array<{ role: string }>; updateRowMeta: (row: object, patch: object) => void } }).history;
    const firstResult = history.getMessages().find((row) => row.role === "tool_result");
    if (!firstResult) throw new Error("missing tool result");
    history.updateRowMeta(firstResult, { compactedAt: "2026-12-21T01:00:00.000Z" });
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(0);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it.each(["fail", "empty"] as const)("falls back to the digest alone when the cached-prefix request returns %s", async (reply) => {
    provider.summaryReply = reply;
    const { loop, digest } = await session(8);
    expect((await loop.manualCompact()).compacted).toBe(true);
    expect(provider.summaries).toHaveLength(1);
    expect(digest).toHaveBeenCalledTimes(1);
    expect((await vi.mocked(compactWithBoundary).mock.results.at(-1)?.value)?.summaryInput?.mode).toBe("digest");
  });
});
