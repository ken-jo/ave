/** The release-gate record (contract fields 8-13) shipped inside a packaged Windows build and read once at boot. It is bound
 * to the measured containment payload of the package it ships in; the installed package directory is the trust boundary. */
import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import {
  admitWindowsReparse, readWindowsDacls, type WindowsDacl, type WindowsDaclFacts, type WindowsPathFacts,
} from "../shared/windows-path-facts.js";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { getLaunchIdentity, type LaunchIdentity } from "../main/launch-identity.js";
import { containerTarget } from "../shared/container-platform.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { pinnedLauncherSha256 } from "./mxc-launcher.js";
import type { MxcExtensionReleaseGateEvidence } from "./mxc-extension-readiness.js";
import {
  measureMxcReleasePayloadIdentity, type MxcReleasePayload, type MxcReleasePayloadIdentity,
} from "../../scripts/lib/mxc-release-payload.mjs";
import {
  MXC_RELEASE_GATE_RECORD_MAX_BYTES as MAX_RECORD_BYTES,
  parseMxcReleaseGateRecord as parseRecordFormat,
} from "../../scripts/lib/mxc-release-gate-record-format.mjs";

export { MXC_RELEASE_GATE_RECORD_SCHEMA } from "../../scripts/lib/mxc-release-gate-record-format.mjs";

export interface MxcReleaseGateBuild {
  readonly appVersion: string;
  readonly arch: string;
  readonly launcherSha256: string;
  /** The full containment payload manifest, `{ "<path under resources>": sha256 }`, compared only when measured. */
  readonly payload?: MxcReleasePayload;
  /** Each payload file size and the `app.asar` header digest, measured in this install. */
  readonly payloadIdentity: MxcReleasePayloadIdentity;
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
  | "not-packaged" | "ineligible-runtime" | "missing" | "unreadable" | "foreign-writer" | "malformed" | "wrong-schema" | "wrong-arch"
  | "build-mismatch";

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

/** Native facts for a path: every component from the volume root down, each opened relative to its parent without
 * following a link, on a local volume only, with the descriptors of the path and its parent; for the record (not a
 * folder), its bytes read on that same held handle. */
export type MxcReleaseGateRecordRead = (path: string, folder?: boolean) => WindowsDaclFacts | undefined;

const readRecordNatively: MxcReleaseGateRecordRead = (path, folder = false) =>
  readWindowsDacls([path], { parent: true, content: !folder, access: true })[0];

// The per-machine install's own writers: SYSTEM, Administrators and TrustedInstaller. A standard user, the installing
// user included, cannot write the payload under Program Files, so the record may not be weaker.
const TRUSTED_WRITERS: ReadonlySet<string> = new Set([
  "S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
]);
// Write and write-equivalent rights, generic forms included: write data or add file, append or add subdirectory, write
// extended attributes, write attributes, delete, WRITE_DAC, WRITE_OWNER, and on a folder delete-child.
const RECORD_WRITE_RIGHTS = 0x500d0116;
const FOLDER_WRITE_RIGHTS = 0x500d0156;

/** True unless it is owned by SYSTEM, Administrators or TrustedInstaller and only they hold write or write-equivalent
 * rights on it, through an explicit or an inherited entry. An unrestricted DACL or an entry type this cannot read counts
 * as another writer. Deny entries grant nothing; an inherit-only entry (CREATOR OWNER's included) grants nothing here and
 * is judged on each checked child it reached. LEAD decision 2026-11-28, pending owner correction. */
export function mxcReleaseGateWritableByOthers(dacl: WindowsDacl | null | undefined, folder: boolean): boolean {
  if (dacl === null || dacl === undefined || dacl.nullDacl) return true;
  const rights = folder ? FOLDER_WRITE_RIGHTS : RECORD_WRITE_RIGHTS;
  const trusted = (sid: string | null): boolean => sid !== null && TRUSTED_WRITERS.has(sid);
  if (!trusted(dacl.owner)) return true;
  return dacl.aces.some(ace => {
    if (ace.type === 1 || ace.type === 6) return false;
    if (ace.type !== 0 && ace.type !== 5) return true;
    return (ace.flags & 0x08) === 0 && (ace.mask & rights) !== 0 && !trusted(ace.sid);
  });
}

type PathComponent = WindowsPathFacts["ancestors"][number];

const sameObject = (left: PathComponent | undefined, right: PathComponent | undefined): boolean =>
  left?.exists === true && right?.exists === true && left.volumeSerial === right.volumeSerial && left.fileId === right.fileId;

/** The resources folder and the install root above it, read again for their descriptors, must be the record's own
 * ancestors and writable by no other principal. */
function installWritableByOthers(resourcesPath: string, record: WindowsDaclFacts, read: MxcReleaseGateRecordRead): boolean {
  let folder: WindowsDaclFacts | undefined;
  try { folder = read(resourcesPath, true); } catch { return true; }
  return folder === undefined || admitWindowsReparse(folder, "evidence") !== true || folder.directory !== true
    || folder.currentUserSid !== record.currentUserSid
    || !sameObject(folder, record.ancestors.at(-2)) || !sameObject(folder.ancestors.at(-1), record.ancestors.at(-3))
    || mxcReleaseGateWritableByOthers(folder.dacl, true) || mxcReleaseGateWritableByOthers(folder.parent, true);
}

// On a Windows host UNC, device-namespace and relative forms never reach the native read; it refuses a drive letter
// mapped to anything but a local volume before it opens the root.
const DRIVE_PATH = /^[A-Za-z]:\\/u;
const isRecordPathForm = (path: string): boolean => process.platform === "win32" ? DRIVE_PATH.test(path) : isAbsolute(path);

type RecordText = { readonly ok: true; readonly text: string; readonly facts?: WindowsDaclFacts }
  | { readonly ok: false; readonly reason: MxcReleaseGateRecordFailure };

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
  if (mxcReleaseGateWritableByOthers(facts.dacl, false) || mxcReleaseGateWritableByOthers(facts.parent, true)) return { ok: false, reason: "foreign-writer" };
  return { ok: true, text: Buffer.from(hex, "hex").toString("utf8"), facts };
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

export type MxcReleasePayloadMeasure = (resources: string, arch: string) => Promise<MxcReleasePayloadIdentity>;


/** Only a packaged Windows process reads its own install's resources folder; dev, tests and headless resource overrides get
 * no evidence. Every check can only withhold evidence. */
export async function loadPackagedMxcReleaseGateRecord(
  proc: MxcReleaseGateProcess = process,
  read: MxcReleaseGateRecordRead = readRecordNatively,
  runtime: MxcReleaseGateRuntime = currentMxcReleaseGateRuntime(),
  measure: MxcReleasePayloadMeasure = measureMxcReleasePayloadIdentity,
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
  if (record.facts === undefined || installWritableByOthers(proc.resourcesPath, record.facts, read)) return { ok: false, reason: "foreign-writer" };
  // A cheap identity under the install-directory trust model; the full manifest was compared after packaging.
  let payloadIdentity: MxcReleasePayloadIdentity;
  try { payloadIdentity = await measure(proc.resourcesPath, proc.arch); } catch { return { ok: false, reason: "unreadable" }; }
  return parseMxcReleaseGateRecord(record.text, { appVersion, arch: proc.arch, launcherSha256: pinnedLauncherSha256(target), payloadIdentity });
}
