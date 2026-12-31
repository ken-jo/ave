// Keep boot-owned stores and runtime wiring separate from injected egress decision logic.
import type { SandboxAskCallback } from "./sandbox-config-types.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { emitSandboxAudit } from "./egress-logging.js";
import type { PermissionManager } from "./permission-manager.js";
import type { ApprovalPort } from "./approval-gate.js";
import { closeEgressConnections, normalizeEgressUnion } from "./os-sandbox.js";
import type { ListedEgressGrant, RevocableEgressGrant } from "../shared/egress-grant-scopes.js";
import { createApprovalGateEgressRequester, createShellNetworkPermissionEvaluator } from "./egress-approval.js";
import { createEgressAskCallback } from "./egress-ask.js";
import { canonicalEgressHost, EgressGrantStore, egressGrantFilePath } from "./egress-grants.js";
import { isEgressRelayListener } from "./egress-relay/relay.js";
import { isStagedTurnSource } from "../shared/staged-origins.js";
import { isTailnetListenerPort } from "../shared/tailnet-listener-port.js";
import { maskSensitiveData } from "../audit/dlp-filter.js";
import { egressIdentityStrength } from "./egress-identity.js";
import {
  egressInvocationAbortSignal,
  egressInvocationOwner,
  onEgressInvocationReleased,
} from "./egress-invocations.js";

const log = createLogger("egress-ask");

let grantStore: EgressGrantStore | undefined;

// The process's shell egress grant store (Settings lists and revokes through it). Created on first use; its "Allow once" hosts go with their invocation.
function egressGrantStore(): EgressGrantStore {
  if (grantStore === undefined) {
    const store = new EgressGrantStore(egressGrantFilePath(), (dropped) => {
      log.warn(`[egress] a v1 "This workspace" network grant made inside a repository was dropped by the grant-file migration; it will be asked again`);
      emitSandboxAudit({
        timestamp: new Date().toISOString(),
        entryKind: "egress-grant-migration",
        action: "dropped",
        destination: { host: maskSensitiveData(dropped.host).masked, port: dropped.port },
        workspaceRoot: maskSensitiveData(dropped.workspaceRoot).masked,
        projectRoot: maskSensitiveData(dropped.projectRoot).masked,
      }).catch((error: unknown) => log.warn(`[egress] grant migration audit write failed: ${errorMessage(error)}`));
    });
    onEgressInvocationReleased((token) => {
      store.releaseToken(token);
    });
    grantStore = store;
  }
  return grantStore;
}

// Every grant Settings lists: this run's session grants, then the persistent ones.
export async function listEgressGrants(): Promise<readonly ListedEgressGrant[]> {
  const store = egressGrantStore();
  return [...store.listSession(), ...(await store.listPersistent())];
}

// Rule "An address of this computer that the user wrote": what the conversation's messages hold now, set before its tools run.
export function setTypedOwnAddresses(sessionId: string, addresses: readonly string[]): void {
  if (addresses.length > 0 || grantStore !== undefined) egressGrantStore().setTypedOwnAddresses(sessionId, addresses);
}

// Whether the user wrote this exact host and port in the conversation. The listeners Ave protects stay closed.
export function isTypedOwnAddress(sessionId: string | undefined, host: string, port: number): boolean {
  const canonical = canonicalEgressHost(host);
  return grantStore !== undefined && sessionId !== undefined && canonical !== undefined && !isTailnetListenerPort(port)
    && !isEgressRelayListener(canonical, port) && grantStore.isTypedOwnAddress(sessionId, { host: canonical, port, network: "local" });
}

export function isTypedOwnAddressUrl(sessionId: string | undefined, url: URL | null): boolean {
  return url !== null && isTypedOwnAddress(sessionId, url.hostname, Number(url.port || (url.protocol === "https:" ? 443 : 80)));
}

// What a turn read lifts for such an address: files, pages and extensions, not the message of another agent or an app.
export function typedAddressesHoldIn(trustOrigin: string | undefined, approvalReasonPrefix: string | undefined, overlayTriggerOrigin: string | null | undefined): boolean {
  return trustOrigin !== "agent-message" && approvalReasonPrefix === undefined && !isStagedTurnSource(overlayTriggerOrigin ?? null);
}

// Drop a deleted conversation's "This session" hosts (owner 2026-10-25: session scope dies with the session).
export function releaseEgressSessions(ended: (sessionId: string) => boolean): void {
  if (grantStore === undefined) return;
  grantStore.releaseSessions(ended);
}

// Revoke one grant and close the connections it had let through that are still open. Resolves whether it existed and how many connections closed.
// A removal that landed on disk but whose sync failed still closes them, and says so with `durabilitySyncFailed`.
export async function revokeEgressGrant(target: RevocableEgressGrant): Promise<{ readonly removed: boolean; readonly closed: number; readonly durabilitySyncFailed?: true }> {
  const { removed, tokens, durabilitySyncFailed } = await egressGrantStore().revoke(target);
  return { removed, closed: closeEgressConnections(tokens, target.host, target.port), ...(durabilitySyncFailed ? { durabilitySyncFailed } : {}) };
}

// Refresh extension domains and configured model endpoints at boot, plugin load and endpoint changes.
export interface WorkerEgressAllowlists {
  // Extension id to its manifest's `networkAccess.allowedDomains`.
  readonly byExtension: ReadonlyMap<string, readonly string[]>;
  // Host names of the configured model endpoints (`computeDynamicEndpointHosts`).
  readonly modelEndpointHosts: readonly string[];
}

let workerAllowlists: WorkerEgressAllowlists = { byExtension: new Map(), modelEndpointHosts: [] };

export function setWorkerEgressAllowlists(next: WorkerEgressAllowlists): void {
  workerAllowlists = {
    byExtension: new Map([...next.byExtension].map(([id, domains]) => [id, [...domains]])),
    modelEndpointHosts: [...next.modelEndpointHosts],
  };
}

// The hosts one worker may reach: its own extension's domains (none for a worker no extension owns) plus the model endpoints, never another extension's domains and never a shell grant.
export function workerEgressAllowedDomains(pluginId: string | undefined): readonly string[] {
  const own = pluginId === undefined ? [] : workerAllowlists.byExtension.get(pluginId) ?? [];
  return normalizeEgressUnion([...own, ...workerAllowlists.modelEndpointHosts]);
}

export interface EgressAskRuntimeDeps {
  readonly approvalGate: Pick<ApprovalPort, "requestAndWait">;
  // `features.shellEgressAsk`.
  readonly shellAskEnabled: () => boolean;
  readonly permissionManager?: PermissionManager;
}

// The callback the sandbox runtime is initialised with.
export function createEgressAskRuntimeCallback(deps: EgressAskRuntimeDeps): SandboxAskCallback {
  const requester = createApprovalGateEgressRequester(deps.approvalGate, deps.permissionManager);
  return createEgressAskCallback({
    // Shell cards offer Deny plus once/session/project/always (owner 2026-10-25, five-choice network card); a shared identity or a local/unverified destination keeps only the in-memory rungs.
    identityStrength: egressIdentityStrength,
    ownerOf: egressInvocationOwner,
    abortSignalOf: egressInvocationAbortSignal,
    workerAllowedDomains: workerEgressAllowedDomains,
    mcpNetworkRule: deps.permissionManager?.networkRuleDecision.bind(deps.permissionManager),
    grants: egressGrantStore(),
    evaluateShellPermission: createShellNetworkPermissionEvaluator(deps.permissionManager),
    shellAskEnabled: deps.shellAskEnabled,
    requester: () => requester,
    audit: (entry) => {
      emitSandboxAudit(entry).catch((error: unknown) => {
        log.warn("could not record an egress decision: %s", errorMessage(error));
      });
    },
  });
}
