// One name per model-call class, so per-call usage can be grouped by what asked for it.
// Every provider entry point carries one of these; a call that reaches the provider
// without one is recorded under `unclassified`, never folded into a chat round.

export const MODEL_CALL_FUNCTION_IDS = {
  /** A round of a user conversation, side chat or routine run. */
  turn: "ave.turn",
  /** A round of a spawned subagent's own loop. */
  subagent: "ave.subagent",
  /** The tool-less wrap-up request after the round cap. */
  finalize: "ave.finalize",
  /** The rationale-only round the main model answers before a gated tool call. */
  rationale: "ave.rationale",
  /** The reviewer's check of a rationale's scope. */
  rationaleReview: "ave.rationale-review",
  /** The permission reviewer's risk classification. */
  reviewer: "ave.reviewer",
  /** A judge-chain classifier on its own model. */
  judge: "ave.judge",
  /** A question to a decision model. */
  decision: "ave.decision",
  /** The question that picks a conversation's model by task. */
  orchestrator: "ave.orchestrator",
  /** The questions the safety filter asks about a tool result. */
  safetyFilter: "ave.safety-filter",
  /** The approval-sentence selector. */
  selector: "ave.selector",
  /** Memory capture, consolidation, preference refresh and skill-memory review. */
  memoryReview: "ave.memory-review",
  suggestedReplies: "ave.suggested-replies",
  /** The summary request of an LLM compaction. */
  compaction: "ave.compaction",
  /** Work-board daily and weekly reports. */
  workReport: "ave.work-report",
  /** A plugin's host `callLlm`. */
  plugin: "ave.plugin",
  /** The usage dashboard's spending summary. */
  usageSummary: "ave.usage-summary",
  /** A provider call whose caller named no class; a guard test keeps production callers out of it. */
  unclassified: "ave.unclassified",
} as const;

export type ModelCallFunctionId = typeof MODEL_CALL_FUNCTION_IDS[keyof typeof MODEL_CALL_FUNCTION_IDS];

export const MODEL_CALL_FUNCTION_ID_VALUES: readonly ModelCallFunctionId[] = Object.values(MODEL_CALL_FUNCTION_IDS);
