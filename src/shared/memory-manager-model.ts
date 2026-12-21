import type { LLMSettings } from "../data/settings-store.js";
import type { JudgeModelRef } from "../permissions/judge/judge-settings.js";
import { isSystemSubagentModelRef } from "./system-subagent-model.js";

/**
 * The memory manager model: the system subagent that decides memory writes (add, update, merge, retire, no-op), retires
 * stale notes and harvests candidates before compaction. Stored like the compaction and permission reviewer models: null
 * follows the current chat model and route; an explicit choice keeps its destination identity and is never replaced by chat.
 */
export function isMemoryManagerModelSelection(value: unknown): value is JudgeModelRef | null {
  return value === null || isSystemSubagentModelRef(value);
}

export function memoryManagerModelSelection(llm: Pick<LLMSettings, "memoryManagerModelSelection">): JudgeModelRef | null {
  return llm.memoryManagerModelSelection ?? null;
}
