import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { viewContextText } from "./test-helpers.js";

let dir: string;
let store: MemoryManager;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ave-overview-freeze-"));
  store = new MemoryManager({ aveDir: dir });
  store.load();
  await store.saveMemory("Coffee", "The user likes light roast coffee.", { kind: "fact", source: "user" }, "user");
  const written = await store.upsertConsolidatedMemoryIfUnchanged(store.getConsolidationSnapshot(), "The user likes light roast coffee.");
  if (written.status !== "updated") throw new Error("overview not written");
});

afterEach(async () => {
  await cleanupTmpDir(dir);
});

// The overview travels in turn context; keeping the one the conversation started with spares a re-write of the item on
// every save.
describe("long-term memory overview in turn context", () => {
  it("stays byte-stable when a memory is saved mid-session", async () => {
    const builder = new SystemPromptBuilder({ memoryManager: store, toolRegistry: new ToolRegistry() });
    const before = viewContextText(builder, {});
    expect(before).toContain("<ave-long-term-memory-overview>");
    expect(builder.build()).not.toContain("<ave-long-term-memory-overview>");
    await store.saveMemory("Editor", "The user uses Zed.", { kind: "fact", source: "user" }, "user");
    // The overview's sources changed, so a fresh read no longer has one; the session keeps the one it started with.
    expect(store.getPromptLongTermMemoryOverview()).toBe("");
    expect(viewContextText(builder, {})).toBe(before);
  });

  it("drops the overview at once when a memory is deleted", async () => {
    const builder = new SystemPromptBuilder({ memoryManager: store, toolRegistry: new ToolRegistry() });
    expect(viewContextText(builder, {})).toContain("<ave-long-term-memory-overview>");
    const coffee = store.listMemoryEntries().find((entry) => entry.title === "Coffee");
    await store.deleteMemory(coffee?.filename ?? "", {}, "user");
    expect(viewContextText(builder, {})).not.toContain("<ave-long-term-memory-overview>");
  });
});
