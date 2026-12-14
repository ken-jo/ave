import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
