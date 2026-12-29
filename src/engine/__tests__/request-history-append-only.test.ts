// Within one conversation every request must be an exact prefix of the next one: the next request repeats every content block
// the previous one sent, in order, and only adds blocks after them. Requests are recorded from the real query loop and replayed
// through the real API adapter on both the Claude and the OpenAI-compatible wire. "Prefix" is judged on the flattened block
// sequence with cache markers removed: markers are not content and move every request, and the SDK may join adjacent user
// rows into one provider message. The only allowed breaks are compaction and the turn boundary after a request that carried an
// image; the test asserts that every other pair holds.
import { A2A_INPUT_REQUIRED_CONTROL_KIND, A2A_INPUT_REQUIRED_CONTROL_VERSION } from "../../tools/agent-send.js";
import { estimateRequestInputProjection } from "../request-input-projection.js";
import * as hostParts from "../turn/host-parts.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../structured-compact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../structured-compact.js")>();
  return { ...actual, compactWithBoundary: vi.fn(actual.compactWithBoundary) };
});

import { compactWithBoundary } from "../structured-compact.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, LLMVendor, StreamEvent, StreamTurnParams } from "../llm/types.js";
import type { TurnDecisionEvent } from "../turn/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import {
  makeConversationLoopDeps,
  makeConversationLoopMemoryReviewer,
  makeSyntheticCompactResult,
  toolCallRound,
} from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { forbidAmbientFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PREVIOUS_IMAGE_PLACEHOLDER } from "../wire-serialize.js";
import { countRequestImages } from "../auto-compact.js";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { CompressionStatus } from "../../shared/compact-status.js";

// Only the prompt-cache key; resuming an unknown id starts a fresh session with its own id.
const SESSION_ID = "3f1c2a9e-7b4d-4e21-9c6a-5d8e0f1a2b3c";
// Over the 25,000-token ceiling, so the host stubs it on any window.
const LARGE_RESULT = "large result line\n".repeat(6_000);
// Under the per-result cap, above the size the turn-start clear considers.
const MEDIUM_RESULT = "medium result line of a source file\n".repeat(90);
const IMAGE = { data: "iVBORw0KGgo=", mimeType: "image/png", width: 8, height: 8 };

type Recorded = Pick<StreamTurnParams, "systemPrompt" | "messages" | "tools">;

/** Plays a fixed script and records each request as it was handed over (a deep copy, so later in-place edits cannot hide). */
class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly requests: Recorded[] = [];
  /** The call class and usage-record context each request named. */
  readonly usage: Array<Pick<StreamTurnParams, "functionId" | "usageContext">> = [];
  /** The cache lifetimes each request asked for. */
  readonly cacheTtls: Array<StreamTurnParams["promptCacheTtl"]> = [];
  /** How many compactions had run when each request was sent. */
  readonly compactionsBefore: number[] = [];
  /** A `"fail"` entry receives the request, then fails it the way a dropped connection does. */
  readonly script: Array<StreamEvent[] | "fail"> = [];
  /** Report prompt-cache use on every answer, as a Claude route with caching does. */
  reportCache = false;
  /** Report part of the cache write as one-hour entries, as Anthropic does when a request's ttl was honoured. */
  cacheWrite1h = false;

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages, tools: input.tools }));
    this.usage.push(structuredClone({ functionId: input.functionId, usageContext: input.usageContext }));
    this.cacheTtls.push(input.promptCacheTtl);
    this.compactionsBefore.push(vi.mocked(compactWithBoundary).mock.calls.length);
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    if (next === "fail") throw new Error("provider connection reset");
    for (const event of next) {
      yield this.reportCache && event.type === "message_complete"
        ? { ...event, usage: { inputTokens: estimateRequestInputProjection({ systemPrompt: input.systemPrompt, messages: input.messages, toolSchemas: input.tools ?? [], imageTokenRoute: { kind: "conservative" } }).totalTokens, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 50, ...(this.cacheWrite1h ? { cacheWrite1hTokens: 30 } : {}) } }
        : event;
    }
  }
}

const toolCall = toolCallRound;
const answer = (text: string): StreamEvent[] => [
  { type: "text_delta", text },
  { type: "message_complete", stopReason: "end_turn" },
];

let skillRecall = "";
/** Runs inside the `guide` and `tick` tools, so a test can act while a tool round is in flight. */
const toolHooks: { guide?: () => void; tick?: () => void } = {};

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  const tool = (name: string, execute: () => Promise<{ output: string; isError: boolean; image?: typeof IMAGE }>) =>
    tools.register(createDynamicTool({
      name, description: name, source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute,
    }));
  tool("probe", async () => ({ output: LARGE_RESULT, isError: false }));
  tool("shot", async () => ({ output: "screenshot taken", isError: false, image: IMAGE }));
  tool("skill", async () => {
    skillRecall = "<ave-skill-memory>\nlesson for the loaded skill\n</ave-skill-memory>";
    return { output: "skill loaded", isError: false };
  });
  tool("small", async () => ({ output: "ok", isError: false }));
  tool("medium", async () => ({ output: MEDIUM_RESULT, isError: false }));
  tool("guide", async () => { toolHooks.guide?.(); return { output: "guided", isError: false }; });
  tool("tick", async () => { toolHooks.tick?.(); return { output: "ticked", isError: false }; });
  return tools;
}

function settings(autoCompact = true, promptCacheExtendedTtl = false) {
  return {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact, progressNudgeRounds: 2, promptCacheExtendedTtl };
      if (key === "llm") return fakeLlmSettings({ provider: "claude", model: "claude-sonnet-4-5" });
      return {};
    },
    getAll: () => ({}),
    patch: vi.fn(),
    getSecret: () => null,
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
  };
}

interface LoopOptions {
  /** Host state the builder reads, so a test can change it between turns. */
  host?: { agentsMd?: () => string; memoryIndex?: () => string; pane?: () => string; app?: () => string };
  promptCacheExtendedTtl?: boolean;
  headless?: boolean;
  approvalSurface?: "unavailable";
  /** A tool that ends the turn with a question to the parent. */
  asksParent?: boolean;
}

function makeLoop(repository: SessionRepository, provider: RecordingProvider, autoCompact = true, options: LoopOptions = {}): ConversationLoop {
  const { host = {} } = options;
  const memory = {
    ...makePromptMemorySource({
      selectRelevantMemories: (query: string) => ({ entries: [], context: `note ranked for: ${query}`, usedTokens: 0 }),
      ...(host.agentsMd ? { getAgentsMd: host.agentsMd } : {}),
      ...(host.memoryIndex ? { getPromptMemoryIndex: host.memoryIndex } : {}),
    }),
    sessions: repository,
    getMemoryIndex: () => "",
    getUserPreferences: () => "",
    listMemoryEntries: () => [],
    getMemoryContext: () => "",
  };
  const tools = registry();
  if (options.asksParent) {
    tools.register(createDynamicTool({
      name: "agent_send", description: "Send", source: "builtin", category: "meta", decisionOverride: "always-allow-with-audit",
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "sent", isError: false, metadata: { rawResult: {
        kind: A2A_INPUT_REQUIRED_CONTROL_KIND, version: A2A_INPUT_REQUIRED_CONTROL_VERSION, reason: "question", prompt: "Which option?",
      } } }),
    }));
  }
  if (host.pane) {
    tools.register(createDynamicTool({
      name: "browser_execute", description: "Run a browser script.", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "ok", isError: false }),
    }));
  }
  const builder = new SystemPromptBuilder({
    memoryManager: memory as never, toolRegistry: tools,
    ...(host.pane ? { getBrowserPaneGuidance: host.pane } : {}),
    ...(host.app ? { getAppModelContext: host.app } : {}),
  });
  const loop = new ConversationLoop(makeConversationLoopDeps({
    settingsService: settings(autoCompact, options.promptCacheExtendedTtl) as never,
    systemPromptBuilder: builder,
    memoryManager: memory as never,
    memoryReviewer: makeConversationLoopMemoryReviewer(),
    toolRegistry: tools,
    permissionManager: new PermissionManager(),
    skillMemory: { trackTurn: () => undefined, recallForCurrentTurn: () => skillRecall } as never,
    ...(options.headless ? { headless: true } : {}),
    ...(options.approvalSurface ? { approvalSurface: options.approvalSurface } : {}),
  }));
  (loop as unknown as { provider: LLMProvider }).provider = provider;
  return loop;
}

type Block = string;

/** The request as an ordered list of content blocks, cache markers removed; tools and system come first. */
async function wireBlocks(vendor: LLMVendor, request: Recorded): Promise<Block[]> {
  const fetchResponse = vi.fn<typeof fetch>(async () => new Response("refused", { status: 400 }));
  const baseUrl = vendor === "openai-compatible" ? "https://provider.invalid/v1" : undefined;
  const model = vendor === "openai-compatible" ? "local-model" : "claude-sonnet-4-5";
  const adapter = new VercelUnifiedProvider(vendor, "fixture-key", baseUrl, fetchResponse, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of adapter.streamTurn({
    model, systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools,
    enableThinking: false, promptCacheKey: SESSION_ID,
    modelCapabilities: { inputModalities: { input: ["text", "image"], source: "provider-reported" } },
  })) {
    // The refused response ends the stream; only the request body matters.
  }
  expect(fetchResponse).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(fetchResponse.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, v]) => [key, strip(v)]));
  };
  const blocks: Block[] = [`tools:${JSON.stringify(strip(body.tools ?? null))}`, `system:${JSON.stringify(strip(body.system ?? null))}`];
  for (const message of body.messages as Array<Record<string, unknown>>) {
    const { content, ...rest } = message;
    const role = String(message.role);
    // A message's own fields (role, tool calls, call id) open it; its content parts follow one block each.
    blocks.push(`${role}:${JSON.stringify(strip(rest))}`);
    const parts = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
    for (const part of parts) blocks.push(`${role}>${JSON.stringify(strip(part))}`);
  }
  return blocks;
}

/** Index of the first block of `previous` that `next` does not repeat, or -1 when `previous` is an exact prefix. */
function firstBreak(previous: Block[], next: Block[]): number {
  // Merging adjacent user rows can append parts to the last message; compare its parts, not the message count.
  for (let i = 0; i < previous.length; i++) if (previous[i] !== next[i]) return i;
  return next.length > previous.length ? -1 : previous.length;
}

describe("request history is append-only", () => {
  let dir: string;
  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-append-only-"));
    skillRecall = "";
    toolHooks.guide = undefined;
    toolHooks.tick = undefined;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T10:00:00+09:00"));
    // A summary in place of everything but the last two rows; the summarizer itself is not under test.
    vi.mocked(compactWithBoundary).mockImplementation(async ({ messages }) => {
      const result = makeSyntheticCompactResult(messages);
      if (!result.boundary) throw new Error("synthetic compaction has a boundary");
      return { ...result, boundary: { ...result.boundary, structuredSummary: { templateVersion: 1, sections: {}, raw: "summary of earlier work" } } };
    });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env.AVE_DEV_PREFLIGHT_OVERRIDE;
    vi.mocked(compactWithBoundary).mockReset();
    await cleanupTmpDir(dir);
  });

  it("keeps a request-only prefill out of history with and without host text projection", () => {
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), new RecordingProvider());
    const history: GenericMessage[] = [{ role: "user", content: "question" }];
    for (const hostParts of [true, false]) {
      const request = loop.buildProviderMessages(history, SESSION_ID, { hostParts });
      request.push({ role: "assistant", content: "prefill" });
      expect(history).toEqual([{ role: "user", content: "question" }]);
    }
  });

  it("shares the synchronous prefix check but fingerprints each outgoing request independently", async () => {
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider);
    await loop.resetAndResume(SESSION_ID);
    const digest = vi.spyOn(hostParts, "systemPromptSha256");
    onTestFinished(() => digest.mockRestore());
    provider.script.push(toolCall("toolu_tick", "tick"), answer("done"));
    await loop.runTurn("check the time", undefined, undefined, { ...userKeyboardTurn() });
    expect(provider.requests).toHaveLength(2);
    // Once at turn start, then one preflight and one actual dispatch per round.
    expect(digest).toHaveBeenCalledTimes(5);
    for (const [index, request] of provider.requests.entries()) {
      expect(digest.mock.calls[2 * index + 2]).toEqual([request.systemPrompt, request.tools]);
    }
  });

  it("after an in-turn compaction rebuilds a changed system prompt, withholds closed rounds' thinking and keeps the open round's", async () => {
    let agents = "# Agents\nfirst rules";
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, true, { host: { agentsMd: () => agents } });
    await loop.resetAndResume(SESSION_ID);
    const thinking = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    provider.script.push(thinking(answer("noted"), "first"));
    await loop.runTurn("watch the rules", undefined, undefined, { ...userKeyboardTurn() });
    const projected = (loop as unknown as { lastRoundInputProjection: { totalTokens: number } }).lastRoundInputProjection.totalTokens;
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(projected + 400);
    // The summary keeps the last two tool rounds, so a closed round and the open one both survive it.
    vi.mocked(compactWithBoundary).mockImplementation(async ({ messages }) => {
      const result = makeSyntheticCompactResult(messages);
      if (!result.boundary) throw new Error("synthetic compaction has a boundary");
      const [stub] = result.newHistory;
      if (!stub) throw new Error("synthetic compaction has a boundary row");
      return { ...result, newHistory: [stub, ...messages.slice(-4)], removedCount: messages.length - 4 - 1,
        boundary: { ...result.boundary, structuredSummary: { templateVersion: 1, sections: {}, raw: "summary of earlier work" } } };
    });
    // AGENTS.md changes while the turn's first tool runs; the large result then compacts before the next request.
    toolHooks.tick = () => { agents = "# Agents\nedited mid-turn"; };
    const decisions: TurnDecisionEvent[] = [];
    const first = provider.requests.length;
    provider.script.push(thinking(toolCall("toolu_tick", "tick"), "tick"), thinking(toolCall("toolu_probe", "probe"), "probe"),
      toolCall("toolu_small", "small"), answer("done"));
    await loop.runTurn("check them again", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });

    expect(provider.compactionsBefore.slice(first)).toEqual([0, 0, 1, 1]);
    expect(decisions).toContainEqual(expect.objectContaining({ kind: "system_prompt.changed", branch: "compaction" }));
    const afterCompaction = provider.requests[first + 2];
    expect(afterCompaction?.systemPrompt).toContain("edited mid-turn");
    type AssistantRow = Extract<GenericMessage, { role: "assistant" }>;
    const callRow = (callId: string) => afterCompaction?.messages
      .find((row): row is AssistantRow => row.role === "assistant" && (row.toolCalls?.some((call) => call.id === callId) ?? false));
    const thinkingOf = (callId: string) => callRow(callId)?.thinkingBlocks ?? [];
    // The closed round's block is bound to the old prefix; the open round's must go back with its tool result.
    expect(callRow("toolu_tick")).toBeDefined();
    expect(thinkingOf("toolu_tick")).toEqual([]);
    expect(thinkingOf("toolu_probe")).toEqual([{ thinking: "reasoning probe", signature: "sig-probe" }]);
  });

  it("writes the turn context again after a compaction inside the turn summarizes the row that carried it", async () => {
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, true, { host: {
      app: () => '<mcp-app-context trust="untrusted-app-data">\nslot: passing\n</mcp-app-context>',
    } });
    await loop.resetAndResume(SESSION_ID);
    provider.script.push(answer("noted"));
    await loop.runTurn("watch the slot", undefined, undefined, { ...userKeyboardTurn() });
    // A threshold the next turn's opening request stays under and its large tool result passes, so only the in-turn guard compacts.
    const projected = (loop as unknown as { lastRoundInputProjection: { totalTokens: number } }).lastRoundInputProjection.totalTokens;
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(projected + 400);
    const first = provider.requests.length;
    provider.script.push(toolCall("toolu_probe", "probe"), toolCall("toolu_small", "small"), answer("done"));
    await loop.runTurn("check it again", undefined, undefined, { ...userKeyboardTurn() });

    const compactions = provider.compactionsBefore.slice(first);
    expect(compactions).toEqual([0, 1, 1]);
    const messages = (index: number) => JSON.stringify(provider.requests[index]?.messages);
    // The app context was written once, in the first turn, and the summary replaced that row.
    expect(messages(first)).toContain("slot: passing");
    expect(messages(first + 1)).not.toContain("watch the slot");
    // It reaches every request after the compaction all the same, written once.
    const count = (index: number) => messages(index).split("slot: passing").length - 1;
    expect(count(first + 1)).toBe(1);
    expect(count(first + 2)).toBe(1);
  });

  it.each(["claude", "openai-compatible"] as const)(
    "repeats each request as an exact prefix of the next on the %s wire, breaking only at compaction and an image turn boundary",
    async (vendor) => {
      const repository = new SessionRepository({ aveDir: dir });
      const provider = new RecordingProvider();
      let loop = makeLoop(repository, provider);
      await loop.resetAndResume(SESSION_ID);

      const turnStart = new Set<number>();
      const decisions: TurnDecisionEvent[] = [];
      const runTurn = async (text: string, script: StreamEvent[][]) => {
        turnStart.add(provider.requests.length);
        provider.script.push(...script);
        await loop.runTurn(text, { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
        expect(provider.script).toEqual([]);
      };

      // Turn 1: turn context, a large tool result, skill memory, an image, and the progress notification (cadence 2).
      await runTurn("plan the release", [
        toolCall("toolu_probe", "probe"),
        toolCall("toolu_skill", "skill"),
        toolCall("toolu_shot", "shot"),
        answer("planned"),
      ]);
      // Turn 2: the memory note changes with the query; the date does not. The image from turn 1 becomes a placeholder.
      const imageBoundary = provider.requests.length;
      await runTurn("now draft the changelog", [toolCall("toolu_small", "small"), answer("drafted")]);

      // Resume: a new loop reads the session back from disk.
      const sessionId = loop.sessionId;
      loop = makeLoop(repository, provider);
      await loop.resetAndResume(sessionId);
      const resumed = provider.requests.length;
      await runTurn("check the dates", [answer("checked")]);

      // Compaction: a threshold below the conversation forces it on the next request.
      process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "200";
      await runTurn("one more pass", [toolCall("toolu_small2", "small"), answer("done")]);

      const requests = provider.requests;
      expect(requests).toHaveLength(9);
      expect(vi.mocked(compactWithBoundary)).toHaveBeenCalled();
      expect(decisions).toContainEqual(expect.objectContaining({ kind: "image.placeholder", branch: "turn-boundary" }));
      expect(decisions).toContainEqual(expect.objectContaining({ kind: "progress.nudge" }));

      // What the requests carried: everything the cases above name actually reached the wire.
      const all = JSON.stringify(requests);
      expect(all).toContain("<turn-context>");
      expect(all).toContain("note ranked for: now draft the changelog");
      expect(all).toContain("lesson for the loaded skill");
      expect(all).toContain("[tool_result truncated by host");
      expect(all).toContain(PREVIOUS_IMAGE_PLACEHOLDER);
      // After the resume the date was not written again: the baseline came back from disk.
      const resumedLast = JSON.stringify(requests[resumed]?.messages.at(-1));
      expect(resumedLast).toContain("note ranked for: check the dates");
      expect(resumedLast).not.toContain("Date:");

      const compactedBefore = (n: number) => (provider.compactionsBefore[n] ?? 0) > (provider.compactionsBefore[n - 1] ?? 0);
      const compactionRequests = requests.flatMap((_, n) => (n > 0 && compactedBefore(n) ? [n] : []));
      expect(compactionRequests.length).toBeGreaterThan(0);
      expect(compactionRequests.every((n) => n > resumed)).toBe(true);
      const wire = await Promise.all(requests.map((request) => wireBlocks(vendor, request)));
      const wireAt = (n: number): Block[] => wire[n] ?? [];
      const breaks: number[] = [];
      for (let n = 0; n + 1 < wire.length; n++) {
        const at = firstBreak(wireAt(n), wireAt(n + 1));
        if (at >= 0) breaks.push(n + 1);
        const allowed = compactedBefore(n + 1) || (n + 1 === imageBoundary && turnStart.has(n + 1));
        expect({ request: n + 1, breaks: at >= 0, block: at >= 0 ? (wireAt(n)[at] ?? "").slice(0, 160) : null })
          .toEqual({ request: n + 1, breaks: allowed, block: allowed ? expect.any(String) : null });
      }
      expect(breaks).toEqual([imageBoundary, ...compactionRequests]);
      // The image break starts at the image's own tool result: everything before it is repeated.
      const imageAt = firstBreak(wireAt(imageBoundary - 1), wireAt(imageBoundary));
      expect(wireAt(imageBoundary - 1).slice(0, imageAt).join("\n")).not.toContain("screenshot taken");
      expect(wireAt(imageBoundary).slice(imageAt, imageAt + 3).join("\n")).toContain("screenshot taken");
    },
  );

  it.each(["claude", "openai-compatible"] as const)(
    "breaks the prefix on the %s wire once, at the turn boundary where older large results are cleared",
    async (vendor) => {
      const repository = new SessionRepository({ aveDir: dir });
      const provider = new RecordingProvider();
      const loop = makeLoop(repository, provider);
      await loop.resetAndResume(SESSION_ID);
      const decisions: TurnDecisionEvent[] = [];
      const runTurn = async (text: string) => {
        provider.script.push(toolCall(`toolu_medium_${provider.requests.length}`, "medium"), answer("read"));
        await loop.runTurn(text, { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
        expect(provider.script).toEqual([]);
      };
      for (let turn = 0; turn < 8; turn++) await runTurn(`read the module, pass ${turn}`);
      expect(decisions.some((event) => event.kind === "tool_result.clear")).toBe(false);
      // A threshold the conversation has passed half of, but not all, after an idle gap past the cache lifetime: the clear
      // runs, compaction does not.
      const projected = (loop as unknown as { lastRoundInputProjection: { totalTokens: number } }).lastRoundInputProjection.totalTokens;
      process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(Math.floor(projected * 1.6));
      vi.setSystemTime(new Date("2026-12-10T10:06:00+09:00"));
      const clearTurn = provider.requests.length;
      await runTurn("read the module once more");
      await runTurn("and once more");
      expect(vi.mocked(compactWithBoundary)).not.toHaveBeenCalled();
      expect(decisions.filter((event) => event.kind === "tool_result.clear")).toHaveLength(1);
      // The three turns before the one just asked keep their results in full; the five before them are cleared.
      const results = (loop as unknown as { history: { getMessages: () => Array<{ role: string; toolUseId?: string; meta?: { compactedAt?: string } }> } })
        .history.getMessages().filter((row) => row.role === "tool_result");
      expect(results.filter((row) => row.meta?.compactedAt !== undefined).map((row) => row.toolUseId))
        .toEqual(["toolu_medium_0", "toolu_medium_2", "toolu_medium_4", "toolu_medium_6", "toolu_medium_8"]);

      const wire = await Promise.all(provider.requests.map((request) => wireBlocks(vendor, request)));
      const breaks = wire.flatMap((blocks, n) => (n > 0 && firstBreak(wire[n - 1] ?? [], blocks) >= 0 ? [n] : []));
      expect(breaks).toEqual([clearTurn]);
      // Everything before the oldest cleared result is repeated; that result is now the stub that names it.
      const at = firstBreak(wire[clearTurn - 1] ?? [], wire[clearTurn] ?? []);
      expect((wire[clearTurn - 1] ?? [])[at]).toContain("medium result line");
      expect((wire[clearTurn] ?? [])[at]).toContain("read_tool_result_chunk");
    },
  );

  it("with the provider cache warm, clears older results only where the turn-start guard would compact, and then does not compact", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    provider.reportCache = true;
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const decisions: TurnDecisionEvent[] = [];
    const runTurn = async (text: string) => {
      provider.script.push(toolCall(`toolu_medium_${provider.requests.length}`, "medium"), answer("read"));
      await loop.runTurn(text, { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
      expect(provider.script).toEqual([]);
    };
    for (let turn = 0; turn < 8; turn++) await runTurn(`read the module, pass ${turn}`);
    const projected = (loop as unknown as { lastRoundInputProjection: { totalTokens: number } }).lastRoundInputProjection.totalTokens;
    // Past half the threshold but under it, with the cache warm: the cache is worth more than the clear.
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(Math.floor(projected * 1.6));
    await runTurn("read the module again");
    expect(decisions.some((event) => event.kind === "tool_result.clear")).toBe(false);
    // At the threshold the alternative is compaction now: the clear runs first and brings the request back under it.
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(Math.floor(projected * 0.95));
    await runTurn("read the module once more");
    await runTurn("and once more");
    expect(decisions.filter((event) => event.kind === "tool_result.clear")).toHaveLength(1);
    expect(vi.mocked(compactWithBoundary)).not.toHaveBeenCalled();
  });

  it("counts the cache lifetime from the last request sent with reported cache use, not from the last row", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const decisions: TurnDecisionEvent[] = [];
    const runTurn = async (text: string) => {
      provider.script.push(toolCall(`toolu_medium_${provider.requests.length}`, "medium"), answer("read"));
      await loop.runTurn(text, { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
    };
    for (let turn = 0; turn < 8; turn++) await runTurn(`read the module, pass ${turn}`);
    const projected = (loop as unknown as { lastRoundInputProjection: { totalTokens: number } }).lastRoundInputProjection.totalTokens;
    // The rows are fresh, but no request reported cache use: nothing is known to be cached, so the lapsed rule applies
    // from half the threshold.
    process.env.AVE_DEV_PREFLIGHT_OVERRIDE = String(Math.floor(projected * 1.6));
    expect(loop.promptCacheWarmUntil).toBeUndefined();
    await runTurn("read the module again");
    expect(decisions.filter((event) => event.kind === "tool_result.clear")).toHaveLength(1);
  });

  it("stops replaying signed thinking after the row the turn-boundary image placeholder rewrites", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const thinkingRound = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    provider.script.push(thinkingRound(toolCall("toolu_read", "small"), "read"), thinkingRound(answer("read"), "read-answer"));
    await loop.runTurn("read first", undefined, undefined, { ...userKeyboardTurn() });
    provider.script.push(
      thinkingRound(toolCall("toolu_shot", "shot"), "shot"),
      thinkingRound(toolCall("toolu_after", "small"), "after"),
      thinkingRound(answer("seen"), "shot-answer"),
    );
    await loop.runTurn("take a screenshot", undefined, undefined, { ...userKeyboardTurn() });
    provider.script.push(answer("ok"));
    await loop.runTurn("thanks", undefined, undefined, { ...userKeyboardTurn() });

    const last = provider.requests.at(-1) as Recorded;
    const shotResult = last.messages.findIndex((row) => row.role === "tool_result" && row.toolUseId === "toolu_shot");
    const withThinking = last.messages.flatMap((row, index) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0 ? [index] : []);
    // The placeholder rewrote the screenshot result: the round after it no longer sends its thinking, while the older run
    // (through the call that asked for the screenshot) still does.
    const after = last.messages.findIndex((row) => row.role === "assistant" && row.toolCalls?.some((call) => call.id === "toolu_after"));
    expect(after).toBeGreaterThan(shotResult);
    expect(withThinking.length).toBe(2);
    expect(withThinking.every((index) => index < shotResult)).toBe(true);
    // The turn before the placeholder sent it: the rewrite is what stopped it.
    const before = provider.requests.at(-2) as Recorded;
    expect(before.messages.some((row) => row.role === "assistant" && row.thinkingBlocks?.some((block) => block.signature === "sig-after"))).toBe(true);
  });

  it.each([
    ["after the turn's final save", false],
    // A host exit in the middle of the turn leaves only the rows progress saves appended one by one.
    ["when only progress saves ran", true],
  ])("stops replaying signed thinking after a tool image the saved session no longer has, %s", async (_label, progressOnly) => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    let loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const signed = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    const signatures = (index: number) => provider.requests.at(index)?.messages.flatMap((row) =>
      row.role === "assistant" ? (row.thinkingBlocks ?? []).map((block) => block.signature) : []);
    provider.script.push(signed(toolCall("toolu_shot", "shot"), "shot"), signed(toolCall("toolu_after", "small"), "after"), answer("seen"));
    await loop.runTurn("take a screenshot", undefined, undefined, { ...userKeyboardTurn() });
    expect(signatures(-1)).toEqual(["sig-shot", "sig-after"]);

    let sessionId = loop.sessionId;
    if (progressOnly) {
      const rows = loop.getHistory().getMessages();
      sessionId = "7c0b9a52-1d3e-4f60-8a7b-2c4d6e8f0a1b";
      await repository.saveSession(sessionId, rows.slice(0, 1));
      for (let end = 2; end <= rows.length; end++) await repository.appendSessionProgress(sessionId, rows.slice(0, end));
    }
    const reopen = async () => {
      loop = makeLoop(repository, provider);
      await loop.resetAndResume(sessionId);
    };
    await reopen();
    provider.script.push(signed(toolCall("toolu_next", "small"), "next"), answer("ok"));
    await loop.runTurn("thanks", undefined, undefined, { ...userKeyboardTurn() });
    expect(signatures(-2)).toEqual(["sig-shot"]);
    // Produced after the image was gone, so it stays valid through the next reopen.
    await reopen();
    provider.script.push(answer("bye"));
    await loop.runTurn("bye", undefined, undefined, { ...userKeyboardTurn() });
    expect(signatures(-1)).toEqual(["sig-shot", "sig-next"]);
  });

  it("repeats attached images and files byte for byte after a reload and after a rewind, so signed thinking stays valid", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    let loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const signed = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const attachments = [
      { type: "image" as const, image: `data:image/png;base64,${pixel}`, mimeType: "image/png" },
      { type: "file" as const, data: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n%%EOF").toString("base64")}`, mimeType: "application/pdf" },
    ];
    provider.script.push(signed(toolCall("toolu_a", "small"), "a"), signed(toolCall("toolu_b", "medium"), "b"), answer("seen"));
    await loop.runTurn("look at these", undefined, undefined, { ...userKeyboardTurn(), attachments });
    const sent = await wireBlocks("claude", provider.requests.at(-1) as Recorded);
    expect(sent.join()).toContain(pixel);
    expect(sent.join()).toContain("application/pdf");
    expect(sent.join()).toContain("sig-b");

    const sessionId = loop.sessionId;
    loop = makeLoop(repository, provider);
    await loop.resetAndResume(sessionId);
    provider.script.push(answer("yes"));
    await loop.runTurn("again", undefined, undefined, { ...userKeyboardTurn() });
    expect(firstBreak(sent, await wireBlocks("claude", provider.requests.at(-1) as Recorded))).toBe(-1);

    // Editing a message truncates the history before it (chat rewind) and sends the new text.
    const rows = loop.getHistory().getMessages();
    loop.getHistory().truncate(rows.findLastIndex((row) => row.role === "user"));
    await repository.saveSession(sessionId, loop.getHistory().getMessages());
    for (const reopened of [false, true]) {
      if (reopened) {
        loop = makeLoop(repository, provider);
        await loop.resetAndResume(sessionId);
      }
      provider.script.push(answer("edited"));
      await loop.runTurn("edited question", undefined, undefined, { ...userKeyboardTurn() });
      expect(firstBreak(sent, await wireBlocks("claude", provider.requests.at(-1) as Recorded))).toBe(-1);
    }
  });

  it("compacts a turn whose images reach the per-request bound, below the token threshold", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    const decisions: TurnDecisionEvent[] = [];
    for (let i = 0; i < 81; i++) provider.script.push(toolCall(`toolu_shot_${i}`, "shot"));
    provider.script.push(answer("seen them all"));

    await loop.runTurn("look at every page", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });

    // Every image stays inside the turn until the bound: the request before it carries all of them.
    const images = (request: Recorded) => request.messages.filter((m) => m.role === "tool_result" && m.image !== undefined).length;
    const fired = decisions.find((event) => event.kind === "compact.auto" && event.branch === "fired");
    expect(fired?.data).toEqual(expect.objectContaining({ images: 80 }));
    expect(Number(fired?.data?.projected)).toBeLessThan(Number(fired?.data?.threshold));
    expect(vi.mocked(compactWithBoundary)).toHaveBeenCalledTimes(1);
    expect(Math.max(...provider.requests.map(images))).toBeLessThan(80);
    expect(provider.requests.map(images).slice(0, 80)).toEqual(Array.from({ length: 80 }, (_, i) => i));
  });

  it.each([
    { mode: "automatic compaction is off", autoCompact: false, compaction: "unused" },
    { mode: "compaction does not reduce the count", autoCompact: true, compaction: "noop" },
  ] as const)("never sends a request at the image bound when $mode", async ({ autoCompact, compaction }) => {
    if (compaction === "noop") {
      vi.mocked(compactWithBoundary).mockImplementation(async ({ messages }) => ({
        status: CompressionStatus.NOOP, boundary: null, newHistory: messages, removedCount: 0, estimatedAfter: 0, truncatedCount: 0,
      }));
    }
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider, autoCompact);
    await loop.resetAndResume(SESSION_ID);
    const placeholderAt: number[] = [];
    const onDecision = (event: TurnDecisionEvent) => {
      if (event.kind === "image.placeholder" && event.branch === "request-bound") placeholderAt.push(provider.requests.length);
    };
    for (let i = 0; i < 100; i++) provider.script.push(toolCall(`toolu_shot_${i}`, "shot"));
    provider.script.push(answer("seen them all"));

    await loop.runTurn("look at every page", { onDecision }, undefined, { ...userKeyboardTurn() });

    expect(provider.requests).toHaveLength(101);
    const counts = provider.requests.map((request) => countRequestImages(request.messages));
    expect(Math.max(...counts)).toBeLessThan(80);
    if (compaction === "unused") expect(vi.mocked(compactWithBoundary)).not.toHaveBeenCalled();
    else expect(vi.mocked(compactWithBoundary)).toHaveBeenCalled();
    // Each time the turn reaches 80 images the oldest ten become the placeholder, and only those requests break.
    expect(placeholderAt).toEqual([80, 90, 100]);
    expect(counts.slice(78, 82)).toEqual([78, 79, 70, 71]);
    const wire = await Promise.all(provider.requests.map((request) => wireBlocks("claude", request)));
    const breaks = wire.slice(1).flatMap((next, n) => firstBreak(requiredFixture(wire[n]), next) === -1 ? [] : [n + 1]);
    expect(breaks).toEqual(placeholderAt);
    expect(JSON.stringify(provider.requests[80]?.messages)).toContain(PREVIOUS_IMAGE_PLACEHOLDER);
  });

  it("sends a full turn-context block when only skill memory was written before", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    // Skill memory shares the host context state, but no turn-context item was ever sent.
    loop.history.restore([
      { role: "user", content: "load the skill", meta: { hostContextState: { skillMemory: "<ave-skill-memory>\nold\n</ave-skill-memory>" } } },
      { role: "assistant", content: "loaded" },
    ]);
    provider.script.push(answer("done"));

    await loop.runTurn("what changed?", undefined, undefined, { ...userKeyboardTurn() });

    const sent = JSON.stringify(provider.requests[0]?.messages);
    expect(sent).toContain("<turn-context>");
    expect(sent).not.toContain("Only items that changed");
  });

  it("names every chat round as ave.turn with its session, turn, round and projection for the usage record", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    toolHooks.tick = () => undefined;
    provider.script.push(toolCall("toolu_tick", "tick"), answer("done"));

    await loop.runTurn("check the value", undefined, undefined, userKeyboardTurn());

    expect(provider.usage).toHaveLength(2);
    const [first, second] = provider.usage;
    expect(first?.functionId).toBe("ave.turn");
    expect(second?.functionId).toBe("ave.turn");
    expect(first?.usageContext?.sessionId).toBe(loop.sessionId);
    expect(second?.usageContext?.sessionId).toBe(loop.sessionId);
    expect(first?.usageContext?.turnId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.usageContext?.turnId).toBe(first?.usageContext?.turnId);
    expect(second?.usageContext?.round).toBe((first?.usageContext?.round ?? 0) + 1);
    expect(first?.usageContext?.projection?.systemPromptTokens).toBeGreaterThan(0);
    expect(second?.usageContext?.projection?.messageTokens).toBeGreaterThan(first?.usageContext?.projection?.messageTokens ?? 0);
  });

  it("writes turn context for new input only: the first request and injected guidance, not a tool or nudge round", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    const loop = makeLoop(repository, provider);
    await loop.resetAndResume(SESSION_ID);
    // Each step moves the clock to a new day, so only a round allowed to carry turn context writes a new Date line.
    toolHooks.guide = () => {
      expect(loop.queueGuidance("also check the tests")).toBe("queued");
      vi.setSystemTime(new Date("2026-12-11T10:00:00+09:00"));
    };
    toolHooks.tick = () => vi.setSystemTime(new Date("2026-12-12T10:00:00+09:00"));
    provider.script.push(
      toolCall("toolu_guide", "guide"),
      toolCall("toolu_tick", "tick"),
      [{ type: "reasoning_delta", text: "thinking it over" }, { type: "message_complete", stopReason: "end_turn" }],
      answer("checked"),
    );

    // The turn's opening rows end with host-injected guidance, which is not a row of the user's own.
    await loop.runTurn("review the plan", undefined, undefined, { ...userKeyboardTurn(), initialGuidance: "follow the release checklist" });

    const [first, guided, ticked, nudged] = provider.requests.map((request) => JSON.stringify(request.messages.at(-1)));
    expect(provider.requests).toHaveLength(4);
    expect(first).toContain("follow the release checklist");
    expect(first).toContain("Date: 2026-12-10");
    expect(guided).toContain("also check the tests");
    expect(guided).toContain("Date: 2026-12-11");
    expect(ticked).not.toContain("<turn-context>");
    expect(nudged).toContain("reasoningNudge");
    expect(nudged).not.toContain("<turn-context>");
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).not.toContain("2026-12-12");
  });

  it.each(["claude", "openai-compatible"] as const)(
    "keeps host rows a failed turn already sent, so the next turn extends the failed request on the %s wire",
    async (vendor) => {
      const repository = new SessionRepository({ aveDir: dir });
      const provider = new RecordingProvider();
      const loop = makeLoop(repository, provider);
      await loop.resetAndResume(SESSION_ID);
      toolHooks.guide = () => expect(loop.queueGuidance("also check the tests")).toBe("queued");
      // The round after the tool carries the queued guidance, and its request fails once sent.
      provider.script.push(toolCall("toolu_guide", "guide"), "fail");
      await loop.runTurn("review the plan", undefined, undefined, { ...userKeyboardTurn(), initialGuidance: "follow the release checklist" });
      const failed = provider.requests.length - 1;
      expect(JSON.stringify(provider.requests[failed]?.messages)).toContain("also check the tests");

      const kept = (loop as unknown as { history: { getMessages: () => Array<{ content: unknown; meta?: { failedTurn?: true } }> } })
        .history.getMessages().filter((row) => row.meta?.failedTurn === true).map((row) => JSON.stringify(row.content));
      expect(kept.join("\n")).toContain("follow the release checklist");
      expect(kept.join("\n")).toContain("also check the tests");

      provider.script.push(answer("reviewed"));
      await loop.runTurn("try again", undefined, undefined, { ...userKeyboardTurn() });
      expect(provider.script).toEqual([]);
      const before = await wireBlocks(vendor, provider.requests[failed] as Recorded);
      const after = await wireBlocks(vendor, provider.requests.at(-1) as Recorded);
      expect({ breaksAt: firstBreak(before, after), block: before[firstBreak(before, after)]?.slice(0, 160) ?? null })
        .toEqual({ breaksAt: -1, block: null });
    },
  );

  it.each(["claude", "openai-compatible"] as const)(
    "repeats each request as the next one's prefix while a session collects 25 schedule runs on the %s wire",
    async (vendor) => {
      const repository = new SessionRepository({ aveDir: dir });
      const provider = new RecordingProvider();
      const loop = makeLoop(repository, provider);
      await loop.resetAndResume(SESSION_ID);
      let clock = new Date("2026-12-10T10:00:00+09:00").getTime();
      const recordRuns = async (count: number) => {
        for (let i = 0; i < count; i++) {
          clock += 60_000;
          vi.setSystemTime(clock);
          await repository.appendScheduleRunRecord(loop.sessionId, "Nightly digest", {
            routineId: "digest", firedAt: new Date(clock).toISOString(), status: "done",
          });
        }
        clock += 60_000;
        vi.setSystemTime(clock);
      };
      const turn = async (text: string) => {
        provider.script.push(toolCall(`toolu_${provider.requests.length}`, "small"), answer("done"));
        await loop.runTurn(text, undefined, undefined, { ...userKeyboardTurn() });
        expect(provider.script).toEqual([]);
      };

      await turn("summarize the nightly digest");
      await recordRuns(12);
      await turn("and the next ones");
      await recordRuns(13);
      await turn("now all of them");

      const runRows = (request: Recorded | undefined) => request?.messages.filter((m) => m.meta?.scheduleRunId !== undefined).length;
      expect(repository.listScheduleRunRecords(loop.sessionId)).toHaveLength(25);
      expect(runRows(provider.requests.at(-1))).toBe(25);
      const wire = await Promise.all(provider.requests.map((request) => wireBlocks(vendor, request)));
      const breaks = wire.slice(1).flatMap((next, n) => (firstBreak(wire[n] ?? [], next) >= 0 ? [n + 1] : []));
      expect(breaks).toEqual([]);
    },
  );
});

describe("the system prompt is frozen per conversation, and the cache lifetime follows the turn", () => {
  let dir: string;
  beforeEach(() => {
    forbidAmbientFetch();
    dir = mkdtempSync(join(tmpdir(), "ave-frozen-prefix-"));
    skillRecall = "";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T10:00:00+09:00"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await cleanupTmpDir(dir);
  });

  it("keeps the system prompt byte-identical across a pane flip, a memory save and an app update; each request extends the last", async () => {
    const state = { pane: "", index: "- a.md: first note", app: "slot: passing" };
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, { host: {
      pane: () => state.pane,
      memoryIndex: () => state.index,
      app: () => `<mcp-app-context trust="untrusted-app-data">\n${state.app}\n</mcp-app-context>`,
    } });
    await loop.resetAndResume(SESSION_ID);
    const turn = async (text: string) => {
      provider.script.push(toolCall(`toolu_small_${provider.requests.length}`, "small"), answer("done"));
      await loop.runTurn(text, undefined, undefined, { ...userKeyboardTurn() });
    };
    await turn("first");
    state.pane = "This chat is bound to browser tab tab-7.";
    await turn("second");
    state.index = "- a.md: first note\n- b.md: saved last turn";
    await turn("third");
    state.app = "slot: 3 checks failing";
    await turn("fourth");

    const systems = new Set(provider.requests.map((request) => request.systemPrompt));
    expect(systems.size).toBe(1);
    const [system] = [...systems];
    for (const text of ["tab-7", "b.md", "3 checks failing", "first note"]) expect(system).not.toContain(text);
    // The changes reached the model in the turn that followed each one, through turn context.
    const userText = (index: number) => JSON.stringify(provider.requests[index]?.messages.at(-1));
    expect(userText(2)).toContain("tab-7");
    expect(userText(4)).toContain("b.md: saved last turn");
    expect(userText(6)).toContain("slot: 3 checks failing");
    expect(userText(6)).not.toContain("tab-7");
    const wire = await Promise.all(provider.requests.map((request) => wireBlocks("claude", request)));
    const breaks = wire.slice(1).flatMap((next, n) => (firstBreak(wire[n] ?? [], next) >= 0 ? [n + 1] : []));
    expect(breaks).toEqual([]);
  });

  it("stops replaying signed thinking when a resident change (AGENTS.md) changes the system prompt between turns", async () => {
    let agents = "# Agents\nfirst rules";
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, { host: { agentsMd: () => agents } });
    await loop.resetAndResume(SESSION_ID);
    const thinking = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    const decisions: TurnDecisionEvent[] = [];
    provider.script.push(thinking(toolCall("toolu_a", "small"), "a"), thinking(answer("one"), "a-answer"));
    await loop.runTurn("first", undefined, undefined, { ...userKeyboardTurn() });
    provider.script.push(answer("two"));
    await loop.runTurn("second", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
    const sendsThinking = (index: number) => provider.requests[index]?.messages.some((row) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0);
    // Same system prompt: the thinking is replayed.
    expect(sendsThinking(2)).toBe(true);
    expect(decisions.some((event) => event.kind === "system_prompt.changed")).toBe(false);

    agents = "# Agents\nedited rules";
    provider.script.push(answer("three"));
    await loop.runTurn("third", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
    expect(provider.requests[3]?.systemPrompt).not.toBe(provider.requests[2]?.systemPrompt);
    expect(sendsThinking(3)).toBe(false);
    const replayed = provider.requests[2]?.messages.filter((row) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0).length;
    expect(replayed).toBeGreaterThan(0);
    expect(decisions.filter((event) => event.kind === "system_prompt.changed")).toEqual([
      expect.objectContaining({ branch: "turn-start", data: { withheldThinking: replayed } }),
    ]);
  });

  it.each([
    ["changed while the session was closed", "# Agents\nedited rules", true],
    ["unchanged", "# Agents\nfirst rules", false],
  ] as const)("on the first turn after a resume, withholds replayed thinking only when AGENTS.md %s", async (_label, reopened, withholds) => {
    let agents = "# Agents\nfirst rules";
    const repository = new SessionRepository({ aveDir: dir });
    const provider = new RecordingProvider();
    let loop = makeLoop(repository, provider, false, { host: { agentsMd: () => agents } });
    await loop.resetAndResume(SESSION_ID);
    const thinking = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    provider.script.push(thinking(toolCall("toolu_a", "small"), "a"), thinking(answer("one"), "a-answer"));
    await loop.runTurn("first", undefined, undefined, { ...userKeyboardTurn() });

    const sessionId = loop.sessionId;
    agents = reopened;
    loop = makeLoop(repository, provider, false, { host: { agentsMd: () => agents } });
    await loop.resetAndResume(sessionId);
    const decisions: TurnDecisionEvent[] = [];
    provider.script.push(answer("two"));
    await loop.runTurn("second", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
    const sendsThinking = provider.requests.at(-1)?.messages.some((row) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0);
    expect(sendsThinking).toBe(!withholds);
    expect(decisions.some((event) => event.kind === "system_prompt.changed" && event.branch === "turn-start")).toBe(withholds);
  });

  it("keeps the open tool round's thinking when a system change follows a turn that ended with a question", async () => {
    let agents = "# Agents\nfirst rules";
    const provider = new RecordingProvider();
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, {
      host: { agentsMd: () => agents }, asksParent: true,
    });
    await loop.resetAndResume(SESSION_ID);
    const thinking = (events: StreamEvent[], label: string): StreamEvent[] => events.map((event) =>
      event.type === "message_complete" ? { ...event, thinkingBlocks: [{ thinking: `reasoning ${label}`, signature: `sig-${label}` }] } : event);
    provider.script.push(thinking(toolCall("toolu_small", "small"), "closed"), thinking(toolCall("toolu_ask", "agent_send"), "open"));
    const stopped = await loop.runTurn("ask it", undefined, undefined, { ...userKeyboardTurn() });
    expect(stopped.stopReason).toBe("input-required");
    // No assistant row follows the last call's result: the round is still open when the next turn starts.
    expect(loop.getHistory().getMessages().at(-1)?.role).toBe("tool_result");

    agents = "# Agents\nedited rules";
    const decisions: TurnDecisionEvent[] = [];
    provider.script.push(answer("done"));
    await loop.runTurn("go on", { onDecision: (event) => decisions.push(event) }, undefined, { ...userKeyboardTurn() });
    expect(decisions).toContainEqual(expect.objectContaining({ kind: "system_prompt.changed", branch: "turn-start", data: { withheldThinking: 1 } }));
    type AssistantRow = Extract<GenericMessage, { role: "assistant" }>;
    const callRow = (callId: string) => provider.requests.at(-1)?.messages
      .find((row): row is AssistantRow => row.role === "assistant" && (row.toolCalls?.some((call) => call.id === callId) ?? false));
    expect(callRow("toolu_small")?.thinkingBlocks ?? []).toEqual([]);
    expect(callRow("toolu_ask")?.thinkingBlocks).toEqual([{ thinking: "reasoning open", signature: "sig-open" }]);
  });

  it("asks an interactive turn for the one-hour cache on every request, and keeps the prefix warm for the hour the provider wrote", async () => {
    const provider = new RecordingProvider();
    provider.reportCache = true;
    provider.cacheWrite1h = true;
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, { promptCacheExtendedTtl: true });
    await loop.resetAndResume(SESSION_ID);
    const startedAt = Date.now();
    provider.script.push(toolCall("toolu_small", "small"), answer("done"));
    await loop.runTurn("first", undefined, undefined, { ...userKeyboardTurn() });
    expect(provider.cacheTtls).toEqual(["1h", "1h"]);
    expect(loop.promptCacheWarmUntil).toBe(startedAt + 60 * 60 * 1000);
    expect(loop.lastCachedChatRequest?.writtenCacheTtl).toBe("1h");
  });

  it("judges the cache by five minutes when a one-hour request reports no one-hour write (a route that drops the ttl)", async () => {
    const provider = new RecordingProvider();
    provider.reportCache = true;
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, { promptCacheExtendedTtl: true });
    await loop.resetAndResume(SESSION_ID);
    const startedAt = Date.now();
    provider.script.push(toolCall("toolu_small", "small"), answer("done"));
    await loop.runTurn("first", undefined, undefined, { ...userKeyboardTurn() });
    expect(provider.cacheTtls).toEqual(["1h", "1h"]);
    expect(loop.promptCacheWarmUntil).toBe(startedAt + 5 * 60 * 1000);
    expect(loop.lastCachedChatRequest?.writtenCacheTtl).toBeUndefined();
  });

  it.each([
    ["the setting is off", { promptCacheExtendedTtl: false }],
    ["the run is headless", { promptCacheExtendedTtl: true, headless: true }],
    ["no one can approve", { promptCacheExtendedTtl: true, approvalSurface: "unavailable" }],
    ["the turn runs under --exec", { promptCacheExtendedTtl: true, argv: ["--exec"] }],
  ] as const)("keeps the default five minutes when %s", async (_label, { argv, ...options }: LoopOptions & { argv?: readonly string[] }) => {
    const originalArgv = process.argv;
    if (argv) process.argv = [...originalArgv, ...argv];
    onTestFinished(() => { process.argv = originalArgv; });
    const provider = new RecordingProvider();
    provider.reportCache = true;
    const loop = makeLoop(new SessionRepository({ aveDir: dir }), provider, false, options);
    await loop.resetAndResume(SESSION_ID);
    const startedAt = Date.now();
    provider.script.push(toolCall("toolu_small", "small"), answer("done"));
    await loop.runTurn("first", undefined, undefined, { ...userKeyboardTurn() });
    expect(provider.cacheTtls).toEqual([undefined, undefined]);
    expect(loop.promptCacheWarmUntil).toBe(startedAt + 5 * 60 * 1000);
  });
});
