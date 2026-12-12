import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import { INVALID_MANAGED_AGENTS_MARKER_CASES } from "../../../__tests__/support/managed-agents-marker-fixtures.js";
import { useTempPaths as registerTempPaths } from "../../../__tests__/test-helpers.js";
import { AVE_HOME_INPUT_MAX_BYTES } from "../../../shared/ave-home-trust.js";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { invokeAppIpcHandler } from "./test-helpers.js";
import { registerHomeDocsHandlers } from "../home-docs.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
  },
}));

const fixture = registerTempPaths("ave-home-docs-", "AGENTS.md");
let path: string;

beforeEach(() => {
  path = fixture();
  vi.stubEnv("AVE_HOME", dirname(path));
  handlers.clear();
});

afterEach(() => vi.unstubAllEnvs());

it("rescans skill and role-prompt offers with paths and display labels", async () => {
  registerHomeDocsHandlers();
  const list = () => invokeAppIpcHandler(handlers, CHANNELS.homeDocs.upgradeMarkersList);
  expect(await list()).toEqual({ markers: [] });
  const home = dirname(path);
  for (const [dir, file] of [["skills", "report.md"], ["prompts", "summarizer.md"]] as const) {
    mkdirSync(join(home, dir));
    writeFileSync(join(home, dir, `${file}.new`), "packaged v2");
  }
  expect(await list()).toEqual({
    markers: [
      {
        markerPath: join("prompts", "summarizer.md.new"),
        sourcePath: join("prompts", "summarizer.md"),
        markerDisplayPath: "~/.ave/prompts/summarizer.md.new",
        sourceDisplayPath: "~/.ave/prompts/summarizer.md",
      },
      {
        markerPath: join("skills", "report.md.new"),
        sourcePath: join("skills", "report.md"),
        markerDisplayPath: "~/.ave/skills/report.md.new",
        sourceDisplayPath: "~/.ave/skills/report.md",
      },
    ],
  });
});

it("refuses editor text whose UTF-8 bytes exceed the home document limit", async () => {
  writeFileSync(path, "# Original");
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  const draft = "한".repeat(Math.floor(AVE_HOME_INPUT_MAX_BYTES / 3) + 1);
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, draft))
    .toEqual({ ok: false, error: "agents-doc-too-large" });
  expect(readFileSync(path, "utf8")).toBe("# Original");
});

it("refuses a stale editor baseline and keeps the newer file", async () => {
  writeFileSync(path, "# Original");
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  writeFileSync(path, "# Concurrent edit");
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, "# Editor draft"))
    .toEqual({ ok: false, error: "agents-doc-changed" });
  expect(readFileSync(path, "utf8")).toBe("# Concurrent edit");
});

it("preserves normalized unchanged bytes and refreshes the cache after a save", async () => {
  const original = "\ufeff# Start\r\nOld\r\nUntouched\nLast";
  writeFileSync(path, original);
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  const before = statSync(path, { bigint: true });

  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, "# Start\nOld\nUntouched\nLast"))
    .toEqual({ ok: true, document: read.document });
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);

  const expected = "\ufeff# Start\r\nNew\r\nUntouched\nLast";
  const updated = await memory.updateAgentsMdIfUnchanged(read.document.baseline, "# Start\nNew\nUntouched\nLast");
  expect(updated).toMatchObject({ ok: true, document: { text: expected } });
  expect(readFileSync(path, "utf8")).toBe(expected);
  expect(memory.getAgentsMd()).toBe(expected);
});

it("allows an unmarked save but refuses malformed markers", async () => {
  writeFileSync(path, "<!-- AVE:BEGIN MANAGED build=1.2.3 -->\nAve rules\n<!-- AVE:END MANAGED -->\nMy text");
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, "<!-- AVE:END MANAGED -->"))
    .toEqual({ ok: false, error: "agents-doc-invalid-markers" });
  expect(readFileSync(path, "utf8")).toBe(read.document.text);
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, "My text"))
    .toMatchObject({ ok: true, document: { text: "My text" } });
});

it("refuses a Roles save with mixed closing delimiters and preserves the file bytes", async () => {
  const begin = "<!-- AVE:BEGIN MANAGED build=1.2.3 -->";
  const end = "<!-- AVE:END MANAGED -->";
  const original = Buffer.from(`\ufeff${begin}\r\nAve rules\r\n${end}\r\nMy text 한글`);
  writeFileSync(path, original);
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  const draft = `${begin}\nAve rules\n ${end}\nMy text 한글\n${end}`;
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, draft))
    .toEqual({ ok: false, error: "agents-doc-invalid-markers" });
  expect(readFileSync(path)).toEqual(original);
});

it.each(INVALID_MANAGED_AGENTS_MARKER_CASES)("refuses invalid marker text (%s) in a Roles draft and keeps the file bytes", async (_shape, draft) => {
  const original = Buffer.from("\ufeff# User instructions\r\n기존 내용");
  writeFileSync(path, original);
  const memory = new MemoryManager({ aveDir: dirname(path) });
  const read = memory.getAgentsMdEditorDocument();
  if (!read.ok) throw new Error("Could not read the editor fixture");
  expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, draft))
    .toEqual({ ok: false, error: "agents-doc-invalid-markers" });
  expect(readFileSync(path)).toEqual(original);
});
