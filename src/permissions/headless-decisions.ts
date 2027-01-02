import type { PermissionDecisionRequest, PermissionPipelineDecision } from "./decision-pipeline.js";

export const NO_APPROVER_MESSAGE = "Nobody can approve this request; do not retry.";

/**
 * Default (`strict`) runs in-folder work without a card in a chat turn the user sent, like Codex workspace-write (owner decisions
 * 2026-12-11: "코덱스에 맞춤", "대화 턴만 (권장)"). A routine turn asks as before, unless a window shows its chat (owner decision 2027-01-01). Without a person it keeps its narrower headless rows (W2 read-only, W3 saved grant), so `strict` stays the
 * tightest headless mode that the unattended extension pin relies on.
 */
function modeRunsInFolderWork(request: PermissionDecisionRequest): boolean {
  return request.mode !== "strict" || (!request.headless && request.unattended === undefined && request.routineTurn !== true);
}

export function decideCheckpointedProjectWrite(request: PermissionDecisionRequest): PermissionPipelineDecision | undefined {
  if (modeRunsInFolderWork(request) && request.fileWrite?.insideProject && request.fileWrite.checkpointAvailable) {
    return { outcome: "allow", reasonCode: "project-write", reason: "The project write can be restored.", requiresCodeCheckpoint: true };
  }
  return undefined;
}

export function decideHeadlessProjectWrite(request: PermissionDecisionRequest): PermissionPipelineDecision {
  const edit = request.fileWrite?.headlessEdit;
  // Allow mode needs no saved grant inside the working folder and the allowed folders (owner decision 2026-12-24).
  if (edit?.targetEligible && (edit.projectGrant !== undefined || request.mode === "allow") && request.ruleAnalysisAsk === undefined && !request.exfiltration && !request.secretRead) {
    const checkpointed = request.unattended === undefined ? decideCheckpointedProjectWrite(request) : undefined;
    if (checkpointed) return checkpointed;
    return edit.projectGrant === undefined
      ? { outcome: "allow", reasonCode: "project-write", reason: "Allow mode edits files in the working and allowed folders." }
      : { outcome: "allow", reasonCode: "standing-project-write-grant", reason: edit.projectGrant, ...(edit.restorable ? { requiresCodeCheckpoint: true as const } : {}) };
  }
  return { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
}

export function isNativeShellRequest(tool: PermissionDecisionRequest["tool"]): boolean {
  return tool.kind === "shell" && tool.source === "builtin" && (tool.name === "bash" || tool.name === "powershell");
}

export function decideContainedShell(request: PermissionDecisionRequest): PermissionPipelineDecision | undefined {
  const shell = request.shell;
  if (!shell?.sandboxed || shell.escalated || shell.unproven || shell.destructive) return undefined;
  if (shell.readOnlyProven) return { outcome: "allow", reasonCode: "read-only-shell", reason: "The sandboxed shell action is proven read-only." };
  if (modeRunsInFolderWork(request) || shell.projectWork) return { outcome: "sandbox-auto", reasonCode: "sandboxed-shell", reason: "The sandbox confines this shell action." };
  return undefined;
}

const nothingHoldsShell = (request: PermissionDecisionRequest): boolean =>
  !request.ruleAnalysisAsk && !request.exfiltration && !request.secretRead && !request.shell?.headlessTargetBlocked;

/** Getting an address or sending a file with nobody there: Default refuses, Auto asks the reviewer, Allow runs. */
export function answersTransferByMode(request: PermissionDecisionRequest): boolean {
  return request.shell?.transfersByMode === true && request.shell.getsOwnAddress !== "written" && request.shell.sandboxed && !request.shell.escalated && nothingHoldsShell(request);
}

export function decideHeadlessContainedShell(request: PermissionDecisionRequest): PermissionPipelineDecision {
  const { shell } = request;
  const decision = !nothingHoldsShell(request) ? undefined : shell?.getsOwnAddress === "written" && shell.sandboxed && !shell.escalated
    ? { outcome: "sandbox-auto" as const, reasonCode: "sandboxed-shell", reason: "The command only gets an address that the user wrote." } : decideContainedShell(request);
  return decision ?? { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
}
