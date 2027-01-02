// Unknown/unvouched identities deny; workers reach only declared/model endpoints, never prompt or inherit shell grants. Shells require a matching grant or explicit foreground approval; disabled asks and unattended calls deny.
// Decide by name before DNS/routing, then recheck the resolved destination class; changed classes require fresh consent. Match origin in both phases so grants stay within their approved destination class. Exceptions and every value except literal true deny; audit each final decision with its reason.
import { nobodyToAsk } from "../shared/turn-start.js";
import { isIP } from "node:net";
import { AveHomeConfigurationRefusedWriteError } from "../shared/ave-home.js";
import { isRemoteControllerBoundToSession, refreshRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import type { ToolApprovalWait } from "../tools/executor-ceiling.js";
import type { NetworkPermissionEvaluation } from "./permission-manager.js";
import { StalePermissionPolicyError } from "./persisted-policy-version.js";
import {
  ApprovalPersistenceError,
  assertApprovalPersistenceCurrent,
  invocationApprovalPersistenceGuard,
  refreshApprovalPersistence,
} from "./approval-persistence-guard.js";
import { NO_APPROVER_MESSAGE } from "./decision-pipeline.js";
import type { SandboxAskCallback } from "./sandbox-config-types.js";
import { matchesDomainPatternWithPort } from "./egress-relay/domain-pattern.js";
import type { SandboxEgressDecisionAuditEntry, EgressDecisionBasis } from "./egress-observation.js";
import { maskSensitiveData, redactHomePathsInText } from "../audit/dlp-filter.js";
import { errorMessage } from "../shared/error-message.js";
import { createLogger } from "../lib/logger.js";
import type { EgressIdentityStrength } from "../shared/sandbox-capability-info.js";
import type { EgressInvocationOwner, ShellEgressContext, ShellEgressOwner } from "./egress-invocations.js";
import {
  canonicalEgressHost,
  egressDestinationNetwork,
  egressScopesForNetwork,
  type EgressDestinationNetwork,
  egressGrantScopesFor,
  isValidEgressPort,
  type EgressDestination,
  type EgressGrantDestination,
  type EgressGrantStore,
  type EgressGrantSubject,
} from "./egress-grants.js";
import type { EgressGrantNetwork, EgressGrantScope } from "../shared/egress-grant-scopes.js";
import { auditInvocationFor, noteCallbackDecision } from "./egress-deny-monitor.js";
import { projectRuleRoot } from "./rules/project-rule-files.js";
import { observeAgentTerminalEgressDecision } from "../tools/agent-terminal-observation.js";

// Shell connections use the approval card of the issuing conversation.
export type EgressApprovalRequest = EgressShellApprovalRequest;

// A Bash or PowerShell tool call's ask, on the approval dock.
export interface EgressShellApprovalRequest extends EgressApprovalRequestCommon {
  readonly headless?: boolean;
  readonly toolApprovalWait?: ToolApprovalWait;
  readonly permissionContext?: ShellEgressContext["permissionContext"];
  readonly onNoApprover?: () => void;
  readonly evaluation?: ShellNetworkPermissionEvaluation;
  readonly approvalSurface?: "interactive" | "unavailable";
  readonly origin: "shell";
  readonly sessionId: string | undefined;
  readonly toolName: ShellEgressOwner["toolName"];
  readonly toolUseId: string | undefined;
  readonly workspaceRoot?: string;
}

interface EgressApprovalRequestCommon {
  readonly destination: EgressDestination;
  // The scopes the card offers, narrowest first; never empty.
  readonly scopes: readonly EgressGrantScope[];
  // `local`: this machine or a private network; `unverified`: the upstream proxy resolves the name. The card says so for both, and offers no persistent scope.
  readonly network: EgressGrantNetwork;
  // A public name asked about before its address is known.
  readonly byName?: true;
  // Ends the ask when the call is cancelled.
  readonly abortSignal: AbortSignal | undefined;
}

// The approval result, including refusals issued by the host.
export type EgressApprovalAnswer =
  // `coversUnchecked`: a person said yes once on a card that told them the address may stay unchecked. A reviewer's allow never carries it.
  | { readonly allow: true; readonly scope: EgressGrantScope; readonly oneConnection?: true; readonly coversUnchecked?: true }
  | { readonly allow: false; readonly outcome: "controller-revoked" }
  | { readonly allow: false; readonly outcome?: never; readonly reason: string; readonly humanDenied?: true; readonly settledRefusal?: true;
      // The card was shown and ran out: the invocation gets no further card. "wait-used-up": no card was shown.
      readonly unanswered?: "person" | "owner-away" | "wait-used-up";
      readonly recheckRefusal?: { readonly kind: "recheck-failed" }
        | { readonly kind: "denied"; readonly rule?: NetworkPermissionEvaluation["rule"] } };

export type EgressApprovalRequester = (request: EgressApprovalRequest) => Promise<EgressApprovalAnswer>;

interface ShellNetworkPermissionRequest {
  readonly destination: EgressDestination;
  readonly context: ShellEgressContext;
  readonly network: EgressGrantNetwork;
  readonly scopes: readonly EgressGrantScope[];
  readonly rememberedGrant?: EgressGrantScope;
  /** The user wrote this address of this computer in the conversation. */
  readonly typedOwnAddress?: boolean;
}

interface ShellNetworkPermissionSnapshot extends NetworkPermissionEvaluation {
  readonly policyEpoch: string;
  /** The epoch without memory-only allow-rule steps (`PermissionManager.getPolicyContextEpoch`), for the card's answer. */
  readonly policyContextEpoch: string;
  readonly approvalIdentity: string;
}

interface ShellNetworkPermissionEvaluation extends ShellNetworkPermissionSnapshot {
  readonly recheck: (rememberedGrant: EgressGrantScope | undefined, approvalSurface: ShellEgressContext["approvalSurface"]) => ShellNetworkPermissionSnapshot;
}

export type ShellNetworkPermissionEvaluator = (request: ShellNetworkPermissionRequest) => Promise<ShellNetworkPermissionEvaluation>;

export interface EgressAskDeps {
  // The identity strength of this kind of process on this host (`egressIdentityStrength`).
  readonly identityStrength: (kind: "shell" | "extension", context?: Parameters<SandboxAskCallback>[1]) => EgressIdentityStrength;
  // The live owner of a token (`egressInvocationOwner`).
  readonly ownerOf: (token: string) => EgressInvocationOwner | undefined;
  // The abort signal the token was opened with (`egressInvocationAbortSignal`).
  readonly abortSignalOf: (token: string) => AbortSignal | undefined;
  // The hosts a worker may reach: its extension's declared domains plus the model endpoints the host configured, as sandbox-style patterns (`d`, `*.d`, optionally `:port`). `undefined` pluginId is a worker no extension owns.
  readonly workerAllowedDomains: (pluginId: string | undefined) => readonly string[];
  readonly grants: EgressGrantStore;
  readonly mcpNetworkRule?: import("./permission-manager.js").PermissionManager["networkRuleDecision"];
  // Every actual shell connection re-enters the common pipeline before any standing host grant can authorize it.
  readonly evaluateShellPermission: ShellNetworkPermissionEvaluator;
  // Human-card availability; agent shells still apply rules, grants and automatic review before a no-approver fallback.
  readonly shellAskEnabled: () => boolean;
  // The approval surface, once the conversation layer has one; undefined before.
  readonly requester: () => EgressApprovalRequester | undefined;
  // Writes the decision row (`emitSandboxAudit`).
  readonly audit: (entry: SandboxEgressDecisionAuditEntry) => void;
  readonly now?: () => Date;
}

// Fixed refusal reasons for the caller.
export const EGRESS_DENY_REASONS = {
  controllerRevoked: "remote-controller-revoked",
  unattributed: "unattributed connection",
  malformed: "malformed destination",
  workerOffList: "not on the extension's network allowlist",
  offline: "outbound network is disabled for this service",
  headless: NO_APPROVER_MESSAGE,
  noSurface: "host needs approval; no approval surface is available",
  failed: "network approval failed",
  reserved: "link-local, metadata, unspecified, multicast and broadcast addresses are never reachable from the sandbox",
  denyRule: "denied by host rule",
} as const;

interface Decision {
  readonly allow: boolean;
  readonly basis: EgressDecisionBasis;
  readonly scope: EgressGrantScope | null;
  readonly reason: string | null;
  // A name-phase allow: the resolved phase decides, and nothing is audited yet.
  readonly provisional?: true;
  // The host whose card nobody answered. This refusal follows from it.
  readonly unansweredHost?: string;
  // The host not asked about, because the command had no time left to wait for answers.
  readonly unaskedHost?: string;
  // Names nobody: no record, observation or audit row carries the key or owner.
  readonly unattributed?: true;
  readonly onAllow?: () => Decision | undefined;
  readonly recheck?: () => Decision;
}

// A person's allow given by name, held until the resolved phase confirms the destination's class.
interface HeldAnswer {
  readonly scope: EgressGrantScope;
  readonly scopes: readonly EgressGrantScope[];
  readonly network: Exclude<EgressDestinationNetwork, "reserved">;
  readonly at: number;
  readonly oneConnection?: true;
  readonly policyEpoch?: string;
  readonly approvalIdentity?: string;
  readonly connection: object | undefined;
  readonly coversUnchecked?: true;
}

// The verified invocation: its signal when its key was accepted, its number, and whether it is still that invocation.
interface LiveInvocation {
  readonly signal: AbortSignal | undefined;
  readonly generation: number;
  /** What stands for this invocation alone, and only while it lives. */
  readonly identity: object;
  readonly live: () => boolean;
}

interface Verified {
  key?: string;
  owner?: EgressInvocationOwner;
  invocation?: LiveInvocation;
}

// How long a held answer waits for its resolved phase, and how many are kept.
const HELD_ANSWER_TTL_MS = 120_000;
const MAX_HELD_ANSWERS = 256;

const deny = (basis: EgressDecisionBasis, reason: string, scope: EgressGrantScope | null = null): Decision =>
  ({ allow: false, basis, scope, reason });
const allow = (basis: EgressDecisionBasis, scope: EgressGrantScope | null): Decision =>
  ({ allow: true, basis, scope, reason: null });
const provisional = (basis: EgressDecisionBasis, scope: EgressGrantScope | null): Decision =>
  ({ allow: true, basis, scope, reason: null, provisional: true });
const log = createLogger("egress-ask");

const unattributed = (): Decision =>
  ({ allow: false, basis: "policy", scope: null, reason: EGRESS_DENY_REASONS.unattributed, unattributed: true });
const revokedConnection = (): Decision => deny("policy", EGRESS_DENY_REASONS.controllerRevoked);

function networkDenial(evaluation: {
  readonly permission: Pick<NetworkPermissionEvaluation["permission"], "reason">;
  readonly rule?: NetworkPermissionEvaluation["rule"];
}): Decision {
  return evaluation.rule?.decision === "deny"
    ? deny("rule", `${EGRESS_DENY_REASONS.denyRule} ${evaluation.rule.pattern}`)
    : deny("policy", evaluation.permission.reason);
}

function invocationRefusal({ owner, invocation }: Verified): Decision | undefined {
  if (invocation?.live() !== true) return unattributed();
  if (owner?.kind === "shell" &&
    !isRemoteControllerBoundToSession(owner.context.permissionContext?.remoteControllerAuthority, owner.context.sessionId)) {
    return revokedConnection();
  }
}

// A person's answer, before it becomes a grant: the scope chosen among those offered.
type AskAnswer =
  | { readonly allow: true; readonly scope: EgressGrantScope; readonly scopes: readonly EgressGrantScope[]; readonly oneConnection?: true; readonly coversUnchecked?: true; readonly policyEpoch?: string; readonly approvalIdentity?: string }
  | { readonly allow: false; readonly decision: Decision; readonly settledRefusal?: true };

// Whether `host:port` matches one allowlist entry, by the sandbox runtime's own `allowedDomains` matcher (`d` exactly, `*.d` strictly under `d`, `*` anything, an optional `:port` suffix), so a worker reaches exactly what the shared allowlist let it reach before the lists were split per extension.
// Not the relay's RelayAllowEntry: that one requires a port and has no bare `*`, so one grammar for both would widen or narrow extension allowlists.
export function egressAllowlistMatches(entries: readonly string[], destination: EgressDestination): boolean {
  return entries.some((entry) =>
    typeof entry === "string" && matchesDomainPatternWithPort(destination.host, destination.port, entry));
}

// Who a grant for this owner is held for.
function grantSubject(token: string, owner: ShellEgressOwner): EgressGrantSubject {

  return { token, sessionId: owner.context.sessionId, projectRoot: egressProjectRoot(owner.context.workspaceRoot), origin: "shell" };
}

// The project a shell call's "This project" grant keys on: the repository root of its working directory, the same root a project `Bash(...)` rule applies to (five-choice cards). A relative working directory is a host contract violation and throws, which the callback turns into an audited deny.
function egressProjectRoot(cwd: string | undefined): string | undefined {
  return cwd === undefined ? undefined : projectRuleRoot(cwd);
}

// A connection whose one-use answer was taken by another connection asks again.
const ASK_AGAIN = Symbol("ask-again");

export function createEgressAskCallback(deps: EgressAskDeps): SandboxAskCallback {
  // The ask in flight per (invocation, destination). `onceTaken` marks a one-connection answer as spent: it lets exactly one connection through.
  const pendingAsks = new Map<string, { readonly answer: Promise<AskAnswer>; onceTaken: boolean; uncheckedTaken: boolean }>();
  const now = deps.now ?? (() => new Date());

  // Each verified invocation's number, so a token that comes to name a later invocation never meets an earlier one's pending ask or held answer.
  const generations = new WeakMap<object, number>();
  let generationCount = 0;

  // After a card that nobody answered, its refusal also answers every later question of the same invocation.
  const unansweredRefusals = new WeakMap<object, AskAnswer>();

  // Answers given by name, per (invocation, destination), one per connection that asked, waiting for that connection's resolved phase.
  const heldAnswers = new Map<string, HeldAnswer[]>();
  let heldCount = 0;
  const holdKey = (token: string, generation: number, destination: EgressDestination, strength: EgressIdentityStrength): string =>
    `${token}\n${generation}\n${destination.host}\n${destination.port}\n${strength}`;
  const holdAnswer = (key: string, answer: HeldAnswer): void => {
    // Bounded: past the cap the oldest held answers are dropped, and their connections are asked again in the resolved phase (never allowed).
    while (heldCount >= MAX_HELD_ANSWERS) {
      const oldest = heldAnswers.keys().next().value;
      if (oldest === undefined) break;
      heldCount -= heldAnswers.get(oldest)!.length;
      heldAnswers.delete(oldest);
    }
    const list = heldAnswers.get(key) ?? [];
    list.push(answer);
    heldAnswers.set(key, list);
    heldCount += 1;
  };
  const takeHeldAnswer = (key: string, connection: object | undefined): HeldAnswer | undefined => {
    const list = heldAnswers.get(key);
    const index = list?.findIndex((answer) => answer.connection === connection) ?? -1;
    const held = index < 0 ? undefined : list?.splice(index, 1)[0];
    if (held !== undefined) heldCount -= 1;
    if (list !== undefined && list.length === 0) heldAnswers.delete(key);
    return held !== undefined && now().getTime() - held.at < HELD_ANSWER_TTL_MS ? held : undefined;
  };

  const ask = async (
    token: string,
    { generation, identity }: LiveInvocation,
    owner: ShellEgressOwner,
    destination: EgressDestination,
    network: Exclude<EgressDestinationNetwork, "reserved">,
    strength: EgressIdentityStrength,
    evaluation: ShellNetworkPermissionEvaluation,
    byName: boolean,
  ): Promise<AskAnswer | typeof ASK_AGAIN> => {
    // Concurrent connections from this invocation to the same destination and class share the pending card.
    const key = `${token}\n${generation}\n${destination.host}\n${destination.port}\n${network}\n${strength}\n${evaluation?.policyEpoch ?? ""}\n${evaluation?.approvalIdentity ?? ""}`;
    let pending = pendingAsks.get(key);
    if (pending === undefined) {
      const unanswered = unansweredRefusals.get(identity);
      if (unanswered !== undefined) return unanswered;
      const entry = { answer: startAsk(token, identity, owner, destination, network, strength, evaluation, byName).finally(() => pendingAsks.delete(key)), onceTaken: false, uncheckedTaken: false };
      pendingAsks.set(key, entry);
      pending = entry;
    }
    const answer = await pending.answer;
    // A one-connection answer is spent by the first waiter.
    if (answer.allow && answer.scope === "once" && answer.oneConnection) {
      if (pending.onceTaken) return ASK_AGAIN;
      pending.onceTaken = true;
    }
    // Only one of the connections that share the card may go on unchecked.
    if (byName && answer.allow && answer.coversUnchecked) {
      if (pending.uncheckedTaken) return { ...answer, coversUnchecked: undefined };
      pending.uncheckedTaken = true;
    }
    return answer;
  };

  const startAsk = async (
    token: string,
    identity: object,
    owner: ShellEgressOwner,
    destination: EgressDestination,
    network: Exclude<EgressDestinationNetwork, "reserved">,
    strength: EgressIdentityStrength,
    evaluation: ShellNetworkPermissionEvaluation,
    byName: boolean,
  ): Promise<AskAnswer> => {
    const requester = deps.requester();
    if (requester === undefined) {
      const noApprover = nobodyToAsk(owner.context) || !deps.shellAskEnabled();
      if (noApprover) owner.context.onNoApprover?.();
      return { allow: false, decision: deny("prompt", noApprover ? NO_APPROVER_MESSAGE : EGRESS_DENY_REASONS.noSurface) };
    }
    const subject = grantSubject(token, owner);
    const scopes = egressScopesForNetwork(egressGrantScopesFor(strength), network).filter((scope) =>
      scope === "session" ? subject.sessionId !== undefined
      : scope === "project" ? subject.projectRoot !== undefined
      : true);
    const answer = await requester({
      origin: "shell",
      workspaceRoot: owner.context.workspaceRoot,
      sessionId: owner.context.sessionId,
      toolName: owner.toolName,
      toolUseId: owner.toolUseId,
      headless: owner.context.headless === true,
      ...(owner.context.toolApprovalWait ? { toolApprovalWait: owner.context.toolApprovalWait } : {}),
      ...(owner.context.permissionContext ? { permissionContext: owner.context.permissionContext } : {}),
      ...(owner.context.onNoApprover ? { onNoApprover: owner.context.onNoApprover } : {}),
      ...(evaluation ? { evaluation } : {}),
      approvalSurface: deps.shellAskEnabled() ? owner.context.approvalSurface : "unavailable",
      destination,
      scopes,
      network,
      ...(byName && network === "public" && isIP(destination.host) === 0 ? { byName: true as const } : {}),
      abortSignal: deps.abortSignalOf(token),
    });
    if (!answer.allow) {
      if (answer.outcome === "controller-revoked") {
        return { allow: false, decision: revokedConnection(), settledRefusal: true };
      }
      const recheck = answer.recheckRefusal;
      const decision = recheck?.kind === "denied"
        ? networkDenial({ permission: { reason: answer.reason }, rule: recheck.rule })
        : deny(recheck?.kind === "recheck-failed" ? "policy" : "prompt", answer.reason);
      const refusal: AskAnswer = { allow: false,
        decision: answer.unanswered === "person" ? { ...decision, unansweredHost: destination.host }
          : answer.unanswered === "wait-used-up" ? { ...decision, unaskedHost: destination.host } : decision,
        ...(answer.humanDenied || answer.settledRefusal ? { settledRefusal: true as const } : {}) };
      if (answer.unanswered === "person" || answer.unanswered === "owner-away") unansweredRefusals.set(identity, refusal);
      if (answer.unanswered === "person" || answer.unanswered === "wait-used-up") owner.context.onUnanswered?.(destination.host, answer.unanswered);
      return refusal;
    }
    // A scope the card did not offer is the requester's bug, not a grant.
    if (!scopes.includes(answer.scope)) throw new Error(`egress grant: scope ${answer.scope} was not offered`);
    if (evaluation?.permission.forceModal && answer.scope !== "once") throw new Error("Forced network approval cannot create a standing grant");
    return { allow: true, scope: answer.scope, scopes,
      ...(answer.oneConnection || evaluation?.permission.forceModal ? { oneConnection: true as const } : {}),
      ...(answer.coversUnchecked && answer.scope === "once" ? { coversUnchecked: true as const } : {}),
      ...(evaluation ? { policyEpoch: evaluation.policyEpoch, approvalIdentity: evaluation.approvalIdentity } : {}) };
  };

  const recordGrantUse = (scope: EgressGrantScope, subject: EgressGrantSubject, destination: EgressGrantDestination): (() => Decision | undefined) => () => {
    if (deps.grants.matchingLoadedScope(subject, destination, [scope], { verifyPersistent: true }) === undefined) {
      return deny("policy", "Network destination grant is no longer available.");
    }
    deps.grants.noteUse(scope, subject, destination);
  };

  // Make the grant a person's answer chose, and allow.
  const grantAnswer = async (
    token: string,
    owner: ShellEgressOwner,
    destination: EgressGrantDestination,
    scope: EgressGrantScope,
    scopes: readonly EgressGrantScope[],
    invocation: LiveInvocation,
    oneConnection?: true,
    checkDeny?: () => Decision | undefined,
  ): Promise<Decision> => {
    const invocationAuthority = invocationApprovalPersistenceGuard(owner.context.permissionContext?.remoteControllerAuthority, owner.context.sessionId, invocation.signal);
    const authority = checkDeny === undefined ? invocationAuthority : {
      isCurrent: () => (invocationAuthority?.isCurrent() ?? true) && checkDeny() === undefined,
      refresh: async () => (await invocationAuthority?.refresh()) ?? true,
    };
    const subject = grantSubject(token, owner);
    // A one-connection answer is spent here. Longer scopes fence their own commit.
    const holdsGrant = scope !== "once" || !oneConnection;
    let grantedScope = scope;
    try {
      if (holdsGrant) {
        try {
          await deps.grants.grant(scope, scopes, subject, destination, undefined, invocation.signal, authority);
        } catch (error) {
          // A project or always grant cannot be kept while boot refuses the home folder.
          if (!(error instanceof AveHomeConfigurationRefusedWriteError)) throw error;
          grantedScope = "once";
        }
      }
      if (authority && (!holdsGrant || grantedScope !== scope)) await refreshApprovalPersistence(authority);
      if (!invocation.live()) return unattributed();
      const denied = checkDeny?.();
      if (denied !== undefined) return denied;
      assertApprovalPersistenceCurrent(authority);
      return {
        ...allow("prompt", grantedScope),
        ...(holdsGrant && grantedScope === scope ? { onAllow: recordGrantUse(scope, subject, destination) } : {}),
      };
    } catch (error) {
      if (!invocation.live()) return unattributed();
      if (error instanceof ApprovalPersistenceError) {
        return invocationAuthority?.isCurrent() === false ? revokedConnection() : checkDeny?.() ?? revokedConnection();
      }
      throw error;
    }
  };

  // `verified` receives the key, owner and liveness once the key's identity is accepted; nothing else is attributed to anyone.
  const decide = async (
    host: string,
    port: number | undefined,
    context: Parameters<SandboxAskCallback>[1],
    verified: Verified,
  ): Promise<Decision> => {
    const token = context?.attributionKey;
    if (token === undefined) return unattributed();
    const owner = deps.ownerOf(token);
    if (owner === undefined) return unattributed();
    // Where this kind of process has its own listener only the listener vouches for who connected; a key that came from the proxy username alone may have been read off another process, so it names nobody.
    const strength = deps.identityStrength(owner.kind === "worker" ? "extension" : "shell", context);
    if ((strength === "kernel-channel" || (owner.kind === "shell" && owner.requiresListener === true))
      && context?.identity !== "listener") {
      return unattributed();
    }
    // An ended invocation keeps no authority: the token must still name this owner and the signal it had here, unaborted.
    const signal = deps.abortSignalOf(token);
    const identity: object = signal ?? owner;
    let generation = generations.get(identity);
    if (generation === undefined) {
      generation = ++generationCount;
      generations.set(identity, generation);
    }
    const invocation: LiveInvocation = {
      signal,
      generation,
      identity,
      live: () => deps.ownerOf(token) === owner && deps.abortSignalOf(token) === signal && signal?.aborted !== true,
    };
    verified.key = token;
    verified.owner = owner;
    verified.invocation = invocation;
    if (owner.kind === "worker" && owner.network === "offline") return deny("policy", EGRESS_DENY_REASONS.offline);
    const canonicalHost = canonicalEgressHost(host);
    if (canonicalHost === undefined || !isValidEgressPort(port)) return deny("policy", EGRESS_DENY_REASONS.malformed);
    const destination: EgressDestination = { host: canonicalHost, port };
    const phase: unknown = context?.phase;
    let network: EgressDestinationNetwork;
    if (phase === "name") {
      // Nothing is resolved yet: the class the name alone says (an address literal, localhost, a local-network name; any other name is public until the resolved phase says otherwise).
      network = egressDestinationNetwork(canonicalHost);
    } else if (phase === "resolved") {
      // The sandbox runtime resolved the destination once and will dial exactly these addresses, so a name is judged by what it resolved to as well. Read as unknown: a JavaScript caller is not bound by the declared type.
      const raw = context as { addresses?: unknown; resolution?: unknown };
      const addresses: unknown = raw.addresses;
      const resolution: unknown = raw.resolution;
      if (!Array.isArray(addresses) || !addresses.every((a): a is string => typeof a === "string")
        || (resolution !== "pinned" && resolution !== "upstream")) {
        return deny("policy", EGRESS_DENY_REASONS.malformed);
      }
      // A name the upstream proxy resolves (this host could not, or a plain-HTTP request names it to the upstream) was never checked: it is offered at most This session, and no persistent grant covers it, unless its name alone already says more.
      const judged = egressDestinationNetwork(canonicalHost, addresses);
      network = resolution === "upstream" && judged === "public" ? "unverified" : judged;
    } else {
      return deny("policy", EGRESS_DENY_REASONS.malformed);
    }
    if (network === "reserved") return deny("policy", EGRESS_DENY_REASONS.reserved);
    const resolvedPhase = phase === "resolved";
    const pass = (decision: Decision): Decision =>
      resolvedPhase || !decision.allow ? decision : provisional(decision.basis, decision.scope);
    switch (owner.kind) {
      case "worker": {
        const inherited = egressAllowlistMatches(deps.workerAllowedDomains(owner.pluginId), destination);
        if (owner.mcpAccess) {
          if (!deps.mcpNetworkRule) return deny("policy", EGRESS_DENY_REASONS.failed);
          const rule = await deps.mcpNetworkRule(destination);
          const retired = invocationRefusal(verified);
          if (retired) return retired;
          if (rule?.decision === "deny") return deny("rule", `${EGRESS_DENY_REASONS.denyRule} ${rule.pattern}`);
          const { sites, deniedSites } = owner.mcpAccess;
          if (deniedSites.includes(canonicalHost) || network !== "public"
            || (!inherited && (!sites.includes(canonicalHost) || (context?.phase === "resolved" && context.addresses.length === 0)))) {
            return deny("policy", EGRESS_DENY_REASONS.workerOffList);
          }
          return pass(allow("extension-allowlist", null));
        }
        return inherited ? pass(allow("extension-allowlist", null)) : deny("policy", EGRESS_DENY_REASONS.workerOffList);
      }
      case "shell": {
        const subject = grantSubject(token, owner);
        const grantDestination = { ...destination, network };
        const eligibleScopes = egressScopesForNetwork(egressGrantScopesFor(strength), network);
        const key = holdKey(token, invocation.generation, destination, strength);
        const granted = await deps.grants.matchingScope(subject, grantDestination, eligibleScopes);
        const afterLookup = invocationRefusal(verified);
        if (afterLookup) return afterLookup;
        const evaluate = (as: typeof network, rememberedGrant?: EgressGrantScope) => deps.evaluateShellPermission({ destination,
          context: deps.shellAskEnabled() ? owner.context : { ...owner.context, approvalSurface: "unavailable" },
          typedOwnAddress: subject.sessionId !== undefined && deps.grants.isTypedOwnAddress(subject.sessionId, { ...destination, network: as }),
          network: as, scopes: egressScopesForNetwork(egressGrantScopesFor(strength), as), ...(rememberedGrant === undefined ? {} : { rememberedGrant }) });
        const evaluation = await evaluate(network, granted);
        const afterPolicy = invocationRefusal(verified);
        if (afterPolicy) return afterPolicy;
        if (evaluation.permission.decision === "deny") {
          if (evaluation.permission.reasonCode === "no-approver" || evaluation.permission.reasonCode === "rule-ask-no-approver") owner.context.onNoApprover?.();
          return networkDenial(evaluation);
        }
        const checkDeny = () => {
          const current = evaluation.recheck(undefined, deps.shellAskEnabled() ? owner.context.approvalSurface : "unavailable");
          return current.permission.decision === "deny" ? networkDenial(current) : undefined;
        };
        const resolved = (decision: Decision): Decision => {
          if (!resolvedPhase || !decision.allow) return pass(decision);
          if (!owner.context.permissionContext?.remoteControllerAuthority) {
            return decision.basis === "prompt" ? { ...decision, recheck: () => checkDeny() ?? decision } : decision;
          }
          return { ...decision, recheck: () => {
            const currentGrant = deps.grants.matchingLoadedScope(subject, grantDestination, eligibleScopes, { verifyPersistent: true });
            const current = evaluation.recheck(currentGrant, deps.shellAskEnabled() ? owner.context.approvalSurface : "unavailable");
            if (current.permission.decision === "deny") return networkDenial(current);
            if (current.permission.decision === "ask") {
              // A card can still supply the allow if the request it answered remains current.
              return decision.basis === "prompt" && current.policyEpoch === evaluation.policyEpoch &&
                current.approvalIdentity === evaluation.approvalIdentity ? decision : networkDenial(current);
            }
            if (currentGrant !== undefined && current.permission.reasonCode === "remembered-approval") {
              if (decision.basis === "prompt" && currentGrant === decision.scope && decision.onAllow) return decision;
              return { ...allow("grant", currentGrant), onAllow: recordGrantUse(currentGrant, subject, grantDestination) };
            }
            return allow(current.rule?.decision === "allow" ? "rule" : "policy", null);
          } };
        };
        if (resolvedPhase) {
          // An answer given by name becomes a grant only for the class it was given for.
          const held = takeHeldAnswer(key, context?.connection);
          // A name card said that the address may stay unchecked. That yes makes no grant: it ends with this connection.
          const unchecked = network === "unverified" && held?.coversUnchecked === true;
          // What was asked about then must still read the same: the name by itself for an unchecked address.
          const asAsked = held !== undefined && unchecked ? await evaluate(held.network) : evaluation;
          if (held !== undefined && (unchecked || held.network === network) && held.policyEpoch === asAsked.policyEpoch && held.approvalIdentity === asAsked.approvalIdentity) {
            return resolved(await grantAnswer(token, owner, grantDestination, held.scope, held.scopes, invocation, unchecked ? true : held.oneConnection, checkDeny));
          }
        }
        if (evaluation.permission.decision === "allow") {
          if (granted !== undefined && evaluation.permission.reasonCode === "remembered-approval") {
            return resolved({ ...allow("grant", granted), onAllow: recordGrantUse(granted, subject, grantDestination) });
          }
          return resolved(allow(evaluation.rule?.decision === "allow" ? "rule" : "policy", null));
        }
        const answer = await ask(token, invocation, owner, destination, network, strength, evaluation, !resolvedPhase);
        if (answer !== ASK_AGAIN && !answer.allow && answer.settledRefusal) return answer.decision;
        const afterAnswer = invocationRefusal(verified);
        if (afterAnswer) return afterAnswer;
        if (answer === ASK_AGAIN) return decide(host, port, context, verified);
        if (!answer.allow) return answer.decision;
        if (resolvedPhase) return resolved(await grantAnswer(token, owner, grantDestination, answer.scope, answer.scopes, invocation, answer.oneConnection, checkDeny));
        holdAnswer(key, { scope: answer.scope, scopes: answer.scopes, network, at: now().getTime(), connection: context?.connection,
          ...(answer.coversUnchecked ? { coversUnchecked: true as const } : {}),
          ...(answer.oneConnection ? { oneConnection: true as const } : {}),
          ...(answer.policyEpoch ? { policyEpoch: answer.policyEpoch, approvalIdentity: answer.approvalIdentity } : {}) });
        return provisional("prompt", answer.scope);
      }
    }
  };

  return async ({ host, port }, context) => {
    const verified: Verified = {};
    let decision: Decision;
    try {
      decision = await decide(host, port, context, verified);
      if (decision.allow) {
        const { owner } = verified;
        const binding = owner?.kind === "shell" ? owner.context.permissionContext?.remoteControllerAuthority : undefined;
        const refusal = invocationRefusal(verified);
        if (refusal) decision = refusal;
        else if (!decision.provisional && owner?.kind === "shell" && binding) {
          // The resolved decision can authorize a new socket even when its policy or approval was already known.
          const fresh = await refreshRemoteControllerBoundToSession(binding, owner.context.sessionId);
          decision = invocationRefusal(verified) ?? (fresh ? decision.recheck?.() ?? decision : revokedConnection());
        } else if (!decision.provisional) decision = decision.recheck?.() ?? decision;
        if (decision.allow) decision = decision.onAllow?.() ?? decision;
      }
    } catch (error) {
      if (verified.invocation?.live() === false) {
        // The refusal names nobody once the call ended; its failure is still kept for diagnosis.
        try {
          log.warn({ reason: redactHomePathsInText(maskSensitiveData(errorMessage(error)).masked) }, "egress decision failed after its invocation ended");
        } catch {
          // A failing log sink leaves the refusal and its audit row unchanged.
        }
        decision = unattributed();
      } else if (error instanceof StalePermissionPolicyError) {
        decision = deny("policy", error.message);
      } else {
        decision = deny("policy", `${EGRESS_DENY_REASONS.failed}: ${errorMessage(error)}`);
      }
    }
    const attributed: Verified = decision.unattributed === true ? {} : verified;
    const { key, owner } = attributed;
    // A name-phase allow is not a decision yet: the resolved phase gives it.
    if (decision.provisional === true) return true;
    if (decision.allow && owner?.kind === "shell") owner.context.onNetworkContact?.();
    // The proxy logs this refusal; the deny monitor must not write a second decision row for it.
    if (!decision.allow) {
      noteCallbackDecision(key, host, port);
      const canonical = canonicalEgressHost(host);
      if (canonical && owner?.kind === "worker" && owner.role === "mcp-server") owner.mcpAccess?.onBlocked(canonical);
    }
    observeAgentTerminalEgressDecision(key, {
      host: String(host), port: isValidEgressPort(port) ? port : null, decision: decision.allow ? "allow" : "deny",
      basis: decision.basis, scope: decision.scope, reason: decision.reason,
      ...(decision.unansweredHost === undefined ? {} : { unansweredHost: decision.unansweredHost }),
      ...(decision.unaskedHost === undefined ? {} : { unaskedHost: decision.unaskedHost }),
    });
    try {
      deps.audit({
        timestamp: now().toISOString(),
        entryKind: "egress-decision",
        invocation: auditInvocationFor(owner),
        destination: { host: maskSensitiveData(String(host)).masked, port: port ?? null },
        decision: decision.allow ? "allow" : "deny",
        basis: decision.basis,
        scope: decision.scope,
        reason: decision.reason === null ? null : maskSensitiveData(decision.reason).masked,
      });
    } catch {
      // Logging cannot change the egress decision.
    }
    if (decision.allow) return true;
    const reason = decision.reason ?? EGRESS_DENY_REASONS.failed;
    // A key that was not accepted must not attribute the proxy's record of this refusal either.
    return key === undefined && context?.attributionKey !== undefined ? { allow: false, reason, unattributed: true } : { allow: false, reason };
  };
}
