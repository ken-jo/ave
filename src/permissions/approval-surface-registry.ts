import type { WebContents } from "electron";

const unresponsiveRenderers = new WeakSet<WebContents>();

export function isApprovalRendererUnresponsive(surface: WebContents): boolean {
  return unresponsiveRenderers.has(surface);
}

export function clearApprovalRendererUnresponsive(surface: WebContents): void {
  unresponsiveRenderers.delete(surface);
}

export function trackApprovalRendererResponsiveness(surface: WebContents): () => void {
  const markUnresponsive = (): void => { unresponsiveRenderers.add(surface); };
  const clearUnresponsive = (): void => clearApprovalRendererUnresponsive(surface);
  surface.on?.("unresponsive", markUnresponsive);
  surface.on?.("responsive", clearUnresponsive);
  return () => {
    surface.off?.("unresponsive", markUnresponsive);
    surface.off?.("responsive", clearUnresponsive);
    clearUnresponsive();
  };
}

export interface WorkBoardApprovalProject {
  readonly itemId: number;
  readonly projectRoot: string | undefined;
}

type ApprovalOwner =
  | { readonly surface: WebContents | null }
  | { readonly project: WorkBoardApprovalProject }
  | { readonly parentSessionId: string };

function requireIdentity(identity: string): void {
  if (typeof identity !== "string" || identity.trim().length === 0) {
    throw new Error("approval-surface: empty identity");
  }
}

function requireSurface(owner: WebContents | null): void {
  if (owner !== null && (typeof owner !== "object" || typeof owner.isDestroyed !== "function")) {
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
  private unattributed: WebContents | null = null;
  private readonly ownerReleaseListeners = new Set<(owner: WebContents) => void>();

  constructor(private readonly sessions = new Map<string, ApprovalOwner>()) {}

  observeOwnerReleased(listener: (owner: WebContents) => void): void {
    this.ownerReleaseListeners.add(listener);
  }

  unobserveOwnerReleased(listener: (owner: WebContents) => void): void {
    this.ownerReleaseListeners.delete(listener);
  }

  register(sessionId: string, owner: WebContents | null): void {
    requireIdentity(sessionId);
    requireSurface(owner);
    this.sessions.set(sessionId, { surface: owner });
  }

  registerProject(sessionId: string, project: WorkBoardApprovalProject): void {
    requireIdentity(sessionId);
    const snapshot = Object.freeze({ itemId: project.itemId, projectRoot: project.projectRoot });
    this.sessions.set(sessionId, { project: snapshot });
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
    else this.register(sessionId, owner.surface);
    this.sessions.delete(previousSessionId);
  }

  release(sessionId: string): void {
    requireIdentity(sessionId);
    this.sessions.delete(sessionId);
  }

  registerUnattributed(owner: WebContents | null): void {
    requireSurface(owner);
    this.unattributed = owner;
  }

  /** Revoke registered scopes, then notify pending unattributed cards to hand off or deny. */
  releaseOwner(owner: WebContents): void {
    requireSurface(owner);
    if (owner === null) throw new Error("approval-surface: invalid owner release");
    for (const [sessionId, registered] of this.sessions) {
      if ("surface" in registered && registered.surface === owner) this.register(sessionId, null);
    }
    if (this.unattributed === owner) this.unattributed = null;
    for (const listener of [...this.ownerReleaseListeners]) listener(owner);
  }

  resolve(sessionId: string | undefined): WebContents | null {
    let surface: WebContents | null;
    if (sessionId === undefined) {
      surface = this.unattributed;
    } else {
      const owner = resolveSessionOwner(this.sessions, sessionId);
      surface = owner && "surface" in owner ? owner.surface : null;
    }
    return surface && !surface.isDestroyed() ? surface : null;
  }
}

export type ApprovalSurfaceUpdate =
  | { kind: "attach"; sessionId: string; surface: WebContents | null }
  | { kind: "attach-project"; sessionId: string; project: WorkBoardApprovalProject }
  | { kind: "inherit"; sessionId: string; parentSessionId: string | undefined }
  | { kind: "move"; previousSessionId: string; sessionId: string }
  | { kind: "release"; sessionId: string }
  | { kind: "attach-unattributed"; surface: WebContents | null }
  | { kind: "release-owner"; surface: WebContents }
  | { kind: "observe-owner-release" | "unobserve-owner-release"; listener: (owner: WebContents) => void;
      registry?: Readonly<Pick<ApprovalSurfaceRegistry, "observeOwnerReleased" | "unobserveOwnerReleased">> };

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
    case "attach":
      return registeredApprovalSurfaces.register(update.sessionId, update.surface);
    case "attach-project":
      registeredApprovalSurfaces.registerProject(update.sessionId, update.project);
      return;
    case "inherit":
      return registeredApprovalSurfaces.inherit(update.sessionId, update.parentSessionId);
    case "move":
      return registeredApprovalSurfaces.move(update.previousSessionId, update.sessionId);
    case "release":
      return registeredApprovalSurfaces.release(update.sessionId);
    case "attach-unattributed":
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
