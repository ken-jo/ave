import "../../main/bare-program-lookup.js";
import { performance } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { adoptHostResources } from "../../main/host-resources.js";
import { proveWindowsInstallationIdentity } from "../../shared/verified-executable.js";

// Runs the synchronous DACL walk of one Windows installation off the main thread, check for check as in process.
const port = parentPort;
if (port === null) throw new Error("Windows installation proof worker requires a parent port");
adoptHostResources((workerData as { hostResources?: unknown } | null)?.hostResources);
port.on("message", (message: unknown) => {
  const request = message as { id?: unknown; executable?: unknown; roots?: unknown } | null;
  if (request === null || typeof request !== "object" || !Number.isSafeInteger(request.id) || typeof request.executable !== "string"
    || !Array.isArray(request.roots) || !request.roots.every(root => typeof root === "string")) {
    throw new Error("Malformed Windows installation proof request");
  }
  const started = performance.now();
  const identity = proveWindowsInstallationIdentity(request.executable, request.roots as string[]);
  port.postMessage({ id: request.id, identity, elapsedMs: Math.round(performance.now() - started) });
});
