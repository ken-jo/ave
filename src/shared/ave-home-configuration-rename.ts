import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { windowsQueryCore, type WindowsQueryCore } from "../main/windows-paths/query-core.js";
import { withWindowsPathKindHelperAsync } from "../main/windows-paths/path-kind-launcher.js";
import { AVE_HOME_CONFIGURATION_DIRECTORY } from "./ave-home-configuration-marker.js";
import { killChild } from "./process-signal.js";

/** Only settings, policy and the root permissions store can use the native commit.
 * The request carries observations, never authority to skip the native owner's checks. */
export type WindowsConfigurationReplacement = {
  readonly home: string;
  readonly homeIdentity: string;
  readonly configIdentity?: string;
  /** null is creation with ReplaceIfExists=false, never a wildcard. */
  readonly targetIdentity: string | null;
  readonly committedMarkerIdentity?: string;
  readonly rootClock?: string;
  readonly directoryClock?: string;
  readonly sid: string;
  readonly target: string;
  readonly content: string;
} & ({
  readonly nativePermissions: true;
  readonly stagePath?: never;
  readonly expected?: never;
} | {
  readonly nativePermissions?: false;
  readonly stagePath: string;
  readonly expected: { readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint };
});

export type WindowsConfigurationRename = WindowsConfigurationReplacement & {
  readonly claim: Int32Array;
  readonly deadline: number;
};

export function fitsNativePermissionsWrite(content: string): boolean {
  const size = Buffer.byteLength(content);
  return size > 0 && size <= 1024 * 1024;
}

function refused(): never { throw new Error("Windows configuration rename is not current"); }

function replacementMessage(input: WindowsConfigurationRename): string {
  const { home, target, content } = input;
  const name = win32.basename(target);
  const permissions = name === "permissions.json";
  const directory = permissions ? home : win32.join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  if (permissions ? input.committedMarkerIdentity || input.configIdentity || input.rootClock || input.directoryClock
    : !input.rootClock || !input.configIdentity || !input.directoryClock) refused();
  if (input.nativePermissions) {
    // The epoch owns the root and the fixed leaf. Only the first six LF
    // separators are framing. The final field is the original UTF-8 document.
    if (!permissions || target !== win32.join(home, "permissions.json") || !fitsNativePermissionsWrite(content)
      || input.stagePath !== undefined || input.expected !== undefined || input.targetIdentity === "") refused();
    const fields = ["permissions-v1", input.sid, input.homeIdentity, input.targetIdentity ?? "",
      String(Buffer.byteLength(content)), createHash("sha256").update(content).digest("base64")];
    if (fields.some(field => /[^\x20-\x7e]/u.test(field))) refused();
    return [...fields, content].join("\n");
  }
  const { stagePath, expected } = input;
  const stage = win32.basename(stagePath);
  if ((!permissions && name !== "settings.json" && name !== "policy.json") || target !== win32.join(directory, name)
    || stagePath !== win32.join(directory, stage) || !stage.startsWith(`.${name}.`)
    || !/^\.\w+\.json\.\d+\.[0-9a-f-]{36}\.tmp$/u.test(stage)
    || !expected || input.targetIdentity === "" || input.committedMarkerIdentity === "") refused();
  const fields = [Buffer.from(home, "utf16le").toString("hex"), input.sid,
    permissions ? input.homeIdentity : `${input.homeIdentity}:${input.rootClock}`,
    permissions ? "" : `${input.configIdentity}:${input.directoryClock}`,
    input.committedMarkerIdentity ?? "", name, input.targetIdentity ?? "", stage,
    [expected.dev, expected.ino, expected.birthtimeNs].join(":"), String(Buffer.byteLength(content)),
    createHash("sha256").update(content).digest("base64")];
  if (fields.some(field => /[^\x20-\x7e]/u.test(field))) refused();
  return fields.join("\n");
}

function replacementFrame(message: string): Buffer {
  const frame = Buffer.alloc(4 + message.length);
  frame.writeUInt32LE(message.length);
  frame.write(message, 4, "ascii");
  return frame;
}

// Only an empty private pipe is reused across a burst of permission edits.
// Each request takes a fresh executable lock, token, DACL and file handles.
const PERMISSIONS_IDLE_MS = 1_000;

class ReplacementPipe {
  readonly child;
  readonly closed: Promise<void>;
  receive?: (bytes: Buffer) => void;
  failed?: (error: unknown) => void;

  constructor(helper: string, readonly key: string | undefined) {
    const child = spawn(helper, ["--commit-home-config-v1", "--replace-v1"], { windowsHide: true });
    this.child = child;
    this.closed = new Promise(resolve => child.once("close", () => resolve()));
    const stop = (cause: unknown) => {
      this.failed?.(cause);
      if (!child.killed) killChild(child);
    };
    child.once("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.stderr.on("data", () => stop(new Error("Configuration helper failed")));
    child.stdout.on("data", (bytes: Buffer) => {
      if (this.receive) this.receive(bytes);
      else stop(new Error("Unsolicited configuration response"));
    });
    child.once("close", () => {
      if (idle?.pipe === this) clearIdle();
      this.failed?.(new Error("Configuration helper did not confirm replacement"));
    });
  }

  close() {
    this.child.stdin.end();
    const force = setTimeout(() => killChild(this.child), PERMISSIONS_IDLE_MS);
    return this.closed.finally(() => clearTimeout(force));
  }
}

let retirement = 0;
let idle: { pipe: ReplacementPipe; timer: ReturnType<typeof setTimeout> } | undefined;

function clearIdle() {
  const previous = idle;
  if (previous) clearTimeout(previous.timer);
  idle = undefined;
  return previous?.pipe;
}

export function retireWindowsConfigurationPipe(): Promise<void> | undefined {
  retirement++;
  return clearIdle()?.close();
}

function settleRename(claim: Int32Array, result: string): void {
  // A reply without a live grant is not evidence of a commit. A malformed
  // receipt after a grant leaves the outcome unknown and must never be retried.
  if (Atomics.load(claim, 0) !== 1 || typeof result !== "string" || !/^[CBAFX]$/u.test(result)) refused();
  if (result !== "C") {
    Atomics.store(claim, 0, 4);
    throw Object.assign(new Error("Windows configuration replacement failed"), {
      code: result === "B" ? "EBUSY" : result === "A" ? "EACCES" : "EIO",
    });
  }
  Atomics.store(claim, 0, 3);
}

async function exchange(pipe: ReplacementPipe, input: WindowsConfigurationRename, frame: Buffer,
  grant: () => void, signal: AbortSignal, generation: number): Promise<void> {
  const { claim, deadline } = input;
  const { child } = pipe;
  let granted = false;
  const timeout = setTimeout(() => killChild(child), Math.max(1, Math.ceil(deadline - performance.now())));
  const abort = () => { if (!granted) pipe.failed?.(signal.reason); };
  try {
    const result = await new Promise<string>((resolve, reject) => {
      pipe.failed = reject;
      pipe.receive = bytes => {
        try {
          if (bytes.length !== 1) refused();
          const value = bytes.toString("latin1");
          if (granted) {
            resolve(value);
            return;
          }
          if (value !== "R") refused();
          grant();
          granted = true;
          child.stdin.write("G");
        } catch (error) { reject(error); }
      };
      signal.addEventListener("abort", abort, { once: true });
      child.stdin.write(frame);
    });
    settleRename(claim, result);
    if (generation === retirement && pipe.key && !signal.aborted && !idle && child.exitCode === null && !child.killed) {
      idle = { pipe, timer: setTimeout(() => { void clearIdle()?.close(); }, PERMISSIONS_IDLE_MS) };
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    pipe.failed = undefined;
    pipe.receive = undefined;
    if (idle?.pipe !== pipe) await pipe.close();
  }
}

function grantRename(claim: Int32Array, deadline: number, signal: AbortSignal, assertCurrent?: () => void): void {
  assertCurrent?.();
  signal.throwIfAborted();
  if (!(performance.now() < deadline) || Atomics.compareExchange(claim, 0, 0, 1) !== 0) refused();
}

/** A core-owned stage may be created only after a fresh check in the queue.
 * Recheck the same grant at publication, then accept only a matching receipt. */
export async function commitWindowsCoreReplacement(owner: WindowsQueryCore, message: string, claim: Int32Array,
  limit: number | (() => number), assertCurrent: () => void, signal: AbortSignal, transcript?: string, receipt?: (text: string) => void): Promise<void> {
  let active = true;
  let deadline = typeof limit === "number" ? limit : Infinity;
  const begin = typeof limit === "number" ? limit : () => deadline = limit();
  const beforePrepare = () => {
    if (!active) refused();
    assertCurrent();
    signal.throwIfAborted();
    if (!(performance.now() < deadline) || Atomics.load(claim, 0) !== 0) refused();
  };
  try {
    beforePrepare();
    let acknowledged = false;
    const accept = receipt ? (text: string) => {
      if (!active || acknowledged || Atomics.load(claim, 0) !== 1) refused();
      receipt(text);
      acknowledged = true;
    } : undefined;
    const result = await owner.replaceConfiguration(message, () => {
      if (!active) refused();
      grantRename(claim, deadline, signal, assertCurrent);
    }, signal, begin, beforePrepare, transcript, accept);
    // A granted append can never be retried, including on a lock-like error.
    if (receipt && (result !== "C" || !acknowledged)) refused();
    settleRename(claim, result);
  } finally { active = false; }
}

/** The child holds the no-follow chain, marker and exclusive stage. It can only
 * rename the verified handle after the owner grants this one exchange. */
export async function commitConfigurationRename(input: WindowsConfigurationRename, assertCurrent?: () => void,
  signal = new AbortController().signal): Promise<void> {
  const { claim, deadline } = input;
  if (Atomics.load(claim, 0) !== 0 || !(performance.now() < deadline)) refused();
  const message = replacementMessage(input);
  const owner = windowsQueryCore();
  if (owner) {
    if (!assertCurrent) refused();
    return commitWindowsCoreReplacement(owner, message, claim, deadline, assertCurrent, signal);
  }
  const grant = () => grantRename(claim, deadline, signal, assertCurrent);
  if (input.nativePermissions) refused();
  const frame = replacementFrame(message);
  const generation = retirement;
  await withWindowsPathKindHelperAsync(async (helper, identify) => {
    assertCurrent?.();
    signal.throwIfAborted();
    if (!(performance.now() < deadline) || Atomics.load(claim, 0) !== 0) refused();
    const key = identify && win32.basename(input.target) === "permissions.json"
      ? [helper, identify(), input.home, input.homeIdentity, input.sid].join("\0") : undefined;
    const previous = key && idle?.pipe.key === key ? clearIdle() : undefined;
    const pipe = previous ?? new ReplacementPipe(helper, key);
    await exchange(pipe, input, frame, grant, signal, generation);
  }, signal);
}
