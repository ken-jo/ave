/**
 * Billed-equivalent input of a scripted 10-turn session under Anthropic prompt-cache accounting: how much of each request
 * the provider can serve from cache when volatile host context changes between turns, and how the cache lifetime the
 * breakpoints ask for fares against the gap between turns.
 * Run: bun scripts/perf/bench-prompt-prefix-cache.ts [--json]
 *
 * A second case, `extensions`, connects two MCP servers with 110 tools each, above the exposure ceiling, and uses three of
 * those tools over the same 10 turns: looked up once, called through call_tool. It reports how often the tool list changed.
 *
 * It drives the real ConversationLoop and SystemPromptBuilder with a recording
 * provider through 10 turns of two tool rounds and an answer. Three events change host context between turns: the browser
 * pane goes from no pane to a live tab at turn 3, a memory write changes the memory index and overview at turn 5, and an
 * MCP app slot update changes the app context at turn 7. Each recorded request is replayed through the real Claude API
 * adapter, and the wire body (tools, system, messages, and the cache_control marks and TTLs it carries) is fed to a
 * deterministic model of Anthropic's prompt cache:
 * - an entry is written at each breakpoint past the longest hit, keyed by the exact prefix up to that block, and lives for
 *   its TTL from the request that wrote or last read it (a read refreshes it for free);
 * - a breakpoint looks back at most 20 blocks, itself included, for an unexpired entry; at most 4 breakpoints;
 * - billing follows the documented mixed-TTL rule: reads up to the last hit A at 0.1x, 1h writes from A to the last 1h
 *   breakpoint B at 2x, 5m writes from B to the last breakpoint C at 1.25x, the rest at 1x.
 * Tokens use the host estimator on each block's text, not the provider tokenizer.
 *
 * Time model (assumptions, stated in the report): rounds inside a turn are 20 s apart; the gap between turns follows one
 * of the scenarios below. "as-sent" uses the TTLs the code wrote; the other layouts re-tag the same breakpoints to compare
 * cache lifetimes on identical bytes.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

const scratch = mkdtempSync(join(tmpdir(), "ave-bench-prefix-cache-"));
process.env.AVE_HOME = join(scratch, "home");

const { installModelCatalog } = await import("../../src/shared/model-catalog/active.js");
const { loadBundledModelCatalog } = await import("../../src/core/model-catalog/bundled.js");
installModelCatalog(await loadBundledModelCatalog());
const { ConversationLoop } = await import("../../src/engine/conversation-loop.js");
const { MemoryReviewerService } = await import("../../src/memory/memory-reviewer-service.js");
const { VercelUnifiedProvider } = await import("../../src/engine/llm/vercel/adapter.js");
const { noRetirementEvidence } = await import("../../src/engine/llm/model-wire-gate.js");
const { ToolRegistry } = await import("../../src/tools/registry.js");
const { createDynamicTool } = await import("../../src/tools/base.js");
const { createCallTool } = await import("../../src/tools/call-tool.js");
const { createToolSearchTool } = await import("../../src/tools/tool-search.js");
const { PermissionManager } = await import("../../src/permissions/permission-manager.js");
const { SessionRepository } = await import("../../src/memory/session-repository.js");
const { SystemPromptBuilder } = await import("../../src/prompts/system-prompt-builder.js");
const { freshAllVendorBlocks } = await import("../../src/shared/llm-vendor-defaults.js");
const { userKeyboardTurn } = await import("../../src/__tests__/support/user-keyboard-turn.js");
const { estimateTokens } = await import("../../src/shared/token-estimate.js");
const { FallbackProvider } = await import("../../src/engine/llm/vercel/fallback-chain.js");
type StreamEvent = import("../../src/engine/llm/types.js").StreamEvent;
type StreamTurnParams = import("../../src/engine/llm/types.js").StreamTurnParams;
type Ttl = "5m" | "1h";

const TURNS = 10;
// Tool rounds per turn: 3 by default. --tool-rounds=N models longer agentic turns: the more blocks a turn adds, the
// further the next turn's breakpoints sit from an entry written early in the turn, beyond the provider's 20-block
// lookback (the comparison layout 1h-first-request loses its hit that way; the shipped 1h-older layout does not).
const TOOL_ROUNDS = Number(process.argv.find((arg) => arg.startsWith("--tool-rounds="))?.split("=")[1] ?? 3);
if (!Number.isInteger(TOOL_ROUNDS) || TOOL_ROUNDS < 0) throw new Error("bench: --tool-rounds must be a non-negative integer");
// Filler builtins bring the tools array near the measured floor of a real session (about 14K tokens).
const FILLER_TOOLS = 36;
const EXTENSION_SERVERS = ["tracker", "wiki"];
const EXTENSION_TOOLS_EACH = 110;
/** Per turn, the calls of the extension case; "probe" is the builtin, every other name an extension tool. */
const EXTENSION_PLAN = [
  ["tracker_op_1"], ["tracker_op_1"], ["probe"], ["wiki_op_2"], ["wiki_op_2", "probe"], ["tracker_op_1"], ["probe"], ["probe"], ["wiki_op_2", "tracker_op_1"], ["probe"],
];
const PANE_TURN = 3;
const MEMORY_TURN = 5;
const APP_TURN = 7;
const ROUND_SPACING_MS = 20_000;
const MIXED_SEEDS = 200;
const SEED = 20261221;
const SESSION_ID = "3f6b2a7e-1c4d-4e8f-9a0b-5d7c6e2f1a3b";
const MODEL = "claude-sonnet-4-5";
const LOOKBACK = 20;
const RATE = { read: 0.1, write5m: 1.25, write1h: 2, base: 1 } as const;
const TTL_MS: Record<Ttl, number> = { "5m": 5 * 60_000, "1h": 60 * 60_000 };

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

// A deterministic source-like tool result of about 2,400 tokens.
function probeOutput(turn: number, round: number): string {
  const next = rng(SEED + turn * 10 + round);
  const words = ["value", "result", "handle", "config", "offset", "window", "buffer", "status"];
  return Array.from({ length: 180 }, (_, index) => {
    const name = words[Math.floor(next() * words.length)];
    return `${String(index + 1).padStart(6)}\tconst ${name}${index} = compute(${name}, ${turn}); // ${"x".repeat(Math.floor(next() * 14))}`;
  }).join("\n");
}

// Resident text of realistic size: a project AGENTS.md of about 1,500 tokens.
const AGENTS_MD = Array.from({ length: 60 }, (_, index) =>
  `- Rule ${index + 1}: keep module boundaries explicit, run the targeted tests, and report the evidence you collected.`).join("\n");

/** Host state the scripted events change. */
const host = { turn: 0, round: 0 };
const paneGuidance = () => host.turn >= PANE_TURN
  ? "A browser pane is bound to this conversation: live tab handle tab-7 (https://example.test/dashboard). Use browser_execute with that handle."
  : "";
const memoryIndex = () => [
  "- project-setup.md: how the workspace is laid out",
  "- release-process.md: steps to cut a release",
  ...(host.turn >= MEMORY_TURN ? ["- dashboard-findings.md: what the dashboard showed on the last check"] : []),
].join("\n");
const memoryOverview = () => host.turn >= MEMORY_TURN
  ? "The user maintains the release dashboard and recently recorded dashboard findings."
  : "The user maintains the release dashboard.";
const appContext = () => [
  '<mcp-app-context trust="untrusted-metadata">',
  `slot status-card: ${host.turn >= APP_TURN ? "3 checks failing, last run 14:05" : "all checks passing, last run 13:40"}`,
  "</mcp-app-context>",
].join("\n");
const skills = [
  { name: "release-notes", description: "Draft release notes from merged pull requests.", triggers: ["release notes"] },
  { name: "dashboard-triage", description: "Triage failing dashboard checks.", triggers: ["dashboard"] },
  { name: "changelog", description: "Update the changelog from commits.", triggers: ["changelog"] },
];

// promptCacheTtl is passed through as recorded: the base has no such field, the head sends one.
type Recorded = Pick<StreamTurnParams, "systemPrompt" | "messages" | "tools"> & { turn: number; round: number; promptCacheTtl?: unknown };

class RecordingProvider {
  readonly vendor = "claude" as const;
  readonly requests: Recorded[] = [];
  script: StreamEvent[][] = [];
  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    const ttl = (input as unknown as { promptCacheTtl?: unknown }).promptCacheTtl;
    this.requests.push(structuredClone({
      turn: host.turn, round: host.round, systemPrompt: input.systemPrompt, messages: input.messages, tools: input.tools,
      ...(ttl === undefined ? {} : { promptCacheTtl: ttl }),
    }));
    host.round += 1;
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    for (const event of next) {
      yield event.type === "message_complete"
        ? { ...event, usage: { inputTokens: 1_000, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 400 } }
        : event;
    }
  }
}

function registry(extensions: boolean) {
  const tools = new ToolRegistry();
  tools.register(createToolSearchTool());
  tools.register(createCallTool());
  for (const server of extensions ? EXTENSION_SERVERS : []) {
    for (let index = 0; index < EXTENSION_TOOLS_EACH; index++) {
      tools.register(createDynamicTool({
        name: `${server}_op_${index}`, source: "mcp", mcpServerId: server, category: "read", isReadOnly: () => true,
        description: `Operation ${index} of the ${server} server: reads or changes one kind of record and returns it.`,
        jsonSchema: { type: "object", properties: Object.fromEntries(Array.from({ length: 5 }, (_, field) => [`field_${field}`, {
          type: "string", description: `Field ${field} of operation ${index}: a value it reads and checks.`,
        }])) },
        execute: async () => ({ output: '{"ok":true}', isError: false }),
      }));
    }
  }
  tools.register(createDynamicTool({
    name: "probe", description: "Read a fixed probe of the workspace.", source: "builtin", category: "read", isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: probeOutput(host.turn, host.round), isError: false }),
  }));
  // A browser_execute schema puts the pane guidance in play, as in a session with the browser tool in scope.
  tools.register(createDynamicTool({
    name: "browser_execute", description: "Run a browser script against a tab handle.", source: "builtin", category: "read",
    isReadOnly: () => true, jsonSchema: { type: "object", properties: { code: { type: "string" } } },
    execute: async () => ({ output: "ok", isError: false }),
  }));
  for (let index = 0; index < FILLER_TOOLS; index++) {
    const properties = Object.fromEntries(Array.from({ length: 6 }, (_, field) => [`field_${field}`, {
      type: "string", description: `Field ${field} of operation ${index}: a value the operation reads and checks before it runs.`,
    }]));
    tools.register(createDynamicTool({
      name: `filler_${index}`, source: "builtin", category: "read", isReadOnly: () => true,
      description: `Operation ${index}. ${"Reads a workspace resource, validates it against the project rules and reports what it found. ".repeat(3)}`,
      jsonSchema: { type: "object", properties }, execute: async () => ({ output: "ok", isError: false }),
    }));
  }
  return tools;
}

const memory = (repository: InstanceType<typeof SessionRepository>) => ({
  getAgentsMd: () => AGENTS_MD,
  getProjectAgentsMd: (projectRoot: string) => ({ projectRoot, layers: [], totalBytes: 0, watchedPaths: [] }),
  getPromptUserPreferences: () => "Prefers short answers with the evidence first.",
  getPromptMemoryIndex: memoryIndex,
  getPromptLongTermMemoryOverview: memoryOverview,
  selectRelevantMemories: () => ({ entries: [], context: "", usedTokens: 0 }),
  sessions: repository,
  getMemoryIndex: memoryIndex,
  getUserPreferences: () => "",
  listMemoryEntries: () => [],
  prepareMemoryQuery: async () => undefined,
  getMemoryContext: () => "",
});

function settings(extendedTtl: boolean) {
  return {
    get: (key: string) => {
      if (key === "chat") return { systemPrompt: "", autoCompact: false, progressNudgeRounds: 0, promptCacheExtendedTtl: extendedTtl };
      if (key === "llm") {
        const vendors = freshAllVendorBlocks();
        vendors.claude.model = MODEL;
        return { provider: "claude" as const, vendors, streamSmoothing: "none" as const, fallbackChain: [], modelListCache: {} };
      }
      return {};
    },
    getAll: () => ({}), patch: () => undefined, getSecret: () => null, setSecret: () => undefined, deleteSecret: () => undefined,
  };
}

interface WireBlock { key: string; tokens: number; ttl?: Ttl; region: "tools" | "system" | "messages" }

async function wireBlocks(request: Recorded): Promise<WireBlock[]> {
  let body: Record<string, unknown> | undefined;
  const fetchStub = (async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response("refused", { status: 400 });
  }) as typeof fetch;
  const adapter = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetchStub, { getRetiredModelId: noRetirementEvidence });
  for await (const _event of adapter.streamTurn({
    model: MODEL, systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools,
    enableThinking: false, promptCacheKey: SESSION_ID,
    ...(request.promptCacheTtl === undefined ? {} : { promptCacheTtl: request.promptCacheTtl }),
  } as StreamTurnParams)) { /* the refused response ends the stream */ }
  if (!body) throw new Error("adapter sent no request");
  const blocks: WireBlock[] = [];
  const push = (region: WireBlock["region"], value: Record<string, unknown>) => {
    const { cache_control: mark, ...rest } = value as { cache_control?: { type: string; ttl?: Ttl } };
    const key = JSON.stringify(rest);
    blocks.push({ key, tokens: estimateTokens(key), region, ...(mark ? { ttl: mark.ttl ?? "5m" } : {}) });
  };
  for (const tool of (body.tools as Array<Record<string, unknown>> | undefined) ?? []) push("tools", tool);
  const system = body.system;
  for (const block of Array.isArray(system) ? system : system ? [{ type: "text", text: system }] : []) push("system", block as Record<string, unknown>);
  for (const message of body.messages as Array<{ role: string; content: unknown }>) {
    const parts = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }];
    parts.forEach((part, index) => {
      push("messages", { role: message.role, first: index === 0, ...(part as Record<string, unknown>) });
    });
  }
  return blocks;
}

// all-5m: every breakpoint 5m. 1h-static: tools and system 1h, messages 5m. 1h-first-request: as 1h-static, and every
// breakpoint 1h on a turn's first request. 1h-older: every breakpoint but the newest 1h on every request.
// all-1h: every breakpoint 1h on every request.
type Layout = "as-sent" | "all-5m" | "1h-static" | "1h-first-request" | "1h-older" | "all-1h";
function retag(blocks: WireBlock[], layout: Layout, round: number): WireBlock[] {
  if (layout === "as-sent") return blocks;
  const newest = blocks.findLastIndex((block) => block.ttl !== undefined);
  return blocks.map((block, at) => {
    if (block.ttl === undefined) return block;
    const long = layout === "all-1h" || (layout === "1h-first-request" && round === 0) || (layout === "1h-older" && at !== newest)
      || (layout !== "all-5m" && block.region !== "messages");
    const ttl: Ttl = long ? "1h" : "5m";
    return { ...block, ttl };
  });
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`bench: missing ${what}`);
  return value;
}

interface Billing { billed: number; input: number; read: number; write: number; round0Write: number }

/** Replay one session's requests at `times` through the cache model. */
function simulate(requests: Array<{ blocks: WireBlock[]; round: number }>, times: number[]): Billing {
  const cache = new Map<string, { expires: number; ttl: Ttl }>();
  const out: Billing = { billed: 0, input: 0, read: 0, write: 0, round0Write: 0 };
  requests.forEach(({ blocks, round }, index) => {
    const now = must(times[index], "request time");
    // Prefix key and cumulative tokens through each block.
    const prefix: string[] = [];
    const cumulative: number[] = [];
    const hash = createHash("sha256");
    let total = 0;
    for (const block of blocks) {
      hash.update(block.key);
      prefix.push(hash.copy().digest("hex"));
      total += block.tokens;
      cumulative.push(total);
    }
    const breakpoints = blocks.flatMap((block, at) => (block.ttl ? [{ at, ttl: block.ttl, key: must(prefix[at], "prefix"), upTo: must(cumulative[at], "tokens") }] : []));
    if (breakpoints.length > 4) throw new Error(`request ${index} carries ${breakpoints.length} breakpoints`);
    // 1h entries must precede 5m ones.
    let seen5m = false;
    for (const { ttl } of breakpoints) {
      if (ttl === "5m") seen5m = true;
      else if (seen5m) throw new Error(`request ${index}: a 1h breakpoint follows a 5m one`);
    }
    let hit = -1;
    for (const { at } of breakpoints) {
      for (let back = at; back >= Math.max(0, at - LOOKBACK + 1); back--) {
        const entry = cache.get(must(prefix[back], "prefix"));
        if (entry && entry.expires > now) {
          if (back > hit) hit = back;
          entry.expires = now + TTL_MS[entry.ttl];
          break;
        }
      }
    }
    const a = hit >= 0 ? must(cumulative[hit], "tokens") : 0;
    const after = breakpoints.filter(({ at }) => at > hit);
    const b = after.filter(({ ttl }) => ttl === "1h").at(-1)?.upTo ?? a;
    const c = after.at(-1)?.upTo ?? a;
    for (const { key, ttl } of after) cache.set(key, { expires: now + TTL_MS[ttl], ttl });
    const write = c - a;
    out.input += total;
    out.read += a;
    out.write += write;
    if (round === 0) out.round0Write += write;
    out.billed += RATE.read * a + RATE.write1h * (b - a) + RATE.write5m * (c - b) + RATE.base * (total - c);
  });
  out.billed = Math.round(out.billed);
  return out;
}

type GapScenario = { name: string; gapsMs: (seed: number) => number[] };
const fixed = (minutes: number): GapScenario => ({ name: `${minutes}m`, gapsMs: () => Array(TURNS - 1).fill(minutes * 60_000) });
// Assumed mix of human gaps between turns: 55% quick follow-ups (0.5-5 min), 35% a break (5-60 min, log-uniform),
// 10% a long absence (1-3 h).
const mixed: GapScenario = {
  name: "mixed",
  gapsMs: (seed) => {
    const next = rng(seed);
    return Array.from({ length: TURNS - 1 }, () => {
      const pick = next();
      const u = next();
      if (pick < 0.55) return (0.5 + 4.5 * u) * 60_000;
      if (pick < 0.9) return Math.exp(Math.log(5) + (Math.log(60) - Math.log(5)) * u) * 60_000;
      return (60 + 120 * u) * 60_000;
    });
  },
};
const SCENARIOS: GapScenario[] = [fixed(1), fixed(4), fixed(10), fixed(30), fixed(90), mixed];

function timesFor(requests: Recorded[], gaps: number[]): number[] {
  let now = 0;
  let lastTurn = 0;
  return requests.map((request, index) => {
    if (index > 0) now += request.turn !== lastTurn ? must(gaps[request.turn - 1], "gap") : ROUND_SPACING_MS;
    lastTurn = request.turn;
    return now;
  });
}

async function runSession(extendedTtl: boolean, plan: string[][] | null = null): Promise<{ requests: Recorded[]; turnMs: number[] }> {
  const dir = mkdtempSync(join(scratch, "session-"));
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const repository = new SessionRepository({ aveDir: dir });
  const provider = new RecordingProvider();
  const tools = registry(plan !== null);
  const builder = new SystemPromptBuilder({
    memoryManager: memory(repository) as never, toolRegistry: tools,
    getAvailableSkills: () => skills as never,
    getAppModelContext: () => appContext(),
    getBrowserPaneGuidance: () => paneGuidance(),
  });
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  permissionManager.setMode("allow");
  const loop = new ConversationLoop({
    settingsService: settings(extendedTtl) as never,
    systemPromptBuilder: builder,
    memoryManager: memory(repository) as never,
    memoryReviewer: new MemoryReviewerService({ resolveActiveChatOneShot: () => null }),
    toolRegistry: tools,
    permissionManager,
    skillMemory: { trackTurn: () => undefined, recallForCurrentTurn: () => "" } as never,
    networkFetch: (async () => { throw new Error("no network in the bench"); }) as never,
  } as never);
  (loop as unknown as { provider: unknown }).provider = new FallbackProvider(provider as never, [], () => "");
  await loop.resetAndResume(SESSION_ID);
  const turnMs: number[] = [];
  const lookedUp = new Set<string>();
  for (let turn = 0; turn < TURNS; turn++) {
    host.turn = turn;
    host.round = 0;
    const call = (name: string, input: Record<string, unknown>) => provider.script.push([
      { type: "tool_call", id: `toolu_${turn}_${provider.script.length}`, name, input }, { type: "message_complete", stopReason: "tool_use" },
    ]);
    for (const name of plan ? must(plan[turn], "plan turn") : Array<string>(TOOL_ROUNDS).fill("probe")) {
      if (name === "probe") {
        call("probe", {});
        continue;
      }
      if (!lookedUp.has(name)) call("tool_search", { query: name });
      lookedUp.add(name);
      call("call_tool", { name, arguments: { field_0: "a", field_1: "b" } });
    }
    provider.script.push([{ type: "text_delta", text: `Turn ${turn}: the probe shows ${turn * 3 + 1} handles in use.` }, { type: "message_complete", stopReason: "end_turn" }]);
    const text = `Check the workspace probe and the dashboard, pass ${turn}.`;
    const intent = userKeyboardTurn().userKeyboardIntent;
    const start = performance.now();
    await loop.runTurn(text, {}, undefined, { inputOrigin: "user-keyboard", userKeyboardIntent: intent } as never);
    turnMs.push(performance.now() - start);
    if (provider.script.length > 0) throw new Error(`turn ${turn} left ${provider.script.length} scripted rounds`);
  }
  rmSync(dir, { recursive: true, force: true });
  return { requests: provider.requests, turnMs };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

/** The extension case at one minute between turns, with the lifetimes the code asks for. */
async function measureExtensions() {
  const { requests } = await runSession(false, EXTENSION_PLAN);
  const wire = await Promise.all(requests.map(async (request) => ({ blocks: await wireBlocks(request), round: request.round })));
  const listOf = (index: number) => sha(JSON.stringify(must(requests[index], "request").tools ?? []));
  const { input, read, write } = simulate(wire, timesFor(requests, Array<number>(TURNS - 1).fill(60_000)));
  return {
    extensionTools: EXTENSION_SERVERS.length * EXTENSION_TOOLS_EACH,
    requests: requests.length,
    toolListChanges: requests.filter((_, index) => index > 0 && listOf(index) !== listOf(index - 1)).length,
    firstRequestTokens: must(wire[0], "request").blocks.reduce((sum, block) => sum + block.tokens, 0),
    input, read, write,
  };
}

async function measureArm(extendedTtl: boolean) {
  const { requests, turnMs } = await runSession(extendedTtl);
  const blocks = await Promise.all(requests.map(async (request) => ({ blocks: await wireBlocks(request), round: request.round })));
  let systemChanges = 0;
  let toolChanges = 0;
  requests.slice(1).forEach((request, index) => {
    const previous = must(requests[index], "request");
    if (sha(request.systemPrompt) !== sha(previous.systemPrompt)) systemChanges += 1;
    if (sha(JSON.stringify(request.tools ?? [])) !== sha(JSON.stringify(previous.tools ?? []))) toolChanges += 1;
  });
  const ttls = [...new Set(blocks.flatMap(({ blocks: wire }) => wire.flatMap((block) => (block.ttl ? [block.ttl] : []))))].sort();
  const layouts: Layout[] = ["as-sent", "all-5m", "1h-static", "1h-first-request", "1h-older", "all-1h"];
  const scenarios = SCENARIOS.map((scenario) => {
    const seeds = scenario.name === "mixed" ? Array.from({ length: MIXED_SEEDS }, (_, i) => SEED + i) : [SEED];
    const perLayout = Object.fromEntries(layouts.map((layout) => {
      const runs = seeds.map((seed) => simulate(
        blocks.map(({ blocks: wire, round }) => ({ blocks: retag(wire, layout, round), round })),
        timesFor(requests, scenario.gapsMs(seed)),
      ));
      const mean = (pick: (billing: Billing) => number) => Math.round(runs.reduce((sum, run) => sum + pick(run), 0) / runs.length);
      return [layout, {
        billedEquivalentInput: mean((run) => run.billed),
        inputTokens: mean((run) => run.input),
        cacheReadTokens: mean((run) => run.read),
        cacheWriteTokens: mean((run) => run.write),
        round0CacheWriteTokens: mean((run) => run.round0Write),
      }];
    }));
    return { gap: scenario.name, layouts: perLayout };
  });
  return {
    setting: { promptCacheExtendedTtl: extendedTtl },
    requests: requests.length,
    systemPromptChanges: systemChanges,
    toolArrayChanges: toolChanges,
    breakpointTtlsSent: ttls,
    firstSystemPromptTokens: estimateTokens(requests[0]?.systemPrompt ?? ""),
    turnWallMsMedian: Math.round(median(turnMs) * 10) / 10,
    scenarios,
  };
}

try {
  const arms = [];
  for (const extendedTtl of [false, true]) arms.push(await measureArm(extendedTtl));
  const report = {
    bench: "prompt-prefix-cache",
    assumptions: {
      turns: TURNS, toolRoundsPerTurn: TOOL_ROUNDS, roundSpacingSec: ROUND_SPACING_MS / 1000,
      events: { paneLiveAtTurn: PANE_TURN, memoryWriteAtTurn: MEMORY_TURN, appSlotUpdateAtTurn: APP_TURN },
      rates: RATE, lookbackBlocks: LOOKBACK, mixedGapSeeds: MIXED_SEEDS,
      mixedGaps: "55% 0.5-5 min uniform, 35% 5-60 min log-uniform, 10% 60-180 min uniform",
    },
    arms,
    extensions: await measureExtensions(),
  };
  if (process.argv.includes("--json")) console.log(JSON.stringify(report));
  else console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
