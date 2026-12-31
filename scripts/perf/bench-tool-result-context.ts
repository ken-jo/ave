/**
 * Context tokens after a scripted 30-turn session of file reads, and what those requests cost once a provider prefix
 * cache serves the part each request repeats from the previous one.
 * Run: bun scripts/perf/bench-tool-result-context.ts [--json]
 *
 * Works unchanged on the base and the head. Each turn appends the user row to a real ConversationHistory, runs the turn
 * boundary pass the head adds (`clearAgedToolResults`, absent on the base, so feature-detected; mode "dedupe" leaves it
 * off), records a request, runs ReadFileTool through its public execute() for two files (with the tool-result chunk
 * reader the loop passes, backed by the same history), records a second request, and appends the answer.
 *
 * Shapes: "rereads" picks two of four files by a fixed seed and edits one every seventh turn, so a later read must
 * return the new text; "distinct-idle" reads two new files every turn (nothing for the read dedupe to point at), and the
 * user is idle past the cache lifetime before every sixth turn.
 *
 * Pricing (Anthropic, base input = 1): a request's repeated prefix is a cache read at 0.1, the rest a 5-minute cache
 * write at 1.25; after an idle gap the whole request is a write. Compaction is modeled so a run stays in a state the
 * app can reach: at a turn start at or past the preflight threshold, the history becomes a 1,500-token summary plus the
 * last three turns (a full cache break). The summary call is billed as uncached input: the template plus a digest of
 * the dropped rows clipped as the summarizer's renderer clips them (800 characters per user or assistant row, 400 per
 * tool result).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ReadFileTool } from "../../src/tools/file-tools.js";
import { ConversationHistory } from "../../src/engine/conversation-history.js";
import * as autoCompact from "../../src/engine/auto-compact.js";
import { prepareMarkedToolResultsForWire } from "../../src/engine/wire-serialize.js";
import { TOOL_RESULT_CHUNK_READER_METADATA_KEY } from "../../src/tools/tool-result-chunk.js";
import { getPreflightThreshold } from "../../src/shared/context-budget.js";
import { SUMMARY_RULES_AFTER, SUMMARY_TEMPLATE_PROMPT_V1 } from "../../src/engine/structured-compact.js";
import { estimateTokens } from "../../src/shared/token-estimate.js";
import { disposeSessionFileReads } from "../../src/tools/file-read-state.js";
import type { GenericMessage } from "../../src/engine/llm/types.js";

const TURNS = 30;
const FILES = 4;
const LINES = 140;
const READS_PER_TURN = 2;
const EDIT_EVERY = 7;
const WARMUP = 1;
const ITERATIONS = 7;
const SEED = 20261221;
// A 200K window (Claude-sized) and a 64K local model; the pass runs against the route's preflight threshold.
const WINDOWS = [200_000, 64_000] as const;
const SHAPES = ["rereads", "distinct-idle"] as const;
const MODES = ["dedupe", "dedupe+clear"] as const;
const IDLE_EVERY = 6;
const KEEP_TURNS_AFTER_COMPACTION = 3;
const SUMMARY = `Summary of the earlier conversation: ${"the modules were read and checked; nothing unexpected. ".repeat(110)}`;
type Shape = (typeof SHAPES)[number];
type Mode = (typeof MODES)[number];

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

function fileText(file: number, revision: number): string {
  const next = rng(SEED + file * 101 + revision);
  const words = ["value", "result", "handle", "config", "offset", "window", "buffer", "status"];
  return Array.from({ length: LINES }, (_, index) => {
    const name = words[Math.floor(next() * words.length)];
    return `export const ${name}${index} = compute("${name}", ${index}, ${revision}); // ${"x".repeat(Math.floor(next() * 20))}\n`;
  }).join("");
}

type Clear = (history: ConversationHistory, input: { requestTokens: number; preflight: number; armedAbove: number; cacheLapsed: boolean }) =>
  { cleared: number; freedTokens: number; armedAbove: number };
const clearAgedToolResults = (autoCompact as unknown as { clearAgedToolResults?: Clear }).clearAgedToolResults;

interface Sample {
  ms: number; finalContextTokens: number; totalInputTokens: number; billedEquivalentInputTokens: number;
  cacheBreaks: number; clearPasses: number; stubbedReads: number; compactions: number; preflightReachedAtTurn: number | null;
  passes: Array<{ turn: number; requestTokens: number; cleared: number; freedTokens: number }>;
}

function wireRows(messages: GenericMessage[]): string[] {
  return prepareMarkedToolResultsForWire(messages).map((row) => {
    const { meta: _meta, ...rest } = row as GenericMessage & { meta?: unknown };
    return JSON.stringify(rest);
  });
}

function compacted(history: ConversationHistory): { history: ConversationHistory; summaryInputTokens: number } {
  const rows = history.getMessages();
  const userStarts = rows.flatMap((row, index) => (row.role === "user" ? [index] : []));
  const keepFrom = userStarts[Math.max(0, userStarts.length - 1 - KEEP_TURNS_AFTER_COMPACTION)] ?? 0;
  const digest = rows.slice(0, keepFrom).map((row) => {
    if (row.role === "tool_result") return `[tool_result ${row.toolName ?? "?"}] ${row.content.slice(0, 400)}`;
    return `[${row.role}] ${(typeof row.content === "string" ? row.content : JSON.stringify(row.content)).slice(0, 800)}`;
  }).join("\n");
  const next = new ConversationHistory();
  next.restore([{ role: "user", content: SUMMARY }, ...rows.slice(keepFrom)]);
  return { history: next, summaryInputTokens: estimateTokens(SUMMARY_TEMPLATE_PROMPT_V1) + estimateTokens(SUMMARY_RULES_AFTER) + estimateTokens(digest) };
}

async function runOnce(dir: string, shape: Shape, mode: Mode, window: number, iteration: number): Promise<Sample> {
  const preflight = getPreflightThreshold(window);
  const sessionId = `bench-context-${shape}-${mode}-${window}-${iteration}`;
  disposeSessionFileReads(sessionId);
  const revisions = Array.from({ length: FILES }, () => 0);
  for (let file = 0; file < FILES; file++) writeFileSync(join(dir, `module-${file}.ts`), fileText(file, 0));
  let history = new ConversationHistory();
  const reader = (toolUseId: string) => history.getMessages()
    .find((row): row is Extract<GenericMessage, { role: "tool_result" }> => row.role === "tool_result" && row.toolUseId === toolUseId) ?? null;
  const pick = rng(SEED + 7);
  let previous: string[] = [];
  let totalInputTokens = 0;
  let billed = 0;
  let cacheBreaks = 0;
  let clearPasses = 0;
  let stubbedReads = 0;
  let compactions = 0;
  let idle = false;
  let armedAbove = 0;
  let preflightReachedAtTurn: number | null = null;
  const passes: Sample["passes"] = [];
  const request = () => {
    const messages = history.getMessages();
    const rows = wireRows(messages);
    let shared = 0;
    while (shared < previous.length && shared < rows.length && previous[shared] === rows[shared]) shared++;
    if (previous.length > 0 && shared < previous.length) cacheBreaks++;
    if (idle) shared = 0;
    idle = false;
    const perRow = messages.map((message) => autoCompact.estimateMessageTokensForWire(message));
    const cached = perRow.slice(0, shared).reduce((a, b) => a + b, 0);
    const total = perRow.reduce((a, b) => a + b, 0);
    totalInputTokens += total;
    billed += 1.25 * (total - cached) + 0.1 * cached;
    previous = rows;
    return total;
  };
  const start = performance.now();
  for (let turn = 0; turn < TURNS; turn++) {
    idle = shape === "distinct-idle" && turn > 0 && turn % IDLE_EVERY === 0;
    if (shape === "rereads" && turn > 0 && turn % EDIT_EVERY === 0) {
      const file = turn % FILES;
      revisions[file] += 1;
      writeFileSync(join(dir, `module-${file}.ts`), fileText(file, revisions[file]));
    }
    history.append({ role: "user", content: `Pass ${turn}: check the modules again and report what changed.` });
    if (clearAgedToolResults && mode === "dedupe+clear") {
      const requestTokens = autoCompact.estimateMessagesTokens(history.getMessages());
      const pass = clearAgedToolResults(history, { requestTokens, preflight, armedAbove, cacheLapsed: idle });
      armedAbove = pass.armedAbove;
      if (pass.cleared > 0) {
        clearPasses++;
        passes.push({ turn, requestTokens, cleared: pass.cleared, freedTokens: pass.freedTokens });
      }
    }
    if (autoCompact.estimateMessagesTokens(history.getMessages()) >= preflight) {
      if (preflightReachedAtTurn === null) preflightReachedAtTurn = turn;
      compactions++;
      const compaction = compacted(history);
      history = compaction.history;
      billed += compaction.summaryInputTokens;
      armedAbove = 0;
    }
    request();
    const names = Array.from({ length: READS_PER_TURN }, (_, index) => {
      if (shape === "rereads") return `module-${Math.floor(pick() * FILES)}.ts`;
      const name = `distinct-${turn}-${index}.ts`;
      writeFileSync(join(dir, name), fileText(100 + turn * READS_PER_TURN + index, 0));
      return name;
    });
    const calls = names.map((path, index) => ({ id: `toolu_${turn}_${index}`, name: "read_file", input: { path } }));
    history.append({ role: "assistant", content: "", toolCalls: calls });
    for (const call of calls) {
      const result = await new ReadFileTool().execute(call.input, {
        cwd: dir, extraAllowedDirectories: [],
        metadata: { sessionId, toolUseId: call.id, [TOOL_RESULT_CHUNK_READER_METADATA_KEY]: reader },
      } as never);
      if (result.isError) throw new Error(`read_file failed: ${result.output}`);
      if (result.metadata?.unchangedSince !== undefined) stubbedReads++;
      history.appendToolResult({ role: "tool_result", toolUseId: call.id, toolName: "read_file", content: result.output });
    }
    request();
    history.append({ role: "assistant", content: `Pass ${turn}: read ${names.join(" and ")}; nothing unexpected.` });
  }
  const ms = performance.now() - start;
  const finalContextTokens = autoCompact.estimateMessagesTokens(history.getMessages());
  disposeSessionFileReads(sessionId);
  return {
    ms, finalContextTokens, totalInputTokens, billedEquivalentInputTokens: Math.round(billed),
    cacheBreaks, clearPasses, stubbedReads, compactions, preflightReachedAtTurn, passes,
  };
}

function stats(values: number[]): { median: number; p90: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
  return { median: Number(at(0.5).toFixed(2)), p90: Number(at(0.9).toFixed(2)) };
}

const dir = mkdtempSync(join(tmpdir(), "ave-bench-tool-context-"));
try {
  const rows = [];
  for (const shape of SHAPES) for (const mode of MODES) for (const window of WINDOWS) {
    for (let i = 0; i < WARMUP; i++) await runOnce(dir, shape, mode, window, -1 - i);
    const samples: Sample[] = [];
    for (let i = 0; i < ITERATIONS; i++) samples.push(await runOnce(dir, shape, mode, window, i));
    const [first] = samples;
    if (!first) throw new Error("no samples");
    if (samples.some((s) => s.finalContextTokens !== first.finalContextTokens || s.totalInputTokens !== first.totalInputTokens)) {
      throw new Error("nondeterministic token counts");
    }
    const { ms: _ms, ...counts } = first;
    rows.push({ shape, mode, window, preflight: getPreflightThreshold(window), wallMs: stats(samples.map((s) => s.ms)), ...counts });
  }
  const report = {
    bench: "tool-result-context", turns: TURNS, seed: SEED, warmup: WARMUP, iterations: ITERATIONS,
    clearAvailable: clearAgedToolResults !== undefined, rows,
  };
  if (process.argv.includes("--json")) console.log(JSON.stringify(report));
  else console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
