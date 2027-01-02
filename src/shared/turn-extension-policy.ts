/** AsyncLocalStorage preserves the originating controller boundary across executor, compaction, and lifecycle callbacks. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { RemoteControllerAuthority } from "./chat-origin.js";
import type { ApprovalSurface } from "./authorization-required.js";
import { startedOnCommandLine, type TurnStart } from "./turn-start.js";
import type { PermissionCheckContext } from "../permissions/permission-manager.js";

export interface TurnExtensionPolicy {
  readonly allowExternalHooks: boolean;
  /** Host-owned unattended turn state, preserved across lifecycle callbacks. */
  readonly headless?: boolean;
  /** Host-scheduled hooks on the ordinary host shell route require saved authority. */
  readonly autonomousHostCommands?: true;
  /** Session whose scheduled routine can look up standing project approvals across origins. */
  readonly routineProjectApprovalSessionId?: string;
  /** The person's switch on the schedule that started this turn. It holds for that session only, so a helper of the run does not have it. */
  readonly scheduleFiles?: { readonly sessionId: string; readonly projectRoot: string; readonly holds: () => boolean };
  /** The addresses of this computer in the task text that the person saved, for this run of the schedule alone. */
  readonly scheduleOwnAddresses?: { readonly sessionId: string; readonly addresses: readonly string[] };
  /** Host-minted interim policy for a stage started by a schedule. */
  readonly unattendedStage?: true;
  /** Absent outside a turn. */
  readonly start?: TurnStart;
  readonly approvalSurface?: ApprovalSurface;
  readonly remoteControllerAuthority?: RemoteControllerAuthority;
  readonly floor?: PermissionCheckContext["floor"];
  readonly overlayTriggerOrigin?: string | null;
  readonly abortSignal?: AbortSignal;
  /** Detached work outlives the turn, never the profile generation that admitted it. */
  readonly ownerSignal?: AbortSignal;
  /**
   * A scheduled run that wakes an existing chat (대화에 연결). Set only by the host's routine wake path, never from model or tool
   * input. Like every routine fire it does not inherit the conversation's session-bound authority (permission tree: delegated
   * work), so the session-scope lookups see no allow: remembered session approvals, session allow rules, session egress grants
   * and the shared browser/terminal choice (which falls back to Ask). Deny and ask rules are kept.
   */
  readonly withholdSessionAuthority?: boolean;
  /** This turn was started by one that nobody attended, such as a sub-agent of a headless run. Never read by a permission decision. */
  readonly startedUnattended?: true;
}

const DEFAULT_TURN_EXTENSION_POLICY: TurnExtensionPolicy = Object.freeze({
  allowExternalHooks: true,
});

export const turnExtensionPolicyContext = new AsyncLocalStorage<TurnExtensionPolicy>();

/** Nested approval surfaces use the host turn, including callbacks captured before it started. */
export function unattendedApprovalDenial(): "unattended-approval-denied" | undefined {
  return turnExtensionPolicyContext.getStore()?.unattendedStage === true ? "unattended-approval-denied" : undefined;
}

/** Derive policy only from a host-minted authority, never an input-origin string. */
export function resolveTurnExtensionPolicy(
  authority: RemoteControllerAuthority | undefined,
  headless = false,
  context: Omit<TurnExtensionPolicy, "allowExternalHooks" | "headless" | "remoteControllerAuthority"> = {},
): TurnExtensionPolicy {
  const inherited = turnExtensionPolicyContext.getStore();
  return Object.freeze({
    ...DEFAULT_TURN_EXTENSION_POLICY,
    ...context,
    // Read again at each call; a copied value would hold what was true when the turn began.
    get approvalSurface() { return context.approvalSurface; },
    headless,
    remoteControllerAuthority: authority,
    allowExternalHooks: inherited?.unattendedStage !== true,
    ...(inherited?.autonomousHostCommands ? { autonomousHostCommands: true as const } : {}),
    ...(inherited?.routineProjectApprovalSessionId !== undefined
      ? { routineProjectApprovalSessionId: inherited.routineProjectApprovalSessionId } : {}),
    ...(inherited?.scheduleFiles !== undefined ? { scheduleFiles: inherited.scheduleFiles } : {}),
    ...(inherited?.scheduleOwnAddresses !== undefined ? { scheduleOwnAddresses: inherited.scheduleOwnAddresses } : {}),
    ...(inherited?.unattendedStage ? { unattendedStage: true as const } : {}),
    // A turn started inside a scheduled wake (the woken turn itself, or a child it runs) keeps the host-set withhold.
    ...(inherited?.withholdSessionAuthority === true ? { withholdSessionAuthority: true } : {}),
    ...(isUnattended(inherited) ? { startedUnattended: true as const } : {}),
  });
}

const isUnattended = (policy: TurnExtensionPolicy | undefined): boolean => policy !== undefined
  && (policy.headless === true || startedOnCommandLine(policy.start) || policy.unattendedStage === true || policy.startedUnattended === true
    // Handed over from another computer: whoever wrote it is not here.
    || policy.remoteControllerAuthority?.kind === "own-computer");

/** Whether nobody attends the running turn: it, or the one that started it, is headless, unattended or a schedule in an open conversation. */
export const isUnattendedTurn = (sessionId: string): boolean =>
  isUnattended(turnExtensionPolicyContext.getStore()) || sessionAuthorityWithheld(sessionId);

// The sessions a scheduled wake turn is running in right now, counted per wake. A lookup that names one of them withholds its session
// allows even when it runs outside the turn's async context (a callback, a timer, another module's queue). Host-only: the routine
// wiring adds a session when a wake starts and removes it in `finally`. Lookups also name their conversation root, so a background child
// the chat started earlier loses its session allows while the wake runs too. That is intended: conservative, and only for the wake.
const withheldSessions = new Map<string, number>();

// Child sessions a woken turn spawned, resumed or sent instructions to. A child carries the withhold for the rest of the process's life,
// so a turn it runs after the wake has ended (a background child, a later resume) still reads no session allow. That includes a resume
// the user starts directly later in the same process: intended, fail-closed. The set is in memory only. After a restart nothing resumes
// a child by itself, and whichever turn resumes it is judged on its own, so the withhold is not persisted.
// An empty session id never reaches a lookup here as a pass: approvalConversationRoot throws on it, which refuses the lookup.
const lifetimeWithheldSessions = new Set<string>();

/** Withhold `sessionId`'s session authority for the rest of this process: a child session started by a scheduled wake turn. */
export function withholdSessionAuthorityForLifetime(sessionId: string): void {
  lifetimeWithheldSessions.add(sessionId);
}

/** Withhold `sessionId`'s session authority until the returned release runs. Releasing twice is a no-op. */
export function withholdSessionAuthorityFor(sessionId: string): () => void {
  withheldSessions.set(sessionId, (withheldSessions.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (withheldSessions.get(sessionId) ?? 1) - 1;
    if (remaining > 0) withheldSessions.set(sessionId, remaining);
    else withheldSessions.delete(sessionId);
  };
}

/**
 * True when session-scope allows must not be read: inside a scheduled wake turn's async context (see
 * TurnExtensionPolicy.withholdSessionAuthority), or for a lookup naming a session a wake is running in.
 */
export function sessionAuthorityWithheld(...sessionIds: ReadonlyArray<string | undefined>): boolean {
  if (turnExtensionPolicyContext.getStore()?.withholdSessionAuthority === true) return true;
  return sessionIds.some((id) => id !== undefined && (withheldSessions.has(id) || lifetimeWithheldSessions.has(id)));
}

/** Whether only a window that shows the chat right now can answer: in a command-line run, and where a schedule runs without the chat's answers. */
export const ownerAway = (start: TurnStart | undefined): boolean =>
  start?.answers === "window" || turnExtensionPolicyContext.getStore()?.withholdSessionAuthority === true;

/** Outside controlled remote turns, hooks remain allowed. */
export function areExternalTurnHooksAllowed(): boolean {
  return turnExtensionPolicyContext.getStore()?.allowExternalHooks ?? true;
}

/** The floor a turn hands to what runs in it. One that only file reads raised never stands in for a wider one. */
export const turnFloor = (inherited: TurnExtensionPolicy["floor"], own: TurnExtensionPolicy["floor"]): TurnExtensionPolicy["floor"] =>
  inherited?.fromFileReads ? own ?? inherited : inherited ?? own;
