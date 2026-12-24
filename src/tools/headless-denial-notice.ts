import { t } from "../i18n/index.js";
import { decidePermission, isProjectFileEdit, NO_APPROVER_MESSAGE, permissionFloorCode, type PermissionDecisionRequest } from "../permissions/decision-pipeline.js";
import type { HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import { isNativeShellRequest } from "../permissions/headless-decisions.js";
import { shellExecutionEnvironmentNotices } from "../shared/shell-execution-environment.js";
import type { ToolSource } from "./types.js";

type Refused = { readonly pipelineRequest?: PermissionDecisionRequest; /** Set where the call was refused for its folder. */ readonly outsideFolders?: true };

/** What a person would have been asked about: the same pipeline, answered as if one were here. */
function unansweredQuestion(refused: Refused | undefined): { code: string; reason: string } | undefined {
  const request = refused?.pipelineRequest;
  if (refused?.outsideFolders && !request?.floor) return { code: "project-escape", reason: "The target is outside the working and allowed folders." };
  if (!request) return undefined;
  if (request.floor) return { code: request.floor.code, reason: request.floor.reason };
  const attended = decidePermission({ ...request, headless: false });
  return attended.outcome === "allow" || attended.outcome === "sandbox-auto" || attended.reason === NO_APPROVER_MESSAGE ? undefined : { code: attended.reasonCode, reason: attended.reason };
}

/** For the model: the refusal with its cause. The turn goes on, so it can take another way. */
export function unansweredRefusal(message: string, refused: Refused | undefined): string {
  const question = unansweredQuestion(refused);
  const cause = question === undefined ? "without a person this action needs a saved rule or project approval."
    : question.code === "other-principal" ? "this turn holds content the user did not write (a file, a page, an extension or another agent), and the action needs a person then."
      : question.reason;
  return `${message} Cause: ${cause} The turn goes on: do it another way, or say what is missing.`;
}

export function headlessNoApproverNotice(name: string, source: ToolSource = "builtin", fallback?: string): string {
  if (isNativeShellRequest({ name, source, kind: "shell" })) return t("be_executor.headlessShellNoApprover");
  if (isProjectFileEdit({ name, source })) return t("be_executor.headlessEditNoApprover");
  return fallback ?? t("be_executor.headlessNoApprover");
}

/** For the person: the same refusal, what caused it, and what can be installed or switched when isolation is missing. */
export function unansweredNotice(name: string, source: ToolSource, refused: Refused | undefined, plan: HostShellExecutionPlanAuditProjection | undefined): string {
  const question = unansweredQuestion(refused);
  const floor = permissionFloorCode(question?.code);
  const cause = floor === "sandbox-unavailable" && plan !== undefined
    ? [...shellExecutionEnvironmentNotices(plan, { sessionOffered: false }), t("be_executor.unansweredIsolationSwitch")]
    : floor === undefined ? [] : [t(`be_executor.unanswered.${floor}`, { reason: question?.reason ?? "" })];
  return [headlessNoApproverNotice(name, source), ...cause].join(" ");
}
