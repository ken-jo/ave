import type { ToolCallBlock, ToolSchema } from "../llm/types.js";
import { isRecord } from "../../shared/is-record.js";
import { CALL_TOOL_NAME } from "../../tools/registry.js";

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
  const { toolUseId, maxChars, query } = result.inputSchema.properties;
  const { offset } = file.inputSchema.properties;
  if (!isRecord(offset) || !toolUseId || !maxChars || !query) return schemas;
  const reader: ToolSchema = {
    name: file.name,
    get description() {
      return file.description + " Or read a large tool result from this chat by toolUseId instead of path. " +
        "Use UTF-16 offset and maxChars instead of line offset and limit. Continue from nextOffset until null.";
    },
    inputSchema: {
      ...file.inputSchema, required: [],
      properties: {
        ...file.inputSchema.properties,
        offset: { ...offset, description: "Zero-based line for path, UTF-16 position for toolUseId. Do not split a surrogate pair." },
        toolUseId, maxChars, query,
      },
    },
  };
  combinedReaders.add(reader);
  return schemas.flatMap(schema => {
    if (schema === result) return [];
    if (schema === file) return [reader];
    if (schema.name !== "bash") return [schema];
    return [{ name: schema.name, inputSchema: schema.inputSchema, get description() { return schema.description.replace("read_tool_result_chunk", "read_file with toolUseId"); } }];
  });
}

/** Resolve before policy, file-read receipts and provenance tracking. The result reader rejects mixed or unknown keys. */
export function resolveResultReads(calls: ToolCallBlock[], refusals: ReadonlyMap<string, string>): ToolCallBlock[] {
  return calls.map(call => {
    if (call.name !== "read_file" || call.invalidInput || refusals.has(call.id)) return call;
    if (!["toolUseId", "maxChars", "query"].some(key => Object.hasOwn(call.input, key))) return call;
    if (call.via === CALL_TOOL_NAME) {
      return { ...call, name: "read_tool_result_chunk", viaInput: call.viaInput ?? { name: call.name, arguments: call.input } };
    }
    return { ...call, name: "read_tool_result_chunk", via: "read_file" };
  });
}
