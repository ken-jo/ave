/*
 * Portions adapted from microsoft/vscode extensions/copilot/src/extension/prompts/node/panel/toolCalling.tsx @ 916c9fa0604499ab53ea75c4794423f10933b9ab, Copyright (c) Microsoft Corporation, MIT License.
 */
import { CALL_TOOL_NAME } from "../tools/registry.js";
import type { GenericMessage, ToolCallBlock } from "./llm/types.js";
import { restoreFileBatches } from "./file-batch-wire.js";
import { buildToolResultStrippedStub, buildToolResultTruncatedStub, isToolResultStrippedStub, withFileReadInstructions } from "../shared/tool-result-stub.js";

type ToolResult = Extract<GenericMessage, { role: "tool_result" }>;

// Reuse only the bounded preview for ordinary size caps. Live rows can be edited
// in place. Artifact recovery and image placeholders stay request-specific.
const previews = new WeakMap<ToolResult, {
  toolUseId: string; toolName?: string; content: string;
  originalLines: number; originalTokens: number; originalBytes: number; text: string;
}>();

function buildToolResultTruncatedStubForWire(row: ToolResult, meta: NonNullable<ToolResult["meta"]>): string {
  const { toolUseId, toolName, content } = row;
  const { truncated, outputArtifact, artifactUnavailable, outputArtifactUnavailable } = meta;
  if (!truncated || outputArtifact !== undefined || artifactUnavailable !== undefined || outputArtifactUnavailable === true) {
    return buildToolResultTruncatedStub(toolUseId, toolName, truncated, content, { outputArtifact, artifactUnavailable, outputArtifactUnavailable });
  }
  const { originalLines, originalTokens, originalBytes } = truncated;
  const prior = previews.get(row);
  if (prior && prior.toolUseId === toolUseId && prior.toolName === toolName && prior.content === content &&
      prior.originalLines === originalLines && prior.originalTokens === originalTokens && prior.originalBytes === originalBytes) {
    return prior.text;
  }
  const text = buildToolResultTruncatedStub(toolUseId, toolName, truncated, content);
  previews.set(row, { toolUseId, toolName, content, originalLines, originalTokens, originalBytes, text });
  return text;
}

/** What a tool result sends once its image is gone; the text of VS Code Copilot's replaceImagesWithPlaceholders (see the header). */
export const PREVIOUS_IMAGE_PLACEHOLDER = "[Image was previously shown to you.]";

/** The text a tool result sends: its content, then the placeholder when the image it carried has been dropped. */
function toolResultWireText(msg: Extract<GenericMessage, { role: "tool_result" }>, content: string): string {
  return msg.image === undefined && msg.meta?.imageShown === true ? `${content}\n${PREVIOUS_IMAGE_PLACEHOLDER}` : content;
}

// Compaction, size caps, and artifacts all replace tool-result content on wire.
function toolResultIsMarkedForWireStub(meta: NonNullable<GenericMessage["meta"]>): boolean {
  return meta.compactedAt !== undefined
    || meta.truncated !== undefined
    || meta.outputArtifact !== undefined
    || meta.outputArtifactUnavailable === true;
}

// False when wire serialization stubs a row or its content is already a persisted stub.
export function toolResultContentReachesWire(meta: GenericMessage["meta"]): boolean {
  if (meta === undefined) return true;
  return !toolResultIsMarkedForWireStub(meta) && meta.serializedStub !== true;
}

/** What a read_file pointer sends once the result it named is no longer shown in full. */
export function orphanReadPointerText(targetToolUseId: string, fileBatches = false): string {
  const name = fileBatches ? "read" : "read_file";
  return `[${name}: this re-read returned no text because the file was unchanged since the ${name} result ${targetToolUseId}, ` +
    "but that result has since been summarized or cleared from this conversation. Read the file again if you need its text.]";
}

function thinkingWithheld(msg: GenericMessage): boolean {
  return msg.role === "assistant" && msg.meta?.replayedThinkingWithheld === true && msg.thinkingBlocks !== undefined;
}

/** The calls as the model wrote them. Restore the original name and arguments so a cached prefix still matches. */
function withForwardedCallsAsWritten(messages: GenericMessage[]): GenericMessage[] {
  let out: GenericMessage[] | undefined;
  // A provider can reuse the same call id in a later round.
  let pending: Map<string, string> | undefined;
  for (const [index, row] of messages.entries()) {
    if (row.role === "assistant") {
      pending?.clear();
      if (!row.toolCalls?.some((call) => call.via === CALL_TOOL_NAME || call.via === "read_file")) continue;
      const toolCalls = row.toolCalls.map(({ via, viaInput, ...call }) => {
        if (via !== CALL_TOOL_NAME && via !== "read_file") return call;
        pending ??= new Map();
        pending.set(call.id, via);
        const input = via === CALL_TOOL_NAME
          ? viaInput ?? { name: call.name, arguments: call.input }
          : { result: call.input };
        return { ...call, name: via, input };
      });
      out ??= messages.slice();
      out[index] = { ...row, toolCalls };
    } else if (row.role === "tool_result" && pending && out) {
      const toolName = pending.get(row.toolUseId);
      if (!toolName) continue;
      pending.delete(row.toolUseId);
      out[index] = { ...row, toolName };
    }
  }
  return out ?? messages;
}

/** Derive a provider reply from existing result rows after applying their individual stubs and image rules. */
function projectBatchResult(parent: ToolCallBlock, results: readonly ToolResult[]): ToolResult {
  if (parent.name === "shell") return { ...results[0], toolUseId: parent.id, toolName: parent.name };
  const items = results.map((result, index) => ({
    index, ok: !result.isError, content: result.content, ...(result.image && { image: true }),
  }));
  const images = results.filter(result => result.image);
  if (images.length > 1) throw new Error("file-batch:invalid-history");
  return {
    role: "tool_result", toolUseId: parent.id, toolName: parent.name,
    content: JSON.stringify({ items }),
    ...(items.some(item => !item.ok) && { isError: true }),
    ...(images.length > 0 && { image: images[0].image }),
  };
}

function visibleResultIds(messages: GenericMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const row of messages) {
    if (row.role === "tool_result" && row.isError !== true && toolResultContentReachesWire(row.meta)) {
      ids.add(row.toolUseId);
    }
  }
  return ids;
}

export function prepareMarkedToolResultsForWire(history: GenericMessage[], resultRead = false, fileBatches = false): GenericMessage[] {
  const messages = withForwardedCallsAsWritten(history);
  const firstEligibleIdx = messages.findIndex((msg) =>
    (msg.role === "tool_result" && msg.meta !== undefined) || thinkingWithheld(msg));
  if (firstEligibleIdx === -1) return restoreFileBatches(messages, projectBatchResult);

  // Most requests have no read pointers. Build the complete target index
  // only on the first pointer, including results later in the same request.
  let shownInFull: Set<string> | undefined;
  const out: GenericMessage[] = messages.slice(0, firstEligibleIdx);
  for (let i = firstEligibleIdx; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant" && thinkingWithheld(msg)) {
      // Its signed thinking no longer matches the rows before it (see MessageMeta.replayedThinkingWithheld).
      const { thinkingBlocks: _withheld, ...rest } = msg;
      out.push(rest);
      continue;
    }
    if (msg.role !== "tool_result" || msg.meta === undefined) {
      out.push(msg);
      continue;
    }

    const marked = toolResultIsMarkedForWireStub(msg.meta);
    if (marked && msg.meta.serializedStub !== true) {
      // Oversized previews retain retrieval paths after compaction; other stale results use shorter stubs.
      const compactedResultText = msg.meta.truncated !== undefined || (msg.meta.outputArtifact !== undefined || msg.meta.outputArtifactUnavailable === true)
        ? buildToolResultTruncatedStubForWire(msg, msg.meta)
        : isToolResultStrippedStub(msg.content)
          // An exact stub (e.g. restored from disk, where restore drops serializedStub) already carries the original length.
          ? msg.content
          : buildToolResultStrippedStub(msg.toolUseId, msg.toolName, msg.content.length);
      out.push({
        role: "tool_result",
        toolUseId: msg.toolUseId,
        toolName: msg.toolName,
        isError: msg.isError,
        content: toolResultWireText(msg, resultRead ? withFileReadInstructions(compactedResultText, msg.toolUseId, fileBatches) : compactedResultText),
      } as GenericMessage);
    } else {
      // Exclude host-only tool metadata from both request projection and provider payloads.
      const { meta: _meta, ...wireMessage } = msg;
      // A pointer whose result was summarized away or is sent as a stub must not send the model to it.
      const pointerTo = msg.meta.readPointerTo;
      let content = resultRead && msg.meta.serializedStub === true ? withFileReadInstructions(msg.content, msg.toolUseId, fileBatches) : msg.content;
      if (pointerTo !== undefined) {
        shownInFull ??= visibleResultIds(messages);
        if (!shownInFull.has(pointerTo)) content = orphanReadPointerText(pointerTo, fileBatches);
      }
      out.push({ ...wireMessage, content: toolResultWireText(msg, content) } as GenericMessage);
    }
  }
  return restoreFileBatches(out, projectBatchResult);
}
