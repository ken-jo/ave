import { withLocalityDecision } from "../../shared/local-path-io.js";
import { isGitBashHostPlan } from "../../shared/unsandboxed-shell-ask.js";
import type { HostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { verifiedShellParsed, type VerifiedShellCommand } from "../verified-shell-command.js";
import { withCurrentShellRuleVersion } from "../../shared/shell-rule-version.js";
import { maskSensitiveData } from "../../audit/dlp-filter.js";
import type { ShellExactRuleUnavailable, ShellRuleApproval, ShellRuleDialect } from "../../shared/permissions-events.js";
import { analyzeShellForRules, evaluateShellRules, proveLiteralShell } from "./shell-rule-matcher.js";
import { canonicalRuleSpecifier, formatRuleSpecifier, parseRuleSpecifier } from "./rule-specifier.js";
import { inspectPowerShellCommand, parsePowerShellCommand, powerShellRuleShape, proveLiteralPowerShell, type ParsedPowerShellCommand } from "./powershell-exfiltration.js";
import { evaluatePowerShellSubject } from "./rule-scopes.js";
import { parseShellCommand, type ParsedShellCommand } from "./shell-prefix-policy.js";
import { isDestructiveShellText } from "../reviewer/risk-classifier.js";
import { inspectShellCommand } from "./literal-shell-inspection.js";
import { validatePermissionRule } from "./rule-files.js";
import { isDestructiveShellArgv, noReusableRuleReason, MAX_LITERAL_COMMAND_LENGTH } from "./shell-prefix-values.js";
import { projectRuleRoot } from "./project-rule-files.js";
import { decodePowerShellEncodedCommands } from "./powershell-encoded-command.js";
import { isPowerShellStartupPinned } from "../../shared/powershell-startup-policy.js";

interface CommandSyntax { bash?: ParsedShellCommand; powershell?: ParsedPowerShellCommand }

function commandSyntax(dialect: ShellRuleDialect, command: string, cwd?: string, verifiedCommand?: VerifiedShellCommand): CommandSyntax {
  if (command.length > MAX_LITERAL_COMMAND_LENGTH) return {};
  const bound = cwd === undefined ? undefined : verifiedShellParsed(verifiedCommand, { command, dialect, cwd });
  if (bound !== undefined) return "syntax" in bound ? { powershell: bound } : { bash: bound };
  return dialect === "bash" ? { bash: parseShellCommand(command) } : { powershell: parsePowerShellCommand(command) };
}

// Seed the card with the complete original argv of one simple command. An edited prefix must independently pass rule validation and coverage checks.
export function buildShellRuleApproval(
  dialect: ShellRuleDialect,
  command: string,
  projectCwd: string,
  saves: { allow: boolean; deny: boolean },
  sessionId?: string,
  verifiedCommand?: VerifiedShellCommand,
  plan?: HostShellExecutionPlan,
): ShellRuleApproval {
  return withLocalityDecision(() => {
    const decodedCommands = decodePowerShellEncodedCommands(command, dialect);
    const bound = verifiedShellParsed(verifiedCommand, { command, dialect, cwd: projectCwd });
    const syntax: CommandSyntax = bound === undefined ? commandSyntax(dialect, command)
      : "syntax" in bound ? { powershell: bound } : { bash: bound };
    const outcome: ExactRuleOutcome = saves.allow ? exactRuleOf(dialect, command, projectCwd, syntax, plan) : { rule: null, unavailable: "one-shot" };
    const exact = outcome.rule;
    const gitBashHost = dialect === "bash" && isGitBashHostPlan(plan);
    const spec = gitBashHost && exact !== null ? parseRuleSpecifier(exact) : undefined;
    const exactRule = spec?.kind === "bash" ? formatRuleSpecifier({ ...spec, gitBash: "exact" }) : exact;
    const prefix = spec?.kind === "bash" ? formatRuleSpecifier({ ...spec, gitBash: "prefix" }) : null;
    const prefixRule = prefix !== null && suggestionCovers(dialect, prefix, "allow", command, projectCwd, syntax, plan) ? prefix : null;
    const denyCandidate = saves.deny ? literalCommandRule(dialect, command, syntax) : null;
    const denyRule = denyCandidate !== null && maskSensitiveData(denyCandidate).masked === denyCandidate && suggestionCovers(dialect, denyCandidate, "deny", command, projectCwd, syntax, plan)
      ? denyCandidate : null;
    return {
      dialect,
      exactRule,
      ...(exactRule === null && outcome.unavailable !== undefined ? { exactRuleUnavailable: outcome.unavailable } : {}),
      ...(gitBashHost ? { gitBashPrefixRule: prefixRule } : {}),
      denyRule,
      denyAllowed: saves.deny,
      projectCwd,
      projectRoot: projectRuleRoot(projectCwd),
      ...(decodedCommands.length === 0 ? {} : { decodedCommands }),
      sessionAllowed: !gitBashHost && exactRule !== null && Boolean(sessionId),
      persistentAllowed: exactRule !== null,
    };
  });
}

type ExactRuleOutcome = { readonly rule: string; readonly unavailable?: undefined } | { readonly rule: null; readonly unavailable?: ShellExactRuleUnavailable };

function exactRuleOf(dialect: ShellRuleDialect, command: string, cwd: string, syntax: CommandSyntax, plan?: HostShellExecutionPlan): ExactRuleOutcome {
  if (command.length > MAX_LITERAL_COMMAND_LENGTH) return { rule: null };
  const candidate = dialect === "bash" ? exactBashRule(syntax.bash!, cwd) : exactPowerShellRule(syntax.powershell!, cwd, plan);
  // The rule must cover this whole invocation and disclose no secret.
  return candidate.rule === null || maskSensitiveData(candidate.rule).masked === candidate.rule && suggestionCovers(dialect, candidate.rule, "allow", command, cwd, syntax, plan)
    ? candidate : { rule: null };
}

// The one exact allow rule that is this whole command (the rule its card would save), or null: a compound, unproven or secret-bearing command has none.
export function exactShellRuleFor(dialect: ShellRuleDialect, command: string, cwd: string, verifiedCommand?: VerifiedShellCommand, plan?: HostShellExecutionPlan): string | null {
  return withLocalityDecision(() => {
    const syntax = commandSyntax(dialect, command, cwd, verifiedCommand);
    return syntax.bash === undefined && syntax.powershell === undefined ? null : exactRuleOf(dialect, command, cwd, syntax, plan).rule;
  });
}

/** Host-owned description of one command for the user's own host terminal (invocation-authorization, from the sealed terminal target). */
export interface HostTerminalApprovalBinding {
  readonly tabId: string;
  readonly terminalSessionId: string;
  readonly sessionId: string;
  readonly shell: "zsh" | "bash";
  /** Canonical physical directory of the shell. */
  readonly physicalCwd: string;
  readonly cwdDevice: string;
  readonly cwdInode: string;
  readonly command: string;
  /** Tool results reached the model earlier in this turn: the card offers no lasting allow and says saved rules do not apply. */
  readonly afterExternalContent?: true;
}

function exactBashRule(parsed: ParsedShellCommand, projectCwd: string): ExactRuleOutcome {
  const command = parsed.command;
  const shape = analyzeShellForRules(parsed, projectCwd);
  const signals = inspectShellCommand(parsed, projectCwd);
  const proof = proveLiteralShell(parsed, projectCwd);
  if (!parsed.analysis.ok) return { rule: null };
  const compound = parsed.analysis.program.kind !== "sequence" || parsed.analysis.program.statements.length !== 1
    || parsed.analysis.program.statements[0]?.kind !== "command";
  if (compound && !shape.ok) return { rule: null };
  const floor = (signals.exactLiteralEvaluation !== true && isDestructiveShellText(command))
    || (shape.ok && shape.commands.some((cmd) => isDestructiveShellArgv(cmd.argv) || noReusableRuleReason(cmd.argv) !== null))
    || signals.sensitive !== null || signals.analysisLimited;
  if (floor) return { rule: null };
  // Every part of a compound passed the floors above; no single rule can name it.
  if (compound) return { rule: null, unavailable: "compound" };
  // Past every floor, a command Ave cannot prove statically (an unknown program, argument or expansion) needs runtime evaluation.
  if (signals.outcome === "unproven" && signals.exactLiteralEvaluation !== true) return { rule: null, unavailable: "runtime-evaluation" };
  if (!proof.proven || proof.commands.length !== 1 || !proof.commands[0]) return { rule: null };
  const tokens = literalTokens(proof.commands[0].rawWords);
  try {
    return tokens ? { rule: canonicalRuleSpecifier(formatRuleSpecifier({ kind: "bash", tokens, wildcard: false })) } : { rule: null };
  } catch { return { rule: null }; }
}

function exactPowerShellRule(parsed: ParsedPowerShellCommand, projectCwd: string, plan?: HostShellExecutionPlan): ExactRuleOutcome {
  const command = parsed.command;
  const signals = inspectPowerShellCommand(parsed, projectCwd, undefined, plan);
  if (signals.sensitive !== null || signals.analysisLimited
    || (signals.exactLiteralEvaluation !== true && isDestructiveShellText(command))) return { rule: null };
  // Past every floor on a pinned startup, a command Ave cannot prove statically (an unknown program, cmdlet, parameter or expansion) needs runtime evaluation.
  if (signals.outcome === "unproven" && signals.exactLiteralEvaluation !== true) {
    return isPowerShellStartupPinned(process.platform, plan) ? { rule: null, unavailable: "runtime-evaluation" } : { rule: null };
  }
  const proof = proveLiteralPowerShell(parsed, plan);
  if (proof.proven && proof.commands.length > 1) return { rule: null, unavailable: "compound" };
  if (!proof.proven || proof.commands.length !== 1) return { rule: null };
  const tokens = literalTokens(proof.commands[0]!);
  if (tokens === null) return { rule: null };
  try {
    const pattern = formatRuleSpecifier({ kind: "powershell", tokens, wildcard: false });
    // The literal argv must also be a storable rule (no syntax the grammar refuses).
    return canonicalRuleSpecifier(pattern) === pattern ? { rule: pattern } : { rule: null };
  } catch {
    return { rule: null };
  }
}

// The argv when every word is literal text, else null.
function literalTokens(argv: readonly (string | null | undefined)[]): string[] | null {
  return argv.every((word): word is string => typeof word === "string") ? [...argv] as string[] : null;
}

// The literal argv of a single simple command as a rule, whatever its floors: the suggestion "Always deny" stores.
function literalCommandRule(dialect: ShellRuleDialect, command: string, syntax: CommandSyntax): string | null {
  if (command.length > MAX_LITERAL_COMMAND_LENGTH) return null;
  let tokens: string[] | null = null;
  if (dialect === "bash") {
    const shape = analyzeShellForRules(syntax.bash!);
    if (shape.ok && shape.hidden.length === 0 && shape.commands.length === 1) tokens = literalTokens(shape.commands[0]!.rawWords);
  } else {
    const shape = powerShellRuleShape(syntax.powershell!);
    if (shape.ok && shape.opaque === null && shape.commands.length === 1) {
      tokens = literalTokens(shape.commands[0]!);
    }
  }
  if (tokens === null || tokens.length === 0) return null;
  try {
    const pattern = formatRuleSpecifier({ kind: dialect, tokens: [...tokens], wildcard: false });
    return canonicalRuleSpecifier(pattern) === pattern ? pattern : null;
  } catch {
    return null;
  }
}

function suggestionCovers(dialect: ShellRuleDialect, pattern: string, action: "allow" | "deny", command: string, cwd: string, syntax: CommandSyntax, plan?: HostShellExecutionPlan): boolean {
  try {
    return shellRuleCoversParsedCommand(dialect, pattern, action, command, cwd, syntax, plan);
  } catch {
    // A candidate the store would refuse is simply not offered.
    return false;
  }
}

// Reuse the strict store validator and matcher for a rule a card saves: true when `pattern` is a storable rule of the call's own shell dialect and, as `action`, decides this command (an allow covers it, a deny refuses it). Throws RuleSpecifierError for text outside the rule language.
export function shellRuleCoversCommand(dialect: ShellRuleDialect, pattern: string, action: "allow" | "deny", command: string, cwd: string, verifiedCommand?: VerifiedShellCommand, plan?: HostShellExecutionPlan): boolean {
  return withLocalityDecision(() => shellRuleCoversParsedCommand(dialect, pattern, action, command, cwd, commandSyntax(dialect, command, cwd, verifiedCommand), plan));
}

function shellRuleCoversParsedCommand(dialect: ShellRuleDialect, pattern: string, action: "allow" | "deny", command: string, cwd: string, syntax: CommandSyntax, plan?: HostShellExecutionPlan): boolean {
  if (maskSensitiveData(pattern).masked !== pattern) return false;
  const rule = validatePermissionRule(withCurrentShellRuleVersion({ pattern, action }));
  const spec = parseRuleSpecifier(pattern);
  if (dialect === "bash") {
    if (spec.kind !== "bash" || (spec.gitBash !== undefined && !isGitBashHostPlan(plan))) return false;
    const input = { pattern, spec };
    const result = evaluateShellRules(syntax.bash ?? command, { allow: action === "allow" ? [input] : [], deny: action === "deny" ? [input] : [], ask: [] }, cwd);
    return result.decision === action;
  }
  if (spec.kind !== "powershell") return false;
  const parsed = syntax.powershell ?? parsePowerShellCommand(command);
  const result = evaluatePowerShellSubject({
    command: parsed,
    cwd,
    exactAllowOnly: false,
    hostShellExecutionPlan: plan,
  }, [rule]);
  return result.decision === action;
}

// Identify an edited prefix rule so the card can disclose its broader scope. Execution still checks rules, admission and forced floors.
export function isWildcardShellRule(pattern: string): boolean {
  const spec = parseRuleSpecifier(pattern);
  return (spec.kind === "bash" || spec.kind === "powershell") && spec.wildcard;
}
