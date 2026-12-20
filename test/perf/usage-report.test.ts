// The offline usage report groups per-request records by call class and counts prompt and tool churn per session.
import { describe, expect, it } from "vitest";
import { formatUsageReport, summarizeUsageTrace } from "../../scripts/perf/usage-report.js";

const H = (c: string) => c.repeat(64);

function usage(attrs: Record<string, unknown>, timeMs: number) {
  return { name: "ave.step", timeMs, attributes: { "ave.step": "LLM_USAGE", ...attrs } };
}

function turnRound(sessionId: string, round: number, system: string, tools: string, timeMs: number, tokens: [number, number, number, number, number]) {
  const [input, cacheRead, cacheWrite, output, reasoning] = tokens;
  return usage({
    "ave.step.functionId": "ave.turn", "ave.step.routeVendor": "claude", "ave.step.routeModel": "claude-opus-5-5",
    "ave.step.sessionId": sessionId, "ave.step.turnId": "t1", "ave.step.round": round,
    "ave.step.inputTokens": input, "ave.step.cacheReadTokens": cacheRead, "ave.step.cacheWriteTokens": cacheWrite,
    "ave.step.outputTokens": output, "ave.step.reasoningTokens": reasoning,
    "ave.step.systemSha256": H(system), "ave.step.toolsSha256": H(tools),
  }, timeMs);
}

function line(span: Record<string, unknown>): string {
  return JSON.stringify({
    traceId: "0".repeat(32), spanId: "1".repeat(16), kind: 0, startTimeMs: 0, endTimeMs: 1, durationMs: 1,
    status: { code: 0 }, attributes: {}, events: [], ...span,
  });
}

// Chat rounds ride on the turn span; an idle reviewer call has its own standalone step span.
const FIXTURE = [
  line({
    name: "ave.turn",
    attributes: { "ave.session_id": "s-a" },
    events: [
      turnRound("s-a", 0, "a", "1", 10, [10_000, 0, 9_000, 200, 0]),
      { name: "ave.decision", timeMs: 11, attributes: { "ave.decision.kind": "x" } },
      turnRound("s-a", 1, "a", "2", 30, [11_000, 9_000, 1_500, 300, 50]),
      turnRound("s-a", 2, "b", "2", 50, [12_000, 0, 11_500, 100, 0]),
      turnRound("s-a", 3, "b", "1", 70, [12_500, 11_500, 500, 100, 0]),
    ],
  }),
  line({
    name: "ave.step",
    attributes: { "ave.session_id": "s-a" },
    events: [usage({
      "ave.step.functionId": "ave.reviewer", "ave.step.routeVendor": "claude", "ave.step.sessionId": "s-a",
      "ave.step.inputTokens": 2_000, "ave.step.cacheReadTokens": 0, "ave.step.cacheWriteTokens": 0,
      "ave.step.outputTokens": 400, "ave.step.reasoningTokens": 300,
      "ave.step.systemSha256": H("9"), "ave.step.toolsSha256": H("0"),
    }, 40)],
  }),
  // The SDK's own call span also carries usage; the report must not count it twice.
  line({ name: "ai.streamText", attributes: { "ai.telemetry.functionId": "ave.turn", "ai.usage.inputTokens": 99_999 } }),
  "",
  "not json",
].join("\n");

describe("usage report", () => {
  it("sums each call class and computes cache-hit ratio and billed-equivalent input", () => {
    const report = summarizeUsageTrace(FIXTURE);
    expect(report.malformedLines).toBe(1);
    expect(report.byFunction["ave.turn"]).toEqual({
      calls: 4,
      inputTokens: 45_500,
      cacheReadTokens: 20_500,
      cacheWriteTokens: 22_500,
      outputTokens: 700,
      reasoningTokens: 50,
      cacheHitRatio: 20_500 / 45_500,
      // fresh 2,500 + 0.1 x 20,500 + 1.25 x 22,500
      billedInputTokens: 2_500 + 2_050 + 28_125,
    });
    expect(report.byFunction["ave.reviewer"]).toMatchObject({ calls: 1, inputTokens: 2_000, reasoningTokens: 300, billedInputTokens: 2_000, cacheHitRatio: 0 });
    expect(Object.keys(report.byFunction).sort()).toEqual(["ave.reviewer", "ave.turn"]);
  });

  it("counts system and tools digest changes per session and class, ignoring interleaved classes", () => {
    const report = summarizeUsageTrace(FIXTURE);
    expect(report.churn).toEqual([
      { sessionId: "s-a", functionId: "ave.reviewer", calls: 1, systemChanges: 0, toolsChanges: 0 },
      { sessionId: "s-a", functionId: "ave.turn", calls: 4, systemChanges: 1, toolsChanges: 2 },
    ]);
  });

  it("prints one row per call class", () => {
    const text = formatUsageReport(summarizeUsageTrace(FIXTURE));
    expect(text).toMatch(/ave\.turn\s+4\s+45500\s+20500\s+22500\s+700\s+50\s+45\.1%\s+32675/);
    expect(text).toMatch(/s-a\s+ave\.turn\s+4\s+1\s+2/);
  });
});
