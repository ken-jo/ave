/** The release-gate record (contract fields 8-13) shipped inside a packaged Windows build and read once at boot. It is bound
 * to the measured containment payload of the package it ships in; the installed package directory is the trust boundary. */
import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { admitWindowsReparse, pinWindowsPaths, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { containerTarget } from "../shared/container-platform.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { pinnedLauncherSha256 } from "./mxc-launcher.js";
import type { MxcExtensionReleaseGateEvidence } from "./mxc-extension-readiness.js";
import { measureMxcReleasePayload, type MxcReleasePayload, sameMxcReleasePayload } from "../../scripts/lib/mxc-release-payload.mjs";

export const MXC_RELEASE_GATE_RECORD_SCHEMA = 2;
const MAX_RECORD_BYTES = 1 << 20;
const SHA256 = /^[a-f0-9]{64}$/u;

export interface MxcReleaseGateBuild {
  readonly appVersion: string;
  readonly arch: string;
  readonly launcherSha256: string;
  /** The containment payload measured in this install, as `{ "<path under resources>": sha256 }`. */
  readonly payload: MxcReleasePayload;
}

/** The process facts that decide whether this is a packaged install reading its own resources. */
export interface MxcReleaseGateProcess {
  readonly platform: string;
  readonly arch: string;
  readonly versions?: { readonly electron?: string };
  readonly defaultApp?: boolean;
  readonly resourcesPath?: string;
}

/** Facts about how this process was entered, independent of its packaging facts. */
export interface MxcReleaseGateRuntime {
  readonly env: NodeJS.ProcessEnv;
  /** A test runner loaded this process. */
  readonly testRunner: boolean;
}

export type MxcReleaseGateRecordFailure =
  | "not-packaged" | "ineligible-runtime" | "missing" | "unreadable" | "malformed" | "wrong-schema" | "wrong-arch" | "build-mismatch";

export type MxcReleaseGateRecordResult =
  | { readonly ok: true; readonly evidence: MxcExtensionReleaseGateEvidence }
  | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

const RecordSchema = z.strictObject({
  schema: z.literal(MXC_RELEASE_GATE_RECORD_SCHEMA),
  platform: z.literal("win32"),
  arch: z.string(),
  appVersion: z.string(),
  launcherSha256: z.string(),
  payload: z.record(z.string().min(1), z.string().regex(SHA256)),
  observationsSha256: z.string().regex(SHA256),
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
  if (record.appVersion !== build.appVersion || record.launcherSha256 !== build.launcherSha256
      || !sameMxcReleasePayload(record.payload, build.payload)) return { ok: false, reason: "build-mismatch" };
  return { ok: true, evidence: Object.freeze({ ...record.evidence }) };
}

/** Native facts for one path, every component from the volume root down, read without following any link. */
export type MxcReleaseGatePathPin = (path: string) => WindowsPathFacts | undefined;

/** The object a pinned path names, when no component of it, the resources root and its ancestors included, is a link,
 * junction or other reparse point; otherwise undefined. */
function pinnedRecordIdentity(pin: MxcReleaseGatePathPin, path: string): { dev: bigint; ino: bigint } | undefined {
  const facts = pin(path);
  if (facts?.exists !== true || facts.directory || admitWindowsReparse(facts, "evidence") !== true
      || facts.volumeSerialNumber === null || facts.fileIndex === null) return undefined;
  return { dev: BigInt(facts.volumeSerialNumber), ino: BigInt(facts.fileIndex) };
}

type RecordText = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

/** Reads a regular file only, never through a link, and no more than the size cap. With `pin`, every component of the
 * path must be free of reparse points and the opened file must be the object the pin named. */
export function readMxcReleaseGateRecord(path: string, build: MxcReleaseGateBuild, pin?: MxcReleaseGatePathPin): MxcReleaseGateRecordResult {
  const read = readMxcReleaseGateRecordText(path, pin);
  return read.ok ? parseMxcReleaseGateRecord(read.text, build) : read;
}

function readMxcReleaseGateRecordText(path: string, pin?: MxcReleaseGatePathPin): RecordText {
  let entry: BigIntStats | undefined;
  try { entry = lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return { ok: false, reason: "unreadable" }; }
  if (entry === undefined) return { ok: false, reason: "missing" };
  if (!entry.isFile() || entry.size > MAX_RECORD_BYTES) return { ok: false, reason: "unreadable" };
  let pinned: { dev: bigint; ino: bigint } | undefined;
  if (pin !== undefined) {
    try { pinned = pinnedRecordIdentity(pin, path); } catch { return { ok: false, reason: "unreadable" }; }
    if (pinned === undefined) return { ok: false, reason: "unreadable" };
  }
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size > MAX_RECORD_BYTES
        || (pinned !== undefined && (opened.ino !== pinned.ino || opened.dev !== pinned.dev))) {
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
  return { ok: true, text };
}

function currentRuntime(): MxcReleaseGateRuntime {
  return { env: process.env, testRunner: "__vitest_worker__" in globalThis };
}

/** A test runner, a test or end-to-end environment, or a resources-folder override never reads a record, whatever the
 * packaging facts say. */
export function isMxcReleaseGateIneligibleRuntime(runtime: MxcReleaseGateRuntime): boolean {
  const { env } = runtime;
  return runtime.testRunner || env.VITEST !== undefined || env.NODE_ENV === "test" || env.AVE_E2E !== undefined
    || env.AVE_RESOURCES_DIR !== undefined;
}

export type MxcReleasePayloadMeasure = (resources: string, arch: string) => Promise<MxcReleasePayload>;


/** Only a packaged Windows process reads its own install's resources folder; dev, tests and headless resource overrides get
 * no evidence. Every check can only withhold evidence. */
export async function loadPackagedMxcReleaseGateRecord(
  proc: MxcReleaseGateProcess = process,
  pin: MxcReleaseGatePathPin = (path) => pinWindowsPaths([path])[0],
  runtime: MxcReleaseGateRuntime = currentRuntime(),
  measure: MxcReleasePayloadMeasure = measureMxcReleasePayload,
): Promise<MxcReleaseGateRecordResult> {
  if (isMxcReleaseGateIneligibleRuntime(runtime)) return { ok: false, reason: "ineligible-runtime" };
  const resources = getConfiguredHostResources();
  const target = containerTarget("win32", proc.arch);
  if (proc.platform !== "win32" || !isPackagedElectronProcess(proc) || typeof proc.resourcesPath !== "string" || proc.resourcesPath.length === 0
      || resources?.isPackaged !== true || resources.resourcePath !== proc.resourcesPath || target === undefined) {
    return { ok: false, reason: "not-packaged" };
  }
  const appVersion = getAveAppVersion();
  if (appVersion === "unknown") return { ok: false, reason: "build-mismatch" };
  const read = readMxcReleaseGateRecordText(mxcReleaseGateRecordPath(proc.resourcesPath, proc.arch), pin);
  if (!read.ok) return read;
  let payload: MxcReleasePayload;
  try { payload = await measure(proc.resourcesPath, proc.arch); } catch { return { ok: false, reason: "unreadable" }; }
  return parseMxcReleaseGateRecord(read.text, { appVersion, arch: proc.arch, launcherSha256: pinnedLauncherSha256(target), payload });
}
