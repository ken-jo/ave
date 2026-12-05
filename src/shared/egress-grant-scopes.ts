import type { EgressGrantScope } from "./sandbox-capability-info.js";

export type { EgressGrantScope };

/** Grant lifetimes, narrowest first. */
export const EGRESS_GRANT_SCOPES: readonly EgressGrantScope[] = ["once", "session", "project", "always"];

export function isEgressGrantScope(value: unknown): value is EgressGrantScope {
  return typeof value === "string" && (EGRESS_GRANT_SCOPES as readonly string[]).includes(value);
}

/** The destination class shown when a grant was approved. */
export type EgressGrantNetwork = "public" | "local" | "unverified";

export function isEgressGrantNetwork(value: unknown): value is EgressGrantNetwork {
  return value === "public" || value === "local" || value === "unverified";
}

/** A "This session" grant (held in memory until its conversation is deleted or the app quits), as Settings lists it. */
export interface SessionEgressGrant {
  readonly scope: "session";
  readonly sessionId: string;
  readonly host: string;
  readonly port: number;
  /** Missing only on legacy grants, which cover public destinations exclusively. */
  readonly network?: EgressGrantNetwork;
  /** ISO time the grant was made. */
  readonly grantedAt: string;
}

/** Every grant Settings lists and can revoke. */
export type ListedEgressGrant = SessionEgressGrant | PersistentEgressGrant;

/** Which grant a revoke names. */
export type RevocableEgressGrant =
  | Pick<PersistentEgressGrant, "scope" | "origin" | "host" | "port" | "network" | "projectRoot">
  | Pick<SessionEgressGrant, "scope" | "sessionId" | "host" | "port" | "network">;

/** A persistent grant, as Settings lists it. */
export interface PersistentEgressGrant {
  readonly scope: "project" | "always";
  /** Recorded origin. Saved grants for retired terminals remain revocable. */
  readonly origin: "shell" | "terminal";
  /** Set for `project` grants only: the project root (repository root when one is found) of the call's working directory. */
  readonly projectRoot?: string;
  readonly host: string;
  readonly port: number;
  /** Missing only on legacy grants, which cover public destinations exclusively. */
  readonly network?: EgressGrantNetwork;
  /** ISO time the grant was made. */
  readonly grantedAt: string;
}
