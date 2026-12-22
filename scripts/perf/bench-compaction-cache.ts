/**
 * Input tokens of one compaction request, split into what the provider can serve from the conversation's prompt cache and
 * what it must read uncached, plus wall time of the compaction call.
 * Run: bun scripts/perf/bench-compaction-cache.ts [--json]
 *
 * Works unchanged on the base and the head. It drives the real ConversationLoop through a fixed scripted session (each turn
 * one tool round and an answer) with a recording provider whose chat rounds report prompt-cache use, then runs a manual
 * compaction, either right away ("warm", and "warm-thinking" with signed thinking on every model row) or after an idle gap
 * past the cache lifetime ("cold"). The chat provider is the production FallbackProvider, wrapped per turn. A summary request the
 * loop sends through its own provider is recorded there; one it sends through the hidden one-shot summarizer
 * (`generateCompactionText`) is recorded by a stub in its place. Both are replayed through the real Claude API adapter.
 * When warm, the cached part is the longest run of wire blocks the summary request repeats from the last chat request,
 * which is what a provider prefix cache can serve; when cold, nothing is cached. Tokens use the host estimator on the
 * blocks' text. Billed-equivalent input uses Anthropic's standard rates: a cache read at 0.1x, the rest a 5-minute cache
 * write at 1.25x (every Claude request carries cache breakpoints, the one-shot summarizer's included).
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const scratch = mkdtempSync(join(tmpdir(), "ave-bench-compaction-"));
process.env.AVE_HOME = join(scratch, "home");
// A threshold near the session's own size (about 16,500 message tokens for the tool shape) makes the recent tail compaction always keeps smaller than the session; automatic compaction stays off.
process.env.AVE_DEV_PREFLIGHT_OVERRIDE = "20000";

const { installModelCatalog } = await import("../../src/shared/model-catalog/active.js");
const { loadBundledModelCatalog } = await import("../../src/core/model-catalog/bundled.js");
installModelCatalog(await loadBundledModelCatalog());
const { ConversationLoop } = await import("../../src/engine/conversation-loop.js");
const { MemoryReviewerService } = await import("../../src/memory/memory-reviewer-service.js");
const { VercelUnifiedProvider } = await import("../../src/engine/llm/vercel/adapter.js");
const { noRetirementEvidence } = await import("../../src/engine/llm/model-wire-gate.js");
const { ToolRegistry } = await import("../../src/tools/registry.js");
const { createDynamicTool } = await import("../../src/tools/base.js");
const { PermissionManager } = await import("../../src/permissions/permission-manager.js");
const { SessionRepository } = await import("../../src/memory/session-repository.js");
const { SystemPromptBuilder } = await import("../../src/prompts/system-prompt-builder.js");
const { freshAllVendorBlocks } = await import("../../src/shared/llm-vendor-defaults.js");
const { attachApprovalSurface } = await import("../../src/main/approval-surfaces.js");
const keyboardSurface = attachApprovalSurface({ isDestroyed: () => false } as import("electron").WebContents, 1).surface;
const { mintUserKeyboardIntent, receiveUserKeyboardIntent } = await import("../../src/shared/keyboard-intent.js");
const { estimateTokens } = await import("../../src/shared/token-estimate.js");
const { SUMMARY_TEMPLATE_HEADERS_V1 } = await import("../../src/engine/structured-compact.js");

/** LLM settings for one Claude route, no fallback chain. */
function benchLlmSettings() {
  const vendors = freshAllVendorBlocks();
  vendors.claude.model = "claude-sonnet-4-5";
  return { provider: "claude" as const, vendors, streamSmoothing: "none" as const, fallbackChain: [], modelListCache: {} };
}
const { FallbackProvider } = await import("../../src/engine/llm/vercel/fallback-chain.js");
type StreamEvent = import("../../src/engine/llm/types.js").StreamEvent;
type StreamTurnParams = import("../../src/engine/llm/types.js").StreamTurnParams;

const TURNS = 12;
const CHAT_TURNS = 80;
const WARMUP = 1;
const ITERATIONS = 7;
const SEED = 20261221;
const SESSION_ID = "6a0d4c1e-2b7f-4f3a-9d1c-0e5b7a2c4d6f";
const SUMMARY = SUMMARY_TEMPLATE_HEADERS_V1.map((header) => `## ${header}\nrecorded ${header.toLowerCase()}`).join("\n\n");

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// A deterministic source-like tool result of about 1,200 tokens, under the 2,000-token cap.
function probeOutput(turn: number): string {
  const next = rng(SEED + turn);
  const words = ["value", "result", "handle", "config", "offset", "window", "buffer", "status"];
  return Array.from({ length: 90 }, (_, index) => {
    const name = words[Math.floor(next() * words.length)];
    return `${String(index + 1).padStart(6)}\tconst ${name}${index} = compute(${name}, ${turn}); // ${"x".repeat(Math.floor(next() * 14))}`;
  }).join("\n");
}

type Recorded = Pick<StreamTurnParams, "systemPrompt" | "messages" | "tools">;

class RecordingProvider {
  readonly vendor = "claude" as const;
  readonly requests: Array<Recorded & { kind: "chat" | "summary" }> = [];
  script: StreamEvent[][] = [];
  compacting = false;
  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const kind = this.compacting ? "summary" : "chat";
    this.requests.push(structuredClone({ kind, systemPrompt: input.systemPrompt, messages: input.messages, tools: input.tools }));
    if (kind === "summary") {
      yield { type: "text_delta", text: SUMMARY };
      yield { type: "message_complete", stopReason: "end_turn" };
      return;
    }
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    // Chat rounds report cache use, as a Claude route with prompt caching does.
    for (const event of next) {
      yield event.type === "message_complete"
        ? { ...event, usage: { inputTokens: 1_000, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 400 } }
        : event;
    }
  }
}

let currentTurn = 0;
function registry() {
  const tools = new ToolRegistry();
  tools.register(createDynamicTool({
    name: "probe", description: "Read a fixed probe of the workspace.", source: "builtin", category: "read", isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: probeOutput(currentTurn), isError: false }),
  }));
  return tools;
}

const memory = (repository: InstanceType<typeof SessionRepository>) => ({
  getAgentsMd: () => "",
  getProjectAgentsMd: (projectRoot: string) => ({ projectRoot, layers: [], totalBytes: 0, watchedPaths: [] }),
  getPromptUserPreferences: () => "",
  getPromptMemoryIndex: () => "",
  getPromptLongTermMemoryOverview: () => "",
  selectRelevantMemories: () => ({ entries: [], context: "", usedTokens: 0 }),
  sessions: repository,
  getMemoryIndex: () => "",
  getUserPreferences: () => "",
  listMemoryEntries: () => [],
  getMemoryContext: () => "",
});

function settings() {
  return {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact: false, progressNudgeRounds: 0 };
      if (key === "llm") return benchLlmSettings();
      return {};
    },
    getAll: () => ({}), patch: () => undefined, getSecret: () => null, setSecret: () => undefined, deleteSecret: () => undefined,
  };
}

async function wireBlocks(request: Recorded): Promise<string[]> {
  let body: Record<string, unknown> | undefined;
  const fetchStub = (async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response("refused", { status: 400 });
  }) as typeof fetch;
  const adapter = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchStub, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of adapter.streamTurn({
    model: "claude-sonnet-4-5", systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools,
    enableThinking: false, promptCacheKey: SESSION_ID,
  })) { /* the refused response ends the stream */ }
  if (!body) throw new Error("adapter sent no request");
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

type Shape = "tool-heavy" | "chat-only";
// warm: compacted right after the last turn. warm-thinking: the same, with each tool call carrying signed thinking, on
// the bench's claude-sonnet-4-5 route (numeric thinking, which may keep only the turn in progress). cold: compacted after
// an idle gap past the cache lifetime.
type Cache = "warm" | "warm-thinking" | "cold";
interface Sample {
  ms: number; inputTokens: number; cacheReadTokens: number; uncachedTokens: number; summaryRequests: number;
  mode: string;
}

// Chat-only rows stay under the digest's 800-character clip, so the digest carries about the whole history.
function chatTurnText(turn: number, who: "user" | "assistant"): string {
  const next = rng(SEED + turn * 2 + (who === "user" ? 0 : 1));
  const words = ["release", "branch", "schedule", "review", "owner", "window", "budget", "status", "plan", "risk"];
  return Array.from({ length: 70 }, () => words[Math.floor(next() * words.length)]).join(" ").slice(0, 700);
}

async function runOnce(shape: Shape, cache: Cache): Promise<Sample> {
  const dir = mkdtempSync(join(scratch, "session-"));
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const repository = new SessionRepository({ aveDir: dir });
  const provider = new RecordingProvider();
  const builder = new SystemPromptBuilder({ memoryManager: memory(repository) as never, toolRegistry: registry() });
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  permissionManager.setMode("allow");
  const loop = new ConversationLoop({
    settingsService: settings() as never,
    systemPromptBuilder: builder,
    memoryManager: memory(repository) as never,
    memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    toolRegistry: registry(),
    permissionManager,
    skillMemory: { trackTurn: () => undefined, recallForCurrentTurn: () => "" } as never,
    networkFetch: (async () => { throw new Error("no network in the bench"); }) as never,
  } as never);
  // The production chat provider: each turn wraps it with that turn's callbacks.
  (loop as unknown as { provider: unknown }).provider = new FallbackProvider(provider as never, [], () => "");
  // The hidden one-shot summarizer builds its own provider; record what it would send instead.
  (loop as unknown as { generateCompactionText: (prompt: string, systemPrompt?: string) => Promise<string> }).generateCompactionText =
    async (prompt, systemPrompt) => {
      provider.requests.push({ kind: "summary", systemPrompt: systemPrompt ?? "", messages: [{ role: "user", content: prompt }], tools: [] });
      return SUMMARY;
    };
  await loop.resetAndResume(SESSION_ID);
  const turns = shape === "tool-heavy" ? TURNS : CHAT_TURNS;
  for (let turn = 0; turn < turns; turn++) {
    currentTurn = turn;
    const lastAnswer = shape === "tool-heavy" ? `Turn ${turn}: the probe shows ${turn * 3 + 1} handles in use.` : chatTurnText(turn, "assistant");
    if (shape === "tool-heavy") {
      provider.script.push([{ type: "tool_call", id: `toolu_probe_${turn}`, name: "probe", input: {} }, {
        type: "message_complete", stopReason: "tool_use",
        ...(cache === "warm-thinking" ? { thinkingBlocks: [{ thinking: `Reading the probe for pass ${turn}.`, signature: `sig-${turn}` }] } : {}),
      }]);
    }
    provider.script.push([{ type: "text_delta", text: lastAnswer }, {
      type: "message_complete", stopReason: "end_turn",
      ...(cache === "warm-thinking" ? { thinkingBlocks: [{ thinking: `Answering pass ${turn}.`, signature: `sig-answer-${turn}` }] } : {}),
    }]);
    const text = shape === "tool-heavy" ? `Check the workspace probe, pass ${turn}.` : chatTurnText(turn, "user");
    const sessionId = loop.getSessionId();
    const record = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, sessionId, text, keyboardSurface);
    const intent = receiveUserKeyboardIntent(record, sessionId, text, keyboardSurface);
    await loop.runTurn(text, {}, undefined, { inputOrigin: "user-keyboard", userKeyboardIntent: intent } as never);
  }
  provider.compacting = true;
  const realNow = Date.now;
  if (cache === "cold") Date.now = () => realNow() + 6 * 60 * 1000;
  const start = performance.now();
  let result: Awaited<ReturnType<typeof loop.manualCompact>>;
  try {
    result = await loop.manualCompact();
  } finally {
    Date.now = realNow;
  }
  const ms = performance.now() - start;
  if (!result.compacted) throw new Error(`compaction did not run: ${result.summary}`);
  const lastChat = provider.requests.findLast((request) => request.kind === "chat");
  const summaries = provider.requests.filter((request) => request.kind === "summary");
  const summary = summaries[0];
  if (!lastChat || !summary) throw new Error("missing chat or summary request");
  const previous = await wireBlocks(lastChat);
  const next = await wireBlocks(summary);
  let shared = 0;
  if (cache !== "cold") while (shared < previous.length && shared < next.length && previous[shared] === next[shared]) shared++;
  const tokens = (blocks: string[]) => blocks.reduce((sum, block) => sum + estimateTokens(block), 0);
  const cacheReadTokens = tokens(next.slice(0, shared));
  const uncachedTokens = tokens(next.slice(shared));
  rmSync(dir, { recursive: true, force: true });
  return {
    ms, inputTokens: cacheReadTokens + uncachedTokens, cacheReadTokens, uncachedTokens, summaryRequests: summaries.length,
    // A cached-prefix request repeats the chat messages; the digest alone is one user message.
    mode: summary.messages.length > 1 ? "cached-prefix" : "digest",
  };
}

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
  return { median: at(0.5), p90: at(0.9) };
}

// Anthropic's standard rates: a cache read at 0.1x the base input price, a 5-minute cache write at 1.25x.
const billed = (uncached: number, cacheRead: number) => Math.round(1.25 * uncached + 0.1 * cacheRead);

async function measure(shape: Shape, cache: Cache) {
  for (let i = 0; i < WARMUP; i++) await runOnce(shape, cache);
  const samples: Sample[] = [];
  for (let i = 0; i < ITERATIONS; i++) samples.push(await runOnce(shape, cache));
  const [first] = samples;
  if (!first) throw new Error("no samples");
  return {
    shape,
    cache,
    mode: first.mode,
    wallMs: stats(samples.map((sample) => sample.ms)),
    summaryRequests: first.summaryRequests,
    inputTokens: first.inputTokens,
    cacheReadTokens: first.cacheReadTokens,
    uncachedTokens: first.uncachedTokens,
    billedEquivalentInputTokens: billed(first.uncachedTokens, first.cacheReadTokens),
    deterministic: samples.every((sample) => sample.inputTokens === first.inputTokens && sample.cacheReadTokens === first.cacheReadTokens),
  };
}

try {
  const shapes = [];
  for (const shape of ["tool-heavy", "chat-only"] as const) {
    for (const cache of ["warm", "warm-thinking", "cold"] as const) shapes.push(await measure(shape, cache));
  }
  const report = { bench: "compaction-cache", iterations: ITERATIONS, shapes };
  if (process.argv.includes("--json")) console.log(JSON.stringify(report));
  else console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
