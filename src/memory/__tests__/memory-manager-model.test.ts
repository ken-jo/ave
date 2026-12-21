import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { mergeLlmPatch } from "../../data/settings-normalization.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { memoryManagerModelSelection } from "../../shared/memory-manager-model.js";
import { createMemoryManagerOneShotResolver } from "../memory-manager-model-route.js";
import { MemoryReviewerService, type ActiveChatOneShot } from "../memory-reviewer-service.js";
import type { JudgeModelRef } from "../../permissions/judge/judge-settings.js";

const route = systemSubagentRouteIdentity(DEFAULT_SETTINGS.llm, "ollama");
if (!route) throw new Error("Expected an ollama route");
const chosen: JudgeModelRef = { vendor: "ollama", model: "memory-model", route };

describe("memory manager model setting", () => {
  it("defaults to following chat, keeps a full destination, and clears explicitly", () => {
    expect(DEFAULT_SETTINGS.llm.memoryManagerModelSelection).toBeNull();
    const saved = mergeLlmPatch(DEFAULT_SETTINGS.llm, { memoryManagerModelSelection: { ...chosen, model: " memory-model " } }, []);
    expect(memoryManagerModelSelection(saved)).toEqual(chosen);
    // An unrelated save, or a chat provider change, never moves the memory manager.
    expect(memoryManagerModelSelection(mergeLlmPatch(saved, { provider: "openai" }, []))).toEqual(chosen);
    expect(memoryManagerModelSelection(mergeLlmPatch(saved, { memoryManagerModelSelection: null }, []))).toBeNull();
  });

  it("reads a malformed stored value as unset", () => {
    const stored = { ...DEFAULT_SETTINGS.llm, memoryManagerModelSelection: { vendor: "nope", model: 3 } as unknown as JudgeModelRef };
    expect(mergeLlmPatch(stored, {}, []).memoryManagerModelSelection).toBeNull();
  });
});

describe("memory manager model resolution", () => {
  const chat: ActiveChatOneShot = vi.fn(async () => "chat");

  it("follows the chat one-shot when unset", async () => {
    const resolveSelected = vi.fn();
    const resolve = createMemoryManagerOneShotResolver({
      readLlmSettings: () => ({ memoryManagerModelSelection: null }), chatOneShot: () => chat, resolveSelected,
    });
    expect(resolve()).toBe(chat);
    expect(resolveSelected).not.toHaveBeenCalled();
  });

  it("sends a chosen model only to its own destination", async () => {
    const own: ActiveChatOneShot = vi.fn(async () => "own");
    const resolveSelected = vi.fn(async () => own);
    const resolve = createMemoryManagerOneShotResolver({
      readLlmSettings: () => ({ memoryManagerModelSelection: chosen }), chatOneShot: () => chat, resolveSelected,
    });
    await expect(resolve()?.("prompt", { maxTokens: 10 })).resolves.toBe("own");
    expect(resolveSelected).toHaveBeenCalledWith(chosen);
    expect(chat).not.toHaveBeenCalled();
  });

  it("rejects, never substituting chat, when the chosen destination is unavailable", async () => {
    const resolve = createMemoryManagerOneShotResolver({
      readLlmSettings: () => ({ memoryManagerModelSelection: chosen }),
      chatOneShot: () => chat,
      resolveSelected: async () => { throw new Error("System subagent model is unavailable: ollama/memory-model"); },
    });
    await expect(resolve()?.("prompt", {})).rejects.toThrow("unavailable");
    expect(chat).not.toHaveBeenCalled();
  });

  it("routes memory-management tasks to the memory model and the rest to chat", async () => {
    const chatShot = vi.fn<ActiveChatOneShot>(async () => "chat");
    const managerShot = vi.fn<ActiveChatOneShot>(async () => "manager");
    const reviewer = new MemoryReviewerService({ resolveActiveChatOneShot: () => chatShot, resolveMemoryManagerOneShot: () => managerShot });
    for (const task of ["capture", "consolidation", "write-decision", "retirement", "harvest"] as const) {
      await expect(reviewer.review(task, "p")).resolves.toBe("manager");
    }
    for (const task of ["preference", "recap", "skill-improvement"] as const) {
      await expect(reviewer.review(task, "p")).resolves.toBe("chat");
    }
  });
});
