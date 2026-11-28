/** The release-gate record (contract fields 8-13) shipped inside a packaged Windows build and read once at boot. */
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { containerTarget } from "../shared/container-platform.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { pinnedLauncherSha256 } from "./mxc-launcher.js";
import type { MxcExtensionReleaseGateEvidence } from "./mxc-extension-readiness.js";

export const MXC_RELEASE_GATE_RECORD_SCHEMA = 1;
const MAX_RECORD_BYTES = 4096;

export interface MxcReleaseGateBuild {
  readonly appVersion: string;
  readonly arch: string;
  readonly launcherSha256: string;
}

/** The process facts that decide whether this is a packaged install reading its own resources. */
export interface MxcReleaseGateProcess {
  readonly platform: string;
  readonly arch: string;
  readonly versions?: { readonly electron?: string };
  readonly defaultApp?: boolean;
  readonly resourcesPath?: string;
}

export type MxcReleaseGateRecordFailure =
  | "not-packaged" | "missing" | "unreadable" | "malformed" | "wrong-schema" | "wrong-arch" | "build-mismatch";

export type MxcReleaseGateRecordResult =
  | { readonly ok: true; readonly evidence: MxcExtensionReleaseGateEvidence }
  | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

const RecordSchema = z.strictObject({
  schema: z.literal(MXC_RELEASE_GATE_RECORD_SCHEMA),
  platform: z.literal("win32"),
  arch: z.string(),
  appVersion: z.string(),
  launcherSha256: z.string(),
  evidence: z.strictObject({
    ownProxySucceeded: z.boolean(),
    otherListenerRefused: z.boolean(),
    directEgressRefused: z.boolean(),
    forgedLabelsAttributed: z.boolean(),
    noWorkerPort: z.boolean(),
    reparseSubstitutionRefused: z.boolean(),
  }),
});

/** `<resources>/mxc-release-gate/<arch>.json`, joined with the given path rules (the host's by default). */
export function mxcReleaseGateRecordPath(resourcePath: string, arch: string, pathJoin: (...parts: string[]) => string = join): string {
  return pathJoin(resourcePath, "mxc-release-gate", `${arch}.json`);
}

export function parseMxcReleaseGateRecord(text: string, build: MxcReleaseGateBuild): MxcReleaseGateRecordResult {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { ok: false, reason: "malformed" }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  if ((value as { schema?: unknown }).schema !== MXC_RELEASE_GATE_RECORD_SCHEMA) return { ok: false, reason: "wrong-schema" };
  const parsed = RecordSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const record = parsed.data;
  if (record.arch !== build.arch) return { ok: false, reason: "wrong-arch" };
  if (record.appVersion !== build.appVersion || record.launcherSha256 !== build.launcherSha256) return { ok: false, reason: "build-mismatch" };
  return { ok: true, evidence: Object.freeze({ ...record.evidence }) };
}

/** Reads a regular file only, never through a link, and no more than the size cap. */
export function readMxcReleaseGateRecord(path: string, build: MxcReleaseGateBuild): MxcReleaseGateRecordResult {
  let entry: ReturnType<typeof lstatSync>;
  try { entry = lstatSync(path, { throwIfNoEntry: false }); } catch { return { ok: false, reason: "unreadable" }; }
  if (entry === undefined) return { ok: false, reason: "missing" };
  if (!entry.isFile() || entry.size > MAX_RECORD_BYTES) return { ok: false, reason: "unreadable" };
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size > MAX_RECORD_BYTES) {
      return { ok: false, reason: "unreadable" };
    }
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_RECORD_BYTES) return { ok: false, reason: "unreadable" };
    text = buffer.subarray(0, length).toString("utf8");
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseMxcReleaseGateRecord(text, build);
}

/** Only a packaged Windows process reads its own install's resources folder; dev, tests and headless resource overrides get
 * no evidence. Every check can only withhold evidence. */
export function loadPackagedMxcReleaseGateRecord(proc: MxcReleaseGateProcess = process): MxcReleaseGateRecordResult {
  const resources = getConfiguredHostResources();
  const target = containerTarget("win32", proc.arch);
  if (proc.platform !== "win32" || !isPackagedElectronProcess(proc) || typeof proc.resourcesPath !== "string" || proc.resourcesPath.length === 0
      || resources?.isPackaged !== true || resources.resourcePath !== proc.resourcesPath || target === undefined) {
    return { ok: false, reason: "not-packaged" };
  }
  const appVersion = getAveAppVersion();
  if (appVersion === "unknown") return { ok: false, reason: "build-mismatch" };
  return readMxcReleaseGateRecord(mxcReleaseGateRecordPath(proc.resourcesPath, proc.arch),
    { appVersion, arch: proc.arch, launcherSha256: pinnedLauncherSha256(target) });
}
