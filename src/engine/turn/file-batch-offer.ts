import { randomUUID } from "node:crypto";
import type { Tool } from "../../tools/base.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { makeFileBatchPart } from "../file-batch-wire.js";
import type { ToolCallBlock, ToolSchema } from "../llm/types.js";
import { FILE_BATCH_NAMES, FILE_BATCH_TARGETS, fileBatchSchemas, resolveFileBatch, tidyFileBatch } from "./file-batch-tools.js";
import type { ForwardedCalls } from "./on-demand-tools.js";
import { resolveShellTool, shellToolSchema } from "./shell-tool.js";
import { toolRoundLimit } from "./tool-round-limit.js";
import type { ToolScope } from "./types.js";

const TARGETS = new Set([...FILE_BATCH_TARGETS, "bash", "powershell"]);
const NAMES = new Set([...FILE_BATCH_NAMES, "shell"]);
interface Offer {
  available: Map<string, ToolSchema>;
  bindings: Map<string, Tool>;
}

// A provider rejection removes the schema and with it the only authority to expand its calls.
const offers = new WeakMap<ToolSchema, Offer>();

export function projectFileBatches(schemas: ToolSchema[], registry: ToolRegistry): ToolSchema[] {
  const available = new Map<string, ToolSchema>();
  const bindings = new Map<string, Tool>();
  for (const schema of schemas) {
    if (!TARGETS.has(schema.name)) continue;
    const tool = registry.findByName(schema.name);
    if (tool?.source !== "builtin") continue;
    available.set(schema.name, schema);
    bindings.set(schema.name, tool);
  }
  const grouped = fileBatchSchemas(available);
  const shell = shellToolSchema(available);
  if (shell) grouped.push(shell);
  const result: ToolSchema[] = [];
  let inserted = false;
  for (const schema of schemas) {
    if (!available.has(schema.name)) {
      result.push(schema);
    } else if (!inserted) {
      for (const alias of grouped) {
        // Do not hide or reinterpret an existing tool of any origin.
        if (registry.findByName(alias.name) || registry.isDenied(alias.name)) continue;
        offers.set(alias, { available, bindings });
        result.push(alias);
      }
      inserted = true;
    }
  }
  return result;
}

export function isFileBatchSchema(schema: ToolSchema): boolean {
  return offers.has(schema);
}

export function offersFileResultRead(schemas: readonly ToolSchema[]): boolean {
  return schemas.some(schema => schema.name === "read" && offers.get(schema)?.available.has("read_tool_result_chunk"));
}

/** Whether a request with these tools may run Bash, under its own name or through the shared shell tool. */
export function offersBash(schemas: readonly ToolSchema[]): boolean {
  return schemas.some(schema => schema.name === "bash" || (schema.name === "shell" && offers.get(schema)?.available.has("bash") === true));
}

export function batchSearchWords(schema: ToolSchema): string | undefined {
  const offer = offers.get(schema);
  if (!offer) return;
  const names = [...offer.available.keys()].filter(name => {
    if (schema.name === "shell") return name === "bash" || name === "powershell";
    if (schema.name === "edit") return name === "edit_file" || name === "multi_edit";
    if (schema.name === "read") return /^(read_|list_|glob_|grep_|view_image)/.test(name);
    return name.startsWith(`${schema.name}_`);
  });
  return names.join(" ");
}

/** All argument validation precedes dispatch. Child ids, approval decisions and receipts are independent. */
export function resolveBatchCalls(
  forwarded: ForwardedCalls, schemas: readonly ToolSchema[], registry: ToolRegistry, scope: ToolScope,
  budget: Parameters<typeof toolRoundLimit>[1],
): ForwardedCalls {
  const calls: ToolCallBlock[] = [];
  const refusals = new Map(forwarded.refusals);
  const ids = new Set(forwarded.calls.map(call => call.id));
  const edits = forwarded.calls.some(call => call.name === "edit" && !call.via && !call.invalidInput);
  let live: Set<Tool> | undefined;
  for (const call of forwarded.calls) {
    if (call.invalidInput || refusals.has(call.id) || (!TARGETS.has(call.name) && !NAMES.has(call.name))) {
      calls.push(call);
      continue;
    }
    const schema = schemas.find(entry => entry.name === call.name);
    const offer = schema && offers.get(schema);
    const registered = registry.findByName(call.name);
    if (!offer && registered && registered.source !== "builtin") {
      calls.push(call);
      continue;
    }
    try {
      if (!offer || registered || call.via || registry.isDenied(call.name)) throw new Error("Call an offered file or shell tool directly using its current schema.");
      // A move submitted alongside an edit cannot depend on its outcome.
      if (edits && call.name === "move") throw new Error("Wait for edit results before moving files. No file was moved.");
      const tidied = { ...call, input: tidyFileBatch(call.name, call.input) };
      const children = call.name === "shell"
        ? [resolveShellTool(tidied.input, offer.available)]
        : resolveFileBatch(call.name, tidied.input, offer.available);
      const refusedItems = new Map<string, string>();
      live ??= new Set(registry.getModelVisibleTools(scope.workspace));
      const group = children.map(({ refused, ...child }: ReturnType<typeof resolveFileBatch>[number], index) => {
        const tool = offer.bindings.get(child.name);
        if (refused === undefined && (!tool || !live?.has(tool) || registry.findByName(child.name) !== tool ||
          (scope.sessionId !== undefined && tool.offeredInSession?.(scope.sessionId) === false))) {
          throw new Error("This operation is no longer offered.");
        }
        const id = children.length === 1 ? call.id : randomUUID();
        if (children.length > 1 && ids.has(id)) throw new Error("Duplicate tool call id.");
        ids.add(id);
        if (refused !== undefined) refusedItems.set(id, refused);
        return { ...child, id, fileBatch: makeFileBatchPart(tidied, index, child) };
      });
      // Never let the prefix cap split a single provider call into a partially executed group.
      if (group.length > 1 && toolRoundLimit([...calls, ...group], budget) < calls.length + group.length) {
        throw new Error("The remaining round budget cannot fit this batch. No item ran. Retry in smaller batches.");
      }
      calls.push(...group);
      for (const [id, reason] of refusedItems) refusals.set(id, reason);
    } catch (error) {
      refusals.set(call.id, error instanceof Error ? error.message : "Invalid tool arguments.");
      calls.push(call);
    }
  }
  return { calls, refusals, misfits: forwarded.misfits };
}
