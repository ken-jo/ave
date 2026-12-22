import { spawnSync } from "node:child_process";
import {
  isWindowsPathKindHelperTimeout, isWindowsPathKindHelperUnavailable,
  windowsPathKindHelperUnavailable, withWindowsPathKindHelper,
} from "../main/windows-path-kind-launcher.js";
import {
  createWindowsDriveOperation, prepareWindowsDriveSession, readWindowsDriveSession,
  recordDiscardedWindowsDriveFault, retireWindowsDriveSession, windowsDriveSessionEntry,
  type WindowsBootPathFactsFailure,
} from "./windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { decodeWindowsNativeReply, runWindowsNative, windowsHelper } from "./windows-native-host.js";

// The helper's one answer about a drive: the OS has no mapping for it (native/windows-path-kind/README.md).
const EXIT_NO_MAPPING = 1;

// Steady-state exchange p99 was 0.5244 ms; round up 32 times that value and cap at 100 ms.
const WARM_DRIVE_REQUEST_MS = Math.min(100, Math.ceil(0.5244 * 32));

/** The MS-DOS device mapping of a drive (`X:`) as QueryDosDeviceW reads it, or null when the OS has none. */
type DriveQuery = (drive: string, resourcePath?: string) => string | null;

/** Await the drive handshake before a synchronous policy walk, including inside the boot facts scope. */
export async function prepareWindowsDriveOperation(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const check = createWindowsDriveOperation();
  const entry = check(windowsDriveSessionEntry);
  if (entry === undefined || windowsHelper?.available) return check;
  try {
    await runWindowsNative(() => withWindowsPathKindHelper((helper, identify) => {
      const image = identify?.();
      if (image !== undefined) return prepareWindowsDriveSession(entry, helper, image, signal);
    }));
  } catch {
    // Preparation is speculative. The walk must still obtain each answer under its own verified lock.
  }
  signal?.throwIfAborted();
  return check;
}

function queryWithHelper(drive: string, resourcePath?: string): string | null {
  const budget = TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs;
  const entry = /^[A-Z]:$/u.test(drive) ? windowsDriveSessionEntry() : undefined;
  let identityFailure: unknown;
  let fault: WindowsBootPathFactsFailure["kind"] | undefined;
  // Image verification finishes before the one-shot spawn timeout starts.
  const spawnOneShot = (helper: string, timeout: number = budget) => spawnSync(helper, [drive], {
    windowsHide: true, shell: false, timeout, encoding: "buffer",
  });

  try {
    let oneShot: ReturnType<typeof spawnOneShot> | undefined;
    if (entry !== undefined && !windowsHelper?.available) {
      const warm = runWindowsNative(() => {
        let keepSession = false;
        try {
          return withWindowsPathKindHelper((helper, identify) => {
            let image: string | undefined;
            try {
              image = identify?.();
            } catch (error) {
              identityFailure = error;
            }
            if (image === undefined) {
              // The one-shot query needs only the image already verified and held by this callback.
              return { kind: "one-shot", result: spawnOneShot(helper) } as const;
            }
            const result = readWindowsDriveSession(entry, helper, image, drive, WARM_DRIVE_REQUEST_MS);
            if (result.kind === "facts" || result.kind === "native-refusal") {
              keepSession = true;
              return result;
            }
            if (result.kind !== "not-ready" && result.kind !== "identity-changed" && result.kind !== "retired") {
              fault = result.kind;
            }
            const oneShot = spawnOneShot(helper);
            keepSession = result.kind === "not-ready";
            return { kind: "one-shot", result: oneShot } as const;
          }, resourcePath);
        } finally {
          // Finish the verified one-shot before doing any synchronous retirement work.
          if (!keepSession) retireWindowsDriveSession();
        }
      });
      if (warm.kind === "facts") return decodeMapping(warm.bytes, drive, 0);
      if (warm.kind === "native-refusal") return null;
      oneShot = warm.result;
    }

    const result = oneShot ?? runWindowsNative(() => withWindowsPathKindHelper(helper => {
      const read = windowsHelper?.read(budget);
      return read?.sync([drive], 1024 * 1024) ?? spawnOneShot(helper, read?.remaining());
    }, resourcePath));
    if (result.error) {
      // A launch failure or a timeout is no answer; the spawn error names the install path, so only its code is kept.
      const { code } = result.error as NodeJS.ErrnoException;
      if (isWindowsPathKindHelperTimeout(result.error) || typeof code === "string") {
        throw windowsPathKindHelperUnavailable(`the Windows folder classifier for ${drive} gave no answer (${code ?? "unknown"})`, code);
      }
      throw result.error;
    }
    const mapping = result.status === EXIT_NO_MAPPING ? null : decodeMapping(result.stdout, drive, result.status);
    if (fault !== undefined) recordDiscardedWindowsDriveFault(fault);
    return mapping;
  } catch (error) {
    if (identityFailure !== undefined && error instanceof Error) {
      const cause = error.cause === undefined ? identityFailure : new AggregateError([error.cause, identityFailure]);
      Object.defineProperty(error, "cause", { value: cause, writable: true, configurable: true });
    }
    throw error;
  }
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
  if (mapping === null) return { local: false, root: opaque, absent: true };
  if (/^\\Device\\(?:HarddiskVolume|CdRom|Floppy)\d+$/iu.test(mapping)) return { local: true };
  const [, unc] = /^\\\?\?\\UNC\\(.+)$/isu.exec(mapping) ?? [];
  if (unc !== undefined) return { local: false, root: `\\\\${unc}`, absent: false };
  // `;Z:0000…` and `;LanmanRedirector` are the redirector's own prefixes; the server and share follow them.
  const [, redirected = ""] = /^\\Device\\(?:Mup|LanmanRedirector|WebDavRedirector|RdpDr)\\(.*)$/isu.exec(mapping) ?? [];
  const share = redirected.split("\\").filter(part => part !== "" && !part.startsWith(";"));
  return { local: false, root: share.length >= 2 ? `\\\\${share.join("\\")}` : `\\\\?\\GLOBALROOT${mapping}`, absent: false };
}
