/**
 * Per-call-class token usage from an AVE_TELEMETRY file trace.
 *
 *   AVE_TELEMETRY=file:<trace.jsonl> <run Ave>          # record
 *   bun scripts/perf/usage-report.ts <trace.jsonl> [--json]
 *
 * Reads only the `LLM_USAGE` step records (one per provider request; see
 * src/engine/telemetry/model-call-usage.ts). The SDK's own call spans also carry usage and are
 * ignored, so nothing is counted twice. Prints, per functionId: calls, input, cacheRead,
 * cacheWrite, output, reasoning, cache-hit ratio and billed-equivalent input; and, per session
 * and functionId, how often the system-prompt and tool-list digests changed (each change
 * re-writes the provider's prompt cache from that point).
 */
import { readFileSync } from "node:fs";

/**
 * Input-price multipliers relative to fresh input. Anthropic 5-minute cache: reads 0.1x,
 * writes 1.25x (https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing).
 * Edit here, and only here, to model another price sheet.
 */
const CACHE_PRICE_MULTIPLIERS = { fresh: 1, cacheRead: 0.1, cacheWrite: 1.25 } as const;

interface FunctionUsage {
  calls: number;
  /** Provider-reported prompt input, cached parts included (AI SDK `inputTokens`). */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** cacheRead / input. */
  cacheHitRatio: number;
  /** fresh x 1 + cacheRead x 0.1 + cacheWrite x 1.25, in input-token units. */
  billedInputTokens: number;
}

interface SessionChurn {
  sessionId: string;
  functionId: string;
  calls: number;
  systemChanges: number;
  toolsChanges: number;
}

export interface UsageReport {
  byFunction: Record<string, FunctionUsage>;
  churn: SessionChurn[];
  malformedLines: number;
}

interface UsageRecord {
  timeMs: number;
  functionId: string;
  sessionId: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  systemSha256?: string;
  toolsSha256?: string;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function usageRecords(trace: string): { records: UsageRecord[]; malformedLines: number } {
  const records: UsageRecord[] = [];
  let malformedLines = 0;
  for (const raw of trace.split("\n")) {
    if (raw.trim().length === 0) continue;
    let span: { attributes?: Record<string, unknown>; events?: Array<{ timeMs?: number; attributes?: Record<string, unknown> }> };
    try {
      span = JSON.parse(raw);
    } catch {
      malformedLines++;
      continue;
    }
    for (const event of span.events ?? []) {
      const a = event.attributes ?? {};
      if (a["ave.step"] !== "LLM_USAGE") continue;
      const functionId = text(a["ave.step.functionId"]);
      if (functionId === undefined) continue;
      records.push({
        timeMs: count(event.timeMs),
        functionId,
        sessionId: text(a["ave.step.sessionId"]) ?? text(span.attributes?.["ave.session_id"]) ?? "unattributed",
        input: count(a["ave.step.inputTokens"]),
        cacheRead: count(a["ave.step.cacheReadTokens"]),
        cacheWrite: count(a["ave.step.cacheWriteTokens"]),
        output: count(a["ave.step.outputTokens"]),
        reasoning: count(a["ave.step.reasoningTokens"]),
        systemSha256: text(a["ave.step.systemSha256"]),
        toolsSha256: text(a["ave.step.toolsSha256"]),
      });
    }
  }
  records.sort((a, b) => a.timeMs - b.timeMs);
  return { records, malformedLines };
}

export function summarizeUsageTrace(trace: string): UsageReport {
  const { records, malformedLines } = usageRecords(trace);
  const byFunction: Record<string, FunctionUsage> = {};
  const churn = new Map<string, SessionChurn & { lastSystem?: string; lastTools?: string }>();
  for (const r of records) {
    const f = byFunction[r.functionId] ?? {
      calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      cacheHitRatio: 0, billedInputTokens: 0,
    };
    byFunction[r.functionId] = f;
    f.calls++;
    f.inputTokens += r.input;
    f.cacheReadTokens += r.cacheRead;
    f.cacheWriteTokens += r.cacheWrite;
    f.outputTokens += r.output;
    f.reasoningTokens += r.reasoning;
    const fresh = Math.max(0, r.input - r.cacheRead - r.cacheWrite);
    f.billedInputTokens += fresh * CACHE_PRICE_MULTIPLIERS.fresh
      + r.cacheRead * CACHE_PRICE_MULTIPLIERS.cacheRead
      + r.cacheWrite * CACHE_PRICE_MULTIPLIERS.cacheWrite;

    // Per (session, class): an interleaved reviewer call must not read as chat-prompt churn.
    const key = `${r.sessionId}\u0000${r.functionId}`;
    const c = churn.get(key) ?? { sessionId: r.sessionId, functionId: r.functionId, calls: 0, systemChanges: 0, toolsChanges: 0 };
    if (c.calls > 0 && r.systemSha256 !== c.lastSystem) c.systemChanges++;
    if (c.calls > 0 && r.toolsSha256 !== c.lastTools) c.toolsChanges++;
    c.calls++;
    c.lastSystem = r.systemSha256;
    c.lastTools = r.toolsSha256;
    churn.set(key, c);
  }
  for (const f of Object.values(byFunction)) {
    f.cacheHitRatio = f.inputTokens > 0 ? f.cacheReadTokens / f.inputTokens : 0;
    f.billedInputTokens = Math.round(f.billedInputTokens * 1000) / 1000;
  }
  return {
    byFunction,
    churn: [...churn.values()]
      .map(({ sessionId, functionId, calls, systemChanges, toolsChanges }) => ({ sessionId, functionId, calls, systemChanges, toolsChanges }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.functionId.localeCompare(b.functionId)),
    malformedLines,
  };
}

function table(header: string[], rows: Array<Array<string | number>>): string {
  const cells = [header, ...rows.map((row) => row.map(String))];
  const widths = header.map((_, i) => Math.max(...cells.map((row) => (row[i] ?? "").length)));
  return cells.map((row) => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd()).join("\n");
}

export function formatUsageReport(report: UsageReport): string {
  const functions = Object.entries(report.byFunction).sort(([a], [b]) => a.localeCompare(b));
  const usage = table(
    ["functionId", "calls", "input", "cacheRead", "cacheWrite", "output", "reasoning", "cacheHit", "billedInput"],
    functions.map(([id, f]) => [
      id, f.calls, f.inputTokens, f.cacheReadTokens, f.cacheWriteTokens, f.outputTokens, f.reasoningTokens,
      `${(f.cacheHitRatio * 100).toFixed(1)}%`, Math.round(f.billedInputTokens),
    ]),
  );
  const churn = table(
    ["session", "functionId", "calls", "systemChanges", "toolsChanges"],
    report.churn.map((c) => [c.sessionId, c.functionId, c.calls, c.systemChanges, c.toolsChanges]),
  );
  const multipliers = `billedInput = fresh x ${CACHE_PRICE_MULTIPLIERS.fresh} + cacheRead x ${CACHE_PRICE_MULTIPLIERS.cacheRead} + cacheWrite x ${CACHE_PRICE_MULTIPLIERS.cacheWrite}`;
  const malformed = report.malformedLines > 0 ? `\n\n${report.malformedLines} malformed line(s) skipped` : "";
  return `${usage}\n\n${multipliers}\n\n${churn}${malformed}`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find((arg) => !arg.startsWith("--"));
  if (file === undefined) {
    console.error("usage: bun scripts/perf/usage-report.ts <trace.jsonl> [--json]");
    process.exit(2);
  }
  const report = summarizeUsageTrace(readFileSync(file, "utf8"));
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatUsageReport(report));
}
