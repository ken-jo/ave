import type { PermissionDecisionRequest, PermissionPipelineDecision } from "./decision-pipeline.js";

export const NO_APPROVER_MESSAGE = "Nobody can approve this request; do not retry.";

export function decideStandingProjectWrite(request: PermissionDecisionRequest): PermissionPipelineDecision {
  const grant = request.fileWrite?.standingProjectGrant;
  return grant === undefined
    ? { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE }
    : { outcome: "allow", reasonCode: "standing-project-write-grant", reason: grant };
}

export function isNativeShellRequest(tool: PermissionDecisionRequest["tool"]): boolean {
  return tool.kind === "shell" && tool.source === "builtin" && (tool.name === "bash" || tool.name === "powershell");
}

export function decideContainedShell(request: PermissionDecisionRequest): PermissionPipelineDecision | undefined {
  const shell = request.shell;
  if (!shell?.sandboxed || shell.escalated || shell.unproven || shell.destructive) return undefined;
  if (shell.readOnlyProven) return { outcome: "allow", reasonCode: "read-only-shell", reason: "The sandboxed shell action is proven read-only." };
  if (request.mode !== "strict") return { outcome: "sandbox-auto", reasonCode: "sandboxed-shell", reason: "The sandbox confines this shell action." };
  return undefined;
}

export function decideHeadlessContainedShell(request: PermissionDecisionRequest): PermissionPipelineDecision {
  const decision = !request.ruleAnalysisAsk && !request.exfiltration && !request.secretRead && !request.shell?.headlessTargetBlocked
    ? decideContainedShell(request) : undefined;
  return decision ?? { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
}
