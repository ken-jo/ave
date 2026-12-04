import type { ChildProcess } from "node:child_process";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";

export type WindowsExtensionKey = string & { readonly __windowsExtensionKey: unique symbol };

type ComponentKind = "mcp-stdio" | "plugin-child" | "plugin-hook";
type Route = "host" | "mxc" | "account" | "legacy";
type Settlement = "verified" | "not-created" | "unconfirmed";
type Retire = () => Promise<void>;

interface WindowsExtensionCreate<T> {
  readonly route: Route;
  readonly create: () => T;
  readonly authorize?: () => void;
  readonly bindExit?: (resource: T) => Promise<Settlement>;
  readonly relay?: boolean;
}

export interface WindowsExtensionAttempt {
  enterHost(): void;
  restart(): void;
  assertPrepare(route: Route, canHandoff?: boolean): void;
  needsHandoff(route: Route): boolean;
  handoff(route: Route): Promise<void>;
  commitCreate<T>(crossing: WindowsExtensionCreate<T>): T;
  createChild(route: "account" | "legacy", create: () => ChildProcess, relay?: boolean): ChildProcess;
  writeRelay(write: () => void, signal?: AbortSignal): void;
  stop<T>(operation: () => T): T;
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
const NOOP_ATTEMPT: WindowsExtensionAttempt = Object.freeze({
  enterHost() {},
  restart() {},
  assertPrepare() {},
  needsHandoff: () => false,
  async handoff() {},
  commitCreate: <T>({ create, authorize }: WindowsExtensionCreate<T>) => { authorize?.(); return create(); },
  createChild: (_route: "account" | "legacy", create: () => ChildProcess) => create(),
  writeRelay: (write: () => void, signal?: AbortSignal) => { signal?.throwIfAborted(); write(); },
  stop: <T>(operation: () => T) => operation(),
  abandon() {},
});

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
}

export function windowsExtensionKey(kind: ComponentKind, owner: string | null, component: string): WindowsExtensionKey {
  return JSON.stringify([kind, owner, component]) as WindowsExtensionKey;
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
  opts?: { retire?: Retire },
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
  let gatedRoute: Route | undefined;
  let relayPending = false;

  const predecessors = () => [...lifecycle.incarnations.values()].filter(other => other !== entry && isCommitted(other));
  const strict = (route: Route, others: Incarnation[]) => route === "host" || others.some(other => other.route === "host");
  const clearPending = () => {
    if (lifecycle.hostPending === seq) delete lifecycle.hostPending;
  };
  const assertAvailable = () => {
    if (!lifecycle.incarnations.has(seq) || isWindowsExtensionQuarantined(key)
      || (lifecycle.hostPending !== undefined && lifecycle.hostPending !== seq)) throw refusal();
  };
  const settle = (outcome: Settlement): void => {
    if (!lifecycle.incarnations.has(seq) || !isCommitted(entry) || entry.state === "quarantined") return;
    if (outcome === "unconfirmed") entry.state = "quarantined";
    else lifecycle.incarnations.delete(seq);
    if (!lifecycle.incarnations.size) lifecycles.delete(key);
    entry.signalSettled();
  };
  const commitCreate = <T>({ route, create, authorize, bindExit, relay }: WindowsExtensionCreate<T>): T => {
    assertAvailable();
    if (isCommitted(entry) || (gatedRoute !== undefined && gatedRoute !== route)) throw refusal();
    if (route === "host" && lifecycle.hostPending !== seq) throw refusal();
    const others = predecessors();
    if (others.length && strict(route, others)) throw refusal();
    entry.route = route;
    entry.state = "creating";
    try {
      authorize?.();
    } catch (error) {
      delete entry.route;
      entry.state = gatedRoute ? "gated" : "reserved";
      throw error;
    }
    clearPending();
    try {
      const resource = create();
      entry.state = "live";
      if (opts?.retire) entry.retire = opts.retire;
      relayPending = relay === true;
      if (bindExit) void bindExit(resource).then(settle, () => settle("unconfirmed"));
      return resource;
    } catch (error) {
      settle(route === "host" ? "unconfirmed" : "not-created");
      throw error;
    }
  };
  return {
    enterHost() {
      assertAvailable();
      if (isCommitted(entry)) throw refusal();
      lifecycle.hostPending = seq;
    },
    restart() {
      assertAvailable();
      if (isCommitted(entry)) throw refusal();
      entry.state = "reserved";
      gatedRoute = undefined;
    },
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
        if (predecessors().length) throw refusal();
      }
      entry.state = "gated";
      gatedRoute = route;
    },
    commitCreate,
    createChild(route, create, relay) {
      return commitCreate({
        route, create, ...(relay ? { relay } : {}),
        bindExit: child => new Promise<Settlement>(resolve => {
          child.once("close", () => resolve("verified"));
          child.once("error", () => { if (child.pid === undefined) resolve("not-created"); });
        }),
      });
    },
    writeRelay(write, signal) {
      signal?.throwIfAborted();
      if (!relayPending || !lifecycle.incarnations.has(seq) || entry.state !== "live") throw refusal();
      relayPending = false;
      write();
    },
    stop(operation) {
      relayPending = false;
      if (entry.state === "creating" || entry.state === "live") entry.state = "closing";
      return operation();
    },
    abandon() {
      if (isCommitted(entry)) return;
      clearPending();
      lifecycle.incarnations.delete(seq);
      if (!lifecycle.incarnations.size) lifecycles.delete(key);
    },
  };
}
