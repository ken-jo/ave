import { isPlainRecord } from "../../shared/is-record.js";
import { CALL_TOOL_NAME } from "../../tools/registry.js";
import type { ToolSchema } from "../llm/types.js";
import type { ForwardedCalls } from "./on-demand-tools.js";

// Only a pair of builtin readers from the current offer can produce a combined definition.
// Keep this provenance off the provider request and out of the registry's validation schemas.
const combinedReaders = new WeakSet<ToolSchema>();

export function offersResultRead(schemas: readonly ToolSchema[]): boolean {
  return schemas.some(schema => combinedReaders.has(schema));
}

export function combineResultRead(schemas: ToolSchema[]): ToolSchema[] {
  const file = schemas.find(schema => schema.name === "read_file");
  const result = schemas.find(schema => schema.name === "read_tool_result_chunk");
  if (!file || !result) return schemas;

  // Keep the two offset units and page sizes in separate objects. A top-level maxChars
  // can be mistaken for a file option, making otherwise valid file reads fail.
  const reader: ToolSchema = {
    name: file.name,
    get description() {
      return file.description + " For a previous large tool result in this chat, pass only result. Continue at result.offset=nextOffset.";
    },
    inputSchema: {
      ...file.inputSchema, required: [],
      properties: { ...file.inputSchema.properties, result: result.inputSchema },
    },
  };
  combinedReaders.add(reader);
  return schemas.flatMap(schema => {
    if (schema === result) return [];
    if (schema === file) return [reader];
    if (schema.name !== "bash") return [schema];
    return [{
      name: schema.name, inputSchema: schema.inputSchema,
      get description() { return schema.description.replace("read_tool_result_chunk", "read_file with result.toolUseId"); },
    }];
  });
}

/** Resolve before policy, file-read receipts and provenance tracking. Reject mixed forms before dispatch. */
export function resolveResultReads(forwarded: ForwardedCalls): ForwardedCalls {
  const refusals = new Map(forwarded.refusals);
  const calls = forwarded.calls.map(call => {
    if (call.name !== "read_file" || call.invalidInput || refusals.has(call.id)) return call;
    const input = call.input.result;
    if (!Object.hasOwn(call.input, "result")) {
      if (!["toolUseId", "maxChars", "query"].some(key => Object.hasOwn(call.input, key))) return call;
    } else if (isPlainRecord(input) && Object.keys(call.input).length === 1) {
      if (call.via === CALL_TOOL_NAME) {
        const viaInput = call.viaInput ?? { name: call.name, arguments: call.input };
        return { ...call, name: "read_tool_result_chunk", input, viaInput };
      }
      return { ...call, name: "read_tool_result_chunk", input, via: "read_file" as const };
    }
    refusals.set(call.id, "Use path with optional offset and limit for a file, or only result: {toolUseId, offset?, maxChars?, query?} for tool output.");
    return call;
  });
  return { calls, refusals, misfits: forwarded.misfits };
}
