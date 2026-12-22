import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { win32 as winPath } from "node:path";
import { hostExecutable, getConfiguredHostResources, type HostResources } from "../main/host-resources.js";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import { getMxcDevHolderHost } from "./mxc-holder-host.js";
declare const __AVE_WINDOWS_JOB_SHA256__: string | null;

export function resolveMxcNativeResources(): string {
  const resources = getConfiguredHostResources();
  if (!resources) throw new MxcImagePathUnverifiedError();
  if (resources.isPackaged) return resources.resourcePath;
  return getMxcDevHolderHost()?.resources ?? winPath.join(winPath.dirname(hostExecutable()), "resources");
}

export function assertMxcBootstrapDigest(file: string, expectedSha256: string): void {
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== expectedSha256) {
    throw new MxcImagePathUnverifiedError();
  }
}

export function resolveMxcHolderBootstrap(): { path: string; sha256: string } {
  const sha256 = typeof __AVE_WINDOWS_JOB_SHA256__ === "undefined" ? null : __AVE_WINDOWS_JOB_SHA256__;
  if (!sha256 || !/^(x64|arm64)$/u.test(process.arch)) throw new MxcImagePathUnverifiedError();
  const path = winPath.join(resolveMxcNativeResources(), "windows-job", process.arch, "ave-job.exe");
  try {
    assertMxcBootstrapDigest(path, sha256);
  } catch (cause) { throw new MxcImagePathUnverifiedError({ cause }); }
  return { path, sha256 };
}

/** Why a file at the helper path is not the pinned helper. A closed set: no file content is ever reported. */
type MxcProbeHelperFault = "not an ordinary file" | "digest mismatch" | "changed while read" | "unreadable";
/** Why a granted helper no longer holds. */
export type MxcProbeHelperChange = MxcProbeHelperFault | "missing" | "identity changed";

export type MxcProbeBootstrap =
  | { readonly kind: "absent" }
  | { readonly kind: "unverified"; readonly path: string; readonly reason: MxcProbeHelperFault }
  | { readonly kind: "verified"; readonly path: string; readonly sha256: string; readonly identity: string };

/** The pinned ave-job.exe the start-probe container may read. `check` reports why it is no longer that file with
 * those bytes, or undefined while it is. */
export interface MxcStartProbeHelper {
  readonly path: string;
  readonly check: () => MxcProbeHelperChange | undefined;
}

/** The warnings for a helper that is withheld: they name the path and the reason, never what the file holds. */
export function mxcProbeHelperWarning(path: string, reason: MxcProbeHelperChange,
  stage: "resolve" | "before-spawn" | "after-spawn"): string {
  const when = stage === "resolve" ? "is not the pinned ave-job.exe"
    : `changed ${stage === "before-spawn" ? "before" : "after"} the spawn`;
  return `MXC start-probe helper ${path} ${when} (${reason}); capability SIDs not used`;
}

const ABSENT: MxcProbeBootstrap = Object.freeze({ kind: "absent" });

function ordinaryFileIdentity(path: string): string | undefined {
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) return undefined;
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/** One ordinary file whose bytes match `sha256` and whose identity held across the read. A missing file is absent;
 * anything else there (a link, a directory, other bytes, a change during the read, a failed read) is unverified. */
export function verifyMxcProbeBootstrap(path: string, sha256: string): MxcProbeBootstrap {
  const unverified = (reason: MxcProbeHelperFault): MxcProbeBootstrap => ({ kind: "unverified", path, reason });
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return ABSENT;
    const identity = ordinaryFileIdentity(path);
    if (identity === undefined) return unverified("not an ordinary file");
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256) return unverified("digest mismatch");
    if (ordinaryFileIdentity(path) !== identity) return unverified("changed while read");
    return { kind: "verified", path, sha256, identity };
  } catch {
    return unverified("unreadable");
  }
}

/** The holder bootstrap for the start probe. Unlike resolveMxcHolderBootstrap it never throws: without a verified
 * file the probe reports no capability evidence. */
export function resolveOptionalMxcProbeBootstrap(): MxcProbeBootstrap {
  const sha256 = typeof __AVE_WINDOWS_JOB_SHA256__ === "undefined" ? null : __AVE_WINDOWS_JOB_SHA256__;
  const resources = getConfiguredHostResources();
  if (!sha256 || !/^(x64|arm64)$/u.test(process.arch) || !resources) return ABSENT;
  return verifyMxcProbeBootstrap(mxcProbeHelperPath(resources, process.arch), sha256);
}

/** The ave-job.exe the host already launches jobs with (`resolveWindowsJobLauncher`): the packaged resources, or
 * the checkout's `resources` in a dev run. */
export function mxcProbeHelperPath(resources: HostResources, arch: string): string {
  return winPath.join(resources.resourcePath, "windows-job", arch, "ave-job.exe");
}

/** The single-file read grant for the start probe, withheld when a protected read deny covers either spelling or the
 * check itself fails. */
export function mxcStartProbeHelper(
  bootstrap: MxcProbeBootstrap, covering: (path: string) => string | undefined,
  realpath: (path: string) => string = realpathSync.native,
): MxcStartProbeHelper | undefined {
  if (bootstrap.kind !== "verified") return undefined;
  let canonical: string;
  try {
    canonical = realpath(bootstrap.path);
  } catch {
    return undefined;
  }
  try {
    if (covering(bootstrap.path) !== undefined || covering(canonical) !== undefined) return undefined;
  } catch {
    return undefined;
  }
  const { path, sha256, identity } = bootstrap;
  return {
    path,
    check: () => {
      const current = verifyMxcProbeBootstrap(path, sha256);
      if (current.kind === "absent") return "missing";
      if (current.kind === "unverified") return current.reason;
      return current.identity === identity ? undefined : "identity changed";
    },
  };
}
