/**
 * Per-request cost of the model-call usage record (digest of system prompt + tools, one step event).
 *
 *   bun scripts/perf/bench-usage-record.ts [--json] [--telemetry=off|file] [--requests=50] [--iterations=7]
 *
 * Drives the real API adapter (`VercelUnifiedProvider.streamTurn`, Claude slot) against a canned
 * SSE response, so no network is used. The request carries a fixed synthetic system prompt and
 * tool list of the audited size (about 31 KB and 49 tools / 56 KB, fixed seed). `--telemetry=file`
 * installs the real tracer (`configureTracing`, file sink in a temp dir) exactly as
 * `AVE_TELEMETRY=file:` does; `off` installs nothing, the default. Runs unchanged on a base without
 * the usage record: there, `file` measures the SDK spans alone. Run each mode in its own process
 * (tracing is process-global) and compare base vs head per mode.
 *
 * When the head's recorder is present, it also times `recordModelCallUsage` alone (recording on).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { VercelUnifiedProvider } from "../../src/engine/llm/vercel/adapter.js";
import { noRetirementEvidence } from "../../src/engine/llm/model-wire-gate.js";
import type { ToolSchema } from "../../src/engine/llm/types.js";
import { configureTracing } from "../../src/engine/telemetry/tracing.js";
import { verifyModelCatalogDocument } from "../../src/core/model-catalog/document.js";
import { installModelCatalog } from "../../src/shared/model-catalog/active.js";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const json = args.includes("--json");
const TELEMETRY = option("telemetry", "off");
const REQUESTS = Number(option("requests", "50"));
const ITERATIONS = Number(option("iterations", "7"));
const WARMUP = 1;
const SEED = 0x5eed;
if (TELEMETRY !== "off" && TELEMETRY !== "file") throw new Error(`--telemetry must be off or file, got ${TELEMETRY}`);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const random = mulberry32(SEED);
const WORDS = ["file", "path", "read", "write", "project", "result", "tool", "model", "session", "context", "value", "search"];
const words = (n: number): string => Array.from({ length: n }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");

// About 31 KB of system prompt and 49 tools totalling about 56 KB, the audited floor request shape.
const SYSTEM_PROMPT = Array.from({ length: 60 }, (_, i) => `## Section ${i}\n${words(80)}`).join("\n\n");
const TOOLS: ToolSchema[] = Array.from({ length: 49 }, (_, i) => ({
  name: `tool_${i}`,
  description: words(105),
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(Array.from({ length: 4 }, (_, p) => [`arg_${p}`, { type: "string", description: words(12) }])),
    additionalProperties: false,
  },
}));

const SSE = [
  { type: "message_start", message: { id: "r", model: "fixture", role: "assistant",
    usage: { input_tokens: 40, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 600 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

// The adapter resolves the model against the bundled catalog, as the app process does at entry.
const CATALOG = join(import.meta.dirname, "..", "..", "src", "core", "model-catalog", "bundled-snapshot.json");
installModelCatalog(() => verifyModelCatalogDocument(JSON.parse(readFileSync(CATALOG, "utf-8"))));

const respond: typeof fetch = async () => new Response(SSE, { headers: { "content-type": "text/event-stream" } });
const provider = new VercelUnifiedProvider("claude", "bench-key", "https://provider.invalid/v1", respond, {
  getRetiredModelId: noRetirementEvidence,
});

async function oneRequest(round: number): Promise<void> {
  let completed = false;
  for await (const event of provider.streamTurn({
    model: "claude-haiku-4-5",
    systemPrompt: SYSTEM_PROMPT,
    messages: [{ role: "user", content: `Report the value ${round}.` }],
    tools: TOOLS,
    enableThinking: false,
    ...({ functionId: "ave.turn", usageContext: { sessionId: "bench", turnId: "t", round } } as object),
  })) {
    if (event.type === "error") throw new Error(`bench request failed: ${event.error}`);
    if (event.type === "message_complete") completed = true;
  }
  if (!completed) throw new Error("bench request ended without completion");
}

function stats(samples: number[]): { median: number; p90: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
  return { median: at(0.5), p90: at(0.9) };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ave-bench-usage-"));
  const tracing = TELEMETRY === "file"
    ? await configureTracing({ kind: "file", path: join(dir, "spans.jsonl") }, "bench")
    : undefined;
  try {
    const perRequestMs: number[] = [];
    for (let i = 0; i < WARMUP + ITERATIONS; i++) {
      const start = performance.now();
      for (let r = 0; r < REQUESTS; r++) await oneRequest(r);
      const elapsed = (performance.now() - start) / REQUESTS;
      if (i >= WARMUP) perRequestMs.push(elapsed);
    }
    await tracing?.forceFlush();

    // The recorder alone, where the head provides it.
    let recordOnlyUs: { median: number; p90: number } | "absent" = "absent";
    const recorder = await import("../../src/engine/telemetry/model-call-usage.js").catch(() => undefined);
    const switches = await import("../../src/engine/telemetry/tracing.js") as Record<string, unknown>;
    if (recorder && typeof switches.setModelCallUsageRecording === "function") {
      (switches.setModelCallUsageRecording as (on: boolean) => void)(true);
      const samples: number[] = [];
      const usage = { inputTokens: 20_640, outputTokens: 3, cacheReadTokens: 20_000, cacheWriteTokens: 600 };
      for (let i = 0; i < WARMUP + ITERATIONS; i++) {
        const start = performance.now();
        for (let r = 0; r < REQUESTS; r++) {
          recorder.recordModelCallUsage({
            functionId: "ave.turn", vendor: "claude", model: "claude-haiku-4-5",
            systemPrompt: SYSTEM_PROMPT, tools: TOOLS, usage, context: { sessionId: "bench", turnId: "t", round: r },
          });
        }
        if (i >= WARMUP) samples.push(((performance.now() - start) / REQUESTS) * 1000);
      }
      recordOnlyUs = stats(samples);
    }
    const request = stats(perRequestMs);
    const result = {
      telemetry: TELEMETRY,
      requests: REQUESTS,
      iterations: ITERATIONS,
      systemPromptBytes: Buffer.byteLength(SYSTEM_PROMPT),
      toolsBytes: Buffer.byteLength(JSON.stringify(TOOLS)),
      perRequestMs: request,
      recordOnlyUs,
    };
    if (json) console.log(JSON.stringify(result));
    else {
      console.log(`telemetry=${TELEMETRY} system=${result.systemPromptBytes}B tools=${result.toolsBytes}B`);
      console.log(`per request: median ${request.median.toFixed(3)} ms, p90 ${request.p90.toFixed(3)} ms`);
      if (recordOnlyUs !== "absent") console.log(`record only: median ${recordOnlyUs.median.toFixed(1)} us, p90 ${recordOnlyUs.p90.toFixed(1)} us`);
    }
  } finally {
    await tracing?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
