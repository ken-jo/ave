import { FILE_BATCH_ACTIONS, FILE_BATCH_READERS } from "../shared/file-batch-targets.js";
import { isPlainRecord, isStringArray } from "../shared/is-record.js";
import { MAX_TOOL_CALLS_PER_ROUND } from "../shared/subagent-policy.js";
import { isValidToolUseId } from "../shared/tool-use-id.js";
import type { FileBatchPart, GenericMessage, ToolCallBlock } from "./llm/types.js";

type ChildCall = Pick<ToolCallBlock, "name" | "input">;
type Result = Extract<GenericMessage, { role: "tool_result" }>;

const readModes = new Map<string, string>(Object.entries(FILE_BATCH_READERS).map(([mode, name]) => [name, mode]));
const fileActions = new Map<string, string>(Object.entries(FILE_BATCH_ACTIONS).map(([action, name]) => [name, action]));

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("file-batch:invalid-history");
}

// Restore omitted defaults and key order, including inside document selections and replacements.
// Values come only from the visible child input, never an opaque second copy in the transcript.
function ordered(input: unknown, keys: string[]): Record<string, unknown> {
  check(isPlainRecord(input) && isStringArray(keys) && new Set(keys).size === keys.length);
  return Object.fromEntries(keys.map(key => {
    check(Object.hasOwn(input, key));
    return [key, input[key]];
  }));
}

function itemFor(child: ChildCall, part: FileBatchPart): Record<string, unknown> {
  const { input, name } = child;
  const nested = part.nestedKeys ?? [];
  check(Array.isArray(nested) && isStringArray(part.keys) && typeof part.name === "string");
  if (part.name === "edit") {
    check(name === "edit_file" || name === "multi_edit");
    const edits = name === "edit_file" ? [input] : input.replacements;
    check(Array.isArray(edits) && edits.length > 0 && edits.length === nested.length);
    return ordered({ path: input.path, edits: edits.map((edit, i) => ordered(edit, nested[i])) }, part.keys);
  }
  if (part.name === "read") {
    const mode = readModes.get(name);
    check(mode && part.keys.includes("mode") && nested.length === (input.selection === undefined ? 0 : 1));
    const selection = nested.length ? { selection: ordered(input.selection, nested[0]) } : {};
    return ordered({ ...input, mode, ...selection }, part.keys);
  }
  check(nested.length === 0);
  if (part.name === "shell") {
    check((name === "bash" || name === "powershell") && part.count === 1);
    return ordered({ ...input, interpreter: name }, part.keys);
  }
  check(fileActions.get(name) === part.name);
  return ordered(input, part.keys);
}

/** Capture only reversible bindings, before any child can run or its arguments can be rewritten. */
export function makeFileBatchPart(parent: ToolCallBlock, index: number, child: ChildCall): FileBatchPart {
  const items = parent.name === "shell" ? [parent.input] : parent.input.items;
  check(Array.isArray(items) && items.length <= MAX_TOOL_CALLS_PER_ROUND && isValidToolUseId(parent.id));
  const item: unknown = items[index];
  check(isPlainRecord(item));
  const part: FileBatchPart = { id: parent.id, name: parent.name, index, count: items.length, keys: Object.keys(item) };
  if (Array.isArray(item.edits)) part.nestedKeys = item.edits.map(edit => Object.keys(edit));
  else if (isPlainRecord(item.selection)) part.nestedKeys = [Object.keys(item.selection)];
  if (JSON.stringify(itemFor(child, part)) !== JSON.stringify(item)) throw new Error("file-batch:unrecoverable-input");
  return part;
}

function restoredResult(parent: ToolCallBlock, results: Result[]): Result {
  if (parent.name === "shell") return { ...results[0], toolUseId: parent.id, toolName: parent.name };
  const items = results.map((result, index) => ({
    index, ok: !result.isError, content: result.content, ...(result.image && { image: true }),
  }));
  const images = results.filter(result => result.image);
  check(images.length <= 1);
  return {
    role: "tool_result", toolUseId: parent.id, toolName: parent.name,
    content: JSON.stringify({ items }),
    ...(items.some(item => !item.ok) && { isError: true }),
    ...(images.length > 0 && { image: images[0].image }),
  };
}

/** The journal pairs children individually. Only the provider sees one result per original call. */
export function restoreFileBatches(messages: GenericMessage[]): GenericMessage[] {
  let out: GenericMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const row = messages[i];
    if (row.role !== "assistant" || !row.toolCalls?.some(call => call.fileBatch !== undefined)) {
      out?.push(row);
      continue;
    }
    out ??= messages.slice(0, i);
    const results = new Map<string, Result>();
    while (messages[i + 1]?.role === "tool_result") {
      const result = messages[++i] as Result;
      check(!results.has(result.toolUseId));
      results.set(result.toolUseId, result);
    }
    const calls: ToolCallBlock[] = [];
    const replies: Result[] = [];
    const parentIds = new Set<string>();
    const childIds = new Set(row.toolCalls.map(call => call.id));
    check(childIds.size === row.toolCalls.length);
    for (let start = 0; start < row.toolCalls.length;) {
      const first = row.toolCalls[start];
      const batch = first.fileBatch;
      if (batch === undefined) {
        const result = results.get(first.id);
        check(result && !parentIds.has(first.id));
        parentIds.add(first.id);
        calls.push(first);
        replies.push(result);
        results.delete(first.id);
        start++;
        continue;
      }
      check(isValidToolUseId(batch.id) && !parentIds.has(batch.id) && Number.isInteger(batch.count)
        && batch.count > 0 && batch.count <= MAX_TOOL_CALLS_PER_ROUND && start + batch.count <= row.toolCalls.length);
      check(!childIds.has(batch.id) || (batch.count === 1 && first.id === batch.id));
      parentIds.add(batch.id);
      const items = [];
      const children = [];
      for (let index = 0; index < batch.count; index++) {
        const child = row.toolCalls[start++];
        const part = child.fileBatch;
        const result = results.get(child.id);
        check(part && part.id === batch.id && part.name === batch.name && part.count === batch.count && part.index === index);
        check(isValidToolUseId(child.id) && result && (result.toolName === undefined || result.toolName === child.name));
        check(child.source === undefined || child.source === "builtin");
        const selection = child.input.selection;
        check(!result.image || child.name === "view_image" || (child.name === "read_document" && isPlainRecord(selection)
          && selection.kind === "page" && selection.includeImage === true));
        items.push(itemFor(child, part));
        children.push(result);
        results.delete(child.id);
      }
      const input = batch.name === "shell" ? items[0] : { items };
      const parent = { id: batch.id, name: batch.name, input };
      calls.push(parent);
      replies.push(restoredResult(parent, children));
    }
    check(results.size === 0);
    // Keep text, signed blocks and their offsets in model-call coordinates.
    out.push({ ...row, toolCalls: calls }, ...replies);
  }
  return out ?? messages;
}
