import type { HostShellExecutionPlan } from "../host-shell-execution-plan.js";
// Load project rules before synchronous permission evaluation; evaluating an unloaded scope is a contract violation and throws.
import { isCurrentShellRule, withCurrentShellRuleVersion } from "../../shared/shell-rule-version.js";
import { analyzeShell, type ShellStatement } from "../../shared/shell-analysis.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../shared/shell-analysis-limits.js";
import { stat } from "node:fs/promises";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { capturePersistedPolicyVersion, isPersistedPolicyVersionCurrent, persistedPolicyVersionForContent, type PersistedPolicyVersion } from "../persisted-policy-version.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { isMissingPathError } from "../../lib/atomic-file.js";
import type { PermissionRule } from "../permission-manager.js";
import { sameShellExecutable } from "./git-bash-executable.js";
import { isRuleSpecifier, literalRuleWord, parseRuleSpecifier, type RuleSpecifier } from "./rule-specifier.js";
import { canonicalPowerShellName, POWERSHELL_COMMAND_POLICIES } from "./powershell-command-policy.js";
import { allPipelines, inspectPowerShellCommand, parsePowerShellCommand, powerShellRuleShape, powerShellStartedCommands, proveLiteralPowerShell, type ParsedPowerShellCommand, type PowerShellCommandInput } from "./powershell-exfiltration.js";
import { isRetiredHostTerminalRule, PermissionRulesFileCorruptError, storedRuleInvalidReason, validatePermissionRule } from "./rule-files.js";
import { matchesProjectRuleRootBinding, ProjectRuleScopeChangedError, projectRulesLocation, storedFileRulesLocation, readProjectRulesFile, updateProjectRulesFile, type ProjectRuleRootBinding } from "./project-rule-files.js";
import { evaluateShellRules, type ShellRuleEvaluation, type ShellRuleInput, type ShellRuleSet } from "./shell-rule-matcher.js";
import { stripGlobalOptions, type ParsedShellCommand, type ShellCommandInput } from "./shell-prefix-policy.js";
import { SHELL_FLOOR_INPUT_LIMIT, SHELL_LITERAL_DATA_LIMIT } from "./shell-floor-policy.js";
import { MAX_LITERAL_COMMAND_LENGTH } from "./shell-prefix-values.js";

import type { ApprovalPersistenceGuard } from "../approval-persistence-guard.js";

export type ProjectRuleState =
  | { ok: true; projectRoot: string; rules: readonly PermissionRule[] }
  | { ok: false; projectRoot: string; error: PermissionRulesFileCorruptError };

// File version a cached state was read from (mtime + size); `null` = absent.
type FileStamp = string | null;

async function fileStamp(filePath: string): Promise<FileStamp> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    // A file that cannot be looked at is read, and refused there by name.
    return isMissingPathError(error) ? null : "unreadable";
  }
}

export class ProjectRuleScopes {
  private readonly states = new Map<string, ProjectRuleState>();
  private readonly stamps = new Map<string, FileStamp>();
  private readonly policyVersions = new Map<string, PersistedPolicyVersion | undefined>();
  private readonly pendingLoads = new Map<string, Promise<ProjectRuleState>>();
  private revision = 0;

  constructor(private readonly baseDir: string) {}

  getRevision(): number {
    return this.revision;
  }

  policyVersionFor(projectCwd: string): PersistedPolicyVersion | undefined {
    const location = projectRulesLocation(this.baseDir, projectCwd);
    if (this.policyVersions.has(location.identity)) return this.policyVersions.get(location.identity);
    const version = capturePersistedPolicyVersion(location.filePath);
    // A present store must have been evaluated, never merely fingerprinted.
    return version?.digest === null ? version : undefined;
  }

  // Load the rule file of the project `projectCwd` belongs to, re-reading it whenever its mtime changed (a hand edit or another window's write). A corrupt file is recorded, not thrown: non-read decisions for that project then fail closed with the file's error as the visible reason.
  async ensureLoaded(projectCwd: string): Promise<ProjectRuleState> {
    const location = projectRulesLocation(this.baseDir, projectCwd);
    const pending = this.pendingLoads.get(location.identity);
    if (pending) return pending;
    const load = (async () => {
      const stamp = await fileStamp(location.filePath);
      const cached = this.states.get(location.identity);
      // A completed review leaves the stamp unchanged, so a version that is no longer current also reloads.
      const version = this.policyVersions.get(location.identity);
      if (cached && this.stamps.get(location.identity) === stamp && version !== undefined && isPersistedPolicyVersionCurrent(version)) return cached;
      return this.reload(projectCwd);
    })();
    this.pendingLoads.set(location.identity, load);
    try {
      return await load;
    } finally {
      this.pendingLoads.delete(location.identity);
    }
  }

  async reload(projectCwd: string): Promise<ProjectRuleState> {
    const location = projectRulesLocation(this.baseDir, projectCwd);
    const stamp = await fileStamp(location.filePath);
    const policyVersion = capturePersistedPolicyVersion(location.filePath, { withheld: true });
    let state: ProjectRuleState;
    let loadedPolicy = false;
    try {
      const file = await readProjectRulesFile(location);
      // A withheld file loads its restriction overlay, which no contents digest describes; the currency check below still binds its bytes.
      loadedPolicy = policyVersion?.withheld === true || policyVersion?.contentsDigest === sha256Hex(canonicalStringify(file));
      state = { ok: true, projectRoot: location.projectRoot, rules: Object.freeze([...(file?.rules ?? [])]) };
    } catch (error) {
      if (!(error instanceof PermissionRulesFileCorruptError)) throw error;
      console.error(`[permission] ${error.message}`);
      state = { ok: false, projectRoot: location.projectRoot, error };
    }
    // A project's first load changes no decision made so far: nothing is decided for a project before its rules are loaded (`stateFor`
    // throws), and no other project reads them. Only a load that replaces what was already read is a policy change. Without this, a
    // session that starts work in another folder (each stage of a template run has its own) would void every approval card still open.
    // Nor does reading the same rules again.
    const content = (read: ProjectRuleState) => canonicalStringify(read.ok ? read.rules : { error: read.error.message });
    const before = this.states.get(location.identity);
    const replaced = before !== undefined && content(before) !== content(state);
    this.states.set(location.identity, state);
    this.policyVersions.set(location.identity, loadedPolicy && policyVersion !== undefined && isPersistedPolicyVersionCurrent(policyVersion) ? policyVersion : undefined);
    if (replaced) this.revision += 1;
    this.stamps.set(location.identity, stamp);
    return state;
  }

  /** The projects whose rules are loaded now. */
  loaded(): readonly Extract<ProjectRuleState, { ok: true }>[] {
    return [...this.states.values()].filter(state => state.ok);
  }

  // Sync lookup for the decision path; throws when the project was never loaded.
  stateFor(projectCwd: string): ProjectRuleState {
    const location = projectRulesLocation(this.baseDir, projectCwd);
    const state = this.states.get(location.identity);
    if (!state) {
      throw new Error(`Project permission rules were not loaded before the decision (${location.projectRoot})`);
    }
    return state;
  }

  async addRule(
    projectCwd: string,
    rule: PermissionRule,
    authority?: ApprovalPersistenceGuard,
    expectedProjectRoot?: ProjectRuleRootBinding,
  ): Promise<void> {
    const validated = validatePermissionRule(withCurrentShellRuleVersion(rule));
    const location = projectRulesLocation(this.baseDir, projectCwd);
    let writeAuthority = authority;
    if (expectedProjectRoot !== undefined) {
      const isCurrent = () => withLocalityDecision(() => {
        if (location.projectRoot !== expectedProjectRoot.path || !matchesProjectRuleRootBinding(projectCwd, expectedProjectRoot)) {
          throw new ProjectRuleScopeChangedError();
        }
        return authority?.isCurrent() ?? true;
      });
      writeAuthority = {
        isCurrent,
        refresh: async () => await (authority?.refresh() ?? true) && isCurrent(),
      };
    }
    const file = await updateProjectRulesFile(location, (current) => {
      const executable = validated.gitBashExecutable;
      const exists = current.rules.some((r) => r.pattern === validated.pattern && r.action === validated.action &&
        isCurrentShellRule(r) && (executable === undefined || sameShellExecutable(r.gitBashExecutable, executable)));
      if (!exists) current.rules = current.rules.filter((r) => !(r.pattern === validated.pattern && r.action === validated.action));
      if (!exists) {
        // Deny first so a reader scanning in order sees restrictions first; precedence does not depend on order (deny > ask > allow).
        if (validated.action === "allow") current.rules.push(validated);
        else current.rules.unshift(validated);
      }
    }, writeAuthority);
    this.states.set(location.identity, { ok: true, projectRoot: location.projectRoot, rules: Object.freeze([...file.rules]) });
    this.policyVersions.set(location.identity, persistedPolicyVersionForContent(location.filePath, `${JSON.stringify(file, null, 2)}\n`));
    this.revision += 1;
    this.stamps.set(location.identity, await fileStamp(location.filePath));
  }

  // `storedFile` names a listed file by its stored identity; `projectCwd` is then that file's stored root.
  async removeRule(projectCwd: string, pattern: string, action: PermissionRule["action"], storedFile?: string): Promise<void> {
    const location = storedFile === undefined
      ? projectRulesLocation(this.baseDir, projectCwd)
      : storedFileRulesLocation(this.baseDir, storedFile, projectCwd);
    const file = await updateProjectRulesFile(location, (current) => {
      current.rules = current.rules.filter((r) => !(r.pattern === pattern && r.action === action));
    });
    this.states.set(location.identity, { ok: true, projectRoot: location.projectRoot, rules: Object.freeze([...file.rules]) });
    this.policyVersions.set(location.identity, persistedPolicyVersionForContent(location.filePath, `${JSON.stringify(file, null, 2)}\n`));
    this.revision += 1;
    this.stamps.set(location.identity, await fileStamp(location.filePath));
  }
}

// Repeated patterns across scopes share one parse within this evaluation.
function forEachCommandRule(scopes: ReadonlyArray<readonly PermissionRule[]>, visit: (rule: PermissionRule, spec: RuleSpecifier) => void): void {
  const specifiers = new Map<string, RuleSpecifier>();
  for (const rules of scopes) {
    for (const rule of rules) {
      if (rule.source || !isRuleSpecifier(rule.pattern) || !isCurrentShellRule(rule) || isRetiredHostTerminalRule(rule.pattern)) continue;
      let spec = specifiers.get(rule.pattern);
      if (spec === undefined) {
        spec = parseRuleSpecifier(rule.pattern);
        specifiers.set(rule.pattern, spec);
      }
      if (storedRuleInvalidReason(rule, spec) !== null) continue;
      visit(rule, spec);
    }
  }
}

// Bash specifier rules from any number of scopes, grouped by class.
function collectShellRuleSet(gitBashHost: boolean, ...scopes: ReadonlyArray<readonly PermissionRule[]>): ShellRuleSet {
  const deny: ShellRuleInput[] = [];
  const ask: ShellRuleInput[] = [];
  const allow: ShellRuleInput[] = [];
  forEachCommandRule(scopes, (rule, spec) => {
    if (spec.kind !== "bash" || (!gitBashHost && spec.gitBash !== undefined) || storedRuleInvalidReason(rule, spec) !== null) return;
    (rule.action === "deny" ? deny : rule.action === "ask" ? ask : allow).push({ pattern: rule.pattern, spec });
  });
  return { deny, ask, allow };
}

/** The host terminal bound to the current action. */
export interface HostTerminalRuleTarget {
  readonly shell: "zsh" | "bash" | "pwsh";
  /** Canonical physical directory of the shell (realpath, case as stored). */
  readonly cwd: string;
}

export function evaluateShellSubject(
  subject: { command: ShellCommandInput; cwd?: string; exactAllowOnly?: boolean; gitBashHost?: boolean; hostTerminal?: HostTerminalRuleTarget },
  ...scopes: ReadonlyArray<readonly PermissionRule[]>
): ShellRuleEvaluation {
  const rules = collectShellRuleSet(subject.gitBashHost === true, ...scopes);
  if (subject.gitBashHost) rules.allow = rules.allow.filter((rule) => !rule.spec.wildcard);
  if (subject.exactAllowOnly) rules.allow = rules.allow.filter((rule) => !rule.spec.wildcard && rule.spec.gitBash !== "prefix");
  // Deny and ask `Bash(...)` rules still restrict a host terminal command; floors still run in evaluateShellRules.
  if (subject.hostTerminal) rules.allow = [];
  return evaluateShellRules(subject.command, rules, subject.cwd);
}

type PowerShellRuleSpecifier = Extract<RuleSpecifier, { kind: "powershell" }>;
interface PowerShellRuleInput { pattern: string; spec: PowerShellRuleSpecifier; restriction: PowerShellRuleSpecifier }

function collectPowerShellRules(...scopes: ReadonlyArray<readonly PermissionRule[]>): { deny: PowerShellRuleInput[]; ask: PowerShellRuleInput[]; allow: PowerShellRuleInput[] } {
  const deny: PowerShellRuleInput[] = [];
  const ask: PowerShellRuleInput[] = [];
  const allow: PowerShellRuleInput[] = [];
  forEachCommandRule(scopes, (rule, spec) => {
    if (spec.kind !== "powershell") return;
    const restriction = rule.action === "allow" ? spec : { ...spec, tokens: restrictionTokens(spec.tokens) };
    (rule.action === "deny" ? deny : rule.action === "ask" ? ask : allow).push({ pattern: rule.pattern, spec, restriction });
  });
  return { deny, ask, allow };
}

// A rule restricts (deny or ask) every command it is a prefix of; an exact rule names one argv.
function matchesPowerShellRule(spec: PowerShellRuleSpecifier, argv: readonly (string | null)[]): boolean {
  if (spec.wildcard ? argv.length < spec.tokens.length : argv.length !== spec.tokens.length) return false;
  return spec.tokens.every((token, index) => argv[index] === token);
}

/** The words up to the first one Ave cannot read fit the rule, so what that word holds decides whether the rule matches. */
function mayMatchPowerShellRule(spec: PowerShellRuleSpecifier, argv: readonly (string | null)[]): boolean {
  const unread = argv.indexOf(null);
  return unread >= 0 && unread < spec.tokens.length && argv.slice(0, unread).every((word, index) => word === spec.tokens[index]);
}

// The name a deny or ask rule compares, on both sides: a directory path, a `Module\` qualifier, trailing dots (Win32 strips them) and an executable
// extension are dropped, case is
// folded and an alias resolves to its cmdlet, so `C:\Git\bin\git.exe`, `GIT` and `git` meet `PowerShell(git push *)`, and
// `Microsoft.PowerShell.Management\Remove-Item`, `ri` and `PowerShell(gci *)`'s `gci` meet their cmdlets. Matching more only narrows; an allow keeps
// comparing the literal identity (`matchesPowerShellRule` on the unnormalized tokens).
function restrictionTokens<T extends string | null>(tokens: readonly T[]): T[] {
  const values = tokens.map((token) => typeof token === "string" ? literalRuleWord(token, "powershell") ?? token : token);
  const head = values[0];
  if (typeof head !== "string") return [...values] as T[];
  const base = head.slice(Math.max(head.lastIndexOf("\\"), head.lastIndexOf("/")) + 1).replace(/\.+$/, "").replace(/\.(?:exe|com|cmd|bat)$/i, "").replace(/\.+$/, "");
  const name = canonicalPowerShellName(base.length > 0 ? base : head);
  const policy = POWERSHELL_COMMAND_POLICIES[name];
  return [name as T, ...values.slice(1).map((token) => {
    if (typeof token !== "string") return token as T;
    const normalized = token.replace(/[\u2013-\u2015]/g, "-");
    const parameter = policy !== undefined && policy.native === undefined ? /^(-[A-Za-z][A-Za-z0-9]*)(:[\s\S]*)?$/.exec(normalized) : null;
    return (parameter ? parameter[1]!.toLowerCase() + (parameter[2] ?? "") : normalized) as T;
  })];
}

/** The forms of a command that a deny or ask rule compares: its words, and the same without the tool's global options, as for Bash. */
function restrictedForms(argv: readonly (string | null)[]): (string | null)[][] {
  const words = restrictionTokens(argv);
  const bare = stripGlobalOptions(words.map((word) => word ?? undefined));
  return bare.length === words.length ? [words] : [words, bare.map((word) => word ?? null)];
}

/**
 * What a deny or ask rule makes of the commands a text starts, those in functions, blocks, `iex` and child shells included: the rule that meets one, or
 * the `word` Ave could not read where the rule may meet one. An allow needs every command named and never reads this.
 */
function startedRestriction(parsed: ParsedPowerShellCommand, rules: readonly PowerShellRuleInput[]): { pattern: string; word?: string } | undefined {
  if (rules.length === 0) return undefined;
  const started = (powerShellStartedCommands(parsed, 0, parsed.command, undefined, "powershell") ?? []).map(({ words, unread }) => ({ forms: restrictedForms(words), unread }));
  const met = rules.find((rule) => started.some(({ forms }) => forms.some((argv) => matchesPowerShellRule(rule.restriction, argv))));
  if (met) return { pattern: met.pattern };
  for (const rule of rules) for (const { forms, unread } of started) {
    if (forms.some((argv) => mayMatchPowerShellRule(rule.restriction, argv))) return { pattern: rule.pattern, word: unread ?? "" };
  }
  return undefined;
}

// PowerShell rules use the same restriction precedence and whole-command allow requirement as Bash rules.
export function evaluatePowerShellSubject(
  subject: { command: PowerShellCommandInput; cwd?: string; exactAllowOnly: boolean; hostShellExecutionPlan?: HostShellExecutionPlan; hostTerminal?: HostTerminalRuleTarget },
  ...scopes: ReadonlyArray<readonly PermissionRule[]>
): ShellRuleEvaluation {
  const rules = collectPowerShellRules(...scopes);
  if (subject.hostTerminal) rules.allow = [];
  if (subject.exactAllowOnly) rules.allow = rules.allow.filter((rule) => !rule.spec.wildcard);
  const hasRestrictions = rules.deny.length > 0 || rules.ask.length > 0;
  if (!hasRestrictions && rules.allow.length === 0) return { decision: null, analysisComplete: true, reason: "no powershell rules" };
  const parsed = typeof subject.command === "string" ? parsePowerShellCommand(subject.command)
    : "syntax" in subject.command ? subject.command : parsePowerShellCommand(subject.command.command);
  const proofLimited = parsed.command.length > MAX_LITERAL_COMMAND_LENGTH;
  if (proofLimited && !hasRestrictions) return { decision: null, analysisComplete: true, reason: "literal command length limit exceeded" };
  const shape = proofLimited && hasRestrictions
    ? powerShellRuleShape(parsed, { restrictionsOnly: true })
    : powerShellRuleShape(parsed);
  if (hasRestrictions) {
    // A restriction also meets the command under every spelling of its name (`restrictionTokens`): over-matching a deny or ask only narrows, so the
    // normalization that rule identity refuses (an allow compares the literal name) is safe here.
    const visible = shape.ok ? shape.commands : shape.visible;
    const restricted = visible.map((argv) => ({ argv, forms: restrictedForms(argv) }));
    const matching = (list: readonly PowerShellRuleInput[]) => list.find((rule) => restricted.some(({ argv, forms }) =>
      matchesPowerShellRule(rule.spec, argv) || forms.some((form) => matchesPowerShellRule(rule.restriction, form))));
    const analysisComplete = shape.ok ? shape.opaque === null : shape.named === true;
    const deny = matching(rules.deny);
    if (deny) return { decision: "deny", analysisComplete, pattern: deny.pattern, reason: `deny rule ${deny.pattern}` };
    const ask = matching(rules.ask) ?? startedRestriction(parsed, rules.ask);
    if (ask) return { decision: "ask", analysisComplete, askMatch: ask.pattern, reason: `ask rule ${ask.pattern}` };
    if (!analysisComplete) {
      return { decision: null, analysisComplete, reason: `powershell rules could not inspect every command (${shape.ok ? shape.opaque : shape.reason})` };
    }
  }
  if (proofLimited) return { decision: null, analysisComplete: true, reason: "literal command length limit exceeded" };
  if (rules.allow.length === 0) return { decision: null, analysisComplete: true, reason: "no allow rule" };
  if (!shape.ok) return { decision: null, analysisComplete: true, reason: `unreadable: ${shape.reason}` };
  if (shape.opaque !== null) return { decision: null, analysisComplete: true, reason: shape.opaque };
  if (shape.commands.length === 0) return { decision: null, analysisComplete: true, reason: "no command" };
  const inspection = inspectPowerShellCommand(parsed, subject.cwd, undefined, subject.hostShellExecutionPlan);
  if (inspection.sensitive !== null || inspection.analysisLimited
    || (inspection.outcome === "unproven" && inspection.exactLiteralEvaluation !== true)) {
    return { decision: null, analysisComplete: true, reason: inspection.exfiltration ?? inspection.sensitive ?? inspection.ordinaryAsk ?? "Shell command requires runtime evaluation" };
  }
  if (inspection.exactLiteralEvaluation === true) rules.allow = rules.allow.filter((rule) => !rule.spec.wildcard);
  const proof = proveLiteralPowerShell(parsed, subject.hostShellExecutionPlan);
  if (!proof.proven) return { decision: null, analysisComplete: true, reason: proof.reason };
  const patterns: string[] = [];
  for (const argv of shape.commands) {
    const rule = rules.allow.find((candidate) => matchesPowerShellRule(candidate.spec, argv));
    if (!rule) return { decision: null, analysisComplete: true, reason: "a command is not covered by any allow rule" };
    if (!patterns.includes(rule.pattern)) patterns.push(rule.pattern);
  }
  return { decision: "allow", analysisComplete: true, patterns, reason: `allow rules ${patterns.join(", ")}` };
}

function topLevelStatements(node: ShellStatement): readonly ShellStatement[] {
  return node.kind === "sequence" ? node.statements : [node];
}

function bashBoundedDenyPrefix(command: string): { parsed?: ParsedShellCommand; firstStatementLimited?: true } {
  const outline = analyzeShell(command);
  if (!outline.ok) return {};
  const statements = topLevelStatements(outline.program);
  const source = Buffer.from(command);
  let best: ParsedShellCommand | undefined;
  let low = 1;
  let high = statements.length;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const last = statements[count - 1];
    if (last === undefined) break;
    const prefix = source.subarray(0, last.source.end).toString();
    const analysis = prefix.length <= SHELL_FLOOR_INPUT_LIMIT
      ? analyzeShell(prefix, "bash", { totalTokens: MAX_SHELL_ANALYSIS_TOKENS }) : undefined;
    if (analysis?.ok) {
      const actual = topLevelStatements(analysis.program);
      if (actual.length === count && actual.every(({ source }, index) => {
        const expected = statements[index]?.source;
        return expected !== undefined && source.start === expected.start && source.end === expected.end;
      })) {
        best = { command: prefix, analysis, facts: new Map() };
        low = count + 1;
        continue;
      }
    }
    high = count - 1;
  }
  if (best !== undefined) return { parsed: best };
  return statements.length === 1 && command.length <= SHELL_FLOOR_INPUT_LIMIT &&
    (outline.totalTokens ?? 0) > MAX_SHELL_ANALYSIS_TOKENS ? { firstStatementLimited: true } : {};
}

/** Bash may prove a deny from a parser-verified prefix. PowerShell requires analysis of the full command within budget. */
export function shellDenyOnBoundedPrefix(input: {
  command: string;
  dialect: "bash" | "powershell";
  cwd?: string | undefined;
  parsed?: ParsedShellCommand | undefined;
  parsedPowerShell?: ParsedPowerShellCommand | undefined;
  analysisLimited?: boolean;
  ruleScopes: ReadonlyArray<readonly PermissionRule[]>;
}): { pattern?: string; unreadable?: true; analysisRefused?: true; undecided?: { word: string; pattern: string } } {
  const { command, dialect, cwd, parsed, parsedPowerShell, ruleScopes } = input;
  if (dialect === "bash" && command.length > SHELL_FLOOR_INPUT_LIMIT + SHELL_LITERAL_DATA_LIMIT) return {};
  const denies = ruleScopes.map((scope) => scope.filter((rule) => rule.action === "deny"));
  if (dialect === "bash") {
    const rules = collectShellRuleSet(false, ...denies);
    if (rules.deny.length === 0) return {};
    const bounded = parsed?.analysis.ok ? { parsed }
      : bashBoundedDenyPrefix(command);
    const evaluated = evaluateShellRules(bounded.parsed ?? parsed ?? { command, analysis: { ok: false, reason: "No completed shell statement" }, facts: new Map() }, rules, cwd);
    if (evaluated.decision === "deny") return { pattern: evaluated.pattern };
    if (evaluated.decision === null && evaluated.undecided) return { analysisRefused: true, undecided: evaluated.undecided };
    if (evaluated.decision === null && evaluated.pastLimit || "firstStatementLimited" in bounded && bounded.firstStatementLimited) return { analysisRefused: true };
    return evaluated.analysisComplete ? {} : { unreadable: true };
  }
  const powerShellDenies = collectPowerShellRules(...denies).deny;
  if (powerShellDenies.length === 0) return {};
  if (input.analysisLimited || command.length > SHELL_FLOOR_INPUT_LIMIT) return { analysisRefused: true };
  const parsedCommand = parsedPowerShell ?? parsePowerShellCommand(command);
  if (allPipelines(parsedCommand) === undefined) return { analysisRefused: true };
  const evaluated = evaluatePowerShellSubject({ command: parsedCommand, cwd, exactAllowOnly: false }, ...denies);
  if (evaluated.decision === "deny") return { pattern: evaluated.pattern };
  const started = startedRestriction(parsedCommand, powerShellDenies);
  if (started !== undefined) return started.word === undefined ? { pattern: started.pattern }
    : { analysisRefused: true, undecided: { word: started.word, pattern: started.pattern } };
  return evaluated.analysisComplete ? {} : { unreadable: true };
}
