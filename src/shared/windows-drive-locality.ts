import { spawnSync } from "node:child_process";
import {
  isWindowsPathKindHelperTimeout, isWindowsPathKindHelperUnavailable,
  windowsPathKindHelperUnavailable, withWindowsPathKindHelper,
} from "../main/windows-path-kind-launcher.js";
import {
  readWindowsDriveSession, recordDiscardedWindowsDriveFault, retireWindowsDriveSession, windowsDriveSessionEntry,
  type WindowsBootPathFactsFailure,
} from "./windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { decodeWindowsNativeReply, runWindowsNative } from "./windows-native-host.js";

// The helper's one answer about a drive: the OS has no mapping for it (native/windows-path-kind/README.md).
const EXIT_NO_MAPPING = 1;

/** The MS-DOS device mapping of a drive (`X:`) as QueryDosDeviceW reads it, or null when the OS has none. */
type DriveQuery = (drive: string, resourcePath?: string) => string | null;

function queryWithHelper(drive: string, resourcePath?: string): string | null {
  const budget = TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs;
  const entry = /^[A-Z]:$/u.test(drive) ? windowsDriveSessionEntry() : undefined;
  const deadline = entry === undefined ? Infinity : performance.now() + budget;
  const timeoutError = () => windowsPathKindHelperUnavailable(
    `the Windows folder classifier for ${drive} gave no answer (ETIMEDOUT)`, "ETIMEDOUT",
  );
  let identityFailure: unknown;
  let fault: WindowsBootPathFactsFailure["kind"] | undefined;
  if (entry !== undefined) {
    const warm = runWindowsNative(() => {
      try {
        return withWindowsPathKindHelper((helper, identify) => {
          let image: string | undefined;
          try {
            image = identify?.();
          } catch (error) {
            identityFailure = error;
          }
          if (image === undefined) {
            retireWindowsDriveSession();
            return undefined;
          }
          // Reserve half the original budget for a fresh one-shot observation.
          return readWindowsDriveSession(entry, helper, image, drive, deadline - budget / 2);
        }, resourcePath);
      } catch (error) {
        retireWindowsDriveSession();
        throw error;
      }
    });
    if (warm?.kind === "facts") return decodeMapping(warm.bytes, drive, 0);
    if (warm?.kind === "native-refusal") return null;
    if (warm && warm.kind !== "identity-changed" && warm.kind !== "retired") fault = warm.kind;
  }
  try {
    const result = runWindowsNative(() => withWindowsPathKindHelper(helper => {
      const remaining = entry === undefined ? budget : Math.floor(deadline - performance.now());
      if (remaining <= 0) throw timeoutError();
      return spawnSync(helper, [drive], {
        windowsHide: true, shell: false, timeout: remaining, encoding: "buffer",
      });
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
    if (entry !== undefined && performance.now() >= deadline) throw timeoutError();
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
