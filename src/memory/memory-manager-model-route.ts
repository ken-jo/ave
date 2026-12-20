import type { LLMSettings } from "../data/settings-store.js";
import type { JudgeModelRef } from "../permissions/judge/judge-settings.js";
import { memoryManagerModelSelection } from "../shared/memory-manager-model.js";
import type { ActiveChatOneShot } from "./memory-reviewer-service.js";

export interface MemoryManagerRouteDeps {
  readLlmSettings: () => Pick<LLMSettings, "memoryManagerModelSelection">;
  /** The current chat one-shot, used only when no memory manager model is chosen. */
  chatOneShot: () => ActiveChatOneShot | null | undefined;
  /** Builds a one-shot on the saved destination; rejects when that destination is unavailable. */
  resolveSelected: (model: JudgeModelRef) => Promise<ActiveChatOneShot>;
}

/**
 * Resolve the memory manager's one-shot at call time, the way the permission reviewer and compaction models resolve:
 * an unset choice follows the chat route; a saved choice goes only to its own destination and, when that destination is
 * unavailable, the call rejects instead of falling back to chat. Callers treat the rejection as an unavailable provider.
 */
export function createMemoryManagerOneShotResolver(deps: MemoryManagerRouteDeps): () => ActiveChatOneShot | null {
  return () => {
    const selected = memoryManagerModelSelection(deps.readLlmSettings());
    if (!selected) return deps.chatOneShot() ?? null;
    return async (prompt, options) => {
      const oneShot = await deps.resolveSelected(selected);
      return oneShot(prompt, options);
    };
  };
}
