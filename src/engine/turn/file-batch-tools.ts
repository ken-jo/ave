import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { containsUnpairedSurrogate, TOOL_RESULT_QUERY_MAX_CHARS } from "../../shared/bounded-tool-output.js";
import { FILE_BATCH_READERS as READERS, FILE_BATCH_ACTIONS as ACTIONS } from "../../shared/file-batch-targets.js";
import { exactDataRecord, isPlainRecord } from "../../shared/is-record.js";
import { MAX_TOOL_CALLS_PER_ROUND } from "../../shared/subagent-policy.js";
import { assertValidToolUseId } from "../../shared/tool-use-id.js";
import { ReadDocumentInputSchema } from "../../tools/document-tool-input.js";
import type { ToolSchema } from "../llm/types.js";

type Available = ReadonlyMap<string, ToolSchema>;
type Input = Record<string, unknown>;
type Invocation = { name: string; input: Input };
/** `refused` marks an item that must not run; it keeps the name and the input that the model wrote. */
type BatchItem = Invocation & { refused?: string };

export const FILE_BATCH_NAMES = ["read", "write", "edit", "open", "move", "delete", "copy"] as const;
export const FILE_BATCH_TARGETS: readonly string[] = [
  ...Object.values(READERS), ...Object.values(ACTIONS), "edit_file", "multi_edit", "apply_patch",
];

const READ_HELP: Record<keyof typeof READERS, string> = {
  file: "file: UTF-8 path, zero-based line offset and limit (default 2000, max 5000). Read known files directly. Strip added line numbers and first tab before editing.",
  document: 'document: path and optional selection, e.g. {"kind":"page","page":3}. Pages start at 1. Sheet indices and offsets start at 0. At most 500 cells per window. Omit includeImage for text. Use a separate read call for each image.',
  entries: 'entries: directory path, depth, includeMtime. Default 200 entries, max 1000. For size and modification time use entries with includeMtime=true. Do not use a shell for listing. Example: {"items":[{"mode":"entries","path":".","depth":2,"includeMtime":true,"limit":14}]}.',
  glob: "glob: find file names by pattern, optionally under path. Default 200, max 1000. Never use depth.",
  grep: "grep: search contents by pattern with optional path, include, outputMode, context, caseSensitive and multiline. Skip offset entries. Default 200, max 1000. Never use depth.",
  result: "result: previous toolUseId from this chat with optional absolute UTF-16 offset, maxChars and literal query. Never pass path. Continue from nextOffset.",
  image: "image: path to a local PNG, JPEG, GIF or WebP. Use a separate read call for each image.",
};
export const EDIT_TEXT_SCOPE = "Edit UTF-8 plain text only. A document preview, copy or rename cannot turn a binary file into editable text.";
const EDIT_THEN_MOVE = "Even if requested together, edit directly first. After it succeeds, call move in the next response. Do not use a shell for this.";
const ACTION_HELP = {
  write: "Create or fully replace UTF-8 files. Include the whole content, even for an empty file. Read existing files in this session first. Use edit for partial changes.",
  open: "Show supported documents to the user in the foreground panel or as a link. Does not send content to the model. No URLs, applications or guest files.",
  move: "Move or rename regular files. Parent directories may be created. No directories. Do not overwrite without explicit instruction.",
  delete: "Delete only requested regular files. Never directories or patterns.",
};

function object(properties: Input, required = Object.keys(properties)): ToolSchema["inputSchema"] {
  return { type: "object", properties, required, additionalProperties: false };
}

// The registered output schemas mark defaulted fields required. The model may omit them,
// including inside document selections and individual replacements.
function modelField(value: unknown): unknown {
  if (!isPlainRecord(value)) return value;
  const { default: _default, ...field } = value;
  if (Array.isArray(field.oneOf)) field.oneOf = field.oneOf.map(modelField);
  if (field.items) field.items = modelField(field.items);
  const properties = field.properties;
  if (isPlainRecord(properties)) {
    if (Array.isArray(field.required)) field.required = field.required.filter((key) => {
      const entry = properties[key];
      return !(isPlainRecord(entry) && Object.hasOwn(entry, "default"));
    });
    field.properties = Object.fromEntries(Object.entries(properties).map(([key, item]) => [key, modelField(item)]));
  }
  return field;
}

function batch(name: string, description: string, item: Input): ToolSchema {
  return {
    name, description: `Group independent items in one call. One result per item, in order. ${description}`,
    inputSchema: object({ items: { type: "array", minItems: 1, maxItems: MAX_TOOL_CALLS_PER_ROUND, items: modelField(item) } }),
  };
}

function offered(available: Available, name: string): ToolSchema | undefined {
  const target = available.get(name);
  return target?.name === name ? target : undefined;
}

function readSchema(available: Available): ToolSchema | undefined {
  const modes: (keyof typeof READERS)[] = [];
  // A flat item keeps the shared path, offset and limit visible once. The selected reader
  // validates its exact subset and bounds before any member of the batch is dispatched.
  const fields: Input = {};
  for (const mode of Object.keys(READERS) as (keyof typeof READERS)[]) {
    const target = offered(available, READERS[mode]);
    if (!target) continue;
    modes.push(mode);
    const properties = target.inputSchema.properties;
    for (const [key, field] of Object.entries(properties)) fields[key] ??= field;
  }
  if (!modes.length) return;
  if (isPlainRecord(fields.limit)) fields.limit = {
    ...fields.limit, description: "Use the exact requested count. Otherwise omit limit.",
  };
  if (modes.includes("grep") && modes.includes("glob") && isPlainRecord(fields.pattern)) fields.pattern = { ...fields.pattern, description: "Required glob pattern or grep regular expression." };
  if (isPlainRecord(fields.offset)) fields.offset = { ...fields.offset, description: "Zero-based offset in the units of the selected mode." };
  const help = ["Set mode on every item.", ...modes.map(mode => READ_HELP[mode]), "Protected paths are skipped. Follow continuation markers."];
  return batch("read", help.join(" "), object({ mode: { type: "string", enum: modes }, ...fields }, ["mode"]));
}

function editSchema(available: Available): ToolSchema | undefined {
  const single = offered(available, "edit_file")?.inputSchema.properties;
  const multiple = offered(available, "multi_edit")?.inputSchema.properties;
  const fields = single ?? multiple;
  if (!fields) return;
  const { path, ...change } = fields;
  const edits = multiple?.replacements;
  const item = object({ path, edits: {
    type: "array", minItems: single ? 1 : 2,
    maxItems: isPlainRecord(edits) ? edits.maxItems : 1,
    items: isPlainRecord(edits) ? edits.items : object(change, ["oldText", "newText"]),
  } });
  const help = `${EDIT_TEXT_SCOPE} Read each file in this session first. Apply edits in order and save once if all match. Use unique exact text or explicitly set replaceAll for every match. Never replace a file after a failed edit.`;
  return batch("edit", offered(available, "move_file") ? `${help} ${EDIT_THEN_MOVE}` : help, item);
}

/** The caller supplies only the original builtin definitions admitted for this request. */
export function fileBatchSchemas(available: Available): ToolSchema[] {
  const schemas: ToolSchema[] = [];
  for (const name of FILE_BATCH_NAMES) {
    if (name === "read" || name === "edit") {
      const schema = name === "read" ? readSchema(available) : editSchema(available);
      if (schema) schemas.push(schema);
      continue;
    }
    const target = offered(available, ACTIONS[name]);
    if (!target) continue;
    const help = name === "copy" ? target.description : ACTION_HELP[name];
    const thenMove = name === "move" && (offered(available, "edit_file") || offered(available, "multi_edit"));
    schemas.push(batch(name, thenMove ? `${help} ${EDIT_THEN_MOVE}` : help, object(target.inputSchema.properties, target.inputSchema.required)));
  }
  return schemas;
}

// Keep only the latest compiled definition of each builtin. Registries can recreate the
// same JSON on each turn. Compiling it for each item would dominate otherwise small reads.
let compiler: Ajv2020 | undefined;
const validators = new Map<string, { key: string; check: ValidateFunction }>();
function canonical(name: string, input: Input, available: Available): Invocation {
  const schema = offered(available, name)?.inputSchema;
  if (!schema) throw new Error("The requested operation is unavailable.");
  const key = JSON.stringify(schema);
  let validator = validators.get(name);
  if (validator?.key !== key) {
    compiler ??= new Ajv2020({ strict: false, strictNumbers: true, useDefaults: true, ownProperties: true });
    const strict = { ...schema, additionalProperties: false };
    validator = { key, check: compiler.compile(strict) };
    compiler.removeSchema(strict);
    validators.set(name, validator);
  }
  // The JSON schema cannot express the sheet cell budget or safe window endpoints.
  // Parsing first also fills the defaults inside its discriminated union.
  let args: Input = input;
  if (name === "read_document") {
    const parsed = ReadDocumentInputSchema.safeParse(args);
    if (!parsed.success) {
      if (Object.hasOwn(input, "includeImage")) {
        throw new Error('Omit includeImage for text. For an image put it inside selection: {"kind":"page","page":1,"includeImage":true}. Retry with mode=document.');
      }
      if (isPlainRecord(input.selection) && input.selection.kind === "sheet") {
        throw new Error("Invalid sheet window. Use nonnegative indices and at most 500 cells.");
      }
      throw new Error("Use mode=document with path alone for text, or put page, sheet or info fields inside selection.");
    }
    args = parsed.data;
  } else {
    args = structuredClone(input);
  }
  if (!validator.check(args)) {
    const issue = validator.check.errors?.[0];
    throw new Error(`${issue?.instancePath || "input"} ${issue?.message ?? "is invalid"}`);
  }
  if (name === "read_tool_result_chunk") {
    assertValidToolUseId(args.toolUseId);
    if (!Number.isSafeInteger(args.offset)) throw new Error("Expected a safe result offset.");
    if (typeof args.query === "string" && (args.query.length > TOOL_RESULT_QUERY_MAX_CHARS || containsUnpairedSurrogate(args.query))) {
      throw new Error("Invalid result query.");
    }
  }
  return { name, input: args };
}

function resolveItem(name: string, item: unknown, available: Available): Invocation {
  if (!isPlainRecord(item) || !exactDataRecord(item, Object.keys(item)) || Object.values(item).includes(undefined)) {
    throw new Error("Expected an item object with JSON fields.");
  }
  if (name === "read") {
    const { mode, ...fields } = item;
    if (typeof mode !== "string" || !Object.hasOwn(READERS, mode)) throw new Error("Choose an available read mode.");
    return canonical(READERS[mode as keyof typeof READERS], fields, available);
  }
  if (name === "edit") {
    const edit = exactDataRecord(item, ["path", "edits"]);
    if (!edit || !Array.isArray(edit.edits) || !edit.edits.length) throw new Error("Supply path and nonempty edits only.");
    const { path, edits } = edit;
    if (edits.length > 1) return canonical("multi_edit", { path, replacements: edits }, available);
    const change: unknown = edits[0];
    if (!isPlainRecord(change) || Object.hasOwn(change, "path")) throw new Error("Set path on the item, not inside edits.");
    return canonical("edit_file", { path, ...change }, available);
  }
  if (!Object.hasOwn(ACTIONS, name)) throw new Error("Unknown batch tool.");
  return canonical(ACTIONS[name as keyof typeof ACTIONS], item, available);
}

/**
 * The only place that changes what the model wrote. Its result is what runs and what the history records.
 * Beside the selection includeImage is misplaced, but false only states the default. It may not contradict the selection.
 */
export function tidyFileBatch(name: string, input: Input): Input {
  if (name !== "read" || !isPlainRecord(input) || !Array.isArray(input.items)) return input;
  return { ...input, items: input.items.map((item: unknown) => {
    if (!isPlainRecord(item) || item.mode !== "document" || item.includeImage !== false
      || (isPlainRecord(item.selection) && item.selection.includeImage === true)) return item;
    const { includeImage: _misplaced, ...rest } = item;
    return rest;
  }) };
}

/**
 * Return all calls in order. Each still needs its own authorization. Reads change nothing, so a wrong item beside others is returned as refused.
 * Any other tool throws on one wrong item before any call is made.
 */
export function resolveFileBatch(name: string, input: Input, available: Available): BatchItem[] {
  const items = exactDataRecord(input, ["items"])?.items;
  if (!Array.isArray(items) || !items.length || items.length > MAX_TOOL_CALLS_PER_ROUND) {
    throw new Error(`Supply only items with 1 to ${MAX_TOOL_CALLS_PER_ROUND} entries.`);
  }
  const calls: BatchItem[] = [];
  let hasImage = false;
  for (let i = 0; i < items.length; i++) {
    try {
      const call = resolveItem(name, items[i], available);
      const selection = call.input.selection;
      if (call.name === "view_image" || (call.name === "read_document" && isPlainRecord(selection) && selection.includeImage === true)) {
        if (hasImage) throw new Error("Use a separate read call for each image.");
        hasImage = true;
      }
      calls.push(call);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid item.";
      const refused = `items[${i}]: ${reason}`;
      const item: unknown = items[i];
      if (name !== "read" || items.length === 1 || !isPlainRecord(item)) throw new Error(refused);
      calls.push({ name, input: item, refused });
    }
  }
  return calls;
}
