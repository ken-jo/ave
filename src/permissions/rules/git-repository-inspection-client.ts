import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { getHostResources } from "../../main/host-resources.js";
import { mainDir } from "../../main/main-paths.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import type { GitRepositoryCommonApproval, GitRepositoryCommonCandidate, GitRepositoryInputs } from "./git-repository-inputs.js";

/** Built next to main.js by scripts/build-main-esbuild.mjs and listed in MAIN_BUNDLE_ROOT_FILES. */
export const GIT_REPOSITORY_INSPECTION_WORKER_FILE = "git-repository-inspection-worker.js";
/** Concurrent inspections beyond this bound are refused instead of queued. */
export const MAX_PENDING_GIT_REPOSITORY_INSPECTIONS = 16;

/** Why an inspection produced no evidence. Every reason is a refusal. */
export type GitRepositoryInspectionRefusal = "queue-full" | "worker-unavailable" | "worker-entry-missing" | "worker-failed" | "malformed-reply" | "timeout";

type InspectionResult = GitRepositoryInputs | GitRepositoryCommonCandidate | null;
export type AuthorizeGitCommonDirectory = (candidate: GitRepositoryCommonCandidate) => Promise<ReadonlyMap<string, string> | undefined>;
interface PendingInspection {
  readonly worker: Worker;
  readonly timer: NodeJS.Timeout;
  readonly settle: (result: InspectionResult) => void;
}

let resident: Worker | undefined;
let nextRequestId = 0;
const pending = new Map<number, PendingInspection>();
let lastRefusal: GitRepositoryInspectionRefusal | undefined;
/** A worker entry that failed to load because it does not exist; it is not started again. */
let missingEntry: string | undefined;

/** Keeps the process alive only while this worker owes a reply. */
function release(id: number, request: PendingInspection): void {
  pending.delete(id);
  clearTimeout(request.timer);
  if (![...pending.values()].some((other) => other.worker === request.worker)) request.worker.unref();
}

function refuse(id: number, reason: GitRepositoryInspectionRefusal): void {
  const request = pending.get(id);
  if (request === undefined) return;
  release(id, request);
  lastRefusal = reason;
  request.settle(null);
}

/** A failed, exited or misbehaving worker refuses every request it owns; the next request starts a new one. */
function retire(worker: Worker, reason: GitRepositoryInspectionRefusal): void {
  if (resident === worker) resident = undefined;
  for (const [id, request] of [...pending]) if (request.worker === worker) refuse(id, reason);
  void worker.terminate();
}

function isInspectionResult(value: unknown): value is InspectionResult {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  if (typeof result.commonDirectory === "string" && typeof result.workTree === "string" && Object.keys(result).length === 2) return true;
  return typeof result.gitDirectory === "string" && typeof result.workTree === "string"
    && result.referenceBackend === "files" && typeof result.stateFingerprint === "string"
    && (result.statusSupported === undefined || result.statusSupported === true)
    && (result.remoteListingSupported === undefined || result.remoteListingSupported === true)
    && (result.commonDirectory === undefined || typeof result.commonDirectory === "string" && result.hasWorktreeAdministration === true)
    && (result.hasWorktreeAdministration === undefined || result.hasWorktreeAdministration === true)
    && Object.keys(result).every(key => ["gitDirectory", "workTree", "referenceBackend", "stateFingerprint", "statusSupported",
      "remoteListingSupported", "commonDirectory", "hasWorktreeAdministration"].includes(key));
}

function workerEntry(): string {
  return join(mainDir, GIT_REPOSITORY_INSPECTION_WORKER_FILE);
}

function isMissingEntry(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function residentWorker(): Worker {
  if (resident !== undefined) return resident;
  const entry = workerEntry();
  // A worker thread has its own module state; it adopts these resources or refuses to load.
  const worker = new Worker(entry, { workerData: { hostResources: getHostResources() } });
  // An idle inspector never keeps the process alive.
  worker.unref();
  worker.on("message", (message: unknown) => {
    const reply = message as { id?: unknown; result?: unknown } | null;
    const id = reply !== null && typeof reply === "object" && typeof reply.id === "number" ? reply.id : undefined;
    const request = id === undefined ? undefined : pending.get(id);
    if (id === undefined || request === undefined || request.worker !== worker || !isInspectionResult(reply?.result)) {
      retire(worker, "malformed-reply");
      return;
    }
    release(id, request);
    request.settle(reply.result);
  });
  worker.on("error", (error) => {
    if (isMissingEntry(error)) {
      missingEntry = entry;
      retire(worker, "worker-entry-missing");
    } else retire(worker, "worker-failed");
  });
  worker.on("exit", () => retire(worker, "worker-failed"));
  resident = worker;
  return worker;
}

/**
 * Bounded repository evidence without blocking the main thread: the synchronous
 * inspection runs unchanged in one resident worker. Any failure resolves to null.
 */
export async function inspectGitRepositoryAsync(cwd: string, authorizeCommon?: AuthorizeGitCommonDirectory): Promise<GitRepositoryInputs | null> {
  const result = await requestInspection(cwd, null);
  if (result === null) return null;
  if ("stateFingerprint" in result) return result.commonDirectory === undefined ? result : null;
  const entries = await authorizeCommon?.(result);
  if (!entries) return null;
  const checked = await requestInspection(cwd, { ...result, entries });
  return checked !== null && "stateFingerprint" in checked
    && checked.commonDirectory === result.commonDirectory && checked.workTree === result.workTree ? checked : null;
}

function requestInspection(cwd: string, approvedCommon: GitRepositoryCommonApproval | null): Promise<InspectionResult> {
  if (pending.size >= MAX_PENDING_GIT_REPOSITORY_INSPECTIONS) {
    lastRefusal = "queue-full";
    return Promise.resolve(null);
  }
  if (missingEntry !== undefined && missingEntry === workerEntry()) {
    lastRefusal = "worker-entry-missing";
    return Promise.resolve(null);
  }
  let worker: Worker;
  try {
    worker = residentWorker();
  } catch {
    lastRefusal = "worker-unavailable";
    return Promise.resolve(null);
  }
  const id = nextRequestId++;
  return new Promise((settle) => {
    const timer = setTimeout(() => {
      refuse(id, "timeout");
      // A worker that missed its deadline may be stuck; replace it.
      retire(worker, "timeout");
    }, TOOL_TIMEOUT_POLICY.gitRepositoryInspectionMs);
    timer.unref();
    pending.set(id, { worker, timer, settle });
    worker.ref();
    try {
      worker.postMessage({ id, cwd, approvedCommon });
    } catch {
      retire(worker, "worker-failed");
    }
  });
}

/** The reason for the most recent refusal, for diagnostics and tests. */
export function lastGitRepositoryInspectionRefusal(): GitRepositoryInspectionRefusal | undefined {
  return lastRefusal;
}

/** Stops the resident worker; pending requests are refused and the next request starts a new worker. */
export function disposeGitRepositoryInspectionWorker(): void {
  if (resident !== undefined) retire(resident, "worker-failed");
}
