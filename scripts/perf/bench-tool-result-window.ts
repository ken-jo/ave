/**
 * Rounds and bytes for read_file to read a whole file, plus wall time.
 * Run: bun scripts/perf/bench-tool-result-window.ts [--json]
 * Works unchanged on the base and the head: it drives ReadFileTool through its public execute() and follows the
 * continuation offset the result names, the same way a model pages through a large file.
 * The base has one fixed cap and ignores the per-model cap field; the head derives the cap from each window.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ReadFileTool } from "../../src/tools/file-tools.js";
import * as trim from "../../src/shared/tool-result-trim.js";
import { getPreflightThreshold, getUsableContext } from "../../src/shared/context-budget.js";
import { estimateTokens } from "../../src/shared/token-estimate.js";

const SIZES = [500, 1_500, 5_000] as const;
// A 200K window (Claude-sized), the 128K fallback for unknown models, and a small 32K local model.
const WINDOWS = [200_000, 128_000, 32_000] as const;
const WARMUP = 1;
const ITERATIONS = 7;
const SEED = 20261221;

// Deterministic source-like lines (mulberry32), 36-56 characters each.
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

function sourceLines(count: number): string[] {
  const next = rng(SEED + count);
  const words = ["value", "result", "handle", "config", "offset", "window", "buffer", "status"];
  return Array.from({ length: count }, (_, index) => {
    const name = words[Math.floor(next() * words.length)];
    const pad = " ".repeat(2 * Math.floor(next() * 4));
    const tail = "x".repeat(Math.floor(next() * 14));
    return `${pad}const ${name}${index} = compute(${name}, ${index}); // ${tail}`;
  });
}

interface Sample { rounds: number; bytes: number; ms: number; overCap: number }

// The cap a model round on this window passes to the tool; the base has no such function and one fixed cap.
function capFor(window: number): number {
  const budget = { usableContext: getUsableContext(window), preflight: getPreflightThreshold(window) };
  return typeof trim.toolResultTokenCap === "function" ? trim.toolResultTokenCap(budget) : trim.MAX_TOOL_RESULT_TOKENS;
}

async function readWhole(dir: string, file: string, totalLines: number, cap: number): Promise<Sample> {
  const ctx = { cwd: dir, extraAllowedDirectories: [] as string[], metadata: { sessionId: `bench-${file}` }, toolResultTokenCap: cap };
  let offset = 0;
  let rounds = 0;
  let bytes = 0;
  let overCap = 0;
  const start = performance.now();
  while (offset < totalLines) {
    const result = await new ReadFileTool().execute({ path: file, offset }, ctx);
    if (result.isError) throw new Error(`read_file failed: ${result.output}`);
    const shown = Number(result.metadata?.lineCount);
    if (!Number.isSafeInteger(shown) || shown <= 0) throw new Error(`read_file made no progress at offset ${offset}`);
    rounds += 1;
    bytes += Buffer.byteLength(result.output, "utf8");
    // A result the history cap would mark is sent as a stub, which would cost a recovery round.
    if (trim.trimOversizedToolResult(result.output, cap).truncated !== undefined) overCap += 1;
    offset += shown;
  }
  return { rounds, bytes, ms: performance.now() - start, overCap };
}

// A fixed read-heavy session: the model reads SESSION_FILES distinct 1,500-line files whole, one read per round, and
// every request carries the system prompt plus every result so far. Counts the requests until the history first
// reaches the compaction threshold, and the input tokens sent over those requests (what a provider bills or caches).
const SESSION_FILES = 8;
const SESSION_SYSTEM_TOKENS = 8_000;

async function readHeavySession(dir: string, window: number) {
  const cap = capFor(window);
  const preflight = getPreflightThreshold(window);
  let history = SESSION_SYSTEM_TOKENS;
  let requests = 0;
  let resentInputTokens = 0;
  let firstCompactionRequest: number | null = null;
  const send = () => {
    requests += 1;
    if (firstCompactionRequest === null && history >= preflight) firstCompactionRequest = requests;
    if (firstCompactionRequest === null) resentInputTokens += history;
  };
  for (let f = 0; f < SESSION_FILES; f += 1) {
    const file = `session-${f}.ts`;
    const lines = sourceLines(1_500 + f);
    writeFileSync(join(dir, file), `${lines.join("\n")}\n`);
    const ctx = { cwd: dir, extraAllowedDirectories: [] as string[], metadata: { sessionId: `bench-session-${window}` }, toolResultTokenCap: cap };
    let offset = 0;
    while (offset < lines.length) {
      send();
      const result = await new ReadFileTool().execute({ path: file, offset }, ctx);
      if (result.isError) throw new Error(`read_file failed: ${result.output}`);
      history += estimateTokens(result.output);
      offset += Number(result.metadata?.lineCount);
    }
  }
  send();
  return { window, capTokens: cap, requests, firstCompactionRequest, resentInputTokens };
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

const dir = mkdtempSync(join(tmpdir(), "ave-bench-result-window-"));
try {
  const rows = [];
  for (const window of WINDOWS) {
    const cap = capFor(window);
    for (const size of SIZES) {
      const file = `source-${size}.ts`;
      writeFileSync(join(dir, file), `${sourceLines(size).join("\n")}\n`);
      for (let i = 0; i < WARMUP; i += 1) await readWhole(dir, file, size, cap);
      const samples: Sample[] = [];
      for (let i = 0; i < ITERATIONS; i += 1) samples.push(await readWhole(dir, file, size, cap));
      const ms = samples.map((s) => s.ms);
      const first = samples[0];
      if (samples.some((s) => s.rounds !== first.rounds || s.bytes !== first.bytes)) throw new Error("Nondeterministic rounds or bytes");
      rows.push({
        window,
        capTokens: cap,
        lines: size,
        rounds: first.rounds,
        resultBytes: first.bytes,
        overCapResults: first.overCap,
        wallMsMedian: Number(quantile(ms, 0.5).toFixed(2)),
        wallMsP90: Number(quantile(ms, 0.9).toFixed(2)),
      });
    }
  }
  const sessions = [];
  for (const window of WINDOWS) sessions.push(await readHeavySession(dir, window));
  const report = { bench: "tool-result-window", seed: SEED, warmup: WARMUP, iterations: ITERATIONS, rows, sessions };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const row of rows) {
      console.log(`window ${row.window} cap ${row.capTokens}: ${row.lines} lines: ${row.rounds} rounds, ${row.resultBytes} bytes, over-cap ${row.overCapResults}, ` +
        `wall median ${row.wallMsMedian} ms (p90 ${row.wallMsP90} ms)`);
    }
    for (const session of sessions) {
      console.log(`session window ${session.window}: ${session.requests} requests to read ${SESSION_FILES} files; ` +
        `compaction before request ${session.firstCompactionRequest ?? "none"}; ` +
        `${session.resentInputTokens} input tokens sent before it`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
