import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { win32 as winPath } from "node:path";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
declare const __AVE_WINDOWS_JOB_SHA256__: string | null;

export function resolveMxcNativeResources(): string {
  const resources = getConfiguredHostResources();
  if (!resources) throw new MxcImagePathUnverifiedError();
  return resources.isPackaged ? resources.resourcePath : winPath.join(winPath.dirname(process.execPath), "resources");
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

export type MxcProbeBootstrap =
  | { readonly kind: "absent" }
  | { readonly kind: "unverified"; readonly path: string }
  | { readonly kind: "verified"; readonly path: string; readonly sha256: string; readonly identity: string };

/** The pinned ave-job.exe the start-probe container may read, and whether it is still that file with those bytes. */
export interface MxcStartProbeHelper {
  readonly path: string;
  readonly intact: () => boolean;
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
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return ABSENT;
    const identity = ordinaryFileIdentity(path);
    if (identity === undefined || createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256
      || ordinaryFileIdentity(path) !== identity) return { kind: "unverified", path };
    return { kind: "verified", path, sha256, identity };
  } catch {
    return { kind: "unverified", path };
  }
}

/** The holder bootstrap for the start probe. Unlike resolveMxcHolderBootstrap it never throws: without a verified
 * file the probe reports no capability evidence. */
export function resolveOptionalMxcProbeBootstrap(): MxcProbeBootstrap {
  const sha256 = typeof __AVE_WINDOWS_JOB_SHA256__ === "undefined" ? null : __AVE_WINDOWS_JOB_SHA256__;
  if (!sha256 || !/^(x64|arm64)$/u.test(process.arch) || !getConfiguredHostResources()) return ABSENT;
  return verifyMxcProbeBootstrap(winPath.join(resolveMxcNativeResources(), "windows-job", process.arch, "ave-job.exe"), sha256);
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
    intact: () => {
      const current = verifyMxcProbeBootstrap(path, sha256);
      return current.kind === "verified" && current.identity === identity;
    },
  };
}
