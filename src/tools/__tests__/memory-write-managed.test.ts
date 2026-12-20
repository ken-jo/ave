import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ManagedMemoryWriter } from "../../memory/managed-memory-writer.js";
import type { MemorySaveNotices } from "../../memory/memory-save-notices.js";
import { createMemoryWriteTool } from "../memory-write.js";
import type { ToolExecutionContext } from "../types.js";

const ctx: ToolExecutionContext = { cwd: "", extraAllowedDirectories: [], metadata: { memoryWriteTainted: false } };
let dir: string;
let store: MemoryManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-memory-write-managed-"));
  store = new MemoryManager({ aveDir: dir });
  store.load();
});

afterEach(async () => {
  await cleanupTmpDir(dir);
});

function setup(answer: (prompt: string) => string) {
  const notices = { saved: vi.fn<MemorySaveNotices["saved"]>(() => undefined), skipped: vi.fn<MemorySaveNotices["skipped"]>() };
  const reviewer = { review: vi.fn(async (_task: string, prompt: string) => answer(prompt)) };
  const memoryWriter = new ManagedMemoryWriter({ store, reviewer });
  return { notices, reviewer, tool: createMemoryWriteTool({ memoryManager: store, notices, memoryWriter }) };
}

const decision = (fields: Record<string, unknown>) =>
  JSON.stringify({ v: 1, action: "ADD", ids: [], title: "", content: "", expiresAt: "", reason: "same fact", ...fields });

describe("memory_write through the memory manager", () => {
  it("reports an already-stored memory without writing, and tells the user", async () => {
    const coffee = await store.saveMemory("Coffee", "The user likes light roast coffee.", { source: "user" }, "user");
    const { tool, notices } = setup(() => decision({ action: "NOOP", ids: [coffee.entry.id] }));
    const result = await tool.execute({ title: "Coffee taste", content: "Light roast coffee." }, ctx);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toMatchObject({ saved: false, op: "unchanged", id: coffee.entry.id });
    expect(notices.skipped).toHaveBeenCalledWith(undefined, "already-stored");
    expect(store.listMemoryEntries()).toHaveLength(1);
  });

  it("reports the decision and the memories it retired", async () => {
    const old = await store.saveMemory("Vacation", "Vacation starts December 24.", { source: "user" }, "user");
    const { tool, notices } = setup(() => decision({ action: "DELETE", ids: [old.entry.id], reason: "moved" }));
    const result = await tool.execute({ title: "Vacation moved", content: "Vacation starts December 27." }, ctx);
    expect(JSON.parse(result.output)).toMatchObject({ saved: true, op: "created", decision: "DELETE", retired: [old.entry.id] });
    expect(notices.saved).toHaveBeenCalledOnce();
    // The notice names what the save retired, so its undo can bring it back.
    expect(notices.saved.mock.calls[0]?.[2]).toMatchObject({ retired: [{ entry: { id: old.entry.id, title: "Vacation" } }] });
    expect(store.listMemoryEntries().map((entry) => entry.title)).toEqual(["Vacation moved"]);
  });

  it("tells the user when the selected memory manager model is unavailable", async () => {
    const { MemoryManagerModelUnavailableError } = await import("../../memory/memory-manager-model-route.js");
    await store.saveMemory("Coffee", "The user likes light roast coffee.", { source: "user" }, "user");
    const { tool, notices, reviewer } = setup(() => "unused");
    reviewer.review.mockRejectedValueOnce(new MemoryManagerModelUnavailableError(new Error("unavailable")));
    await tool.execute({ title: "Coffee taste", content: "Light roast coffee." }, ctx);
    expect(notices.saved.mock.calls[0]?.[2]).toMatchObject({ managerUnavailable: true });
  });

  it("runs only after the taint check: a tainted turn never reaches the model", async () => {
    const { tool, reviewer } = setup(() => decision({}));
    const result = await tool.execute({ title: "t", content: "c" }, { ...ctx, metadata: { memoryWriteTainted: true } });
    expect(result.isError).toBe(true);
    expect(reviewer.review).not.toHaveBeenCalled();
  });

  it("an explicit id update goes to the store directly", async () => {
    const coffee = await store.saveMemory("Coffee", "The user likes light roast coffee.", { source: "user" }, "user");
    const { tool, reviewer } = setup(() => decision({}));
    const result = await tool.execute({ id: coffee.entry.id, title: "Coffee", content: "Dark roast now." }, ctx);
    expect(JSON.parse(result.output)).toMatchObject({ saved: true, op: "updated", id: coffee.entry.id });
    expect(reviewer.review).not.toHaveBeenCalled();
  });
});
