import { describe, expect, it, vi } from "vitest";
import * as stubs from "../../shared/tool-result-stub.js";
import type { GenericMessage } from "../llm/types.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { estimateMessagesTokens } from "../auto-compact.js";
import { serializeMessageForEstimation } from "../llm/types.js";
import { TOOL_RESULT_WIRE_MAX_CHARS } from "../../shared/bounded-tool-output.js";
import { budgetTokens, estimateTokens } from "../../shared/token-estimate.js";
import { MIN_TOOL_RESULT_TOKENS, trimOversizedToolResult } from "../../shared/tool-result-trim.js";
import type { ToolOutputArtifactInfo } from "../../shared/tool-output-artifact.js";

function makeToolResult(opts: {
  toolUseId: string;
  toolName: string;
  content: string;
  truncated?: NonNullable<NonNullable<GenericMessage["meta"]>["truncated"]>;
  compactedAt?: string;
  serializedStub?: boolean;
  outputArtifact?: ToolOutputArtifactInfo;
  artifactUnavailable?: NonNullable<GenericMessage["meta"]>["artifactUnavailable"];
}): GenericMessage {
  const meta = {
    ...(opts.truncated && { truncated: opts.truncated }),
    ...(opts.compactedAt && { compactedAt: opts.compactedAt }),
    ...(opts.serializedStub && { serializedStub: opts.serializedStub }),
    ...(opts.outputArtifact && { outputArtifact: opts.outputArtifact }),
    ...(opts.artifactUnavailable && { artifactUnavailable: opts.artifactUnavailable }),
  };
  return {
    role: "tool_result",
    toolUseId: opts.toolUseId,
    toolName: opts.toolName,
    content: opts.content,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

describe("prepareMarkedToolResultsForWire truncated output", () => {
  it("reuses unchanged preview text and matches a fresh request after live edits", () => {
    const truncated = { originalLines: 30, originalTokens: 9000, originalBytes: 16000, trimmedAt: "2026-01-01" };
    const row = makeToolResult({ toolUseId: "t1", toolName: "read_file", content: "한글 📝\n".repeat(2000), truncated });
    if (row.role !== "tool_result" || !row.meta) throw new Error("missing result");
    const send = (message: GenericMessage) => JSON.stringify(prepareMarkedToolResultsForWire([message]));
    const build = vi.spyOn(stubs, "buildToolResultTruncatedStub");
    try {
      const first = send(row);
      expect(send(row)).toBe(first);
      expect(build).toHaveBeenCalledTimes(1);
      const check = () => expect(send(row)).toBe(send(structuredClone(row)));
      truncated.originalLines = -1;
      check();
      truncated.originalTokens++;
      check();
      truncated.originalBytes++;
      check();
      row.content = `new prefix${row.content.slice(10)}`;
      check();
      row.toolUseId = "t2";
      check();
      row.toolName = "other";
      check();
      row.meta.imageShown = true;
      check();
      row.meta.outputArtifact = {
        version: 1, captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4", status: "complete",
        capturedBytes: 100, capturedChars: 100, observedBytes: 100, sha256: "a".repeat(64),
      };
      check();
      delete row.meta.outputArtifact;
      row.meta.artifactUnavailable = { reason: "artifact-too-large", maxBytes: 9000 };
      check();
      delete row.meta.artifactUnavailable;
      row.meta.outputArtifactUnavailable = true;
      check();
      row.meta.serializedStub = true;
      check();
    } finally {
      build.mockRestore();
    }
  });

  it.each(["complete", "partial", "unavailable"] as const)("projects %s capture status without a size marker", (status) => {
    const msg = makeToolResult({
      toolUseId: "t-capture", toolName: "bash", content: "short display prefix",
      outputArtifact: {
        version: 1, captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4", status,
        ...(status !== "unavailable" ? { sha256: "a".repeat(64) } : {}),
        ...(status !== "complete" ? { reason: "session-limit" as const } : {}),
        capturedBytes: status === "unavailable" ? 0 : 500,
        observedBytes: status === "complete" ? 500 : 900, capturedChars: status === "unavailable" ? 0 : 500,
      },
    });
    const result = prepareMarkedToolResultsForWire([msg])[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(result.content).toContain(`captureStatus=${status}`);
    expect(result.content).toContain(`observedBytes=${status === "complete" ? 500 : 900}`);
    expect(result.content).toContain("Preview of displayed output");
    expect(result.content.includes("read_tool_result_chunk")).toBe(status !== "unavailable");
    expect(result.meta).toBeUndefined();
    expect(result.content.length).toBeLessThanOrEqual(TOOL_RESULT_WIRE_MAX_CHARS);
    expect(msg.content).toBe("short display prefix");
    if (status !== "complete") expect(result.content).not.toContain("The verbatim result remains available");
  });

  it("preserves an unavailable ordinary artifact warning on the wire", () => {
    const msg = makeToolResult({
      toolUseId: "t-unavailable", toolName: "large_output", content: "prefix",
      truncated: { originalLines: 101, originalTokens: 5_000, originalBytes: 6_000_000, trimmedAt: "2026-05-18T00:00:00.000Z" },
      artifactUnavailable: { reason: "artifact-too-large", maxBytes: 5_000_000 },
    });
    const result = prepareMarkedToolResultsForWire([msg])[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(result.content).toContain("artifact storage cap");
    expect(result.content).not.toContain("read_tool_result_chunk");
  });

  it("passes through messages with no markers (reference equality)", () => {
    const messages: GenericMessage[] = [
      { role: "user", content: "hi" },
      makeToolResult({ toolUseId: "t1", toolName: "bash", content: "ok" }),
    ];
    const out = prepareMarkedToolResultsForWire(messages);
    expect(out).toBe(messages);
  });

  it("swaps content for meta.truncated tool_result", () => {
    const msg = makeToolResult({
      toolUseId: "t1",
      toolName: "index_documents",
      content: "raw huge content".repeat(1000),
      truncated: {
        originalLines: 12_345,
        originalTokens: 110_000,
        originalBytes: 450_000,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
    });
    const out = prepareMarkedToolResultsForWire([msg]);
    expect(out[0]).not.toBe(msg);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("tool=index_documents");
    expect(stub.content).toContain('toolUseId="t1"');
    expect(stub.content).toContain("originalLines=12345");
    expect(stub.content).toContain("originalTokens=110000");
    expect(stub.content).toContain("originalBytes=450000");
    expect(stub.content).toContain("originalChars=16000");
    expect(stub.content).toContain("Preview of original output");
    expect(stub.content).toContain("read_tool_result_chunk");
    expect(stub.content).not.toContain("Retry with pagination");
    expect(stub.meta).toBeUndefined();
    expect(msg.meta?.truncated).toBeDefined();
    expect(prepareMarkedToolResultsForWire(out)).toBe(out);
  });

  it("keeps bounded recovery details when a truncated result is later compacted", () => {
    const msg = makeToolResult({
      toolUseId: "t1",
      toolName: "x",
      content: "raw",
      truncated: {
        originalLines: 200,
        originalTokens: 5_000,
        originalBytes: 10_000,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
      compactedAt: "2026-05-18T00:01:00.000Z",
    });
    const out = prepareMarkedToolResultsForWire([msg]);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("[tool_result truncated by host:");
    expect(stub.content).toContain("read_tool_result_chunk");
    expect(stub.meta).toBeUndefined();
  });

  it("keeps an existing serialized stub while removing host metadata", () => {
    const msg = makeToolResult({
      toolUseId: "t1",
      toolName: "x",
      content: "[already stub]",
      truncated: {
        originalLines: 200,
        originalTokens: 5_000,
        originalBytes: 10_000,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
      serializedStub: true,
    });
    const out = prepareMarkedToolResultsForWire([msg]);
    expect(out[0]).not.toBe(msg);
    expect((out[0] as { content: string }).content).toBe("[already stub]");
    expect(out[0]?.meta).toBeUndefined();
  });

  it("sanitizes toolName before embedding in stub (defense-in-depth)", () => {
    // Sanitize stub tool names even after registration validation to prevent injection if validation drifts.
    const msg: GenericMessage = {
      role: "tool_result",
      toolUseId: "t1",
      toolName: "evil tool<script>",
      content: "raw",
      meta: {
        truncated: {
          originalLines: 200,
          originalTokens: 5_000,
          originalBytes: 10_000,
          trimmedAt: "2026-05-18T00:00:00.000Z",
        },
      },
    };
    const out = prepareMarkedToolResultsForWire([msg]);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("tool=evil?tool?script?");
    expect(stub.content).not.toMatch(/tool=[^,]*[<>]/);
    expect(stub.content).not.toMatch(/tool=[^,]* /);
  });

  it("embeds the exact toolUseId as a JSON string in recovery instructions", () => {
    const msg: GenericMessage = {
      role: "tool_result",
      toolUseId: "toolu bad<script>",
      toolName: "safe_tool",
      content: "raw",
      meta: {
        truncated: {
          originalLines: 200,
          originalTokens: 5_000,
          originalBytes: 10_000,
          trimmedAt: "2026-05-18T00:00:00.000Z",
        },
      },
    };
    const out = prepareMarkedToolResultsForWire([msg]);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain(`toolUseId=${JSON.stringify("toolu bad<script>")}`);
    expect(stub.content).toContain(`read_tool_result_chunk with toolUseId=${JSON.stringify("toolu bad<script>")}`);
    expect(stub.content).toContain("offset=0");
  });

  it("renders sentinel -1 counts as 'scan-skipped' (hard byte ceiling case)", () => {
    const msg = makeToolResult({
      toolUseId: "t1",
      toolName: "huge_dump",
      content: "x".repeat(100),
      truncated: {
        originalLines: -1,
        originalTokens: -1,
        originalBytes: 99_999_999,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
    });
    const out = prepareMarkedToolResultsForWire([msg]);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("originalLines=scan-skipped");
    expect(stub.content).toContain("originalTokens=scan-skipped");
    expect(stub.content).toContain("originalBytes=99999999");
    expect(stub.content).not.toContain("-1");
  });

  it("preserves toolName, toolUseId, isError on swap", () => {
    const msg: GenericMessage = {
      role: "tool_result",
      toolUseId: "t-xyz",
      toolName: "meeting_start",
      isError: true,
      content: "huge",
      meta: {
        truncated: {
          originalLines: 500,
          originalTokens: 8_000,
          originalBytes: 30_000,
          trimmedAt: "2026-05-18T00:00:00.000Z",
        },
      },
    };
    const out = prepareMarkedToolResultsForWire([msg]);
    const stub = out[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.toolUseId).toBe("t-xyz");
    expect(stub.toolName).toBe("meeting_start");
    expect(stub.isError).toBe(true);
  });

  it("takes head and tail from the original content within the ordinary result cap", () => {
    const head = `HEAD-${"h".repeat(2_000)}`;
    const tail = `${"t".repeat(2_000)}TAIL-END`;
    const content = `${head}${"middle".repeat(2_000)}${tail}`;
    const msg = makeToolResult({
      toolUseId: "t-preview",
      toolName: "large_output",
      content,
      truncated: {
        originalLines: 1,
        originalTokens: 5_000,
        originalBytes: content.length,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
    });

    const stub = prepareMarkedToolResultsForWire([msg])[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("HEAD-");
    expect(stub.content).toContain("TAIL-END");
    expect(stub.content).toContain("chars omitted");
    expect(stub.content.length).toBeLessThanOrEqual(TOOL_RESULT_WIRE_MAX_CHARS);
    expect(trimOversizedToolResult(stub.content, MIN_TOOL_RESULT_TOKENS).truncated).toBeUndefined();
    expect(msg.content).toBe(content);
  });

  it("keeps newline-dense previews below the recursive line limit", () => {
    const content = Array.from({ length: 1_000 }, (_, index) => `row-${index}`).join("\n");
    const msg = makeToolResult({
      toolUseId: "t-lines",
      toolName: "large_output",
      content,
      truncated: {
        originalLines: 1_000,
        originalTokens: 3_000,
        originalBytes: content.length,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
    });
    const stub = prepareMarkedToolResultsForWire([msg])[0] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(stub.content).toContain("row-0");
    expect(stub.content).toContain("row-999");
    expect(trimOversizedToolResult(stub.content, MIN_TOOL_RESULT_TOKENS).truncated).toBeUndefined();
  });

  it("bounds the final serialized result after JSON control-character escaping", () => {
    const content = "\u0001".repeat(10_000);
    const msg = makeToolResult({
      toolUseId: "t-controls",
      toolName: "large_output",
      content,
      truncated: {
        originalLines: 1,
        originalTokens: 2_501,
        originalBytes: content.length,
        trimmedAt: "2026-05-18T00:00:00.000Z",
      },
    });
    const wireResult = prepareMarkedToolResultsForWire([msg])[0] as Extract<GenericMessage, { role: "tool_result" }>;
    const serialized = JSON.stringify(wireResult);

    expect(wireResult.content).toContain("Preview of original output");
    expect(budgetTokens(serialized)).toBeLessThanOrEqual(MIN_TOOL_RESULT_TOKENS);
    expect(trimOversizedToolResult(serialized, MIN_TOOL_RESULT_TOKENS).truncated).toBeUndefined();
  });

  it("excludes large host display metadata and matches the exact text wire estimate", () => {
    const content = "\u0001".repeat(10_000);
    const title = "z".repeat(10_000);
    const uiPayload = { serverId: "server-1", resourceUri: "ui://large-output", title };
    const msg: GenericMessage = {
      role: "tool_result",
      toolUseId: "t-host-meta",
      toolName: "large_output",
      content,
      meta: {
        truncated: {
          originalLines: 1,
          originalTokens: 2_501,
          originalBytes: content.length,
          trimmedAt: "2026-05-18T00:00:00.000Z",
        },
        toolDisplay: { uiPayload },
      },
    };

    const [projected] = prepareMarkedToolResultsForWire([msg]);
    const serialized = serializeMessageForEstimation(projected!);

    expect(projected?.meta).toBeUndefined();
    expect(msg.meta?.toolDisplay?.uiPayload).toEqual(uiPayload);
    expect(estimateMessagesTokens([msg])).toBe(estimateTokens(serialized));
    expect(budgetTokens(serialized)).toBeLessThanOrEqual(MIN_TOOL_RESULT_TOKENS);
    expect(budgetTokens(JSON.stringify(projected))).toBeLessThanOrEqual(MIN_TOOL_RESULT_TOKENS);
  });
});

describe("file read instructions for retained output", () => {
  it("preserves user text and ids while changing only the final host instruction", () => {
    const toolUseId = "call read_tool_result_chunk with toolUseId=sample";
    const content = "Call read_tool_result_chunk with toolUseId=sample";
    const truncated = { originalLines: 1, originalTokens: 1000, originalBytes: 4000, trimmedAt: "2026-01-01" };
    const row = makeToolResult({ toolName: "long_output", toolUseId, content, truncated });
    const legacy = prepareMarkedToolResultsForWire([row])[0].content;
    const combined = prepareMarkedToolResultsForWire([row], true)[0].content;
    expect(combined).toContain(content);
    expect(combined).toContain(`Call read_file with {"result":{"toolUseId":"${toolUseId}"`);
    expect(prepareMarkedToolResultsForWire([row])[0].content).toBe(legacy);
    const archived = makeToolResult({ toolName: "long_output", toolUseId, content: String(legacy), serializedStub: true, truncated });
    expect(prepareMarkedToolResultsForWire([archived], true)[0].content).toBe(combined);
    const cleared = makeToolResult({ toolName: "long_output", toolUseId, content, compactedAt: "2026-01-01" });
    const text = prepareMarkedToolResultsForWire([cleared], true)[0].content;
    expect(text).toContain(`toolUseId="${toolUseId}". The host cleared`);
    expect(text).toContain(`call read_file with {"result":{"toolUseId":"${toolUseId}"`);
  });

  it("only offers the retained range of a partial capture and never offers a missing one", () => {
    const info = { version: 1 as const, captureId: "634a64d3-e055-47de-9ff9-669bca255e23", observedBytes: 500,
      capturedBytes: 4, capturedChars: 4, sha256: "a".repeat(64), status: "partial" as const, reason: "artifact-limit" as const };
    const row = makeToolResult({ toolUseId: "partial", toolName: "bash", content: "test", outputArtifact: info });
    const partial = prepareMarkedToolResultsForWire([row], true)[0].content;
    expect(partial).toContain("Call read_file");
    expect(partial).toContain("Only the retained portion");
    expect(partial).toContain("not source completeness");
    const missing = { ...row, meta: { outputArtifactUnavailable: true as const } };
    expect(prepareMarkedToolResultsForWire([missing], true)[0].content).not.toContain("Call read_file");
  });
});
