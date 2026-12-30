import { execFile } from "node:child_process";
import { raceWithAbort } from "./abortable-deadline.js";
import {
  isWindowsPathKindHelperUnavailable,
  windowsPathKindHelperUnavailable, withWindowsPathKindHelper, withWindowsPathKindHelperAsync,
} from "../main/windows-paths/path-kind-launcher.js";
import {
  type createWindowsDriveOperation, inspectWindowsDriveSession, recordDiscardedWindowsDriveFault, windowsDriveInspectionEntry, windowsPathInspectionSignal,
} from "./windows-boot-path-facts.js";
import type { WindowsBootPathFactsFailure } from "./windows-paths/protocol.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { decodeWindowsNativeReply, runWindowsNative } from "./windows-native-host.js";
import { queryWindowsDriveMapping } from "./windows-paths/drive-mapping.js";

// The helper's one answer about a drive: the OS has no mapping for it (native/windows-path-kind/README.md).
const EXIT_NO_MAPPING = 1;

// Steady-state exchange p99 was 0.5244 ms; round up 32 times that value and cap at 100 ms.
const WARM_DRIVE_REQUEST_MS = Math.min(100, Math.ceil(0.5244 * 32));

/** The MS-DOS device mapping of a drive (`X:`) as QueryDosDeviceW reads it, or null when the OS has none. */
type DriveQuery = (drive: string, resourcePath?: string) => string | null;

function queryWithHelper(drive: string, resourcePath?: string): string | null {
  // Verify the installation on every decision and retain the lock for exactly this
  // observation. No worker, prior mapping or asynchronous result authorizes an effect.
  return runWindowsNative(() => withWindowsPathKindHelper(() =>
    queryWindowsDriveMapping(drive, performance.now() + TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs), resourcePath));
}

function isLocalMapping(mapping: string): boolean {
  return /^\\Device\\(?:HarddiskVolume|CdRom|Floppy)\d+$/iu.test(mapping);
}

function inspectOneShot(helper: string, drive: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(helper, [drive], { encoding: "buffer", windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs, signal },
      (error, stdout) => {
        if (error) {
          if (signal.aborted) reject(signal.reason);
          else if (error.code === EXIT_NO_MAPPING) resolve(null);
          else {
            // execFile includes the executable path and stderr. Expose only a native error code.
            const code = error.killed ? "ETIMEDOUT" : error.code;
            if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code)) {
              reject(windowsPathKindHelperUnavailable(`the Windows folder classifier for ${drive} gave no answer (${code})`, code));
            } else reject(new Error(`The Windows drive classifier gave no mapping for ${drive}`));
          }
          return;
        }
        try { resolve(decodeMapping(stdout, drive, 0)); }
        catch (failure) { reject(failure); }
      });
  });
}

/** Verified read planning only. A synchronous authorization decision never consumes this result. */
export async function inspectLocalWindowsDrive(drive: string, caller?: AbortSignal): Promise<boolean> {
  caller?.throwIfAborted();
  if (!/^[A-Z]:$/u.test(drive)) return false;
  return (await inspectWindowsDriveIdentity(drive, caller)).local;
}

export type DriveOperation = ReturnType<typeof createWindowsDriveOperation>;

/** One fresh mapping for a listing decision. Preserve redirected and absent drives
 * so the same policy as a synchronous query can judge every spelling. */
export async function inspectWindowsDriveIdentity(drive: string, caller?: AbortSignal,
  withDrive: DriveOperation = query => query()): Promise<DriveIdentity> {
  caller?.throwIfAborted();
  if (!/^[A-Z]:$/u.test(drive)) throw new Error("Invalid Windows drive");
  if (query !== queryWithHelper) return withDrive(() => queryDriveIdentity(drive));
  const timeout = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs);
  const inspectionSignal = windowsPathInspectionSignal();
  const signal = AbortSignal.any([timeout, ...(caller ? [caller] : []), ...(inspectionSignal ? [inspectionSignal] : [])]);
  const inspection = runWindowsNative(() => withWindowsPathKindHelperAsync(async (helper, identify) => {
    signal.throwIfAborted();
    const entry = withDrive(windowsDriveInspectionEntry);
    let image: string | undefined;
    let identityFailure: unknown;
    if (entry) {
      try { image = identify?.(); }
      catch (error) { identityFailure = error; }
    }
    let fault: WindowsBootPathFactsFailure["kind"] | undefined;
    if (entry && image) {
      const result = await withDrive(() => inspectWindowsDriveSession(entry, helper, image, drive, WARM_DRIVE_REQUEST_MS, signal));
      signal.throwIfAborted();
      if (result.kind === "facts") return decodeMapping(result.bytes, drive, 0);
      if (result.kind === "native-refusal") return null;
      if (result.kind !== "identity-changed" && result.kind !== "retired") {
        fault = result.kind;
      }
    }
    const mapping = await inspectOneShot(helper, drive, signal).catch(error => {
      if (identityFailure !== undefined && error instanceof Error && !signal.aborted) {
        const cause = error.cause === undefined ? identityFailure : new AggregateError([error.cause, identityFailure]);
        Object.defineProperty(error, "cause", { value: cause, writable: true, configurable: true });
      }
      throw error;
    });
    if (fault !== undefined) recordDiscardedWindowsDriveFault(fault);
    return mapping;
  }, signal, undefined, "overlap-idle"));
  const mapping = await raceWithAbort(inspection, signal);
  windowsPathInspectionSignal();
  signal.throwIfAborted();
  return classifyMapping(drive, mapping);
}

function decodeMapping(stdout: Uint8Array, drive: string, status: number | null): string {
  const mapping = decodeWindowsNativeReply(stdout).replace(/\r?\n$/u, "");
  if (status !== 0 || mapping.length === 0 || /[\r\n]/u.test(mapping)) throw new Error(`The Windows drive classifier gave no mapping for ${drive}`);
  return mapping;
}

let query: DriveQuery = queryWithHelper;

/** Replaces the drive query; without an argument the shipped helper answers again. */
export function setWindowsDriveQueryForTest(next?: DriveQuery): void {
  query = next ?? queryWithHelper;
}

/**
 * What drive `drive` (`X:`) names, from a fresh query of its mapping alone: a local volume, or the share a redirector
 * names, or an opaque device spelling. `absent` when the OS has no mapping for the drive. A drive the classifier gave no
 * answer for is opaque and carries that failure as `unavailable`; any other query failure is thrown. A substitute drive is
 * opaque too: its backing path is not walked, so nothing proves it local.
 * Callers keep an answer for one decision at most (`local-path-io.ts`).
 */
export type DriveIdentity = { local: true } | { local: false; root: string; absent: boolean; unavailable?: Error };

export function queryDriveIdentity(drive: string, resourcePath?: string): DriveIdentity {
  const letter = drive.toUpperCase();
  const opaque = `\\\\?\\GLOBALROOT\\??\\${letter}`;
  let mapping: string | null;
  try { mapping = resourcePath === undefined ? query(letter) : query(letter, resourcePath); } catch (error) {
    if (!isWindowsPathKindHelperUnavailable(error)) throw error;
    return { local: false, root: opaque, absent: false, unavailable: error as Error };
  }
  return classifyMapping(letter, mapping);
}

function classifyMapping(letter: string, mapping: string | null): DriveIdentity {
  const opaque = `\\\\?\\GLOBALROOT\\??\\${letter}`;
  if (mapping === null) return { local: false, root: opaque, absent: true };
  if (isLocalMapping(mapping)) return { local: true };
  const [, unc] = /^\\\?\?\\UNC\\(.+)$/isu.exec(mapping) ?? [];
  if (unc !== undefined) return { local: false, root: `\\\\${unc}`, absent: false };
  // `;Z:0000…` and `;LanmanRedirector` are the redirector's own prefixes; the server and share follow them.
  const [, redirected = ""] = /^\\Device\\(?:Mup|LanmanRedirector|WebDavRedirector|RdpDr)\\(.*)$/isu.exec(mapping) ?? [];
  const share = redirected.split("\\").filter(part => part !== "" && !part.startsWith(";"));
  return { local: false, root: share.length >= 2 ? `\\\\${share.join("\\")}` : `\\\\?\\GLOBALROOT${mapping}`, absent: false };
}
