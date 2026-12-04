import { isRecord } from "../shared/is-record.js";
import { MAX_ROUTINE_FAILURE_REASON_LENGTH, type RoutineRun } from "../shared/routines-types.js";
import { isTemplateId } from "../work-board/template-graph.js";

export function validTemplateSkip(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const skip = value as Record<string, unknown>;
  if (skip.code === "run-unsettled" || skip.code === "attachment-replaced") return skip.tool === undefined;
  if (skip.code !== "outward-effect-tool" && skip.code !== "tool-effect-unknown") return false;
  const tool = skip.tool as Record<string, unknown> | undefined;
  return tool != null && typeof tool.name === "string" && tool.name.length > 0 && tool.name.length <= 500
    && typeof tool.stageId === "string" && isTemplateId(tool.stageId)
    && (tool.collection === "tools" || tool.collection === "mcpReadOnlyTools"
      || tool.collection === "mcpGenerationTools" || tool.collection === "pluginGenerationTools");
}

export function isValidStoredRun(value: unknown, routineId: unknown): value is RoutineRun {
  if (!isRecord(value) || typeof value.routineId !== "string") return false;
  const run = value as unknown as RoutineRun;
  if (run.routineId !== routineId || !(typeof run.firedAt === "string" && Number.isFinite(Date.parse(run.firedAt)))
    || (run.sessionId !== undefined && typeof run.sessionId !== "string")
    || (run.owningChatId != null && (typeof run.owningChatId !== "string" || run.owningChatId.length === 0))) return false;
  if (run.status === "failed") {
    if (run.reason !== undefined && (typeof run.reason !== "string" || run.reason.length > MAX_ROUTINE_FAILURE_REASON_LENGTH)) return false;
  } else if (run.status === "skipped") {
    if (run.reason?.code !== "chat-busy" && run.reason?.code !== "plugins-missing" && !validTemplateSkip(run.reason)) return false;
  } else if (run.status !== "done") return false;
  const m = run.metrics;
  if (m === undefined) return true;
  if (!m || !(typeof m.startedAt === "string" && Number.isFinite(Date.parse(m.startedAt))) || !Number.isFinite(m.durationMs) || m.durationMs < 0) return false;
  return m.tokens === undefined || (m.tokens !== null && [m.tokens.input, m.tokens.output, m.tokens.total].every((n) => Number.isFinite(n) && n >= 0));
}
