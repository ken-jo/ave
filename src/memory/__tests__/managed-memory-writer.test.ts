import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager, RETIRED_MEMORY_DIR } from "../memory-manager.js";
import { ManagedMemoryWriter, type MemoryDecisionReviewer, type MemoryRelatedLookup } from "../managed-memory-writer.js";

let dir: string;
let store: MemoryManager;
const project = { projectRoot: "/work/alpha", projectName: "alpha" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-managed-writer-"));
  store = new MemoryManager({ aveDir: dir });
  store.load();
});

afterEach(async () => {
  store.stopPersistentContextWatcher();
  await cleanupTmpDir(dir);
});

function decision(fields: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, action: "ADD", ids: [], title: "", content: "", expiresAt: "", reason: "because", ...fields });
}

function reviewerAnswering(answer: string | ((prompt: string) => string) | Error): MemoryDecisionReviewer & { review: ReturnType<typeof vi.fn> } {
  return {
    review: vi.fn(async (_task: string, prompt: string) => {
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(prompt) : answer;
    }),
  };
}

const save = (title: string, content: string, scope: object = {}, pinned = false) =>
  store.saveMemory(title, content, { ...scope, kind: "fact", source: "user", ...(pinned ? { pinned: true } : {}) }, "user");
const titles = (scope: object = {}) => store.listMemoryEntries(scope).map((entry) => entry.title).sort();

describe("managed memory writer: fallbacks keep the memory", () => {
  it("adds without a model call when no related memory exists", async () => {
    const reviewer = reviewerAnswering(decision({ action: "NOOP" }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "Light roast." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: "no-related" }, usage: { modelCalls: 0 } });
    expect(reviewer.review).not.toHaveBeenCalled();
    expect(titles()).toEqual(["Coffee"]);
  });

  it("adds when no memory manager is bound", async () => {
    await save("Coffee", "The user likes light roast coffee.");
    const outcome = await new ManagedMemoryWriter({ store }).write({ title: "Coffee taste", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: "reviewer-unavailable" } });
    expect(titles()).toEqual(["Coffee", "Coffee taste"]);
  });

  it("adds when the model request fails (network or provider)", async () => {
    await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(new Error("fetch failed"));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee taste", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: "model-failed" }, usage: { modelCalls: 1 } });
    expect(titles()).toEqual(["Coffee", "Coffee taste"]);
  });

  it("adds, with the refusal code, when the answer is invalid", async () => {
    await save("Coffee", "The user likes light roast coffee.");
    const unknownId = "99999999-9999-4999-8999-999999999999";
    for (const [answer, code] of [
      ["sure, add it", "invalid-decision:not-json"],
      [decision({ action: "DELETE", ids: [unknownId] }), "invalid-decision:unknown-id"],
    ] as const) {
      const outcome = await new ManagedMemoryWriter({ store, reviewer: reviewerAnswering(answer) })
        .write({ title: `Coffee ${code}`, content: "Light roast coffee." }, { source: "user" }, "user");
      expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: code } });
    }
    expect(titles()).toHaveLength(3);
  });

  it("adds when the chosen rewrite is refused by the store", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    await save("Taken title", "Something else entirely about coffee.");
    const reviewer = reviewerAnswering(decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Taken title", content: "Dark roast coffee." }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee change", content: "Dark roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD" } });
    expect(outcome.decision.fallback).toMatch(/^apply-failed:/);
    expect(titles()).toEqual(["Coffee", "Coffee change", "Taken title"]);
  });
});

describe("managed memory writer: applied decisions", () => {
  it("NOOP stores nothing and names the memory that holds it", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(decision({ action: "NOOP", ids: [coffee.entry.id] }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee taste", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "unchanged", entry: { id: coffee.entry.id }, decision: { action: "NOOP" } });
    expect(titles()).toEqual(["Coffee"]);
  });

  it("UPDATE rewrites the related memory in place, keeping its id", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Coffee", content: "The user now prefers dark roast coffee." }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee change", content: "Dark roast coffee now." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", saved: { op: "updated", entry: { id: coffee.entry.id } } });
    expect(store.listMemoryEntries().map((entry) => entry.content)).toEqual(["# Coffee\n\nThe user now prefers dark roast coffee.\n"]);
  });

  it("MERGE keeps the first id and retires the others softly", async () => {
    const first = await save("Coffee", "The user likes light roast coffee.");
    const second = await save("Coffee again", "Light roast coffee is the user's choice.");
    const reviewer = reviewerAnswering(decision({ action: "MERGE", ids: [first.entry.id, second.entry.id], title: "Coffee", content: "The user likes light roast coffee." }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee taste", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", retired: [{ entry: { id: second.entry.id } }] });
    expect(titles()).toEqual(["Coffee"]);
    expect(readdirSync(join(dir, "memories", RETIRED_MEMORY_DIR)).some((name) => name.endsWith(second.entry.filename))).toBe(true);
  });

  it("DELETE adds the candidate first, then retires what it supersedes", async () => {
    const old = await save("Vacation", "Vacation starts December 24 for the user.");
    const reviewer = reviewerAnswering(decision({ action: "DELETE", ids: [old.entry.id] }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Vacation moved", content: "Vacation starts December 27 now." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", saved: { op: "created" }, retired: [{ entry: { id: old.entry.id } }] });
    expect(titles()).toEqual(["Vacation moved"]);
    expect(store.selectRelevantMemories("vacation").entries.map((entry) => entry.title)).toEqual(["Vacation moved"]);
  });

  it("never offers or touches another scope's memories", async () => {
    await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering((prompt) => {
      const data = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)) as { existing: unknown[] };
      return data.existing.length === 0 ? decision({}) : decision({ action: "NOOP", ids: ["00000000-0000-4000-8000-000000000000"] });
    });
    // The global coffee memory is visible to a project read, but a project candidate is compared within its project only.
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "Light roast coffee." }, { source: "user", ...project }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { fallback: "no-related" } });
    expect(store.listMemoryEntries(project).filter((entry) => entry.projectRoot)).toHaveLength(1);
  });

  it("drops a cross-scope id from a replacement lookup before the model sees it", async () => {
    const global = await save("Coffee", "The user likes light roast coffee.");
    const lookup: MemoryRelatedLookup = { related: () => store.listMemoryEntries(project) };
    const reviewer = reviewerAnswering(decision({ action: "DELETE", ids: [global.entry.id] }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer, lookup }).write({ title: "Coffee", content: "Dark roast." }, { source: "user", ...project }, "user");
    expect(outcome.decision.fallback).toBe("no-related");
    expect(store.listMemoryEntries()).toHaveLength(1);
  });
});

describe("managed memory writer: pinned memories", () => {
  it("refuses to edit a pinned memory and keeps the candidate", async () => {
    const pinned = await save("Language", "Answer the user in Korean.", {}, true);
    const reviewer = reviewerAnswering(decision({ action: "UPDATE", ids: [pinned.entry.id], title: "Language", content: "Answer in English." }));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Language change", content: "Answer in English." }, { source: "user" }, "user");
    expect(outcome.decision.fallback).toBe("invalid-decision:pinned-target");
    expect(titles()).toEqual(["Language", "Language change"]);
  });

  it("the store refuses to retire a pinned memory even when asked directly", async () => {
    const pinned = await save("Language", "Answer the user in Korean.", {}, true);
    await expect(store.retireMemoryById(pinned.entry.id ?? "", {}, { reason: "stale", decidedBy: "memory-manager" }, "assistant"))
      .rejects.toThrow("pinned memory");
    expect(existsSync(join(dir, "memories", pinned.entry.filename))).toBe(true);
  });
});

describe("soft retirement", () => {
  it("moves the bytes with provenance, keeps history text and excludes the memory everywhere", async () => {
    const note = await save("Old fact", "The office is on the third floor.");
    const before = readFileSync(join(dir, "memories", note.entry.filename), "utf-8");
    const result = await store.retireMemoryById(note.entry.id ?? "", {}, { reason: "moved offices", decidedBy: "memory-manager" }, "assistant");
    expect(readFileSync(join(dir, "memories", "retired", result.retiredFile), "utf-8")).toBe(before);
    const provenance = JSON.parse(readFileSync(join(dir, "memories", "retired", `${result.retiredFile}.json`), "utf-8")) as Record<string, unknown>;
    expect(provenance).toMatchObject({ id: note.entry.id, reason: "moved offices", decidedBy: "memory-manager", title: "Old fact" });
    expect(store.listMemoryEntries()).toEqual([]);
    expect(store.selectRelevantMemories("office floor").entries).toEqual([]);
    expect(store.searchModelVisibleMemories("office")).toEqual([]);
    const history = await import("../memory-history.js");
    const rows = (await new history.MemoryHistory(join(dir, "memories")).read(note.entry.id ?? "")).entries;
    expect(rows.map((row) => row.op)).toEqual(["created", "retired"]);
    expect(rows[1]?.fields?.title).toBe("Old fact");
  });

  it("refuses a memory from another scope", async () => {
    const note = await save("Alpha fact", "Alpha uses pnpm.", project);
    await expect(store.retireMemoryById(note.entry.id ?? "", {}, { reason: "x", decidedBy: "memory-manager" }, "assistant"))
      .rejects.toThrow("memory not found");
  });
});

describe("managed rewrites apply only to what the model saw (review P1, P2, P3)", () => {
  const capture = { v: 1 as const, method: "llm-refined" as const, trigger: "automatic" as const, sourceDigest: "a".repeat(64), capturedAt: "2026-12-21T00:00:00.000Z" };

  it("never rewrites a note the prompt showed cut short: UPDATE falls back to ADD and the long note keeps every byte", async () => {
    const tail = "TAIL-THAT-THE-MODEL-NEVER-SAW";
    const long = await save("Deploy runbook", `${"Step: run the deploy script and wait. ".repeat(20)}${tail}`);
    let prompt = "";
    const reviewer = reviewerAnswering((sent) => {
      prompt = sent;
      return decision({ action: "UPDATE", ids: [long.entry.id], title: "Deploy runbook", content: "Run the deploy script." });
    });
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Deploy runbook step", content: "Run the deploy script and wait." }, { source: "user" }, "user");
    expect(prompt).toContain('"partial":true');
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: "invalid-decision:partial-target" } });
    expect(store.listMemoryEntries().find((entry) => entry.id === long.entry.id)?.content).toContain(tail);
  });

  it.each(["edit", "pin", "delete"] as const)("does not turn a rejected same-title UPDATE into a second write after a concurrent %s", async change => {
    const first = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering("unused");
    reviewer.review.mockImplementationOnce(async () => {
      if (change === "delete") await store.deleteMemoryById(first.entry.id ?? "", {}, "user");
      else await save("Coffee", "The user now likes dark roast coffee.", {}, change === "pin");
      return decision({ action: "UPDATE", ids: [first.entry.id], title: "Coffee", content: "Light roast, no sugar." });
    });
    await expect(new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "No sugar in coffee." },
      { source: "capture", capture }, "capture")).rejects.toThrow(/memory changed|pinned memory|memory not found/);
    const active = store.listMemoryEntries();
    expect(active).toHaveLength(change === "delete" ? 0 : 1);
    if (change !== "delete") expect(active[0]).toMatchObject({
      id: first.entry.id, content: expect.stringContaining("dark roast"), source: "user",
      ...(change === "pin" ? { pinned: true } : {}),
    });
  });

  it("does not apply a project UPDATE after the user moved its target to global", async () => {
    const original = "The user likes light roast coffee.";
    const first = await save("Coffee", original, project);
    const reviewer = reviewerAnswering("unused");
    reviewer.review.mockImplementationOnce(async () => {
      await store.updateMemoryById(first.entry.id ?? "", "Coffee", original, { ...project, source: "user", scope: "global" }, "user");
      return decision({ action: "UPDATE", ids: [first.entry.id], title: "Coffee", content: "No sugar." });
    });
    await expect(new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "No sugar in coffee." },
      { ...project, source: "assistant" }, "assistant")).rejects.toThrow("memory changed since the decision");
    expect(store.listMemoryEntries()).toMatchObject([{ id: first.entry.id, content: expect.stringContaining(original) }]);
  });

  it.each(["pinned", "partial"] as const)("never overwrites a %s same-title target via an invalid decision", async protection => {
    const text = protection === "partial" ? "Light roast coffee. ".repeat(40).trim() : "Light roast coffee.";
    const first = await save("Coffee", text, {}, protection === "pinned");
    const reviewer = reviewerAnswering(decision({ action: "UPDATE", ids: [first.entry.id], title: "Coffee", content: "No sugar." }));
    await expect(new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "No sugar in coffee." },
      { source: "assistant" }, "assistant")).rejects.toThrow("title-conflict");
    expect(store.listMemoryEntries()).toMatchObject([{ id: first.entry.id, content: expect.stringContaining(text) }]);
  });

  it.each(["edit", "delete", "replace", "move"] as const)("revalidates a NOOP holder after a concurrent %s", async change => {
    const first = await save("Coffee", "The user likes light roast coffee.", project);
    const id = first.entry.id ?? "";
    const reviewer = reviewerAnswering("unused");
    reviewer.review.mockImplementationOnce(async () => {
      if (change === "edit") await save("Coffee", "Dark roast coffee.", project);
      else if (change === "move") {
        await store.updateMemoryById(id, "Coffee", "The user likes light roast coffee.", { ...project, source: "user", scope: "global" }, "user");
      } else {
        await store.deleteMemoryById(id, project, "user");
        if (change === "replace") await save("Coffee", "The user likes light roast coffee.", project);
      }
      return decision({ action: "NOOP", ids: [id] });
    });
    await expect(new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee preference", content: "Light roast coffee." },
      { source: "assistant", ...project }, "assistant")).rejects.toThrow("memory changed since the decision");
    const active = store.listMemoryEntries(project);
    expect(active).toHaveLength(change === "delete" ? 0 : 1);
    if (change === "edit") expect(active[0]?.content).toContain("Dark roast");
    if (change === "replace") expect(active[0]?.id).not.toBe(id);
    if (change === "move") expect(active[0]?.projectRoot).toBeUndefined();
  });

  it.each(["ADD", "DELETE"] as const)("refuses a managed %s on an occupied title before retiring any note", async action => {
    const first = await save("Coffee", "Light roast coffee.", {}, true);
    const other = await save("Sweetener", "Sugar in coffee.");
    const reviewer = reviewerAnswering(decision({ action, ids: action === "DELETE" ? [other.entry.id] : [] }));
    await expect(new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee", content: "No sugar in coffee." },
      { source: "assistant" }, "assistant")).rejects.toThrow("title-conflict");
    expect(titles()).toEqual(["Coffee", "Sweetener"]);
    expect(store.listMemoryEntries().find(row => row.id === first.entry.id)?.content).toContain("Light roast");
  });

  it("refuses a rewrite when the note changed after the decision was requested", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(() => decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Coffee", content: "Light roast, no sugar." }));
    reviewer.review.mockImplementationOnce(async () => {
      await store.updateMemoryById(coffee.entry.id ?? "", "Coffee", "The user now likes dark roast coffee.", { source: "user" }, "user");
      return decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Coffee", content: "Light roast, no sugar." });
    });
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee sugar", content: "No sugar in coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ decision: { action: "ADD", fallback: "apply-failed:updateMemoryById: memory changed since the decision" } });
    expect(store.listMemoryEntries().find((entry) => entry.id === coffee.entry.id)?.content).toContain("dark roast");
  });

  it("re-checks pinned at write time: a note pinned while the model answered is not rewritten", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering("unused");
    reviewer.review.mockImplementationOnce(async () => {
      await save("Coffee", "The user likes light roast coffee.", {}, true);
      return decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Coffee", content: "Light roast, no sugar." });
    });
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee sugar", content: "No sugar in coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ decision: { action: "ADD", fallback: "apply-failed:updateMemoryById: pinned memory" } });
    expect(store.listMemoryEntries().find((entry) => entry.id === coffee.entry.id)?.content).toContain("light roast coffee.");
  });

  it("MERGE retires an absorbed note only while it still holds what the model saw", async () => {
    const first = await save("Coffee", "The user likes light roast coffee.");
    const second = await save("Coffee again", "Light roast coffee is preferred.");
    const reviewer = reviewerAnswering("unused");
    reviewer.review.mockImplementationOnce(async () => {
      await store.updateMemoryById(second.entry.id ?? "", "Coffee again", "Light roast, and oat milk on weekdays.", { source: "user" }, "user");
      return decision({ action: "MERGE", ids: [first.entry.id, second.entry.id], title: "Coffee", content: "The user likes light roast coffee." });
    });
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee roast", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "MERGE" }, retired: [] });
    expect(store.listMemoryEntries().find((entry) => entry.id === second.entry.id)?.content).toContain("oat milk");
  });

  it("keeps a user-written note the user's when an automatic capture is folded into it", async () => {
    const coffee = await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(decision({ action: "UPDATE", ids: [coffee.entry.id], title: "Coffee", content: "The user likes light roast coffee, no sugar." }));
    await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee sugar", content: "No sugar in coffee." }, { source: "capture", capture }, "capture");
    const updated = store.listMemoryEntries().find((entry) => entry.id === coffee.entry.id);
    expect(updated?.source).toBe("user");
    expect(updated?.capture).toBeUndefined();
    expect(updated?.content).toContain("no sugar");
  });

  it("marks a save made while the selected memory manager model is unavailable, so the user is told", async () => {
    const { MemoryManagerModelUnavailableError } = await import("../memory-manager-model-route.js");
    await save("Coffee", "The user likes light roast coffee.");
    const reviewer = reviewerAnswering(new MemoryManagerModelUnavailableError(new Error("System subagent model is unavailable")));
    const outcome = await new ManagedMemoryWriter({ store, reviewer }).write({ title: "Coffee taste", content: "Light roast coffee." }, { source: "user" }, "user");
    expect(outcome).toMatchObject({ status: "saved", decision: { action: "ADD", fallback: "model-failed", managerUnavailable: true } });
    const transient = await new ManagedMemoryWriter({ store, reviewer: reviewerAnswering(new Error("fetch failed")) })
      .write({ title: "Coffee time", content: "Coffee in the morning." }, { source: "user" }, "user");
    expect(transient.decision.managerUnavailable).toBeUndefined();
  });
});
