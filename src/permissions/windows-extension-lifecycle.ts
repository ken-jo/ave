import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";

export type WindowsExtensionKey = string & { readonly __windowsExtensionKey: unique symbol };

type ComponentKind = "mcp-stdio" | "plugin-child" | "plugin-hook";
type Route = "host" | "mxc" | "account" | "legacy";
type Settlement = "verified" | "not-created" | "unconfirmed";
type Retire = () => Promise<void>;

export interface WindowsExtensionCredentialBinding {
  readonly key: string;
  readonly revision: number;
}

interface HostBindings {
  readonly policyEpoch: () => string;
  readonly backendPlan: () => object | undefined;
  readonly sandboxGeneration: () => string | number;
  readonly capabilityGeneration: () => string | number;
  readonly backendLossEpoch: () => number;
  readonly limitationBackendLossEpoch?: number;
  readonly probeCurrent: (releasedPredecessor: boolean) => boolean;
  readonly assertStaticPayloadCurrent?: () => void;
}

export interface WindowsExtensionAttempt {
  enterHost(bindings: HostBindings): void;
  isHostCurrent(): boolean;
  isHostAuthorityCurrent(): boolean;
  assertPrepare(route: Route, canHandoff?: boolean): void;
  needsHandoff(route: Route): boolean;
  handoff(route: Route): Promise<void>;
  assertCreate(route: Route): void;
  live(retire?: Retire): void;
  closing(): void;
  settle(outcome: Settlement): void;
  abandon(): void;
}

type State = "reserved" | "gated" | "creating" | "live" | "closing" | "quarantined";
interface Incarnation {
  state: State;
  route?: Route;
  retire?: Retire;
  settled: Promise<void>;
  signalSettled: () => void;
}
interface Lifecycle {
  seq: number;
  incarnations: Map<number, Incarnation>;
  hostPending?: number;
}

const lifecycles = new Map<WindowsExtensionKey, Lifecycle>();
const credentials = new Map<string, { revision: number; writers: number }>();
const NOOP_ATTEMPT: WindowsExtensionAttempt = Object.freeze({
  enterHost() {},
  isHostCurrent: () => true,
  isHostAuthorityCurrent: () => true,
  assertPrepare() {},
  needsHandoff: () => false,
  async handoff() {},
  assertCreate() {},
  live() {},
  closing() {},
  settle() {},
  abandon() {},
});

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
}

export function windowsExtensionKey(kind: ComponentKind, owner: string | null, component: string): WindowsExtensionKey {
  return JSON.stringify([kind, owner, component]) as WindowsExtensionKey;
}

export function windowsExtensionCredentialRevision(secretKey: string): number {
  const credential = process.platform === "win32" ? credentials.get(secretKey) : undefined;
  return credential?.writers ? -1 : credential?.revision ?? 0;
}

export function noteWindowsExtensionCredentialWrite(secretKey: string, phase: "begin" | "end"): void {
  if (process.platform !== "win32") return;
  const credential = credentials.get(secretKey) ?? { revision: 0, writers: 0 };
  credential.revision += 1;
  credential.writers += phase === "begin" ? 1 : -1;
  credentials.set(secretKey, credential);
}

export function isWindowsExtensionQuarantined(key: WindowsExtensionKey): boolean {
  return process.platform === "win32" && [...(lifecycles.get(key)?.incarnations.values() ?? [])]
    .some(entry => entry.route === "host" && entry.state === "quarantined");
}

function isCommitted(entry: Incarnation): boolean {
  return entry.state !== "reserved" && entry.state !== "gated";
}

export function openWindowsExtensionAttempt(
  key: WindowsExtensionKey,
  opts?: { credential?: WindowsExtensionCredentialBinding },
): WindowsExtensionAttempt {
  if (process.platform !== "win32") return NOOP_ATTEMPT;
  const lifecycle = lifecycles.get(key) ?? { seq: 0, incarnations: new Map<number, Incarnation>() };
  if (lifecycle.hostPending !== undefined || isWindowsExtensionQuarantined(key)) throw refusal();
  lifecycles.set(key, lifecycle);
  const seq = ++lifecycle.seq;
  let signalSettled!: () => void;
  const settled = new Promise<void>(resolve => { signalSettled = resolve; });
  const entry: Incarnation = { state: "reserved", settled, signalSettled };
  lifecycle.incarnations.set(seq, entry);
  const credential = opts?.credential;
  let tokenCurrent: (() => boolean) | undefined;
  let authorityCurrent: (() => boolean) | undefined;
  let releasedPredecessor = false;
  let gatedRoute: Route | undefined;

  const predecessors = () => [...lifecycle.incarnations.values()].filter(other => other !== entry && isCommitted(other));
  const strict = (route: Route, others: Incarnation[]) => route === "host" || others.some(other => other.route === "host");
  const clearPending = () => {
    if (lifecycle.hostPending === seq) delete lifecycle.hostPending;
  };
  const assertAvailable = () => {
    if (!lifecycle.incarnations.has(seq) || isWindowsExtensionQuarantined(key)
      || (lifecycle.hostPending !== undefined && lifecycle.hostPending !== seq)) throw refusal();
  };
  const isCredentialCurrent = () => !credential
    || (credential.revision >= 0 && windowsExtensionCredentialRevision(credential.key) === credential.revision);
  const isHostCurrent = () => tokenCurrent?.() === true;
  let assertStaticPayloadCurrent: HostBindings["assertStaticPayloadCurrent"];
  return {
    enterHost(bindings) {
      assertAvailable();
      if (tokenCurrent || isCommitted(entry)) throw refusal();
      lifecycle.hostPending = seq;
      const epoch = bindings.policyEpoch();
      const plan = bindings.backendPlan();
      const generation = bindings.sandboxGeneration();
      const capabilityGeneration = bindings.capabilityGeneration();
      const backendLossEpoch = bindings.backendLossEpoch();
      assertStaticPayloadCurrent = bindings.assertStaticPayloadCurrent;
      authorityCurrent = () => bindings.policyEpoch() === epoch
        && bindings.backendLossEpoch() === backendLossEpoch
        && (bindings.limitationBackendLossEpoch === undefined || bindings.limitationBackendLossEpoch === backendLossEpoch)
        && isCredentialCurrent();
      tokenCurrent = () => authorityCurrent?.() === true && bindings.backendPlan() === plan
        && (releasedPredecessor ? bindings.capabilityGeneration() === capabilityGeneration : bindings.sandboxGeneration() === generation)
        && bindings.probeCurrent(releasedPredecessor);
    },
    isHostCurrent,
    isHostAuthorityCurrent: () => authorityCurrent?.() === true,
    assertPrepare(route, canHandoff = false) {
      assertAvailable();
      const others = predecessors();
      if (strict(route, others) && others.some(other => !canHandoff || other.state === "quarantined"
        || (other.state !== "closing" && !other.retire))) throw refusal();
    },
    needsHandoff(route) {
      const others = predecessors();
      return others.length > 0 && strict(route, others);
    },
    async handoff(route) {
      assertAvailable();
      if (entry.state !== "reserved" && (entry.state !== "gated" || gatedRoute !== route)) throw refusal();
      if (route === "host" && !isHostCurrent()) throw refusal();
      const others = predecessors();
      if (others.length && strict(route, others)) {
        if (others.some(other => other.state === "quarantined" || (other.state !== "closing" && !other.retire))) throw refusal();
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all(others.map(async other => {
              if (other.state !== "closing") {
                other.state = "closing";
                await other.retire?.();
              }
              await other.settled;
            })),
            new Promise<never>((_, reject) => {
              deadline = setTimeout(() => reject(refusal()), TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
            }),
          ]);
        } catch (error) {
          const current = predecessors();
          for (const other of others) {
            if (current.includes(other)) {
              other.state = "quarantined";
              other.signalSettled();
            }
          }
          throw error;
        } finally {
          clearTimeout(deadline);
        }
        releasedPredecessor = true;
        if (predecessors().length) throw refusal();
      }
      entry.state = "gated";
      gatedRoute = route;
    },
    assertCreate(route) {
      assertAvailable();
      if (entry.state === "closing" || entry.state === "quarantined") throw refusal();
      if (entry.route !== undefined && entry.route !== route) throw refusal();
      if (route === "host" && !isHostCurrent()) throw refusal();
      // An MXC fallback from a host offer still uses the credential captured for that offer.
      if (route === "mxc" && tokenCurrent && !isCredentialCurrent()) throw refusal();
      const others = predecessors();
      if (others.length && strict(route, others)) throw refusal();
      if (route === "host") assertStaticPayloadCurrent?.();
      entry.route = route;
      if (!isCommitted(entry)) entry.state = "creating";
      clearPending();
    },
    live(retire) {
      if (entry.state !== "creating" || !lifecycle.incarnations.has(seq)) return;
      entry.state = "live";
      if (retire) entry.retire = retire;
    },
    closing() {
      if (entry.state === "live" || entry.state === "creating") entry.state = "closing";
    },
    settle(outcome) {
      if (!lifecycle.incarnations.has(seq) || !isCommitted(entry) || entry.state === "quarantined") return;
      clearPending();
      if (outcome === "unconfirmed") entry.state = "quarantined";
      else lifecycle.incarnations.delete(seq);
      entry.signalSettled();
    },
    abandon() {
      if (isCommitted(entry)) return;
      clearPending();
      lifecycle.incarnations.delete(seq);
    },
  };
}
