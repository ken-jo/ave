import { randomBytes } from "node:crypto";
import { resolve, sep } from "node:path";
import type { WindowsDaclFacts } from "./windows-path-facts.js";

interface Proof {
  home: string;
  row: WindowsDaclFacts;
  id: string;
}

// A connection may only acknowledge a full row it supplied itself. Retiring a worker or
// replacing the authenticated helper loses that association, even for the same image.
const observations = new WeakMap<object, string>();

export function bindWindowsRootRequest(connection: object, args: readonly string[]): readonly string[] {
  const [verb, accepted, request, home] = args;
  if (verb !== "--home-root" || !request || !home || observations.get(connection) === accepted) return args;
  return [verb, "-", request, home];
}

export function recordWindowsRootReply(connection: object, args: readonly string[], bytes: Uint8Array): void {
  const [verb, accepted, request] = args;
  if (verb !== "--home-root" || !request) return;
  if (bytes[0] === "=".charCodeAt(0)) {
    if (accepted === "-" || observations.get(connection) !== accepted) throw new Error("Invalid Windows home observation");
  } else {
    observations.set(connection, request);
  }
}

let generation = 0;
let sealedHome: string | undefined;
let proof: Proof | undefined;
let seeds = new WeakMap<object, Proof>();

export function windowsHomeSealGeneration(): number {
  return generation;
}

export function invalidateWindowsHomeProof(): void {
  proof = undefined;
  seeds = new WeakMap();
}

export function replaceWindowsHomeProof(seal?: object, home?: string): void {
  const seed = seal && seeds.get(seal);
  generation++;
  sealedHome = home?.toLowerCase();
  invalidateWindowsHomeProof();
  if (seed && seed.home === home) proof = seed;
}

export function carryWindowsHomeProof(source: object, target: object): void {
  const seed = seeds.get(source);
  if (seed) seeds.set(target, seed);
}

export function windowsHomeProofSeal() {
  if (!proof) return undefined;
  const { home, row } = proof;
  return { home, rootIdentity: `${row.volumeSerial}:${row.fileId}` };
}

export function conflictsWithWindowsHomeProof(row: WindowsDaclFacts): boolean {
  if (!proof || row === proof.row) return false;
  const prior = proof.row;
  const rules = (fact: WindowsDaclFacts) => JSON.stringify(fact.dacl, (key, value) =>
    key === "account" || (key === "sacl" && !row.dacl?.sacl) ? undefined : value);
  return prior.currentUserSid !== row.currentUserSid || prior.elevated !== row.elevated || rules(row) !== rules(prior);
}

// Keep filesystem guards independent of the worker transport. Ordinary proof refreshes
// (including fresh reads) must not tear down the connection.
interface HomeSession {
  isCurrent(): boolean;
  retire(): void;
}

let captureSession: (() => HomeSession) | undefined;

export function setWindowsHomeSessionRetirement(capture: () => HomeSession): void {
  captureSession = capture;
}

// Repair can replace the admitting helpers without changing the boot seal.
function captureFailure(retire: boolean): () => void {
  const admitted = generation;
  const session = captureSession?.();
  return () => {
    if (admitted !== generation || (session && !session.isCurrent())) return;
    invalidateWindowsHomeProof();
    if (retire) session?.retire();
  };
}

type Failure = () => void;
let admission: { failed?: Failure } | undefined;

// An unclassified write inside the sealed tree still requires a fresh proof on failure.
function unclassifiedFailure(path?: string): Failure | undefined {
  if (!sealedHome || path === undefined) return undefined;
  const key = resolve(path).toLowerCase();
  if (key === sealedHome || key.startsWith(sealedHome.endsWith(sep) ? sealedHome : sealedHome + sep)) return captureFailure(false);
  return undefined;
}

// Existing guards may return void or a write ticket independently of the root check.
// Collect only this synchronous guard's accepted observation, never the effect's later reads.
export function captureWindowsHomeAdmission(guard: () => void, path?: string): Failure | undefined {
  if (process.platform !== "win32") {
    guard();
    return undefined;
  }
  const previous = admission;
  const current: { failed?: Failure } = {};
  admission = current;
  try {
    guard();
  } catch (error) {
    (current.failed ?? unclassifiedFailure(path))?.();
    throw error;
  } finally {
    admission = previous;
  }
  return current.failed ?? unclassifiedFailure(path);
}

export function guardWindowsHomeEffect<T>(failed: Failure | undefined, effect: () => T): T {
  if (!failed) return effect();
  try {
    const result = effect();
    if (result instanceof Promise) void result.catch(failed);
    return result;
  } catch (error) {
    failed();
    throw error;
  }
}

// The native record compares raw ACL bytes. On connection turnover also compare the decoded
// decision inputs, excluding lookup labels and timestamps that can change on unrelated writes.
function evidence(row: WindowsDaclFacts): string | undefined {
  const security = (row as { rootSecurity?: unknown }).rootSecurity;
  if (typeof security !== "string" || security.length > 4 + 2 * 2 * 0xffff || !/^[0-9a-f]+$/.test(security)
    || security.length < 20 || security.length % 2 !== 0) return undefined;
  return JSON.stringify(row, (key, value) => key === "changeTime" || key === "account" ? undefined : value);
}

export class WindowsHomeObservation {
  private readonly previous: Proof | undefined;
  private readonly id = randomBytes(16).toString("hex");
  private readonly generation = generation;

  constructor(readonly home: string, reuse = false) {
    if (reuse && proof?.home === home) this.previous = proof;
  }

  args(): string[] {
    return ["--home-root", this.previous?.id ?? "-", this.id, this.home];
  }

  unchanged(output: string): WindowsDaclFacts | undefined {
    const prior = this.previous;
    if (prior && proof === prior && output === `=${prior.id}:${this.id}\r\n`) return prior.row;
    return undefined;
  }

  matches(row: WindowsDaclFacts): boolean {
    const prior = this.previous;
    if (!prior || prior !== proof) return false;
    if (prior.row === row) return true;
    const key = evidence(row);
    return key !== undefined && key === evidence(prior.row);
  }

  accept(row: WindowsDaclFacts, seed?: object): void {
    if (this.generation !== generation) return;
    if (!seed && admission) admission.failed = captureFailure(true);
    if (row === this.previous?.row) return;
    const accepted = { home: this.home, row, id: this.id };
    if (seed) seeds.set(seed, accepted);
    else proof = accepted;
  }
}
