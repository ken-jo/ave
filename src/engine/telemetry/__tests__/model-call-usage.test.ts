// The per-request usage record carries token counts and digests only, and costs nothing while tracing is off.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

import { MODEL_CALL_FUNCTION_IDS } from "../model-call-ids.js";
import { modelCallUsageDigest, recordModelCallUsage } from "../model-call-usage.js";
import { isModelCallUsageRecording, parseTelemetrySpec, setModelCallUsageRecording } from "../tracing.js";

const SYSTEM_PROMPT = "PRIVATE-SYSTEM You are a careful assistant working in /srv/private-project.";
const TOOLS = [
  { name: "read_file", description: "PRIVATE-TOOL-DESCRIPTION", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
];


// What a sink would write for these spans: attributes and events.
function exported(spans: ReturnType<InMemorySpanExporter["getFinishedSpans"]>): string {
  return JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events })));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function harness() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  return { exporter, provider, tracer: provider.getTracer("test") };
}

const RECORD = {
  functionId: MODEL_CALL_FUNCTION_IDS.turn,
  vendor: "claude",
  model: "claude-opus-5-5",
  systemPrompt: SYSTEM_PROMPT,
  tools: TOOLS,
  usage: { inputTokens: 12_000, outputTokens: 420, cacheReadTokens: 9_000, cacheWriteTokens: 2_500, reasoningTokens: 180 },
  context: {
    sessionId: "session-a1",
    turnId: "turn-7f3c",
    round: 3,
    projection: { totalTokens: 11_800, systemPromptTokens: 8_000, messageTokens: 1_800, toolSchemaTokens: 2_000 },
  },
} as const;

afterEach(() => {
  context.disable();
  setModelCallUsageRecording(false);
  vi.restoreAllMocks();
});

describe("model-call usage record", () => {
  it("is off by default: no environment means no recording, no digest and no event", async () => {
    expect(parseTelemetrySpec(undefined, undefined)).toEqual({ kind: "off" });
    expect(isModelCallUsageRecording()).toBe(false);
    const digest = vi.spyOn(modelCallUsageDigest, "sha256");
    const { exporter, provider, tracer } = harness();

    recordModelCallUsage(RECORD, tracer);

    expect(digest).not.toHaveBeenCalled();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    await provider.shutdown();
  });

  it("records class, route, projection, actual usage and digests of the exact prompt and tools, and no content", async () => {
    setModelCallUsageRecording(true);
    const { exporter, provider, tracer } = harness();

    recordModelCallUsage(RECORD, tracer);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes).toEqual({ "ave.session_id": "session-a1" });
    expect(spans[0].events[0].attributes).toEqual({
      "ave.step": "LLM_USAGE",
      "ave.step.functionId": "ave.turn",
      "ave.step.routeVendor": "claude",
      "ave.step.routeModel": "claude-opus-5-5",
      "ave.step.sessionId": "session-a1",
      "ave.step.turnId": "turn-7f3c",
      "ave.step.round": 3,
      "ave.step.projSystemTokens": 8_000,
      "ave.step.projMessageTokens": 1_800,
      "ave.step.projToolTokens": 2_000,
      "ave.step.inputTokens": 12_000,
      "ave.step.cacheReadTokens": 9_000,
      "ave.step.cacheWriteTokens": 2_500,
      "ave.step.outputTokens": 420,
      "ave.step.reasoningTokens": 180,
      "ave.step.systemSha256": sha256(SYSTEM_PROMPT),
      "ave.step.toolsSha256": sha256(JSON.stringify(TOOLS)),
    });
    const serialized = exported(spans);
    expect(serialized).not.toContain("PRIVATE");
    expect(serialized).not.toContain("/srv/");
    expect(serialized).not.toContain("read_file");
    await provider.shutdown();
  });

  it("drops identity values that do not match their closed shapes instead of exporting them", async () => {
    setModelCallUsageRecording(true);
    const { exporter, provider, tracer } = harness();

    recordModelCallUsage({
      ...RECORD,
      vendor: "my-private-endpoint",
      model: "/srv/models/private.gguf",
      context: { sessionId: "session with spaces", turnId: "../../etc/passwd", round: Number.NaN },
    }, tracer);

    const attributes = exporter.getFinishedSpans()[0].events[0].attributes ?? {};
    expect(attributes).not.toHaveProperty("ave.step.routeVendor");
    expect(attributes).not.toHaveProperty("ave.step.routeModel");
    expect(attributes).not.toHaveProperty("ave.step.sessionId");
    expect(attributes).not.toHaveProperty("ave.step.turnId");
    expect(attributes).not.toHaveProperty("ave.step.round");
    expect(attributes["ave.step.functionId"]).toBe("ave.turn");
    expect(exported(exporter.getFinishedSpans())).not.toContain("/srv/");
    await provider.shutdown();
  });

  it("hashes a request without tools as an empty list so tool changes stay comparable", async () => {
    setModelCallUsageRecording(true);
    const { exporter, provider, tracer } = harness();

    recordModelCallUsage({ ...RECORD, functionId: MODEL_CALL_FUNCTION_IDS.reviewer, tools: undefined, context: undefined }, tracer);

    const attributes = exporter.getFinishedSpans()[0].events[0].attributes ?? {};
    expect(attributes["ave.step.functionId"]).toBe("ave.reviewer");
    expect(attributes["ave.step.toolsSha256"]).toBe(sha256("[]"));
    expect(attributes).not.toHaveProperty("ave.step.projSystemTokens");
    await provider.shutdown();
  });

  it("writes each record as its own child span, so a long turn's span event limit never drops one", async () => {
    setModelCallUsageRecording(true);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanLimits: { attributePerEventCountLimit: 32, eventCountLimit: 128 },
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const tracer = provider.getTracer("test");

    tracer.startActiveSpan("ave.turn", (turn) => {
      for (let round = 0; round < 200; round++) {
        recordModelCallUsage({ ...RECORD, context: { ...RECORD.context, round } }, tracer);
      }
      turn.end();
    });

    const spans = exporter.getFinishedSpans();
    const turn = spans.find((span) => span.name === "ave.turn");
    const records = spans.filter((span) => span.events[0]?.attributes?.["ave.step"] === "LLM_USAGE");
    expect(records).toHaveLength(200);
    expect(turn?.events).toHaveLength(0);
    expect(records.every((span) => span.parentSpanContext?.spanId === turn?.spanContext().spanId)).toBe(true);
    expect(records.at(-1)?.events[0].attributes?.["ave.step.round"]).toBe(199);
    await provider.shutdown();
  });
});
