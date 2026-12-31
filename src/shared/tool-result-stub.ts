import { assertValidToolUseId } from "./tool-use-id.js";
import { normalizeToolOutputArtifactInfo } from "./tool-output-artifact.js";
import {
  buildHeadTailPreview,
  TOOL_RESULT_READ_DEFAULT_CHARS,
  TOOL_RESULT_READ_MAX_CHARS,
  TOOL_RESULT_READ_MIN_CHARS,
  TOOL_RESULT_WIRE_MAX_CHARS,
  TOOL_RESULT_WIRE_PREVIEW_CHARS,
} from "./bounded-tool-output.js";
import { budgetTokens } from "./token-estimate.js";
import { MIN_TOOL_RESULT_TOKENS } from "./tool-result-trim.js";
import type { ToolOutputArtifactInfo } from "./tool-output-artifact.js";

export interface ToolResultTruncatedInfo {
  originalLines: number;
  originalTokens: number;
  originalBytes: number;
  trimmedAt: string;
}

export interface ToolResultArtifactUnavailableInfo {
  reason: "artifact-too-large";
  maxBytes: number;
}

/** The stub an older result is sent as once the host has cleared it (`meta.compactedAt`). It names the result's id and how to
 * read it back, since the text stays recoverable through read_tool_result_chunk. */
export function buildToolResultStrippedStub(toolUseId: string, toolName: string | undefined, origLen: number): string {
  assertValidToolUseId(toolUseId);
  const quotedToolUseId = JSON.stringify(toolUseId);
  // The same name sanitizing as the size-cap stub, so the grammar below always recognizes what was built.
  const safeName = (toolName ?? "?").replace(/[^A-Za-z0-9_-]/g, "?").slice(0, 128);
  return `[tool_result stripped: tool=${safeName}, origLen=${origLen}, toolUseId=${quotedToolUseId}.` +
    ` The host cleared this older result to save context; call read_tool_result_chunk with toolUseId=${quotedToolUseId}` +
    " and offset=0 to read it again.]";
}

// Sessions saved before stripped stubs named their result hold the short form; its bytes are kept as they are.
const LEGACY_STRIPPED_STUB_GRAMMAR = /^\[tool_result stripped: tool=[^,\]]*, origLen=\d+\]$/;
const STRIPPED_STUB_GRAMMAR = /^\[tool_result stripped: tool=[^,\]]*, origLen=\d+, toolUseId=("(?:[^"\\]|\\.)*")\. The host cleared this older result to save context; call read_tool_result_chunk with toolUseId=\1 and offset=0 to read it again\.\]$/;

/** True only for content that is exactly a stripped stub, never for output that merely starts like one.
 * Re-stubbing such content would record the stub's own length, so the wire and persistence pass it through unchanged. */
export function isToolResultStrippedStub(value: string): boolean {
  return LEGACY_STRIPPED_STUB_GRAMMAR.test(value) || STRIPPED_STUB_GRAMMAR.test(value);
}

const PARTIAL_RECOVERY_NOTE = " hasMore describes the retained range, not source completeness.";

function recoveryInstructions(quotedToolUseId: string): string {
  return ` Call read_tool_result_chunk with toolUseId=${quotedToolUseId} and offset=0.` +
    ` maxChars defaults to ${TOOL_RESULT_READ_DEFAULT_CHARS} and accepts` +
    ` ${TOOL_RESULT_READ_MIN_CHARS}..${TOOL_RESULT_READ_MAX_CHARS}.` +
    ` Continue from nextOffset, or pass a literal query with an offset to search.`;
}

/** Project only the host-authored suffix. Output previews, quoted IDs and stored history keep their bytes. */
export function withFileReadInstructions(content: string, toolUseId: string, fileBatches = false): string {
  const id = JSON.stringify(toolUseId);
  const reader = fileBatches ? "read" : "read_file";
  const args = fileBatches ? `{"items":[{"mode":"result","toolUseId":${id}}]}` : `{"result":{"toolUseId":${id}}}`;
  const field = fileBatches ? "items[0]" : "result";
  if (isToolResultStrippedStub(content)) {
    const ending = `call read_tool_result_chunk with toolUseId=${id} and offset=0 to read it again.]`;
    return content.endsWith(ending) ? `${content.slice(0, -ending.length)}call ${reader} with ${args} to read it again.]` : content;
  }
  if (!content.startsWith("[tool_result truncated by host:")) return content;
  const note = content.endsWith(`${PARTIAL_RECOVERY_NOTE}]`) ? PARTIAL_RECOVERY_NOTE : "";
  const suffix = `${recoveryInstructions(id)}${note}]`;
  if (!content.endsWith(suffix)) return content;
  return `${content.slice(0, -suffix.length)} Call ${reader} with ${args}.` +
    ` Continue at ${field}.offset=nextOffset, or set ${field}.query for a literal search.${note}]`;
}

export function buildToolResultTruncatedStub(
  toolUseId: string,
  toolName: string | undefined,
  info: ToolResultTruncatedInfo | undefined,
  content: string | null,
  options?: {
    artifactUnavailable?: ToolResultArtifactUnavailableInfo;
    outputArtifact?: ToolOutputArtifactInfo;
    outputArtifactUnavailable?: boolean;
  },
): string {
  assertValidToolUseId(toolUseId);
  const capture = normalizeToolOutputArtifactInfo(options?.outputArtifact);
  const captureUnavailable = options?.outputArtifactUnavailable === true || (options?.outputArtifact !== undefined && !capture);
  if (!capture && !captureUnavailable && !info) throw new Error("tool result stub requires truncation metadata or an output capture");
  const normalizedName = (toolName ?? "?").replace(/[^A-Za-z0-9_-]/g, "?");
  const safeName = normalizedName.length > 128 ? `${normalizedName.slice(0, 127)}?` : normalizedName;
  const quotedToolUseId = JSON.stringify(toolUseId);
  const heading =
    `[tool_result truncated by host:` +
    ` tool=${safeName},` +
    ` toolUseId=${quotedToolUseId},`;
  const base = captureUnavailable ? heading + " captureStatus=unavailable." : capture
    ? heading + ` captureStatus=${capture.status}, capturedBytes=${capture.capturedBytes},` +
      ` observedBytes=${capture.observedBytes}, capturedChars=${capture.capturedChars}` +
      `${capture.reason ? `, reason=${capture.reason}` : ""}.`
    : heading +
      ` originalLines=${info!.originalLines === -1 ? "scan-skipped" : info!.originalLines},` +
      ` originalTokens=${info!.originalTokens === -1 ? "scan-skipped" : info!.originalTokens},` +
      ` originalChars=${content?.length ?? info!.originalBytes},` +
      ` originalBytes=${info!.originalBytes}.`;
  const readInstructions = recoveryInstructions(quotedToolUseId);
  let recovery: string;
  if (captureUnavailable) {
    recovery = " The stored output reference is missing or invalid; no artifact can be recovered.";
  } else if (capture?.status === "unavailable") {
    recovery = " The captured output is unavailable; no artifact can be recovered.";
  } else if (capture?.status === "partial") {
    recovery = " Only the retained portion is available; the complete command output was not captured." +
      readInstructions + PARTIAL_RECOVERY_NOTE;
  } else if (capture) {
    recovery = " The complete captured output is available." + readInstructions;
  } else if (options?.artifactUnavailable) {
    recovery = ` The verbatim artifact was not retained because it exceeded the host artifact storage cap` +
      ` (${options.artifactUnavailable.maxBytes} bytes).`;
  } else {
    recovery = " The verbatim result remains available." + readInstructions;
  }
  const previewLabel = capture || captureUnavailable ? "Preview of displayed output" : "Preview of original output";
  const previewEnvelope = `\n${previewLabel}:\n<head>\n</head>\n<tail>\n</tail>\n<0000000000 chars omitted>`;
  let previewBudget = Math.max(
    0,
    Math.min(
      TOOL_RESULT_WIRE_PREVIEW_CHARS,
      TOOL_RESULT_WIRE_MAX_CHARS - base.length - recovery.length - previewEnvelope.length - 1,
    ),
  );
  const formatPreview = (): string => {
    const preview = content === null ? null : buildHeadTailPreview(content, previewBudget);
    if (preview === null) return "";
    if (preview.tail.length === 0) {
      return `\n${previewLabel}:\n<head>\n${preview.head}\n</head>`;
    }
    return `\n${previewLabel}:\n<head>\n${preview.head}\n</head>` +
      `\n<${preview.omittedChars} chars omitted>` +
      `\n<tail>\n${preview.tail}\n</tail>`;
  };
  const buildStub = (): string => `${base}${formatPreview()}${recovery}]`;
  let stub = buildStub();
  const excess = stub.length - TOOL_RESULT_WIRE_MAX_CHARS;
  if (excess > 0) {
    previewBudget = Math.max(0, previewBudget - excess);
    stub = buildStub();
  }
  while (
    budgetTokens(JSON.stringify({
      role: "tool_result",
      toolUseId,
      toolName: toolName ?? "",
      content: stub,
      isError: false,
    })) > MIN_TOOL_RESULT_TOKENS &&
    previewBudget > 0
  ) {
    previewBudget = Math.floor(previewBudget * 0.8);
    stub = buildStub();
  }
  return stub;
}

export function isToolResultStubContent(value: string): boolean {
  return (
    value.startsWith("[tool_result stripped:") ||
    value.startsWith("[tool_result truncated by host")
  );
}
