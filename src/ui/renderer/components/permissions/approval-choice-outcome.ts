import type { ApprovalMemoryScope } from "../../../../shared/permissions-events.js";
import { displayHostPath, revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { maskSensitiveData } from "../../../../shared/dlp.js";
import { formatRuleSpecifier, isOfferedGitBashRule, isShellRuleForDialect, matchesWebFetchHost, normalizeRuleSpecifierInput, parseRuleSpecifier } from "../../../../permissions/rules/rule-specifier.js";
import type { ApprovalRequest } from "../../types.js";
import { networkAnswer, shellRuleSaveFor, type ApprovalCardChoice, type ApprovalDecisionModel } from "./approval-decision.js";

type Lifetime = "one-connection" | "invocation" | "conversation" | "run" | "project" | "everywhere" | "pending";
type Destination = { readonly kind: "destination"; readonly host: string; readonly port: number; readonly network: "public" | "local" | "unverified"; readonly directAsk?: true };
type Subject =
  | { readonly kind: "exact"; readonly tool: string; readonly target?: string }
  | { readonly kind: "folder"; readonly path: string }
  | { readonly kind: "command" }
  | { readonly kind: "shell-floor" }
  | { readonly kind: "memory"; readonly scope: ApprovalMemoryScope; readonly tools: string; readonly site: boolean }
  | Destination
  | { readonly kind: "rule"; readonly pattern: string; readonly target: "command"; readonly gitBash?: "exact" | "prefix" }
  | { readonly kind: "rule"; readonly pattern: string; readonly target: "network"; readonly destination: { readonly host: string; readonly port?: number; readonly subdomains: boolean }; readonly requested: Destination };

export interface ChoiceOutcome {
  readonly action: "allow" | "deny";
  readonly lifetime: Lifetime;
  readonly subject: Subject;
  readonly persisted: boolean;
  readonly reason?: "one-time" | "in-memory" | "homeFolderRefused" | "hostValidation" | "invalidDraft";
  readonly project?: string;
  readonly readjudicate?: true;
  /** An edited allow can save a public rule and also grant the requested destination for this invocation. */
  readonly invocationGrant?: Destination;
  /** A rule may be offered in the editor even when the current answer keeps only the exact target. */
  readonly rule?: {
    readonly pattern: string;
    readonly edited: boolean;
    readonly requiresHostMatch?: true;
    readonly warningKey?: string;
  };
}

export interface ChoiceOutcomeCard {
  readonly model: ApprovalDecisionModel;
  readonly request: Pick<ApprovalRequest, "toolName" | "source" | "approvalMemory" | "persistentApprovalCwd" |
    "shellRule" | "humanOnlyFloor" | "explicitAskRule" | "manualRerunApproval" | "homeFolderRefused" | "egressHost" | "readjudication">;
  readonly exactTarget?: string;
}

const TEXT_WRITE_TOOLS = ["write_file", "edit_file", "multi_edit", "apply_patch"] as const;
const GRANT_LIFETIME = { once: "invocation", session: "conversation", project: "project", always: "everywhere" } as const;
const RULE_LIFETIME = { session: "conversation", run: "run", project: "project", always: "everywhere" } as const;

export function egressTargetLabel(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Describe the choice if it stands at the host's live recheck. This projection never authorizes an answer or saves a grant. */
export function describeChoiceOutcome(
  { model, request, exactTarget }: ChoiceOutcomeCard,
  choice: ApprovalCardChoice,
  { editedRule, readjudicate = false, homeFolderRefused = request.homeFolderRefused === true }:
  { readonly editedRule?: string; readonly readjudicate?: boolean; readonly homeFolderRefused?: boolean } = {},
): ChoiceOutcome | null {
  const action = choice === "deny-once" || choice === "deny-always" ? "deny" : "allow";
  const egress = request.egressHost;
  const exact: Subject = { kind: "exact", tool: request.toolName, ...(exactTarget === undefined ? {} : { target: exactTarget }) };
  const current: Subject = egress === undefined
    ? request.shellRule === undefined ? exact : { kind: "command" }
    : { kind: "destination", host: egress.host, port: egress.port, network: egress.network };
  const forcedConnection = request.humanOnlyFloor || request.explicitAskRule || request.manualRerunApproval;
  const once: Lifetime = egress !== undefined && (action === "deny" || forcedConnection) ? "one-connection" : "invocation";
  const outcome = (lifetime: Lifetime, subject: Subject = current, project?: string): ChoiceOutcome => {
    const persisted = lifetime === "project" || lifetime === "everywhere";
    const reason = lifetime === "invocation" || lifetime === "one-connection" ? "one-time" : "in-memory";
    return { action, lifetime, subject, persisted, ...(persisted ? {} : { reason }), ...(project === undefined ? {} : { project }) };
  };
  if (choice === "allow-once" || choice === "deny-once") return outcome(once);
  const option = model.options[choice];
  if (!option.offered) return null;
  // The gate records a direct ask by its canonical invocation subject. The egress answer still spends one connection.
  if (request.explicitAskRule && choice === "allow-session") {
    return outcome("conversation", current.kind === "destination" ? { ...current, directAsk: true } : current);
  }

  const draft = option.editing === "inline" ? editedRule : undefined;
  const pattern = draft ?? option.rule ?? undefined;
  const network = egress === undefined ? undefined : networkAnswer(egress, choice, draft);
  const shell = model.variant === "shell" || model.variant === "git-bash";
  const ruleSave = network?.rule ?? (shell ? shellRuleSaveFor(model, request.shellRule, choice, draft) : undefined);
  const hasEvidence = readjudicate && request.source === "plugin" && request.readjudication !== undefined
    && model.variant === "exact" && action === "allow" && choice !== "allow-run";
  const lifetime = ruleSave !== undefined ? RULE_LIFETIME[ruleSave.scope]
    : network?.egressScope !== undefined ? GRANT_LIFETIME[network.egressScope]
    : choice === "allow-session" ? "conversation"
    : choice === "allow-run" ? "run"
    : choice === "allow-everywhere" ? (model.variant === "path-grant" ? "project" : "everywhere")
    : choice === "deny-always" ? "everywhere" : "project"; // Exact denies use the unscoped persistent key.
  const project = shell ? request.shellRule?.projectRoot : egress?.projectCwd ?? request.persistentApprovalCwd;
  const edited = draft !== undefined;
  let subject: Subject = current;
  let warningKey: string | undefined;
  let invalidRule = false;
  if (ruleSave !== undefined && pattern !== undefined) {
    try {
      const spec = parseRuleSpecifier(normalizeRuleSpecifierInput(pattern));
      const canonical = formatRuleSpecifier(spec);
      if (edited && maskSensitiveData(canonical).masked !== canonical) {
        invalidRule = true;
      } else if (current.kind === "destination") {
        if (spec.kind === "network" && matchesWebFetchHost(spec, current.host, current.port)) {
          subject = { kind: "rule", pattern, target: "network", destination: {
            host: spec.host, ...(spec.port === undefined ? {} : { port: spec.port }), subdomains: spec.subdomains,
          }, requested: current };
          if (action === "allow" && spec.subdomains) warningKey = "toolApprovalDialog.wildcardHostAllowSandboxedOnly";
        } else invalidRule = true;
      } else if (request.shellRule !== undefined) {
        const { dialect, gitBashPrefixRule, exactRule } = request.shellRule;
        if (!isShellRuleForDialect(spec, dialect, gitBashPrefixRule !== undefined) ||
            (gitBashPrefixRule !== undefined && !isOfferedGitBashRule(spec, canonical, exactRule, gitBashPrefixRule))) {
          invalidRule = true;
        } else {
          subject = { kind: "rule", pattern, target: "command",
            ...(spec.kind === "bash" && spec.gitBash !== undefined ? { gitBash: spec.gitBash } : {}) };
          if (action === "allow" && model.warnsOnWildcardAllow && spec.wildcard) warningKey = "toolApprovalDialog.wildcardAllowBroaderScope";
        }
      }
    } catch {
      invalidRule = true;
    }
  } else if (model.variant === "path-grant" && action === "allow" && option.rule !== null) {
    subject = { kind: "folder", path: option.rule };
  } else if (shell && choice === "allow-session" && request.shellRule?.floorSessionOnly) {
    subject = { kind: "shell-floor" };
  } else if (model.variant === "exact" || (model.variant === "path-grant" && action === "deny")) {
    const memory = request.approvalMemory;
    if (hasEvidence || memory?.kind !== "key" || (action === "deny" && memory.scope.kind === "mcp-tool")) subject = exact;
    else {
      const shared = memory.scope.kind === "path" && request.source === "builtin" && memory.key.startsWith("file-write-path:")
        && (TEXT_WRITE_TOOLS as readonly string[]).includes(request.toolName);
      subject = { kind: "memory", scope: memory.scope, tools: shared ? TEXT_WRITE_TOOLS.join(", ")
        : memory.scope.kind === "mcp-tool" ? memory.scope.toolName : request.toolName,
      site: action === "allow" && choice === "allow-session" && memory.scope.kind === "origin"
        && request.source === "builtin" && request.toolName === "web_fetch" };
    }
  }

  // The renderer may only have masked command text. A compatible shell draft still needs the host's command and launch evidence.
  const rule = pattern !== undefined && (shell || egress !== undefined)
    ? { pattern, edited, ...(shell && edited && !invalidRule ? { requiresHostMatch: true as const } : {}),
      ...(warningKey === undefined ? {} : { warningKey }) } : undefined;
  // The host checks rule compatibility before it tries to keep a durable answer.
  const result: ChoiceOutcome = invalidRule
    ? { ...outcome("pending"), reason: edited ? "invalidDraft" : "hostValidation" }
    : option.needsEdit && pattern === undefined
      ? { ...outcome("pending"), reason: "hostValidation" }
      : homeFolderRefused && (lifetime === "project" || lifetime === "everywhere")
        ? { ...outcome(hasEvidence ? "pending" : once), reason: "homeFolderRefused" }
        : outcome(lifetime, subject, lifetime === "project" || (model.variant === "exact" && lifetime === "conversation") ? project : undefined);
  const invocationGrant = result.subject.kind === "rule" && result.subject.target === "network" && network?.egressScope === "once"
    ? result.subject.requested : undefined;
  return { ...result, ...(rule === undefined ? {} : { rule }), ...(hasEvidence ? { readjudicate: true } : {}),
    ...(invocationGrant === undefined ? {} : { invocationGrant }) };
}

type Translate = (key: string, params?: Record<string, string>) => string;

const shown = (value: string) => revealHiddenCharacters(value, { lineBreaks: true });
const shownApprovalPath = (value: string) => shown(displayHostPath(value));
function approvalFolderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || path;
}

function projectScopeText(t: Translate, subject: Subject, project: string): string {
  const path = shown(approvalFolderName(displayHostPath(project)));
  if (subject.kind !== "memory") return t("toolApprovalDialog.exactPersistentScope", { path });
  const { scope } = subject;
  switch (scope.kind) {
    case "mcp-tool":
      return t("toolApprovalDialog.rememberScopeMcpTool", { serverId: scope.serverId, path });
    case "origin":
      return t("toolApprovalDialog.rememberScopeOrigin", { origin: scope.origin, path });
    case "path":
      return t(subject.tools === TEXT_WRITE_TOOLS.join(", ") ? "toolApprovalDialog.rememberScopeFileWrites" : "toolApprovalDialog.rememberScopePath",
        { target: shownApprovalPath(scope.path), path });
    case "paths":
      return t("toolApprovalDialog.rememberScopePath", { target: scope.paths.map((target) => shown(JSON.stringify(target))).join(", "), path });
    case "transfer":
      return t(scope.overwrite ? "toolApprovalDialog.rememberScopeTransferOverwrite" : "toolApprovalDialog.rememberScopeTransfer",
        { source: shownApprovalPath(scope.sourcePath), destination: shownApprovalPath(scope.destinationPath), path });
    case "command":
      return t("toolApprovalDialog.rememberScopeCommand", { path });
    case "browser-origin":
    case "browser-agent-tabs":
      return t("toolApprovalDialog.siteSessionOnly");
    case "terminal-command":
      return t("toolApprovalDialog.hostTerminalWarning");
  }
}

function siteHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function choiceOutcomeText(t: Translate, outcome: ChoiceOutcome, surface: "help" | "hint" | "notice" | "settings" = "help"): string {
  const text = formatOutcomeText(t, outcome, surface);
  return surface !== "notice" && outcome.rule?.requiresHostMatch ? t("approvalHelp.shellDraftOutcome", { outcome: text }) : text;
}

export function shellProjectTargetText(t: Translate, outcome: ChoiceOutcome | null): string | null {
  if (outcome?.project === undefined) return null;
  return t("toolApprovalDialog.shellScopeProjectTarget", { root: shown(approvalFolderName(displayHostPath(outcome.project))) });
}

export function outsideSandboxText(t: Translate, project: ChoiceOutcome | null, everywhere: ChoiceOutcome | null): string {
  return t(project?.persisted || everywhere?.persisted ? "toolApprovalDialog.shellOutsideSandbox" : "toolApprovalDialog.shellOutsideSandboxCurrent");
}

export function evidenceScopeText(t: Translate, outcome: ChoiceOutcome | null, selected: boolean): string {
  if (outcome?.reason === "homeFolderRefused" || (selected && outcome?.readjudicate)) return choiceOutcomeText(t, outcome, "hint");
  return t(selected && outcome?.lifetime === "run" ? "approvalHelp.scopeEvidenceRun" : "toolApprovalDialog.readjudicationNote");
}

/** A destination warning explains the current choice using the same projection as the rule editor. */
export function egressBannerText(t: Translate, outcome: ChoiceOutcome): string | null {
  const { subject, action, lifetime } = outcome;
  const destination = subject.kind === "destination" ? subject : subject.kind === "rule" && subject.target === "network" ? subject.requested : null;
  if (destination === null || destination.network === "public") return null;
  if (destination.network === "local" && subject.kind === "destination" && action === "allow" && lifetime !== "pending") {
    return t(lifetime === "conversation" ? "egressApprovalCard.localWarningConversation"
      : lifetime === "one-connection" ? "egressApprovalCard.localWarningConnection" : "egressApprovalCard.localWarning");
  }
  const warning = t(destination.network === "unverified" ? "egressApprovalCard.unverifiedWarning" : "egressApprovalCard.localDestination");
  return `${warning} ${choiceOutcomeText(t, outcome)}`;
}

function formatOutcomeText(t: Translate, outcome: ChoiceOutcome, surface: "help" | "hint" | "notice" | "settings"): string {
  const { subject, lifetime, reason, action, project, readjudicate, rule } = outcome;
  if (reason === "invalidDraft") return t("approvalHelp.scopeInvalidDraft");
  if (reason === "hostValidation") return t("approvalHelp.scopeHostValidation");
  if (reason === "homeFolderRefused") {
    if (lifetime === "pending") return t("approvalHelp.scopeReadjudicationRefused");
    if (action === "allow" && subject.kind === "destination") {
      return t("approvalHelp.egressScopeRefused", { target: egressTargetLabel(subject.host, subject.port) });
    }
    if (surface === "notice") {
      return t(action === "deny" ? "toolApprovalDialog.homeFolderRefusedDeniedOnce" : "toolApprovalDialog.homeFolderRefusedOnce");
    }
    return t(action === "deny" ? "approvalHelp.scopeDenyOnceRefused" : "approvalHelp.scopeAllowOnceRefused");
  }
  if (subject.kind === "rule" && subject.target === "network" && rule?.edited) {
    const scope = t(lifetime === "conversation" ? "approvalHelp.editedRuleConversation" :
      lifetime === "project" ? "approvalHelp.editedRuleProject" : "approvalHelp.editedRuleEverywhere");
    const text = t(action === "allow" ? "approvalHelp.editedNetworkAllow" : "approvalHelp.editedNetworkDeny",
      { pattern: shown(subject.pattern), scope });
    const grant = outcome.invocationGrant;
    if (grant?.network === "local") return `${text} ${t("approvalHelp.editedLocalInvocation")}`;
    if (grant?.network === "unverified") return `${text} ${t("approvalHelp.editedUnverifiedInvocation")}`;
    return text;
  }
  if (action === "deny") {
    return t(reason === "one-time" ? "approvalHelp.deny"
      : surface === "settings" ? "toolApprovalDialog.exactDenyInSettings" : "approvalHelp.scopeDenyAlways");
  }
  if (subject.kind === "destination") {
    if (lifetime === "invocation") return t("approvalHelp.egressAllowOnce");
    if (lifetime === "one-connection") return t("approvalHelp.egressOneConnection");
    if (subject.directAsk) return t("approvalHelp.egressDirectAskConversation", { target: egressTargetLabel(subject.host, subject.port) });
    const key = lifetime === "conversation" ? "approvalHelp.egressSession"
      : lifetime === "project" ? "approvalHelp.egressProject" : "approvalHelp.egressEverywhere";
    return t(key);
  }
  if (lifetime === "invocation") return t("approvalHelp.allowOnce");
  if (lifetime === "run") return t(subject.kind === "rule" ? "approvalHelp.scopeRun" : "toolApprovalDialog.exactScopeRun");
  if (subject.kind === "folder") {
    return t(lifetime === "conversation" ? "approvalHelp.scopeSessionFolder"
      : surface === "help" ? "toolApprovalDialog.folderAddsProject" : "approvalHelp.scopeFolder");
  }
  if (lifetime === "conversation") {
    if (subject.kind === "shell-floor") return t("approvalHelp.scopeSessionFloor");
    if (subject.kind === "memory" && subject.site && subject.scope.kind === "origin") {
      return t("toolApprovalDialog.siteAllowScope", { site: siteHost(subject.scope.origin) });
    }
    if (readjudicate) return t("approvalHelp.scopeEvidenceConversation");
    if (subject.kind === "memory" && surface === "hint") {
      if (subject.scope.kind === "browser-origin" || subject.scope.kind === "browser-agent-tabs") return t("toolApprovalDialog.siteSessionOnly");
      if (subject.scope.kind === "terminal-command") return t("toolApprovalDialog.hostTerminalWarning");
    }
    return t("approvalHelp.scopeSession");
  }
  if (subject.kind === "rule" && subject.target === "command") {
    if (subject.gitBash) return t(subject.gitBash === "exact" ? "approvalHelp.scopeGitBashExact" : "approvalHelp.scopeGitBashPrefix");
    return t(lifetime === "project" ? "approvalHelp.scopeShellProject" : "approvalHelp.scopeShellEverywhere");
  }
  if (lifetime === "project") return project === undefined ? t("approvalHelp.scopeProject") : projectScopeText(t, subject, project);
  if (subject.kind === "memory" && subject.scope.kind === "mcp-tool") {
    return t("toolApprovalDialog.rememberScopeMcpToolGlobal", { serverId: subject.scope.serverId });
  }
  if (subject.kind === "memory" && subject.scope.kind === "origin") {
    return t("toolApprovalDialog.rememberScopeOriginGlobal", { origin: subject.scope.origin });
  }
  return t(subject.kind === "memory" ? "approvalHelp.scopeGlobalMemory" : "toolApprovalDialog.exactScopeEverywhere");
}
