import { hasTemplateKeys, isGraphHash, isStageId, isTemplateId, isTemplateVersion } from "./template-graph.js";
import { hasOnlyKeys, isRecord } from "../shared/is-record.js";
import { hasUnsafeDirectiveControlChars } from "../engine/parent-directive.js";
import { MAX_PLAN_NOTE_LENGTH, MAX_STAGE_ATTEMPTS, type StageGateDecideInput, type StageJoinDecideInput, type WorkPlanDecideInput, type WorkPlanDecision } from "../shared/work-board-types.js";
import type { TemplateVersionPin, WorkflowTemplateConfirmInput } from "../shared/workflow-template-types.js";

const PLAN_DECISIONS: readonly WorkPlanDecision[] = ["approve", "reject", "request_changes"];
export const PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const isHash = (value: unknown): value is string => typeof value === "string" && PLAN_HASH_PATTERN.test(value);
const isRunId = (value: unknown): value is string => typeof value === "string" && RUN_ID_PATTERN.test(value);
const isDecision = (value: unknown): value is WorkPlanDecision =>
  typeof value === "string" && PLAN_DECISIONS.includes(value as WorkPlanDecision);
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";

/** Engine-side bound and control check on a supplied decision note; blank-note policy stays with each engine. */
export function noteBoundRefusal(note: string): "note_too_long" | "note_invalid" | null {
  if (note.length > MAX_PLAN_NOTE_LENGTH) return "note_too_long";
  return hasUnsafeDirectiveControlChars(note) ? "note_invalid" : null;
}

export function exactRecord(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  return isRecord(raw) && hasOnlyKeys(raw, keys) ? raw : null;
}

export function parseTemplateConfirmInput(raw: unknown): WorkflowTemplateConfirmInput | null {
  if (!hasTemplateKeys(raw, ["expectedGraphHash", "expectedDraftRevision"])
    || !isGraphHash(raw.expectedGraphHash) || !isTemplateId(raw.expectedDraftRevision)) return null;
  return { expectedGraphHash: raw.expectedGraphHash, expectedDraftRevision: raw.expectedDraftRevision };
}

/** Accept exactly `{ runId, planHash, decision, note? }`; anything else is invalid input, never a partial decision. */
export function parseDecidePlanInput(raw: unknown): WorkPlanDecideInput | null {
  const record = exactRecord(raw, ["runId", "planHash", "decision", "note"]);
  if (!record) return null;
  const { runId, planHash, decision, note } = record;
  if (!isRunId(runId) || !isHash(planHash) || !isDecision(decision) || !isOptionalString(note)) return null;
  return { runId, planHash, decision, ...(note !== undefined ? { note } : {}) };
}

/** Accept exactly `{ runId, stageId, attempt, resultHash, outputHash?, decision, note? }`; never a partial decision. */
export function parseDecideStageInput(raw: unknown): StageGateDecideInput | null {
  const record = exactRecord(raw, ["runId", "stageId", "attempt", "resultHash", "outputHash", "decision", "note"]);
  if (!record) return null;
  const { runId, stageId, attempt, resultHash, outputHash, decision, note } = record;
  if (!isRunId(runId) || !isStageId(stageId) || !isStageAttempt(attempt) || !isHash(resultHash)) return null;
  if ((outputHash !== undefined && !isHash(outputHash)) || !isDecision(decision) || !isOptionalString(note)) return null;
  return { runId, stageId, attempt, resultHash, decision, ...(outputHash !== undefined ? { outputHash } : {}), ...(note !== undefined ? { note } : {}) };
}

export function isStageAttempt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_STAGE_ATTEMPTS;
}

/** The conflict and generation the user saw. */
export function parseJoinBinding(record: Record<string, unknown> | null): Omit<StageJoinDecideInput, "decision"> | null {
  if (!record) return null;
  const { runId, joinId, conflictHash, generation } = record;
  if (!isRunId(runId) || !isTemplateId(joinId) || !isHash(conflictHash)
    || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return null;
  return { runId, joinId, conflictHash, generation };
}

/** The exact pin and project the user chose for Create and run. */
export function parseTemplateRunTuple(raw: unknown): { pin: TemplateVersionPin; projectRoot?: string } | null {
  const record = exactRecord(raw, ["templateId", "version", "graphHash", "projectRoot"]);
  if (!record || !isTemplateId(record.templateId) || !isTemplateVersion(record.version) || !isGraphHash(record.graphHash)) return null;
  if (record.projectRoot !== undefined && (typeof record.projectRoot !== "string" || record.projectRoot.length === 0)) return null;
  return { pin: { templateId: record.templateId, version: record.version, graphHash: record.graphHash }, ...(record.projectRoot !== undefined ? { projectRoot: record.projectRoot } : {}) };
}
