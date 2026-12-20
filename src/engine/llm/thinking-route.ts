// Kept apart from reasoning-plan.ts, whose planner and vendor tables load with the first turn: compaction, which
// startup loads, needs only this reading of a plan's kind.
import type { ReasoningPlan } from "./reasoning-plan.js";

/**
 * Whether a Claude request's thinking is adaptive: true for adaptive thinking, which runs only on models that keep every
 * prior turn's signed thinking (the prefix-checked ones among them); false for numeric (extended) thinking, which may
 * keep only the last turn's and which the catalog gives to no prefix-checked model; undefined when the plan does not
 * say. Each caller picks the safe side of undefined for its own purpose.
 */
export function claudeThinkingIsAdaptive(kind: ReasoningPlan["kind"] | undefined): boolean | undefined {
  if (kind === "anthropic-adaptive") return true;
  if (kind === "anthropic-numeric") return false;
  return undefined;
}
