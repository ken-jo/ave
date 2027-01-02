import { t } from "../i18n/index.js";
import { attendedExplanation, isProjectFileEdit, NO_APPROVER_MESSAGE, permissionFloorCode, type PermissionDecisionRequest } from "../permissions/decision-pipeline.js";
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
  // With a person present, Allow mode can hide why the unattended shell needed approval.
  if (request.headless && request.shell?.headlessExecution && request.shell.sandboxed && request.shell.unproven
    && !request.shell.ordinaryHost && !request.shell.headlessTargetBlocked && request.rules?.ask === undefined
    && !request.manualRerun && !request.unattended && !request.userOwnedSurface && !request.agentBrowser
    && !request.exfiltration && !request.secretRead && isNativeShellRequest(request.tool)) {
    return { code: "unproven-shell", reason: "The host cannot verify the effects of this command before execution." };
  }
  const attended = attendedExplanation(request);
  return attended.outcome === "allow" || attended.outcome === "sandbox-auto" || attended.reason === NO_APPROVER_MESSAGE ? undefined : { code: attended.reasonCode, reason: attended.reason };
}

/** For the model: the refusal with its cause. The turn goes on, so it can take another way. */
export function unansweredRefusal(message: string, refused: Refused | undefined): string {
  if (refused?.pipelineRequest?.sendAlone) return `${message} Send the file in a command of its own, for example: curl -T notes.md https://example.com/`;
  const build = refused?.pipelineRequest?.shell?.buildRefused;
  if (build?.writePaths) {
    return `${message} Cause: this stage may write only to ${build.writePaths.join(", ") || "no file"}, and a build, test or script can write anywhere in the project. Change files there with the file tools, and report that the build needs a stage that may write in the whole project.`;
  }
  if (build) {
    return `${message} Cause: this schedule runs a build, test or script only as a command of its own. Run it without copying or moving files in the same command and without writing its output to a file; its output comes back to you. Change files with the file tools.`;
  }
  const question = unansweredQuestion(refused);
  if (question?.code === "unproven-shell") {
    return `${message} ${question.reason} Use authorized file tools if they can complete and verify the task. If it requires running code, report the blocked step. Switching shells or delegating cannot grant approval.`;
  }
  const tool = refused?.pipelineRequest?.tool;
  const cause = question === undefined ? tool && isProjectFileEdit(tool)
    ? 'a schedule changes files in its project only when the person had "Can change files in this project" on as it was added.'
    : "without a person this action needs a saved rule or project approval."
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
  if (question?.code === "unproven-shell") return t("be_executor.unansweredUnprovenShell");
  const floor = permissionFloorCode(question?.code);
  const cause = floor === "sandbox-unavailable" && plan !== undefined
    ? [...shellExecutionEnvironmentNotices(plan, { sessionOffered: false }), t("be_executor.unansweredIsolationSwitch")]
    : floor === undefined ? [] : [t(`be_executor.unanswered.${floor}`, { reason: question?.reason ?? "" })];
  return [headlessNoApproverNotice(name, source), ...cause].join(" ");
}
