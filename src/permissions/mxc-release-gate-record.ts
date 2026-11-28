/** The release-gate record (contract fields 8-13) shipped inside a packaged Windows build and read once at boot. It is bound
 * to the measured containment payload of the package it ships in; the installed package directory is the trust boundary. */
import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { admitWindowsReparse, readWindowsDacls, type WindowsDaclFacts } from "../shared/windows-path-facts.js";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { getLaunchIdentity, type LaunchIdentity } from "../main/launch-identity.js";
import { containerTarget } from "../shared/container-platform.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { pinnedLauncherSha256 } from "./mxc-launcher.js";
import type { MxcExtensionReleaseGateEvidence } from "./mxc-extension-readiness.js";
import { measureMxcReleasePayload, type MxcReleasePayload } from "../../scripts/lib/mxc-release-payload.mjs";
import {
  MXC_RELEASE_GATE_RECORD_MAX_BYTES as MAX_RECORD_BYTES,
  parseMxcReleaseGateRecord as parseRecordFormat,
} from "../../scripts/lib/mxc-release-gate-record-format.mjs";

export { MXC_RELEASE_GATE_RECORD_SCHEMA } from "../../scripts/lib/mxc-release-gate-record-format.mjs";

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
  /** The launch identity the entry captured before the packaged scrub; none means the entry never ran. */
  readonly identity: LaunchIdentity | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** A test runner loaded this process. */
  readonly testRunner: boolean;
}

export type MxcReleaseGateRecordFailure =
  | "not-packaged" | "ineligible-runtime" | "missing" | "unreadable" | "malformed" | "wrong-schema" | "wrong-arch" | "build-mismatch";

export type MxcReleaseGateRecordResult =
  | { readonly ok: true; readonly evidence: MxcExtensionReleaseGateEvidence }
  | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

/** `<resources>/mxc-release-gate/<arch>.json`, joined with the given path rules (the host's by default). */
export function mxcReleaseGateRecordPath(resourcePath: string, arch: string, pathJoin: (...parts: string[]) => string = join): string {
  return pathJoin(resourcePath, "mxc-release-gate", `${arch}.json`);
}

export function parseMxcReleaseGateRecord(text: string, build: MxcReleaseGateBuild): MxcReleaseGateRecordResult {
  return parseRecordFormat(text, build);
}

/** Native facts for the record: every component from the volume root down, each opened relative to its parent without
 * following a link, on a local volume only, with the record's bytes read on that same held handle. */
export type MxcReleaseGateRecordRead = (path: string) => WindowsDaclFacts | undefined;

const readRecordNatively: MxcReleaseGateRecordRead = (path) => readWindowsDacls([path], { parent: true, content: true, access: true })[0];

// On a Windows host UNC, device-namespace and relative forms never reach the native read; it refuses a drive letter
// mapped to anything but a local volume before it opens the root.
const DRIVE_PATH = /^[A-Za-z]:\\/u;
const isRecordPathForm = (path: string): boolean => process.platform === "win32" ? DRIVE_PATH.test(path) : isAbsolute(path);

type RecordText = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

const UNREADABLE = { ok: false, reason: "unreadable" } as const;

/** Reads a regular file only, never through a link, and no more than the size cap. With `read`, the bytes come from the
 * native read's held handle, and every component of the path must be free of reparse points. */
export function readMxcReleaseGateRecord(path: string, build: MxcReleaseGateBuild, read?: MxcReleaseGateRecordRead): MxcReleaseGateRecordResult {
  const text = read === undefined ? readRecordFile(path) : readPinnedRecord(path, read);
  return text.ok ? parseMxcReleaseGateRecord(text.text, build) : text;
}

function readPinnedRecord(path: string, read: MxcReleaseGateRecordRead): RecordText {
  if (!isRecordPathForm(path)) return UNREADABLE;
  let facts: WindowsDaclFacts | undefined;
  try { facts = read(path); } catch { return UNREADABLE; }
  if (facts === undefined || admitWindowsReparse(facts, "evidence") !== true) return UNREADABLE;
  if (facts.exists !== true) return { ok: false, reason: "missing" };
  const hex = facts.contentHex;
  if (facts.directory || typeof hex !== "string" || hex.length > 2 * MAX_RECORD_BYTES) return UNREADABLE;
  return { ok: true, text: Buffer.from(hex, "hex").toString("utf8") };
}

function readRecordFile(path: string): RecordText {
  let entry: BigIntStats | undefined;
  try { entry = lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { return UNREADABLE; }
  if (entry === undefined) return { ok: false, reason: "missing" };
  if (!entry.isFile() || entry.size > MAX_RECORD_BYTES) return UNREADABLE;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size > MAX_RECORD_BYTES) return UNREADABLE;
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_RECORD_BYTES) return UNREADABLE;
    return { ok: true, text: buffer.subarray(0, length).toString("utf8") };
  } catch {
    return UNREADABLE;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function currentMxcReleaseGateRuntime(testRunner = "__vitest_worker__" in globalThis): MxcReleaseGateRuntime {
  return { identity: getLaunchIdentity(), env: process.env, testRunner };
}

/** A test runner, a harness launch, a resources-folder override, or a process whose entry captured no launch identity
 * never reads a record, whatever the packaging facts say. Harness markers come from the entry's capture, so the scrub
 * cannot hide them and a stale ambient marker the entry did not trust cannot suppress production. */
export function isMxcReleaseGateIneligibleRuntime(runtime: MxcReleaseGateRuntime): boolean {
  const { identity } = runtime;
  return runtime.testRunner || identity === undefined || identity.harness || identity.resourcesOverride
    || runtime.env.AVE_RESOURCES_DIR !== undefined;
}

export type MxcReleasePayloadMeasure = (resources: string, arch: string) => Promise<MxcReleasePayload>;


/** Only a packaged Windows process reads its own install's resources folder; dev, tests and headless resource overrides get
 * no evidence. Every check can only withhold evidence. */
export async function loadPackagedMxcReleaseGateRecord(
  proc: MxcReleaseGateProcess = process,
  read: MxcReleaseGateRecordRead = readRecordNatively,
  runtime: MxcReleaseGateRuntime = currentMxcReleaseGateRuntime(),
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
  const record = readPinnedRecord(mxcReleaseGateRecordPath(proc.resourcesPath, proc.arch), read);
  if (!record.ok) return record;
  let payload: MxcReleasePayload;
  try { payload = await measure(proc.resourcesPath, proc.arch); } catch { return { ok: false, reason: "unreadable" }; }
  return parseMxcReleaseGateRecord(record.text, { appVersion, arch: proc.arch, launcherSha256: pinnedLauncherSha256(target), payload });
}
