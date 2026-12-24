import "../../main/bare-program-lookup.js";
import { lstatSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { adoptHostResources } from "../../main/host-resources.js";
import { proveWindowsInstallationIdentity } from "../../shared/verified-executable.js";
import { matchesWindowsConfigurationFacts, type WindowsConfigurationHandleEntry } from "../../shared/windows-configuration-handles.js";

type Snapshot = { id: number; imageIdentity: string; entries: readonly WindowsConfigurationHandleEntry[] };
const snapshots = new Map<string, Snapshot>();
const PROGRESS_INTERVAL_MS = 1_000;

function matchesInstallation(entries: readonly WindowsConfigurationHandleEntry[]): boolean {
  try {
    return entries.every(entry => matchesWindowsConfigurationFacts(lstatSync(entry.path, { bigint: true }), entry));
  } catch {
    return false;
  }
}

// Runs the synchronous DACL walk of one Windows installation off the main thread, check for check as in process.
const port = parentPort;
if (port === null) throw new Error("Windows installation proof worker requires a parent port");
adoptHostResources((workerData as { hostResources?: unknown } | null)?.hostResources);
port.on("message", (message: unknown) => {
  const request = message as { id?: unknown; executable?: unknown; roots?: unknown; validationOf?: unknown; progress?: unknown } | null;
  if (request === null || typeof request !== "object" || typeof request.id !== "number" || !Number.isSafeInteger(request.id) ||
    typeof request.executable !== "string" || !Array.isArray(request.roots) || !request.roots.every(root => typeof root === "string") ||
    (request.validationOf !== undefined && !Number.isSafeInteger(request.validationOf))) {
    throw new Error("Malformed Windows installation proof request");
  }
  const started = performance.now();
  const key = JSON.stringify([request.executable, request.roots]);
  let identity: string | null = null;
  if (request.validationOf !== undefined) {
    const snapshot = snapshots.get(key);
    if (snapshot?.id === request.validationOf) {
      if (matchesInstallation(snapshot.entries)) identity = snapshot.imageIdentity;
      else snapshots.delete(key);
    }
  } else {
    snapshots.delete(key);
    const entries: WindowsConfigurationHandleEntry[] = [];
    let reported = started;
    const imageIdentity = proveWindowsInstallationIdentity(request.executable, request.roots, (path, facts) => {
      const { directory, fileSystemName, volumeSerialNumber, fileIndex, changeTime } = facts;
      // NTFS ChangeTime advances when the descriptor or directory entries change.
      // Compare that time and the handle's object identity at every name the walk trusted.
      entries.push({ path, facts: { directory, fileSystemName, volumeSerialNumber, fileIndex, changeTime }, changeTimeRequired: true });
      const now = performance.now();
      if (request.progress !== true || now - reported < PROGRESS_INTERVAL_MS) return;
      reported = now;
      port.postMessage({ id: request.id, progress: true });
    });
    if (imageIdentity !== null && matchesInstallation(entries)) {
      identity = imageIdentity;
      snapshots.set(key, { id: request.id, imageIdentity, entries });
    }
  }
  port.postMessage({ id: request.id, identity, elapsedMs: Math.round(performance.now() - started) });
});
