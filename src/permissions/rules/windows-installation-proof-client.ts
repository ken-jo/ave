import { lstatSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { logPermissionEvent, permissionLogDigestId } from "../../lib/permission-log.js";
import { getHostResources } from "../../main/host-resources.js";
import { mainDir } from "../../main/main-paths.js";
import { windowsVerifiedExecutable, type VerifiedExecutable } from "../../shared/verified-executable.js";

/** Built next to main.js by scripts/build-main-esbuild.mjs and listed in MAIN_BUNDLE_ROOT_FILES. */
export const WINDOWS_INSTALLATION_PROOF_WORKER_FILE = "windows-installation-proof-worker.js";
/** A Git for Windows tree walk takes tens of seconds on a typical disk; a stuck walk is replaced after this. */
const WINDOWS_INSTALLATION_PROOF_TIMEOUT_MS = 300_000;
/**
 * A container command waits for a worker of its own, so that one is given up by its silence, not by the length of its
 * walk: one group of paths took 2 s at most on a fully loaded PC, and its helper is stopped after 15 s.
 */
export const INSTALLATION_WORKER_SILENCE_MS = 60_000;

export interface WindowsInstallation {
  readonly executable: string;
  /** Protected directory trees that cover the image; host-owned constants. */
  readonly roots: readonly string[];
  /** Walked and compared in a worker of its own, where no other walk is ahead, until {@link endWindowsInstallationProof}. */
  readonly ownWorker?: true;
}

/** A proven image plus the token of the proof it came from: a new proof always has a new token. */
export interface ProvenWindowsInstallation extends VerifiedExecutable {
  readonly assertStillValid: () => void;
  readonly proof: string;
  /** The image's object key the walk observed. */
  readonly identity: string;
  /** Cheap synchronous gate after the worker checked the full snapshot. */
  readonly stillCurrent: () => boolean;
  /** Checks the worker's complete installation snapshot before a native use. */
  readonly revalidate: () => Promise<boolean>;
}

export type WindowsInstallationProofRefusal = "worker-unavailable" | "worker-entry-missing" | "worker-failed" | "malformed-reply" | "timeout" | "ended";

type ProofEntry =
  | { readonly fingerprint: string; readonly state: "pending"; readonly id: number }
  | { readonly fingerprint: string; readonly state: "ready"; readonly id: number; readonly identity: string; readonly elapsedMs: number }
  | { readonly fingerprint: string; readonly state: "refused"; readonly elapsedMs: number };

interface PendingProof {
  readonly worker: Worker;
  readonly timer: NodeJS.Timeout;
  readonly settle: (reply: { identity: string | null; elapsedMs: number } | null) => void;
}

const proofs = new Map<string, ProofEntry>();
const pending = new Map<number, PendingProof>();
/** By installation key for a worker of its own; the shared worker has the empty key. */
const workers = new Map<string, Worker>();
let nextRequestId = 0;
let lastRefusal: WindowsInstallationProofRefusal | undefined;
let missingEntry: string | undefined;

function installationKey(installation: WindowsInstallation): string {
  return JSON.stringify([installation.executable, installation.roots]);
}

/**
 * Quick rejection for transport and use-time identity checks. Only the worker's full snapshot can validate the verdict.
 */
function fingerprintPaths(installation: WindowsInstallation): string[] {
  return [installation.executable, dirname(installation.executable), ...installation.roots];
}

function fingerprintOf(stats: readonly BigIntStats[]): string | undefined {
  if (!stats[0]?.isFile() || !stats.slice(1).every(stat => stat.isDirectory())) return undefined;
  return stats.map(stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")).join("|");
}

async function installationFingerprint(installation: WindowsInstallation): Promise<string | undefined> {
  try {
    return fingerprintOf(await Promise.all(fingerprintPaths(installation).map(path => lstat(path, { bigint: true }))));
  } catch {
    return undefined;
  }
}

function installationFingerprintSync(installation: WindowsInstallation): string | undefined {
  try {
    return fingerprintOf(fingerprintPaths(installation).map(path => lstatSync(path, { bigint: true })));
  } catch {
    return undefined;
  }
}

function release(id: number, request: PendingProof): void {
  pending.delete(id);
  clearTimeout(request.timer);
  if (![...pending.values()].some(other => other.worker === request.worker)) request.worker.unref();
}

function refuse(id: number, reason: WindowsInstallationProofRefusal): void {
  const request = pending.get(id);
  if (request === undefined) return;
  release(id, request);
  lastRefusal = reason;
  logPermissionEvent("windows_installation_proof", { phase: "failure", proofRequestId: id, reasonCode: reason }, "warn");
  request.settle(null);
}

function retire(worker: Worker, reason: WindowsInstallationProofRefusal): void {
  for (const [owner, current] of workers) if (current === worker) workers.delete(owner);
  for (const [id, request] of [...pending]) if (request.worker === worker) refuse(id, reason);
  void worker.terminate();
}

function workerEntry(): string {
  return join(mainDir, WINDOWS_INSTALLATION_PROOF_WORKER_FILE);
}

function proofWorker(owner: string): Worker {
  const current = workers.get(owner);
  if (current !== undefined) return current;
  const entry = workerEntry();
  const worker = new Worker(entry, { workerData: { hostResources: getHostResources() } });
  worker.unref();
  worker.on("message", (message: unknown) => {
    const reply = message as { id?: unknown; identity?: unknown; elapsedMs?: unknown; progress?: unknown } | null;
    const id = reply !== null && typeof reply === "object" && typeof reply.id === "number" ? reply.id : undefined;
    const request = id === undefined ? undefined : pending.get(id);
    if (request?.worker === worker && reply?.progress === true) {
      request.timer.refresh();
      return;
    }
    if (id === undefined || request === undefined || request.worker !== worker
      || !(reply?.identity === null || typeof reply?.identity === "string" && reply.identity.length > 0)
      || typeof reply.elapsedMs !== "number" || !Number.isFinite(reply.elapsedMs)
      || Object.keys(reply).some(key => !["id", "identity", "elapsedMs"].includes(key))) {
      retire(worker, "malformed-reply");
      return;
    }
    release(id, request);
    request.settle({ identity: reply.identity as string | null, elapsedMs: reply.elapsedMs });
  });
  worker.on("error", (error) => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      missingEntry = entry;
      retire(worker, "worker-entry-missing");
    } else retire(worker, "worker-failed");
  });
  worker.on("exit", () => retire(worker, "worker-failed"));
  workers.set(owner, worker);
  return worker;
}

function requestProof(installation: WindowsInstallation, validationOf?: number): { id: number; reply: Promise<{ identity: string | null; elapsedMs: number } | null> } {
  const id = nextRequestId++;
  const candidateId = permissionLogDigestId(installationKey(installation));
  logPermissionEvent("windows_installation_proof", { phase: "start", proofRequestId: id, candidateId, validationOf });
  if (missingEntry !== undefined && missingEntry === workerEntry()) {
    lastRefusal = "worker-entry-missing";
    logPermissionEvent("windows_installation_proof", { phase: "failure", proofRequestId: id, reasonCode: lastRefusal }, "warn");
    return { id, reply: Promise.resolve(null) };
  }
  let worker: Worker;
  try {
    worker = proofWorker(installation.ownWorker ? installationKey(installation) : "");
  } catch {
    lastRefusal = "worker-unavailable";
    logPermissionEvent("windows_installation_proof", { phase: "failure", proofRequestId: id, reasonCode: lastRefusal }, "warn");
    return { id, reply: Promise.resolve(null) };
  }
  const reply = new Promise<{ identity: string | null; elapsedMs: number } | null>((settle) => {
    const timer = setTimeout(() => {
      refuse(id, "timeout");
      retire(worker, "timeout");
    }, installation.ownWorker ? INSTALLATION_WORKER_SILENCE_MS : WINDOWS_INSTALLATION_PROOF_TIMEOUT_MS);
    timer.unref();
    pending.set(id, { worker, timer, settle });
    worker.ref();
    try {
      worker.postMessage({ id, executable: installation.executable, roots: [...installation.roots], validationOf, progress: installation.ownWorker });
    } catch {
      retire(worker, "worker-failed");
    }
  });
  return { id, reply };
}

function logProofVerdict(id: number, elapsedMs: number, reasonCode?: string): void {
  logPermissionEvent("windows_installation_proof", {
    phase: reasonCode === undefined ? "settle" : "failure", proofRequestId: id, elapsedMs, reasonCode,
  }, reasonCode === undefined ? "info" : "warn");
}

function startProof(key: string, installation: WindowsInstallation, fingerprint: string): void {
  const { id, reply } = requestProof(installation);
  proofs.set(key, { fingerprint, state: "pending", id });
  void reply.then(async (result) => {
    const entry = proofs.get(key);
    if (entry?.state !== "pending" || entry.id !== id) {
      if (result !== null) logProofVerdict(id, result.elapsedMs, "superseded");
      return;
    }
    // A transport failure is no verdict: the next request starts a new proof.
    if (result === null || await installationFingerprint(installation) !== fingerprint) {
      if (proofs.get(key) === entry) proofs.delete(key);
      if (result !== null) logProofVerdict(id, result.elapsedMs, "fingerprint-changed");
      return;
    }
    if (proofs.get(key) !== entry) {
      logProofVerdict(id, result.elapsedMs, "superseded");
      return;
    }
    proofs.set(key, result.identity === null
      ? { fingerprint, state: "refused", elapsedMs: result.elapsedMs }
      : { fingerprint, state: "ready", id, identity: result.identity, elapsedMs: result.elapsedMs });
    logProofVerdict(id, result.elapsedMs, result.identity === null ? "installation-refused" : undefined);
  });
}

/**
 * The first candidate whose installation is proven protected, without blocking the event loop. The DACL walk runs in a
 * worker; until it reports, and after any refusal, no candidate is proven and the caller keeps its card. The worker
 * checks the NTFS identity and change time of every object the walk trusted before reusing the verdict.
 */
export async function provenWindowsInstallation(candidates: readonly WindowsInstallation[]): Promise<ProvenWindowsInstallation | null> {
  for (const candidate of candidates) {
    const fingerprint = await installationFingerprint(candidate);
    if (fingerprint === undefined) continue;
    const key = installationKey(candidate);
    const entry = proofs.get(key);
    if (entry?.fingerprint !== fingerprint) {
      startProof(key, candidate, fingerprint);
      continue;
    }
    if (entry.state === "ready") {
      const stillCurrent = () => proofs.get(key) === entry && installationFingerprintSync(candidate) === fingerprint;
      const revalidate = async () => {
        if (!stillCurrent()) return false;
        const { id, reply } = requestProof(candidate, entry.id);
        const result = await reply;
        if (result?.identity === entry.identity && stillCurrent()) {
          logProofVerdict(id, result.elapsedMs);
          return true;
        }
        if (result !== null) logProofVerdict(id, result.elapsedMs, "validation-refused");
        if (proofs.get(key) === entry) proofs.delete(key);
        return false;
      };
      if (!await revalidate()) {
        if (!candidate.ownWorker && !proofs.has(key)) startProof(key, candidate, fingerprint);
        continue;
      }
      return Object.freeze({
        ...windowsVerifiedExecutable(candidate.executable, entry.identity), proof: `${fingerprint}#${entry.id}#${entry.identity}`,
        identity: entry.identity, stillCurrent, revalidate,
      });
    }
  }
  return null;
}

/** The settled state of one candidate's proof, for diagnostics and tests. */
export function windowsInstallationProofState(candidate: WindowsInstallation): { state: ProofEntry["state"]; elapsedMs?: number } | undefined {
  const entry = proofs.get(installationKey(candidate));
  return entry === undefined ? undefined : { state: entry.state, ...(entry.state === "pending" ? {} : { elapsedMs: entry.elapsedMs }) };
}

export function lastWindowsInstallationProofRefusal(): WindowsInstallationProofRefusal | undefined {
  return lastRefusal;
}

/** Forgets the proof of an installation with a worker of its own and stops that worker, also in the middle of a walk. */
export function endWindowsInstallationProof(installation: WindowsInstallation & { readonly ownWorker: true }): void {
  const key = installationKey(installation);
  proofs.delete(key);
  const worker = workers.get(key);
  if (worker !== undefined) retire(worker, "ended");
}

/** Stops the workers and forgets every proof; the next request proves again. */
export function disposeWindowsInstallationProofs(): void {
  proofs.clear();
  for (const worker of [...workers.values()]) retire(worker, "worker-failed");
}
