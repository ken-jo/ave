// A rule an approval card saves (owner 2026-10-25, unified approval card). The renderer names only the choice's action and scope and, when the person edited it, the rule text; every authority — which rule kinds the card may save, the rule it derived, the request the rule must decide — comes from the host's pending request snapshot. Invalid input fails with a named error, never by narrowing or guessing.
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import type { ApprovalGate } from "./approval-gate.js";
import type { PermissionManager } from "./permission-manager.js";
import { gitBashExecutableCurrent } from "./rules/git-bash-executable.js";
import { RuleSpecifierError, canonicalRuleSpecifier, isOfferedGitBashRule, matchesWebFetchHost, normalizeRuleSpecifierInput, parseRuleSpecifier } from "./rules/rule-specifier.js";
import { isWildcardShellRule, shellRuleCoversCommand } from "./rules/shell-rule-approval.js";
import { maskSensitiveData } from "../audit/dlp-filter.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { withSharedWindowsPathFacts } from "../shared/windows-boot-path-facts.js";
import { isShellRuleSaveScope, type ShellRuleSaveScope } from "../shared/permissions-events.js";
import { errorMessage } from "../shared/error-message.js";
import { AveHomeConfigurationRefusedWriteError } from "../shared/ave-home.js";
import { HOME_FOLDER_REFUSED } from "../shared/permissions-events.js";

import { assertApprovalPersistenceCurrent, refreshApprovalPersistence, type ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import { runGrantKeyOfSession } from "./run-grants.js";
import { ProjectRuleScopeChangedError, matchesProjectRuleRootBinding } from "./rules/project-rule-files.js";
import { isCurrentIssuedHostShellExecutionPlan } from "./host-shell-execution-plan-issuance.js";

type RequestSnapshot = NonNullable<ReturnType<ApprovalGate["getRequestSnapshot"]>>;

// The card warns before saving an edited wildcard allow; the host repeats it in the result so the warning is never only a renderer claim.
const WILDCARD_ALLOW_SANDBOXED_ONLY = "wildcard-allow-sandboxed-only" as const;
const WILDCARD_ALLOW_BROADER_SCOPE = "wildcard-allow-broader-scope" as const;

export type ApprovalRuleSaveResult =
  | {
    readonly ok: true;
    readonly action: "allow" | "deny";
    readonly scope: ShellRuleSaveScope;
    readonly pattern: string;
    readonly edited: boolean;
    readonly warning?: typeof WILDCARD_ALLOW_SANDBOXED_ONLY | typeof WILDCARD_ALLOW_BROADER_SCOPE;
  }
  | { readonly ok: false; readonly error: string; readonly message?: string };

type SavedRule = Extract<ApprovalRuleSaveResult, { ok: true }>;
type RefusedRule = Extract<ApprovalRuleSaveResult, { ok: false }>;

/** A card rule that passed every check its request allows. `persist` writes it; with `checkOnly` it stops after the currency
 * checks, before the write. */
export interface ApprovalCardRulePlan {
  readonly ok: true;
  readonly saved: SavedRule;
  persist(authority?: ApprovalPersistenceGuard, checkOnly?: boolean): Promise<ApprovalRuleSaveResult>;
}

const fail = (error: string, message?: string): RefusedRule =>
  message === undefined ? { ok: false, error } : { ok: false, error, message };

// What the save depends on, once its action and scope are known: the rule to store (edited or derived) and whether the request admits this save.
type Target =
  | { readonly kind: "shell"; readonly snapshot: RequestSnapshot; readonly context: NonNullable<RequestSnapshot["shellRule"]> }
  | { readonly kind: "network"; readonly snapshot: RequestSnapshot; readonly context: NonNullable<RequestSnapshot["egress"]> };

function targetOf(snapshot: RequestSnapshot): Target | undefined {
  if (snapshot.shellRule !== undefined) return { kind: "shell", snapshot, context: snapshot.shellRule };
  if (snapshot.egress !== undefined) return { kind: "network", snapshot, context: snapshot.egress };
  return undefined;
}

// Where an allow at `scope` may be saved for this request, or the error that refuses it.
function allowRefusal(target: Target, scope: ShellRuleSaveScope): string | undefined {
  // "Allow for this run" is a shell card's choice, offered where its session allow is, to a stage session of a live attended run.
  // A network card keeps its own grant lifetimes.
  if (scope === "run") {
    if (target.kind !== "shell") return "scope-not-offered";
    if (!target.context.sessionAllowed) return "one-shot-not-recordable";
    // The card must be one the host offered the run on (never a host-terminal or user-owned-surface card), whatever the renderer sends.
    return target.snapshot.runStage?.runAllowOffered !== true || runGrantKeyOfSession(target.snapshot.sessionId) === undefined ? "run-scope-unavailable" : undefined;
  }
  if (target.kind === "shell") {
    if (target.context.gitBashPrefixRule !== undefined && scope !== "project") return "scope-not-offered";
    const offered = scope === "session" ? target.context.sessionAllowed : target.context.persistentAllowed;
    return offered ? undefined : "one-shot-not-recordable";
  }
  // A host rule is offered exactly where the card offers the grant of the same lifetime: a local or unverified destination, or a shared identity, gets no persistent one, and a terminal tab has no conversation or project.
  const grantScope = scope === "always" ? "always" : scope;
  if (!target.context.scopes.includes(grantScope)) return "scope-not-offered";
  if (scope === "session" && target.snapshot.sessionId === undefined) return "missing-session";
  if (scope === "project" && target.context.projectCwd === undefined) return "scope-not-offered";
  return undefined;
}

function derivedRule(target: Target, action: "allow" | "deny"): string | null {
  if (target.kind === "network") return target.context.rule;
  return action === "allow" ? target.context.exactRule : target.context.denyRule;
}

// An edited rule in canonical spelling, or the error naming why it cannot be one.
function editedRule(text: string): { ok: true; pattern: string } | { ok: false; message: string } {
  try {
    return { ok: true, pattern: canonicalRuleSpecifier(normalizeRuleSpecifierInput(text)) };
  } catch (error) {
    if (error instanceof RuleSpecifierError) return { ok: false, message: error.message };
    throw error;
  }
}

// True when `pattern`, as `action`, decides this request: a shell rule of the card's own dialect that allows (or refuses) its command, or a host rule naming its destination.
function decidesRequest(target: Target, pattern: string, action: "allow" | "deny"): boolean {
  if (target.kind === "shell") {
    const command = target.snapshot.args && typeof target.snapshot.args === "object"
      ? (target.snapshot.args as Record<string, unknown>).command : undefined;
    if (typeof command !== "string") return false;
    return shellRuleCoversCommand(target.context.dialect, pattern, action, command, target.context.projectCwd, target.snapshot.verifiedShellCommand, target.snapshot.hostShellExecutionPlan);
  }
  if (maskSensitiveData(pattern).masked !== pattern) return false;
  const spec = parseRuleSpecifier(pattern);
  return spec.kind === "network" && matchesWebFetchHost(spec, target.context.host, target.context.port);
}

// Wildcards extend the allow beyond this exact action. Network rules decide
// sandboxed connections; shell prefixes also apply to matching host commands.
function isWildcardAllow(target: Target, pattern: string): boolean {
  if (target.kind === "shell") return isWildcardShellRule(pattern);
  const spec = parseRuleSpecifier(pattern);
  return spec.kind === "network" && spec.subdomains;
}

interface CardRuleAnswer {
  readonly decision: unknown;
  readonly scope: unknown;
  readonly displayedVerdictAtApproval: unknown;
  /** Holds the allow for a conversation or run (`ApprovalGate.connectionHolding`). */
  readonly connection?: RemoteControllerAuthority;
}

export async function saveApprovalCardRule(
  snapshot: RequestSnapshot,
  rule: Record<string, unknown>,
  answer: CardRuleAnswer,
  permissionManager: PermissionManager | undefined,
  authority?: ApprovalPersistenceGuard,
): Promise<ApprovalRuleSaveResult> {
  const plan = planApprovalCardRule(snapshot, rule, answer, permissionManager);
  return plan.ok ? plan.persist(authority) : plan;
}

export function planApprovalCardRule(...request: Parameters<typeof planCardRule>): ApprovalCardRulePlan | RefusedRule {
  const plan = planCardRule(...request);
  return plan.ok ? { ...plan, persist: (authority, checkOnly) => withSharedWindowsPathFacts(() => plan.persist(authority, checkOnly)) } : plan;
}

function planCardRule(
  snapshot: RequestSnapshot,
  rule: Record<string, unknown>,
  answer: CardRuleAnswer,
  permissionManager: PermissionManager | undefined,
): ApprovalCardRulePlan | RefusedRule {
  const { action, scope, pattern: edited } = rule;
  if (Object.keys(rule).some((key) => key !== "action" && key !== "scope" && key !== "pattern")) {
    return fail("invalid-rule", "A card rule names only its action, scope and, when edited, its pattern");
  }
  if ((action !== "allow" && action !== "deny") || !isShellRuleSaveScope(scope) || (edited !== undefined && typeof edited !== "string")) {
    return fail("invalid-rule", "A card rule needs action allow or deny, scope session, run, project or always, and an optional pattern string");
  }
  // "Always deny" is the only deny a card saves: user-global.
  if (action === "deny" && scope !== "always") return fail("invalid-rule", "A card saves a deny rule only as Always deny");
  // The record's own fields must describe the same choice.
  if (answer.decision !== action || answer.scope !== (scope === "session" || scope === "run" ? scope : "persistent")) {
    return fail("invalid-rule", "The rule's action and scope do not match the recorded decision");
  }
  // The sandbox-unavailable floor card saves only its session grant for this conversation; no rule text is involved.
  const floorGrant = snapshot.floorSessionGrant;
  if (floorGrant !== undefined) {
    if (action !== "allow" || scope !== "session" || edited !== undefined) {
      return fail("one-shot-not-recordable", "This request can only allow shell commands for this session");
    }
    if (answer.displayedVerdictAtApproval !== snapshot.verdictAtApproval) return fail("verdict-mismatch");
    if (!permissionManager) return fail("no-permission-manager");
    const sessionId = snapshot.sessionId;
    if (sessionId === undefined) return fail("missing-session", "This request has no conversation session");
    const assertFloorGrantCurrent = (): void => {
      if (permissionManager.getPolicyEpoch() !== floorGrant.policyEpoch || !isCurrentIssuedHostShellExecutionPlan(floorGrant.plan)) {
        throw new Error("The floor approval changed before the session grant could be saved");
      }
    };
    const saved = { ok: true, action: "allow", scope: "session", pattern: floorGrant.code, edited: false } as const;
    return { ok: true, saved, persist: async (authority, checkOnly) => {
      try {
        await refreshApprovalPersistence(authority);
        assertFloorGrantCurrent();
        await refreshApprovalPersistence(authority);
        assertApprovalPersistenceCurrent(authority);
        assertFloorGrantCurrent();
        if (!checkOnly) permissionManager.addFloorSessionGrant(sessionId, floorGrant, answer.connection);
      } catch (error) {
        if (error instanceof ProjectRuleScopeChangedError) return fail("project-scope-changed");
        return fail("rule-save-failed", errorMessage(error));
      }
      return saved;
    } };
  }
  // "Allow for this conversation": the host-derived subject of this card, held in memory for this conversation only; no rule text.
  const conversationGrant = snapshot.shellConversationGrant;
  if (conversationGrant !== undefined && action === "allow" && scope === "session") {
    if (edited !== undefined) return fail("one-shot-not-recordable", "This request can only allow this command for this conversation");
    if (answer.displayedVerdictAtApproval !== snapshot.verdictAtApproval) return fail("verdict-mismatch");
    if (!permissionManager) return fail("no-permission-manager");
    const sessionId = snapshot.answerSessionId;
    if (sessionId === undefined) return fail("missing-session", "This request has no conversation session");
    const assertConversationGrantCurrent = (): void => {
      if (permissionManager.getPolicyEpoch() !== conversationGrant.policyEpoch) throw new Error("The approval changed before the conversation allow could be saved");
    };
    const saved = { ok: true, action: "allow", scope: "session", pattern: "conversation", edited: false } as const;
    return { ok: true, saved, persist: async (authority, checkOnly) => {
      try {
        await refreshApprovalPersistence(authority);
        assertConversationGrantCurrent();
        assertApprovalPersistenceCurrent(authority);
        if (!checkOnly) permissionManager.addShellConversationGrant(sessionId, conversationGrant.subject, answer.connection);
      } catch (error) {
        if (error instanceof ProjectRuleScopeChangedError) return fail("project-scope-changed");
        return fail("rule-save-failed", errorMessage(error));
      }
      return saved;
    } };
  }
  const target = targetOf(snapshot);
  if (target === undefined) return fail("invalid-rule", "This request has no rule a card can save");
  if (target.kind === "shell" && action === "deny" && !target.context.denyAllowed) return fail("one-shot-not-recordable", "This request cannot create a deny rule");
  if (action === "allow") {
    const refusal = allowRefusal(target, scope);
    if (refusal !== undefined) return fail(refusal, "This request cannot create an allow rule at that scope");
  }
  let pattern: string | null;
  if (edited === undefined) {
    pattern = derivedRule(target, action);
    if (pattern === null) return fail("rule-required", "This request has no derived rule; edit one to save");
  } else {
    const parsed = editedRule(edited);
    if (!parsed.ok) return fail("invalid-rule", parsed.message);
    pattern = parsed.pattern;
  }
  try {
    if (target.kind === "shell" && target.context.gitBashPrefixRule !== undefined) {
      const spec = parseRuleSpecifier(pattern);
      if (!isOfferedGitBashRule(spec, pattern, target.context.exactRule, target.context.gitBashPrefixRule)) return fail("invalid-rule");
    }
    if (!decidesRequest(target, pattern, action)) {
      return fail("rule-does-not-match", `${pattern} does not ${action === "allow" ? "allow" : "deny"} this request`);
    }
  } catch (error) {
    if (error instanceof RuleSpecifierError) return fail("invalid-rule", error.message);
    throw error;
  }
  if (answer.displayedVerdictAtApproval !== snapshot.verdictAtApproval) return fail("verdict-mismatch");
  if (!permissionManager) return fail("no-permission-manager");
  const warning = action === "allow" && isWildcardAllow(target, pattern)
    ? target.kind === "shell" ? WILDCARD_ALLOW_BROADER_SCOPE : WILDCARD_ALLOW_SANDBOXED_ONLY
    : undefined;
  const saved = { ok: true, action, scope, pattern, edited: edited !== undefined, ...(warning === undefined ? {} : { warning }) } as const;
  if (scope === "session" && snapshot.sessionId === undefined) return fail("missing-session", "This request has no conversation session");
  if (scope === "project" && target.context.projectCwd === undefined) return fail("scope-not-offered", "This request has no project");
  const needsExecutable = target.kind === "shell" && target.context.gitBashPrefixRule !== undefined;
  const executable = needsExecutable ? snapshot.gitBashExecutable : undefined;
  if (needsExecutable && executable === undefined) return fail("one-shot-not-recordable");
  return { ok: true, saved, persist: async (authority, checkOnly) => {
    try {
      if (executable !== undefined) {
        const source = authority;
        const isCurrent = () => (source?.isCurrent() ?? true) && gitBashExecutableCurrent(executable);
        authority = { isCurrent, refresh: async () => await (source?.refresh() ?? true) && isCurrent() };
      }
      await refreshApprovalPersistence(authority);
      if (checkOnly) return withLocalityDecision(() => {
        assertApprovalPersistenceCurrent(authority);
        // The write binds a project rule to its issued root; the check asks the same of the directory as it is now.
        const root = target.snapshot.shellRuleProjectRoot;
        if (scope === "project" && target.kind === "shell" && target.context.projectCwd !== undefined &&
            (root === undefined || !matchesProjectRuleRootBinding(target.context.projectCwd, root))) return fail("project-scope-changed");
        return saved;
      });
      assertApprovalPersistenceCurrent(authority);
      if (scope === "session") {
        if (snapshot.sessionId === undefined) return fail("missing-session", "This request has no conversation session");
        await refreshApprovalPersistence(authority);
        assertApprovalPersistenceCurrent(authority);
        permissionManager.addSessionRule(snapshot.sessionId, pattern, answer.connection);
      } else if (scope === "run") {
        await refreshApprovalPersistence(authority);
        assertApprovalPersistenceCurrent(authority);
        // Asked again after the waits, with nothing awaited before the rule is added: a run that ended meanwhile gets no rule.
        if (snapshot.sessionId === undefined || snapshot.runStage?.runAllowOffered !== true || runGrantKeyOfSession(snapshot.sessionId) === undefined) {
          return fail("run-scope-unavailable", "This request's run has ended or takes no run allow");
        }
        permissionManager.addRunRule(snapshot.sessionId, pattern, answer.connection);
      } else if (scope === "project") {
        const projectCwd = target.context.projectCwd;
        if (projectCwd === undefined) return fail("scope-not-offered", "This request has no project");
        const expectedProjectRoot = target.snapshot.shellRuleProjectRoot;
        if (target.kind === "shell" && expectedProjectRoot === undefined) return fail("project-scope-changed");
        await permissionManager.addRulePersist({ pattern, action,
          ...(executable === undefined ? {} : { gitBashExecutable: executable.executable }),
        }, {
          kind: "project",
          projectCwd,
          ...(target.kind === "shell" ? { expectedProjectRoot } : {}),
        }, ...(authority ? [authority] as const : []));
      } else {
        await permissionManager.addRulePersist({ pattern, action }, { kind: "user" }, ...(authority ? [authority] as const : []));
      }
    } catch (error) {
      if (error instanceof ProjectRuleScopeChangedError) return fail("project-scope-changed");
      // The home's rule stores refuse writes while boot refuses the folder: the card answers once instead and says why.
      if (error instanceof AveHomeConfigurationRefusedWriteError) return fail(HOME_FOLDER_REFUSED, error.message);
      // A rule that validated but could not be stored (a refused allow prefix, a corrupt file, a lock or I/O) is reported as a failed save.
      return fail("rule-save-failed", errorMessage(error));
    }
    return saved;
  } };
}
