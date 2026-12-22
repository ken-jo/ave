import { bindWindowsRootRequest, recordWindowsRootReply, conflictsWithWindowsHomeProof, invalidateWindowsHomeProof, windowsHomeProofSeal, type WindowsHomeObservation } from "./windows-home-proof.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { toUSVString } from "node:util";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { isWindowsPathKindHelperTimeout, windowsPathKindHelperUnavailable, withWindowsPathKindHelper, withWindowsPathKindHelperAsync } from "../main/windows-path-kind-launcher.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLineLength } from "./windows-command-line.js";
import { INVALID_WINDOWS_PATH_FACTS_RESPONSE, readWindowsBootDaclBytes, readWindowsBootPathFacts, readWindowsDesktopPathFacts, retireWindowsDesktopPathFacts, windowsDesktopPathFactsHome } from "./windows-boot-path-facts.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply, runWindowsNative, windowsHelper } from "./windows-native-host.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";

/** Match native ledger output to requests; this spelling key is never object identity. */
export function windowsPathKey(path: string): string {
  const ordinary = path.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return win32.normalize(ordinary).replace(/[\\/]+$/, "").toLowerCase();
}

interface WindowsPathComponentFacts {
  readonly exists: boolean | null;
  readonly canonical: string | null;
  readonly volumeSerial: string | null;
  readonly fileId: string | null;
  /** The 32-bit volume serial exposed as Node's bigint dev. */
  readonly volumeSerialNumber: string | null;
  /** The legacy 64-bit file index exposed as Node's bigint ino. */
  readonly fileIndex: string | null;
  /** Filesystem reported by the retained native handle; absent in older helper output. */
  readonly fileSystemName?: string | null;
  /** FILE_BASIC_INFO.ChangeTime from the pinned handle; changes on content, metadata or ACL change. */
  readonly changeTime: string | null;
  readonly attributes: number;
  readonly reparseTag: number;
  readonly directory: boolean;
  /** Substitute name read from the retained link handle; null for other objects. */
  readonly reparseTarget: string | null;
}

export interface WindowsPathFacts extends WindowsPathComponentFacts {
  readonly ancestors: readonly WindowsPathComponentFacts[];
}

/** Native object identity is independent of path spelling, aliases and directory case mode. */
export function windowsObjectKey(facts: Pick<WindowsPathFacts, "volumeSerial" | "fileId">): string {
  if (facts.volumeSerial === null || facts.fileId === null) throw new Error("Windows object identity is missing");
  return `${facts.volumeSerial}:${facts.fileId}`;
}

interface WindowsAce {
  readonly type: number;
  readonly flags: number;
  readonly mask: number;
  readonly sid: string | null;
  readonly account?: string;
}

export interface WindowsDacl {
  readonly identity: { readonly volumeSerial: string; readonly fileId: string };
  readonly owner: string;
  readonly group?: string;
  readonly protected: boolean;
  readonly nullDacl: boolean;
  readonly aces: readonly WindowsAce[];
  readonly sacl?: {
    readonly integrityLabel: WindowsIntegrityLabel | null;
    readonly dynamicAccessControl: boolean;
  };
}

export interface WindowsDaclFacts extends WindowsPathFacts {
  readonly currentUserSid: string;
  readonly elevated: boolean;
  readonly dacl: WindowsDacl | null;
  readonly parent?: WindowsDacl | null;
  readonly contentHex?: string | null;
}

const SID_PATTERN = /^S-1-[0-9-]+$/;
const HEX_64_PATTERN = /^0x[0-9a-f]{16}$/;
const HEX_128_PATTERN = /^0x[0-9a-f]{32}$/;
// These bounds match the helper's --dacl --parent --stdin input and output buffers.
const MAX_DACL_FRAME_BYTES = 1024 * 1024;
const MAX_DACL_FRAME_PATHS = 2048;
const MAX_DACL_PATH_UNITS = 32767;
const MAX_PATH_FACTS_OUTPUT_BYTES = 8 * 1024 * 1024;

function isUint(value: unknown, maximum = 0xffffffff): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum;
}

function isComponent(value: unknown): value is WindowsPathComponentFacts {
  if (value === null || typeof value !== "object") return false;
  const row = value as WindowsPathComponentFacts;
  if (row.fileSystemName !== undefined && row.fileSystemName !== null
    && (typeof row.fileSystemName !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(row.fileSystemName))) return false;
  if (row.reparseTarget !== null && (typeof row.reparseTarget !== "string" || !row.reparseTarget || row.reparseTarget.includes("\0"))) return false;
  if (![true, false, null].includes(row.exists) || !isUint(row.attributes) || !isUint(row.reparseTag) || typeof row.directory !== "boolean") return false;
  if (row.exists === true ? typeof row.changeTime !== "string" || !HEX_64_PATTERN.test(row.changeTime) : row.changeTime !== null) {
    throw new Error("Invalid Windows path pin changeTime");
  }
  if (row.exists !== true) return [row.canonical, row.volumeSerial, row.fileId, row.volumeSerialNumber, row.fileIndex].every(field => field === null)
    && row.attributes === 0 && row.reparseTag === 0 && !row.directory;
  return typeof row.canonical === "string" && row.canonical.length > 0
    && typeof row.volumeSerial === "string" && HEX_64_PATTERN.test(row.volumeSerial)
    && typeof row.fileId === "string" && HEX_128_PATTERN.test(row.fileId)
    && typeof row.volumeSerialNumber === "string" && HEX_64_PATTERN.test(row.volumeSerialNumber)
    && BigInt(row.volumeSerialNumber) <= 0xffffffffn
    && typeof row.fileIndex === "string" && HEX_64_PATTERN.test(row.fileIndex);
}

function isDescriptor(value: unknown): value is WindowsDacl {
  if (value === null || typeof value !== "object") return false;
  const row = value as WindowsDacl;
  return typeof row.owner === "string" && SID_PATTERN.test(row.owner) && (row.group === undefined || (typeof row.group === "string" && SID_PATTERN.test(row.group)))
    && typeof row.protected === "boolean" && typeof row.nullDacl === "boolean"
    && row.identity !== null && typeof row.identity === "object"
    && typeof row.identity.volumeSerial === "string" && HEX_64_PATTERN.test(row.identity.volumeSerial)
    && typeof row.identity.fileId === "string" && HEX_128_PATTERN.test(row.identity.fileId)
    && Array.isArray(row.aces) && (!row.nullDacl || row.aces.length === 0)
    && row.aces.every(ace => ace !== null && typeof ace === "object" && isUint(ace.type, 255) && isUint(ace.flags, 255)
      && isUint(ace.mask) && (ace.sid === null || (typeof ace.sid === "string" && SID_PATTERN.test(ace.sid)))
      && (ace.account === undefined || typeof ace.account === "string"));
}

const CONTENT_TOO_LARGE_EXIT_CODE = 5;
const PATH_READ_FAILURE_EXIT_CODE = 4;

/** A refusal the requested paths caused: an open/read failure, an oversized reply, or an overlong command line. */
export function isWindowsPathFactsPathFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return (status === PATH_READ_FAILURE_EXIT_CODE && !("syscall" in error)) || code === "ENOBUFS" || code === "E2BIG";
}

function encodeParentDaclFrame(paths: readonly string[]): Buffer {
  if (paths.length > MAX_DACL_FRAME_PATHS) throw new Error("Windows DACL request exceeds the size limit");
  const entries: { path: string; length: number }[] = [];
  let size = 4; // Operand count, followed by length-prefixed UTF-8 operands.
  for (const path of paths) {
    const remaining = MAX_DACL_FRAME_BYTES - size - 4;
    if (path.length > remaining || path.length > MAX_DACL_PATH_UNITS) throw new Error("Windows DACL request exceeds the size limit");
    if (!isAbsolute(path)) throw new Error("Windows path facts require absolute paths");
    if (path.includes("\0") || toUSVString(path) !== path) throw new Error("Windows DACL request has an invalid path");
    const length = Buffer.byteLength(path);
    if (length > remaining) throw new Error("Windows DACL request exceeds the size limit");
    entries.push({ path, length });
    size += length + 4;
  }
  const input = Buffer.alloc(size + 4);
  input.writeUInt32LE(size, 0);
  input.writeUInt32LE(paths.length, 4);
  let offset = 8;
  for (const { path, length } of entries) {
    input.writeUInt32LE(length, offset);
    input.write(path, offset + 4, length, "utf8");
    offset += length + 4;
  }
  return input;
}

// A non-zero exit's message and stderr name the helper's install path and the requested paths.
function helperExitFailure(error: unknown): (Error & { status: number | null }) | undefined {
  if (typeof error !== "object" || error === null || !("status" in error) || "syscall" in error) return undefined;
  const status = typeof error.status === "number" && Number.isSafeInteger(error.status) ? error.status : null;
  return Object.assign(new Error(status === null ? "Windows path facts helper failed" : `Windows path facts helper failed (exit ${status})`), { status });
}

// An output overrun (ENOBUFS) is a reply, not a failed start.
function helperLaunchFailureCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("syscall" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^E[A-Z0-9]{1,31}$/u.test(code) && code !== "ENOBUFS" ? code : undefined;
}

function windowsPathBatches(helper: string, prefix: readonly string[], paths: readonly string[]): string[][] {
  const fixed = windowsCommandLineLength(helper, prefix);
  const batches: string[][] = [];
  let batch: string[] = [];
  let units = fixed;
  for (const path of paths) {
    const cost = windowsCommandLineLength(path, []);
    if (batch.length && units + cost > WINDOWS_COMMAND_LINE_LIMIT) {
      batches.push(batch);
      batch = [];
      units = fixed;
    }
    batch.push(path);
    units += cost;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function requestNative<T>(helper: string, mode: "--pin" | "--dacl", flags: readonly string[], paths: readonly string[],
  decode: (output: string) => T, input?: Buffer, identify?: () => string, onSpawnTiming?: (step: string, durationMs: number) => void, root?: WindowsHomeObservation): T {
  const args = [mode, ...flags, ...(input === undefined ? paths : ["--stdin"])];
  if (windowsCommandLineLength(helper, args) > WINDOWS_COMMAND_LINE_LIMIT) {
    throw Object.assign(new Error("Windows path facts command line exceeds the process limit"), { code: "E2BIG" });
  }
  const conditional = root?.args();
  const sessionArgs = conditional && windowsCommandLineLength(helper, conditional) <= WINDOWS_COMMAND_LINE_LIMIT ? conditional : args;
  const decodeReply = (output: Uint8Array) => decode(decodeWindowsNativeReply(output));
  const oneShot = (deadline?: number): T => {
    const timeout = deadline === undefined ? TOOL_TIMEOUT_POLICY.windowsAclRequestMs : Math.floor(deadline - performance.now());
    if (timeout <= 0) throw Object.assign(new Error("Windows path facts request timed out before launch"), { code: "ETIMEDOUT" });
    const daemon = windowsHelper;
    const read = daemon?.read(timeout);
    const bound = daemon ? bindWindowsRootRequest(daemon, sessionArgs) : args;
    const native = read?.sync(bound, MAX_PATH_FACTS_OUTPUT_BYTES, input);
    if (native) {
      if (native.status !== 0) throw Object.assign(new Error("Windows path facts helper failed"), { status: native.status });
      if (daemon) recordWindowsRootReply(daemon, bound, native.stdout);
      return decodeReply(native.stdout);
    }
    const started = onSpawnTiming ? performance.now() : undefined;
    let reply: Buffer;
    try {
      reply = execFileSync(helper, args, { windowsHide: true, timeout: read?.remaining() ?? timeout, maxBuffer: MAX_PATH_FACTS_OUTPUT_BYTES, input });
    } finally {
      if (started !== undefined) onSpawnTiming?.("spawn-path-kind", performance.now() - started);
    }
    if (root && reply[0] === "=".charCodeAt(0)) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
    return decodeReply(reply);
  };
  const boot = input === undefined ? readWindowsBootPathFacts(helper, sessionArgs, MAX_PATH_FACTS_OUTPUT_BYTES, decodeReply, oneShot, identify, onSpawnTiming) : undefined;
  const seal = boot === undefined && input === undefined ? windowsDesktopPathFactsHome() : undefined;
  const home = seal && windowsPathKey(seal.home);
  if (home && (flags.length === 0 || (flags.length === 1 && flags[0] === "--access"))) {
    const keys = paths.map(windowsPathKey);
    if (keys.every(key => key === home || key.startsWith(`${home}\\`))) {
      const desktop = readWindowsDesktopPathFacts(helper, sessionArgs, MAX_PATH_FACTS_OUTPUT_BYTES, decodeReply, identify);
      if (desktop !== undefined && desktop !== null) return desktop;
    }
  }
  return boot ?? oneShot();
}

function withPathFactsHelper<T>(flags: readonly string[], launch: (helper: string, identify?: () => string) => T): T {
  try {
    return runWindowsNative(() => withWindowsPathKindHelper(launch));
  } catch (error) {
    throwPathFactsFailure(error, flags);
  }
}

function throwPathFactsFailure(error: unknown, flags: readonly string[]): never {
  // Spawn and timeout errors name the helper's install path; only their code is kept.
  if (isWindowsPathKindHelperTimeout(error)) {
    throw windowsPathKindHelperUnavailable(`Windows path facts helper did not answer within ${TOOL_TIMEOUT_POLICY.windowsAclRequestMs} ms`, "ETIMEDOUT");
  }
  const launchCode = helperLaunchFailureCode(error);
  if (launchCode !== undefined) throw windowsPathKindHelperUnavailable(`Windows path facts helper could not start (${launchCode})`, launchCode);
  const failure = helperExitFailure(error);
  if (flags.includes("--content") && failure?.status === CONTENT_TOO_LARGE_EXIT_CODE) {
    const oversized: NodeJS.ErrnoException = new Error("Windows file content exceeds the native read limit", { cause: failure });
    oversized.code = "EFBIG";
    throw oversized;
  }
  throw failure ?? error;
}

function request(paths: readonly string[], mode: "--pin" | "--dacl", flags: readonly string[] = [], batch = false,
  onSpawnTiming?: (step: string, durationMs: number) => void, root?: WindowsHomeObservation): WindowsPathFacts[] {
  if (paths.length === 0) return [];
  const framed = mode === "--dacl" && flags.includes("--parent") && !flags.includes("--content");
  if (!framed && paths.some(path => !isAbsolute(path))) throw new Error("Windows path facts require absolute paths");
  const input = framed ? encodeParentDaclFrame(paths) : undefined;
  const home = windowsDesktopPathFactsHome()?.home ?? windowsHomeProofSeal()?.home;
  try {
    return withPathFactsHelper(flags, (helper, identify) => {
      const batches = batch && !framed ? windowsPathBatches(helper, [mode, ...flags], paths) : [paths];
      return batches.flatMap(operands => {
        const rows = requestNative(helper, mode, flags, operands,
          output => {
            const unchanged = root?.unchanged(output);
            return unchanged ? [unchanged] : decodeWindowsPathFacts(output, operands.length, mode, flags, framed ? operands : undefined);
          }, input, identify, onSpawnTiming, root);
        const seal = windowsDesktopPathFactsHome() ?? windowsHomeProofSeal();
        if (seal) observeDesktopHome(seal, operands, rows);
        return rows;
      });
    });
  } catch (error) {
    if (home) {
      const prefix = `${windowsPathKey(home)}\\`;
      if (paths.some(path => windowsPathKey(path) === windowsPathKey(home) || windowsPathKey(path).startsWith(prefix))) {
        invalidateWindowsHomeProof();
        retireWindowsDesktopPathFacts();
      }
    }
    throw error;
  }
}

function observeDesktopHome(seal: { home: string; rootIdentity: string }, paths: readonly string[], rows: readonly WindowsPathFacts[]): void {
  const home = windowsPathKey(seal.home);
  const matchesIdentity = (fact: WindowsPathComponentFacts) => `${fact.volumeSerial}:${fact.fileId}` === seal.rootIdentity;
  for (const [index, path] of paths.entries()) {
    const row = rows[index];
    if (!row) continue;
    const key = windowsPathKey(path);
    if (key === home) {
      if (!matchesIdentity(row) || !row.directory || !admitWindowsReparse(row)
        || ("dacl" in row && ((row as WindowsDaclFacts).dacl?.protected !== true || conflictsWithWindowsHomeProof(row as WindowsDaclFacts)))) {
        invalidateWindowsHomeProof();
        retireWindowsDesktopPathFacts();
        return;
      }
    }
    const ancestor = row.ancestors.find(component => component.canonical && windowsPathKey(component.canonical) === home);
    if (ancestor ? !matchesIdentity(ancestor) : key.startsWith(`${home}\\`)) {
      invalidateWindowsHomeProof();
      retireWindowsDesktopPathFacts();
      return;
    }
  }
}

export function decodeWindowsPathFacts(output: string, expectedRows: number, mode: "--pin" | "--dacl", flags: readonly string[] = [], expectedPaths?: readonly string[]): WindowsPathFacts[] {
  const response: unknown = JSON.parse(output);
  if (!Array.isArray(response) || response.length !== expectedRows) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
  // The wire descriptor is flat; the typed view distinguishes an absent DACL
  // snapshot from a present descriptor whose ACL is unrestricted.
  const rows = response.map((row: unknown, index) => {
    if (mode !== "--dacl" || row === null || typeof row !== "object") return row;
    const { requestPath, identity, owner, group, protected: protectedDacl, nullDacl, aces, sacl, ...facts } = row as Record<string, unknown>;
    if (expectedPaths !== undefined && requestPath !== expectedPaths[index]) throw new Error("Windows DACL request path mismatch");
    return { ...facts, dacl: identity === null ? null : {
      identity, owner, ...(group === undefined ? {} : { group }), protected: protectedDacl,
      nullDacl, aces, ...(sacl === undefined ? {} : { sacl }),
    } };
  });
  for (const row of rows as WindowsDaclFacts[]) {
    if (!isComponent(row) || !Array.isArray(row.ancestors) || !row.ancestors.every(isComponent)) throw new Error("Invalid Windows path pin");
    if (mode !== "--dacl") continue;
    if (typeof row.currentUserSid !== "string" || !SID_PATTERN.test(row.currentUserSid) || typeof row.elevated !== "boolean") {
      throw new Error("Invalid Windows DACL identity");
    }
    if (row.exists === true ? !isDescriptor(row.dacl) : row.dacl !== null) throw new Error("Invalid Windows DACL descriptor");
    if (row.dacl !== null && (row.dacl.identity.volumeSerial !== row.volumeSerial || row.dacl.identity.fileId !== row.fileId)) throw new Error("Windows DACL identity mismatch");
    if (flags.includes("--parent")) {
      const parent = row.ancestors.at(-1);
      if (parent?.exists === true ? !isDescriptor(row.parent) : row.parent !== null) throw new Error("Invalid Windows parent DACL");
      if (row.parent && (row.parent.identity.volumeSerial !== parent?.volumeSerial || row.parent.identity.fileId !== parent.fileId)) throw new Error("Windows parent DACL identity mismatch");
    }
    if (flags.includes("--access") && [row.dacl, row.parent].some(descriptor => descriptor && !isAccessSacl(descriptor.sacl))) {
      throw new Error("Invalid Windows access SACL");
    }
    if (flags.includes("--content") && row.contentHex !== null
      && (typeof row.contentHex !== "string" || row.contentHex.length > 2097152 || !/^(?:[0-9a-f]{2})*$/.test(row.contentHex))) throw new Error("Invalid Windows file content");
  }
  return rows as WindowsPathFacts[];
}

export function pinWindowsPaths(paths: readonly string[], options?: { batch?: boolean }): readonly WindowsPathFacts[] {
  return request(paths, "--pin", [], options?.batch);
}

/** The job launcher's own record of a held run. "ok": its job was proven empty and the helper confirmed the held directory
 * (`stopped`: processes were still running when the command exited). "lost": the hold refused the launch or the directory
 * changed. "unconfirmed": everything else, including a launcher that ended without a record. */
export type WindowsHoldVerdict = { readonly kind: "ok"; readonly stopped: boolean } | { readonly kind: "lost" | "unconfirmed" };

export interface HeldWindowsRun {
  /** Settles once, with the launcher's record after it has exited and its output has drained, or "unconfirmed"
   * `windowsHoldStopMs` after `stop`. The hold is released at settlement, which stops anything still in its job. */
  readonly verdict: Promise<WindowsHoldVerdict>;
  /** Ask the launcher to end the run and start the deadline. Idempotent; returns `verdict`. */
  stop(): Promise<WindowsHoldVerdict>;
}

export interface HeldWindowsPolicy {
  bindReader(pid: number, onFailure: () => void): Promise<void>;
  onFailure(): void;
}

export interface WindowsDirectoryHandleSource {
  readonly pid: number;
  readonly creationTime: string;
  readonly handles: readonly string[];
}

export interface HeldWindowsDirectory {
  readonly facts: WindowsPathFacts;
  readonly source?: WindowsDirectoryHandleSource;
  /** Job launcher arguments for a held command. */
  readonly launcherArgs: readonly string[];
  /** The job launcher invocation that starts `executable` with `launcherArgs`. */
  command(executable: string, args: readonly string[], heldPolicy?: boolean): { executable: string; args: string[] };
  /** The standard handles a held launcher is started with: owner, output, error, hold channel, verdict. */
  readonly stdio: "pipe"[];
  /** Connect the started launcher to the helper and return its run. One launcher per hold. */
  bind(launcher: ChildProcess, policy?: HeldWindowsPolicy): HeldWindowsRun;
  /** False once the helper that owns the handles has exited or failed, or after `release`. */
  isHeld(): boolean;
  onLoss(listener: () => void): () => void;
  /** Idempotent. Resolves once the helper has closed its handles. */
  release(): Promise<void>;
}

const HOLD_VERDICT_LIMIT = 64;
const HOLD_DRAIN_MS = 2_000;
const HOLD_REQUEST_BYTES = 8;
const HOLD_REPLY_BYTES = 9;
const HELD_POLICY_FRAME_BYTES = 8;
const HELD_POLICY_REPORT_BYTES = 16;

/** Hold a directory and every ancestor against rename and delete until `release`; undefined when the helper did not hold it.
 * The handles and the kill-on-close job live in the helper, so its exit stops the launcher and everything it started. */
export function holdWindowsDirectory(path: string, forSupervisor = false, signal?: AbortSignal): Promise<HeldWindowsDirectory | undefined> {
  if (!isAbsolute(path) || signal?.aborted === true) return Promise.resolve(undefined);
  let child: ChildProcess;
  try {
    child = runWindowsNative(() => withWindowsPathKindHelper((helper) =>
      spawn(helper, [forSupervisor ? "--hold-for-supervisor" : "--hold", path], { windowsHide: true, stdio: ["pipe", "pipe", "ignore", "pipe"] })));
  } catch {
    return Promise.resolve(undefined);
  }
  const channel = child.stdio[3] as Duplex;
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let settled = false;
  let released = false;
  let lost = false;
  let run: HeldWindowsRun | undefined;
  let onLost: (() => void) | undefined;
  const lossListeners = new Set<() => void>();
  const release = (): Promise<void> => {
    if (released) return closed;
    released = true;
    lossListeners.clear();
    child.stdin?.destroy();
    channel.destroy();
    child.kill();
    onLost?.();
    return closed;
  };
  const bind = (launcher: ChildProcess, policy?: HeldWindowsPolicy): HeldWindowsRun => {
    if (run !== undefined) throw new Error("The working directory hold already has a launcher");
    let finish!: (verdict: WindowsHoldVerdict) => void;
    let done = false;
    let deadline: NodeJS.Timeout | undefined;
    let record = "";
    const [, , , relay, report, control, readerReport] = launcher.stdio as readonly (Duplex | null | undefined)[];
    let admissionProof: Buffer | undefined;
    let resumeAuthorized = false;
    const verdict = new Promise<WindowsHoldVerdict>((resolve) => {
      finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        for (const stream of launcher.stdio) stream?.destroy();
        void release().then(() => resolve(result));
      };
    });
    const stopRun = (closeControl: boolean): Promise<WindowsHoldVerdict> => {
      if (!done && deadline === undefined) {
        deadline = setTimeout(() => finish({ kind: "unconfirmed" }), TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
        launcher.stdin?.destroy();
        if (policy !== undefined) {
          if (closeControl) control?.destroy();
          // A held policy stop revokes the invocation at once instead of at the verdict.
          queueMicrotask(policy.onFailure);
        }
      }
      return verdict;
    };
    const stop = (): Promise<WindowsHoldVerdict> => stopRun(true);
    run = { verdict, stop };
    const failPolicy = (): void => {
      if (done || deadline !== undefined) return;
      void stop();
    };
    // A lost hold leaves the control pipe open so the launcher reaches admission and reports the loss;
    // the deadline already withholds the resume reply.
    const holdLost = (): void => { void stopRun(false); };
    onLost = policy === undefined ? stop : holdLost;
    for (const stream of [launcher.stdin, relay, report, channel]) stream?.on("error", () => {});
    launcher.on("error", () => {
      // A start without a process has nothing to wait for; a failed operation on a live one is a stop request.
      if (launcher.pid === undefined) finish({ kind: "unconfirmed" });
      else if (policy === undefined) void stop();
      else failPolicy();
    });
    const launcherPid = launcher.pid;
    if (launcherPid === undefined || relay == null || report == null) {
      if (policy === undefined) void stop();
      else {
        failPolicy();
        launcher.once("exit", () => finish({ kind: "unconfirmed" }));
      }
      return run;
    }
    const stopAdmission = (): void => {
      relay.destroy();
      if (policy === undefined) void stop();
      else holdLost();
    };
    let challenged = false;
    const relayPolicyAdmission = (): void => {
      while (admissionProof === undefined && !done && deadline === undefined) {
        const reply = channel.read(HOLD_REPLY_BYTES) as Buffer | null;
        if (reply === null) return;
        if (!challenged && reply[0] === 0x43 && reply.length === HOLD_REPLY_BYTES) {
          challenged = true;
          relay.write(reply);
          continue;
        }
        channel.off("readable", relayPolicyAdmission);
        if (!challenged || reply[0] !== 0x41 || reply.length !== HOLD_REPLY_BYTES) {
          relay.end(reply);
          return;
        }
        // The report must echo a proof first sent with the relayed admission.
        admissionProof = randomBytes(HOLD_REPLY_BYTES - 1);
        admissionProof.copy(reply, 1);
        relay.write(reply);
        channel.pipe(relay);
      }
    };
    const admitRelay = (): void => {
      const frame = relay.read(HOLD_REQUEST_BYTES) as Buffer | null;
      if (frame === null) return;
      relay.off("readable", admitRelay);
      relay.off("end", stopAdmission);
      if (frame.length !== HOLD_REQUEST_BYTES || frame.readUInt32LE(4) !== launcherPid) {
        stopAdmission();
        return;
      }
      relay.pipe(channel);
      if (policy === undefined) channel.pipe(relay);
      else channel.on("readable", relayPolicyAdmission);
      channel.write(frame);
    };
    relay.on("readable", admitRelay);
    relay.once("end", stopAdmission);
    // A closed helper channel ends the launcher's read at once instead of at its admission deadline.
    channel.once("close", () => relay.destroy());
    report.on("data", (chunk: Buffer) => { if (record.length <= HOLD_VERDICT_LIMIT) record += chunk.toString("latin1"); });
    launcher.once("exit", (code) => {
      if (policy !== undefined && !resumeAuthorized) failPolicy();
      const read = (): void => {
        clearTimeout(drain);
        const ok = /^AVJ1 ok (\d{1,10}) ([01])\n$/.exec(record);
        finish(ok !== null && code !== null && code >>> 0 === Number(ok[1]) ? { kind: "ok", stopped: ok[2] === "1" }
          : record === "AVJ1 lost\n" && code === 125 ? { kind: "lost" } : { kind: "unconfirmed" });
      };
      const drain = setTimeout(read, HOLD_DRAIN_MS);
      launcher.once("close", read);
    });
    if (policy !== undefined) {
      launcher.stdin?.on("error", failPolicy);
      relay.once("close", () => { if (!resumeAuthorized) holdLost(); });
      if (control == null || readerReport == null) failPolicy();
      else {
        let frame = Buffer.alloc(0);
        control.on("error", failPolicy);
        control.on("data", failPolicy);
        const controlEnded = (): void => { if (!resumeAuthorized) failPolicy(); };
        control.once("end", controlEnded);
        control.once("close", controlEnded);
        readerReport.on("error", failPolicy);
        readerReport.once("close", () => { if (!readerReport.readableEnded) failPolicy(); });
        readerReport.on("data", (chunk: Buffer) => {
          if (done || deadline !== undefined) return;
          if (admissionProof === undefined || frame.length + chunk.length > HELD_POLICY_REPORT_BYTES) { failPolicy(); return; }
          frame = Buffer.concat([frame, chunk]);
        });
        readerReport.once("end", () => {
          if (done || deadline !== undefined) return;
          if (frame.length !== HELD_POLICY_REPORT_BYTES || !admissionProof?.equals(frame.subarray(HELD_POLICY_FRAME_BYTES))) {
            failPolicy();
            return;
          }
          const pid = frame.readUInt32LE(4);
          if (frame.toString("latin1", 0, 4) !== "AVP1" || pid === 0 || pid === launcherPid) { failPolicy(); return; }
          const acknowledge = async (): Promise<void> => {
            await policy.bindReader(pid, failPolicy);
            if (done || deadline !== undefined || control.destroyed) return;
            const reply = Buffer.from(frame.subarray(0, HELD_POLICY_FRAME_BYTES));
            reply.write("AVR1");
            resumeAuthorized = true;
            control.end(reply, () => control.destroy());
          };
          void acknowledge().catch(failPolicy);
        });
      }
    }
    if (lost || released) onLost();
    return run;
  };
  const held = (facts: WindowsPathFacts, source?: WindowsDirectoryHandleSource): HeldWindowsDirectory => ({
    facts,
    ...(source === undefined ? {} : { source }),
    launcherArgs: ["--hold"],
    command: (executable, args, heldPolicy) => ({ executable: resolveWindowsJobLauncher(), args: [heldPolicy ? "--hold-policy-v1" : "--hold", executable, ...args] }),
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
    bind,
    isHeld: () => !released && !lost,
    onLoss(listener) {
      if (lost && !released) listener();
      else if (!released) lossListeners.add(listener);
      return () => { lossListeners.delete(listener); };
    },
    release,
  });
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const settle = (result: HeldWindowsDirectory | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (result === undefined) {
        child.stdout?.destroy();
        void release().then(() => resolve(undefined));
      } else {
        resolve(result);
      }
    };
    const failed = (): void => {
      if (!settled) { settle(undefined); return; }
      if (lost || released) return;
      lost = true;
      onLost?.();
      for (const listener of lossListeners) listener();
      lossListeners.clear();
    };
    const abort = () => settle(undefined);
    const timer = setTimeout(abort, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", failed);
    child.once("exit", failed);
    child.stdin?.on("error", failed);
    channel.on("error", () => {});
    child.stdout?.on("error", () => settle(undefined));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newline = chunk.indexOf(0x0a);
      const frameBytes = newline < 0 ? chunk.length : newline + 1;
      if (received + frameBytes > MAX_PATH_FACTS_OUTPUT_BYTES) {
        settle(undefined);
        return;
      }
      received += frameBytes;
      chunks.push(newline < 0 ? chunk : chunk.subarray(0, frameBytes));
      if (newline < 0) return;
      try {
        const output = decodeWindowsNativeReply(Buffer.concat(chunks, received));
        const [facts] = decodeWindowsPathFacts(output, 1, "--pin");
        if (facts === undefined || child.pid === undefined) { settle(undefined); return; }
        if (!forSupervisor) { settle(held(facts)); return; }
        const [{ creationTime, handles }] = JSON.parse(output) as { creationTime: unknown; handles: unknown }[];
        const isNativeValue = (value: unknown): value is string => typeof value === "string"
          && /^[1-9][0-9]{0,19}$/u.test(value) && BigInt(value) < 0xffffffffffffffffn;
        if (!isNativeValue(creationTime) || !Array.isArray(handles) || handles.length !== facts.ancestors.length + 1
          || !handles.every(isNativeValue)) { settle(undefined); return; }
        settle(held(facts, Object.freeze({ pid: child.pid, creationTime, handles: Object.freeze(handles) })));
      } catch {
        settle(undefined);
      }
    });
  });
}

/** Content is read on the descriptor's pinned handle, bounded to one MiB. */
export function readWindowsDacls(paths: readonly string[], options: {
  root?: WindowsHomeObservation; parent?: boolean; content?: boolean; access?: boolean; batch?: boolean; onSpawnTiming?: (step: string, durationMs: number) => void;
} = {}): readonly WindowsDaclFacts[] {
  // The native walk holds non-write/non-delete-shared component handles through DACL capture; separate pins add no snapshot binding.
  return request(paths, "--dacl", [
    ...(options.parent ? ["--parent"] : []), ...(options.content ? ["--content"] : []), ...(options.access ? ["--access"] : []),
  ], options.batch, options.onSpawnTiming, options.access && !options.parent && !options.content && paths.length === 1
    && paths[0] === options.root?.home ? options.root : undefined) as WindowsDaclFacts[];
}

/**
 * `readWindowsDacls([path], { parent: true, content: true })` off the main thread. The locked, pin-checked helper is spawned directly, so its
 * stdout is the snapshot; `--dacl` starts no children, so killing it ends the whole tree. At the deadline it is killed and the read rejects
 * with ETIMEDOUT whether or not it ever exits, and later output is ignored.
 */
export async function readWindowsDaclSnapshot(path: string, deadlineMs: number = TOOL_TIMEOUT_POLICY.windowsAclRequestMs): Promise<WindowsDaclFacts> {
  const [row] = await readDaclRows([path], ["--parent", "--content"], deadlineMs);
  if (!row) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
  return row;
}

export async function readWindowsBootDacls(paths: readonly string[], signal: AbortSignal, root?: WindowsHomeObservation,
  onSpawnTiming?: (step: string, durationMs: number) => void): Promise<readonly WindowsDaclFacts[]> {
  if (!paths.length) return [];
  if (root && (paths.length !== 1 || root.home !== paths[0])) throw new Error("Invalid Windows home request");
  return readDaclRows(paths, root ? ["--access"] : [], TOOL_TIMEOUT_POLICY.windowsAclRequestMs, { signal, root, onSpawnTiming });
}

async function readDaclRows(paths: readonly string[], flags: readonly string[], deadlineMs: number,
  boot?: { signal: AbortSignal; root?: WindowsHomeObservation; onSpawnTiming?: (step: string, durationMs: number) => void }) {
  assertWindowsNativeHost();
  if (paths.some(path => !isAbsolute(path))) throw new Error("Windows path facts require absolute paths");
  const args = ["--dacl", ...flags, ...paths];
  const deadline = new AbortController();
  const signal = boot ? AbortSignal.any([deadline.signal, boot.signal]) : deadline.signal;
  const expiresAt = performance.now() + deadlineMs;
  const expireSnapshot = () => deadline.abort(windowsPathKindHelperUnavailable(
    `Windows path facts helper did not answer within ${deadlineMs} ms`, "ETIMEDOUT"));
  const timer = setTimeout(expireSnapshot, deadlineMs);
  const remaining = () => {
    const ms = Math.floor(expiresAt - performance.now());
    if (ms <= 0) expireSnapshot();
    signal.throwIfAborted();
    return ms;
  };
  try {
    const decode = (status: number | null, bytes: Uint8Array) => {
      if (!boot && status === CONTENT_TOO_LARGE_EXIT_CODE) throw Object.assign(new Error("Windows file content exceeds the native read limit"), { code: "EFBIG" });
      if (status !== 0) throw Object.assign(new Error(status === null ? "Windows path facts helper failed" : `Windows path facts helper failed (exit ${status})`), { status });
      return decodeWindowsPathFacts(decodeWindowsNativeReply(bytes), paths.length, "--dacl", flags) as WindowsDaclFacts[];
    };
    const oneShot = (helper: string) => new Promise<WindowsDaclFacts[]>((resolve, reject) => {
      const child = spawn(helper, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let received = 0;
      let settled = false;
      const finish = (failed: boolean): boolean => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", expire);
        if (failed) child.kill();
        child.stdout.destroy();
        child.stderr.destroy();
        return true;
      };
      const settle = (error: unknown): void => { if (finish(true)) reject(error); };
      const expire = () => settle(signal.reason);
      signal.addEventListener("abort", expire, { once: true });
      const events: NodeJS.EventEmitter = child;
      events.on("error", (error: Error) => settle(error));
      child.stdout.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_PATH_FACTS_OUTPUT_BYTES) settle(Object.assign(new Error("Windows path facts reply exceeds its limit"), { code: "ENOBUFS" }));
        else chunks.push(chunk);
      });
      events.once("close", (status: number | null) => {
        try {
          const row = decode(status, Buffer.concat(chunks, received));
          if (finish(false)) resolve(row);
        } catch (error) {
          settle(error);
        }
      });
    });
    return await withWindowsPathKindHelperAsync(async (helper, identify) => {
      if (windowsCommandLineLength(helper, args) > WINDOWS_COMMAND_LINE_LIMIT) {
        throw Object.assign(new Error("Windows path facts command line exceeds the process limit"), { code: "E2BIG" });
      }
      if (boot) {
        const conditional = boot.root?.args();
        const sessionArgs = conditional && windowsCommandLineLength(helper, conditional) <= WINDOWS_COMMAND_LINE_LIMIT ? conditional : args;
        remaining();
        const bytes = await readWindowsBootDaclBytes(helper, identify, sessionArgs, MAX_PATH_FACTS_OUTPUT_BYTES,
          expiresAt, signal, boot.onSpawnTiming);
        remaining();
        if (bytes) return decode(0, bytes);
      }
      if (windowsHelper) {
        const reply = await windowsHelper.read(remaining(), signal).exec(args, MAX_PATH_FACTS_OUTPUT_BYTES);
        remaining();
        if (reply) return decode(reply.status, reply.stdout);
      }
      const started = performance.now();
      try { return await oneShot(helper); }
      finally { boot?.onSpawnTiming?.("spawn-path-kind", performance.now() - started); }
    }, signal);
  } catch (error) {
    if (boot) throwPathFactsFailure(error, flags);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface WindowsIntegrityLabel {
  readonly sid: string;
  readonly policy: number;
  readonly flags: number;
}

interface WindowsFileDacl {
  readonly volumeSerialNumber: string;
  readonly fileIndex: string;
  readonly changeTime: string;
  readonly ownerSid: string;
  readonly control: number;
  readonly aceCount: number;
  readonly aclHex: string | null;
  readonly integrityLabel: WindowsIntegrityLabel | null;
  readonly dynamicAccessControl: boolean;
}

const DACL_PRESENT = 0x0004;
const FILE_DACL_CONTROL_MASK = 0x1500 | DACL_PRESENT;

const ACL_HEADER_BYTES = 8;
const ACE_HEADER_BYTES = 4;
const SID_HEADER_BYTES = 8;
const SID_MAX_SUB_AUTHORITIES = 15;

// SID offset in each ACE layout NTFS keeps in a file DACL. Mask then SID: allow, deny, audit, alarm and their callback
// forms. Mask, flags, optional GUIDs then SID: the object forms, which need ACL revision 4. Other types never qualify.
// Like the native validator, a SID only has to fit; callback data may follow it.
function aceSidOffset(ace: Buffer, revision: number): number | undefined {
  switch (ace[0]) {
    case 0x00: case 0x01: case 0x02: case 0x03: case 0x09: case 0x0a: case 0x0d: case 0x0e: return 8;
    case 0x05: case 0x06: case 0x07: case 0x08: case 0x0b: case 0x0c: case 0x0f: case 0x10: {
      if (revision !== 4 || ace.length < 12) return undefined;
      const flags = ace.readUInt32LE(8);
      if ((flags & ~3) !== 0) return undefined;
      return 12 + (flags & 1 ? 16 : 0) + (flags & 2 ? 16 : 0);
    }
    default: return undefined;
  }
}

function isCompleteAce(ace: Buffer, revision: number): boolean {
  const sid = aceSidOffset(ace, revision);
  if (sid === undefined || sid + SID_HEADER_BYTES > ace.length || ace[sid] !== 1) return false;
  const subAuthorities = ace.readUInt8(sid + 1);
  return subAuthorities <= SID_MAX_SUB_AUTHORITIES && sid + SID_HEADER_BYTES + 4 * subAuthorities <= ace.length;
}

function isCompleteFileAcl(aclHex: unknown, aceCount: number): boolean {
  if (aclHex === null) return aceCount === 0;
  // The wire form drops the 8-byte native ACL header, which the 16-bit native size still has to cover.
  if (typeof aclHex !== "string" || aclHex.length > 2 * (1 + 0xffff - ACL_HEADER_BYTES) || aclHex.length % 2 !== 0
    || !/^[0-9a-f]+$/u.test(aclHex)) return false;
  const bytes = Buffer.from(aclHex, "hex");
  const revision = bytes[0];
  if (revision !== 2 && revision !== 3 && revision !== 4) return false;

  let offset = 1;
  for (let index = 0; index < aceCount; index++) {
    if (offset + ACE_HEADER_BYTES > bytes.length) return false;
    const size = bytes.readUInt16LE(offset + 2);
    if (size < ACE_HEADER_BYTES || size % 4 !== 0 || size > bytes.length - offset
      || !isCompleteAce(bytes.subarray(offset, offset + size), revision)) return false;
    offset += size;
  }
  return offset === bytes.length;
}

function isFileOwnerSid(value: unknown): value is string {
  if (typeof value !== "string" || !/^S-1-(?:[0-9]{1,15}|0x[0-9a-fA-F]{12})(?:-[0-9]{1,10}){0,15}$/u.test(value)) return false;
  const [, , authority, ...parts] = value.split("-");
  return authority !== undefined && BigInt(authority) <= 0xffffffffffffn && parts.every(part => Number(part) <= 0xffffffff);
}

function isIntegrityLabel(value: unknown): value is WindowsIntegrityLabel | null {
  if (value === null) return true;
  if (typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const { sid, policy, flags } = value as WindowsIntegrityLabel;
  return typeof sid === "string" && /^S-1-16-(?:0|[1-9][0-9]{0,9})$/u.test(sid)
    && Number(sid.slice("S-1-16-".length)) <= 0xffffffff
    && isUint(policy, 0x07) && isUint(flags, 0x1f);
}

function isAccessSacl(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const { integrityLabel, dynamicAccessControl } = value as NonNullable<WindowsDacl["sacl"]>;
  return isIntegrityLabel(integrityLabel) && typeof dynamicAccessControl === "boolean";
}

function isFileDacl(value: unknown): value is WindowsFileDacl {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 9) return false;
  const row = value as WindowsFileDacl;
  return typeof row.volumeSerialNumber === "string" && HEX_64_PATTERN.test(row.volumeSerialNumber)
    && BigInt(row.volumeSerialNumber) <= 0xffffffffn
    && typeof row.fileIndex === "string" && HEX_64_PATTERN.test(row.fileIndex)
    && typeof row.changeTime === "string" && HEX_64_PATTERN.test(row.changeTime)
    && isFileOwnerSid(row.ownerSid)
    && isIntegrityLabel(row.integrityLabel)
    && typeof row.dynamicAccessControl === "boolean"
    && isUint(row.control, FILE_DACL_CONTROL_MASK) && (row.control & ~FILE_DACL_CONTROL_MASK) === 0 && (row.control & DACL_PRESENT) !== 0
    && isUint(row.aceCount, 0xffff) && isCompleteFileAcl(row.aclHex, row.aceCount);
}

/** File-only metadata from a component-pinned leaf. */
export function readWindowsFileDacls(paths: readonly string[]): readonly WindowsFileDacl[] {
  if (paths.length === 0) return [];
  if (paths.some(path => !isAbsolute(path))) throw new Error("Windows path facts require absolute paths");
  const flags = ["--file-access"];
  return withPathFactsHelper(flags, helper => requestNative(helper, "--dacl", flags, paths, output => {
    const rows: unknown = JSON.parse(output);
    if (!Array.isArray(rows) || rows.length !== paths.length || !rows.every(isFileDacl)) throw new Error("Invalid Windows file DACL response");
    return rows;
  }));
}

/** This is the sole admission rule for Windows path pins, including unfamiliar tags. */
export function admitWindowsReparse(facts: WindowsPathFacts, use: "grant" | "evidence" = "evidence"): boolean | "resolve" {
  let follow = false;
  for (const component of [...facts.ancestors, facts]) {
    if (component.exists === null) {
      // The non-following walk stops below a link; only resolution can prove the remaining components.
      if (use === "grant" && follow) continue;
      return false;
    }
    const tag = component.reparseTag;
    if (tag === 0 && (component.attributes & 0x400) === 0) continue;
    if (use === "evidence" || tag === 0) return false;
    if ((tag & 0x20000000) === 0) continue;
    if (tag !== 0xa0000003 && tag !== 0xa000000c) return false;
    follow = true;
  }
  return follow ? "resolve" : true;
}

export function isStrictWindowsHomeRoot(root: WindowsDaclFacts): boolean {
  if (!root.exists || !root.directory || admitWindowsReparse(root, "evidence") !== true) return false;
  const dacl = root.dacl;
  if (!dacl?.protected || dacl.nullDacl || dacl.owner !== root.currentUserSid) return false;
  const allows = dacl.aces.filter(ace => ace.type === 0);
  const own = allows.filter(ace => ace.sid === root.currentUserSid);
  const others = allows.filter(ace => ace.sid !== root.currentUserSid);
  const [mine] = own;
  return own.length === 1 && mine !== undefined && mine.flags === 3 && mine.mask === 0x1f01ff
    && others.length <= 1 && others.every(ace => ace.sid === WINDOWS_SYSTEM_SID && ace.flags === 3 && ace.mask === 0x1f01ff)
    && dacl.aces.every(ace => (ace.type === 0 || ace.type === 1) && ace.sid !== null && (ace.flags & ~0x1f) === 0);
}

export const WINDOWS_ADMINISTRATORS_SID = "S-1-5-32-544";
/** FILE_ALL_ACCESS: the owner's single allow on an owner-only DACL. */
export const WINDOWS_FILE_ALL_ACCESS = 0x1f01ff;
export const WINDOWS_SYSTEM_SID = "S-1-5-18";
/** GENERIC_READ/WRITE/EXECUTE/ALL and the file rights each maps to; host checks and the embedded verifier share it. */
export const WINDOWS_FILE_GENERIC_MAPPING = [[0x80000000, 0x120089], [0x40000000, 0x120116], [0x20000000, 0x1200a0], [0x10000000, WINDOWS_FILE_ALL_ACCESS]] as const;

export function mapWindowsGenericRights(mask: number): number {
  let mapped = mask & 0x0fffffff;
  for (const [generic, rights] of WINDOWS_FILE_GENERIC_MAPPING) if ((mask & generic) !== 0) mapped |= rights;
  return mapped >>> 0;
}

export function leadingWindowsDenies(dacl: WindowsDacl | null, sid: string): { mask: number; inheritable: number } {
  if (!/^S-1-[0-9]+(?:-[0-9]+){0,15}$/.test(sid)) throw new Error("Invalid deny DACL SID");
  const parts = sid.slice(4).split("-").map(value => BigInt(value));
  if (parts[0]! > 0xffffffffffffn || parts.slice(1).some(value => value > 0xffffffffn)) throw new Error("Invalid deny DACL SID");
  const trustee = `S-1-${parts.join("-")}`;
  let mask = 0, inheritable = 0;
  for (const ace of dacl?.aces ?? []) {
    if (ace.type !== 1 || (ace.flags & 0x10) !== 0) break;
    if (ace.sid !== trustee || (ace.flags & 8) !== 0) continue;
    mask |= ace.mask;
    if ((ace.flags & 3) === 3 && (ace.flags & 4) === 0) inheritable |= ace.mask;
  }
  return { mask: mask >>> 0, inheritable: inheritable >>> 0 };
}

export interface WindowsOwnerAccessRule {
  sid: string;
  account?: string;
  accessControlType: number;
  fileSystemRights: number;
  inheritanceFlags: number;
  propagationFlags: number;
  isInherited: boolean;
}

export function windowsOwnerRules(dacl: WindowsDacl): WindowsOwnerAccessRule[] {
  if (dacl.nullDacl) throw new Error("Unrestricted directory DACL");
  return dacl.aces.map(ace => {
    if (![0, 1].includes(ace.type) || ace.sid === null) throw new Error("Unsupported directory DACL entry");
    return { sid: ace.sid, ...(ace.account ? { account: ace.account } : {}), accessControlType: ace.type, fileSystemRights: ace.mask | 0,
      inheritanceFlags: ((ace.flags & 2) !== 0 ? 1 : 0) | ((ace.flags & 1) !== 0 ? 2 : 0),
      propagationFlags: ((ace.flags & 4) !== 0 ? 1 : 0) | ((ace.flags & 8) !== 0 ? 2 : 0), isInherited: (ace.flags & 0x10) !== 0 };
  });
}

/** A deny entry never grants access, so it cannot let another principal in: the ownership shapes evaluate allow entries alone. It is
 * how a sandbox confines its account inside the home (a FILE_DELETE_CHILD deny on the root, a write deny on config/). */
export function windowsGrantingRules<T extends { accessControlType: number }>(rules: readonly T[]): T[] {
  return rules.filter(rule => rule.accessControlType !== 1);
}

const isPrivateGrant = (rule: WindowsOwnerAccessRule, sid: string): boolean => rule.sid === sid && rule.accessControlType === 0
  && rule.fileSystemRights === WINDOWS_FILE_ALL_ACCESS && rule.inheritanceFlags === 3 && rule.propagationFlags === 0 && rule.isInherited === false;

/** SYSTEM's own entry in a private DACL: the container backend runs as SYSTEM and must see the paths it denies. */
export function isWindowsPrivateSystemRule(rule: WindowsOwnerAccessRule): boolean {
  return isPrivateGrant(rule, WINDOWS_SYSTEM_SID);
}

/** A private DACL grants the user's inheritable full control and, optionally, SYSTEM's in the same shape; nothing else. */
export function isOwnerOnlyDacl(descriptor: { ownerSid?: string; elevated?: boolean; rules?: WindowsOwnerAccessRule[] }, sid: string): boolean {
  const ownerValid = descriptor.ownerSid === sid || (descriptor.elevated === true && descriptor.ownerSid === WINDOWS_ADMINISTRATORS_SID);
  const rules = descriptor.rules === undefined ? undefined : windowsGrantingRules(descriptor.rules);
  if (!ownerValid || rules === undefined) return false;
  const own = rules.filter(rule => rule.sid === sid);
  const others = rules.filter(rule => rule.sid !== sid);
  const [mine] = own;
  return own.length === 1 && mine !== undefined && isPrivateGrant(mine, sid) && others.length <= 1 && others.every(isWindowsPrivateSystemRule);
}

export interface WindowsPolicyDescriptor {
  ownerSid: string;
  nullDacl: boolean;
  rules: { sid: string; mask: number; allow: boolean; inheritOnly: boolean }[];
}

const TRUSTED_WRITERS = new Set([WINDOWS_ADMINISTRATORS_SID, WINDOWS_SYSTEM_SID, "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"]);

export function windowsPolicyDescriptor(dacl: WindowsDacl): WindowsPolicyDescriptor {
  return { ownerSid: dacl.owner, nullDacl: dacl.nullDacl, rules: dacl.aces.map(ace => {
    if (![0, 1, 5, 6].includes(ace.type) || ace.sid === null) throw new Error("Unsupported policy DACL entry");
    return { sid: ace.sid, mask: ace.mask, allow: ace.type === 0 || ace.type === 5, inheritOnly: (ace.flags & 8) !== 0 };
  }) };
}

export function windowsPolicyTrustFailure(file: WindowsPolicyDescriptor, parent: WindowsPolicyDescriptor): string | null {
  if (file.ownerSid !== WINDOWS_ADMINISTRATORS_SID && file.ownerSid !== WINDOWS_SYSTEM_SID) return `owner ${file.ownerSid}`;
  if (!TRUSTED_WRITERS.has(parent.ownerSid)) return `parent owner ${parent.ownerSid}`;
  for (const [descriptor, label, mask] of [[file, "file", 0x500d0116], [parent, "parent", 0x500d0040]] as const) {
    if (descriptor.nullDacl) return `${label} has an unrestricted DACL`;
    for (const rule of descriptor.rules) {
      if (rule.allow && !rule.inheritOnly && (rule.mask & mask) !== 0 && !TRUSTED_WRITERS.has(rule.sid)) return `${label} writable by ${rule.sid}`;
    }
  }
  return null;
}
