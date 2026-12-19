import "../../main/bare-program-lookup.js";
import { lstatSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { adoptHostResources } from "../../main/host-resources.js";
import { proveWindowsInstallationIdentityAsync } from "../../shared/verified-executable.js";
import { matchesWindowsConfigurationFacts, type WindowsConfigurationHandleEntry } from "../../shared/windows-configuration-handles.js";

type Snapshot = { id: number; imageIdentity: string; entries: readonly WindowsConfigurationHandleEntry[]; cancelled: Int32Array };
type ProofRequest = { id: number; executable: string; roots: string[]; validationOf?: number; scope: number; cancelled: SharedArrayBuffer };
const snapshots = new Map<string, Snapshot>();

function matchesInstallation(entries: readonly WindowsConfigurationHandleEntry[]): boolean {
  try {
    return entries.every(entry => matchesWindowsConfigurationFacts(lstatSync(entry.path, { bigint: true }), entry));
  } catch {
    return false;
  }
}

// Runs the DACL walk of one Windows installation off the main thread, check for check as in process. Requests are
// answered one at a time, in order: a walk and its snapshot settle before the next request starts.
const port = parentPort;
if (port === null) throw new Error("Windows installation proof worker requires a parent port");
adoptHostResources((workerData as { hostResources?: unknown } | null)?.hostResources);
let previous = Promise.resolve();
port.on("message", (message: unknown) => {
  const request = message as {
    id?: unknown; executable?: unknown; roots?: unknown; validationOf?: unknown; scope?: unknown; cancelled?: unknown;
  } | null;
  if (request === null || typeof request !== "object" || typeof request.id !== "number" || !Number.isSafeInteger(request.id) ||
    typeof request.executable !== "string" || !Array.isArray(request.roots) || !request.roots.every(root => typeof root === "string") ||
    (request.validationOf !== undefined && !Number.isSafeInteger(request.validationOf)) || !Number.isSafeInteger(request.scope) ||
    !(request.cancelled instanceof SharedArrayBuffer) || request.cancelled.byteLength !== Int32Array.BYTES_PER_ELEMENT) {
    throw new Error("Malformed Windows installation proof request");
  }
  const valid = request as ProofRequest;
  // A failed answer fails the worker, as a throw in this handler would.
  previous = previous.then(() => answer(port, valid)).catch((error: unknown) => { queueMicrotask(() => { throw error; }); });
});

async function answer(port: NonNullable<typeof parentPort>, request: ProofRequest): Promise<void> {
  const started = performance.now();
  // The client sets this flag when the requesting scope is cancelled; snapshots never outlive or cross scopes.
  const cancelled = new Int32Array(request.cancelled);
  const isCancelled = () => Atomics.load(cancelled, 0) !== 0;
  for (const [key, snapshot] of snapshots) if (Atomics.load(snapshot.cancelled, 0) !== 0) snapshots.delete(key);
  const key = JSON.stringify([request.scope, request.executable, request.roots]);
  let identity: string | null = null;
  if (isCancelled()) {
    snapshots.delete(key);
  } else if (request.validationOf !== undefined) {
    const snapshot = snapshots.get(key);
    if (snapshot?.id === request.validationOf) {
      if (matchesInstallation(snapshot.entries)) identity = snapshot.imageIdentity;
      else snapshots.delete(key);
    }
  } else {
    snapshots.delete(key);
    const entries: WindowsConfigurationHandleEntry[] = [];
    const imageIdentity = await proveWindowsInstallationIdentityAsync(request.executable, request.roots, (path, facts) => {
      const { directory, fileSystemName, volumeSerialNumber, fileIndex, changeTime } = facts;
      // NTFS ChangeTime advances when the descriptor or directory entries change.
      // Compare that time and the handle's object identity at every name the walk trusted.
      entries.push({ path, facts: { directory, fileSystemName, volumeSerialNumber, fileIndex, changeTime }, changeTimeRequired: true });
    });
    // A cancel that arrived during the walk is seen here, before anything is kept.
    if (imageIdentity !== null && matchesInstallation(entries) && !isCancelled()) {
      identity = imageIdentity;
      snapshots.set(key, { id: request.id, imageIdentity, entries, cancelled });
    }
  }
  port.postMessage({ id: request.id, identity, elapsedMs: Math.round(performance.now() - started) });
}
