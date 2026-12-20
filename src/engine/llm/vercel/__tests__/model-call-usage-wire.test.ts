// Each provider request records its call class, its usage and digests of the prompt and tools it actually sent.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { forbidAmbientFetch } from "../../../../__tests__/support/network-fetch-stubs.js";
import { VercelUnifiedProvider } from "../adapter.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import type { StreamTurnParams, ToolSchema } from "../../types.js";
import { setModelCallUsageRecording } from "../../../telemetry/tracing.js";

const SYSTEM_PROMPT = "PRIVATE-SYSTEM Return the result.";
const TOOLS: ToolSchema[] = [{
  name: "read_value",
  description: "PRIVATE-TOOL Read the current value.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}];


function claudeStream(): string {
  return [
    { type: "message_start", message: { id: "r", model: "fixture", role: "assistant",
      usage: { input_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 60 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "PRIVATE-ANSWER" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

let exporter: InMemorySpanExporter;
let spanProvider: TracerProvider;

beforeEach(() => {
  forbidAmbientFetch();
  exporter = new InMemorySpanExporter();
  spanProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(spanProvider);
  setModelCallUsageRecording(true);
});

afterEach(async () => {
  setModelCallUsageRecording(false);
  trace.disable();
  await spanProvider.shutdown();
  vi.unstubAllGlobals();
});

async function run(overrides: Partial<StreamTurnParams>): Promise<Record<string, unknown>> {
  const fetchResponse = vi.fn<typeof fetch>(async () => new Response(claudeStream(), {
    headers: { "content-type": "text/event-stream" },
  }));
  const provider = new VercelUnifiedProvider("claude", "fixture-key", "https://provider.invalid/v1", fetchResponse, {
    getRetiredModelId: noRetirementEvidence,
  });
  for await (const _event of provider.streamTurn({
    model: "claude-haiku-4-5",
    systemPrompt: SYSTEM_PROMPT,
    messages: [{ role: "user", content: "PRIVATE-USER Report the value." }],
    tools: TOOLS,
    enableThinking: false,
    ...overrides,
  })) {
    // drain
  }
  const usageEvents = exporter.getFinishedSpans()
    .flatMap((span) => span.events)
    .filter((event) => event.attributes?.["ave.step"] === "LLM_USAGE");
  expect(usageEvents).toHaveLength(1);
  return usageEvents[0].attributes as Record<string, unknown>;
}

describe("per-request usage record on the API wire", () => {
  it("carries the caller's class, round identity and the provider's full usage", async () => {
    const attributes = await run({
      functionId: "ave.turn",
      usageContext: {
        sessionId: "session-1",
        turnId: "turn-1",
        round: 2,
        projection: { totalTokens: 100, systemPromptTokens: 10, messageTokens: 60, toolSchemaTokens: 30 },
      },
    });
    expect(attributes).toMatchObject({
      "ave.step.functionId": "ave.turn",
      "ave.step.routeVendor": "claude",
      "ave.step.routeModel": "claude-haiku-4-5",
      "ave.step.sessionId": "session-1",
      "ave.step.turnId": "turn-1",
      "ave.step.round": 2,
      "ave.step.projSystemTokens": 10,
      "ave.step.projMessageTokens": 60,
      "ave.step.projToolTokens": 30,
      "ave.step.cacheReadTokens": 900,
      "ave.step.cacheWriteTokens": 60,
      "ave.step.outputTokens": 7,
      "ave.step.systemSha256": createHash("sha256").update(SYSTEM_PROMPT).digest("hex"),
      "ave.step.toolsSha256": createHash("sha256").update(JSON.stringify(TOOLS)).digest("hex"),
    });
    expect(attributes["ave.step.inputTokens"]).toBeGreaterThanOrEqual(40);
    const written = exporter.getFinishedSpans().map((span) => ({ attributes: span.attributes, events: span.events }));
    expect(JSON.stringify(written)).not.toContain("PRIVATE");
  });

  it("records a request with no named class as unclassified, never as a chat round", async () => {
    const attributes = await run({});
    expect(attributes["ave.step.functionId"]).toBe("ave.unclassified");
  });
});
