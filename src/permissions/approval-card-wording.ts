import type { TranslateFn } from "../i18n/translate.js";
import { displayHostPath, middleTruncate, revealHiddenCharacters } from "../shared/display-safe-text.js";
import { commandRouteLabel } from "../shared/shell-execution-environment.js";
import type { ApprovalRequest } from "./approval-gate.js";

/** One line per thing a shell command does that made the host ask. Up to three names, each escaped and cut; a file in the working directory is shown from there. */
export function shellAskReasonText(
  { code, names, more }: NonNullable<ApprovalRequest["shellReasons"]>[number], cwd: string | undefined, translate: TranslateFn,
): string {
  const whole = (value = "") => revealHiddenCharacters(value, { lineBreaks: true });
  const listed = (name: (value: string) => string = (value) => value) => names === undefined ? undefined
    : [...names.map((value) => middleTruncate(revealHiddenCharacters(name(value), { lineBreaks: true }))), ...(more ? ["…"] : [])].join(", ");
  switch (code) {
    case "secret-read": {
      const file = listed((name) => fromWorkingDirectory(displayHostPath(name), displayHostPath(cwd ?? "").replace(/[\\/]+$/u, "")));
      return file === undefined ? translate("toolApprovalDialog.reasonSecretRead") : translate("toolApprovalDialog.reasonSecretReadFile", { file });
    }
    case "protected-path": return protectedPathReason(listed((name) => protectedEntryName(name, translate)), translate);
    case "uncertain-target": {
      const target = listed();
      return target === undefined ? translate("toolApprovalDialog.reasonUncertainTarget") : translate("toolApprovalDialog.reasonUncertainTargetNamed", { target });
    }
    // Where a new repository goes is shown uncut.
    case "repository-clone": return translate("toolApprovalDialog.reasonRepositoryClone", { source: whole(names?.[0]), folder: whole(names?.[1]) });
    case "repository-create": return translate("toolApprovalDialog.reasonRepositoryCreate", { folder: whole(names?.[0]) });
    case "critical-delete": return translate("toolApprovalDialog.reasonCriticalDelete", { path: whole(displayHostPath(names?.[0] ?? "")) });
    case "drive-removal": return translate("toolApprovalDialog.reasonDriveRemoval");
    case "project-escape": return translate("toolApprovalDialog.reasonProjectEscapeShell");
  }
}

// Only a drive path ignores case.
function fromWorkingDirectory(path: string, root: string): string {
  const folded = (value: string) => /^[a-z]:/iu.test(root) ? value.toLowerCase() : value;
  const inside = root !== "" && /[\\/]/u.test(path.charAt(root.length)) && folded(path.slice(0, root.length)) === folded(root);
  return inside ? path.slice(root.length + 1) : path;
}

function protectedEntryName(entry: string, translate: TranslateFn): string {
  return entry === "application-home" ? translate("toolApprovalDialog.protectedEntryApplicationHome")
    : entry === "runtime-settings-file" ? translate("toolApprovalDialog.protectedEntryRuntimeSettings") : entry;
}

function protectedPathReason(entry: string | undefined, translate: TranslateFn): string {
  if (entry === undefined) return translate("toolApprovalDialog.reasonProtectedPathGeneric");
  return translate("toolApprovalDialog.reasonProtectedPath", { entry: revealHiddenCharacters(protectedEntryName(entry, translate), { lineBreaks: true }) });
}

/** An extension's host-mediated effect: its kind, and where it lands (the method, and its target when it names one). */
function pluginEffect(args: unknown): { effect: string; where: string } {
  const fields = typeof args === "object" && args !== null ? args as { effect?: unknown; methodPath?: unknown; target?: unknown } : {};
  const method = typeof fields.methodPath === "string" ? fields.methodPath : "";
  return {
    effect: typeof fields.effect === "string" ? fields.effect : "",
    where: typeof fields.target === "string" && fields.target ? `${method} → ${fields.target}` : method,
  };
}

/** The host's reason for asking, worded from its code. A protected entry is a list name (`.git`) or one of two host namespaces. */
export function approvalAskReason(
  request: Pick<ApprovalRequest, "reason" | "reasonCode" | "reasonDetail" | "target" | "targetAbsent" | "shellReasons" | "executionCwd" | "sourcePluginId" | "approvalScope" | "args">,
  translate: TranslateFn,
): string | null {
  const shellReason = request.shellReasons?.[0];
  if (shellReason && (request.reasonCode === "secret-read" || request.reasonCode === "protected-path" || request.reasonCode === "project-escape")) {
    return shellAskReasonText(shellReason, request.executionCwd, translate);
  }
  switch (request.reasonCode) {
    // The floor covers a link that leads out and an operand that walks out with parent segments; only the first has a second location.
    case "project-escape": return translate(request.target?.canonicalPath ? "toolApprovalDialog.reasonProjectEscape" : "toolApprovalDialog.reasonProjectEscapeOperand");
    case "secret-read": return translate("toolApprovalDialog.reasonSecretRead");
    // A write where no file is yet creates one; "change" would contradict the card title.
    case "file-write": return translate(request.targetAbsent === true ? "toolApprovalDialog.reasonFileCreate" : "toolApprovalDialog.reasonFileWrite");
    case "shell-analysis-limit": return translate("toolApprovalDialog.reasonShellAnalysisLimit");
    case "other-principal": return translate("toolApprovalDialog.reasonOtherPrincipal");
    case "shell-approval": return translate("toolApprovalDialog.reasonShellApproval");
    case "network-approval": return translate("toolApprovalDialog.reasonNetworkApproval");
    case "external-tool": return translate("toolApprovalDialog.reasonExternalTool");
    case "exfiltration-guardrail": return translate("toolApprovalDialog.reasonExfiltration");
    case "manual-rerun": return translate("toolApprovalDialog.reasonManualRerun");
    case "automation-paused": return translate("toolApprovalDialog.reasonAutomationPaused");
    case "review-required": return translate("toolApprovalDialog.reasonReviewRequired");
    case "reviewer-human-required": return translate("toolApprovalDialog.reasonReviewerHumanRequired");
    case "rule-analysis-ask": return translate("toolApprovalDialog.reasonRuleAnalysisAsk");
    case "destination-rule-ask": return translate("toolApprovalDialog.reasonDestinationRuleAsk");
    case "sandbox-unavailable": return translate("toolApprovalDialog.reasonSandboxUnavailable");
    // The host reason of a rule ask is the matched rule, not a sentence.
    case "rule-ask": return translate("toolApprovalDialog.reasonRuleAsk", { rule: revealHiddenCharacters(request.reason, { lineBreaks: true }) });
    case "critical-delete": {
      const root = request.reasonDetail?.deletedRoot;
      return root === undefined ? request.reason
        : translate("toolApprovalDialog.reasonCriticalDelete", { path: revealHiddenCharacters(displayHostPath(root), { lineBreaks: true }) });
    }
    case "protected-path": return protectedPathReason(request.reasonDetail?.protectedEntry, translate);
    // An extension's one-off operation and its host-mediated effect: the host text is an English audit literal.
    // A sentence needs both of its names; without one the reason the request carries stands.
    case "plugin-operation": {
      const operation = request.approvalScope?.replace(/^operation:/u, "") ?? "";
      return request.sourcePluginId && operation ? translate("toolApprovalDialog.reasonPluginOperation", {
        extension: revealHiddenCharacters(request.sourcePluginId, { lineBreaks: true }),
        operation: revealHiddenCharacters(operation, { lineBreaks: true }),
      }) : null;
    }
    case "plugin-effect": {
      const { effect, where } = pluginEffect(request.args);
      return request.sourcePluginId && effect && where ? translate("toolApprovalDialog.reasonPluginEffect", {
        extension: revealHiddenCharacters(request.sourcePluginId, { lineBreaks: true }),
        effect: revealHiddenCharacters(effect, { lineBreaks: true }),
        where: revealHiddenCharacters(where, { lineBreaks: true }),
      }) : null;
    }
    // No code, or one that belongs to another card (a user-owned surface's decision): the host's reason text stands.
    default: return null;
  }
}

/** Built-in reads the host performs itself; no OS isolation row applies to them. grep_files runs the pinned ripgrep with host-built arguments. */
const IN_PROCESS_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "view_image", "read_document", "list_files", "glob_files", "grep_files",
]);

export function approvalSandboxSummary(request: ApprovalRequest, t: TranslateFn): { label: string; value: string; testId: string } | null {
  const plan = request.executionPlan;
  const cap = plan?.capability ?? request.sandboxCapability;
  if (!cap && !request.commandRoute && !request.mcpServerIsolated) return null;
  if (!plan && !request.commandRoute && request.source === "builtin" && IN_PROCESS_READ_TOOLS.has(request.toolName)) return null;

  let value: string;
  if (request.commandRoute) {
    value = commandRouteLabel(request.commandRoute, t, { approvalDetail: true });
  } else if (request.mcpServerIsolated) {
    value = t("toolApprovalDialog.sandboxServerIsolated");
  } else if (cap?.kind === "partial") {
    value = t("toolApprovalDialog.sandboxPartial");
  } else if (cap?.kind === "fs-only") {
    value = t("toolApprovalDialog.sandboxFsOnly");
  } else if (cap?.kind === "none") {
    // "Runs with your account" holds for a local host process; an MCP server may run on another machine.
    value = t(request.source === "mcp" ? "toolApprovalDialog.sandboxNoneNeutral" : "toolApprovalDialog.sandboxNone");
  } else if (cap?.confidence === "assumed") {
    value = t("toolApprovalDialog.sandboxUnverified");
  } else if (cap?.kind === "disposable-container") {
    value = t("commandRoute.disposableGuest");
  } else if (
    cap?.confines &&
    !(cap.confines.filesystem && cap.confines.process && cap.confines.network)
  ) {
    // Said in words from the same three marks: what the isolation blocks and what it leaves open.
    const parts = [
      [cap.confines.network, t("toolApprovalDialog.sandboxPartNetwork")],
      [cap.confines.filesystem, t("toolApprovalDialog.sandboxPartFiles")],
      [cap.confines.process, t("toolApprovalDialog.sandboxPartProcess")],
    ] as const;
    // A part is blocked only when the host says exactly that. Anything else that is not "open" is named as partly blocked, so the
    // sentence can never claim more isolation than there is.
    const blocked = parts.filter(([on]) => (on as unknown) !== false)
      .map(([on, name]) => (on as unknown) === true ? name : t("toolApprovalDialog.sandboxPartPartly", { name }));
    const open = parts.filter(([on]) => (on as unknown) === false).map(([, name]) => name);
    const listed = (names: readonly string[]) => names.join(", ") || t("toolApprovalDialog.sandboxPartNone");
    value = t("toolApprovalDialog.sandboxNetworkOnly", { blocked: listed(blocked), open: listed(open) });
  } else {
    value = t("toolApprovalDialog.sandboxActive");
  }
  if (!request.commandRoute && plan?.requiresExplicitUserApproval === true) {
    value += ` · ${t("toolApprovalDialog.allowOnce")}`;
  }
  return {
    label: t("toolApprovalDialog.rowSandbox"),
    value,
    testId: plan ? "tool-approval-execution-plan" : "tool-approval-sandbox",
  };
}
