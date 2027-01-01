import { openHostEgressListener } from "../permissions/egress-host-listener.js";
import { openInvocationProxyListener } from "../permissions/egress-invocation-listener.js";
import {
  egressInvocationAbortSignal, egressInvocationOwner, onEgressInvocationReleased, releaseEgressInvocation,
} from "../permissions/egress-invocations.js";
import { isTypedOwnAddress } from "../permissions/egress-runtime.js";
import { onSandboxStatusChanged } from "../permissions/sandbox-capability.js";
import type { ContainedShellLifecycle } from "./contained-shell-lifecycle.js";

/**
 * The egress half of a container shell launch, shared by every platform: the invocation's owner, everything that
 * revokes it, the admission the listeners bind under, and the listener pair itself. Platform policy, the launcher's
 * identity and the transport stay with each launch.
 */
export interface ShellEgressAdmission {
  /** Throws unless the invocation, its route and the lifecycle are all still current. */
  assertAdmission(): void;
  /** Opens the host relay listener and the invocation's own proxy listener, registered with each other. */
  openProxy(): Promise<{ readonly port: number; readonly url: string }>;
  /** The same for an address a waiting shell already holds: from now on this invocation alone decides its connections. */
  adoptProxy(waiting: WaitingProxy): Promise<void>;
  /** From now on the proxy forwards connections: called when the job starts. */
  activate(): void;
  /** Whether `activate` ran. */
  readonly active: boolean;
  /** The address opened for a shell that waits, which has no invocation of its own. */
  readonly waitingProxy?: WaitingProxy;
}

interface ProxyOwner {
  acceptsConnections(): boolean;
  upstream(): { readonly host: string; readonly port: number; readonly proxyAuthorization: string } | undefined;
  allowsLoopback(host: string, port: number): boolean;
  onRefused(destination: string, reason: string, port?: number): void;
}

/** The address of a shell that waits for its command. It drops every connection until an invocation owns it, and for good after its lifecycle ends. */
export interface WaitingProxy {
  readonly port: number;
  readonly url: string;
  handTo(owner: ProxyOwner): void;
}

async function openWaitingProxy(input: {
  readonly lifecycle: ContainedShellLifecycle;
  readonly assertCanBind: () => void;
  readonly retainPort?: () => "quarantine" | "until-quit" | undefined;
}): Promise<WaitingProxy> {
  const { lifecycle } = input;
  let owner: ProxyOwner | undefined;
  const { port, url } = await openInvocationProxyListener({
    admission: {
      signal: lifecycle.signal,
      assertCanBind: input.assertCanBind,
      acceptsConnections: () => !lifecycle.signal.aborted && owner?.acceptsConnections() === true,
      adopt: (close) => lifecycle.defer(close),
    },
    retainPort: input.retainPort,
    interceptReservedPorts: true,
    upstream: () => owner?.upstream(),
    allowsLoopback: (host, destinationPort) => owner?.allowsLoopback(host, destinationPort) === true,
    onRefused: (destination, reason, destinationPort) => owner?.onRefused(destination, reason, destinationPort),
  });
  return {
    port, url,
    handTo(next) {
      if (owner !== undefined || lifecycle.signal.aborted) throw new Error("The waiting shell's address is no longer free");
      owner = next;
    },
  };
}

/** The network side of a shell started before its command: no invocation, so no relay and no connection. */
function openWaitingEgressAdmission(input: {
  readonly lifecycle: ContainedShellLifecycle;
  readonly isRouteCurrent: () => boolean;
  readonly assertPlatform?: () => void;
  readonly proxyPortRetention?: () => "quarantine" | "until-quit" | undefined;
}): ShellEgressAdmission {
  const { lifecycle, isRouteCurrent } = input;
  const assertAdmission = (): void => {
    lifecycle.signal.throwIfAborted();
    if (!isRouteCurrent()) throw new Error("Container shell route is unavailable");
    input.assertPlatform?.();
  };
  lifecycle.defer(onSandboxStatusChanged(() => {
    if (!isRouteCurrent()) lifecycle.revoke();
  }));
  let active = false;
  let proxy: WaitingProxy | undefined;
  return {
    assertAdmission,
    async openProxy() {
      assertAdmission();
      proxy = await openWaitingProxy({ lifecycle, assertCanBind: assertAdmission, retainPort: input.proxyPortRetention });
      assertAdmission();
      return proxy;
    },
    adoptProxy: () => Promise.reject(new Error("A waiting shell owns its own address")),
    activate() { active = true; },
    get active() { return active; },
    get waitingProxy() { return proxy; },
  };
}

export function openShellEgressAdmission(input: {
  /** Undefined for a shell that waits for its command: its address then belongs to nobody. */
  readonly token: string | undefined;
  readonly lifecycle: ContainedShellLifecycle;
  /** Whether the container route this launch was admitted on is still the live one. */
  readonly isRouteCurrent: () => boolean;
  /** A platform's own admission check, run after the shared ones. */
  readonly assertPlatform?: () => void;
  /** Revalidate platform resources only at the listener bind boundary. */
  readonly assertBeforeBind?: () => void;
  /** Reserve socket budget and decide at disposal whether the shell may still reach this port. */
  readonly proxyPortRetention?: () => "quarantine" | "until-quit" | undefined;
  readonly interceptReservedPorts?: true;
  /** Release the invocation when the lifecycle is revoked, for a launch whose caller does not. */
  readonly releaseOnRevoke?: true;
}): ShellEgressAdmission {
  const { token, lifecycle, isRouteCurrent, proxyPortRetention } = input;
  if (token === undefined) return openWaitingEgressAdmission(input);
  const owner = egressInvocationOwner(token);
  if (owner?.kind !== "shell" || owner.requiresListener !== true) {
    throw new Error("Container egress requires a live shell invocation");
  }
  if (input.releaseOnRevoke) lifecycle.onRevoke(() => releaseEgressInvocation(token));
  const invocationSignal = egressInvocationAbortSignal(token);
  // The invocation's own end (cancellation or release) is reported before what it caused.
  const assertAdmission = (): void => {
    invocationSignal?.throwIfAborted();
    if (!isRouteCurrent()) throw new Error("Container shell route is unavailable");
    if (egressInvocationOwner(token) !== owner) throw new Error("Container egress requires a live shell invocation");
    lifecycle.signal.throwIfAborted();
    input.assertPlatform?.();
  };
  // Watched for the whole invocation: any of these ends it, before spawn or while the job runs.
  lifecycle.defer(onEgressInvocationReleased((released) => {
    if (released === token) lifecycle.revoke();
  }));
  lifecycle.defer(onSandboxStatusChanged(() => {
    if (!isRouteCurrent()) lifecycle.revoke();
  }));
  const revokeOnAbort = (): void => lifecycle.revoke();
  invocationSignal?.addEventListener("abort", revokeOnAbort, { once: true });
  lifecycle.defer(() => invocationSignal?.removeEventListener("abort", revokeOnAbort));
  if (invocationSignal?.aborted === true) lifecycle.revoke();

  let active = false;
  const admission = {
    signal: lifecycle.signal,
    assertCanBind: () => { assertAdmission(); input.assertBeforeBind?.(); },
    acceptsConnections: () => active && !lifecycle.signal.aborted,
    adopt: (close: () => Promise<void>) => lifecycle.defer(close),
  };
  // An invocation has one relay for its life, also when a waiting shell was lost after it opened.
  let owned: ReturnType<typeof openOwner> | undefined;
  const ownRelay = (): ReturnType<typeof openOwner> => {
    owned ??= openOwner();
    return owned;
  };
  const openOwner = async () => {
    assertAdmission();
    const relay = await openHostEgressListener(token, admission);
    assertAdmission();
    const proxyOwner: ProxyOwner = {
      acceptsConnections: admission.acceptsConnections,
      upstream: () => admission.acceptsConnections()
        ? { host: "127.0.0.1", port: relay.port, proxyAuthorization: relay.proxyAuthorization }
        : undefined,
      allowsLoopback: (host, port) => isTypedOwnAddress(owner.context.sessionId, host, port),
      onRefused: relay.recordRefusal,
    };
    return { relay, proxyOwner };
  };
  return {
    assertAdmission,
    async adoptProxy(waiting) {
      const { relay, proxyOwner } = await ownRelay();
      waiting.handTo(proxyOwner);
      relay.registerPort(waiting.port);
    },
    async openProxy() {
      const { relay, proxyOwner } = await ownRelay();
      const listener = await openInvocationProxyListener({
        admission,
        retainPort: proxyPortRetention,
        ...(input.interceptReservedPorts ? { interceptReservedPorts: true } : {}),
        upstream: proxyOwner.upstream,
        allowsLoopback: proxyOwner.allowsLoopback,
        onRefused: proxyOwner.onRefused,
      });
      assertAdmission();
      relay.registerPort(listener.port);
      return { port: listener.port, url: listener.url };
    },
    activate() {
      active = true;
    },
    get active() { return active; },
  };
}
