import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { win32 as winPath } from "node:path";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import { getMxcReleaseGateBootstrapSha256 } from "./windows-extension-release-gate.js";

export function assertMxcBootstrapDigest(file: string, expectedSha256: string): void {
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== expectedSha256) {
    throw new MxcImagePathUnverifiedError();
  }
}

export function resolveMxcHolderBootstrap(): { path: string; sha256: string } {
  const resources = getConfiguredHostResources();
  const sha256 = getMxcReleaseGateBootstrapSha256();
  if (!resources?.isPackaged || !sha256 || !/^(x64|arm64)$/u.test(process.arch)) throw new MxcImagePathUnverifiedError();
  const path = winPath.join(resources.resourcePath, "windows-job", process.arch, "ave-job.exe");
  try {
    assertMxcBootstrapDigest(path, sha256);
  } catch (cause) { throw new MxcImagePathUnverifiedError({ cause }); }
  return { path, sha256 };
}
