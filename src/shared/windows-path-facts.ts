import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { toUSVString } from "node:util";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { isWindowsPathKindHelperTimeout, windowsPathKindHelperUnavailable, withWindowsPathKindHelper, withWindowsPathKindHelperAsync } from "../main/windows-paths/path-kind-launcher.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLineLength } from "./windows-command-line.js";
import { INVALID_WINDOWS_PATH_FACTS_RESPONSE, isWindowsDaclAccessFlag } from "./windows-paths/protocol.js";
import { hasWindowsPinScope, inspectWindowsBootPaths, readWindowsBootPathFacts, readWindowsDesktopPathFacts, retireWindowsDesktopPathFacts, windowsDesktopPathFactsHome, windowsPathInspectionSignal } from "./windows-boot-path-facts.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply, runWindowsNative } from "./windows-native-host.js";
import { isWindowsHelperReplyOverflow } from "./windows-paths/path-kind-errors.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { execProcessSync } from "./sync-process.js";
import { windowsPathBatches, type WindowsPathBatch } from "./windows-paths/batches.js";
import { decodeWindowsPathFacts, isFileDacl, type WindowsDacl, type WindowsDaclFacts, type WindowsFileDacl, type WindowsPathComponentFacts, type WindowsPathFacts } from "./windows-paths/decode.js";
import { killChild } from "./process-signal.js";

export { decodeWindowsPathFacts, type WindowsDacl, type WindowsDaclFacts, type WindowsPathFacts } from "./windows-paths/decode.js";

/** Match native ledger output to requests; this spelling key is never object identity. */
export function windowsPathKey(path: string): string {
  const ordinary = path.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return win32.normalize(ordinary).replace(/[\\/]+$/, "").toLowerCase();
}

/** Native object identity is independent of path spelling, aliases and directory case mode. */
export function windowsObjectKey(facts: Pick<WindowsPathFacts, "volumeSerial" | "fileId">): string {
  if (facts.volumeSerial === null || facts.fileId === null) throw new Error("Windows object identity is missing");
  return `${facts.volumeSerial}:${facts.fileId}`;
}

// These bounds match the helper's --dacl --parent --stdin input and output buffers.
const MAX_DACL_FRAME_BYTES = 1024 * 1024;
const MAX_DACL_FRAME_PATHS = 2048;
const MAX_DACL_PATH_UNITS = 32767;
const MAX_PATH_FACTS_OUTPUT_BYTES = 8 * 1024 * 1024;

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

function requestNative<T>(helper: string, mode: "--pin" | "--dacl", flags: readonly string[], paths: readonly string[],
  decode: (output: string) => T, input?: Buffer, identify?: () => string, onSpawnTiming?: (step: string, durationMs: number) => void,
  pinDeadline?: number): T {
  const args = [mode, ...flags, ...(input === undefined ? paths : ["--stdin"])];
  if (windowsCommandLineLength(helper, args) > WINDOWS_COMMAND_LINE_LIMIT) {
    throw Object.assign(new Error("Windows path facts command line exceeds the process limit"), { code: "E2BIG" });
  }
  const decodeReply = (output: Uint8Array) => decode(decodeWindowsNativeReply(output));
  const oneShot = (deadline?: number): T => {
    const timeout = deadline === undefined ? TOOL_TIMEOUT_POLICY.windowsAclRequestMs : Math.floor(deadline - performance.now());
    if (timeout <= 0) throw Object.assign(new Error("Windows path facts request timed out before launch"), { code: "ETIMEDOUT" });
    const started = onSpawnTiming ? performance.now() : undefined;
    let reply: Buffer;
    try {
      reply = execProcessSync(helper, args, { timeout, maxBuffer: MAX_PATH_FACTS_OUTPUT_BYTES, input });
    } finally {
      if (started !== undefined) onSpawnTiming?.("spawn-path-kind", performance.now() - started);
    }
    return decodeReply(reply);
  };
  const boot = input === undefined ? readWindowsBootPathFacts(helper, args, MAX_PATH_FACTS_OUTPUT_BYTES, decodeReply, identify, pinDeadline) : undefined;
  const seal = boot === undefined && input === undefined ? windowsDesktopPathFactsHome() : undefined;
  const home = seal && windowsPathKey(seal.home);
  if (home && (flags.length === 0 || (flags.length === 1 && isWindowsDaclAccessFlag(flags[0])))) {
    const keys = paths.map(windowsPathKey);
    if (keys.every(key => key === home || key.startsWith(`${home}\\`))) {
      const desktop = readWindowsDesktopPathFacts(helper, args, MAX_PATH_FACTS_OUTPUT_BYTES, decodeReply, identify, pinDeadline);
      if (desktop !== undefined && desktop !== null) return desktop;
    }
  }
  return boot ?? oneShot(pinDeadline);
}

function withPathFactsHelper<T>(flags: readonly string[], launch: (helper: string, identify?: () => string) => T): T {
  try {
    return runWindowsNative(() => withWindowsPathKindHelper(launch));
  } catch (error) {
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
}

function request(paths: readonly string[], mode: "--pin" | "--dacl", flags: readonly string[] = [], batch = false,
  onSpawnTiming?: (step: string, durationMs: number) => void): WindowsPathFacts[] {
  if (paths.length === 0) return [];
  const framed = mode === "--dacl" && flags.includes("--parent") && !flags.includes("--content");
  if (!framed && paths.some(path => !isAbsolute(path))) throw new Error("Windows path facts require absolute paths");
  const input = framed ? encodeParentDaclFrame(paths) : undefined;
  const home = windowsDesktopPathFactsHome()?.home;
  try {
    return withPathFactsHelper(flags, (helper, identify) => {
      const pinDeadline = batch && mode === "--pin" ? performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs : undefined;
      const batches: WindowsPathBatch[] = batch && !framed ? windowsPathBatches(helper, mode, flags, paths) : [{ operands: paths }];
      const read = (operands: readonly string[]): WindowsPathFacts[] => {
        let rows: WindowsPathFacts[];
        try {
          rows = requestNative(helper, mode, flags, operands,
            output => decodeWindowsPathFacts(output, operands.length, mode, flags, framed ? operands : undefined), input, identify, onSpawnTiming, pinDeadline);
        } catch (error) {
          // Canonical prefixes can be much longer than the operands. Discard the
          // whole overrun and observe each half under the original deadline.
          if (pinDeadline === undefined || operands.length < 2 || !isWindowsHelperReplyOverflow(error, MAX_PATH_FACTS_OUTPUT_BYTES)) throw error;
          const middle = Math.floor(operands.length / 2);
          return read(operands.slice(0, middle)).concat(read(operands.slice(middle)));
        }
        const seal = windowsDesktopPathFactsHome();
        if (seal) observeDesktopHome(seal, operands, rows);
        return rows;
      };
      return batches.flatMap(({ operands, positions }) => {
        const rows = read(operands);
        return expandBatch(rows, positions);
      });
    });
  } catch (error) {
    if (home) {
      const prefix = `${windowsPathKey(home)}\\`;
      if (paths.some(path => windowsPathKey(path).startsWith(prefix))) retireWindowsDesktopPathFacts();
    }
    throw error;
  }
}

function expandBatch(rows: WindowsPathFacts[], positions?: readonly number[]): WindowsPathFacts[] {
  if (!positions || positions.length === rows.length) return rows;
  return positions.map(index => {
    const row = rows[index];
    if (!row) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
    return row;
  });
}

function observeDesktopHome(seal: { home: string; rootIdentity: string }, paths: readonly string[], rows: readonly WindowsPathFacts[]): void {
  const home = windowsPathKey(seal.home);
  const matchesIdentity = (fact: WindowsPathComponentFacts) => `${fact.volumeSerial}:${fact.fileId}` === seal.rootIdentity;
  for (const [index, path] of paths.entries()) {
    const row = rows[index];
    if (!row) continue;
    const key = windowsPathKey(path);
    if (key === home) {
      if (!matchesIdentity(row) || ("dacl" in row && (row as WindowsDaclFacts).dacl?.protected !== true)) {
        retireWindowsDesktopPathFacts();
        return;
      }
    }
    const ancestor = row.ancestors.find(component => component.canonical && windowsPathKey(component.canonical) === home);
    if (ancestor ? !matchesIdentity(ancestor) : key.startsWith(`${home}\\`)) {
      retireWindowsDesktopPathFacts();
      return;
    }
  }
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
    killChild(child);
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
  parent?: boolean; content?: boolean; access?: boolean | "sid-only"; batch?: boolean; onSpawnTiming?: (step: string, durationMs: number) => void;
} = {}): readonly WindowsDaclFacts[] {
  // The native walk holds non-write/non-delete-shared component handles through DACL capture; separate pins add no snapshot binding.
  return request(paths, "--dacl", [
    ...(options.parent ? ["--parent"] : []), ...(options.content ? ["--content"] : []),
    ...(options.access ? [options.access === "sid-only" ? "--access-no-account" : "--access"] : []),
  ], options.batch, options.onSpawnTiming) as WindowsDaclFacts[];
}

/** Policy readers always require the parent descriptor from the same walk. */
export function readWindowsDaclSnapshot(path: string, deadlineMs: number = TOOL_TIMEOUT_POLICY.windowsAclRequestMs): Promise<WindowsDaclFacts> {
  return readPathSnapshot(path, "--dacl", ["--parent", "--content"], deadlineMs);
}

export function readWindowsFileSnapshot(path: string): Promise<WindowsDaclFacts> {
  return readPathSnapshot(path, "--dacl", ["--content"], TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
}

/** Preserve existing session ownership, but never block on a standalone process for an async inventory read. */
export async function pinWindowsPathForRead(path: string): Promise<WindowsPathFacts> {
  if (!windowsPathInspectionSignal() && hasWindowsPinScope()) {
    const [row] = pinWindowsPaths([path]);
    if (!row) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
    return row;
  }
  return readPathSnapshot(path, "--pin", [], TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
}

/** Keep one snapshot unless the caller explicitly permits independent batches. */
export async function pinWindowsBootPaths(paths: readonly string[], options?: { batch?: boolean; signal?: AbortSignal }): Promise<readonly WindowsPathFacts[]> {
  if (!paths.length) return [];
  return readSnapshots(paths, "--pin", [], TOOL_TIMEOUT_POLICY.windowsAclRequestMs, undefined, options?.batch, options?.signal);
}

/** Post-protection inventory. A single native response must account for every requested path. */
export async function readWindowsBootDacls(paths: readonly string[], options?: {
  parent?: boolean; access?: boolean | "sid-only"; batch?: boolean; signal?: AbortSignal; onSpawnTiming?: (step: string, durationMs: number) => void;
}): Promise<readonly WindowsDaclFacts[]> {
  if (!paths.length) return [];
  const flags = [...(options?.parent ? ["--parent"] : []),
    ...(options?.access ? [options.access === "sid-only" ? "--access-no-account" : "--access"] : [])];
  return await readSnapshots(paths, "--dacl", flags, TOOL_TIMEOUT_POLICY.windowsAclRequestMs, options?.onSpawnTiming, options?.batch, options?.signal) as WindowsDaclFacts[];
}

function readPathSnapshot(path: string, mode: "--dacl", flags: readonly string[], deadlineMs: number): Promise<WindowsDaclFacts>;
function readPathSnapshot(path: string, mode: "--pin", flags: readonly [], deadlineMs: number): Promise<WindowsPathFacts>;
async function readPathSnapshot(path: string, mode: "--dacl" | "--pin", flags: readonly string[], deadlineMs: number): Promise<WindowsPathFacts> {
  const [row] = await readSnapshots([path], mode, flags, deadlineMs);
  if (row === undefined) throw new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
  return row;
}

async function readSnapshots(paths: readonly string[], mode: "--dacl" | "--pin", flags: readonly string[], deadlineMs: number,
  timing?: (step: string, durationMs: number) => void, batch = false, caller?: AbortSignal): Promise<WindowsPathFacts[]> {
  assertWindowsNativeHost();
  const inspection = windowsPathInspectionSignal();
  // Parent-only snapshots use the same bounded stdin frame and ordered path echoes as the synchronous walk.
  const expectedPaths = flags.includes("--parent") && !flags.includes("--content") ? [...paths] : undefined;
  const input = expectedPaths && encodeParentDaclFrame(expectedPaths);
  if (!input && paths.some(path => !isAbsolute(path))) throw new Error("Windows path facts require absolute paths");
  const requested = expectedPaths ?? [...paths];
  const until = performance.now() + deadlineMs;
  const deadline = new AbortController();
  const expireSnapshot = () => deadline.abort(windowsPathKindHelperUnavailable(
    `Windows path facts helper did not answer within ${deadlineMs} ms`, "ETIMEDOUT"));
  const timer = setTimeout(expireSnapshot, deadlineMs);
  const signal = AbortSignal.any([deadline.signal, ...(inspection ? [inspection] : []), ...(caller ? [caller] : [])]);
  try {
    const decode = (count: number, status: number | null, bytes: Uint8Array) => {
      if (flags.includes("--content") && status === CONTENT_TOO_LARGE_EXIT_CODE) throw Object.assign(new Error("Windows file content exceeds the native read limit"), { code: "EFBIG" });
      if (status !== 0) throw Object.assign(new Error(status === null ? "Windows path facts helper failed" : `Windows path facts helper failed (exit ${status})`), { status });
      return decodeWindowsPathFacts(decodeWindowsNativeReply(bytes), count, mode, flags, expectedPaths);
    };
    const oneShot = (helper: string, args: string[], count: number) => new Promise<WindowsPathFacts[]>((resolve, reject) => {
      const child = input
        ? spawn(helper, args, { windowsHide: true, stdio: "pipe" })
        : spawn(helper, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let received = 0;
      let settled = false;
      const finish = (failed: boolean): boolean => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", expire);
        if (failed) killChild(child);
        child.stdin?.destroy();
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
        if (settled) return;
        try {
          const row = decode(count, status, Buffer.concat(chunks, received));
          if (finish(false)) resolve(row);
        } catch (error) {
          settle(error);
        }
      });
      if (input) {
        if (!child.stdin) return settle(new Error("Windows DACL input pipe unavailable"));
        child.stdin.on("error", settle);
        try { child.stdin.end(input); } catch (error) { settle(error); }
      }
    });
    const assertCurrent = () => {
      if (performance.now() >= until) expireSnapshot();
      signal.throwIfAborted();
      windowsPathInspectionSignal();
    };
    const result = await withWindowsPathKindHelperAsync(async (helper, identify) => {
      let reusable = !input && !flags.includes("--content");
      const read = async (operands: readonly string[]): Promise<WindowsPathFacts[]> => {
        assertCurrent();
        const args = [mode, ...flags, ...(input ? ["--stdin"] : operands)];
        if (windowsCommandLineLength(helper, args) > WINDOWS_COMMAND_LINE_LIMIT) {
          throw Object.assign(new Error("Windows path facts command line exceeds the process limit"), { code: "E2BIG" });
        }
        try {
          if (reusable) {
            const rows = await inspectWindowsBootPaths(helper, args, MAX_PATH_FACTS_OUTPUT_BYTES, until, signal,
              bytes => decode(operands.length, 0, bytes), identify, timing);
            if (rows !== undefined) return rows;
          }
          assertCurrent();
          return await oneShot(helper, args, operands.length);
        } catch (error) {
          if (!batch || mode !== "--pin" || operands.length < 2 || !isWindowsHelperReplyOverflow(error, MAX_PATH_FACTS_OUTPUT_BYTES)) throw error;
          // An overflowing worker was retired. Reobserve both halves under the original image lock and deadline.
          reusable = false;
          const middle = Math.floor(operands.length / 2);
          return (await read(operands.slice(0, middle))).concat(await read(operands.slice(middle)));
        }
      };
      if (!batch || input) return read(requested);
      const rows: WindowsPathFacts[] = [];
      for (const { operands, positions } of windowsPathBatches(helper, mode, flags, requested)) {
        rows.push(...expandBatch(await read(operands), positions));
      }
      return rows;
    }, signal);
    assertCurrent();
    return result;
  } catch (error) {
    if (isWindowsPathKindHelperTimeout(error) && !signal.aborted) {
      throw windowsPathKindHelperUnavailable(`Windows path facts helper did not answer within ${deadlineMs} ms`, "ETIMEDOUT");
    }
    const code = helperLaunchFailureCode(error);
    if (code !== undefined) throw windowsPathKindHelperUnavailable(`Windows path facts helper could not start (${code})`, code);
    throw error;
  } finally {
    clearTimeout(timer);
  }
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
