import { logPermissionEvent, permissionLogId } from "./permission-log.js";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { readWindowsAdminPolicy } from "../shared/windows-admin-policy.js";
import { checkAdminPolicyPath } from "../shared/ave-home-test-guard.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";


export function auditAdminPolicyFailure(_reason: string): void {
  logPermissionEvent("admin_policy_refused", { sessionId: permissionLogId("policy") }, "warn");
}

export async function readAdminPolicyFile(filePath: string): Promise<Buffer> {
  checkAdminPolicyPath(filePath);
  try {
    return await (process.platform === "win32" ? readWindowsAdminPolicy(filePath) : readFile(filePath));
  } catch (error) {
    if (!(await isAdminPolicyFileAbsent(filePath, error))) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
      auditAdminPolicyFailure(`invalid policy file at ${filePath}: ${code === "untrusted-policy" ? (error as Error).message : `read failed (${code})`}`);
    }
    throw error;
  }
}

async function hasDirectoryAncestor(filePath: string): Promise<boolean> {
  let parent = dirname(filePath);
  for (;;) {
    try {
      const entry = await lstat(parent);
      if (entry.isSymbolicLink()) {
        try {
          return (await stat(parent)).isDirectory();
        } catch {
          return false;
        }
      }
      return entry.isDirectory();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null | undefined)?.code !== "ENOENT") return false;
    }
    const next = dirname(parent);
    if (next === parent) return false;
    parent = next;
  }
}

const timedOutReads = new WeakSet<object>();

/** True when this read failure's absence probe ran out of time; for messages only. */
export function adminPolicyAbsenceTimedOut(readError: unknown): boolean {
  return typeof readError === "object" && readError !== null && timedOutReads.has(readError);
}

/**
 * Only confirmed absence counts as missing policy; dangling links and inconclusive probes remain unreadable. A probe that does not answer within
 * `adminPolicyAbsenceProbeMs` is inconclusive too: the answer is settled as unreadable then, and a later probe result cannot change it.
 */
export async function isAdminPolicyFileAbsent(
  filePath: string,
  readError: unknown,
  inspectEntry: (path: string) => Promise<unknown> = lstat,
): Promise<boolean> {
  if ((readError as NodeJS.ErrnoException | null | undefined)?.code !== "ENOENT") return false;
  // readAdminPolicyFile probes first and its caller asks again with the same error; a timed-out failure stays unreadable for both.
  if (timedOutReads.has(readError as object)) return false;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      timedOutReads.add(readError as object);
      logPermissionEvent("admin_policy_absence_probe_timed_out", { sessionId: permissionLogId("policy") }, "warn");
      resolve(false);
    }, TOOL_TIMEOUT_POLICY.adminPolicyAbsenceProbeMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([probeAbsence(filePath, inspectEntry), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeAbsence(filePath: string, inspectEntry: (path: string) => Promise<unknown>): Promise<boolean> {
  try {
    await inspectEntry(filePath);
    return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null | undefined)?.code !== "ENOENT") return false;
    // ENOENT can also mean a non-directory parent.
    return await hasDirectoryAncestor(filePath);
  }
}
