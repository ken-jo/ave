import { isRecord } from "../shared/is-record.js";
import { canonicalWorkflowJson } from "../shared/workflow-template-output.js";
import { isWorktreeSeedFailure } from "../shared/worktree-seed-failure.js";
import { GIT_LFS_SCAN_WARNING, ISOLATION_UNPROVEN_REASONS, MAX_STAGE_TOOLCHAIN_ROOTS, STAGE_REPORT_EVIDENCE_MAX, STAGE_REPORT_WHAT_MAX, STAGE_TOOL_CALLS_REFUSED, WORKSPACE_REFUSALS, type IsolationUnproven, type WorkflowRunRecord } from "../shared/workflow-template-types.js";
import { hasTemplateKeys, parseRequestedOutputDecl, isGraphHash, isStageId, isTemplateId, isTemplateVersion, isWorkspaceGlob, requireTemplate, WorkflowTemplateError } from "./template-graph.js";
import { MAX_LANE_DENIALS_PER_STAGE } from "./workflow/run-budget.js";
const STAGE_STATUSES = ["waiting", "running", "awaiting_gate", "passed", "failed", "cancelled", "rejected"];
function text(value: unknown, max = 2048): value is string { return typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0"); }
/** The host trims a report before storing it, so stored report text is never blank. */
function reportText(value: unknown, max: number): boolean { return text(value, max) && value.trim().length > 0; }
function timestamp(value: unknown): boolean { return text(value, 64) && Number.isFinite(Date.parse(value)); }
function count(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) >= 0; }
function optional(raw: Record<string, unknown>, key: string, valid: (value: unknown) => boolean): boolean { return raw[key] === undefined || valid(raw[key]); }
function list(value: unknown, max: number, valid: (value: unknown) => boolean): value is unknown[] { return Array.isArray(value) && value.length <= max && value.every(valid); }
function ids(value: unknown): boolean { return list(value, 12, isStageId) && value.length > 0 && new Set(value).size === value.length; }
function relativeFile(value: unknown): boolean { return isWorkspaceGlob(value) && !/[*?]/.test(value); }
function files(value: unknown): boolean {
  return list(value, 5000, file => isRecord(file) && relativeFile(file.path) && count(file.size) && isGraphHash(file.sha256))
    && value.reduce<number>((sum, file) => sum + (file as { size: number }).size, 0) <= 512 * 1024 * 1024
    && new Set(value.map(file => (file as { path: string }).path)).size === value.length;
}
function workspace(value: unknown, run: boolean): boolean {
  if (!isRecord(value) || !["git", "folder"].includes(value.kind as string) || !text(value[run ? "runRoot" : "root"])) return false;
  return optional(value, "baseCommit", v => text(v, 128)) && (run
    ? optional(value, "branch", v => text(v, 256)) && optional(value, "outputDir", text)
    : optional(value, "sealCommit", v => text(v, 128)) && optional(value, "manifest", files)
      && optional(value, "gitLfsPointerFiles", flag => flag === true && value.kind === "git")
      && optional(value, "gitLfsScanWarning", warning => warning === GIT_LFS_SCAN_WARNING && value.kind === "git"));
}
function requestedOutput(value: unknown): boolean {
  if (!isRecord(value) || !isTemplateId(value.id) || !isRecord(value.decl) || typeof value.summary !== "string" || value.summary.length > 400 || typeof value.args !== "string" || Buffer.byteLength(value.args, "utf8") > 32 * 1024) return false;
  try { parseRequestedOutputDecl(value.decl); } catch { return false; }
  try { if (canonicalWorkflowJson(JSON.parse(value.args)) !== value.args) return false; } catch { return false; }
  return optional(value, "files", files);
}
function uniqueEntries(value: unknown, max: number, valid: (value: unknown) => boolean): boolean {
  return list(value, max, valid) && new Set(value.map(v => (v as { id: string }).id)).size === value.length;
}
function conflict(value: unknown): boolean {
  return isRecord(value) && isGraphHash(value.conflictHash) && ["merge-conflict", "same-path", "identity-missing", "interrupted"].includes(value.reason as string)
    && list(value.files, 50, file => isRecord(file) && relativeFile(file.path) && ids(file.stageIds))
    && optional(value, "excerpt", v => typeof v === "string" && v.length <= 8192);
}
function joins(value: unknown): boolean {
  return list(value, 12, join => isRecord(join) && isTemplateId(join.joinId) && ids(join.stageIds) && ["integrating", "integrated", "conflict", "rejected"].includes(join.status as string)
    && optional(join, "conflictGeneration", value => typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    && optional(join, "conflict", conflict) && (join.status !== "conflict" || join.conflict !== undefined) && optional(join, "decidedAt", timestamp))
    && new Set(value.map(join => (join as { joinId: string }).joinId)).size === value.length;
}
function seedAttempts(value: unknown, currentAttempt: number): boolean {
  return Array.isArray(value) && value.length <= currentAttempt
    && value.every((entry, index) => hasTemplateKeys(entry, ["attempt", "failures"])
      && typeof entry.attempt === "number" && Number.isInteger(entry.attempt)
      && entry.attempt > (index === 0 ? 0 : value[index - 1].attempt) && entry.attempt <= currentAttempt
      && Array.isArray(entry.failures) && entry.failures.length > 0 && entry.failures.every(isWorktreeSeedFailure));
}

function validStage(value: unknown): boolean {
  if (!isRecord(value) || !isStageId(value.stageId) || !Number.isInteger(value.attempt) || (value.attempt as number) < 1 || (value.attempt as number) > 3 || !STAGE_STATUSES.includes(value.status as string)) return false;
  for (const key of ["startedAt", "endedAt", "childSessionId", "output"]) if (value[key] !== undefined && typeof value[key] !== "string") return false;
  if (typeof value.output === "string" && value.output.length > 48_000) throw new WorkflowTemplateError("invalid-template-run", "Stage output exceeds 48000 characters");
  if (!optional(value, "resultHash", isGraphHash) || "outputHash" in value) return false;
  // A reported failure carries the model's reason, and only a reported failure does.
  if ((value.failure === "reported") !== (value.reportedFailure !== undefined) || (value.reportedFailure !== undefined && value.status !== "failed")
    || !optional(value, "reportedFailure", v => hasTemplateKeys(v, ["what", "evidence"]) && reportText(v.what, STAGE_REPORT_WHAT_MAX)
      && optional(v, "evidence", evidence => reportText(evidence, STAGE_REPORT_EVIDENCE_MAX)))) return false;
  if (!optional(value, "failure", v => ["error", "gate", "interrupted", "denied-tool", "workspace-lost", "workspace-revoked", "budget", "seed", "reported"].includes(v as string))
    || !optional(value, "failureReason", v => value.status === "failed" && (
      (v === STAGE_TOOL_CALLS_REFUSED && value.failure === "error")
      || WORKSPACE_REFUSALS.some(code => v === `reasonCodes.${code}` && value.failure === (code.startsWith("seed") ? "seed" : "error"))))
    || !optional(value, "taint", v => v === "file-content" || v === "agent-message") || !optional(value, "workspace", v => workspace(v, false))
    || !optional(value, "blocked", v => isRecord(v) && ["envelope-missing", "isolation-unproven", "lane-unavailable"].includes(v.code as string) && timestamp(v.at)
      && optional(v, "reason", reason => v.code === "isolation-unproven" && ISOLATION_UNPROVEN_REASONS.includes(reason as IsolationUnproven)))
    || !optional(value, "toolchainReadRoots", v => list(v, MAX_STAGE_TOOLCHAIN_ROOTS, path => text(path, 4096)))
    || !optional(value, "seedAttempts", v => seedAttempts(v, value.attempt as number))
    || !optional(value, "requestedOutputs", v => uniqueEntries(v, 10, requestedOutput))
    || !optional(value, "outputExecutions", v => uniqueEntries(v, 10, e => isRecord(e) && isTemplateId(e.id) && ["pending", "done", "failed", "denied"].includes(e.status as string) && optional(e, "at", timestamp) && optional(e, "detail", d => typeof d === "string" && d.length <= 8192)))
    || !optional(value, "deniedCalls", v => list(v, MAX_LANE_DENIALS_PER_STAGE, call =>
      hasTemplateKeys(call, ["toolName", "code"]) && text(call.toolName, 500)
        && call.code === "outside-envelope"))
    || !optional(value, "usage", v => isRecord(v) && count(v.rounds) && timestamp(v.startedAt) && count(v.denials) && optional(v, "costUsd", c => typeof c === "number" && Number.isFinite(c) && c >= 0))) return false;
  if (value.gate === undefined) return true;
  const g = value.gate;
  if (!isRecord(g) || !optional(g, "judgedBy", v => v === "host" || v === "model")) return false;
  if (g.type === "auto") return typeof g.passed === "boolean" && typeof g.evidence === "string" && typeof g.evaluatedAt === "string";
  return g.type === "human" && ["pending", "approved", "changes_requested", "rejected"].includes(g.status as string)
    && Number.isInteger(g.revision) && (g.revision as number) >= 0
    && (g.note === undefined || typeof g.note === "string") && (g.decidedAt === undefined || typeof g.decidedAt === "string");
}
function stages(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 12 && value.every(validStage) && new Set(value.map(v => v.stageId)).size === value.length;
}
function authority(value: unknown, pin: Record<string, unknown>): boolean {
  if (!isRecord(value) || !isRecord(value.pin)) return false;
  if (value.pin.templateId !== pin.templateId || value.pin.version !== pin.version || value.pin.graphHash !== pin.graphHash) return false;
  return ((value.kind === "local-create-and-run" || value.kind === "tailnet-create-and-run") && optional(value, "projectRoot", text)) || (value.kind === "schedule-attachment" && isTemplateId(value.attachmentId) && timestamp(value.firedAt));
}
/** One entry of the covered run file. Unknown keys are refused, so an entry is either fully understood or left untouched. */
export function assertWorkflowRunRecord(raw: unknown): asserts raw is WorkflowRunRecord {
  const check = (condition: unknown): void => requireTemplate(condition, "invalid-template-run");
  check(hasTemplateKeys(raw, ["runId", "itemId", "pin", "runStartedBy", "startedAt", "stageRuns", "stageJoins", "runWorkspace", "settled"]));
  const run = raw as Record<string, unknown>;
  check(text(run.runId, 256) && Number.isSafeInteger(run.itemId) && (run.itemId as number) > 0 && timestamp(run.startedAt));
  const pin = run.pin;
  check(hasTemplateKeys(pin, ["templateId", "version", "graphHash"]) && isTemplateId(pin.templateId) && isTemplateVersion(pin.version) && isGraphHash(pin.graphHash));
  check(stages(run.stageRuns));
  check(authority(run.runStartedBy, pin as Record<string, unknown>));
  check(optional(run, "runWorkspace", value => workspace(value, true)));
  check(optional(run, "settled", value => hasTemplateKeys(value, ["status", "at"]) && ["completed", "denied", "error", "cancelled"].includes(value.status as string) && timestamp(value.at)));
  if (run.stageJoins !== undefined) {
    check(joins(run.stageJoins));
    const stageIds = new Set((run.stageRuns as { stageId: string }[]).map(stage => stage.stageId));
    check((run.stageJoins as { stageIds: string[] }[]).every(join => join.stageIds.every(id => stageIds.has(id))));
  }
}

const BOARD_RUN_FIELDS = ["runTemplateVersion", "runTemplateGraphHash", "runStartedBy", "pin", "stageRuns", "stageJoins", "runWorkspace", "gate", "resultHash", "outputHash", "templateRunError"];
function without(value: unknown, fields: readonly string[]): unknown {
  if (!isRecord(value)) return value;
  const clean = { ...value };
  for (const field of fields) delete clean[field];
  return clean;
}
/** A board row names its run by runId only: every run field is removed from the row, its run history and its plan approval. */
export function stripBoardRunFields<T>(row: T): T {
  if (!isRecord(row)) return row;
  const clean = without(row, BOARD_RUN_FIELDS) as Record<string, unknown>;
  if (Array.isArray(clean.runHistory)) clean.runHistory = clean.runHistory.map(entry => without(entry, ["templateVersion", "templateGraphHash", "stageRuns"]));
  if (isRecord(clean.planApproval)) clean.planApproval = without(clean.planApproval, ["templateGraphHash"]);
  return clean as T;
}

/** Legacy boards predate templates: their rows keep ordinary item and run history fields only. */
export function stripLegacyBoardTemplateRunFields<T extends { items: unknown[] }>(board: T): T {
  return { ...board, items: board.items.map(row => without(stripBoardRunFields(row), ["templateId"])) };
}
