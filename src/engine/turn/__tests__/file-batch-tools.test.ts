import { assert, describe, expect, it } from "vitest";
import { createFileTools } from "../../../tools/file-tools.js";
import { toolInputErrors } from "../../../tools/input-schema.js";
import { createReadToolResultChunkTool } from "../../../tools/tool-result-chunk.js";
import type { ToolSchema } from "../../llm/types.js";
import { makeFileBatchPart, restoreFileBatches } from "../../file-batch-wire.js";
import { FILE_BATCH_NAMES, FILE_BATCH_TARGETS, fileBatchSchemas, resolveFileBatch, tidyFileBatch } from "../file-batch-tools.js";

const definitions = [...createFileTools(), createReadToolResultChunkTool()].map(tool => ({
  name: tool.name, description: tool.description, inputSchema: tool.toJsonSchema() as ToolSchema["inputSchema"],
}));
function offer(...names: string[]): Map<string, ToolSchema> {
  return new Map(definitions.filter(tool => !names.length || names.includes(tool.name)).map(tool => [tool.name, tool]));
}
const all = offer();
const file = { mode: "file", path: "notes.txt" };
const result = { mode: "result", toolUseId: "call-1" };
const image = { mode: "image", path: "chart.png" };
const page = { mode: "document", path: "sample.pdf", selection: { kind: "page", includeImage: true } };
const change = { oldText: "one", newText: "two" };
const transfer = { sourcePath: "source", destinationPath: "destination" };
const resolve = (name: string, items: unknown[], available = all) => resolveFileBatch(name, tidyFileBatch(name, { items }), available);
// What the next request shows the model of a call, from the history record alone.
function replayed(name: string, item: Record<string, unknown>): string {
  const input = tidyFileBatch(name, { items: [item] });
  const [call] = resolveFileBatch(name, input, all);
  const fileBatch = makeFileBatchPart({ id: "parent", name, input }, 0, call);
  const [request] = restoreFileBatches([
    { role: "assistant", content: "", toolCalls: [{ ...call, id: "parent", fileBatch }] },
    { role: "tool_result", toolUseId: "parent", toolName: call.name, content: "text" },
  ], ({ id }) => ({ role: "tool_result", toolUseId: id, content: "text" }));
  assert(request.role === "assistant");
  return JSON.stringify(request.toolCalls?.[0]?.input);
}

describe("file batch definitions", () => {
  it("projects the active builtins without mutating them or replacing archive extraction", () => {
    const before = JSON.stringify([...all]);
    const schemas = fileBatchSchemas(all);
    expect(schemas.map(tool => tool.name)).toEqual(["read", "write", "edit", "open", "move", "delete", "copy"]);
    expect(schemas.map(tool => tool.name)).toEqual(FILE_BATCH_NAMES);
    expect(FILE_BATCH_TARGETS).toContain("apply_patch");
    expect(FILE_BATCH_TARGETS).not.toContain("extract_archive");
    expect(fileBatchSchemas(offer("extract_archive", "apply_patch"))).toEqual([]);
    for (const tool of schemas) {
      expect(tool.inputSchema).toMatchObject({ required: ["items"], additionalProperties: false,
        properties: { items: { type: "array", minItems: 1, maxItems: 32, items: { additionalProperties: false } } } });
      if (tool.name === "edit") expect(tool.description).toMatch(/UTF-8 plain text only.*binary file/);
      if (tool.name === "move" || tool.name === "edit") {
        expect(tool.description).toContain("next response");
        expect(tool.description).toContain("Do not use a shell");
      }
    }
    expect(JSON.stringify([...all])).toBe(before);
  });

  it("allows omitted defaults even inside document selections and text edits", () => {
    const samples: Record<string, unknown[]> = {
      read: [file, result, { ...page, selection: { kind: "page" } }, { mode: "entries", path: "." }, { mode: "glob", pattern: "*" }, { mode: "grep", pattern: "x" }],
      write: [{ path: "a", content: "" }], edit: [{ path: "a", edits: [change] }], open: [{ path: "a" }],
      move: [transfer], delete: [{ path: "a" }], copy: [transfer],
    };
    for (const tool of fileBatchSchemas(all)) {
      expect(toolInputErrors(tool.inputSchema, { items: samples[tool.name] })).toEqual([]);
    }
  });

  it("exposes only available read modes and the fields they own", () => {
    const available = offer("read_file", "list_files");
    const [read] = fileBatchSchemas(available);
    expect(read.inputSchema.properties.items).toMatchObject({
      items: { required: ["mode"], properties: { mode: { enum: ["file", "entries"] }, depth: { maximum: 8 } } },
    });
    expect(JSON.stringify(read)).not.toMatch(/toolUseId|maxDimension|selection|includeImage/);
    for (const item of [image, result, page]) expect(() => resolve("read", [item], available)).toThrow();
    expect(resolve("read", [result], offer("read_tool_result_chunk"))[0].name).toBe("read_tool_result_chunk");
    expect(() => resolve("copy", [transfer], available)).toThrow();
  });

  it("tracks separate single and multiple edit availability", () => {
    const single = offer("edit_file");
    const multiple = offer("multi_edit");
    const one = { path: "a", edits: [change] };
    const two = { path: "b", edits: [change, change] };
    for (const [available, valid, invalid] of [[single, one, two], [multiple, two, one]] as const) {
      const [edit] = fileBatchSchemas(available);
      expect(toolInputErrors(edit.inputSchema, { items: [valid] })).toEqual([]);
      expect(toolInputErrors(edit.inputSchema, { items: [invalid] }).length).toBeGreaterThan(0);
      expect(resolve("edit", [valid], available)).toHaveLength(1);
      expect(() => resolve("edit", [invalid], available)).toThrow();
    }
  });
});

describe("file batch resolution before dispatch", () => {
  it("keeps distinct file, document, history and search provenance in input order", () => {
    const items = [file, { mode: "document", path: "sheet.xlsx", selection: { kind: "sheet", sheet: 2 } }, result,
      { mode: "entries", path: ".", includeMtime: true, limit: 14 }, { mode: "glob", pattern: "**/*.ts" },
      { mode: "grep", pattern: "needle", type: "ts", offset: 2 }, image];
    const original = structuredClone(items);
    const calls = resolve("read", items);
    expect(calls.map(call => call.name)).toEqual(["read_file", "read_document", "read_tool_result_chunk", "list_files", "glob_files", "grep_files", "view_image"]);
    expect(calls[0].input).toEqual({ path: file.path, offset: 0, limit: 2000 });
    expect(calls[1].input.selection).toEqual({ kind: "sheet", sheet: 2, rowCount: 20, columnCount: 10 });
    expect(calls[2].input).toEqual({ toolUseId: result.toolUseId, offset: 0, maxChars: 3000 });
    expect(calls[3].input).toEqual({ path: ".", depth: 1, limit: 14, includeMtime: true });
    expect(calls[5].input).toMatchObject({ pattern: "needle", type: "ts", offset: 2, caseSensitive: true });
    expect(items).toEqual(original);
  });

  it("rejects mixed modes, invalid Unicode, out-of-range windows and unknown keys", () => {
    const invalid = [
      { path: "a" }, { mode: "read_file", path: "a" }, { mode: "constructor" }, { ...file, result }, { ...file, toolUseId: "id" },
      { ...file, offset: -1 }, { ...file, limit: 5001 }, { ...result, path: "a" }, { ...result, query: "\ud800" },
      { ...result, query: "😺".repeat(251) }, { ...result, maxChars: 499 }, { ...result, offset: Number.MAX_SAFE_INTEGER + 1 },
      { ...result, toolUseId: "가".repeat(86) }, { ...result, toolUseId: "a\n" }, { ...file, ["__proto__"]: 1 },
      { ...image, maxDimension: 4097 }, { ...image, offset: 1 }, { mode: "entries", path: ".", depth: 9 },
      { mode: "glob", pattern: "*", depth: 1 }, { mode: "grep", pattern: "x", context: 21 },
      { mode: "grep", pattern: "x", offset: "1" }, { ...page, selection: { kind: "info", page: 2 } },
      { ...page, selection: { kind: "sheet", rowCount: 51 } }, { ...page, selection: { kind: "sheet", rowOffset: Number.MAX_SAFE_INTEGER } },
    ];
    for (const item of invalid) expect(() => resolve("read", [item])).toThrow();
  });

  it("points misplaced page options to the nested field without executing another reader", () => {
    const selection = { kind: "page", page: 1 };
    const misplaced = /Omit includeImage.*inside selection.*mode=document/;
    expect(() => resolve("read", [{ ...page, selection, includeImage: true }])).toThrow(misplaced);
    expect(() => resolve("read", [{ ...page, selection: { ...selection, includeImage: true }, includeImage: false }])).toThrow(misplaced);
    expect(resolve("read", [{ ...page, selection }])[0]).toMatchObject({ name: "read_document",
      input: { selection: { includeImage: false } } });
    expect(() => resolve("read", [{ ...page, selection: { kind: "sheet", rowCount: 100, columnCount: 20 } }])).toThrow(/500 cells/);
  });

  it("takes a misplaced includeImage that asks for no image", () => {
    const selection = { kind: "page", page: 1 };
    const item = { ...page, selection, includeImage: false };
    expect(resolve("read", [item])).toEqual(resolve("read", [{ ...page, selection }]));
    const { selection: _selection, ...whole } = item;
    expect(resolve("read", [whole])).toEqual(resolve("read", [(({ includeImage: _image, ...rest }) => rest)(whole)]));
    expect(item).toHaveProperty("includeImage", false);
  });

  it("records every field of every tool as it runs", () => {
    const samples: Record<string, Record<string, unknown>[]> = {
      read: [{ ...file, offset: 0, limit: 5 }, { ...result, offset: 0, maxChars: 500, query: "x" }, { ...image, maxDimension: 512, maxBytes: 65536 },
        { ...page, selection: { kind: "page", page: 1, textOffset: 0, includeImage: false } },
        { ...page, selection: { kind: "sheet", sheet: 0, rowOffset: 0, columnOffset: 0, rowCount: 5, columnCount: 5 } },
        { ...page, selection: { kind: "info", sheetOffset: 0 } },
        { mode: "entries", path: ".", depth: 1, limit: 5, includeMtime: false }, { mode: "glob", pattern: "*", path: ".", limit: 5 },
        { mode: "grep", pattern: "x", path: ".", include: "*.ts", type: "ts", limit: 5, offset: 0, caseSensitive: true, context: 1, contextBefore: 1,
          contextAfter: 1, multiline: false, outputMode: "content" }],
      write: [{ path: "a", content: "" }], open: [{ path: "a" }], move: [{ ...transfer, overwrite: false }], delete: [{ path: "a" }], copy: [transfer],
      edit: [{ path: "a", edits: [{ ...change, replaceAll: false }] }, { path: "a", edits: [change, { ...change, replaceAll: true }] }],
    };
    for (const tool of fileBatchSchemas(all)) {
      const fields = (tool.inputSchema.properties.items as unknown as { items: { properties: object } }).items.properties;
      expect([...new Set(samples[tool.name].flatMap(item => Object.keys(item)))].sort(), tool.name).toEqual(Object.keys(fields).sort());
      for (const sample of samples[tool.name]) {
        for (const item of [sample, Object.fromEntries(Object.entries(sample).reverse())]) {
          expect(replayed(tool.name, item)).toBe(JSON.stringify({ items: [item] }));
        }
      }
    }
  });

  it("records a read without the misplaced includeImage it ran without", () => {
    const { selection: _selection, ...whole } = page;
    for (const item of [{ ...page, selection: { kind: "page", page: 1 } }, whole]) {
      expect(replayed("read", { ...item, includeImage: false })).toBe(JSON.stringify({ items: [item] }));
    }
  });

  it("tells the model in words when a call cannot be recorded", () => {
    const parent = { id: "parent", name: "read", input: { items: [{ ...file, limit: 5 }] } };
    expect(() => makeFileBatchPart(parent, 0, { name: "read_file", input: { path: file.path } })).toThrow(/^This read call could not be recorded as written, so nothing ran/);
  });

  it("limits a call to one possible visual result, including rendered pages", () => {
    for (const items of [[image, image], [page, image], [page, page]]) {
      const [first, second] = resolve("read", items);
      expect(first?.refused).toBeUndefined();
      expect(second).toEqual({ name: "read", input: items[1], refused: expect.stringMatching(/items\[1\]: .*separate read/) });
    }
    expect(resolve("read", [image, { ...page, selection: { kind: "page", includeImage: false } }])).toHaveLength(2);
  });

  it("keeps the exact target and only accepts overwrite on move", () => {
    expect(resolve("move", [transfer, { ...transfer, overwrite: true }])).toEqual([
      { name: "move_file", input: { ...transfer, overwrite: false } },
      { name: "move_file", input: { ...transfer, overwrite: true } },
    ]);
    expect(resolve("copy", [transfer])).toEqual([{ name: "copy_path", input: transfer }]);
    expect(() => resolve("copy", [{ ...transfer, overwrite: false }])).toThrow();
    for (const [name, target] of [["open", "open_document"], ["delete", "delete_file"], ["write", "write_file"]]) {
      const input = name === "write" ? { path: "a", content: "" } : { path: "a" };
      expect(resolve(name, [input])).toEqual([{ name: target, input }]);
      expect(() => resolve(name, [{ ...input, unknown: true }])).toThrow();
    }
  });

  it("preserves exact text and refuses nested path changes or extra fields", () => {
    const last = { oldText: "two\r\n", newText: "", replaceAll: true };
    const input = { path: "a", edits: [change] };
    expect(resolve("edit", [input, { path: "b", edits: [change, last] }])).toEqual([
      { name: "edit_file", input: { path: "a", ...change, replaceAll: false } },
      { name: "multi_edit", input: { path: "b", replacements: [{ ...change, replaceAll: false }, last] } },
    ]);
    for (const item of [
      { ...input, moveTo: "new" }, { ...input, edits: [] }, { ...input, edits: Array(51).fill(change) },
      { ...input, edits: [{ ...change, path: "b" }] }, { ...input, edits: [change, { ...last, moveTo: "b" }] },
      { ...input, edits: [{ ...change, oldText: "" }] }, { ...input, edits: [{ ...change, replaceAll: 1 }] },
    ]) expect(() => resolve("edit", [item])).toThrow();
  });

  it("keeps a malformed read item apart, and rejects a malformed envelope or change", () => {
    expect(resolve("read", Array(32).fill(file))).toHaveLength(32);
    const mixed = resolve("read", [...Array(31).fill(file), { ...file, unknown: true }]);
    expect(mixed.filter(({ refused }) => refused === undefined)).toHaveLength(31);
    expect(mixed[31]?.refused).toMatch(/^items\[31\]: /);
    expect(() => resolve("delete", [{ path: "a" }, { path: "b", unknown: true }])).toThrow(/items\[1\]/);
    for (const items of [[], [null], [file, null], Array(33).fill(file), new Array(2)]) expect(() => resolve("read", items)).toThrow();
    for (const name of ["apply_patch", "read_file", "constructor"]) expect(() => resolve(name, [file])).toThrow();
    expect(() => resolveFileBatch("read", { items: [file], mode: "file" }, all)).toThrow();
  });

  it("rejects a map key that does not identify its original tool", () => {
    const other = all.get("read_document");
    assert.isDefined(other);
    const mismatched = new Map([["read_file", other]]);
    expect(fileBatchSchemas(mismatched)).toEqual([]);
    expect(() => resolve("read", [file], mismatched)).toThrow();
  });
});
