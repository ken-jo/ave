/**
 * Suggested-reply model calls over a 20-turn chat-only session (token audit item 5).
 *
 *   bun scripts/perf/bench-suggested-replies.ts [--json]
 *
 * Drives the real `generateSuggestedReplies` through the real API adapter (`VercelUnifiedProvider`,
 * Claude slot, `claude-opus-5-5`, whose catalog entry cannot turn reasoning off) against a fake
 * Messages endpoint, so no network is used. The fake bills input as `estimateTokens` of the request
 * body's system and user text and output as `estimateTokens` of its reply; it cannot produce real
 * reasoning tokens, so reasoning is reported as the provider reports it (none) and the effort the
 * request asked for is reported from the wire instead.
 *
 * Usage comes from the per-request usage record (`AVE_TELEMETRY` file sink, `LLM_USAGE` events with
 * `functionId = ave.suggested-replies`); attempts are counted at the fetch. Three turns inject a
 * failure: a non-API throw from the fetch layer (non-transient), a 503 once (transient), a 400
 * (non-retryable API error). Where the head exports a skip rule (`suggestedReplySkipReason`), turns it
 * skips make no call, as in the chat handler; a base without it requests every turn with an answer.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VercelUnifiedProvider } from "../../src/engine/llm/vercel/adapter.js";
import { noRetirementEvidence } from "../../src/engine/llm/model-wire-gate.js";
import { configureTracing } from "../../src/engine/telemetry/tracing.js";
import { verifyModelCatalogDocument } from "../../src/core/model-catalog/document.js";
import { installModelCatalog } from "../../src/shared/model-catalog/active.js";
import { estimateTokens } from "../../src/shared/token-estimate.js";
import * as suggestedReplies from "../../src/engine/suggested-replies.js";

const json = process.argv.slice(2).includes("--json");
const MODEL = "claude-opus-5-5";

const CATALOG = join(import.meta.dirname, "..", "..", "src", "core", "model-catalog", "bundled-snapshot.json");
installModelCatalog(() => verifyModelCatalogDocument(JSON.parse(readFileSync(CATALOG, "utf-8"))));

const para = (seed: string, n: number): string => Array.from({ length: n }, (_, i) => `${seed} ${i + 1}.`).join(" ");
// 20 turns: 6 short answers (acknowledgements, greetings, one-line facts) and 14 explanatory answers, en and ko.
const TURNS: { user: string; answer: string; failure?: "non-api-throw" | "transient-503" | "bad-request-400" }[] = [
  { user: "Hi", answer: "Hello! How can I help you today?" },
  { user: "How does the event loop schedule microtasks?", answer: para("Microtasks run after each macrotask and before rendering; promise callbacks queue there", 6) },
  { user: "Rename the variable to totalCount", answer: "Done." },
  { user: "가비지 컬렉션은 어떻게 동작하나요?", answer: para("세대별 수집기는 젊은 객체를 자주, 오래된 객체를 드물게 검사합니다", 8) },
  { user: "Compare REST and GraphQL for a mobile client", answer: para("GraphQL lets the client choose fields, which trims payloads on slow links; REST caches better at the edge", 7) },
  { user: "Thanks", answer: "You're welcome!" },
  { user: "Explain how TLS session resumption works", answer: para("Resumption reuses keying material from an earlier handshake through tickets or PSK identities", 6), failure: "non-api-throw" },
  { user: "네", answer: "네, 알겠습니다." },
  { user: "What are the trade-offs of SQLite WAL mode?", answer: para("WAL lets readers proceed during a write and makes commits cheaper, at the cost of a checkpoint step", 6) },
  { user: "Summarize the plan for the migration", answer: para("Phase one copies data in the background, phase two dual-writes, phase three flips reads", 9) },
  { user: "What is 6 times 7?", answer: "6 × 7 = 42." },
  { user: "Why is my build slow on CI?", answer: para("Cold caches, serial test shards and a large dependency install dominate; restore the cache first", 7), failure: "transient-503" },
  { user: "도커 레이어 캐시를 설명해 주세요", answer: para("각 명령은 레이어를 만들고, 앞선 레이어가 같으면 캐시를 재사용합니다", 7) },
  { user: "Is the fix merged?", answer: "Yes, it was merged this morning." },
  { user: "How should I structure error handling in this service?", answer: para("Fail clearly at internal boundaries and translate only at the edge where the caller can act", 8) },
  { user: "Give me a regex for ISO dates", answer: para("Use an anchored pattern for year, month and day, then validate the calendar separately", 5), failure: "bad-request-400" },
  { user: "What does idempotent mean for HTTP methods?", answer: para("An idempotent method leaves the server in the same state however many times it repeats", 5) },
  { user: "타입스크립트 제네릭 제약은 언제 쓰나요?", answer: para("호출부가 넘기는 타입이 특정 속성을 갖는다고 보장해야 할 때 extends 로 제약합니다", 6) },
  { user: "How do I profile memory in Node?", answer: para("Take heap snapshots before and after the suspected leak and compare retained sizes", 6) },
  { user: "Explain backpressure in streams", answer: para("A slow consumer signals the producer to pause so buffers stay bounded", 6) },
];

interface CallRecord { turn: number; status: number; effort: string | undefined }
const calls: CallRecord[] = [];
let currentTurn = 0;
const transientSent = new Set<number>();

const respond: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body)) as {
    system?: { text: string }[] | string;
    messages: { content: { type: string; text?: string }[] | string }[];
    output_config?: { effort?: string };
  };
  const turn = TURNS[currentTurn];
  const effort = body.output_config?.effort;
  if (turn.failure === "non-api-throw") {
    calls.push({ turn: currentTurn, status: 0, effort });
    throw new Error("egress policy refused the request");
  }
  if (turn.failure === "transient-503" && !transientSent.has(currentTurn)) {
    transientSent.add(currentTurn);
    calls.push({ turn: currentTurn, status: 503, effort });
    return Response.json({ type: "error", error: { type: "overloaded_error", message: "overloaded" } }, { status: 503 });
  }
  if (turn.failure === "bad-request-400") {
    calls.push({ turn: currentTurn, status: 400, effort });
    return Response.json({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }, { status: 400 });
  }
  calls.push({ turn: currentTurn, status: 200, effort });
  const system = typeof body.system === "string" ? body.system : (body.system ?? []).map((part) => part.text).join("");
  const user = body.messages.map((message) => typeof message.content === "string"
    ? message.content : message.content.map((part) => part.text ?? "").join("")).join("");
  const reply = JSON.stringify({ suggestions: ["Show an example", "What are the limits?"] });
  return Response.json({
    id: "msg_bench", type: "message", role: "assistant", model: MODEL,
    content: [{ type: "text", text: reply }],
    stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: estimateTokens(system) + estimateTokens(user), output_tokens: estimateTokens(reply) },
  });
};

/** Every `ave.step` event attribute map with an `LLM_USAGE` record, wherever the exporter nests it. */
function usageEvents(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const item of node) usageEvents(item, out);
  } else if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (typeof record["ave.step.functionId"] === "string") out.push(record);
    else for (const value of Object.values(record)) usageEvents(value, out);
  }
  return out;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ave-bench-suggest-"));
  const spans = join(dir, "spans.jsonl");
  const tracing = await configureTracing({ kind: "file", path: spans }, "bench");
  const provider = new VercelUnifiedProvider("claude", "bench-key", undefined, respond, { getRetiredModelId: noRetirementEvidence });
  const skip = (suggestedReplies as Record<string, unknown>).suggestedReplySkipReason as
    ((input: { answer: string; endedOnToolError: boolean }) => string | undefined) | undefined;
  const perTurn: { turn: number; skipped: string | undefined; attempts: number; published: number; usageRecords: number }[] = [];
  const usageByTurn: { input: number; output: number; reasoning: number }[] = [];
  try {
    for (let turn = 0; turn < TURNS.length; turn += 1) {
      currentTurn = turn;
      const { user, answer } = TURNS[turn];
      const before = calls.length;
      await tracing.forceFlush();
      const recordsBefore = existingEvents(spans).length;
      const skipped = skip?.({ answer, endedOnToolError: false });
      let published = 0;
      if (skipped === undefined) {
        const result = await suggestedReplies.generateSuggestedReplies(
          { provider, model: MODEL }, [], user, answer, new AbortController().signal, () => true,
        );
        published = result.length;
      }
      await tracing.forceFlush();
      const records = existingEvents(spans).slice(recordsBefore)
        .filter((event) => event["ave.step.functionId"] === "ave.suggested-replies");
      usageByTurn.push({
        input: records.reduce((sum, event) => sum + Number(event["ave.step.inputTokens"] ?? 0), 0),
        output: records.reduce((sum, event) => sum + Number(event["ave.step.outputTokens"] ?? 0), 0),
        reasoning: records.reduce((sum, event) => sum + Number(event["ave.step.reasoningTokens"] ?? 0), 0),
      });
      perTurn.push({ turn: turn + 1, skipped, attempts: calls.length - before, published, usageRecords: records.length });
    }
  } finally {
    await tracing.shutdown();
  }
  const efforts = [...new Set(calls.map((call) => call.effort ?? "(none)"))];
  rmSync(dir, { recursive: true, force: true });
  const totals = {
    turns: TURNS.length,
    requested: perTurn.filter((row) => row.skipped === undefined).length,
    skipped: perTurn.filter((row) => row.skipped !== undefined).length,
    attempts: calls.length,
    attemptsOnFailureTurns: Object.fromEntries(TURNS.flatMap((turn, index) => turn.failure
      ? [[turn.failure, perTurn[index].attempts]] : [])),
    inputTokens: usageByTurn.reduce((sum, row) => sum + row.input, 0),
    outputTokens: usageByTurn.reduce((sum, row) => sum + row.output, 0),
    reasoningTokensReported: usageByTurn.reduce((sum, row) => sum + row.reasoning, 0),
    effortOnWire: efforts,
  };
  if (json) console.log(JSON.stringify({ totals, perTurn, usageByTurn }));
  else {
    console.log("turn\tskipped\tattempts\tinput\toutput\treasoning\tpublished");
    for (const [index, row] of perTurn.entries()) {
      const usage = usageByTurn[index];
      console.log(`${row.turn}\t${row.skipped ?? "-"}\t${row.attempts}\t${usage.input}\t${usage.output}\t${usage.reasoning}\t${row.published}`);
    }
    console.log(JSON.stringify(totals));
  }
}

function existingEvents(path: string): Record<string, unknown>[] {
  let text = "";
  try { text = readFileSync(path, "utf-8"); } catch { return []; }
  return text.split("\n").filter((line) => line.trim()).flatMap((line) => usageEvents(JSON.parse(line)));
}

await main();
