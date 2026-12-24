import type { CoreSurfaceRef } from "../core-protocol/messages.js";
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";

export type SurfaceRef = CoreSurfaceRef;

export function sameSurface(a: SurfaceRef | null | undefined, b: SurfaceRef | null | undefined): boolean {
  return !!a?.surfaceId && a.surfaceId === b?.surfaceId && a.generation > 0 && a.generation === b.generation;
}

interface Attachment {
  readonly surface: SurfaceRef;
  /** The remote connection that shows it on another computer of the owner; absent for a window at this one. */
  readonly connection?: RemoteControllerAuthority;
  state: "destroyed" | "offline" | "running";
  unresponsive: boolean;
}

const attachments = new Map<string, Attachment>();

function attachment(surface: SurfaceRef | null | undefined): Attachment | undefined {
  if (!surface) return undefined;
  const current = attachments.get(surface.surfaceId);
  return current?.surface.generation === surface.generation ? current : undefined;
}

export function isSurfaceAttached(surface: SurfaceRef | null | undefined): surface is SurfaceRef {
  return registeredSurface(surface) !== null;
}

/** Intern copies by both fields so a renderer receives a single retirement per card. */
export function registeredSurface(surface: SurfaceRef | null | undefined, checkProcess = false): SurfaceRef | null {
  const current = attachment(surface);
  return current && current.state !== "destroyed" && (!checkProcess || current.state === "running") ? current.surface : null;
}

/** Whether the person who answers there sits at a paired computer. */
export function isRemoteSurface(surface: SurfaceRef | null | undefined): boolean {
  return connectionOf(surface) !== undefined;
}

/** The remote connection of a window that is shown on a paired computer. */
export function connectionOf(surface: SurfaceRef | null | undefined): RemoteControllerAuthority | undefined {
  return attachment(surface)?.connection;
}

/** The connection that holds what this answer remembers; see `PermissionManager.holdersFor`. */
const answerConnections = new WeakMap<object, RemoteControllerAuthority>();
export const connectionOfAnswer = (decision: object): RemoteControllerAuthority | undefined => answerConnections.get(decision);
export function bindAnswerConnection(decision: object, connection: RemoteControllerAuthority): void {
  answerConnections.set(decision, connection);
}

export function isApprovalRendererUnresponsive(surface: SurfaceRef): boolean {
  return attachment(surface)?.unresponsive === true;
}

export interface WorkBoardApprovalProject {
  readonly itemId: number;
  readonly projectRoot: string | undefined;
}

type ApprovalOwner =
  | { readonly surface: SurfaceRef | null }
  | { readonly project: WorkBoardApprovalProject }
  | { readonly parentSessionId: string }
  /** No window started it: whichever one the person used last is asked. */
  | { readonly focused: true };

function requireIdentity(identity: string): void {
  if (typeof identity !== "string" || identity.trim().length === 0) {
    throw new Error("approval-surface: empty identity");
  }
}

function requireSurface(owner: SurfaceRef | null): void {
  if (owner !== null && (typeof owner !== "object" || typeof owner.surfaceId !== "string" || !owner.surfaceId || !Number.isSafeInteger(owner.generation) || owner.generation < 1)) {
    throw new Error("approval-surface: invalid owner registration");
  }
}

function resolveSessionOwner(
  sessions: ReadonlyMap<string, ApprovalOwner>,
  sessionId: string,
): Exclude<ApprovalOwner, { parentSessionId: string }> | undefined {
  requireIdentity(sessionId);
  const visited = new Set<string>();
  let cursor = sessionId;
  for (;;) {
    if (visited.has(cursor)) throw new Error("approval-surface: cyclic parent registration");
    visited.add(cursor);
    const owner = sessions.get(cursor);
    if (!owner || !("parentSessionId" in owner)) return owner;
    cursor = owner.parentSessionId;
  }
}

/** Store explicit delivery attachments without borrowing another run's surface. */
export class ApprovalSurfaceRegistry {
  private unattributed: SurfaceRef | null = null;
  private readonly ownerReleaseListeners = new Set<(owner: SurfaceRef) => void>();

  constructor(private readonly sessions = new Map<string, ApprovalOwner>()) {}

  observeOwnerReleased(listener: (owner: SurfaceRef) => void): void {
    this.ownerReleaseListeners.add(listener);
  }

  unobserveOwnerReleased(listener: (owner: SurfaceRef) => void): void {
    this.ownerReleaseListeners.delete(listener);
  }

  register(sessionId: string, owner: SurfaceRef | null): void {
    requireIdentity(sessionId);
    requireSurface(owner);
    this.sessions.set(sessionId, { surface: owner });
  }

  registerProject(sessionId: string, project: WorkBoardApprovalProject): void {
    requireIdentity(sessionId);
    const snapshot = Object.freeze({ itemId: project.itemId, projectRoot: project.projectRoot });
    this.sessions.set(sessionId, { project: snapshot });
  }

  registerFocused(sessionId: string): void {
    requireIdentity(sessionId);
    this.sessions.set(sessionId, { focused: true });
  }

  /** Keep a live parent link so children follow ownership transfers immediately. */
  inherit(sessionId: string, parentSessionId: string | undefined): void {
    requireIdentity(sessionId);
    if (parentSessionId === undefined) {
      this.register(sessionId, null);
      return;
    }
    requireIdentity(parentSessionId);
    const visited = new Set([sessionId]);
    let cursor = parentSessionId;
    for (;;) {
      if (visited.has(cursor)) throw new Error("approval-surface: cyclic parent registration");
      visited.add(cursor);
      const owner = this.sessions.get(cursor);
      if (!owner || !("parentSessionId" in owner)) break;
      cursor = owner.parentSessionId;
    }
    this.sessions.set(sessionId, { parentSessionId });
  }

  /** Replacing a run's session revokes the outgoing session's surface authority. */
  move(previousSessionId: string, sessionId: string): void {
    requireIdentity(previousSessionId);
    requireIdentity(sessionId);
    const owner = this.sessions.get(previousSessionId);
    if (!owner) throw new Error("approval-surface: unregistered outgoing session");
    if (previousSessionId === sessionId) return;
    if ("parentSessionId" in owner) this.inherit(sessionId, owner.parentSessionId);
    else if ("project" in owner) this.registerProject(sessionId, owner.project);
    else if ("focused" in owner) this.registerFocused(sessionId);
    else this.register(sessionId, owner.surface);
    this.sessions.delete(previousSessionId);
  }

  release(sessionId: string): void {
    requireIdentity(sessionId);
    this.sessions.delete(sessionId);
  }

  registerUnattributed(owner: SurfaceRef | null): void {
    requireSurface(owner);
    this.unattributed = owner;
  }

  /** Revoke registered scopes, then notify pending unattributed cards to hand off or deny. */
  releaseOwner(owner: SurfaceRef): void {
    requireSurface(owner);
    if (owner === null) throw new Error("approval-surface: invalid owner release");
    for (const [sessionId, registered] of this.sessions) {
      if ("surface" in registered && sameSurface(registered.surface, owner)) this.register(sessionId, null);
    }
    if (sameSurface(this.unattributed, owner)) this.unattributed = null;
    for (const listener of [...this.ownerReleaseListeners]) listener(owner);
  }

  resolve(sessionId: string | undefined): SurfaceRef | null {
    let surface: SurfaceRef | null;
    if (sessionId === undefined) {
      surface = this.unattributed;
    } else {
      const owner = resolveSessionOwner(this.sessions, sessionId);
      surface = owner && "surface" in owner ? owner.surface : owner && "focused" in owner ? this.unattributed : null;
    }
    return registeredSurface(surface);
  }
}

export type ApprovalSurfaceUpdate =
  | { kind: "surface/attached"; surface: SurfaceRef; state: Attachment["state"]; connection?: RemoteControllerAuthority }
  | { kind: "surface/process"; surface: SurfaceRef; state: Attachment["state"] }
  | { kind: "surface/detached" | "surface/unresponsive" | "surface/responsive"; surface: SurfaceRef }
  | { kind: "surface/focused"; surface: SurfaceRef | null }
  | { kind: "attach"; sessionId: string; surface: SurfaceRef | null }
  | { kind: "attach-project"; sessionId: string; project: WorkBoardApprovalProject }
  | { kind: "attach-focused"; sessionId: string }
  | { kind: "inherit"; sessionId: string; parentSessionId: string | undefined }
  | { kind: "move"; previousSessionId: string; sessionId: string }
  | { kind: "release"; sessionId: string }
  | { kind: "release-owner"; surface: SurfaceRef }
  | { kind: "observe-owner-release" | "unobserve-owner-release"; listener: (owner: SurfaceRef) => void;
      registry?: Readonly<Pick<ApprovalSurfaceRegistry, "observeOwnerReleased" | "unobserveOwnerReleased">> };

export function observeApprovalOwnerRelease(
  listener: (owner: SurfaceRef) => void,
  registry?: Readonly<Pick<ApprovalSurfaceRegistry, "observeOwnerReleased" | "unobserveOwnerReleased">>,
): () => void {
  updateApprovalSurface({ kind: "observe-owner-release", listener, registry });
  return () => updateApprovalSurface({ kind: "unobserve-owner-release", listener, registry });
}

const registeredSessions = new Map<string, ApprovalOwner>();
const registeredApprovalSurfaces = new ApprovalSurfaceRegistry(registeredSessions);

/** Read-only delivery lookup; all attachment and lifecycle updates use one host function. */
export const approvalSurfaceRegistry: Readonly<Pick<ApprovalSurfaceRegistry, "resolve">> = Object.freeze({
  resolve: (sessionId: string | undefined) => registeredApprovalSurfaces.resolve(sessionId),
});

/** Look up the work-board delivery scope through the same live parent links as window delivery. */
export function workBoardApprovalProjectOf(sessionId: string | undefined): WorkBoardApprovalProject | undefined {
  const owner = sessionId === undefined ? undefined : resolveSessionOwner(registeredSessions, sessionId);
  return owner && "project" in owner ? owner.project : undefined;
}

/**
 * App windows are one trust level; a defense against a compromised app renderer
 * would need a trusted-chrome approval surface (main-process-drawn prompt plus
 * native input proof), which is out of scope for this PR.
 * User-driven attachment may transfer delivery ownership. Host-only provenance,
 * remote origin remain host-authored; registration never
 * supplies the signed native card answer required to resume paused automation.
 */
export function updateApprovalSurface(update: ApprovalSurfaceUpdate): void {
  if (update === null || typeof update !== "object") {
    throw new Error("approval-surface: invalid update operation");
  }
  switch (update.kind) {
    case "surface/attached": {
      requireSurface(update.surface);
      if (attachments.has(update.surface.surfaceId)) throw new Error("approval-surface: duplicate attachment");
      attachments.set(update.surface.surfaceId, { surface: update.surface, ...(update.connection && { connection: update.connection }), state: update.state, unresponsive: false });
      return;
    }
    case "surface/process": {
      const current = attachment(update.surface);
      if (current) current.state = update.state;
      return;
    }
    case "surface/detached":
      if (!attachment(update.surface)) return;
      attachments.delete(update.surface.surfaceId);
      registeredApprovalSurfaces.releaseOwner(update.surface);
      return;
    case "surface/unresponsive":
    case "surface/responsive": {
      const current = attachment(update.surface);
      if (current) current.unresponsive = update.kind === "surface/unresponsive";
      return;
    }
    case "attach":
      return registeredApprovalSurfaces.register(update.sessionId, update.surface);
    case "attach-project":
      registeredApprovalSurfaces.registerProject(update.sessionId, update.project);
      return;
    case "attach-focused":
      registeredApprovalSurfaces.registerFocused(update.sessionId);
      return;
    case "inherit":
      return registeredApprovalSurfaces.inherit(update.sessionId, update.parentSessionId);
    case "move":
      return registeredApprovalSurfaces.move(update.previousSessionId, update.sessionId);
    case "release":
      return registeredApprovalSurfaces.release(update.sessionId);
    case "surface/focused":
      if (update.surface && !attachment(update.surface)) return;
      return registeredApprovalSurfaces.registerUnattributed(update.surface);
    case "release-owner":
      return registeredApprovalSurfaces.releaseOwner(update.surface);
    case "observe-owner-release":
      if (update.registry) return update.registry.observeOwnerReleased(update.listener);
      return registeredApprovalSurfaces.observeOwnerReleased(update.listener);
    case "unobserve-owner-release":
      if (update.registry) return update.registry.unobserveOwnerReleased(update.listener);
      return registeredApprovalSurfaces.unobserveOwnerReleased(update.listener);
    default:
      throw new Error("approval-surface: invalid update operation");
  }
}
