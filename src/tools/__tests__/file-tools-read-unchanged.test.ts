// A re-read of a file unchanged since an earlier read_file result that the model still has returns a short pointer to
// that result instead of the same text again. Anything that weakens that proof (other bytes, another window, the earlier
// result gone or stubbed on the wire, no way to look it up) returns the full content.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import { ReadFileTool } from "../file-tools.js";
import { disposeSessionFileReads, fileReadKey, lookupFileRead, sha256Hex } from "../file-read-state.js";
import { TOOL_RESULT_CHUNK_READER_METADATA_KEY } from "../tool-result-chunk.js";

type ToolResultRow = Extract<GenericMessage, { role: "tool_result" }>;

let directory: string;
let rows: ToolResultRow[];
const SESSION = "read-unchanged-session";
const TEXT = Array.from({ length: 40 }, (_, index) => `line ${index + 1} of the module\n`).join("");

type Reader = (id: string) => ToolResultRow | null;
const historyReader: Reader = (id) => rows.find((row) => row.toolUseId === id) ?? null;

function ctx(toolUseId: string, reader: Reader | null) {
  return {
    cwd: directory,
    extraAllowedDirectories: [] as string[],
    metadata: { sessionId: SESSION, toolUseId, ...(reader ? { [TOOL_RESULT_CHUNK_READER_METADATA_KEY]: reader } : {}) },
  };
}

async function read(toolUseId: string, input: { path: string; offset?: number; limit?: number }, reader: Reader | null = historyReader) {
  const result = await new ReadFileTool().execute(input, ctx(toolUseId, reader));
  expect(result.isError).toBe(false);
  rows.push({ role: "tool_result", toolUseId, toolName: "read_file", content: result.output });
  return result;
}

function firstRow(): ToolResultRow {
  const [row] = rows;
  if (!row) throw new Error("no earlier read_file result");
  return row;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ave-read-unchanged-"));
  writeFileSync(join(directory, "module.ts"), TEXT);
  rows = [];
  disposeSessionFileReads(SESSION);
});

afterEach(async () => {
  disposeSessionFileReads(SESSION);
  await cleanupTmpDir(directory);
});

describe("read_file on a file unchanged since an earlier result the model still has", () => {
  it("points at the earlier result instead of sending the text again, and still records the read", async () => {
    const first = await read("toolu_first", { path: "module.ts" });
    expect(first.output).toContain("line 40 of the module");
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.output).not.toContain("line 40 of the module");
    expect(second.output).toContain("toolu_first");
    expect(second.output.length).toBeLessThan(first.output.length / 4);
    expect(second.metadata).toMatchObject({ unchangedSince: "toolu_first", lineCount: 40, totalLines: 40 });
    // The edit gate sees a fresh read of these bytes.
    expect(lookupFileRead(SESSION, await fileReadKey(join(directory, "module.ts")))?.sha256).toBe(sha256Hex(TEXT));
    // A third read points at the result that carries the text, not at the pointer.
    const third = await read("toolu_third", { path: "module.ts" });
    expect(third.metadata).toMatchObject({ unchangedSince: "toolu_first" });
  });

  it("sends the full text when the file changed since the earlier read", async () => {
    await read("toolu_first", { path: "module.ts" });
    writeFileSync(join(directory, "module.ts"), TEXT.replace("line 7 of", "line seven of"));
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.output).toContain("line seven of the module");
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it("sends the full text for another window of the same file", async () => {
    await read("toolu_first", { path: "module.ts" });
    const second = await read("toolu_second", { path: "module.ts", offset: 10, limit: 5 });
    expect(second.output).toContain("line 11 of the module");
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it("sends the full text when the earlier result has left the history", async () => {
    await read("toolu_first", { path: "module.ts" });
    rows = [];
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.output).toContain("line 40 of the module");
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it.each([
    ["stubbed by a host clear", { compactedAt: "2026-12-21T00:00:00.000Z" }],
    ["sent as a size-cap stub", { truncated: { originalLines: 40, originalTokens: 9_000, originalBytes: 36_000, trimmedAt: "2026-12-21T00:00:00.000Z" } }],
    ["already persisted as a stub", { serializedStub: true }],
  ])("sends the full text when the earlier result is %s", async (_label, meta) => {
    await read("toolu_first", { path: "module.ts" });
    rows[0] = { ...firstRow(), meta };
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.output).toContain("line 40 of the module");
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it("sends the full text when the earlier row no longer holds what was shown", async () => {
    await read("toolu_first", { path: "module.ts" });
    rows[0] = { ...firstRow(), content: "something else" };
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it("sends the full text when the execution context cannot look up earlier results", async () => {
    await read("toolu_first", { path: "module.ts" }, null);
    const second = await read("toolu_second", { path: "module.ts" }, null);
    expect(second.output).toContain("line 40 of the module");
    expect(second.metadata?.unchangedSince).toBeUndefined();
  });

  it("keeps a directory-instruction block the loop appended after the shown text", async () => {
    await read("toolu_first", { path: "module.ts" });
    rows[0] = { ...firstRow(), content: `${firstRow().content}\n\n<directory-instructions>\nrules\n</directory-instructions>` };
    const second = await read("toolu_second", { path: "module.ts" });
    expect(second.metadata).toMatchObject({ unchangedSince: "toolu_first" });
  });
});
